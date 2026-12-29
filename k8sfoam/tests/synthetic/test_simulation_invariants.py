"""Whole-cluster checks of the simulators' answers, over HTTP, on every synthetic cluster.

The expected values are worked out here from the nodes and pods alone, without the scheduler's helpers.
"""
from collections import Counter, defaultdict
import pytest
from k8sfoam.src.app import create_app
from k8sfoam.src.common.node_topology import node_topology
from k8sfoam.src.synthetic.client import SyntheticRegistry
from k8sfoam.src.synthetic.scenarios import ML, PLATFORM, SHOP

CONTEXTS = [SHOP, ML, PLATFORM]
NODE_BOUND = ('DaemonSet', 'Node')


@pytest.fixture(scope='module')
def registry():
    registry = SyntheticRegistry(churn_interval=0)
    yield registry
    registry.close()


@pytest.fixture(scope='module')
def http(registry):
    return create_app(synthetic=registry).test_client()


class Cluster():
    """The cluster of a context, to carry out a simulation's answer on."""

    def __init__(self, registry, context):
        self.nodes = {n.name: n for n in registry.get(context).get_node_resources()}
        self.pods = {(p.namespace, p.name): p for p in registry.get(context).get_pod_resources()}
        self.at = {key: p.node_name for key, p in self.pods.items()}
        self.touched = set()

    def on(self, names):
        return {key for key, node in self.at.items() if node in names}

    def carry_out(self, placements):
        for p in placements:
            key = p['namespace'], p['pod']
            for victim in p.get('evicts', []):
                self.evict(victim, self.pods[key].priority or 0, p['to'])
            self.at[key] = p['to']
            self.touched.add(p['to'])

    def evict(self, victim, priority, node):
        key = victim['namespace'], victim['pod']
        assert self.at[key] == node, f'{key} does not run on {node}'
        assert (self.pods[key].priority or 0) < priority, f'{key} is not of lower priority'
        assert self.pods[key].owner_kind != 'Node', f'{key} is a static pod'
        self.at[key] = None

    def assert_room(self, extra=(), resized=None):
        """No node that took a pod is over its allocatable. `extra` are (node, pod) copies on top."""
        by_node = {name: [] for name in self.touched}
        for key, node in self.at.items():
            if node in by_node:
                by_node[node].append(self.pods[key])
        for node, pod in extra:
            by_node.setdefault(node, []).append(pod)
        for name, pods in by_node.items():
            node = self.nodes[name]
            used = [(resized or {}).get((p.namespace, p.name), (p.cpu or 0, p.memory or 0)) for p in pods]
            assert sum(cpu for cpu, _ in used) <= node.cpu, name
            assert sum(memory for _, memory in used) <= node.memory + 0.01, name
            assert node.allocatable_pods is None or len(pods) <= node.allocatable_pods, name
            amounts = Counter()
            for p in pods:
                amounts.update(p.extended or {})
            for resource, amount in amounts.items():
                assert amount <= (node.extended or {}).get(resource, 0) + 0.01, (name, resource)


def keys(entries):
    return [(e['namespace'], e['pod']) for e in entries]


def get(http, path, context, **query):
    response = http.get(path, query_string={'context': context, **query})
    assert response.status_code == 200, response.text
    return response.json


@pytest.mark.parametrize('context', CONTEXTS)
def test_every_outage_accounts_for_every_pod_and_overfills_no_node(http, registry, context):
    groups = {fact for n in Cluster(registry, context).nodes.values() for fact in node_topology(n.labels).items() if fact[1]}
    assert groups
    for by, value in sorted(groups):
        cluster = Cluster(registry, context)
        gone = {n.name for n in cluster.nodes.values() if node_topology(n.labels)[by] == value}
        down = cluster.on(gone)

        r = get(http, '/simulate/outage', context, by=by, value=value)

        assert set(r['nodes']) == gone and r['remainingNodes'] == len(cluster.nodes) - len(gone)
        listed = keys([*r['placements'], *r['pending'], *r['skipped'], *r['lost']])
        assert len(listed) == len(set(listed)) and set(listed) == down
        assert set(keys(r['skipped'])) == {k for k in down if cluster.pods[k].owner_kind in NODE_BOUND}
        assert set(keys(r['lost'])) == {k for k in down if cluster.pods[k].owner_kind is None}
        assert not {p['to'] for p in r['placements']} & gone
        cluster.carry_out(r['placements'])
        cluster.assert_room()
        displaced = sum(len(p['evicts']) for p in r['placements'])
        assert r['displaced'] == displaced and r['fits'] == (not r['pending'] and not displaced)


@pytest.mark.parametrize('context', CONTEXTS)
def test_every_drain_accounts_for_every_pod_and_overfills_no_node(http, registry, context):
    for name in Cluster(registry, context).nodes:
        cluster = Cluster(registry, context)
        down = cluster.on({name})

        r = get(http, f'/simulate/drain/{name}', context)

        listed = keys([*r['placements'], *r['pending'], *r['skipped'], *r['blocked']])
        assert len(listed) == len(set(listed)) and set(listed) == down
        assert name not in {p['to'] for p in r['placements']}
        cluster.carry_out(r['placements'])
        cluster.assert_room()


@pytest.mark.parametrize('context', CONTEXTS)
def test_pending_pods_are_all_answered_and_overfill_no_node(http, registry, context):
    cluster = Cluster(registry, context)

    response = http.post('/simulate/pending', query_string={'context': context}, json={})

    r = response.json
    listed = keys([*r['placements'], *r['pending'], *r['gated']])
    assert len(listed) == len(set(listed)) and set(listed) == cluster.on({None})
    cluster.carry_out(r['placements'])
    cluster.assert_room()


@pytest.mark.parametrize('context', CONTEXTS)
def test_replicas_of_every_workload_overfill_no_node(http, registry, context):
    pods = Cluster(registry, context).pods.values()
    workloads = {(p.namespace, p.owner_kind, p.owner_name) for p in pods if p.owner_name and p.owner_kind not in NODE_BOUND}
    assert workloads
    for namespace, kind, name in sorted(workloads):
        cluster = Cluster(registry, context)

        r = get(http, f'/simulate/replicas/{namespace}/{kind}/{name}', context, count=20)

        template = cluster.pods[(namespace, r['template']['pod'])]
        assert len(r['placements']) == len(r['evicts']) == r['placed'] <= 20
        for node, evicts in zip(r['placements'], r['evicts']):
            for victim in evicts:
                cluster.evict(victim, template.priority or 0, node)
            cluster.touched.add(node)
        cluster.assert_room(extra=[(node, template) for node in r['placements']])


@pytest.mark.parametrize('context', CONTEXTS)
def test_the_consolidation_plan_can_be_carried_out_without_evicting_others(http, registry, context):
    cluster = Cluster(registry, context)

    r = get(http, '/simulate/consolidation', context)

    for step in r['plan']:
        assert not any(p.get('evicts') for p in step['placements'])
        cluster.carry_out(step['placements'])
    removed = {step['node'] for step in r['plan']}
    assert all(cluster.pods[k].owner_kind in NODE_BOUND for k in cluster.on(removed))
    cluster.touched -= removed
    cluster.assert_room()


@pytest.mark.parametrize('margin', [0, 20, 150])
@pytest.mark.parametrize('context', CONTEXTS)
def test_rightsizing_covers_the_peak_and_its_plan_fits_the_suggested_requests(http, registry, context, margin):
    cluster = Cluster(registry, context)

    r = get(http, '/simulate/rightsizing', context, margin=margin)

    assert r['before'] == get(http, '/simulate/consolidation', context)
    assert sum(w['pods'] for w in r['workloads']) == len(cluster.pods)
    own = defaultdict(list)
    for p in cluster.pods.values():
        own[(p.namespace, p.owner_kind, p.owner_name or p.name)].append(p)
    suggested = {}
    for w in r['workloads']:
        key = w['namespace'], w['kind'], w['name']
        suggested[key] = w
        if w['peak']:
            assert w['suggested']['cpu'] >= w['peak']['cpu'] * (1 + margin / 100) - 0.01
            limits = [sum(c.memory_limit for c in p.containers) for p in own[key] if all(c.memory_limit for c in p.containers)]
            assert w['suggested']['memory'] >= min(w['peak']['memory'] * (1 + margin / 100), *limits, float('inf')) - 0.01
            init = max((c.memory or 0 for p in own[key] for c in p.init_containers), default=0)
            assert w['suggested']['memory'] <= max(min(limits, default=float('inf')), init) + 0.01
    resized = {}
    for key, p in cluster.pods.items():
        w = suggested[(p.namespace, p.owner_kind, p.owner_name or p.name)]
        if w['peak']:
            resized[key] = w['suggested']['cpu'], w['suggested']['memory']
    for step in r['after']['plan']:
        cluster.carry_out(step['placements'])
    cluster.touched -= {step['node'] for step in r['after']['plan']}
    cluster.assert_room(resized=resized)


@pytest.mark.parametrize('path, status', [
    ('/simulate/outage?by=zone&value=%00', 404),
    ('/simulate/outage?by=zone&value=../../etc', 404),
    ('/simulate/outage?by=ZONE&value=eu-west-1a', 400),
    ('/simulate/outage?by=zone&value=', 400),
    ('/simulate/rightsizing?margin=0', 200),
    ('/simulate/rightsizing?margin=500', 200),
    ('/simulate/rightsizing?margin=500.1', 400),
    ('/simulate/rightsizing?margin=-0.1', 400),
    ('/simulate/rightsizing?margin=nan', 400),
    ('/simulate/rightsizing?margin=inf', 400),
    ('/simulate/rightsizing?margin=', 400),
])
def test_the_new_endpoints_validate_their_query(http, path, status):
    assert http.get(path).status_code == status


@pytest.mark.parametrize('priority, status', [
    (2147483647, 200), (-2147483648, 200), (None, 200),
    (2147483648, 400), (-2147483649, 400), ('1000', 400), (1.5, 400), (True, 400), ([], 400),
])
def test_the_fit_priority_is_an_int32(http, priority, status):
    assert http.post('/simulate/fit', json={'cpu': '100m', 'memory': '64Mi', 'priority': priority}).status_code == status
