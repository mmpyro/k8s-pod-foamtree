from collections import namedtuple


# namespace/labels/qos_class back the frontend query bar (ns:, key=value, qos:).
# node_selector/tolerations/owner_kind back the scheduling simulator.
# owner_kind/owner_name identify the workload: a Deployment's ReplicaSet is
# resolved to the Deployment, and owner_name is None for static and naked pods.
# node_affinity holds the required nodeSelectorTerms as plain dicts
# ({matchExpressions, matchFields}); the preferred terms only score nodes.
# pod_affinity/pod_anti_affinity hold the required PodAffinityTerms
# ({labelSelector, namespaces, namespaceSelector, topologyKey}).
# topology_spread holds the DoNotSchedule topologySpreadConstraints ({maxSkew,
# topologyKey, labelSelector, minDomains, nodeAffinityPolicy, nodeTaintsPolicy}),
# with matchLabelKeys already folded into labelSelector.
# scheduling_gates names the spec.schedulingGates keeping an unbound pod out of the scheduler.
# priority is the resolved spec.priority (None counts as 0), priority_class the PriorityClass it
# came from; preemption_policy Never keeps the pod from evicting others.
# They are declared last with defaults so existing positional construction keeps working.
PodResources = namedtuple(
    'PodResources',
    'name node_name cpu memory containers init_containers namespace labels qos_class extended '
    'node_selector tolerations owner_kind owner_name node_affinity pod_affinity pod_anti_affinity topology_spread '
    'scheduling_gates priority priority_class preemption_policy',
    defaults=('', None, None, None, None, None, None, None, None, None, None, None, None, None, None, None)
)
# `extended` on every DTO maps a non-cpu/memory resource name (nvidia.com/gpu,
# ephemeral-storage, hugepages-2Mi) to a count, or to kB for byte-sized ones.
# memory_limit (kB, None when unset) backs the missing-limits audit rule.
ContainerResources = namedtuple('ContainerResources', 'name cpu memory memory_limit extended', defaults=(None, None))
# cpu/memory are the node's allocatable. unschedulable/taints/conditions back the
# node health markers (cordon, pressure, taints). labels back the zone / node pool
# grouping and the scheduling simulator; allocatable_pods is None when the node
# reports no pod limit. provider_id is spec.providerID (aws:///…, azure:///…,
# gce://…), which names the cloud for pricing. Declared last with defaults so
# existing positional construction keeps working.
# A PodDisruptionBudget, for the drain simulator: selector is a LabelSelector
# dict (None selects no pod), disruptions_allowed is the controller's status.
DisruptionBudget = namedtuple('DisruptionBudget', 'name namespace selector disruptions_allowed')
NodeResources = namedtuple(
    'NodeResources',
    'name cpu memory unschedulable taints conditions extended labels allocatable_pods provider_id',
    defaults=(False, None, None, None, None, None, None)
)
