import bitmath  # type: ignore
import pytest
from k8sfoam.src.utils.extractors import ResourcesExtractor
from pydash import py_ as _  # type: ignore
from k8sfoam.tests.common.mocks import (create_container, create_pod, create_node, create_taint, create_condition,
                                        create_toleration, create_owner)
from unittest.mock import MagicMock
from kubernetes.client import (V1Affinity, V1LabelSelector, V1LabelSelectorRequirement,  # type: ignore
                               V1NodeAffinity, V1NodeSelector, V1NodeSelectorRequirement, V1NodeSelectorTerm,
                               V1PodAffinity, V1PodAffinityTerm, V1PodAntiAffinity, V1PreferredSchedulingTerm,
                               V1TopologySpreadConstraint, V1WeightedPodAffinityTerm)


def test_should_extract_pod_resources_with_single_container_pod():
    # Given
    extractor = ResourcesExtractor()
    pod = create_pod('etcd', 'master', containers=[create_container('etcd', '100m', '1G')])

    # When
    pod_resources = extractor.extract_pod_requested_resources(pod)

    # Then
    assert pod_resources.name == 'etcd'
    assert pod_resources.node_name == 'master'
    assert _.head(pod_resources.containers).name == 'etcd'
    assert _.head(pod_resources.containers).cpu == 100
    assert _.head(pod_resources.containers).memory == bitmath.GB(1).kB
    assert pod_resources.cpu == 100
    assert pod_resources.memory == bitmath.GB(1).kB
    assert pod_resources.init_containers == []


def test_should_extract_the_scheduling_gates_of_an_unbound_pod():
    # Given
    gate = MagicMock()
    gate.name = 'kueue.x-k8s.io/admission'
    gated = create_pod('import', None, containers=[create_container('import', '1', '1G')], scheduling_gates=[gate])
    plain = create_pod('web', 'node-1', containers=[create_container('web', '1', '1G')])

    # When
    extractor = ResourcesExtractor()
    gated_resources, plain_resources = (extractor.extract_pod_requested_resources(p) for p in (gated, plain))

    # Then
    assert gated_resources.node_name is None
    assert gated_resources.scheduling_gates == ['kueue.x-k8s.io/admission']
    assert plain_resources.scheduling_gates == []


def test_should_extract_the_priority_of_a_pod():
    # Given
    ranked = create_pod('dns', 'node-1', priority=2000000000, priority_class='system-cluster-critical',
                        preemption_policy='PreemptLowerPriority')
    plain = create_pod('web', 'node-1')

    # When
    extractor = ResourcesExtractor()
    ranked_resources, plain_resources = (extractor.extract_pod_requested_resources(p) for p in (ranked, plain))

    # Then
    assert ranked_resources[-3:] == (2000000000, 'system-cluster-critical', 'PreemptLowerPriority')
    assert plain_resources[-3:] == (None, None, None)


def test_should_extract_pod_resources_with_multi_container_pod():
    # Given
    extractor = ResourcesExtractor()
    pod = create_pod('etcd', 'master', containers=[create_container('etcd', '100m', '1G'), create_container('side', '50m', '100Mi')])

    # When
    pod_resources = extractor.extract_pod_requested_resources(pod)

    # Then
    assert pod_resources.name == 'etcd'
    assert pod_resources.node_name == 'master'
    assert _.head(pod_resources.containers).name == 'etcd'
    assert _.head(pod_resources.containers).cpu == 100
    assert _.head(pod_resources.containers).memory == bitmath.GB(1).kB
    assert pod_resources.containers[1].name == 'side'
    assert pod_resources.containers[1].cpu == 50
    assert pod_resources.containers[1].memory == bitmath.MiB(100).kB
    assert pod_resources.cpu == 150
    assert pod_resources.memory == bitmath.GB(1).kB + bitmath.MiB(100).kB
    assert pod_resources.init_containers == []


def test_should_extract_pod_resources_where_container_doesnt_have_resources_specified():
    # Given
    extractor = ResourcesExtractor()
    container = MagicMock()
    resources = MagicMock()
    container.resources = resources
    resources.request = None
    pod = create_pod('etcd', 'master', containers=[container])

    # When
    pod_resources = extractor.extract_pod_requested_resources(pod)

    # Then
    assert pod_resources.name == 'etcd'
    assert pod_resources.node_name == 'master'
    assert _.head(pod_resources.containers).cpu == 0
    assert _.head(pod_resources.containers).memory == 0


def test_should_extract_node_resources():
    # Given
    extractor = ResourcesExtractor()
    node = create_node('minikube', '2', '8162156Ki')

    # When
    node_resources = extractor.extract_node_resources(node)

    # Then
    assert node_resources.name == 'minikube'
    assert node_resources.cpu == 2000


def test_should_extract_node_labels():
    # Given
    extractor = ResourcesExtractor()
    labels = {'topology.kubernetes.io/zone': 'us-east-1a', 'karpenter.sh/nodepool': 'general'}
    node = create_node('worker-1', '2', '8162156Ki', labels=labels)

    # When
    node_resources = extractor.extract_node_resources(node)

    # Then
    assert node_resources.labels == labels


def test_should_extract_node_with_no_labels_as_empty_dict():
    # Given
    extractor = ResourcesExtractor()
    node = create_node('minikube', '2', '8162156Ki')

    # When
    node_resources = extractor.extract_node_resources(node)

    # Then
    assert node_resources.labels == {}


# --- Init container tests ---

def test_effective_cpu_when_no_init_containers():
    # Regular: 100m + 200m = 300m — no init containers
    extractor = ResourcesExtractor()
    pod = create_pod('pod', 'node',
                     containers=[create_container('a', '100m', '100Mi'),
                                 create_container('b', '200m', '200Mi')])

    result = extractor.extract_pod_requested_resources(pod)

    assert result.cpu == 300
    assert result.init_containers == []


def test_effective_cpu_when_init_container_less_than_regular_sum():
    # Init: 200m < Regular sum: 300m → effective = 300m
    extractor = ResourcesExtractor()
    pod = create_pod('pod', 'node',
                     containers=[create_container('a', '100m', '100Mi'),
                                 create_container('b', '200m', '200Mi')],
                     init_containers=[create_container('init-a', '200m', '50Mi')])

    result = extractor.extract_pod_requested_resources(pod)

    assert result.cpu == 300
    assert len(result.init_containers) == 1
    assert result.init_containers[0].name == 'init-a'
    assert result.init_containers[0].cpu == 200


def test_effective_cpu_when_init_container_greater_than_regular_sum():
    # Init: 500m > Regular sum: 300m → effective = 500m
    extractor = ResourcesExtractor()
    pod = create_pod('pod', 'node',
                     containers=[create_container('a', '100m', '100Mi'),
                                 create_container('b', '200m', '200Mi')],
                     init_containers=[create_container('init-a', '500m', '50Mi')])

    result = extractor.extract_pod_requested_resources(pod)

    assert result.cpu == 500
    assert result.init_containers[0].cpu == 500


def test_effective_cpu_with_multiple_init_containers_takes_max():
    # Init containers: 500m and 300m → max = 500m; Regular: 100m → effective = 500m
    extractor = ResourcesExtractor()
    pod = create_pod('pod', 'node',
                     containers=[create_container('a', '100m', '100Mi')],
                     init_containers=[create_container('init-a', '500m', '50Mi'),
                                      create_container('init-b', '300m', '30Mi')])

    result = extractor.extract_pod_requested_resources(pod)

    assert result.cpu == 500
    assert len(result.init_containers) == 2


def test_effective_cpu_when_init_container_has_no_resource_requests():
    # Init container with no requests → treated as 0; Regular: 100m → effective = 100m
    extractor = ResourcesExtractor()
    init_container = MagicMock()
    init_resources = MagicMock()
    init_resources.requests = None
    init_container.resources = init_resources

    pod = create_pod('pod', 'node',
                     containers=[create_container('a', '100m', '100Mi')],
                     init_containers=[init_container])

    result = extractor.extract_pod_requested_resources(pod)

    assert result.cpu == 100
    assert len(result.init_containers) == 1
    assert result.init_containers[0].cpu == 0


def test_effective_memory_when_init_container_dominates():
    # Init: 500Mi > Regular: 100Mi + 100Mi = 200Mi → effective = 500Mi
    extractor = ResourcesExtractor()
    pod = create_pod('pod', 'node',
                     containers=[create_container('a', '100m', '100Mi'),
                                 create_container('b', '100m', '100Mi')],
                     init_containers=[create_container('init-a', '50m', '500Mi')])

    result = extractor.extract_pod_requested_resources(pod)

    assert result.memory == bitmath.MiB(500).kB


# --- Selector metadata tests (namespace / labels / QoS) ---

def test_should_extract_pod_selector_metadata():
    # Given
    extractor = ResourcesExtractor()
    pod = create_pod('etcd', 'master', containers=[create_container('etcd', '100m', '1G')],
                     namespace='kube-system', labels={'app': 'etcd', 'tier': 'control-plane'},
                     qos_class='Guaranteed')

    # When
    pod_resources = extractor.extract_pod_requested_resources(pod)

    # Then
    assert pod_resources.namespace == 'kube-system'
    assert pod_resources.labels == {'app': 'etcd', 'tier': 'control-plane'}
    assert pod_resources.qos_class == 'Guaranteed'


def test_should_extract_pod_with_no_labels_as_empty_dict():
    # Given — pod.metadata.labels is None whenever no label is set
    extractor = ResourcesExtractor()
    pod = create_pod('etcd', 'master', containers=[create_container('etcd', '100m', '1G')], labels=None)

    # When
    pod_resources = extractor.extract_pod_requested_resources(pod)

    # Then
    assert pod_resources.labels == {}


def test_should_extract_pod_with_no_qos_class_as_none():
    # Given — pod.status.qos_class is None on pods the kubelet has not admitted yet
    extractor = ResourcesExtractor()
    pod = create_pod('etcd', 'master', containers=[create_container('etcd', '100m', '1G')], qos_class=None)

    # When
    pod_resources = extractor.extract_pod_requested_resources(pod)

    # Then
    assert pod_resources.qos_class is None


# --- Node health tests (cordon / taints / conditions) ---

def test_should_extract_healthy_node_as_schedulable():
    # Given
    extractor = ResourcesExtractor()
    node = create_node('minikube', '2', '8162156Ki')

    # When
    node_resources = extractor.extract_node_resources(node)

    # Then
    assert node_resources.unschedulable is False
    assert node_resources.taints == []
    assert node_resources.conditions == {'MemoryPressure': False, 'DiskPressure': False,
                                         'PIDPressure': False, 'Ready': True}


def test_should_extract_cordoned_node():
    # Given
    extractor = ResourcesExtractor()
    node = create_node('minikube', '2', '8162156Ki', unschedulable=True)

    # When
    node_resources = extractor.extract_node_resources(node)

    # Then
    assert node_resources.unschedulable is True


def test_should_extract_node_taints():
    # Given
    extractor = ResourcesExtractor()
    taints = [create_taint('nvidia.com/gpu', 'true', 'NoSchedule'),
              create_taint('spot', None, 'PreferNoSchedule')]
    node = create_node('gpu-1', '2', '8162156Ki', taints=taints)

    # When
    node_resources = extractor.extract_node_resources(node)

    # Then — PreferNoSchedule is kept; it never marks the node but the detail view lists it
    assert node_resources.taints == [{'key': 'nvidia.com/gpu', 'value': 'true', 'effect': 'NoSchedule'},
                                     {'key': 'spot', 'value': None, 'effect': 'PreferNoSchedule'}]


def test_should_drop_the_cordon_taint_kubernetes_adds_itself():
    # Given — cordoning sets both spec.unschedulable and this taint
    extractor = ResourcesExtractor()
    taints = [create_taint('node.kubernetes.io/unschedulable', None, 'NoSchedule'),
              create_taint('gpu-only', None, 'NoSchedule')]
    node = create_node('minikube', '2', '8162156Ki', unschedulable=True, taints=taints)

    # When
    node_resources = extractor.extract_node_resources(node)

    # Then — reporting it too would mark the node twice for one fact
    assert node_resources.taints == [{'key': 'gpu-only', 'value': None, 'effect': 'NoSchedule'}]


def test_should_extract_pressure_conditions_as_booleans():
    # Given
    extractor = ResourcesExtractor()
    conditions = [create_condition('MemoryPressure', 'True'),
                  create_condition('DiskPressure', 'False'),
                  create_condition('PIDPressure', 'True'),
                  create_condition('Ready', 'True')]
    node = create_node('minikube', '2', '8162156Ki', conditions=conditions)

    # When
    node_resources = extractor.extract_node_resources(node)

    # Then
    assert node_resources.conditions == {'MemoryPressure': True, 'DiskPressure': False,
                                         'PIDPressure': True, 'Ready': True}


def test_should_extract_unknown_ready_condition_as_not_ready():
    # Given — 'Unknown' means the API server stopped hearing from the kubelet
    extractor = ResourcesExtractor()
    node = create_node('minikube', '2', '8162156Ki', conditions=[create_condition('Ready', 'Unknown')])

    # When
    node_resources = extractor.extract_node_resources(node)

    # Then
    assert node_resources.conditions['Ready'] is False


def test_should_extract_node_reporting_no_conditions_as_ready():
    # Given — absent is not the same as False; never invent an outage
    extractor = ResourcesExtractor()
    node = create_node('minikube', '2', '8162156Ki', conditions=[])

    # When
    node_resources = extractor.extract_node_resources(node)

    # Then
    assert node_resources.conditions['Ready'] is True
    assert node_resources.conditions['MemoryPressure'] is False


def test_should_extract_container_memory_limit():
    # Given
    extractor = ResourcesExtractor()
    pod = create_pod('web', 'master', containers=[create_container('web', '100m', '128Mi', memory_limit='256Mi')])

    # When
    pod_resources = extractor.extract_pod_requested_resources(pod)

    # Then
    assert _.head(pod_resources.containers).memory_limit == float(bitmath.MiB(256).kB)


def test_container_without_limits_has_no_memory_limit():
    # Given — the API reports limits as None when none are set
    extractor = ResourcesExtractor()
    pod = create_pod('web', 'master', containers=[create_container('web', '100m', '128Mi')])

    # When
    pod_resources = extractor.extract_pod_requested_resources(pod)

    # Then
    assert _.head(pod_resources.containers).memory_limit is None


# --- Quantity parsing ---

# Every form here is what the API server returns, which rewrites requests into
# canonical form: 0.1Gi comes back as millibytes, 100k stays 100k.
@pytest.mark.parametrize('memory, kb', [
    ('100k', 100.0),                   # lower-case k is the SI kilo
    ('107374182400m', 107374.1824),    # 0.1Gi: not a whole number of bytes
    ('1e3', 1.0),                      # exponent form
    ('128974848', 128974.848),         # plain bytes
    ('129M', 129000.0),
])
def test_should_parse_every_memory_quantity_form(memory, kb):
    # Given
    extractor = ResourcesExtractor()
    pod = create_pod('web', 'master', containers=[create_container('web', '100m', memory, memory_limit=memory)])

    # When
    pod_resources = extractor.extract_pod_requested_resources(pod)

    # Then
    assert pod_resources.memory == kb
    assert _.head(pod_resources.containers).memory_limit == kb


@pytest.mark.parametrize('cpu, millicores', [('250m', 250), ('0.5', 500), ('2', 2000), ('1.0005', 1001)])
def test_should_parse_cpu_to_millicores_rounding_up_like_the_scheduler(cpu, millicores):
    # Given
    extractor = ResourcesExtractor()
    node = create_node('minikube', cpu, '1Gi')

    # When
    node_resources = extractor.extract_node_resources(node)

    # Then
    assert node_resources.cpu == millicores


# --- Native sidecars (init containers with restartPolicy: Always) ---

def test_sidecar_runs_alongside_the_regular_containers():
    # Given — the proxy starts before the app and keeps running with it
    extractor = ResourcesExtractor()
    pod = create_pod('pod', 'node',
                     containers=[create_container('app', '100m', '100Mi')],
                     init_containers=[create_container('proxy', '50m', '50Mi', restart_policy='Always')])

    # When
    result = extractor.extract_pod_requested_resources(pod)

    # Then — summed like a regular container, and shown and audited as one
    assert result.cpu == 150
    assert result.memory == pytest.approx(float(bitmath.MiB(150).kB))
    assert [c.name for c in result.containers] == ['app', 'proxy']
    assert result.init_containers == []


def test_init_container_after_a_sidecar_runs_next_to_it():
    # Given — migrate (200m) runs while the proxy (50m) is already up
    extractor = ResourcesExtractor()
    pod = create_pod('pod', 'node',
                     containers=[create_container('app', '100m', '100Mi')],
                     init_containers=[create_container('proxy', '50m', '50Mi', restart_policy='Always'),
                                      create_container('migrate', '200m', '10Mi')])

    # When
    result = extractor.extract_pod_requested_resources(pod)

    # Then — max(app + proxy, proxy + migrate) per resource
    assert result.cpu == 250
    assert result.memory == pytest.approx(float(bitmath.MiB(150).kB))
    assert [c.name for c in result.init_containers] == ['migrate']


def test_init_container_before_a_sidecar_runs_alone():
    # Given — migrate finishes before the proxy starts
    extractor = ResourcesExtractor()
    pod = create_pod('pod', 'node',
                     containers=[create_container('app', '100m', '100Mi')],
                     init_containers=[create_container('migrate', '200m', '10Mi'),
                                      create_container('proxy', '50m', '50Mi', restart_policy='Always')])

    # When
    result = extractor.extract_pod_requested_resources(pod)

    # Then — max(app + proxy, migrate)
    assert result.cpu == 200
    assert result.memory == pytest.approx(float(bitmath.MiB(150).kB))


def test_should_extract_node_labels_and_pod_limit():
    # Given
    extractor = ResourcesExtractor()
    node = create_node('worker', '3800m', '15Gi', labels={'zone': 'a'}, pods='110')

    # When
    result = extractor.extract_node_resources(node)

    # Then
    assert result.labels == {'zone': 'a'}
    assert result.allocatable_pods == 110
    # pods is a slot count, not a requestable resource
    assert result.extended == {}


def test_node_without_pod_limit_or_labels_emits_neutral_values():
    # When
    result = ResourcesExtractor().extract_node_resources(create_node('worker', '4', '16Gi'))

    # Then
    assert result.labels == {}
    assert result.allocatable_pods is None
    assert result.provider_id is None


def test_should_extract_node_provider_id():
    node = create_node('worker', '4', '16Gi', provider_id='aws:///eu-west-1a/i-0abc')

    assert ResourcesExtractor().extract_node_resources(node).provider_id == 'aws:///eu-west-1a/i-0abc'


def test_should_extract_pod_scheduling_constraints():
    # Given
    extractor = ResourcesExtractor()
    pod = create_pod('web', 'node', containers=[create_container('app', '100m', '100Mi')],
                     node_selector={'zone': 'a'},
                     tolerations=[create_toleration('dedicated', 'Equal', 'gpu', 'NoSchedule')],
                     owner_kind='ReplicaSet')

    # When
    result = extractor.extract_pod_requested_resources(pod)

    # Then
    assert result.node_selector == {'zone': 'a'}
    assert result.tolerations == [{'key': 'dedicated', 'operator': 'Equal', 'value': 'gpu', 'effect': 'NoSchedule'}]
    assert result.owner_kind == 'ReplicaSet'


def test_should_extract_required_node_affinity():
    # Given — the preferred terms only score nodes, so they are left out
    affinity = V1Affinity(node_affinity=V1NodeAffinity(
        required_during_scheduling_ignored_during_execution=V1NodeSelector(node_selector_terms=[
            V1NodeSelectorTerm(match_expressions=[
                V1NodeSelectorRequirement(key='zone', operator='In', values=['a', 'b']),
                V1NodeSelectorRequirement(key='spot', operator='DoesNotExist')]),
            V1NodeSelectorTerm(match_fields=[
                V1NodeSelectorRequirement(key='metadata.name', operator='In', values=['node-1'])]),
        ]),
        preferred_during_scheduling_ignored_during_execution=[V1PreferredSchedulingTerm(
            weight=1, preference=V1NodeSelectorTerm(match_expressions=[
                V1NodeSelectorRequirement(key='disk', operator='In', values=['ssd'])]))],
    ))
    pod = create_pod('web', 'node', containers=[create_container('app', '100m', '100Mi')], affinity=affinity)

    # When
    result = ResourcesExtractor().extract_pod_requested_resources(pod)

    # Then
    assert result.node_affinity == [
        {'matchExpressions': [{'key': 'zone', 'operator': 'In', 'values': ['a', 'b']},
                              {'key': 'spot', 'operator': 'DoesNotExist', 'values': []}],
         'matchFields': []},
        {'matchExpressions': [],
         'matchFields': [{'key': 'metadata.name', 'operator': 'In', 'values': ['node-1']}]},
    ]


@pytest.mark.parametrize('affinity', [None, V1Affinity(), V1Affinity(node_affinity=V1NodeAffinity())])
def test_should_extract_no_node_affinity_when_none_is_required(affinity):
    # Given
    pod = create_pod('web', 'node', containers=[create_container('app', '100m', '100Mi')], affinity=affinity)

    # When
    result = ResourcesExtractor().extract_pod_requested_resources(pod)

    # Then
    assert result.node_affinity == []
    assert result.pod_affinity == []
    assert result.pod_anti_affinity == []


def test_should_extract_required_pod_affinity_and_anti_affinity():
    # Given
    zone_term = V1PodAffinityTerm(
        topology_key='topology.kubernetes.io/zone',
        label_selector=V1LabelSelector(match_labels={'app': 'cache'}, match_expressions=[
            V1LabelSelectorRequirement(key='tier', operator='NotIn', values=['batch'])]),
        namespaces=['shop'])
    host_term = V1PodAffinityTerm(topology_key='kubernetes.io/hostname',
                                  label_selector=V1LabelSelector(match_labels={'app': 'web'}),
                                  namespace_selector=V1LabelSelector())
    affinity = V1Affinity(
        pod_affinity=V1PodAffinity(required_during_scheduling_ignored_during_execution=[zone_term]),
        pod_anti_affinity=V1PodAntiAffinity(
            required_during_scheduling_ignored_during_execution=[host_term],
            preferred_during_scheduling_ignored_during_execution=[
                V1WeightedPodAffinityTerm(weight=1, pod_affinity_term=zone_term)]))
    pod = create_pod('web', 'node', containers=[create_container('app', '100m', '100Mi')], affinity=affinity)

    # When
    result = ResourcesExtractor().extract_pod_requested_resources(pod)

    # Then
    assert result.pod_affinity == [{
        'labelSelector': {'matchLabels': {'app': 'cache'},
                          'matchExpressions': [{'key': 'tier', 'operator': 'NotIn', 'values': ['batch']}]},
        'namespaces': ['shop'], 'namespaceSelector': None, 'topologyKey': 'topology.kubernetes.io/zone'}]
    assert result.pod_anti_affinity == [{
        'labelSelector': {'matchLabels': {'app': 'web'}, 'matchExpressions': []},
        'namespaces': [], 'namespaceSelector': {'matchLabels': {}, 'matchExpressions': []},
        'topologyKey': 'kubernetes.io/hostname'}]


def test_should_extract_do_not_schedule_topology_spread_constraints():
    # Given — ScheduleAnyway only scores nodes; matchLabelKeys narrows the selector to this revision
    constraints = [
        V1TopologySpreadConstraint(max_skew=1, topology_key='topology.kubernetes.io/zone',
                                   when_unsatisfiable='DoNotSchedule',
                                   label_selector=V1LabelSelector(match_labels={'app': 'web'}),
                                   match_label_keys=['pod-template-hash', 'absent'], min_domains=3),
        V1TopologySpreadConstraint(max_skew=2, topology_key='kubernetes.io/hostname',
                                   when_unsatisfiable='ScheduleAnyway',
                                   label_selector=V1LabelSelector(match_labels={'app': 'web'})),
        V1TopologySpreadConstraint(max_skew=1, topology_key='kubernetes.io/hostname',
                                   when_unsatisfiable='DoNotSchedule', node_affinity_policy='Ignore',
                                   node_taints_policy='Honor'),
    ]
    pod = create_pod('web', 'node', containers=[create_container('app', '100m', '100Mi')],
                     labels={'app': 'web', 'pod-template-hash': 'abc'}, topology_spread_constraints=constraints)

    # When
    result = ResourcesExtractor().extract_pod_requested_resources(pod)

    # Then
    assert result.topology_spread == [
        {'maxSkew': 1, 'topologyKey': 'topology.kubernetes.io/zone', 'minDomains': 3,
         'labelSelector': {'matchLabels': {'app': 'web'},
                           'matchExpressions': [{'key': 'pod-template-hash', 'operator': 'In', 'values': ['abc']}]},
         'nodeAffinityPolicy': 'Honor', 'nodeTaintsPolicy': 'Ignore'},
        {'maxSkew': 1, 'topologyKey': 'kubernetes.io/hostname', 'minDomains': None, 'labelSelector': None,
         'nodeAffinityPolicy': 'Ignore', 'nodeTaintsPolicy': 'Honor'},
    ]


def test_should_extract_no_topology_spread_when_unset():
    # Given
    pod = create_pod('web', 'node', containers=[create_container('app', '100m', '100Mi')])

    # When
    result = ResourcesExtractor().extract_pod_requested_resources(pod)

    # Then
    assert result.topology_spread == []


@pytest.mark.parametrize('owner_kind, annotations, expected', [
    (None, None, None),
    ('DaemonSet', None, 'DaemonSet'),
    ('Node', {'kubernetes.io/config.mirror': 'abc'}, 'Node'),
    (None, {'kubernetes.io/config.mirror': 'abc'}, 'Node'),
])
def test_should_extract_pod_owner_kind(owner_kind, annotations, expected):
    # Given
    pod = create_pod('p', 'node', containers=[create_container('app', '100m', '100Mi')],
                     owner_kind=owner_kind, annotations=annotations)

    # When
    result = ResourcesExtractor().extract_pod_requested_resources(pod)

    # Then
    assert result.owner_kind == expected
    assert result.node_selector == {}
    assert result.tolerations == []


@pytest.mark.parametrize('owner_kind, owner_name, labels, annotations, expected', [
    # A Deployment's ReplicaSet is <deployment>-<pod-template-hash>
    ('ReplicaSet', 'web-api-66b6c48dd5', {'pod-template-hash': '66b6c48dd5'}, None, ('Deployment', 'web-api')),
    # A bare ReplicaSet has no hash label, or one that is not its name suffix
    ('ReplicaSet', 'web-api', None, None, ('ReplicaSet', 'web-api')),
    ('ReplicaSet', 'web-api-x', {'pod-template-hash': '66b6c48dd5'}, None, ('ReplicaSet', 'web-api-x')),
    ('StatefulSet', 'db', None, None, ('StatefulSet', 'db')),
    ('DaemonSet', 'fluentd', None, None, ('DaemonSet', 'fluentd')),
    ('Job', 'backup-28234560', None, None, ('Job', 'backup-28234560')),
    ('Node', 'cp-node', None, {'kubernetes.io/config.mirror': 'abc'}, ('Node', None)),
    (None, None, None, None, (None, None)),
])
def test_should_extract_pod_workload_identity(owner_kind, owner_name, labels, annotations, expected):
    # Given
    pod = create_pod('p', 'node', containers=[create_container('app', '100m', '100Mi')], labels=labels,
                     owner_kind=owner_kind, owner_name=owner_name, annotations=annotations)

    # When
    result = ResourcesExtractor().extract_pod_requested_resources(pod)

    # Then
    assert (result.owner_kind, result.owner_name) == expected


def test_the_controlling_owner_wins_over_the_first_one():
    # Given — a garbage-collection-only owner listed before the controller
    pod = create_pod('p', 'node', containers=[create_container('app', '100m', '100Mi')])
    pod.metadata.owner_references = [create_owner('ConfigMap', 'settings', controller=False),
                                     create_owner('StatefulSet', 'db')]

    # When
    result = ResourcesExtractor().extract_pod_requested_resources(pod)

    # Then
    assert (result.owner_kind, result.owner_name) == ('StatefulSet', 'db')


@pytest.mark.parametrize('controller', [False, None])
def test_pod_whose_owners_are_not_controllers_is_naked(controller):
    # Given — the owner only garbage-collects the pod; nothing recreates it after an eviction
    pod = create_pod('p', 'node', containers=[create_container('app', '100m', '100Mi')])
    pod.metadata.owner_references = [create_owner('ConfigMap', 'settings', controller=controller)]

    # When
    result = ResourcesExtractor().extract_pod_requested_resources(pod)

    # Then
    assert (result.owner_kind, result.owner_name) == (None, None)


def test_gpu_set_as_limit_only_counts_as_request():
    # Given — the API allows extended resources in limits alone
    extractor = ResourcesExtractor()
    pod = create_pod('train', 'gpu-node', containers=[
        create_container('train', '1', '1Gi', extra_limits={'nvidia.com/gpu': '2'})])

    # When
    pod_resources = extractor.extract_pod_requested_resources(pod)

    # Then
    assert pod_resources.containers[0].extended == {'nvidia.com/gpu': 2}
    assert pod_resources.extended == {'nvidia.com/gpu': 2}


def test_extended_request_wins_over_limit():
    # Given
    extractor = ResourcesExtractor()
    pod = create_pod('app', 'node', containers=[
        create_container('app', '1', '1Gi', extra_requests={'ephemeral-storage': '1G'},
                         extra_limits={'ephemeral-storage': '2G'})])

    # When
    pod_resources = extractor.extract_pod_requested_resources(pod)

    # Then
    assert pod_resources.extended == {'ephemeral-storage': bitmath.GB(1).kB}


@pytest.mark.parametrize("name, quantity, expected", [
    ('ephemeral-storage', '1Gi', bitmath.GiB(1).kB),
    ('hugepages-2Mi', '512Mi', bitmath.MiB(512).kB),
    ('hugepages-1Gi', '2Gi', bitmath.GiB(2).kB),
    ('amd.com/gpu', '1', 1),
])
def test_should_convert_extended_quantities(name, quantity, expected):
    # Given
    extractor = ResourcesExtractor()
    pod = create_pod('app', 'node', containers=[create_container('app', '1', '1Gi', extra_requests={name: quantity})])

    # When
    pod_resources = extractor.extract_pod_requested_resources(pod)

    # Then
    assert pod_resources.extended == {name: expected}


def test_extended_resources_follow_the_init_and_sidecar_rule():
    # Given — sidecar 1 GPU runs next to the 2-GPU init container, then next to the 1-GPU app
    extractor = ResourcesExtractor()
    pod = create_pod('app', 'node',
                     containers=[create_container('app', '1', '1Gi', extra_limits={'nvidia.com/gpu': '1'})],
                     init_containers=[
                         create_container('side', '0', '0', restart_policy='Always', extra_limits={'nvidia.com/gpu': '1'}),
                         create_container('warmup', '0', '0', extra_limits={'nvidia.com/gpu': '2'})])

    # When
    pod_resources = extractor.extract_pod_requested_resources(pod)

    # Then — max(app 1 + side 1, side 1 + warmup 2)
    assert pod_resources.extended == {'nvidia.com/gpu': 3}


def test_node_reads_allocatable_and_skips_non_requestable_keys():
    # Given
    extractor = ResourcesExtractor()
    node = create_node('gpu-node', '8', '32Gi', extended={
        'nvidia.com/gpu': '4', 'ephemeral-storage': '100G', 'hugepages-2Mi': '0',
        'pods': '110', 'attachable-volumes-aws-ebs': '39'})

    # When
    node_resources = extractor.extract_node_resources(node)

    # Then
    assert node_resources.cpu == 8000
    assert node_resources.extended == {'nvidia.com/gpu': 4, 'ephemeral-storage': bitmath.GB(100).kB, 'hugepages-2Mi': 0}


def test_should_extract_a_budget_without_status_as_allowing_no_disruptions():
    # Given — the disruption controller has not processed the budget yet
    from kubernetes.client import V1ObjectMeta, V1PodDisruptionBudget, V1PodDisruptionBudgetSpec  # type: ignore
    pdb = V1PodDisruptionBudget(metadata=V1ObjectMeta(name='fresh', namespace='shop'),
                                spec=V1PodDisruptionBudgetSpec(selector=V1LabelSelector()), status=None)

    # When
    budget = ResourcesExtractor().extract_disruption_budget(pdb)

    # Then — an empty selector selects every pod of the namespace (policy/v1), and nothing may be evicted
    assert budget.disruptions_allowed == 0
    assert budget.selector == {'matchLabels': {}, 'matchExpressions': []}
