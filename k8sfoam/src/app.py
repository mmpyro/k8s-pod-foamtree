import argparse
import hmac
import json
import ipaddress
import logging
import re
import secrets
import sys
import time
from importlib.metadata import PackageNotFoundError, version
from flask import Flask, Response, jsonify, request
from typing import Any, Dict, Iterable, Iterator, List, Optional, Protocol, Tuple
from k8sfoam.src.advisor import AdvisorConfig, AdvisorError, ask, build_messages, cache_key, chat, chat_stream, load_config
from k8sfoam.src.advisor.assistant import build_chat_messages
from k8sfoam.src.advisor.summary import build_summary, unredact, unredact_stream
from k8sfoam.src.k8s.k8s_client import K8sClient, DEFAULT_PAGE_SIZE
from k8sfoam.src.k8s.cache import CacheRegistry
from k8sfoam.src.utils.mappers import FoamTreeMapper
from k8sfoam.src.common.resources import convert_cpu, convert_memory, convert_extended, is_extended
from k8sfoam.src.common.dtos import NodeResources, PodResources
from k8sfoam.src.common.node_topology import TOPOLOGY_FIELDS
from k8sfoam.src.pricing import PriceBook
from k8sfoam.src.report import parse_fail_on, run_report
from k8sfoam.src.common.rightsizing import DEFAULT_MARGIN, MAX_MARGIN, rightsizing_unavailable, simulate_rightsizing
from k8sfoam.src.common.scheduler import (DRAIN_SKIPPED_OWNERS, MAX_EXTRA_NODES, MAX_REPLICAS, UnknownTemplate,
                                          simulate_consolidation, simulate_drain, simulate_fit, simulate_outage,
                                          simulate_pending, simulate_replicas)
from k8sfoam.src.synthetic.client import DEFAULT_CHURN_INTERVAL, SyntheticRegistry
from k8sfoam.src.synthetic.scenarios import DEFAULT_SEED
from k8sfoam.src.usage_peaks import SAMPLE_INTERVAL, UsageSampler
from urllib.parse import urlparse

# Minimum seconds between two `changed` events; a burst in between becomes one.
DEBOUNCE = 1.0
# A quiet stream still sends a comment this often, so a closed tab is noticed
# (the write fails) and proxies do not drop the connection as idle.
HEARTBEAT = 15.0

TOKEN_IN_URL = re.compile(r'([?&]token=)[^&\s"]*')


class RedactToken(logging.Filter):
    """The dev server logs every request line, and /events carries the token in its query."""

    def filter(self, record: logging.LogRecord) -> bool:
        record.msg, record.args = TOKEN_IN_URL.sub(r'\1<redacted>', record.getMessage()), ()
        return True


REDACT_TOKEN = RedactToken()


# Host names that only reach this machine; always allowed as a Host header.
LOOPBACK_HOSTS = ('localhost', '127.0.0.1', '::1')


def is_loopback(host: str) -> bool:
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host.lower() == 'localhost'


def host_name(host: str) -> str:
    """A Host header or --host value without its port or IPv6 brackets: `[::1]:8080` -> `::1`."""
    host = host.lower()
    if host.startswith('['):
        return host[1:].partition(']')[0]
    # A bare IPv6 address (`::1`) has several colons and no port.
    return host.rpartition(':')[0] if host.count(':') == 1 else host


def get_version() -> str:
    try:
        return version('k8sfoams')
    except PackageNotFoundError:
        return 'unknown'


NODE_SELECTOR_OPERATORS = ('In', 'NotIn', 'Exists', 'DoesNotExist', 'Gt', 'Lt')


def parse_requirement(r) -> dict:
    """One matchExpressions entry, validated as the API server would. Raises ValueError."""
    if not isinstance(r, dict) or not isinstance(r.get('key'), str) or not r['key']:
        raise ValueError(f'Node affinity requirement needs a key: {r!r}')
    operator, values = r.get('operator'), r.get('values') or []
    if operator not in NODE_SELECTOR_OPERATORS:
        raise ValueError(f'Node affinity operator must be one of {", ".join(NODE_SELECTOR_OPERATORS)}: {r!r}')
    if not isinstance(values, list) or not all(isinstance(v, str) for v in values):
        raise ValueError(f'Node affinity values must be a list of strings: {r!r}')
    if operator in ('In', 'NotIn') and not values:
        raise ValueError(f'{operator} needs at least one value: {r!r}')
    if operator in ('Exists', 'DoesNotExist') and values:
        raise ValueError(f'{operator} takes no values: {r!r}')
    # ASCII digits with an optional sign, like the API server's int64 parse; int() would also take '5_0' or '٣'.
    if operator in ('Gt', 'Lt') and (len(values) != 1 or not re.fullmatch(r'[+-]?[0-9]+', values[0])):
        raise ValueError(f'{operator} needs exactly one integer value: {r!r}')
    return {'key': r['key'], 'operator': operator, 'values': list(values)}


def parse_node_affinity(terms) -> list:
    """Required nodeSelectorTerms of the fit form, matchExpressions only. Raises ValueError."""
    if not isinstance(terms, list) or not all(isinstance(t, dict) for t in terms):
        raise ValueError('nodeAffinity must be a list of nodeSelectorTerms')
    parsed = []
    for term in terms:
        expressions = term.get('matchExpressions')
        if not isinstance(expressions, list) or not expressions:
            raise ValueError('Every nodeAffinity term needs a non-empty matchExpressions list')
        parsed.append({'matchExpressions': [parse_requirement(r) for r in expressions], 'matchFields': []})
    return parsed


def parse_quantities(body: dict) -> tuple:
    """cpu (millicores), memory (kB) and the non-zero extended quantities of a body. Raises ValueError."""
    extended_spec = body.get('extended') or {}
    if not isinstance(extended_spec, dict):
        raise ValueError('extended must map resource names to quantities')
    # cpu/memory have their own fields; pods and attachable volumes are not requestable.
    invalid = [name for name in extended_spec if not is_extended(name)]
    if invalid:
        raise ValueError(f'Not an extended resource: {", ".join(invalid)}')
    try:
        cpu = convert_cpu(str(body.get('cpu') or '0'))
        memory = convert_memory(str(body.get('memory') or '0'))
        extended = {name: convert_extended(name, str(q)) for name, q in extended_spec.items()}
    except Exception:
        raise ValueError(f"Invalid quantity: cpu={body.get('cpu')!r}, memory={body.get('memory')!r}, "
                         f"extended={extended_spec!r}")
    # A negative request would fit every node, a negative shape would take capacity away.
    if cpu < 0 or memory < 0 or any(v < 0 for v in extended.values()):
        raise ValueError(f"Quantities must not be negative: cpu={body.get('cpu')!r}, memory={body.get('memory')!r}, "
                         f"extended={extended_spec!r}")
    return cpu, memory, {k: v for k, v in extended.items() if v}


def parse_priority(value) -> int:
    """`priority` of the fit form, an int32 like spec.priority; unset means 0. Raises ValueError."""
    if value is None:
        return 0
    if not isinstance(value, int) or isinstance(value, bool) or not -2 ** 31 <= value < 2 ** 31:
        raise ValueError(f'priority must be an integer from {-2 ** 31} to {2 ** 31 - 1}, got {value!r}')
    return value


def parse_pod_spec(body) -> PodResources:
    """Hypothetical pod from the fit form. Raises ValueError on a malformed field."""
    if not isinstance(body, dict):
        raise ValueError('Request body must be a JSON object')
    node_selector = body.get('nodeSelector') or {}
    tolerations = body.get('tolerations') or []
    if not isinstance(node_selector, dict) or not all(isinstance(v, str) for v in node_selector.values()):
        raise ValueError('nodeSelector must map label keys to string values')
    if not isinstance(tolerations, list) or not all(isinstance(t, dict) for t in tolerations):
        raise ValueError('tolerations must be a list of objects')
    node_affinity = parse_node_affinity(body.get('nodeAffinity') or [])
    cpu, memory, extended = parse_quantities(body)
    tolerations = [{k: t.get(k) for k in ('key', 'operator', 'value', 'effect')} for t in tolerations]
    return PodResources('hypothetical', None, cpu, memory, [], [], extended=extended,
                        node_selector=node_selector, tolerations=tolerations, node_affinity=node_affinity,
                        priority=parse_priority(body.get('priority')))


TAINT_EFFECTS = ('NoSchedule', 'PreferNoSchedule', 'NoExecute')
# The kubelet's default maxPods, for a custom shape that does not say.
DEFAULT_MAX_PODS = 110


def _positive_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1


def parse_taints(taints) -> list:
    """Taints of a custom node shape. Raises ValueError."""
    if not isinstance(taints, list) or not all(isinstance(t, dict) for t in taints):
        raise ValueError('taints must be a list of objects')
    parsed = []
    for t in taints:
        if not isinstance(t.get('key'), str) or not t['key']:
            raise ValueError(f'Taint needs a key: {t!r}')
        if t.get('effect') not in TAINT_EFFECTS:
            raise ValueError(f'Taint effect must be one of {", ".join(TAINT_EFFECTS)}: {t!r}')
        if t.get('value') is not None and not isinstance(t['value'], str):
            raise ValueError(f'Taint value must be a string: {t!r}')
        parsed.append({'key': t['key'], 'value': t.get('value') or None, 'effect': t['effect']})
    return parsed


def parse_node_shape(shape) -> NodeResources:
    """A custom hypothetical node: {cpu, memory, extended, pods, labels, taints}. Raises ValueError."""
    if not isinstance(shape, dict):
        raise ValueError('shape must be a JSON object')
    labels = shape.get('labels') or {}
    if not isinstance(labels, dict) or not all(isinstance(v, str) for v in labels.values()):
        raise ValueError('shape labels must map label keys to string values')
    pods = shape.get('pods', DEFAULT_MAX_PODS)
    if not _positive_int(pods):
        raise ValueError(f'shape pods must be a positive integer, got {pods!r}')
    cpu, memory, extended = parse_quantities(shape)
    if not cpu or not memory:
        raise ValueError('shape needs a non-zero cpu and memory')
    return NodeResources('', cpu, memory, taints=parse_taints(shape.get('taints') or []), extended=extended,
                         labels=dict(labels), allocatable_pods=pods)


def parse_extra_nodes(entries) -> list:
    """`extraNodes` of a simulation body, as hypothetical_nodes() specs. Raises ValueError."""
    if entries is None:
        return []
    if not isinstance(entries, list) or not all(isinstance(e, dict) for e in entries):
        raise ValueError('extraNodes must be a list of objects')
    parsed = []
    for entry in entries:
        count = entry.get('count', 1)
        if not _positive_int(count):
            raise ValueError(f'extraNodes count must be a positive integer: {entry!r}')
        if ('template' in entry) == ('shape' in entry):
            raise ValueError(f'Every extraNodes entry needs either a template or a shape: {entry!r}')
        if 'template' in entry:
            if not isinstance(entry['template'], str) or not entry['template']:
                raise ValueError(f'template must be a node name: {entry!r}')
            parsed.append({'template': entry['template'], 'count': count})
        else:
            parsed.append({'shape': parse_node_shape(entry['shape']), 'count': count})
    total = sum(spec['count'] for spec in parsed)
    if total > MAX_EXTRA_NODES:
        raise ValueError(f'At most {MAX_EXTRA_NODES} hypothetical nodes per simulation, got {total}')
    return parsed


def parse_simulation_body(body) -> list:
    """The optional {extraNodes} body of drain and pending simulations. Raises ValueError."""
    if body is None:
        return []
    if not isinstance(body, dict):
        raise ValueError('Request body must be a JSON object')
    return parse_extra_nodes(body.get('extraNodes'))


def parse_replica_count(value: Optional[str]) -> int:
    """`count` of a replica simulation. Raises ValueError unless it is 1..MAX_REPLICAS."""
    message = f'count must be an integer from 1 to {MAX_REPLICAS}, got {value!r}'
    try:
        count = int(value or '')
    except ValueError:
        raise ValueError(message)
    if not 1 <= count <= MAX_REPLICAS:
        raise ValueError(message)
    return count


def parse_margin(value: Optional[str]) -> float:
    """`margin` of a right-sizing simulation, in percent. Raises ValueError unless it is 0..MAX_MARGIN."""
    if value is None:
        return DEFAULT_MARGIN
    message = f'margin must be a number from 0 to {MAX_MARGIN:g} (percent), got {value!r}'
    try:
        margin = float(value)
    except ValueError:
        raise ValueError(message)
    # Written so that NaN fails too.
    if not 0 <= margin <= MAX_MARGIN:
        raise ValueError(message)
    return margin


ADVISOR_OFF = 'The advisor is not configured: set OPENAI_API_KEY and install k8sfoams[advisor]'


def parse_advisor_body(body) -> bool:
    """`redact` of an advisor request; names are redacted unless the body says otherwise. Raises ValueError."""
    if body is None:
        return True
    if not isinstance(body, dict):
        raise ValueError('Request body must be a JSON object')
    redact = body.get('redact', True)
    if not isinstance(redact, bool):
        raise ValueError(f'redact must be true or false, got {redact!r}')
    return redact


MAX_SCOPE = 20000


def parse_scope(body) -> Optional[List[str]]:
    """The "namespace/pod" names an advisor request is narrowed to, None for the whole cluster. Raises ValueError."""
    scope = body.get('scope') if isinstance(body, dict) else None
    if scope is None:
        return None
    if not isinstance(scope, list) or len(scope) > MAX_SCOPE or not all(isinstance(p, str) for p in scope):
        raise ValueError(f'scope must be a list of at most {MAX_SCOPE} "namespace/pod" names')
    return scope


MAX_QUESTION = 2000
MAX_HISTORY = 20
MAX_TURN = 8000


def parse_assistant_body(body) -> Tuple[str, List[Dict[str, str]], bool, bool]:
    """(question, history, redact, stream) of an assistant request. Raises ValueError."""
    redact = parse_advisor_body(body)
    question = body.get('question') if isinstance(body, dict) else None
    if not isinstance(question, str) or not question.strip():
        raise ValueError('question must be a non-empty string')
    if len(question) > MAX_QUESTION:
        raise ValueError(f'question is longer than {MAX_QUESTION} characters')
    history = body.get('history', [])
    if not isinstance(history, list) or len(history) > MAX_HISTORY:
        raise ValueError(f'history must be a list of at most {MAX_HISTORY} turns')
    for turn in history:
        if not isinstance(turn, dict) or turn.get('role') not in ('user', 'assistant') or not isinstance(turn.get('content'), str):
            raise ValueError('each history turn must be {"role": "user" or "assistant", "content": "..."}')
        if len(turn['content']) > MAX_TURN:
            raise ValueError(f'a history turn is longer than {MAX_TURN} characters')
    stream = body.get('stream', False)
    if not isinstance(stream, bool):
        raise ValueError(f'stream must be true or false, got {stream!r}')
    return question.strip(), [{'role': t['role'], 'content': t['content']} for t in history], redact, stream


class Registry(Protocol):
    """Where the clusters of each context come from: the watch caches, or the synthetic clusters."""

    def get(self, context: Optional[str]) -> Any:
        """The cluster of `context`, read like a K8sClient; None means the active context."""


def change_events(registry: Registry, context: Optional[str]) -> Iterator[str]:
    """Server-Sent Events for one browser tab: `changed` whenever the context's cache changes."""
    cache = registry.get(context)
    seen = cache.version
    last_sent = float('-inf')
    # EventSource drops an event whose data is empty, so each one carries the version.
    yield f'event: ready\ndata: {seen}\n\n'
    while True:
        if cache.wait_for_change(seen, HEARTBEAT) != seen:
            delay = DEBOUNCE - (time.monotonic() - last_sent)
            if delay > 0:
                time.sleep(delay)
            seen = cache.version
            last_sent = time.monotonic()
            yield f'event: changed\ndata: {seen}\n\n'
            continue
        yield ': ping\n\n'
        # Counts as use, so an open tab keeps a quiet cluster's cache from idling out,
        # and picks up the replacement once a failed cache has been stopped.
        current = registry.get(context)
        if current is not cache:
            cache, seen = current, current.version


def positive_int(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError(f'must be at least 1, got {value}')
    return number


def non_negative_float(value: str) -> float:
    number = float(value)
    if number < 0:
        raise argparse.ArgumentTypeError(f'must be at least 0, got {value}')
    return number


def non_empty(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError('must not be empty')
    return value


def create_app(page_size: int = DEFAULT_PAGE_SIZE, watch: bool = True,
               synthetic: Optional[SyntheticRegistry] = None, prices: Optional[PriceBook] = None,
               advisor: Optional[AdvisorConfig] = None, token: Optional[str] = None,
               allowed_hosts: Iterable[str] = LOOPBACK_HOSTS) -> Optional[Flask]:
    """The dashboard server. With `synthetic`, every context is a generated cluster and no kubeconfig is read.

    Without `advisor` the advisor endpoints say it is off and nothing is sent anywhere.
    With `token`, every API call needs `Authorization: Bearer <token>`. Requests whose Host is not in
    `allowed_hosts` are refused, which defeats DNS rebinding.
    """
    allowed = {host_name(h) for h in allowed_hosts}
    try:
        app = Flask(__name__, static_url_path='', static_folder='frontend')
        # Synthetic clusters never touch the network: snapshot prices only.
        price_book = prices or PriceBook(live=synthetic is None)
        registry: Optional[Registry] = synthetic or (CacheRegistry(page_size) if watch else None)

        def source(context: Optional[str]) -> Any:
            """Nodes and pods of a context: from its watch cache, or listed right now with --no-watch."""
            return registry.get(context) if registry is not None else K8sClient(context, page_size)

        # Every context read through `cluster` also gets its usage peaks sampled, for right-sizing.
        sampler = UsageSampler(source, SAMPLE_INTERVAL)
        cluster = sampler.get

        @app.before_request
        def guard():
            # Probes reach the server by pod IP and carry no token.
            if request.endpoint == 'healthcheck':
                return None
            if host_name(request.host) not in allowed:
                return (f'Host {request.host} is not allowed; '
                        f'start k8sfoams with --allowed-host {host_name(request.host)} to reach it by this name'), 403
            origin = request.headers.get('Origin')
            if request.method == 'POST' and origin is not None and urlparse(origin).netloc.lower() != request.host.lower():
                return f'Cross-origin request from {origin} refused', 403
            # The page itself must load, to read the token from its URL fragment.
            if token is None or request.endpoint in ('web', 'static'):
                return None
            scheme, _, given = request.headers.get('Authorization', '').partition(' ')
            if scheme.lower() != 'bearer':
                # EventSource cannot set headers, so the live stream alone takes the token as a query parameter.
                given = request.args.get('token', '') if request.endpoint == 'get_change_events' else ''
            if not hmac.compare_digest(given.encode(), token.encode()):
                return 'Missing or wrong token: open the URL k8sfoams printed at startup', 401
            return None

        @app.route('/healthcheck', methods=['GET'])
        def healthcheck():
            return jsonify({'status': 'ok'})

        @app.route('/resources', methods=['GET'])
        def get_all_k8s_resources():
            try:
                k8s_client = cluster(request.args.get('context'))
                mapper = FoamTreeMapper(k8s_client.get_node_resources(), [*k8s_client.get_pod_resources()], price_book)
                return jsonify(mapper.combined())
            except Exception as ex:
                return str(ex), 500

        @app.route('/usage', methods=['GET'])
        def get_usage():
            """Live usage from metrics-server; `available` is false (and Delta / Scatter say why) when it cannot be read."""
            try:
                return jsonify(cluster(request.args.get('context')).get_usage())
            except Exception as ex:
                return str(ex), 500

        # path: extended resource names carry a vendor prefix (nvidia.com/gpu).
        @app.route('/resources/<path:resource_type>', methods=['GET'])
        def get_k8s_resources(resource_type: str):
            try:
                k8s_client = cluster(request.args.get('context'))
                mapper = FoamTreeMapper(k8s_client.get_node_resources(), [*k8s_client.get_pod_resources()], price_book)
                # cpu/memory keep their case-insensitive match; extended names are case-sensitive in Kubernetes.
                resource = resource_type.lower() if resource_type.lower() in ('cpu', 'memory') else resource_type
                supported = mapper.available_resources()
                if resource not in supported:
                    return (f'Resource type: {resource_type} is not supported. '
                            f'Supported types are: [{", ".join(supported)}]'), 400
                return jsonify(mapper.transform(resource))
            except Exception as ex:
                return str(ex), 500

        @app.route('/simulate/fit', methods=['POST'])
        def simulate_pod_fit():
            body = request.get_json(silent=True)
            try:
                pod = parse_pod_spec(body)
                extra = parse_extra_nodes(body.get('extraNodes'))
            except ValueError as ex:
                return str(ex), 400
            try:
                k8s_client = cluster(request.args.get('context'))
                return jsonify(simulate_fit(pod, k8s_client.get_node_resources(), k8s_client.get_pod_resources(),
                                            extra, k8s_client.get_disruption_budgets()))
            except UnknownTemplate as ex:
                return str(ex), 400
            except Exception as ex:
                return str(ex), 500

        # POST carries an {extraNodes} body; GET drains onto the cluster as it is.
        @app.route('/simulate/drain/<node_name>', methods=['GET', 'POST'])
        def simulate_node_drain(node_name: str):
            try:
                extra = parse_simulation_body(request.get_json(silent=True)) if request.method == 'POST' else []
            except ValueError as ex:
                return str(ex), 400
            try:
                k8s_client = cluster(request.args.get('context'))
                result = simulate_drain(node_name, k8s_client.get_node_resources(), k8s_client.get_pod_resources(),
                                        k8s_client.get_disruption_budgets(), extra)
            except UnknownTemplate as ex:
                return str(ex), 400
            except Exception as ex:
                return str(ex), 500
            if result is None:
                return f'Node {node_name} not found', 404
            return jsonify(result)

        @app.route('/simulate/outage', methods=['GET'])
        def simulate_group_outage():
            by, value = request.args.get('by', ''), request.args.get('value')
            if by not in TOPOLOGY_FIELDS:
                return f'by must be one of {", ".join(TOPOLOGY_FIELDS)}, got {by!r}', 400
            if not value:
                return 'value is required, e.g. by=zone&value=us-east-1a', 400
            try:
                k8s_client = cluster(request.args.get('context'))
                result = simulate_outage(by, value, k8s_client.get_node_resources(), k8s_client.get_pod_resources(),
                                         k8s_client.get_disruption_budgets())
            except Exception as ex:
                return str(ex), 500
            if result is None:
                return f'No node with {by} {value}', 404
            return jsonify(result)

        @app.route('/simulate/pending', methods=['POST'])
        def simulate_pending_pods():
            try:
                extra = parse_simulation_body(request.get_json(silent=True))
            except ValueError as ex:
                return str(ex), 400
            try:
                k8s_client = cluster(request.args.get('context'))
                return jsonify(simulate_pending(k8s_client.get_node_resources(), k8s_client.get_pod_resources(), extra,
                                                k8s_client.get_disruption_budgets()))
            except UnknownTemplate as ex:
                return str(ex), 400
            except Exception as ex:
                return str(ex), 500

        @app.route('/simulate/consolidation', methods=['GET'])
        def simulate_cluster_consolidation():
            try:
                k8s_client = cluster(request.args.get('context'))
                return jsonify(simulate_consolidation(k8s_client.get_node_resources(), k8s_client.get_pod_resources(),
                                                      k8s_client.get_disruption_budgets()))
            except Exception as ex:
                return str(ex), 500

        @app.route('/simulate/rightsizing', methods=['GET'])
        def simulate_cluster_rightsizing():
            try:
                margin = parse_margin(request.args.get('margin'))
            except ValueError as ex:
                return str(ex), 400
            context = request.args.get('context')
            try:
                k8s_client = cluster(context)
                nodes, pods = k8s_client.get_node_resources(), [*k8s_client.get_pod_resources()]
                window, peaks = sampler.peaks(context)
                if window is None:  # asked before the first background sample
                    usage = k8s_client.get_usage()
                    if not usage['available']:
                        return jsonify(rightsizing_unavailable(usage['reason'], margin))
                    window, peaks = sampler.record(context, usage['pods'], pods)
                return jsonify(simulate_rightsizing(nodes, pods, k8s_client.get_disruption_budgets(), peaks, window, margin))
            except Exception as ex:
                return str(ex), 500

        @app.route('/simulate/replicas/<namespace>/<kind>/<name>', methods=['GET'])
        def simulate_workload_replicas(namespace: str, kind: str, name: str):
            try:
                count = parse_replica_count(request.args.get('count'))
            except ValueError as ex:
                return str(ex), 400
            # A DaemonSet runs one pod per matching node and a static pod belongs to its kubelet.
            if kind in DRAIN_SKIPPED_OWNERS:
                return f'{kind} pods have no replica count to scale', 400
            try:
                k8s_client = cluster(request.args.get('context'))
                result = simulate_replicas(namespace, kind, name, count,
                                           k8s_client.get_node_resources(), k8s_client.get_pod_resources(),
                                           k8s_client.get_disruption_budgets())
            except Exception as ex:
                return str(ex), 500
            if result is None:
                return f'Workload {namespace}/{kind}/{name} not found', 404
            return jsonify(result)

        @app.route('/events', methods=['GET'])
        def get_change_events():
            # Without a cache there is nothing to watch; the browser falls back to polling.
            if registry is None:
                return 'Live updates need the watch cache (started without --no-watch)', 404
            try:
                events = change_events(sampler, request.args.get('context'))
                first = next(events)
            except Exception as ex:
                return str(ex), 500

            def stream() -> Iterator[str]:
                yield first
                yield from events

            return Response(stream(), mimetype='text/event-stream',
                            headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})

        @app.route('/advisor/status', methods=['GET'])
        def get_advisor_status():
            return jsonify({'enabled': advisor is not None, 'model': advisor.model if advisor else None})

        # Last (key, recommendations, usage) per context, keyed by a hash of model + messages: a refresh spends no tokens.
        advice: Dict[Optional[str], Tuple[str, list, Optional[dict]]] = {}

        def cluster_summary(context: Optional[str], redact: bool, mentioned: str = '',
                            scope: Optional[List[str]] = None) -> Tuple[dict, dict]:
            """build_summary() of a context, with the pending and consolidation simulations of the same snapshot.

            shortcut: the simulations rerun on every ask (0.4 s at 100 nodes and 1.5k pods, growing with nodes x pods);
            memoize per (context, version) if big clusters make asking slow.
            """
            k8s_client = cluster(context)
            nodes, pods = k8s_client.get_node_resources(), [*k8s_client.get_pod_resources()]
            combined = FoamTreeMapper(nodes, pods, price_book).combined()
            pending = consolidation = None
            if scope is None:  # cluster-wide facts; a scoped summary leaves them out anyway
                pdbs = k8s_client.get_disruption_budgets()
                pending = simulate_pending(nodes, pods, pdbs=pdbs)
                consolidation = simulate_consolidation(nodes, pods, pdbs)
            return build_summary(combined, redact, pending, consolidation, mentioned, scope)

        def advisor_messages(context: Optional[str], redact: bool, scope: Optional[List[str]]) -> Tuple[list, dict]:
            payload, mapping = cluster_summary(context, redact, scope=scope)
            if scope is not None and not payload['scope']['pods']:  # empty, or its pods are gone: nothing to advise on
                raise AdvisorError('scope matches no pods: change the query or the pin, or clear them to ask about the whole cluster', 400)
            return build_messages(payload), mapping

        @app.route('/advisor/preview', methods=['GET', 'POST'])
        def get_advisor_preview():
            if advisor is None:
                return ADVISOR_OFF, 404
            if request.method == 'POST':  # JSON only, like POST /advisor: a scope does not fit in a URL
                if not request.is_json:
                    return 'Request body must be JSON (Content-Type: application/json)', 415
                try:
                    body = request.get_json(silent=True)
                    redact, scope = parse_advisor_body(body), parse_scope(body)
                except ValueError as ex:
                    return str(ex), 400
            else:
                redact, scope = request.args.get('redact') != 'false', None
            try:
                messages, _ = advisor_messages(request.args.get('context'), redact, scope)
                return jsonify({'model': advisor.model, 'messages': messages})
            except AdvisorError as ex:
                return str(ex), ex.status
            except Exception as ex:
                return str(ex), 500

        @app.route('/advisor', methods=['POST'])
        def ask_advisor():
            if advisor is None:
                return ADVISOR_OFF, 404
            # A JSON body needs a CORS preflight, so another website cannot send the summary without consent.
            if not request.is_json:
                return 'Request body must be JSON (Content-Type: application/json)', 415
            try:
                body = request.get_json(silent=True)
                redact, scope = parse_advisor_body(body), parse_scope(body)
            except ValueError as ex:
                return str(ex), 400
            context = request.args.get('context')
            try:
                messages, mapping = advisor_messages(context, redact, scope)
                key = cache_key(advisor, messages)
                cached = advice.get(context)
                if cached and cached[0] == key:
                    return jsonify({'model': advisor.model, 'cached': True, 'recommendations': cached[1], 'usage': cached[2]})
                recommendations, usage = ask(advisor, messages)
                recommendations = unredact(recommendations, mapping)
            except AdvisorError as ex:
                return str(ex), ex.status
            except Exception as ex:
                return str(ex), 500
            advice[context] = (key, recommendations, usage)
            return jsonify({'model': advisor.model, 'cached': False, 'recommendations': recommendations, 'usage': usage})

        @app.route('/assistant', methods=['POST'])
        def ask_assistant():
            if advisor is None:
                return ADVISOR_OFF, 404
            try:
                question, history, redact, stream = parse_assistant_body(request.get_json(silent=True))
            except ValueError as ex:
                return str(ex), 400
            try:
                previous = next((t['content'] for t in reversed(history) if t['role'] == 'user'), '')
                payload, mapping = cluster_summary(request.args.get('context'), redact, f'{question}\n{previous}')
                messages, sources = build_chat_messages(question, history, payload, mapping)
                if not stream:
                    answer, usage = chat(advisor, messages)
                    return jsonify({'model': advisor.model, 'answer': unredact(answer, mapping), 'sources': sources,
                                    'usage': usage})
                deltas = chat_stream(advisor, messages)  # sends the request: a provider error still gets its status
            except AdvisorError as ex:
                return str(ex), ex.status
            except Exception as ex:
                return str(ex), 500

            def lines() -> Iterator[str]:
                usage: List[Optional[dict]] = [None]

                def texts() -> Iterator[str]:
                    for item in deltas:
                        if isinstance(item, str):
                            yield item
                        else:
                            usage[0] = item
                parts = []
                try:
                    for text in unredact_stream(texts(), mapping):
                        parts.append(text)
                        yield json.dumps({'delta': text}) + '\n'
                    answer = ''.join(parts).strip()
                    if not answer:
                        raise AdvisorError('The model returned an empty answer', 502)
                    yield json.dumps({'done': True, 'model': advisor.model, 'answer': answer, 'sources': sources,
                                      'usage': usage[0]}) + '\n'
                except Exception as ex:  # the status line is gone; the error travels as the last line
                    yield json.dumps({'error': str(ex)}) + '\n'

            return Response(lines(), mimetype='application/x-ndjson',
                            headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})

        @app.route('/contexts', methods=['GET'])
        def get_k8s_contexts():
            if synthetic is not None:
                return jsonify(synthetic.contexts())
            try:
                k8s_client = K8sClient()
                return jsonify(k8s_client.get_contexts())
            except Exception as ex:
                return str(ex), 500

        @app.route('/', methods=['GET'])
        def web():
            return app.send_static_file('index.html')

        return app
    except Exception:
        return None


def main():
    """Main entry point for the k8sfoams console script."""
    parser = argparse.ArgumentParser(prog='k8sfoams', epilog='Without a command, k8sfoams runs serve.')
    parser.add_argument('-v', '--version', action='version', version=get_version(), help='Show version and exit')
    commands = parser.add_subparsers(dest='command', metavar='{serve,report}')

    serve = commands.add_parser('serve', help='Run the dashboard (the default)')
    serve.add_argument('--host', type=str, default='127.0.0.1', required=False, help='Host IP on which server listen')
    serve.add_argument('--port', type=int, default=8080, required=False, help='Port on which server listen')
    serve.add_argument('-d', action='store_true', help='Run server in debug mode')
    serve.add_argument('--page-size', type=positive_int, default=DEFAULT_PAGE_SIZE,
                       help='Objects fetched per LIST request')
    serve.add_argument('--no-watch', action='store_true',
                       help='List nodes and pods on every request instead of keeping a watch cache per context')
    serve.add_argument('--synthetic', action='store_true',
                       help='Show generated demo clusters instead of the kubeconfig contexts; needs no cluster')
    serve.add_argument('--seed', type=int, default=DEFAULT_SEED,
                       help='Seed of the --synthetic clusters; the same seed builds the same clusters')
    serve.add_argument('--churn-interval', type=non_negative_float, default=DEFAULT_CHURN_INTERVAL,
                       help='Seconds between random changes to the --synthetic clusters; 0 keeps them still')
    auth = serve.add_mutually_exclusive_group()
    auth.add_argument('--token', type=non_empty,
                      help='Token every API call must carry; generated when --host is not a loopback address')
    auth.add_argument('--no-auth', action='store_true', help='Serve a non-loopback --host without a token')
    serve.add_argument('--allowed-host', action='append', default=[], metavar='NAME',
                       help='Extra Host header the server answers to (repeatable), e.g. the name you reach it by')
    serve.add_argument('-v', '--version', action='version', version=get_version(), help='Show version and exit')

    report = commands.add_parser('report', help='Write the JSON or CSV export and exit, for CI and cron',
                                 epilog='Exit code: 0 ok, 1 a --fail-on policy is violated, 2 an error.')
    report.add_argument('--context', help='Kubeconfig context; default: the current one')
    report.add_argument('--format', choices=('json', 'csv'), default='json', help='Report format (default: json)')
    report.add_argument('--output', metavar='FILE', help='Write the report to FILE instead of stdout')
    report.add_argument('--fail-on', type=parse_fail_on, metavar='POLICIES',
                        help='Comma-separated audit:<rule> / health:<warning> tokens; exit 1 when any pod or node matches')
    report.add_argument('--timeout', type=non_negative_float, default=30, metavar='SECONDS',
                        help='Seconds per API request before giving up with exit code 2; 0 waits forever (default: 30)')
    report.add_argument('--synthetic', action='store_true', help='Report on a generated demo cluster; needs no cluster')
    report.add_argument('--seed', type=int, default=DEFAULT_SEED, help='Seed of the --synthetic clusters')

    argv = sys.argv[1:]
    # Bare `k8sfoams [--host ...]` predates the subcommands and still serves.
    if not argv or argv[0] not in ('serve', 'report', '-h', '--help', '-v', '--version'):
        argv = ['serve', *argv]
    args = parser.parse_args(argv)
    if args.command == 'report':
        sys.exit(run_report(args))

    exposed = not is_loopback(args.host)
    if args.d and exposed:
        serve.error('-d serves the Werkzeug debugger, which skips the token and Host checks; '
                    'use it only on a loopback --host')
    token = None if args.no_auth else (args.token or (secrets.token_urlsafe(32) if exposed else None))
    if exposed:
        print(f'WARNING: listening on {args.host}: anyone who can reach port {args.port} can read this dashboard, '
              'which uses your kubeconfig credentials. Pass --allowed-host NAME for every name or IP '
              'you open it by.', file=sys.stderr)
    if token:
        url_host = f'[{args.host}]' if ':' in args.host else args.host
        print(f'Open http://{url_host}:{args.port}/#token={token}', file=sys.stderr)

    options = {'page_size': args.page_size, 'watch': not args.no_watch, 'advisor': load_config(), 'token': token,
               'allowed_hosts': [*LOOPBACK_HOSTS, args.host, *args.allowed_host]}
    if args.synthetic:
        options['synthetic'] = SyntheticRegistry(args.seed, args.churn_interval)
    app = create_app(**options)
    logging.getLogger('werkzeug').addFilter(REDACT_TOKEN)
    if app:
        app.run(host=args.host, port=args.port, debug=args.d)
