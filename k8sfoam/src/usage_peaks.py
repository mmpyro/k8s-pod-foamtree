"""Peak CPU and memory usage per workload, sampled while the server runs.

metrics-server only knows the current usage, so the peaks are kept here, in
memory: a restart loses them.
"""
import logging
import threading
import time
from typing import Any, Callable, Dict, Iterable, Optional, Tuple
from k8sfoam.src.common.dtos import PodResources
from k8sfoam.src.common.rightsizing import Peak, Window, WorkloadKey, workload_key
from k8sfoam.src.k8s.cache import IDLE_TIMEOUT

log = logging.getLogger(__name__)

SAMPLE_INTERVAL = 30.0
# A workload without pods is forgotten after this long, not at once: a
# single-replica workload has none while its pod is being replaced.
FORGET_AFTER = 60 * 60


class UsageSampler():
    """Hands out the clusters of `source` and samples the usage of each one while it is in use.

    One daemon thread per context, so an API server that hangs only holds up its
    own samples. A thread ends once its context was not asked for during
    `idle_timeout`, or once its watch cache stopped. It reads the cluster object
    the last request got and never asks the registry, which would count as use
    and keep an idle watch cache alive.
    """

    def __init__(self, source: Callable[[Optional[str]], Any], interval: float = SAMPLE_INTERVAL,
                 idle_timeout: float = IDLE_TIMEOUT, clock: Callable[[], float] = time.monotonic,
                 now: Callable[[], float] = time.time):
        self.__source = source
        self.__interval = interval
        self.__idle_timeout = idle_timeout
        self.__clock = clock
        self.__now = now
        self.__lock = threading.Lock()
        # The cluster each running thread samples, and when it was last asked for.
        self.__active: Dict[Optional[str], Tuple[Any, float]] = {}
        self.__windows: Dict[Optional[str], Window] = {}
        self.__peaks: Dict[Optional[str], Dict[WorkloadKey, Peak]] = {}
        # When each workload last had a pod.
        self.__seen: Dict[Optional[str], Dict[WorkloadKey, float]] = {}

    def get(self, context: Optional[str]) -> Any:
        """The cluster of `context`, as a Registry returns it; its usage is sampled from now on."""
        cluster = self.__source(context)
        with self.__lock:
            started = context in self.__active
            self.__active[context] = (cluster, self.__clock())
        if not started:
            threading.Thread(target=self.__run, args=(context,), name='usage-peaks', daemon=True).start()
        return cluster

    def peaks(self, context: Optional[str]) -> Tuple[Optional[Window], Dict[WorkloadKey, Peak]]:
        """When the context was sampled (None: never) and the peak of each of its workloads."""
        with self.__lock:
            return self.__windows.get(context), dict(self.__peaks.get(context, {}))

    def tick(self, context: Optional[str]) -> bool:
        """Take the context's next sample; False once it is idle and its thread should end."""
        with self.__lock:
            cluster, last_used = self.__active[context]
            if self.__clock() - last_used > self.__idle_timeout or getattr(cluster, 'stopped', False) is True:
                del self.__active[context]
                return False
        try:
            usage = cluster.get_usage()
            if usage['available']:
                self.record(context, usage['pods'], cluster.get_pod_resources())
        except Exception as ex:
            log.info('Usage of %s not sampled: %s', context, ex)
        return True

    def record(self, context: Optional[str], usage: Dict[str, Dict[str, float]],
               pods: Iterable[PodResources]) -> Tuple[Window, Dict[WorkloadKey, Peak]]:
        """Merge one metrics-server answer into the peaks of the context's workloads, and return them."""
        used: Dict[WorkloadKey, Tuple[float, float]] = {}
        present = set()
        for pod in pods:
            key = workload_key(pod)
            present.add(key)
            live = usage.get(f'{pod.namespace}/{pod.name}')
            if live is not None:
                cpu, memory = used.get(key, (0, 0))
                used[key] = max(cpu, live['cpu']), max(memory, live['memory'])
        now = self.__now()
        with self.__lock:
            window = self.__windows[context] = self.__extend(self.__windows.get(context), now)
            peaks = self.__peaks.setdefault(context, {})
            for key, (cpu, memory) in used.items():
                old = peaks.get(key)
                peaks[key] = Peak(max(cpu, old.cpu) if old else cpu, max(memory, old.memory) if old else memory,
                                  self.__extend(old.window if old else None, now))
            seen = self.__seen.setdefault(context, {})
            seen.update(dict.fromkeys(present, now))
            for key in [k for k, at in seen.items() if now - at > FORGET_AFTER]:
                del seen[key]
                peaks.pop(key, None)
            return window, dict(peaks)

    def __extend(self, window: Optional[Window], now: float) -> Window:
        if window is None:
            return Window(now, now, 1, 0.0)
        # A long gap means nobody watched (idle context, sleeping laptop), so it does not count as watched.
        gap = min(max(now - window.last, 0.0), 2 * self.__interval)
        return Window(window.first, now, window.samples + 1, window.watched + gap)

    def __run(self, context: Optional[str]) -> None:
        # Sleeps first: the watch cache of a new context is still listing.
        while True:
            time.sleep(self.__interval)
            if not self.tick(context):
                return
