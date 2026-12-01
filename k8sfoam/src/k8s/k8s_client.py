from functools import cache
from kubernetes import config, client  # type: ignore
from kubernetes.client.rest import ApiException  # type: ignore
from typing import List, Dict, Any, Optional, Iterator, Callable, Tuple
from k8sfoam.src.utils.extractors import ResourcesExtractor
from k8sfoam.src.common.dtos import DisruptionBudget, PodResources, NodeResources
from k8sfoam.src.common.resources import convert_cpu, convert_memory

DEFAULT_PAGE_SIZE = 500
# Terminated pods (Succeeded/Failed) keep their requests in the API
# but no longer reserve node resources, so exclude them.
ACTIVE_POD_SELECTOR = 'status.phase!=Succeeded,status.phase!=Failed'


@cache
def api_client(context: Optional[str]) -> Any:
    """One API client per kubeconfig context, built on first use.

    Loading the kubeconfig runs its exec plugin (e.g. `aws eks get-token`), which
    can take longer than the API calls themselves, so it must not happen per request.
    The client re-runs the plugin by itself once the token it returned expires.
    Kubeconfig edits to a context already in use apply after a restart.
    """
    return config.new_client_from_config(context=context)


@cache
def core_v1(context: Optional[str]) -> Any:
    return client.CoreV1Api(api_client(context))


@cache
def policy_v1(context: Optional[str]) -> Any:
    return client.PolicyV1Api(api_client(context))


METRICS_HINTS = {404: 'metrics-server is not installed', 503: 'metrics-server is not ready',
                 403: 'your kubeconfig user may not list metrics.k8s.io pods and nodes'}


@cache
def metrics_v1(context: Optional[str]) -> Any:
    return client.CustomObjectsApi(api_client(context))


def _usage(usage: Dict[str, str]) -> Dict[str, float]:
    """metrics.k8s.io quantities as millicores and decimal kB, the units of the requests."""
    return {'cpu': convert_cpu(usage.get('cpu') or '0'), 'memory': convert_memory(usage.get('memory') or '0')}


def list_usage(context: Optional[str]) -> Dict[str, Any]:
    """Live cpu/memory usage of every node and pod from metrics-server.

    `available` is False with a `reason` when the metrics API answers an error: 404 when
    metrics-server is not installed, 503 when it is down, 403 when RBAC denies it.
    Other errors (the API server unreachable) raise, as listing pods would.
    """
    api = metrics_v1(context)
    try:
        nodes = api.list_cluster_custom_object('metrics.k8s.io', 'v1beta1', 'nodes')['items']
        pods = api.list_cluster_custom_object('metrics.k8s.io', 'v1beta1', 'pods')['items']
    except ApiException as ex:
        hint = METRICS_HINTS.get(ex.status, ex.reason or 'error')
        return {'available': False, 'reason': f'metrics.k8s.io answered {ex.status}: {hint}', 'nodes': {}, 'pods': {}}
    pod_usage = {}
    for pod in pods:
        containers = [_usage(c.get('usage') or {}) for c in pod.get('containers') or []]
        pod_usage[f"{pod['metadata']['namespace']}/{pod['metadata']['name']}"] = {
            'cpu': sum(c['cpu'] for c in containers), 'memory': sum(c['memory'] for c in containers)}
    return {'available': True, 'reason': None, 'pods': pod_usage,
            'nodes': {n['metadata']['name']: _usage(n.get('usage') or {}) for n in nodes}}


def list_all(func: Callable[..., Any], page_size: int, **kwargs) -> Tuple[List[Any], Optional[str]]:
    """Every item of a LIST call, fetched `page_size` at a time.

    All pages come from one consistent snapshot, whose resourceVersion is
    returned too so a WATCH can resume exactly where the list ended.
    """
    items: List[Any] = []
    token = None
    while True:
        page = func(limit=page_size, _continue=token, **kwargs)
        items.extend(page.items)
        token = page.metadata._continue
        if not token:
            return items, page.metadata.resource_version


def list_disruption_budgets(context: Optional[str], page_size: int) -> Optional[List[DisruptionBudget]]:
    """Every PodDisruptionBudget of the context, or None when they cannot be read.

    A 403 (RBAC lets the viewer list pods but not PDBs) or 404 (no policy/v1)
    leaves drains unchecked rather than failing them.
    """
    try:
        pdbs, _ = list_all(policy_v1(context).list_pod_disruption_budget_for_all_namespaces, page_size)
    except ApiException as ex:
        if ex.status in (403, 404):
            return None
        raise
    extractor = ResourcesExtractor()
    return [extractor.extract_disruption_budget(pdb) for pdb in pdbs]


class K8sClient():
    def __init__(self, current_context: Optional[str] = None, page_size: int = DEFAULT_PAGE_SIZE,
                 timeout: Optional[float] = None):
        self.__current_context = current_context
        self.__page_size = page_size
        # Seconds per LIST request; None leaves the client's default (no timeout), as serve has always run.
        self.__timeout = {'_request_timeout': timeout} if timeout else {}
        self.__extractor = ResourcesExtractor()

    def get_node_resources(self) -> Iterator[NodeResources]:
        v1_client = core_v1(self.__current_context)
        nodes, _ = list_all(v1_client.list_node, self.__page_size, **self.__timeout)
        return map(lambda node: self.__extractor.extract_node_resources(node), nodes)

    def get_pod_resources(self) -> Iterator[PodResources]:
        v1_client = core_v1(self.__current_context)
        pods, _ = list_all(v1_client.list_pod_for_all_namespaces, self.__page_size, **self.__timeout,
                           field_selector=ACTIVE_POD_SELECTOR)
        return map(lambda pod: self.__extractor.extract_pod_requested_resources(pod), pods)

    def get_disruption_budgets(self) -> Optional[List[DisruptionBudget]]:
        return list_disruption_budgets(self.__current_context, self.__page_size)

    def get_usage(self) -> Dict[str, Any]:
        return list_usage(self.__current_context)

    def get_contexts(slef) -> List[Dict[str, Any]]:
        contexts, active = config.list_kube_config_contexts()
        return [{'context': context['name'], 'active': True if active['name'] == context['name'] else False} for context in contexts]

    @property
    def current_context(self) -> Optional[str]:
        return self.__current_context

    @current_context.setter
    def current_context(self, value: str) -> None:
        self.__current_context = value
