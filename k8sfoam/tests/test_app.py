import logging
import pytest
import bitmath  # type: ignore
from k8sfoam.src.app import LOOPBACK_HOSTS, create_app, get_version, main, change_events, host_name, is_loopback, DEBOUNCE
from k8sfoam.src.k8s.k8s_client import DEFAULT_PAGE_SIZE
from unittest.mock import patch, MagicMock
from k8sfoam.src.common.dtos import DisruptionBudget, NodeResources, PodResources, ContainerResources
from k8sfoam.src.synthetic.client import SyntheticRegistry
from k8sfoam.src.synthetic.scenarios import ML, PLATFORM, SHOP


@pytest.fixture
def test_client():
    # Per-request listing, so each test can patch K8sClient.
    app = create_app(watch=False)
    return app.test_client()


def test_healthcheck(test_client):
    # When
    response = test_client.get('/healthcheck')

    # Then
    assert response.status_code == 200


@pytest.mark.parametrize("parameter", ['cpu', 'memory'])
@patch('k8sfoam.src.app.K8sClient')
def test_get_k8s_resources(k8s_client, parameter, test_client):
    # Given
    k8s_client_instance = MagicMock()
    k8s_client_instance.get_node_resources.return_value = [NodeResources('minikube', 2000, float(bitmath.GiB(1).kB))]
    k8s_client_instance.get_pod_resources.return_value = [PodResources('etcd', 'minikube', 150, float(bitmath.MiB(150).kB),
     [ContainerResources('etcd', 100, float(bitmath.MiB(100).kB)), ContainerResources('side', 50, float(bitmath.MiB(50).kB))], [])]
    k8s_client.return_value = k8s_client_instance

    # When
    response = test_client.get(f'/resources/{parameter}')
    json = response.json

    # Then
    assert response.status_code == 200
    assert json['groups'][0]['label'] == 'minikube'
    assert len(json['groups'][0]['groups']) == 2
    assert len(json['groups'][0]['groups'][0]['groups']) == 2
    # Node health rides on the same payload the frontend already fetches
    assert json['groups'][0]['warnings'] == []
    assert json['groups'][0]['unschedulable'] is False


@patch('k8sfoam.src.app.K8sClient')
def test_should_return_bad_request(k8s_client, test_client):
    # Given
    k8s_client_instance = MagicMock()
    k8s_client_instance.get_node_resources.return_value = [NodeResources('minikube', 2000, float(bitmath.GiB(1).kB))]
    k8s_client_instance.get_pod_resources.return_value = [PodResources('etcd', 'minikube', 150, float(bitmath.MiB(150).kB),
     [ContainerResources('etcd', 100, float(bitmath.MiB(100).kB)), ContainerResources('side', 50, float(bitmath.MiB(50).kB))], [])]
    k8s_client.return_value = k8s_client_instance
    resource_type = 'disk'

    # When
    response = test_client.get(f'/resources/{resource_type}')

    # Then
    assert response.status_code == 400


@patch('k8sfoam.src.app.K8sClient')
def test_should_return_internal_server_error(k8s_client, test_client):
    # Given
    k8s_client_instance = MagicMock()
    k8s_client_instance.get_node_resources.side_effect = Exception('Cannot connect to k8s api')
    k8s_client_instance.get_pod_resources.return_value = [PodResources('etcd', 'minikube', 150, float(bitmath.MiB(150).kB),
     [ContainerResources('etcd', 100, float(bitmath.MiB(100).kB)), ContainerResources('side', 50, float(bitmath.MiB(50).kB))], [])]
    k8s_client.return_value = k8s_client_instance

    # When
    response = test_client.get('/resources/cpu')

    # Then
    assert response.status_code == 500


@patch('k8sfoam.src.app.K8sClient')
def test_should_return_internal_server_error_when_get_contexts(k8s_client, test_client):
    # Given
    k8s_client_instance = MagicMock()
    k8s_client_instance.get_contexts.side_effect = Exception('Cannot connect to k8s api')
    k8s_client.return_value = k8s_client_instance

    # When
    response = test_client.get('/contexts')

    # Then
    assert response.status_code == 500


@patch('k8sfoam.src.app.K8sClient')
def test_should_return_contexts_when_get_contexts(k8s_client, test_client):
    # Given
    k8s_client_instance = MagicMock()
    k8s_client_instance.get_contexts.return_value = [{'context': 'minikube', 'active': True}, {'context': 'minikube-test', 'active': False}]
    k8s_client.return_value = k8s_client_instance

    # When
    response = test_client.get('/contexts')
    json = response.json

    # Then
    assert response.status_code == 200
    assert json[0]['context'] == 'minikube'
    assert json[0]['active'] is True
    assert json[1]['context'] == 'minikube-test'
    assert json[1]['active'] is False


def simulation_cluster():
    k8s_client_instance = MagicMock()
    k8s_client_instance.get_node_resources.return_value = [NodeResources('a', 4000, float(bitmath.GiB(16).kB)),
                                                           NodeResources('b', 1000, float(bitmath.GiB(16).kB))]
    k8s_client_instance.get_pod_resources.return_value = [PodResources('web', 'a', 1000, float(bitmath.GiB(1).kB), [], [],
                                                                       owner_kind='ReplicaSet')]
    k8s_client_instance.get_disruption_budgets.return_value = []
    return k8s_client_instance


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_fit_returns_per_node_verdicts(k8s_client, test_client):
    # Given
    k8s_client.return_value = simulation_cluster()

    # When
    response = test_client.post('/simulate/fit?context=minikube', json={'cpu': '2', 'memory': '1Gi'})

    # Then
    assert response.status_code == 200
    k8s_client.assert_called_with('minikube', 500)
    assert response.json['fits'] == 1
    verdicts = {r['node']: r for r in response.json['nodes']}
    assert verdicts['a']['fits'] is True
    assert verdicts['b']['reasons'][0]['message'] == 'Insufficient CPU: requires 2000m, available 1000m'


@pytest.mark.parametrize('budgets, checked', [([], True), (None, False)])
@patch('k8sfoam.src.app.K8sClient')
def test_simulators_preempt_with_or_without_readable_budgets(k8s_client, budgets, checked, test_client):
    # Given: web holds 1 of the 4 CPUs of node a, the only node big enough
    cluster = simulation_cluster()
    waiting = PodResources('urgent', None, 4000, 0, [], [], 'default', priority=10, owner_kind='Job', owner_name='urgent')
    cluster.get_pod_resources.return_value = [*cluster.get_pod_resources.return_value, waiting]
    cluster.get_disruption_budgets.return_value = budgets
    k8s_client.return_value = cluster

    # When
    fit = test_client.post('/simulate/fit', json={'cpu': '4', 'priority': 10})
    pending = test_client.post('/simulate/pending')
    replicas = test_client.get('/simulate/replicas/default/Job/urgent?count=1')

    # Then
    evicts = [{'namespace': '', 'pod': 'web', 'priority': 0, 'violatesPdb': False if checked else None}]
    assert fit.json['preemption'] == {'node': 'a', 'hypothetical': False, 'evicts': evicts}
    assert pending.json['placements'][0]['evicts'] == evicts
    assert replicas.json['evicts'] == [evicts]
    assert {r.json['pdbsChecked'] for r in (fit, pending, replicas)} == {checked}
    assert (pending.json['fits'], replicas.json['fits']) == (False, False)


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_fit_checks_extended_resources(k8s_client, test_client):
    # Given
    cluster = simulation_cluster()
    cluster.get_node_resources.return_value = [
        NodeResources('gpu', 4000, float(bitmath.GiB(16).kB), extended={'nvidia.com/gpu': 2}),
        NodeResources('cpu', 4000, float(bitmath.GiB(16).kB))]
    k8s_client.return_value = cluster

    # When
    response = test_client.post('/simulate/fit', json={'cpu': '1', 'extended': {'nvidia.com/gpu': '1'}})

    # Then
    assert response.status_code == 200
    verdicts = {r['node']: r for r in response.json['nodes']}
    assert verdicts['gpu']['fits'] is True
    assert verdicts['cpu']['reasons'][0]['message'] == 'Insufficient nvidia.com/gpu: requires 1, available 0'


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_fit_checks_node_affinity(k8s_client, test_client):
    # Given
    cluster = simulation_cluster()
    cluster.get_node_resources.return_value = [
        NodeResources('a', 4000, float(bitmath.GiB(16).kB), labels={'zone': 'a'}),
        NodeResources('b', 4000, float(bitmath.GiB(16).kB), labels={'zone': 'b'})]
    k8s_client.return_value = cluster
    affinity = [{'matchExpressions': [{'key': 'zone', 'operator': 'In', 'values': ['b']}]}]

    # When
    response = test_client.post('/simulate/fit', json={'cpu': '1', 'nodeAffinity': affinity})

    # Then
    assert response.status_code == 200
    verdicts = {r['node']: r for r in response.json['nodes']}
    assert verdicts['b']['fits'] is True
    assert verdicts['a']['reasons'][0]['message'] == 'Node affinity mismatch: requires zone In (b)'


def affinity_body(*expressions):
    return {'cpu': '1', 'nodeAffinity': [{'matchExpressions': list(expressions)}]}


@pytest.mark.parametrize('body', [{'cpu': '1', 'priority': '5'}, {'cpu': '1', 'priority': True},
                                  {'cpu': '1', 'priority': 1.5}, {'cpu': '1', 'priority': 2 ** 31},
                                  {'cpu': 'lots'}, {'cpu': '1', 'nodeSelector': ['zone=a']},
                                  {'cpu': '1', 'tolerations': 'all'}, ['cpu'],
                                  {'cpu': '1', 'extended': {'pods': '1'}}, {'cpu': '1', 'extended': {'cpu': '1'}},
                                  {'cpu': '1', 'extended': {'nvidia.com/gpu': 'many'}}, {'extended': ['gpu']},
                                  {'cpu': '1', 'nodeAffinity': {'zone': 'a'}}, {'cpu': '1', 'nodeAffinity': ['zone']},
                                  {'cpu': '1', 'nodeAffinity': [{'matchExpressions': []}]},
                                  affinity_body({'key': 'zone', 'operator': 'Near', 'values': ['a']}),
                                  affinity_body({'key': 'zone', 'operator': 'In', 'values': []}),
                                  affinity_body({'key': 'zone', 'operator': 'In', 'values': 'a'}),
                                  affinity_body({'key': '', 'operator': 'Exists'}),
                                  affinity_body({'key': 'zone', 'operator': 'Exists', 'values': ['a']}),
                                  affinity_body({'key': 'cores', 'operator': 'Gt', 'values': ['many']}),
                                  affinity_body({'key': 'cores', 'operator': 'Gt', 'values': ['1', '2']})])
@patch('k8sfoam.src.app.K8sClient')
def test_simulate_fit_rejects_malformed_spec(k8s_client, body, test_client):
    # When
    response = test_client.post('/simulate/fit', json=body)

    # Then
    assert response.status_code == 400
    k8s_client.assert_not_called()


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_fit_returns_internal_server_error(k8s_client, test_client):
    # Given
    k8s_client.return_value.get_node_resources.side_effect = Exception('Cannot connect to k8s api')

    # When
    response = test_client.post('/simulate/fit', json={'cpu': '1'})

    # Then
    assert response.status_code == 500


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_drain_returns_placements(k8s_client, test_client):
    # Given
    k8s_client.return_value = simulation_cluster()

    # When
    response = test_client.get('/simulate/drain/a')

    # Then
    assert response.status_code == 200
    assert response.json['fits'] is True
    assert response.json['placements'][0]['to'] == 'b'


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_drain_honours_disruption_budgets(k8s_client, test_client):
    # Given
    cluster = simulation_cluster()
    cluster.get_pod_resources.return_value = [
        PodResources('db-0', 'a', 100, float(bitmath.GiB(1).kB), [], [], 'default', labels={'app': 'db'},
                     owner_kind='StatefulSet', owner_name='db')]
    cluster.get_disruption_budgets.return_value = [
        DisruptionBudget('db-pdb', 'default', {'matchLabels': {'app': 'db'}, 'matchExpressions': []}, 0)]
    k8s_client.return_value = cluster

    # When
    drain = test_client.get('/simulate/drain/a')
    consolidation = test_client.get('/simulate/consolidation')

    # Then
    assert drain.status_code == 200
    assert drain.json['pdbsChecked'] is True
    assert drain.json['blocked'] == [{'pod': 'db-0', 'namespace': 'default', 'pdb': 'db-pdb',
                                      'disruptionsAllowed': 0, 'multiplePdbs': False}]
    verdicts = {v['node']: v for v in consolidation.json['nodes']}
    assert verdicts['a']['blockers'] == [{'slug': 'pdb', 'pods': 1}]


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_drain_says_when_disruption_budgets_were_not_checked(k8s_client, test_client):
    # Given — RBAC denied listing PDBs
    cluster = simulation_cluster()
    cluster.get_disruption_budgets.return_value = None
    k8s_client.return_value = cluster

    # When
    response = test_client.get('/simulate/drain/a')

    # Then
    assert response.status_code == 200
    assert response.json['pdbsChecked'] is False


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_drain_unknown_node_returns_not_found(k8s_client, test_client):
    # Given
    k8s_client.return_value = simulation_cluster()

    # When
    response = test_client.get('/simulate/drain/ghost')

    # Then
    assert response.status_code == 404


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_drain_returns_internal_server_error(k8s_client, test_client):
    # Given
    k8s_client.return_value.get_pod_resources.side_effect = Exception('Cannot connect to k8s api')

    # When
    response = test_client.get('/simulate/drain/a')

    # Then
    assert response.status_code == 500


def zoned_cluster():
    cluster = simulation_cluster()
    cluster.get_node_resources.return_value = [
        NodeResources(name, 4000, float(bitmath.GiB(16).kB), labels={'topology.kubernetes.io/zone': zone})
        for name, zone in (('a', 'zone-a'), ('b', 'zone-b'))]
    cluster.get_pod_resources.return_value = [
        PodResources('web', 'a', 1000, float(bitmath.GiB(1).kB), [], [], owner_kind='ReplicaSet')]
    return cluster


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_outage_places_the_pods_of_a_lost_zone(k8s_client, test_client):
    # Given
    k8s_client.return_value = zoned_cluster()

    # When
    response = test_client.get('/simulate/outage?by=zone&value=zone-a&context=minikube')

    # Then
    assert response.status_code == 200
    k8s_client.assert_any_call('minikube', 500)
    assert response.json['nodes'] == ['a']
    assert [(p['from'], p['to']) for p in response.json['placements']] == [('a', 'b')]


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_outage_passes_the_disruption_budgets(k8s_client, test_client):
    # Given: b is full of a lower priority pod that its budget protects
    memory = float(bitmath.GiB(1).kB)
    cluster = k8s_client.return_value = zoned_cluster()
    cluster.get_pod_resources.return_value = [
        PodResources('web', 'a', 3000, memory, [], [], 'ns', owner_kind='ReplicaSet', priority=5),
        PodResources('db', 'b', 3000, memory, [], [], 'ns', owner_kind='ReplicaSet', labels={'app': 'db'})]
    cluster.get_disruption_budgets.return_value = [
        DisruptionBudget('db', 'ns', {'matchLabels': {'app': 'db'}, 'matchExpressions': []}, 0)]

    # When
    result = test_client.get('/simulate/outage?by=zone&value=zone-a').json

    # Then
    assert (result['fits'], result['displaced'], result['pdbsChecked']) == (False, 1, True)
    assert result['placements'][0]['evicts'] == [{'namespace': 'ns', 'pod': 'db', 'priority': 0, 'violatesPdb': True}]


@pytest.mark.parametrize('query, status', [('', 400), ('by=hostname&value=a', 400), ('by=zone', 400),
                                           ('by=zone&value=', 400), ('by=zone&value=zone-c', 404)])
@patch('k8sfoam.src.app.K8sClient')
def test_simulate_outage_rejects_bad_groups(k8s_client, query, status, test_client):
    # Given
    k8s_client.return_value = zoned_cluster()

    # When
    response = test_client.get(f'/simulate/outage?{query}')

    # Then
    assert response.status_code == status


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_outage_returns_internal_server_error(k8s_client, test_client):
    # Given
    k8s_client.return_value.get_node_resources.side_effect = Exception('Cannot connect to k8s api')

    # When
    response = test_client.get('/simulate/outage?by=zone&value=zone-a')

    # Then
    assert response.status_code == 500


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_fit_adds_hypothetical_nodes_from_a_template_and_a_shape(k8s_client, test_client):
    # Given
    k8s_client.return_value = simulation_cluster()
    shape = {'cpu': '8', 'memory': '32Gi', 'pods': 58, 'labels': {'node.kubernetes.io/instance-type': 'm5.2xlarge'},
             'taints': [{'key': 'dedicated', 'value': 'batch', 'effect': 'NoSchedule'}]}
    body = {'cpu': '6', 'memory': '1Gi', 'extraNodes': [{'template': 'b', 'count': 2}, {'shape': shape, 'count': 1}]}

    # When
    response = test_client.post('/simulate/fit', json=body)

    # Then
    assert response.status_code == 200
    verdicts = {r['node']: r for r in response.json['nodes']}
    assert [name for name, v in verdicts.items() if v['hypothetical']] == [
        'hypothetical-custom-1', 'hypothetical-custom-2', 'hypothetical-m5.2xlarge-1']
    assert verdicts['hypothetical-m5.2xlarge-1']['reasons'][0]['message'] == \
        'Untolerated taint: dedicated=batch:NoSchedule'
    described = {n['name']: n for n in response.json['hypotheticalNodes']}
    assert described['hypothetical-custom-1']['template'] == 'b'
    assert described['hypothetical-m5.2xlarge-1']['cpu'] == 8000
    assert described['hypothetical-m5.2xlarge-1']['pods'] == 58


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_fit_unknown_template_is_a_bad_request(k8s_client, test_client):
    # Given
    k8s_client.return_value = simulation_cluster()

    # When
    response = test_client.post('/simulate/fit', json={'cpu': '1', 'extraNodes': [{'template': 'ghost', 'count': 1}]})

    # Then
    assert response.status_code == 400
    assert response.get_data(as_text=True) == 'Template node not found: ghost'


@pytest.mark.parametrize('extra', [{'template': 'a'}, [{'count': 1}], [{'template': 'a', 'shape': {}, 'count': 1}],
                                   [{'template': 'a', 'count': 0}], [{'template': 'a', 'count': '2'}],
                                   [{'template': 'a', 'count': 51}], [{'template': '', 'count': 1}],
                                   [{'shape': {'cpu': '4'}, 'count': 1}], [{'shape': 'big', 'count': 1}],
                                   [{'shape': {'cpu': 'lots', 'memory': '1Gi'}, 'count': 1}],
                                   [{'shape': {'cpu': '4', 'memory': '1Gi', 'pods': 0}, 'count': 1}],
                                   [{'shape': {'cpu': '4', 'memory': '1Gi', 'labels': ['a']}, 'count': 1}],
                                   [{'shape': {'cpu': '4', 'memory': '1Gi', 'taints': [{'key': 'k', 'effect': 'Nope'}]},
                                     'count': 1}],
                                   [{'shape': {'cpu': '4', 'memory': '1Gi', 'taints': [{'effect': 'NoSchedule'}]},
                                     'count': 1}]])
@patch('k8sfoam.src.app.K8sClient')
def test_simulate_fit_rejects_malformed_extra_nodes(k8s_client, extra, test_client):
    # When
    response = test_client.post('/simulate/fit', json={'cpu': '1', 'extraNodes': extra})

    # Then
    assert response.status_code == 400
    k8s_client.assert_not_called()


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_drain_post_places_pods_on_hypothetical_nodes(k8s_client, test_client):
    # Given — web asks for 3 CPUs and b only has 1
    cluster = simulation_cluster()
    cluster.get_pod_resources.return_value = [PodResources('web', 'a', 3000, float(bitmath.GiB(1).kB), [], [],
                                                           owner_kind='ReplicaSet')]
    k8s_client.return_value = cluster

    # When
    without = test_client.get('/simulate/drain/a')
    response = test_client.post('/simulate/drain/a', json={'extraNodes': [{'template': 'a', 'count': 1}]})

    # Then
    assert without.json['fits'] is False
    assert response.status_code == 200
    assert response.json['fits'] is True
    assert response.json['placements'][0]['to'] == 'hypothetical-custom-1'
    assert response.json['placements'][0]['hypothetical'] is True
    assert response.json['hypotheticalNodes'][0]['template'] == 'a'


@pytest.mark.parametrize('body, status', [(['extraNodes'], 400), ({'extraNodes': [{'count': 1}]}, 400),
                                          ({'extraNodes': [{'template': 'ghost', 'count': 1}]}, 400), ({}, 200)])
@patch('k8sfoam.src.app.K8sClient')
def test_simulate_drain_post_validates_the_body(k8s_client, body, status, test_client):
    # Given
    k8s_client.return_value = simulation_cluster()

    # When
    response = test_client.post('/simulate/drain/a', json=body)

    # Then
    assert response.status_code == status


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_pending_places_unbound_pods(k8s_client, test_client):
    # Given — the pending pod needs 3 CPUs: a has them, b does not
    cluster = simulation_cluster()
    cluster.get_pod_resources.return_value = [PodResources('job', None, 3000, float(bitmath.GiB(1).kB), [], [],
                                                           owner_kind='Job', owner_name='job')]
    k8s_client.return_value = cluster

    # When
    empty = test_client.post('/simulate/pending?context=minikube')
    grown = test_client.post('/simulate/pending', json={'extraNodes': [{'template': 'a', 'count': 1}]})

    # Then
    assert empty.status_code == 200
    k8s_client.assert_any_call('minikube', 500)
    assert [p['to'] for p in empty.json['placements']] == ['a']
    assert grown.json['nodes'] == 3
    assert grown.json['hypotheticalNodes'][0]['name'] == 'hypothetical-custom-1'


@pytest.mark.parametrize('body, status', [(['extraNodes'], 400), ({'extraNodes': 'a'}, 400),
                                          ({'extraNodes': [{'template': 'ghost', 'count': 1}]}, 400)])
@patch('k8sfoam.src.app.K8sClient')
def test_simulate_pending_validates_the_body(k8s_client, body, status, test_client):
    # Given
    k8s_client.return_value = simulation_cluster()

    # When
    response = test_client.post('/simulate/pending', json=body)

    # Then
    assert response.status_code == status


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_pending_returns_internal_server_error(k8s_client, test_client):
    # Given
    k8s_client.return_value.get_node_resources.side_effect = Exception('Cannot connect to k8s api')

    # When
    response = test_client.post('/simulate/pending')

    # Then
    assert response.status_code == 500


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_consolidation_returns_verdicts_and_plan(k8s_client, test_client):
    # Given
    k8s_client.return_value = simulation_cluster()

    # When
    response = test_client.get('/simulate/consolidation?context=minikube')

    # Then
    assert response.status_code == 200
    k8s_client.assert_called_with('minikube', 500)
    assert response.json['total'] == 2
    # b is empty, so it goes first; then a's pod has nowhere left to go.
    assert [step['node'] for step in response.json['plan']] == ['b']
    verdicts = {v['node']: v for v in response.json['nodes']}
    assert verdicts['a']['removable'] is True
    assert verdicts['a']['conflictWith'] == ['b']
    assert response.json['freed']['cpu'] == 1000


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_consolidation_returns_internal_server_error(k8s_client, test_client):
    # Given
    k8s_client.return_value.get_node_resources.side_effect = Exception('Cannot connect to k8s api')

    # When
    response = test_client.get('/simulate/consolidation')

    # Then
    assert response.status_code == 500


def usage_answer(**pods):
    return {'available': True, 'reason': None, 'nodes': {},
            'pods': {f'/{name}': {'cpu': cpu, 'memory': 1000.0} for name, cpu in pods.items()}}


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_rightsizing_compares_the_plan_before_and_after(k8s_client, test_client):
    # Given
    k8s_client.return_value = simulation_cluster()
    k8s_client.return_value.get_disruption_budgets.return_value = []
    [pod] = k8s_client.return_value.get_pod_resources()
    k8s_client.return_value.get_usage.return_value = usage_answer(**{pod.name: 100})

    # When
    response = test_client.get('/simulate/rightsizing?context=minikube&margin=50')
    again = test_client.get('/simulate/rightsizing?context=minikube')

    # Then
    assert response.status_code == 200
    k8s_client.assert_called_with('minikube', 500)
    assert response.json['available'] is True and response.json['margin'] == 50
    assert response.json['window']['samples'] == 1
    assert response.json['workloads'][0]['suggested']['cpu'] == 150
    assert response.json['before'] == test_client.get('/simulate/consolidation?context=minikube').json
    assert response.json['after']['total'] == 2
    # Only the background thread adds samples from here on.
    assert again.json['margin'] == 20 and again.json['window']['samples'] == 1


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_rightsizing_says_why_usage_is_unavailable(k8s_client, test_client):
    # Given
    k8s_client.return_value = simulation_cluster()
    k8s_client.return_value.get_usage.return_value = {'available': False, 'reason': 'no metrics-server', 'nodes': {}, 'pods': {}}

    # When
    response = test_client.get('/simulate/rightsizing')

    # Then
    assert response.status_code == 200
    assert response.json['available'] is False and response.json['reason'] == 'no metrics-server'
    assert response.json['before'] is None and response.json['workloads'] == []


@pytest.mark.parametrize('margin', ['', 'x', '-1', '501', 'nan', 'inf'])
def test_simulate_rightsizing_rejects_a_bad_margin(test_client, margin):
    # When
    response = test_client.get('/simulate/rightsizing', query_string={'margin': margin})

    # Then
    assert response.status_code == 400
    assert b'margin' in response.data


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_rightsizing_returns_internal_server_error(k8s_client, test_client):
    # Given
    k8s_client.return_value.get_node_resources.side_effect = Exception('Cannot connect to k8s api')

    # When / Then
    assert test_client.get('/simulate/rightsizing').status_code == 500


def replica_cluster():
    cluster = simulation_cluster()
    cluster.get_pod_resources.return_value = [PodResources('web-1', 'a', 1000, float(bitmath.GiB(1).kB), [], [], 'default',
                                                           owner_kind='Deployment', owner_name='web')]
    return cluster


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_replicas_returns_placements(k8s_client, test_client):
    # Given
    k8s_client.return_value = replica_cluster()

    # When
    response = test_client.get('/simulate/replicas/default/Deployment/web?count=2&context=minikube')

    # Then
    assert response.status_code == 200
    k8s_client.assert_called_with('minikube', 500)
    assert response.json['fits'] is True
    assert response.json['placements'] == ['a', 'a']
    assert response.json['template']['pod'] == 'web-1'


@pytest.mark.parametrize('query', ['?count=0', '?count=101', '?count=abc', '?count=', ''])
@patch('k8sfoam.src.app.K8sClient')
def test_simulate_replicas_rejects_a_bad_count(k8s_client, query, test_client):
    # When
    response = test_client.get(f'/simulate/replicas/default/Deployment/web{query}')

    # Then
    assert response.status_code == 400
    assert b'count must be' in response.data
    k8s_client.assert_not_called()


@pytest.mark.parametrize('kind', ['DaemonSet', 'Node'])
@patch('k8sfoam.src.app.K8sClient')
def test_simulate_replicas_rejects_daemonset_and_static_pods(k8s_client, kind, test_client):
    # When
    response = test_client.get(f'/simulate/replicas/kube-system/{kind}/kube-proxy?count=1')

    # Then
    assert response.status_code == 400
    k8s_client.assert_not_called()


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_replicas_unknown_workload_returns_not_found(k8s_client, test_client):
    # Given
    k8s_client.return_value = replica_cluster()

    # When
    response = test_client.get('/simulate/replicas/default/Deployment/ghost?count=1')

    # Then
    assert response.status_code == 404
    assert response.data == b'Workload default/Deployment/ghost not found'


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_replicas_returns_internal_server_error(k8s_client, test_client):
    # Given
    k8s_client.return_value.get_pod_resources.side_effect = Exception('Cannot connect to k8s api')

    # When
    response = test_client.get('/simulate/replicas/default/Deployment/web?count=1')

    # Then
    assert response.status_code == 500


# --- PR #130 follow-up: input boundaries of the simulators ---

@pytest.mark.parametrize('body', [{'cpu': '-1'}, {'cpu': '1', 'memory': '-1Gi'},
                                  {'cpu': '1', 'extended': {'nvidia.com/gpu': '-1'}},
                                  {'cpu': '1', 'extraNodes': [{'shape': {'cpu': '-4', 'memory': '8Gi'}, 'count': 1}]},
                                  {'cpu': '1', 'extraNodes': [{'shape': {'cpu': '4', 'memory': '-8Gi'}, 'count': 1}]}])
@patch('k8sfoam.src.app.K8sClient')
def test_simulate_fit_rejects_negative_quantities(k8s_client, body, test_client):
    # When — a negative request would fit every node, a negative shape would remove capacity
    response = test_client.post('/simulate/fit', json=body)

    # Then
    assert response.status_code == 400
    k8s_client.assert_not_called()


@pytest.mark.parametrize('value', ['--5', '\u00b2'])
@patch('k8sfoam.src.app.K8sClient')
def test_simulate_fit_rejects_gt_values_that_are_not_integers(k8s_client, value, test_client):
    # When — both pass isdigit() after lstrip('-') but are not integers
    response = test_client.post('/simulate/fit', json=affinity_body({'key': 'cores', 'operator': 'Gt', 'values': [value]}))

    # Then
    assert response.status_code == 400
    k8s_client.assert_not_called()


@pytest.mark.parametrize('counts, status', [((25, 26), 400), ((25, 25), 200)])
@patch('k8sfoam.src.app.K8sClient')
def test_simulate_fit_limits_hypothetical_nodes_over_all_entries(k8s_client, counts, status, test_client):
    # Given
    k8s_client.return_value = simulation_cluster()
    extra = [{'template': 'a', 'count': counts[0]}, {'template': 'b', 'count': counts[1]}]

    # When
    response = test_client.post('/simulate/fit', json={'cpu': '1', 'extraNodes': extra})

    # Then
    assert response.status_code == status
    if status == 200:
        assert response.json['total'] == 52


@pytest.mark.parametrize('query', ['?count=1.5', '?count=-1'])
@patch('k8sfoam.src.app.K8sClient')
def test_simulate_replicas_rejects_counts_that_are_not_positive_integers(k8s_client, query, test_client):
    # When
    response = test_client.get(f'/simulate/replicas/default/Deployment/web{query}')

    # Then
    assert response.status_code == 400
    k8s_client.assert_not_called()


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_replicas_accepts_the_largest_count(k8s_client, test_client):
    # Given
    k8s_client.return_value = replica_cluster()

    # When — 100 is what the static demo precomputes
    response = test_client.get('/simulate/replicas/default/Deployment/web?count=100')

    # Then
    assert response.status_code == 200
    assert response.json['requested'] == 100
    assert response.json['placed'] <= 100


@patch('k8sfoam.src.app.K8sClient')
def test_simulate_drain_post_without_a_json_body_drains_onto_the_cluster_as_it_is(k8s_client, test_client):
    # Given
    k8s_client.return_value = simulation_cluster()

    # When
    get = test_client.get('/simulate/drain/a')
    text = test_client.post('/simulate/drain/a', data='extraNodes', content_type='text/plain')
    empty = test_client.post('/simulate/drain/a')

    # Then
    assert text.status_code == empty.status_code == 200
    assert text.json == empty.json == get.json
    assert text.json['hypotheticalNodes'] == []


@patch('k8sfoam.src.app.K8sClient')
def test_should_serve_a_vendor_prefixed_extended_resource(k8s_client, test_client):
    # Given
    k8s_client_instance = MagicMock()
    k8s_client_instance.get_node_resources.return_value = [
        NodeResources('gpu', 2000, float(bitmath.GiB(1).kB), extended={'nvidia.com/gpu': 4})]
    k8s_client_instance.get_pod_resources.return_value = [PodResources('train', 'gpu', 150, float(bitmath.MiB(150).kB),
     [ContainerResources('train', 150, float(bitmath.MiB(150).kB), extended={'nvidia.com/gpu': 1})], [],
     extended={'nvidia.com/gpu': 1})]
    k8s_client.return_value = k8s_client_instance

    # When
    response = test_client.get('/resources/nvidia.com/gpu')

    # Then
    assert response.status_code == 200
    assert response.json['groups'][0]['weight'] == 4
    assert response.json['groups'][0]['groups'][0]['weight'] == 1


@patch('k8sfoam.src.app.K8sClient')
def test_should_reject_an_extended_resource_no_node_allocates(k8s_client, test_client):
    # Given
    k8s_client_instance = MagicMock()
    k8s_client_instance.get_node_resources.return_value = [
        NodeResources('minikube', 2000, float(bitmath.GiB(1).kB), extended={'hugepages-2Mi': 0})]
    k8s_client_instance.get_pod_resources.return_value = []
    k8s_client.return_value = k8s_client_instance

    # When
    response = test_client.get('/resources/hugepages-2Mi')

    # Then
    assert response.status_code == 400
    assert b'[cpu, memory]' in response.data


@patch('k8sfoam.src.app.K8sClient')
def test_get_all_k8s_resources_lists_the_cluster_once(k8s_client, test_client):
    # Given
    k8s_client_instance = MagicMock()
    k8s_client_instance.get_node_resources.return_value = [
        NodeResources('gpu', 2000, float(bitmath.GiB(1).kB), extended={'nvidia.com/gpu': 4})]
    k8s_client_instance.get_pod_resources.return_value = [PodResources('train', 'gpu', 150, float(bitmath.MiB(150).kB),
     [ContainerResources('train', 150, float(bitmath.MiB(150).kB), extended={'nvidia.com/gpu': 1})], [],
     extended={'nvidia.com/gpu': 1})]
    k8s_client.return_value = k8s_client_instance

    # When
    response = test_client.get('/resources?context=prod')
    json = response.json

    # Then
    assert response.status_code == 200
    assert json['resources'] == ['cpu', 'memory', 'nvidia.com/gpu']
    node = json['nodes'][0]
    assert (node['name'], node['cpu'], node['memory'], node['extended']) == \
        ('gpu', 2000, float(bitmath.GiB(1).kB), {'nvidia.com/gpu': 4})
    pod = node['pods'][0]
    assert (pod['name'], pod['cpu'], pod['memory'], pod['extended']) == \
        ('train', 150, float(bitmath.MiB(150).kB), {'nvidia.com/gpu': 1})
    assert pod['containers'][0]['name'] == 'train'
    assert node['warnings'] == []
    k8s_client.assert_called_once_with('prod', DEFAULT_PAGE_SIZE)
    k8s_client_instance.get_node_resources.assert_called_once_with()
    k8s_client_instance.get_pod_resources.assert_called_once_with()


@patch('k8sfoam.src.app.K8sClient')
def test_resources_answer_when_every_price_source_fails(k8s_client, tmp_path):
    # Given — no snapshot on disk and a live fetcher that always raises
    from k8sfoam.src.pricing import PriceBook

    def broken(region, types):
        raise RuntimeError('token expired')

    prices = PriceBook(snapshot_path=tmp_path / 'missing.json.gz', fetchers={'aws': broken})
    labels = {'topology.kubernetes.io/region': 'eu-west-1', 'node.kubernetes.io/instance-type': 'm5.xlarge'}
    k8s_client.return_value.get_node_resources.return_value = [
        NodeResources('worker', 2000, float(bitmath.GiB(1).kB), labels=labels, provider_id='aws:///eu-west-1a/i-1')]
    k8s_client.return_value.get_pod_resources.return_value = []
    test_client = create_app(watch=False, prices=prices).test_client()

    # When
    response = test_client.get('/resources')

    # Then
    assert response.status_code == 200
    assert response.json['nodes'][0]['price'] is None
    assert response.json['pricing']['missing'] == [
        {'provider': 'aws', 'region': 'eu-west-1', 'instanceType': 'm5.xlarge', 'count': 1}]


@patch('k8sfoam.src.app.K8sClient')
def test_get_all_k8s_resources_returns_internal_server_error(k8s_client, test_client):
    # Given
    k8s_client.return_value.get_node_resources.side_effect = Exception('Cannot connect to k8s api')

    # When
    response = test_client.get('/resources')

    # Then
    assert response.status_code == 500
    assert response.data == b'Cannot connect to k8s api'


@patch('k8sfoam.src.app.K8sClient')
@patch('k8sfoam.src.app.CacheRegistry')
def test_watch_mode_serves_resources_from_the_cache(registry, k8s_client):
    # Given
    registry.return_value.get.return_value = simulation_cluster()
    test_client = create_app(page_size=100).test_client()

    # When
    response = test_client.get('/resources/cpu?context=prod')

    # Then
    assert response.status_code == 200
    registry.assert_called_once_with(100)
    registry.return_value.get.assert_called_once_with('prod')
    k8s_client.assert_not_called()


@patch('k8sfoam.src.app.K8sClient')
@patch('k8sfoam.src.app.CacheRegistry')
def test_watch_mode_serves_all_resources_from_one_cache_read(registry, k8s_client):
    # Given
    cache = simulation_cluster()
    registry.return_value.get.return_value = cache
    test_client = create_app().test_client()

    # When
    response = test_client.get('/resources?context=prod')

    # Then
    assert response.status_code == 200
    assert [node['name'] for node in response.json['nodes']] == ['a', 'b']
    registry.return_value.get.assert_called_once_with('prod')
    cache.get_node_resources.assert_called_once_with()
    cache.get_pod_resources.assert_called_once_with()
    k8s_client.assert_not_called()


@patch('k8sfoam.src.app.K8sClient')
@patch('k8sfoam.src.app.CacheRegistry')
def test_watch_mode_runs_simulations_on_the_cache(registry, k8s_client):
    # Given
    registry.return_value.get.return_value = simulation_cluster()
    test_client = create_app().test_client()

    # When
    fit = test_client.post('/simulate/fit?context=prod', json={'cpu': '1'})
    drain = test_client.get('/simulate/drain/a?context=prod')

    # Then
    assert fit.status_code == 200
    assert drain.status_code == 200
    assert registry.return_value.get.call_count == 2
    k8s_client.assert_not_called()


@patch('k8sfoam.src.app.CacheRegistry')
def test_watch_mode_reports_a_cache_failure(registry):
    # Given
    registry.return_value.get.return_value.get_node_resources.side_effect = Exception('Unauthorized')
    test_client = create_app().test_client()

    # When
    response = test_client.get('/resources/cpu')

    # Then
    assert response.status_code == 500
    assert response.data == b'Unauthorized'


@patch('k8sfoam.src.app.K8sClient')
@patch('k8sfoam.src.app.CacheRegistry')
def test_no_watch_lists_per_request_with_the_page_size(registry, k8s_client):
    # Given
    k8s_client.return_value = simulation_cluster()
    test_client = create_app(page_size=50, watch=False).test_client()

    # When
    response = test_client.get('/resources/memory?context=prod')

    # Then
    assert response.status_code == 200
    k8s_client.assert_called_once_with('prod', 50)
    registry.assert_not_called()


class FakeCache():
    """Each wait_for_change applies the next scripted version delta; 0 is a timeout."""

    def __init__(self, deltas, version=0):
        self.deltas = list(deltas)
        self.version = version

    def wait_for_change(self, since, timeout):
        self.version += self.deltas.pop(0)
        return self.version


def test_events_need_the_watch_cache(test_client):
    # When
    response = test_client.get('/events')

    # Then
    assert response.status_code == 404


@patch('k8sfoam.src.app.CacheRegistry')
def test_events_stream_starts_with_ready(registry):
    # Given
    registry.return_value.get.return_value = FakeCache([], version=7)
    test_client = create_app().test_client()

    # When
    response = test_client.get('/events?context=prod')

    # Then
    try:
        assert response.status_code == 200
        assert response.mimetype == 'text/event-stream'
        assert response.headers['Cache-Control'] == 'no-cache'
        assert next(response.response) == b'event: ready\ndata: 7\n\n'
        registry.return_value.get.assert_called_once_with('prod')
    finally:
        response.close()


@patch('k8sfoam.src.app.CacheRegistry')
def test_events_report_a_context_that_cannot_be_watched(registry):
    # Given
    registry.return_value.get.side_effect = Exception('context not found')
    test_client = create_app().test_client()

    # When
    response = test_client.get('/events?context=nope')

    # Then
    assert response.status_code == 500
    assert response.data == b'context not found'


@patch('k8sfoam.src.app.time')
def test_change_events_merge_a_burst_into_one_event_per_debounce(clock):
    # Given — the second change comes 0.3 s after the first; two more land while it waits
    cache = FakeCache([1, 1, 0])
    registry = MagicMock()
    registry.get.return_value = cache
    clock.monotonic.side_effect = [10.0, 10.0, 10.3, 11.0]

    def more_changes(seconds):
        cache.version += 2
    clock.sleep.side_effect = more_changes
    events = change_events(registry, 'prod')

    # When
    sent = [next(events) for _ in range(4)]

    # Then
    assert sent == ['event: ready\ndata: 0\n\n', 'event: changed\ndata: 1\n\n',
                    'event: changed\ndata: 4\n\n', ': ping\n\n']
    clock.sleep.assert_called_once_with(pytest.approx(DEBOUNCE - 0.3))


def test_change_events_follow_a_replaced_cache_after_a_heartbeat():
    # Given — the first cache was stopped and the registry made a new one
    stopped, replacement = FakeCache([0]), FakeCache([1], version=5)
    registry = MagicMock()
    registry.get.side_effect = [stopped, replacement]
    events = change_events(registry, 'prod')

    # When
    sent = [next(events) for _ in range(3)]

    # Then
    assert sent == ['event: ready\ndata: 0\n\n', ': ping\n\n', 'event: changed\ndata: 6\n\n']


@pytest.mark.parametrize('argv, expected', [
    ([], {'page_size': 500, 'watch': True}),
    (['--page-size', '100', '--no-watch'], {'page_size': 100, 'watch': False}),
    # The explicit subcommand takes the same flags as the bare invocation.
    (['serve'], {'page_size': 500, 'watch': True}),
    (['serve', '--page-size', '100', '--no-watch'], {'page_size': 100, 'watch': False}),
])
@patch('k8sfoam.src.app.load_config')
@patch('k8sfoam.src.app.create_app')
def test_main_passes_cache_options(create_app, load_config, argv, expected):
    # Given
    with patch('sys.argv', ['k8sfoams', *argv]):
        # When
        main()

    # Then
    create_app.assert_called_once_with(**expected, advisor=load_config.return_value, token=None,
                                       allowed_hosts=[*LOOPBACK_HOSTS, '127.0.0.1'])


@pytest.mark.parametrize('argv, expected', [
    (['-v'], None), (['--version'], None), (['serve', '-v'], None),
    # These skip the bare-invocation rewrite to `serve`, so the top-level parser answers them.
    (['--help'], '{serve,report}'), (['report', '--help'], '--fail-on'),
])
def test_main_prints_version_and_help(capsys, argv, expected):
    # Given
    with patch('sys.argv', ['k8sfoams', *argv]):
        # When
        with pytest.raises(SystemExit) as exit_:
            main()

    # Then
    out = capsys.readouterr().out
    assert exit_.value.code == 0
    assert expected in out if expected else out == f'{get_version()}\n'


@pytest.mark.parametrize('page_size', ['0', '-5', 'many'])
def test_main_rejects_a_page_size_below_one(page_size):
    # Given
    with patch('sys.argv', ['k8sfoams', '--page-size', page_size]):
        # When / Then
        with pytest.raises(SystemExit):
            main()


@patch('k8sfoam.src.app.load_config')
@patch('k8sfoam.src.app.SyntheticRegistry')
@patch('k8sfoam.src.app.create_app')
def test_main_serves_synthetic_clusters(create_app, registry, load_config):
    # Given
    with patch('sys.argv', ['k8sfoams', '--synthetic', '--seed', '7', '--churn-interval', '2.5']):
        # When
        main()

    # Then
    registry.assert_called_once_with(7, 2.5)
    create_app.assert_called_once_with(page_size=500, watch=True, synthetic=registry.return_value,
                                       advisor=load_config.return_value, token=None,
                                       allowed_hosts=[*LOOPBACK_HOSTS, '127.0.0.1'])


def test_main_rejects_a_negative_churn_interval():
    # Given
    with patch('sys.argv', ['k8sfoams', '--synthetic', '--churn-interval', '-1']):
        # When / Then
        with pytest.raises(SystemExit):
            main()


@pytest.fixture(scope='module')
def synthetic_client():
    return create_app(synthetic=SyntheticRegistry(churn_interval=0)).test_client()


@patch('k8sfoam.src.app.K8sClient')
def test_synthetic_contexts_replace_the_kubeconfig(k8s_client, synthetic_client):
    # Given / When
    response = synthetic_client.get('/contexts')

    # Then
    assert response.status_code == 200
    assert [c['context'] for c in response.json] == [SHOP, ML, PLATFORM]
    k8s_client.assert_not_called()


def test_synthetic_resources_per_context(synthetic_client):
    # Given / When
    shop = synthetic_client.get('/resources')
    gpus = synthetic_client.get(f'/resources?context={ML}')

    # Then
    assert shop.status_code == 200 and len(shop.json['nodes']) == 16
    assert 'nvidia.com/gpu' in gpus.json['resources']


def test_synthetic_simulators(synthetic_client):
    # Given
    node = synthetic_client.get('/resources').json['nodes'][0]['name']

    # When
    drain = synthetic_client.get(f'/simulate/drain/{node}')
    fit = synthetic_client.post('/simulate/fit', json={'cpu': '500m', 'memory': '1Gi'})
    replicas = synthetic_client.get('/simulate/replicas/checkout/Deployment/checkout-api?count=6')

    # Then
    assert drain.status_code == 200 and drain.json['node'] == node
    assert fit.status_code == 200 and fit.json['total'] == 16
    assert replicas.status_code == 200 and replicas.json['requested'] == 6


def test_synthetic_unknown_context_is_an_error(synthetic_client):
    # Given / When
    response = synthetic_client.get('/resources?context=prod')

    # Then
    assert response.status_code == 500
    assert response.data == b'Unknown synthetic context: prod'


def test_synthetic_clusters_stream_changes():
    # Given
    registry = SyntheticRegistry(churn_interval=0)
    events = change_events(registry, None)

    # When
    first = next(events)
    registry.churn()
    changed = next(events)

    # Then
    assert first == 'event: ready\ndata: 0\n\n'
    assert changed == 'event: changed\ndata: 1\n\n'


def test_synthetic_mode_prices_from_the_snapshot_without_network():
    # Given — every live price source would fail loudly if touched
    import threading
    fetcher = MagicMock(side_effect=AssertionError('network'))
    registry = SyntheticRegistry(churn_interval=0)
    try:
        with patch.dict('k8sfoam.src.pricing.fetchers.FETCHERS', {'aws': fetcher, 'azure': fetcher, 'gcp': fetcher}), \
                patch('k8sfoam.src.pricing.fetchers.requests.get', side_effect=AssertionError('network')) as get:
            client = create_app(synthetic=registry).test_client()

            # When
            responses = [client.get(f'/resources?context={c}') for c in (SHOP, ML, PLATFORM)]
            for t in threading.enumerate():
                if t.name == 'price-fetch':
                    t.join(5)

        # Then
        assert [r.status_code for r in responses] == [200, 200, 200]
        fetcher.assert_not_called()
        get.assert_not_called()
    finally:
        registry.close()


@pytest.mark.parametrize('context', [SHOP, ML, PLATFORM])
def test_bundled_snapshot_prices_every_synthetic_node(synthetic_client, context):
    response = synthetic_client.get(f'/resources?context={context}')

    assert response.status_code == 200
    assert response.json['pricing']['missing'] == []
    assert all(n['price'] and n['price']['hourly'] > 0 for n in response.json['nodes'])


@pytest.mark.parametrize('host, expected', [
    ('127.0.0.1', True), ('127.0.0.2', True), ('::1', True), ('localhost', True), ('LOCALHOST', True),
    ('0.0.0.0', False), ('::', False), ('10.0.0.5', False), ('example.com', False),  # nosec B104
])
def test_is_loopback(host, expected):
    assert is_loopback(host) is expected


@pytest.mark.parametrize('host, expected', [
    ('localhost:8080', 'localhost'), ('Example.COM', 'example.com'), ('[::1]:8080', '::1'), ('[::1]', '::1'),
    ('::1', '::1'), ('10.0.0.5:80', '10.0.0.5'),
])
def test_host_name_drops_port_and_brackets(host, expected):
    assert host_name(host) == expected


def run_main(*argv):
    with patch('sys.argv', ['k8sfoams', *argv]), patch('k8sfoam.src.app.load_config'), \
            patch('k8sfoam.src.app.create_app') as create_app:
        main()
    return create_app.call_args.kwargs


def test_main_on_loopback_warns_nothing_and_needs_no_token(capsys):
    # Given / When
    options = run_main()

    # Then
    assert options['token'] is None
    assert capsys.readouterr().err == ''


def test_main_on_a_network_host_warns_and_generates_a_token(capsys):
    # Given / When
    options = run_main('--host', '0.0.0.0', '--allowed-host', 'dash.example')  # nosec B104

    # Then
    err = capsys.readouterr().err
    assert 'WARNING' in err and 'kubeconfig credentials' in err
    assert len(options['token']) >= 32
    assert f'http://0.0.0.0:8080/#token={options["token"]}' in err
    assert options['allowed_hosts'] == [*LOOPBACK_HOSTS, '0.0.0.0', 'dash.example']  # nosec B104


@pytest.mark.parametrize('argv, token', [
    (['--host', '10.0.0.5', '--token', 's3cret'], 's3cret'),
    (['--host', '10.0.0.5', '--no-auth'], None),
    (['--token', 's3cret'], 's3cret'),
])
def test_main_token_options(argv, token):
    assert run_main(*argv)['token'] == token


def test_main_rejects_token_with_no_auth():
    with patch('sys.argv', ['k8sfoams', '--token', 'x', '--no-auth']), pytest.raises(SystemExit):
        main()


@pytest.mark.parametrize('token', ['', '  '])
def test_main_rejects_an_empty_token(token):
    with pytest.raises(SystemExit):
        run_main('--token', token)


@pytest.mark.parametrize('argv', [['--host', '10.0.0.5', '-d'], ['--host', '10.0.0.5', '--no-auth', '-d']])
def test_main_refuses_debug_on_a_network_host(argv):
    with pytest.raises(SystemExit):
        run_main(*argv)


def test_main_allows_debug_on_loopback():
    assert run_main('-d')['token'] is None


def test_server_log_redacts_the_token(caplog):
    # Given
    run_main()

    # When: a request line as the Werkzeug dev server logs it.
    with caplog.at_level(logging.INFO, logger='werkzeug'):
        logging.getLogger('werkzeug').info('"%s" %s %s', 'GET /events?context=a&token=s3cret HTTP/1.1', '200', '-')

    # Then
    assert 's3cret' not in caplog.text
    assert '"GET /events?context=a&token=<redacted> HTTP/1.1" 200 -' in caplog.text


@pytest.fixture
def token_client():
    with patch('k8sfoam.src.app.K8sClient'):
        yield create_app(watch=False, token='s3cret').test_client()  # nosec B106


@pytest.mark.parametrize('headers, status', [
    ({}, 401),
    ({'Authorization': 'Bearer wrong'}, 401),
    ({'Authorization': 's3cret'}, 401),
    ({'Authorization': 'Bearer s3cret'}, 200),
])
def test_token_is_required_on_api_routes(token_client, headers, status):
    # Given / When
    response = token_client.get('/advisor/status', headers=headers)

    # Then
    assert response.status_code == status


@pytest.mark.parametrize('path', ['/healthcheck', '/'])
def test_token_is_not_required_for_healthcheck_and_page(token_client, path):
    assert token_client.get(path).status_code != 401


def test_token_query_parameter_only_counts_on_the_event_stream(token_client):
    # Given / When / Then: without the watch cache /events answers 404, past the token check.
    assert token_client.get('/events?token=s3cret').status_code == 404
    assert token_client.get('/events?token=wrong').status_code == 401
    assert token_client.get('/advisor/status?token=s3cret').status_code == 401


@pytest.mark.parametrize('host, status', [
    ('localhost:8080', 200), ('127.0.0.1:8080', 200), ('[::1]:8080', 200), ('dash.example:8080', 200),
    ('evil.example', 403), ('evil.example:8080', 403),
])
def test_host_header_must_be_allowed(host, status):
    # Given
    client = create_app(watch=False, allowed_hosts=[*LOOPBACK_HOSTS, 'Dash.Example']).test_client()

    # When
    response = client.get('/advisor/status', headers={'Host': host})

    # Then
    assert response.status_code == status


def test_healthcheck_answers_any_host():
    client = create_app(watch=False).test_client()
    assert client.get('/healthcheck', headers={'Host': '10.1.2.3:8080'}).status_code == 200


@pytest.mark.parametrize('origin, refused', [
    ('http://evil.example', True),
    ('null', True),
    ('http://localhost:8080', False),
    (None, False),
])
def test_cross_origin_posts_are_refused(test_client, origin, refused):
    # Given
    headers = {'Host': 'localhost:8080', **({'Origin': origin} if origin else {})}

    # When: a body that is no object fails validation (400) once past the origin check, before any cluster is read.
    response = test_client.post('/simulate/fit', json=[], headers=headers)

    # Then
    assert (response.status_code == 403) is refused


@patch('k8sfoam.src.app.K8sClient')
def test_usage_returns_metrics_server_answer(k8s_client, test_client):
    # Given
    answer = {'available': True, 'reason': None, 'nodes': {'n1': {'cpu': 100, 'memory': 2000.0}},
              'pods': {'shop/web': {'cpu': 50, 'memory': 1000.0}}}
    k8s_client.return_value.get_usage.return_value = answer

    # When
    response = test_client.get('/usage?context=prod')

    # Then
    assert response.status_code == 200
    assert response.get_json() == answer
    k8s_client.assert_called_with('prod', DEFAULT_PAGE_SIZE)


@patch('k8sfoam.src.app.K8sClient')
def test_usage_passes_unavailable_metrics_through(k8s_client, test_client):
    # Given — the UI greys the mode out on this answer
    answer = {'available': False, 'reason': 'metrics.k8s.io answered 404: metrics-server is not installed',
              'nodes': {}, 'pods': {}}
    k8s_client.return_value.get_usage.return_value = answer

    # When / Then
    assert test_client.get('/usage').get_json() == answer


@patch('k8sfoam.src.app.K8sClient')
def test_usage_returns_internal_server_error(k8s_client, test_client):
    # Given
    k8s_client.return_value.get_usage.side_effect = Exception('Cannot connect to k8s api')

    # When
    response = test_client.get('/usage')

    # Then
    assert response.status_code == 500
    assert response.get_data(as_text=True) == 'Cannot connect to k8s api'


def test_usage_in_synthetic_mode():
    # Given
    client = create_app(synthetic=SyntheticRegistry(churn_interval=0)).test_client()

    # When
    usage = client.get(f'/usage?context={SHOP}').get_json()

    # Then
    assert usage['available'] is True and usage['pods']
