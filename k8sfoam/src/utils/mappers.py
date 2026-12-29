from collections import Counter, defaultdict
from k8sfoam.src.common.dtos import NodeResources, PodResources
from k8sfoam.src.common.node_status import node_warnings, stranded_devices
from k8sfoam.src.common.node_topology import node_topology
from k8sfoam.src.common.pod_audit import pod_findings, workload_findings
from k8sfoam.src.pricing import PriceBook, provider_of
from typing import Callable, Iterator, Optional


def _value_getter(resource: str) -> Callable:
    """Read one resource off any DTO: a field for cpu/memory, the extended map otherwise."""
    if resource in ('cpu', 'memory'):
        return lambda dto: getattr(dto, resource) or 0
    return lambda dto: (dto.extended or {}).get(resource, 0)


class FoamTreeMapper():
    def __init__(self, node_resources: Iterator[NodeResources], pod_resources: list[PodResources],
                 prices: Optional[PriceBook] = None):
        self.__prices = prices
        # Materialised: available_resources() and transform() both walk the nodes.
        self.__nodes = list(node_resources)
        # Grouped once: scanning every pod for every node was O(nodes x pods).
        self.__pods_by_node: dict = defaultdict(list)
        for pod in pod_resources:
            self.__pods_by_node[pod.node_name].append(pod)
        self.__workload_findings = workload_findings(self.__pods_by_workload(), {n.name: n for n in self.__nodes})

    def __pods_by_workload(self) -> dict:
        """Scheduled pods grouped by (namespace, kind, name) of their workload.

        Pending pods reserve nothing on any node, so they never count as a replica.
        Static and naked pods have no workload to share.
        """
        groups: dict = defaultdict(list)
        for node in self.__nodes:
            for pod in self.__pods_by_node.get(node.name, []):
                if pod.owner_kind not in (None, 'Node') and pod.owner_name:
                    groups[(pod.namespace, pod.owner_kind, pod.owner_name)].append(pod)
        return groups

    def __build_pod_groups(self, pod, value: Callable) -> list:
        """Build FoamTree child groups for a single pod."""
        groups = []

        # Regular containers
        for c in pod.containers:
            groups.append({
                'label': c.name,
                'weight': value(c),
                'extended': dict(c.extended or {}),
            })

        # Init containers (visually distinguished in grey)
        for c in pod.init_containers:
            if value(c) > 0:
                groups.append({
                    'label': f'{c.name} (init)',
                    'weight': value(c),
                    'color': '#aaaaaa',
                    'extended': dict(c.extended or {}),
                })

        return groups

    def __pod_metadata(self, pod, node) -> dict:
        """Selector and audit metadata added to every pod group, consumed by the frontend."""
        return {
            'namespace': pod.namespace,
            'labels': pod.labels or {},
            'qos': pod.qos_class,
            'hasInitContainers': len(pod.init_containers) > 0,
            'findings': pod_findings(pod, node) + self.__workload_findings.get((pod.namespace, pod.name), []),
            'extended': dict(pod.extended or {}),
            'owner': {'kind': pod.owner_kind, 'name': pod.owner_name} if pod.owner_kind else None,
            'priority': pod.priority or 0,
            'priorityClass': pod.priority_class,
            'preemptionPolicy': pod.preemption_policy,
        }

    def __node_usage(self, node) -> dict:
        """Summed pod requests on the node, for every resource the pods ask for."""
        used: dict = {}
        for pod in self.__pods_by_node.get(node.name, []):
            for name, amount in {'cpu': pod.cpu or 0, 'memory': pod.memory or 0, **(pod.extended or {})}.items():
                used[name] = used.get(name, 0) + amount
        return used

    def __node_metadata(self, node) -> dict:
        """Health metadata added to every node group, consumed by the frontend markers.

        `warnings` is the render-ready verdict; `taints`/`conditions` are the raw
        facts the focus overlay spells out; `topology` drives the zone / pool grouping.
        `price` is {hourly, source}, None when unpriced or no PriceBook was given.
        """
        taints = list(node.taints or [])
        conditions = dict(node.conditions or {})
        warnings = node_warnings(bool(node.unschedulable), taints, conditions)
        if stranded_devices(node, self.__node_usage(node)):
            warnings.append('stranded-devices')
        topology = node_topology(node.labels)
        price = self.__prices.price(provider_of(node.provider_id), topology['region'], topology['instanceType']) \
            if self.__prices is not None else None
        return {
            'unschedulable': bool(node.unschedulable),
            'taints': taints,
            'conditions': conditions,
            'warnings': warnings,
            'extended': dict(node.extended or {}),
            'topology': topology,
            'price': price,
        }

    def __pricing(self, nodes: list) -> Optional[dict]:
        """Snapshot date, live fetch errors and the cloud nodes left without a price.

        Nodes on no known cloud (kind, bare metal) are not "missing": nothing could price them.
        """
        if self.__prices is None:
            return None
        missing: Counter = Counter()
        for node, mapped in zip(self.__nodes, nodes):
            provider = provider_of(node.provider_id)
            if provider and mapped['price'] is None:
                missing[(provider, mapped['topology']['region'], mapped['topology']['instanceType'])] += 1
        return {**self.__prices.status(),
                'missing': [{'provider': p, 'region': r, 'instanceType': t, 'count': c}
                            for (p, r, t), c in sorted(missing.items(), key=str)]}

    def available_resources(self) -> list:
        """cpu and memory, then every extended resource some node can actually allocate."""
        extended = sorted({name for node in self.__nodes
                           for name, amount in (node.extended or {}).items() if amount > 0})
        return ['cpu', 'memory', *extended]

    def transform(self, resource: str) -> dict:
        value = _value_getter(resource)
        result: dict = {'groups': []}
        for node in self.__nodes:
            foam_pods = []
            used = 0
            for pod in self.__pods_by_node.get(node.name, []):
                foam_pods.append({'label': pod.name, 'weight': value(pod), 'groups': self.__build_pod_groups(pod, value),
                                  **self.__pod_metadata(pod, node)})
                used += value(pod)
            foam_pods.append({'label': 'empty', 'weight': value(node) - used, 'color': '#ffffff'})
            foam_node = {'label': node.name, 'weight': value(node), 'groups': foam_pods, **self.__node_metadata(node)}
            result['groups'].append(foam_node)
        return result

    def __container(self, c, init: bool) -> dict:
        return {'name': c.name, 'init': init, 'cpu': c.cpu or 0, 'memory': c.memory or 0,
                'extended': dict(c.extended or {})}

    def combined(self) -> dict:
        """Every node with cpu, memory and extended resources side by side, plus available_resources().

        `pendingPods` counts the unbound pods the scheduler is trying to place,
        i.e. without schedulingGates; the pending simulation says where they would go.
        `pricing` is __pricing(), None without a PriceBook.
        """
        nodes = []
        for node in self.__nodes:
            pods = []
            for pod in self.__pods_by_node.get(node.name, []):
                containers = [self.__container(c, False) for c in pod.containers]
                containers += [self.__container(c, True) for c in pod.init_containers
                               if c.cpu or c.memory or any((c.extended or {}).values())]
                pods.append({'name': pod.name, 'cpu': pod.cpu or 0, 'memory': pod.memory or 0,
                             'containers': containers, **self.__pod_metadata(pod, node)})
            nodes.append({'name': node.name, 'cpu': node.cpu or 0, 'memory': node.memory or 0,
                          'pods': pods, **self.__node_metadata(node)})
        pending = sum(1 for pod in self.__pods_by_node.get(None, []) if not pod.scheduling_gates)
        return {'resources': self.available_resources(), 'nodes': nodes, 'pendingPods': pending,
                'pricing': self.__pricing(nodes)}

    def transform_cpu_resources_to_foamtree(self) -> dict:
        return self.transform('cpu')

    def transform_memory_resources_to_foamtree(self) -> dict:
        return self.transform('memory')
