import threading
from unittest.mock import MagicMock
import pytest
from k8sfoam.src.common.dtos import PodResources
from k8sfoam.src.usage_peaks import FORGET_AFTER, UsageSampler

WEB = ('shop', 'Deployment', 'web')


def pod(name, owner_name='web'):
    return PodResources(name, 'a', 100, 1000.0, [], [], 'shop', owner_kind='Deployment', owner_name=owner_name)


def usage(**cpu):
    return {f'shop/{name.replace("_", "-")}': {'cpu': v, 'memory': v * 10} for name, v in cpu.items()}


def cluster(pods, answer):
    fake = MagicMock(stopped=False)
    fake.get_pod_resources.return_value = pods
    fake.get_usage.return_value = {'available': True, 'reason': None, 'nodes': {}, 'pods': answer}
    return fake


@pytest.fixture
def time_():
    return MagicMock(return_value=1000.0)


@pytest.fixture
def sampler(time_):
    # The hour-long interval keeps the thread asleep; the tests call tick() themselves.
    return UsageSampler(MagicMock(), interval=3600, idle_timeout=900, clock=time_, now=time_)


def test_peak_is_the_maximum_over_pods_and_time_and_survives_a_replaced_pod(sampler, time_):
    # When
    sampler.record('c', usage(web_1=50, web_2=80), [pod('web-1'), pod('web-2')])
    time_.return_value += 30
    sampler.record('c', {'shop/web-1': {'cpu': 20, 'memory': 5000}}, [pod('web-1')])
    time_.return_value += 30
    window, peaks = sampler.record('c', usage(web_3=10), [pod('web-3')])

    # Then
    assert (peaks[WEB].cpu, peaks[WEB].memory) == (80, 5000)
    assert window == peaks[WEB].window == (1000.0, 1060.0, 3, 60.0)


def test_each_workload_has_its_own_window(sampler, time_):
    # Given
    sampler.record('c', usage(web_1=50), [pod('web-1')])
    time_.return_value += 600

    # When — a new workload appears, and one has no sample yet
    window, peaks = sampler.record('c', usage(web_1=50, new_1=5), [pod('web-1'), pod('new-1', 'new'), pod('late-1', 'late')])

    # Then
    assert window.samples == 2 and peaks[WEB].window.watched == 600
    assert peaks[('shop', 'Deployment', 'new')].window == (1600.0, 1600.0, 1, 0.0)
    assert ('shop', 'Deployment', 'late') not in peaks


def test_a_gap_in_sampling_does_not_count_as_watched(time_):
    # Given
    sampler = UsageSampler(MagicMock(), interval=30, now=time_)
    sampler.record('c', usage(web_1=50), [pod('web-1')])

    # When — the laptop slept for a day
    time_.return_value += 86400
    window, _ = sampler.record('c', usage(web_1=50), [pod('web-1')])

    # Then
    assert window.last - window.first == 86400 and window.watched == 60


def test_a_workload_is_forgotten_only_after_a_while_without_pods(sampler, time_):
    # Given
    sampler.record('c', usage(web_1=50), [pod('web-1')])

    # When / Then — between two pods of a single-replica workload
    time_.return_value += 60
    assert WEB in sampler.record('c', {}, [])[1]
    time_.return_value += FORGET_AFTER
    assert WEB not in sampler.record('c', {}, [])[1]


def test_tick_samples_the_cluster_without_asking_the_registry_again(time_):
    # Given
    source = MagicMock(return_value=cluster([pod('web-1')], usage(web_1=50)))
    sampler = UsageSampler(source, interval=3600, idle_timeout=900, clock=time_, now=time_)
    sampler.get('c')

    # When
    assert sampler.tick('c') is True

    # Then — a registry lookup would keep an idle watch cache alive
    source.assert_called_once_with('c')
    assert sampler.peaks('c')[1][WEB].cpu == 50


@pytest.mark.parametrize('idle, stopped', [(901, False), (0, True)])
def test_sampling_ends_with_an_idle_context_or_a_stopped_cache_and_keeps_the_peaks(time_, idle, stopped):
    # Given
    fake = cluster([pod('web-1')], usage(web_1=50))
    sampler = UsageSampler(MagicMock(return_value=fake), interval=3600, idle_timeout=900, clock=time_, now=time_)
    sampler.get('c')
    sampler.tick('c')

    # When
    time_.return_value += idle
    fake.stopped = stopped

    # Then
    assert sampler.tick('c') is False
    assert fake.get_usage.call_count == 1
    assert sampler.peaks('c')[0].samples == 1
    sampler.get('c')  # the next request starts it again
    fake.stopped = False
    assert sampler.tick('c') is True


def test_a_failing_or_unavailable_cluster_is_not_a_sample(time_):
    # Given
    fake = cluster([], {})
    fake.get_usage.side_effect = [Exception('unreachable'), {'available': False, 'reason': '404', 'nodes': {}, 'pods': {}}]
    sampler = UsageSampler(MagicMock(return_value=fake), interval=3600, clock=time_, now=time_)
    sampler.get('c')

    # When / Then
    assert sampler.tick('c') is True and sampler.tick('c') is True
    assert sampler.peaks('c') == (None, {})


def test_the_thread_samples_in_the_background():
    # Given
    sampled = threading.Event()
    fake = cluster([pod('web-1')], usage(web_1=50))
    fake.get_pod_resources.side_effect = lambda: sampled.set() or [pod('web-1')]
    sampler = UsageSampler(MagicMock(return_value=fake), interval=0.01)

    # When
    sampler.get('c')

    # Then
    assert sampled.wait(5)
    fake.stopped = True  # ends the thread
