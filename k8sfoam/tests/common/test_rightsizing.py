import bitmath  # type: ignore
import pytest
from k8sfoam.src.common.dtos import ContainerResources, NodeResources, PodResources
from k8sfoam.src.common.rightsizing import MIN_CPU, MIN_MEMORY, Peak, Window, simulate_rightsizing, suggest, workload_key

GI = float(bitmath.GiB(1).kB)
WINDOW = Window(0, 600, 21, 600.0)


def pod(name, node_name='a', cpu=0, memory=GI, owner_name='web', owner_kind='Deployment', **kw):
    return PodResources(name, node_name, cpu, memory, [], kw.pop('init', []), 'shop', owner_kind=owner_kind,
                        owner_name=owner_name, **kw)


def run(nodes, pods, peaks, margin=20):
    return simulate_rightsizing(nodes, pods, [], peaks, WINDOW, margin)


def test_workload_key_keeps_naked_and_static_pods_apart():
    assert workload_key(pod('web-1')) == ('shop', 'Deployment', 'web')
    assert workload_key(pod('shell', owner_kind=None, owner_name=None)) == ('shop', None, 'shell')
    assert workload_key(pod('etcd-a', owner_kind='Node', owner_name=None)) == ('shop', 'Node', 'etcd-a')


@pytest.mark.parametrize('cpu, memory, margin, expected', [
    (100, GI, 20, {'cpu': 120, 'memory': pytest.approx(1.2 * GI)}),
    (50, GI, 10, {'cpu': 55, 'memory': pytest.approx(1.1 * GI)}),
    (1, 10, 20, {'cpu': MIN_CPU, 'memory': MIN_MEMORY}),
])
def test_suggestion_is_the_peak_plus_the_margin_above_the_floors(cpu, memory, margin, expected):
    assert suggest(Peak(cpu, memory, WINDOW), margin, [pod('web-1')]) == expected


def test_suggestion_never_goes_below_an_init_container_request():
    # Given — the scheduler reserves the init container's 2 cores whatever the app requests
    init = [ContainerResources('migrate', 2000, GI)]

    # When / Then
    assert suggest(Peak(100, 0.1 * GI, WINDOW), 20, [pod('web-1', init=init)]) == {'cpu': 2000, 'memory': GI}


@pytest.mark.parametrize('limits, init, expected', [
    ([GI], [], GI),
    ([GI / 2, GI / 2], [], GI),
    ([GI, None], [], 1.2 * GI),
    ([2 * GI], [], 1.2 * GI),
    ([MIN_MEMORY / 2], [], MIN_MEMORY / 2),
    ([GI], [ContainerResources('migrate', 0, 3 * GI)], 3 * GI),
], ids=['capped', 'containers add up', 'one unlimited', 'room to spare', 'limit below the floor', 'init container above it'])
def test_suggested_memory_stops_at_the_pod_limit(limits, init, expected):
    # Given: a peak at 1 GiB, 1.2 GiB with the margin
    own = [pod('web-1', init=init)._replace(containers=[ContainerResources('app', 100, GI, limit) for limit in limits])]

    # When / Then
    assert suggest(Peak(100, GI, WINDOW), 20, own)['memory'] == pytest.approx(expected)


def test_mid_rollout_the_lowest_limit_counts():
    own = [pod(f'web-{n}')._replace(containers=[ContainerResources('app', 100, GI, n * GI)]) for n in (3, 1, 2)]
    assert suggest(Peak(100, GI, WINDOW), 20, own)['memory'] == GI


def test_lower_requests_free_another_node():
    # Given — two nodes, each too full for the other's pod
    nodes = [NodeResources('a', 4000, 16 * GI), NodeResources('b', 4000, 16 * GI)]
    pods = [pod('web-1', 'a', 3000), pod('web-2', 'b', 3000)]

    # When
    result = run(nodes, pods, {('shop', 'Deployment', 'web'): Peak(500, GI / 2, WINDOW)})

    # Then
    assert result['before']['plan'] == [] and len(result['after']['plan']) == 1
    assert result['window'] == {'firstSample': '1970-01-01T00:00:00+00:00', 'lastSample': '1970-01-01T00:10:00+00:00',
                                'samples': 21, 'watchedSeconds': 600}
    [web] = result['workloads']
    assert web['pods'] == 2 and web['changed'] is True
    assert web['current']['cpu'] == 3000 and web['peak']['cpu'] == 500 and web['suggested']['cpu'] == 600
    assert [p.cpu for p in pods] == [3000, 3000]  # the input is left alone


def test_rightsizing_never_counts_on_preemption():
    # Given: at the suggested size, the high priority pod of a only fits on b by evicting, whatever its priority
    nodes = [NodeResources('a', 4000, 16 * GI), NodeResources('b', 4000, 16 * GI)]
    pods = [pod('high-1', 'a', 3500, owner_name='high', priority=1000), pod('low-1', 'b', 3500, owner_name='low')]
    peaks = {('shop', 'Deployment', name): Peak(2500, GI / 2, WINDOW) for name in ('high', 'low')}

    # When
    result = run(nodes, pods, peaks)

    # Then
    assert result['after']['plan'] == result['before']['plan'] == []
    assert [v['blockers'] for v in result['after']['nodes']] == [[{'slug': 'pending', 'pods': 1}]] * 2
    assert result == run(nodes, [p._replace(priority=None) for p in pods], peaks)


def test_an_overrunning_workload_is_raised_and_can_cost_a_node():
    # Given — removable on paper, but the pods really use 3 cores each
    nodes = [NodeResources('a', 4000, 16 * GI), NodeResources('b', 4000, 16 * GI)]
    pods = [pod('web-1', 'a', 500), pod('web-2', 'b', 500)]

    # When
    result = run(nodes, pods, {('shop', 'Deployment', 'web'): Peak(3000, GI, WINDOW)})

    # Then
    assert len(result['before']['plan']) == 1 and result['after']['plan'] == []
    assert result['overcommittedNodes'] == []


def test_nodes_that_no_longer_hold_their_pods_are_named():
    # Given
    pods = [pod('web-1', 'a', 500), pod('web-2', 'a', 500)]

    # When
    result = run([NodeResources('a', 4000, 16 * GI)], pods, {('shop', 'Deployment', 'web'): Peak(3000, GI, WINDOW)})

    # Then
    assert result['overcommittedNodes'] == ['a']


def test_a_workload_without_a_sample_keeps_its_requests_and_extended_resources_stay():
    # Given
    nodes = [NodeResources('a', 4000, 16 * GI, extended={'nvidia.com/gpu': 1}),
             NodeResources('b', 4000, 16 * GI)]
    pods = [pod('gpu-1', 'a', 3000, owner_name='gpu', extended={'nvidia.com/gpu': 1}), pod('new-1', 'b', 3000, owner_name='new')]

    # When
    result = run(nodes, pods, {('shop', 'Deployment', 'gpu'): Peak(100, GI, WINDOW)})

    # Then — the GPU pod shrank but still needs node a's GPU
    gpu, new = result['workloads']
    assert result['unsampled'] == 1 and new['peak'] is None and new['changed'] is False
    assert new['suggested'] == new['current'] == {'cpu': 3000, 'memory': GI}
    verdicts = {v['node']: v for v in result['after']['nodes']}
    assert gpu['suggested']['cpu'] == 120
    assert verdicts['a']['blockers'] == [{'slug': 'pending', 'pods': 1}]
