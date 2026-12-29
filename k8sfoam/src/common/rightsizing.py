"""Right-sizing what-if: requests suggested from peak usage, and the nodes they would free.

Pure functions over DTOs. The peaks come from usage_peaks.UsageSampler. A peak is
what the busiest pod of a workload used while the server watched, so a suggestion
is only as good as the time watched. Units follow the backend: CPU in millicores,
memory in decimal kB.
"""
import math
from collections import namedtuple
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Optional, Tuple
from k8sfoam.src.common.dtos import DisruptionBudget, NodeResources, PodResources
from k8sfoam.src.common.scheduler import free_capacity, simulate_consolidation

DEFAULT_MARGIN = 20.0
MAX_MARGIN = 500.0
# An idle pod still needs something to start with: 10m CPU, 16 MiB.
MIN_CPU = 10
MIN_MEMORY = 16 * 1024 * 1024 / 1000

# When usage was sampled. first/last are Unix times. `watched` is the seconds the
# samples cover: shorter than last - first when sampling paused in between.
Window = namedtuple('Window', 'first last samples watched')
# The most any single pod of a workload used, and when that was sampled.
Peak = namedtuple('Peak', 'cpu memory window')

WorkloadKey = Tuple[str, Optional[str], str]


def workload_key(pod: PodResources) -> WorkloadKey:
    """(namespace, owner kind, owner name); a naked or static pod is its own workload."""
    return pod.namespace, pod.owner_kind, pod.owner_name or pod.name


def describe_window(window: Window) -> Dict[str, Any]:
    first, last = (datetime.fromtimestamp(t, timezone.utc).isoformat(timespec='seconds') for t in (window.first, window.last))
    return {'firstSample': first, 'lastSample': last, 'samples': window.samples, 'watchedSeconds': round(window.watched)}


def _memory_limit(pods: List[PodResources]) -> float:
    """The most memory a pod may request: Kubernetes refuses a request above the limit.

    A container without a limit leaves its pod unbounded. Mid-rollout the lowest pod limit counts.
    """
    return min((sum(c.memory_limit for c in p.containers) for p in pods
                if p.containers and all(c.memory_limit for c in p.containers)), default=math.inf)


def suggest(peak: Peak, margin: float, pods: List[PodResources]) -> Dict[str, float]:
    """Requests per pod: the peak plus `margin` percent, above the floors and the init containers' requests.

    Memory stops at the pod's limit, even when that leaves less than the margin.
    Init containers finish before most samples, so their peak is unknown, and the
    scheduler reserves the larger of the two.
    """
    init = [c for p in pods for c in p.init_containers or []]
    memory = min(max(MIN_MEMORY, peak.memory * (100 + margin) / 100), _memory_limit(pods))
    return {'cpu': max(MIN_CPU, math.ceil(peak.cpu * (100 + margin) / 100), *(c.cpu or 0 for c in init)),
            'memory': max([memory, *(c.memory or 0 for c in init)])}


def _overcommitted(nodes: List[NodeResources], pods: List[PodResources]) -> set:
    return {name for name, free in free_capacity(nodes, pods).items() if free['cpu'] < 0 or free['memory'] < 0}


def simulate_rightsizing(nodes: Iterable[NodeResources], pods: Iterable[PodResources],
                         pdbs: Optional[Iterable[DisruptionBudget]], peaks: Dict[WorkloadKey, Peak],
                         window: Window, margin: float = DEFAULT_MARGIN) -> Dict[str, Any]:
    """simulate_consolidation() with today's requests and with the suggested ones.

    A suggestion may be higher than the request: leaving an overrunning workload
    as it is would promise room that is not there. A workload without a sample
    keeps its requests. `overcommittedNodes` would no longer hold the pods they
    run today once the raised requests apply.
    """
    nodes, pods = list(nodes), list(pods)
    pdbs = list(pdbs) if pdbs is not None else None
    members: Dict[WorkloadKey, List[PodResources]] = {}
    for pod in pods:
        members.setdefault(workload_key(pod), []).append(pod)

    suggestions: Dict[WorkloadKey, Dict[str, float]] = {}
    workloads = []
    for key in sorted(members, key=lambda k: (k[0], k[2], k[1] or '')):
        own, peak = members[key], peaks.get(key)
        # Pods of one workload can differ mid-rollout; the largest request stands for them.
        current = {'cpu': max(p.cpu or 0 for p in own), 'memory': max(p.memory or 0 for p in own)}
        if peak is not None:
            suggestions[key] = suggest(peak, margin, own)
        workloads.append({
            'namespace': key[0], 'kind': key[1], 'name': key[2], 'pods': len(own),
            'current': current,
            'peak': {'cpu': peak.cpu, 'memory': peak.memory} if peak else None,
            'suggested': suggestions.get(key, current),
            'changed': any({'cpu': p.cpu or 0, 'memory': p.memory or 0} != suggestions[key] for p in own) if peak else False,
            'window': describe_window(peak.window) if peak else None,
        })

    resized = [p._replace(**suggestions[workload_key(p)]) if workload_key(p) in suggestions else p for p in pods]
    return {
        'available': True, 'reason': None, 'margin': margin,
        'window': describe_window(window),
        'workloads': workloads,
        'unsampled': sum(1 for w in workloads if w['peak'] is None),
        'overcommittedNodes': sorted(_overcommitted(nodes, resized) - _overcommitted(nodes, pods)),
        'before': simulate_consolidation(nodes, pods, pdbs),
        'after': simulate_consolidation(nodes, resized, pdbs),
    }


def rightsizing_unavailable(reason: str, margin: float) -> Dict[str, Any]:
    """The answer when no usage was ever sampled, e.g. without metrics-server."""
    return {'available': False, 'reason': reason, 'margin': margin, 'window': None, 'workloads': [], 'unsampled': 0,
            'overcommittedNodes': [], 'before': None, 'after': None}
