import bitmath  # type: ignore
import pytest
from kubernetes.client.exceptions import ApiException  # type: ignore
from k8sfoam.src.common.dtos import DisruptionBudget
from k8sfoam.src.k8s.k8s_client import K8sClient, api_client, core_v1, metrics_v1, policy_v1, list_all, DEFAULT_PAGE_SIZE
from unittest.mock import patch, MagicMock, call
from k8sfoam.tests.common.mocks import create_node, create_pod, create_container, create_list, create_pdb
from pydash import py_ as _  # type: ignore

POD_SELECTOR = 'status.phase!=Succeeded,status.phase!=Failed'


@pytest.fixture(autouse=True)
def fresh_client_cache():
    api_client.cache_clear()
    core_v1.cache_clear()
    policy_v1.cache_clear()
    metrics_v1.cache_clear()


@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_should_return_disruption_budgets(client, config):
    # Given
    policy = client.PolicyV1Api.return_value
    policy.list_pod_disruption_budget_for_all_namespaces.return_value = create_list([
        create_pdb('db-pdb', 'shop', {'app': 'db'}, disruptions_allowed=1),
        create_pdb('nothing', 'shop', selector=False, disruptions_allowed=0)])

    # When
    budgets = K8sClient('prod').get_disruption_budgets()

    # Then
    policy.list_pod_disruption_budget_for_all_namespaces.assert_called_once_with(limit=DEFAULT_PAGE_SIZE,
                                                                                 _continue=None)
    assert budgets == [
        DisruptionBudget('db-pdb', 'shop', {'matchLabels': {'app': 'db'}, 'matchExpressions': []}, 1),
        DisruptionBudget('nothing', 'shop', None, 0)]


@pytest.mark.parametrize('status', [403, 404])
@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_disruption_budgets_are_not_checked_without_access(client, config, status):
    # Given — RBAC denies listing PDBs, or the cluster serves no policy/v1
    client.PolicyV1Api.return_value.list_pod_disruption_budget_for_all_namespaces.side_effect = \
        ApiException(status=status)

    # When / Then
    assert K8sClient('prod').get_disruption_budgets() is None


@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_disruption_budgets_raise_other_api_errors(client, config):
    # Given
    client.PolicyV1Api.return_value.list_pod_disruption_budget_for_all_namespaces.side_effect = \
        ApiException(status=500)

    # When / Then
    with pytest.raises(ApiException):
        K8sClient('prod').get_disruption_budgets()


@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_core_and_policy_clients_share_one_api_client(client, config):
    # When
    core_v1('prod')
    policy_v1('prod')

    # Then — the kubeconfig's exec plugin runs once per context
    config.new_client_from_config.assert_called_once_with(context='prod')


@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_should_return_node_resources(client, config):
    # Given
    k8s_client = K8sClient()
    v1_client = MagicMock()
    v1_client.list_node.return_value = create_list([create_node('minikube', '2', '8162156Ki')])
    client.CoreV1Api.return_value = v1_client

    # When
    node_resources = [*k8s_client.get_node_resources()]

    # Then
    assert _.head(node_resources).name == 'minikube'
    assert _.head(node_resources).cpu == 2000
    assert _.head(node_resources).memory == bitmath.KiB(8162156).kB


@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_should_return_pod_resources(client, config):
    # Given
    k8s_client = K8sClient()
    v1_client = MagicMock()
    v1_client.list_pod_for_all_namespaces.return_value = create_list(
        [create_pod('etcd', 'minikube', containers=[create_container('etcd', '100m', '1G')])])
    client.CoreV1Api.return_value = v1_client

    # When
    pod_resources = [*k8s_client.get_pod_resources()]

    # Then
    v1_client.list_pod_for_all_namespaces.assert_called_once_with(
        limit=DEFAULT_PAGE_SIZE, _continue=None, field_selector=POD_SELECTOR)
    pod = _.head(pod_resources)
    assert pod.name == 'etcd'
    assert pod.node_name == 'minikube'
    assert _.head(pod.containers).name == 'etcd'
    assert _.head(pod.containers).cpu == 100
    assert _.head(pod.containers).memory == bitmath.GB(1).kB


@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_should_page_through_pods_with_continue_tokens(client, config):
    # Given — three pages chained by continue tokens
    v1_client = MagicMock()
    v1_client.list_pod_for_all_namespaces.side_effect = [
        create_list([create_pod('a', 'n1'), create_pod('b', 'n1')], next_page='t1'),
        create_list([create_pod('c', 'n2'), create_pod('d', 'n2')], next_page='t2'),
        create_list([create_pod('e', 'n3')]),
    ]
    client.CoreV1Api.return_value = v1_client

    # When
    pods = [*K8sClient(page_size=2).get_pod_resources()]

    # Then — every page is read, each with the token the previous one returned
    assert [p.name for p in pods] == ['a', 'b', 'c', 'd', 'e']
    assert v1_client.list_pod_for_all_namespaces.call_args_list == [
        call(limit=2, _continue=None, field_selector=POD_SELECTOR),
        call(limit=2, _continue='t1', field_selector=POD_SELECTOR),
        call(limit=2, _continue='t2', field_selector=POD_SELECTOR),
    ]


@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_should_page_through_nodes(client, config):
    # Given
    v1_client = MagicMock()
    v1_client.list_node.side_effect = [create_list([create_node('a', '1', '1Gi')], next_page='t1'),
                                       create_list([create_node('b', '1', '1Gi')])]
    client.CoreV1Api.return_value = v1_client

    # When
    nodes = [*K8sClient(page_size=1).get_node_resources()]

    # Then
    assert [n.name for n in nodes] == ['a', 'b']
    assert v1_client.list_node.call_args_list == [call(limit=1, _continue=None), call(limit=1, _continue='t1')]


@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_should_bound_list_calls_by_the_timeout(client, config):
    # Given
    v1_client = client.CoreV1Api.return_value
    v1_client.list_node.return_value = create_list([create_node('a', '1', '1Gi')])
    v1_client.list_pod_for_all_namespaces.return_value = create_list([create_pod('p', 'a')])
    k8s_client = K8sClient(page_size=10, timeout=5)

    # When
    [*k8s_client.get_node_resources()], [*k8s_client.get_pod_resources()]

    # Then
    assert v1_client.list_node.call_args == call(limit=10, _continue=None, _request_timeout=5)
    assert v1_client.list_pod_for_all_namespaces.call_args == call(limit=10, _continue=None, _request_timeout=5,
                                                                   field_selector=POD_SELECTOR)


def test_list_all_returns_the_snapshot_resource_version():
    # Given — every page of one paginated LIST shares the snapshot's version
    func = MagicMock(side_effect=[create_list(['a'], next_page='t1', resource_version='42'),
                                  create_list(['b'], resource_version='42')])

    # When
    items, resource_version = list_all(func, 1)

    # Then — the informer starts its WATCH from here
    assert items == ['a', 'b']
    assert resource_version == '42'


@patch('k8sfoam.src.k8s.k8s_client.config')
def test_should_return_k8s_contexts(config):
    # Given
    config.list_kube_config_contexts.return_value = ([{'context': {'cluster': 'minikube', 'extensions': [{'extension': {'last-update': 'Fri, 09 Jul 2021 16:29:57 CEST', 'provider': 'minikube.sigs.k8s.io', 'version': 'v1.21.0'}, 'name': 'context_info'}], 'namespace': 'default', 'user': 'minikube'}, 'name': 'minikube'}, {'context': {'cluster': 'minikube-test', 'extensions': [{'extension': {'last-update': 'Fri, 09 Jul 2021 16:29:57 CEST', 'provider': 'minikube.sigs.k8s.io', 'version': 'v1.21.0'}, 'name': 'context_info'}], 'namespace': 'default', 'user': 'minikube-test'}, 'name': 'minikube-test'}], {'context': {'cluster': 'minikube', 'extensions': [{'extension': {'last-update': 'Fri, 09 Jul 2021 16:29:57 CEST', 'provider': 'minikube.sigs.k8s.io', 'version': 'v1.21.0'}, 'name': 'context_info'}], 'namespace': 'default', 'user': 'minikube'}, 'name': 'minikube'})  # noqa: E501
    k8s_client = K8sClient()

    # When
    contexts = k8s_client.get_contexts()

    # Then
    assert len(contexts) == 2
    assert contexts[0]['context'] == 'minikube'
    assert contexts[0]['active'] is True
    assert contexts[1]['context'] == 'minikube-test'
    assert contexts[1]['active'] is False


@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_should_build_one_api_client_per_context(client, config):
    # Given — every browser refresh asks twice (cpu, then memory)
    v1_client = client.CoreV1Api.return_value
    v1_client.list_node.return_value = create_list([])
    v1_client.list_pod_for_all_namespaces.return_value = create_list([])
    for context in ['prod', 'dev', 'prod', 'dev']:
        # When
        [*K8sClient(context).get_node_resources()]
        [*K8sClient(context).get_pod_resources()]

    # Then — the kubeconfig (and any exec plugin in it) is read once per context
    assert config.new_client_from_config.call_args_list == [call(context='prod'), call(context='dev')]
    config.load_kube_config.assert_not_called()


@patch('k8sfoam.src.k8s.k8s_client.config')
def test_listing_contexts_builds_no_api_client(config):
    # Given
    config.list_kube_config_contexts.return_value = ([{'name': 'prod'}], {'name': 'prod'})

    # When
    K8sClient().get_contexts()

    # Then — no credentials are fetched just to fill the context picker
    config.new_client_from_config.assert_not_called()
    config.load_kube_config.assert_not_called()


@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_should_return_usage_from_metrics_server(client, config):
    # Given — metrics.k8s.io answers plain dicts, cpu in nanocores and memory in Ki
    metrics = {
        'nodes': {'items': [{'metadata': {'name': 'node-a'}, 'usage': {'cpu': '1500000000n', 'memory': '2000Ki'}}]},
        'pods': {'items': [{'metadata': {'name': 'web-1', 'namespace': 'shop'}, 'containers': [
            {'name': 'app', 'usage': {'cpu': '100m', 'memory': '1000Ki'}},
            {'name': 'side', 'usage': {'cpu': '20000000n', 'memory': '24Ki'}}]}]},
    }
    client.CustomObjectsApi.return_value.list_cluster_custom_object.side_effect = \
        lambda group, version, plural: metrics[plural]

    # When
    usage = K8sClient('prod').get_usage()

    # Then — millicores and decimal kB, a pod summed over its containers
    assert usage == {'available': True, 'reason': None,
                     'nodes': {'node-a': {'cpu': 1500, 'memory': 2048.0}},
                     'pods': {'shop/web-1': {'cpu': 120, 'memory': 1048.576}}}


@pytest.mark.parametrize('status, hint', [(404, 'not installed'), (503, 'not ready'), (403, 'may not list')])
@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_usage_is_unavailable_when_metrics_server_cannot_be_read(client, config, status, hint):
    # Given — no metrics-server, a broken one, or RBAC denies it
    client.CustomObjectsApi.return_value.list_cluster_custom_object.side_effect = ApiException(status=status)

    # When
    usage = K8sClient('prod').get_usage()

    # Then
    assert usage['available'] is False and usage['nodes'] == {} and usage['pods'] == {}
    assert str(status) in usage['reason'] and hint in usage['reason']


@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_usage_raises_when_the_cluster_is_unreachable(client, config):
    # Given
    client.CustomObjectsApi.return_value.list_cluster_custom_object.side_effect = ConnectionError('refused')

    # When / Then
    with pytest.raises(ConnectionError):
        K8sClient('prod').get_usage()


@patch('k8sfoam.src.k8s.k8s_client.config')
@patch('k8sfoam.src.k8s.k8s_client.client')
def test_usage_names_the_api_reason_for_an_unmapped_status(client, config):
    # Given — an API error with no hint of its own
    client.CustomObjectsApi.return_value.list_cluster_custom_object.side_effect = \
        ApiException(status=500, reason='Internal Server Error')

    # When
    usage = K8sClient('prod').get_usage()

    # Then — still unavailable, not a 500 from /usage
    assert usage == {'available': False, 'reason': 'metrics.k8s.io answered 500: Internal Server Error', 'nodes': {}, 'pods': {}}
