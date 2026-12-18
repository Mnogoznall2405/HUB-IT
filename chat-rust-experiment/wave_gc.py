"""Wall-clock GC intervals for the disposable wave lab only."""
import gc
import time


class Collections:
    def __init__(self):
        self.intervals = []
        self.start = None

    def __call__(self, phase, info):
        stamp = time.perf_counter_ns()
        if phase == "start":
            self.start = stamp
        elif self.start is not None:
            self.intervals.append((info["generation"], self.start / 1e6, stamp / 1e6))
            self.start = None

    def start_recording(self):
        gc.callbacks.append(self)

    def stop_recording(self):
        gc.callbacks.remove(self)

    def snapshot(self):
        return {"threshold": gc.get_threshold(), "enabled": gc.isenabled(), "intervals": self.intervals.copy()}
