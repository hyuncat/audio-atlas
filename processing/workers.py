"""Bound concurrent CPU work while leaving database access on the calling thread."""
import os
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, ThreadPoolExecutor, wait
from contextlib import contextmanager
from itertools import islice
from multiprocessing import get_context


class WorkerPool:
    def __init__(self, size):
        if size < 1:
            raise ValueError("Worker count must be positive")
        self.size = size

    @staticmethod
    def available_cpus():
        if hasattr(os, "process_cpu_count"):
            return os.process_cpu_count() or 1
        if hasattr(os, "sched_getaffinity"):
            return len(os.sched_getaffinity(0)) or 1
        return os.cpu_count() or 1

    @staticmethod
    @contextmanager
    def processing_environment():
        """Temporarily limit native math threads during dataset processing."""
        # WorkerPool runs jobs concurrently. Limit parallelism inside each math operation.
        thread_limits = {
            "OMP_NUM_THREADS": "1", # pytorch
            "OPENBLAS_NUM_THREADS": "1", # numpy
            "VECLIB_MAXIMUM_THREADS": "1", # for scipy / pytorch
            # libraries included for compatibility with different versions of scipy / numpy
            "MKL_NUM_THREADS": "1", # intel math kernel
            "BLIS_NUM_THREADS": "1", # linalg
        }
        previous = {name: os.environ.get(name) for name in thread_limits}
        try:
            os.environ.update(thread_limits)
            yield  # Run the caller's with block using these settings.
        finally:
            # Restore the original environment, including variables that were absent.
            for name, value in previous.items():
                if value is None:
                    os.environ.pop(name, None)
                else:
                    os.environ[name] = value

    def completed(self, function, items, *, processes=False):
        """Yield (item, future) as tasks finish. Only the coordinator consumes results."""
        items = iter(items)
        executor = (ProcessPoolExecutor(max_workers=self.size, mp_context=get_context("spawn"))
                    if processes else ThreadPoolExecutor(max_workers=self.size))
        with executor as pool:
            pending = {}
            try:
                while True:
                    for item in islice(items, self.size - len(pending)):
                        pending[pool.submit(function, item)] = item
                    if not pending:
                        return
                    done, _ = wait(pending, return_when=FIRST_COMPLETED)
                    for future in done:
                        yield pending.pop(future), future
            finally:
                for future in pending:
                    future.cancel()
