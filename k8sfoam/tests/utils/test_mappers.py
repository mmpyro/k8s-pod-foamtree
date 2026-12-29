import bitmath  # type: ignore
from k8sfoam.src.utils.mappers import FoamTreeMapper
from k8sfoam.src.common.dtos import NodeResources, PodResources, ContainerResources
from k8sfoam.src.utils.extractors import ResourcesExtractor
from k8sfoam.tests.common.mocks import create_container, create_pod
from pydash import py_ as _  # type: ignore


def test_should_return_foam_tree_map_of_cpu_resources():
    # Given
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB))]
    containers = [ContainerResources('etcd', 100, float(bitmath.MB(100).kB)), ContainerResources('side', 50, float(bitmath.MB(50).kB))]
    pods = [PodResources('etcd', 'minikube', 150, float(bitmath.MB(150).kB), containers, [])]
    mapper = FoamTreeMapper(node, pods)

    # When
    foamtree = mapper.transform_cpu_resources_to_foamtree()
    node_foam = _.find(foamtree['groups'], lambda item: item['label'] == 'minikube')
    pod_foam = _.find(node_foam['groups'], lambda item: item['label'] == 'etcd')
    empty_foam = _.find(node_foam['groups'], lambda item: item['label'] == 'empty')
    etcd_foam = _.find(pod_foam['groups'], lambda item: item['label'] == 'etcd')
    side_foam = _.find(pod_foam['groups'], lambda item: item['label'] == 'side')

    # Then
    assert node_foam['weight'] == 2000
    assert pod_foam['weight'] == 150
    assert empty_foam['weight'] == 1850
    assert empty_foam['color'] == '#ffffff'
    assert etcd_foam['weight'] == 100
    assert side_foam['weight'] == 50


def test_should_return_foam_tree_map_of_memory_resources():
    # Given
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB))]
    containers = [ContainerResources('etcd', 100, float(bitmath.MB(100).kB)), ContainerResources('side', 50, float(bitmath.MB(50).kB))]
    pods = [PodResources('etcd', 'minikube', 150, float(bitmath.MB(150).kB), containers, [])]
    mapper = FoamTreeMapper(node, pods)
    not_allocated_memory = float(bitmath.GB(1).kB) - float(bitmath.MB(150).kB)

    # When
    foamtree = mapper.transform_memory_resources_to_foamtree()
    node_foam = _.find(foamtree['groups'], lambda item: item['label'] == 'minikube')
    pod_foam = _.find(node_foam['groups'], lambda item: item['label'] == 'etcd')
    empty_foam = _.find(node_foam['groups'], lambda item: item['label'] == 'empty')
    etcd_foam = _.find(pod_foam['groups'], lambda item: item['label'] == 'etcd')
    side_foam = _.find(pod_foam['groups'], lambda item: item['label'] == 'side')

    # Then
    assert node_foam['weight'] == float(bitmath.GB(1).kB)
    assert pod_foam['weight'] == float(bitmath.MB(150).kB)
    assert empty_foam['weight'] == not_allocated_memory
    assert empty_foam['color'] == '#ffffff'
    assert etcd_foam['weight'] == float(bitmath.MB(100).kB)
    assert side_foam['weight'] == float(bitmath.MB(50).kB)


def test_init_containers_rendered_as_grey_children_in_cpu_foamtree():
    # Given — init container dominates: effective CPU = 500m
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB))]
    containers = [ContainerResources('app', 100, float(bitmath.MB(100).kB))]
    init_containers = [ContainerResources('init-db', 500, float(bitmath.MB(50).kB))]
    pods = [PodResources('my-pod', 'minikube', 500, float(bitmath.MB(100).kB), containers, init_containers)]
    mapper = FoamTreeMapper(node, pods)

    # When
    foamtree = mapper.transform_cpu_resources_to_foamtree()
    node_foam = _.find(foamtree['groups'], lambda item: item['label'] == 'minikube')
    pod_foam = _.find(node_foam['groups'], lambda item: item['label'] == 'my-pod')
    app_foam = _.find(pod_foam['groups'], lambda item: item['label'] == 'app')
    init_foam = _.find(pod_foam['groups'], lambda item: item['label'] == 'init-db (init)')

    # Then
    assert pod_foam['weight'] == 500
    assert app_foam['weight'] == 100
    assert init_foam is not None
    assert init_foam['weight'] == 500
    assert init_foam['color'] == '#aaaaaa'


def test_init_containers_with_zero_resource_not_rendered():
    # Given — init container has 0 CPU → should not appear as a child group
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB))]
    containers = [ContainerResources('app', 100, float(bitmath.MB(100).kB))]
    init_containers = [ContainerResources('init-noop', 0, 0)]
    pods = [PodResources('my-pod', 'minikube', 100, float(bitmath.MB(100).kB), containers, init_containers)]
    mapper = FoamTreeMapper(node, pods)

    # When
    foamtree = mapper.transform_cpu_resources_to_foamtree()
    node_foam = _.find(foamtree['groups'], lambda item: item['label'] == 'minikube')
    pod_foam = _.find(node_foam['groups'], lambda item: item['label'] == 'my-pod')
    init_foam = _.find(pod_foam['groups'], lambda item: 'init' in item['label'])

    # Then — zero-resource init containers must not pollute the foamtree
    assert init_foam is None


# --- Selector metadata carried onto every pod group ---

def test_pod_groups_carry_selector_metadata_in_cpu_foamtree():
    # Given
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB))]
    containers = [ContainerResources('app', 100, float(bitmath.MB(100).kB))]
    init_containers = [ContainerResources('init-db', 50, float(bitmath.MB(50).kB))]
    pods = [PodResources('web', 'minikube', 100, float(bitmath.MB(100).kB), containers, init_containers,
                         'kube-system', {'app': 'web'}, 'Guaranteed')]
    mapper = FoamTreeMapper(node, pods)

    # When
    foamtree = mapper.transform_cpu_resources_to_foamtree()
    node_foam = _.find(foamtree['groups'], lambda item: item['label'] == 'minikube')
    pod_foam = _.find(node_foam['groups'], lambda item: item['label'] == 'web')

    # Then — new keys are added, existing ones keep their shape
    assert pod_foam['weight'] == 100
    assert pod_foam['namespace'] == 'kube-system'
    assert pod_foam['labels'] == {'app': 'web'}
    assert pod_foam['qos'] == 'Guaranteed'
    assert pod_foam['hasInitContainers'] is True
    assert len(pod_foam['groups']) == 2


def test_pod_groups_carry_selector_metadata_in_memory_foamtree():
    # Given
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB))]
    containers = [ContainerResources('app', 100, float(bitmath.MB(100).kB))]
    pods = [PodResources('web', 'minikube', 100, float(bitmath.MB(100).kB), containers, [],
                         'default', {'env': 'prod'}, 'Burstable')]
    mapper = FoamTreeMapper(node, pods)

    # When
    foamtree = mapper.transform_memory_resources_to_foamtree()
    node_foam = _.find(foamtree['groups'], lambda item: item['label'] == 'minikube')
    pod_foam = _.find(node_foam['groups'], lambda item: item['label'] == 'web')

    # Then
    assert pod_foam['namespace'] == 'default'
    assert pod_foam['labels'] == {'env': 'prod'}
    assert pod_foam['qos'] == 'Burstable'
    assert pod_foam['hasInitContainers'] is False


def test_pod_groups_with_missing_labels_and_qos_emit_neutral_values():
    # Given — labels/qos are absent for pods the API reports without them
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB))]
    containers = [ContainerResources('app', 100, float(bitmath.MB(100).kB))]
    pods = [PodResources('web', 'minikube', 100, float(bitmath.MB(100).kB), containers, [],
                         'default', None, None)]
    mapper = FoamTreeMapper(node, pods)

    # When
    foamtree = mapper.transform_cpu_resources_to_foamtree()
    node_foam = _.find(foamtree['groups'], lambda item: item['label'] == 'minikube')
    pod_foam = _.find(node_foam['groups'], lambda item: item['label'] == 'web')

    # Then
    assert pod_foam['labels'] == {}
    assert pod_foam['qos'] is None


def test_empty_group_keeps_its_shape_and_carries_no_pod_metadata():
    # Given — the synthetic free-space group must stay exactly as it was
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB))]
    containers = [ContainerResources('app', 100, float(bitmath.MB(100).kB))]
    pods = [PodResources('web', 'minikube', 100, float(bitmath.MB(100).kB), containers, [],
                         'default', {'app': 'web'}, 'Burstable')]
    mapper = FoamTreeMapper(node, pods)

    # When
    foamtree = mapper.transform_cpu_resources_to_foamtree()
    node_foam = _.find(foamtree['groups'], lambda item: item['label'] == 'minikube')
    empty_foam = _.find(node_foam['groups'], lambda item: item['label'] == 'empty')

    # Then
    assert empty_foam == {'label': 'empty', 'weight': 1900, 'color': '#ffffff'}


# --- Node health metadata carried onto every node group ---

HEALTHY = {'MemoryPressure': False, 'DiskPressure': False, 'PIDPressure': False, 'Ready': True}


def test_node_group_carries_health_metadata_in_cpu_foamtree():
    # Given — a cordoned node also carrying a blocking taint
    taints = [{'key': 'gpu-only', 'value': None, 'effect': 'NoSchedule'}]
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB), True, taints,
                          {**HEALTHY, 'MemoryPressure': True})]
    pods = [PodResources('web', 'minikube', 100, float(bitmath.MB(100).kB),
                         [ContainerResources('app', 100, float(bitmath.MB(100).kB))], [])]
    mapper = FoamTreeMapper(node, pods)

    # When
    foamtree = mapper.transform_cpu_resources_to_foamtree()
    node_foam = _.find(foamtree['groups'], lambda item: item['label'] == 'minikube')

    # Then — existing keys keep their shape, new ones ride alongside
    assert node_foam['weight'] == 2000
    assert node_foam['unschedulable'] is True
    assert node_foam['taints'] == taints
    assert node_foam['conditions']['MemoryPressure'] is True
    assert node_foam['warnings'] == ['cordoned', 'memory-pressure', 'tainted']


def test_node_group_carries_health_metadata_in_memory_foamtree():
    # Given — both per-resource payloads must stay symmetric
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB), False, [],
                          {**HEALTHY, 'DiskPressure': True})]
    pods = [PodResources('web', 'minikube', 100, float(bitmath.MB(100).kB),
                         [ContainerResources('app', 100, float(bitmath.MB(100).kB))], [])]
    mapper = FoamTreeMapper(node, pods)

    # When
    foamtree = mapper.transform_memory_resources_to_foamtree()
    node_foam = _.find(foamtree['groups'], lambda item: item['label'] == 'minikube')

    # Then
    assert node_foam['unschedulable'] is False
    assert node_foam['warnings'] == ['disk-pressure']


def test_healthy_node_group_emits_no_warnings():
    # Given
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB), False, [], HEALTHY)]
    pods = [PodResources('web', 'minikube', 100, float(bitmath.MB(100).kB),
                         [ContainerResources('app', 100, float(bitmath.MB(100).kB))], [])]
    mapper = FoamTreeMapper(node, pods)

    # When
    foamtree = mapper.transform_cpu_resources_to_foamtree()
    node_foam = _.find(foamtree['groups'], lambda item: item['label'] == 'minikube')

    # Then
    assert node_foam['warnings'] == []
    assert node_foam['taints'] == []


def test_node_group_built_without_health_metadata_emits_neutral_values():
    # Given — positional construction from before this feature existed
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB))]
    pods = [PodResources('web', 'minikube', 100, float(bitmath.MB(100).kB),
                         [ContainerResources('app', 100, float(bitmath.MB(100).kB))], [])]
    mapper = FoamTreeMapper(node, pods)

    # When
    foamtree = mapper.transform_cpu_resources_to_foamtree()
    node_foam = _.find(foamtree['groups'], lambda item: item['label'] == 'minikube')

    # Then
    assert node_foam['unschedulable'] is False
    assert node_foam['taints'] == []
    assert node_foam['conditions'] == {}
    assert node_foam['warnings'] == []


def test_node_group_carries_topology_in_both_transforms():
    # Given
    labels = {'topology.kubernetes.io/zone': 'us-east-1a', 'eks.amazonaws.com/capacityType': 'SPOT'}
    node = [NodeResources('worker-1', 2000, float(bitmath.GB(1).kB), False, [], HEALTHY, labels=labels)]
    pods = [PodResources('web', 'worker-1', 100, float(bitmath.MB(100).kB),
                         [ContainerResources('app', 100, float(bitmath.MB(100).kB))], [])]
    mapper = FoamTreeMapper(node, pods)

    # When
    cpu_node = _.head(mapper.transform_cpu_resources_to_foamtree()['groups'])
    mem_node = _.head(mapper.transform_memory_resources_to_foamtree()['groups'])

    # Then
    assert cpu_node['topology'] == mem_node['topology'] == {
        'zone': 'us-east-1a', 'region': None, 'instanceType': None, 'nodePool': None, 'capacityType': 'spot',
    }


def test_node_group_built_without_labels_emits_empty_topology():
    # Given — positional construction from before this feature existed
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB))]
    mapper = FoamTreeMapper(node, [])

    # When
    node_foam = _.head(mapper.transform_cpu_resources_to_foamtree()['groups'])

    # Then
    assert set(node_foam['topology'].values()) == {None}


def test_pod_groups_carry_audit_findings_in_both_transforms():
    # Given — no requests and no limits at all
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB))]
    containers = [ContainerResources('app', 0, 0)]
    pods = [PodResources('bare', 'minikube', 0, 0, containers, [], owner_kind='DaemonSet', owner_name='bare')]
    mapper = FoamTreeMapper(node, pods)

    # When
    for foamtree in (mapper.transform_cpu_resources_to_foamtree(), mapper.transform_memory_resources_to_foamtree()):
        node_foam = _.find(foamtree['groups'], lambda item: item['label'] == 'minikube')
        pod_foam = _.find(node_foam['groups'], lambda item: item['label'] == 'bare')

        # Then
        assert pod_foam['findings'] == ['missing-requests', 'missing-limits']


def test_pods_land_on_their_own_node_and_unscheduled_pods_on_none():
    # Given — pods listed interleaved across nodes, plus one still Pending (no node yet)
    nodes = [NodeResources('a', 2000, float(bitmath.GB(1).kB)), NodeResources('b', 2000, float(bitmath.GB(1).kB))]
    app = [ContainerResources('app', 100, float(bitmath.MB(100).kB))]
    pods = [PodResources('a-1', 'a', 100, float(bitmath.MB(100).kB), app, []),
            PodResources('b-1', 'b', 100, float(bitmath.MB(100).kB), app, []),
            PodResources('pending', None, 100, float(bitmath.MB(100).kB), app, []),
            PodResources('a-2', 'a', 100, float(bitmath.MB(100).kB), app, [])]

    for transform in ('transform_cpu_resources_to_foamtree', 'transform_memory_resources_to_foamtree'):
        # When
        foamtree = getattr(FoamTreeMapper(iter(nodes), pods), transform)()

        # Then — list order kept within a node, free space last
        assert [[p['label'] for p in n['groups']] for n in foamtree['groups']] == [['a-1', 'a-2', 'empty'], ['b-1', 'empty']]


def _gpu_cluster():
    nodes = [NodeResources('gpu', 8000, float(bitmath.GB(32).kB), extended={'nvidia.com/gpu': 4}),
             NodeResources('cpu', 8000, float(bitmath.GB(32).kB), extended={'hugepages-2Mi': 0})]
    containers = [ContainerResources('train', 1000, float(bitmath.GB(4).kB), extended={'nvidia.com/gpu': 3})]
    pods = [PodResources('train', 'gpu', 1000, float(bitmath.GB(4).kB), containers, [], extended={'nvidia.com/gpu': 3})]
    return FoamTreeMapper(nodes, pods)


def test_should_list_only_resources_some_node_can_allocate():
    # When
    resources = _gpu_cluster().available_resources()

    # Then
    assert resources == ['cpu', 'memory', 'nvidia.com/gpu']


def test_should_return_foam_tree_map_of_an_extended_resource():
    # When
    foamtree = _gpu_cluster().transform('nvidia.com/gpu')
    gpu_node = _.find(foamtree['groups'], lambda item: item['label'] == 'gpu')
    cpu_node = _.find(foamtree['groups'], lambda item: item['label'] == 'cpu')
    pod_foam = _.find(gpu_node['groups'], lambda item: item['label'] == 'train')
    empty_foam = _.find(gpu_node['groups'], lambda item: item['label'] == 'empty')

    # Then
    assert gpu_node['weight'] == 4
    assert pod_foam['weight'] == 3
    assert pod_foam['groups'][0]['weight'] == 3
    assert empty_foam['weight'] == 1
    assert cpu_node['weight'] == 0


def test_every_payload_carries_the_extended_maps():
    # When
    foamtree = _gpu_cluster().transform('cpu')
    gpu_node = _.find(foamtree['groups'], lambda item: item['label'] == 'gpu')
    pod_foam = _.find(gpu_node['groups'], lambda item: item['label'] == 'train')

    # Then
    assert gpu_node['extended'] == {'nvidia.com/gpu': 4}
    assert pod_foam['extended'] == {'nvidia.com/gpu': 3}
    assert pod_foam['groups'][0]['extended'] == {'nvidia.com/gpu': 3}


def test_node_with_free_gpus_but_no_cpu_left_is_stranded():
    # Given — 1 GPU free, CPU 95% requested
    nodes = [NodeResources('gpu', 8000, float(bitmath.GB(32).kB), extended={'nvidia.com/gpu': 4})]
    pods = [PodResources('hog', 'gpu', 7600, float(bitmath.GB(1).kB), [], [], extended={'nvidia.com/gpu': 3})]

    # When
    foamtree = FoamTreeMapper(nodes, pods).transform('cpu')

    # Then
    assert 'stranded-devices' in foamtree['groups'][0]['warnings']


def test_combined_carries_every_resource_side_by_side():
    # When
    payload = _gpu_cluster().combined()
    gpu_node = _.find(payload['nodes'], lambda item: item['name'] == 'gpu')
    pod = _.head(gpu_node['pods'])
    container = _.head(pod['containers'])

    # Then
    assert payload['resources'] == ['cpu', 'memory', 'nvidia.com/gpu']
    assert (gpu_node['cpu'], gpu_node['memory'], gpu_node['extended']) == \
        (8000, float(bitmath.GB(32).kB), {'nvidia.com/gpu': 4})
    assert (pod['name'], pod['cpu'], pod['memory'], pod['extended']) == \
        ('train', 1000, float(bitmath.GB(4).kB), {'nvidia.com/gpu': 3})
    assert container == {'name': 'train', 'init': False, 'cpu': 1000, 'memory': float(bitmath.GB(4).kB),
                         'extended': {'nvidia.com/gpu': 3}}
    assert _.find(payload['nodes'], lambda item: item['name'] == 'cpu')['pods'] == []


def test_combined_carries_health_topology_and_findings():
    # Given
    taints = [{'key': 'gpu-only', 'value': None, 'effect': 'NoSchedule'}]
    labels = {'topology.kubernetes.io/zone': 'us-east-1a'}
    node = [NodeResources('worker-1', 2000, float(bitmath.GB(1).kB), True, taints, HEALTHY, labels=labels)]
    pods = [PodResources('bare', 'worker-1', 0, 0, [ContainerResources('app', 0, 0)], [], 'default', {'app': 'bare'},
                         owner_kind='DaemonSet', owner_name='bare')]

    # When
    node_out = _.head(FoamTreeMapper(node, pods).combined()['nodes'])
    pod_out = _.head(node_out['pods'])

    # Then
    assert node_out['unschedulable'] is True
    assert node_out['warnings'] == ['cordoned', 'tainted']
    assert node_out['topology']['zone'] == 'us-east-1a'
    assert pod_out['namespace'] == 'default'
    assert pod_out['labels'] == {'app': 'bare'}
    assert pod_out['findings'] == ['missing-requests', 'missing-limits']


def test_combined_counts_the_pending_pods_the_scheduler_is_trying_to_place():
    # Given
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB))]
    pods = [PodResources('web', 'minikube', 100, 0, [], []), PodResources('big', None, 9000, 0, [], []),
            PodResources('gated', None, 100, 0, [], [], scheduling_gates=['kueue.x-k8s.io/admission'])]

    # When
    payload = FoamTreeMapper(node, pods).combined()

    # Then
    assert payload['pendingPods'] == 1


def test_combined_keeps_init_containers_that_request_anything():
    # Given — a memory-only init container would vanish from the cpu treemap
    node = [NodeResources('minikube', 2000, float(bitmath.GB(1).kB))]
    containers = [ContainerResources('app', 100, float(bitmath.MB(100).kB))]
    init_containers = [ContainerResources('migrate', 0, float(bitmath.MB(50).kB)), ContainerResources('noop', 0, 0)]
    pods = [PodResources('web', 'minikube', 100, float(bitmath.MB(100).kB), containers, init_containers)]

    # When
    pod_out = _.head(_.head(FoamTreeMapper(node, pods).combined()['nodes'])['pods'])

    # Then
    assert [(c['name'], c['init']) for c in pod_out['containers']] == [('app', False), ('migrate', True)]
    assert pod_out['hasInitContainers'] is True


def _owned(name, node_name, namespace='default', kind='Deployment', owner='web'):
    app = [ContainerResources('app', 100, float(bitmath.MB(100).kB), 1)]
    return PodResources(name, node_name, 100, float(bitmath.MB(100).kB), app, [], namespace,
                        owner_kind=kind, owner_name=owner)


def test_pods_carry_their_owner():
    # Given
    node = [NodeResources('a', 2000, float(bitmath.GB(1).kB))]
    pods = [_owned('web-1', 'a'),
            PodResources('debug', 'a', 100, 100, [], [], 'default'),
            PodResources('etcd-a', 'a', 100, 100, [], [], 'kube-system', owner_kind='Node')]

    # When
    out = {p['name']: p['owner'] for p in _.head(FoamTreeMapper(node, pods).combined()['nodes'])['pods']}

    # Then
    assert out == {'web-1': {'kind': 'Deployment', 'name': 'web'},
                   'debug': None,
                   'etcd-a': {'kind': 'Node', 'name': None}}


def test_pods_carry_their_priority():
    # Given
    node = [NodeResources('a', 2000, float(bitmath.GB(1).kB))]
    pods = [_owned('web-1', 'a'),
            _owned('batch-1', 'a')._replace(priority=-100, priority_class='batch-low', preemption_policy='Never')]

    # When
    out = _.head(FoamTreeMapper(node, pods).combined()['nodes'])['pods']

    # Then: no priority counts as 0
    assert [(p['priority'], p['priorityClass'], p['preemptionPolicy']) for p in out] == [
        (0, None, None), (-100, 'batch-low', 'Never')]


def test_workload_rules_see_scheduled_pods_grouped_by_owner(monkeypatch):
    # Given — same Deployment name in two namespaces, a pending replica, a naked and a static pod
    seen = {}

    def fake_workload_findings(pods_by_workload, nodes_by_name):
        seen.update({key: [p.name for p in pods] for key, pods in pods_by_workload.items()})
        seen['nodes'] = sorted(nodes_by_name)
        return {('default', 'web-1'): ['wl-rule']}

    monkeypatch.setattr('k8sfoam.src.utils.mappers.workload_findings', fake_workload_findings)
    nodes = [NodeResources('a', 2000, float(bitmath.GB(1).kB)), NodeResources('b', 2000, float(bitmath.GB(1).kB))]
    pods = [_owned('web-1', 'a'), _owned('web-2', 'b'), _owned('web-3', None),
            _owned('web-x', 'a', namespace='staging'),
            PodResources('debug', 'a', 100, 100, [], [], 'default'),
            PodResources('etcd-a', 'a', 100, 100, [], [], 'kube-system', owner_kind='Node')]

    # When
    mapper = FoamTreeMapper(nodes, pods)
    findings = {p['name']: p['findings'] for n in mapper.combined()['nodes'] for p in n['pods']}

    # Then — workload findings follow the pod's own ones, only on the targeted pod
    assert seen == {('default', 'Deployment', 'web'): ['web-1', 'web-2'],
                    ('staging', 'Deployment', 'web'): ['web-x'],
                    'nodes': ['a', 'b']}
    assert findings['web-1'] == ['wl-rule']
    assert findings['web-2'] == []
    tree_pod = _.find(mapper.transform('cpu')['groups'][0]['groups'], lambda item: item['label'] == 'web-1')
    assert tree_pod['findings'] == ['wl-rule']


def test_workload_rules_skip_pending_naked_and_static_pods():
    # Given — the second replica is Pending, so the Deployment runs one pod
    nodes = [NodeResources('a', 2000, float(bitmath.GB(1).kB))]
    pods = [_owned('web-1', 'a'), _owned('web-2', None),
            _owned('debug', 'a', kind=None, owner=None),
            _owned('etcd-a', 'a', kind='Node', owner=None)]

    # When
    out = {p['name']: p['findings'] for p in _.head(FoamTreeMapper(nodes, pods).combined()['nodes'])['pods']}

    # Then
    assert 'single-replica' in out['web-1']
    assert 'single-replica' not in out['debug']
    assert 'single-replica' not in out['etcd-a']


def test_deployment_mid_rollout_is_one_workload():
    # Given — one pod from the old ReplicaSet and one from the new, both on node a
    def rollout_pod(name, template_hash):
        return create_pod(name, 'a', containers=[create_container('app', '100m', '100Mi', memory_limit='100Mi')],
                          labels={'pod-template-hash': template_hash},
                          owner_kind='ReplicaSet', owner_name=f'web-{template_hash}')

    extractor = ResourcesExtractor()
    pods = [extractor.extract_pod_requested_resources(p)
            for p in (rollout_pod('web-old', '5d8f7c9b6'), rollout_pod('web-new', '7c4b9d8f5'))]
    nodes = [NodeResources('a', 4000, 16_000_000)]

    # When
    out = {p['name']: p['findings'] for p in _.head(FoamTreeMapper(nodes, pods).combined()['nodes'])['pods']}

    # Then — two replicas of Deployment web, not two single-replica ReplicaSets
    assert out == {'web-old': ['spof-node'], 'web-new': ['spof-node']}


def test_nodes_carry_price_and_unpriced_cloud_nodes_are_reported():
    # Given — two priced m5s, one aws type the book lacks, one kind node that no cloud prices
    from unittest.mock import MagicMock
    labels = {'topology.kubernetes.io/region': 'eu-west-1', 'node.kubernetes.io/instance-type': 'm5.xlarge'}
    unknown = {**labels, 'node.kubernetes.io/instance-type': 'x9.huge'}
    nodes = [NodeResources('a', 2000, 1, labels=labels, provider_id='aws:///eu-west-1a/i-a'),
             NodeResources('b', 2000, 1, labels=labels, provider_id='aws:///eu-west-1a/i-b'),
             NodeResources('c', 2000, 1, labels=unknown, provider_id='aws:///eu-west-1a/i-c'),
             NodeResources('kind', 2000, 1, provider_id='kind://docker/kind/kind')]
    prices = MagicMock()
    prices.price.side_effect = lambda provider, region, t: \
        {'hourly': 0.214, 'source': 'snapshot'} if t == 'm5.xlarge' else None
    prices.status.return_value = {'generated': '2026-11-01', 'liveErrors': {}}

    # When
    result = FoamTreeMapper(nodes, [], prices).combined()

    # Then
    assert [n['price'] for n in result['nodes']] == [{'hourly': 0.214, 'source': 'snapshot'}] * 2 + [None, None]
    assert result['pricing'] == {'generated': '2026-11-01', 'liveErrors': {}, 'missing': [
        {'provider': 'aws', 'region': 'eu-west-1', 'instanceType': 'x9.huge', 'count': 1}]}


def test_mapper_without_price_book_emits_no_pricing():
    result = FoamTreeMapper([NodeResources('minikube', 2000, 1)], []).combined()

    assert result['nodes'][0]['price'] is None
    assert result['pricing'] is None
