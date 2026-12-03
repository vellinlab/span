"""Linux process-tree sampling for the desktop benchmarks."""
import json
import math
import os
from pathlib import Path
import statistics
import sys
import threading
import time

CLOCK_TICKS = os.sysconf("SC_CLK_TCK")
PAGE_KIB = os.sysconf("SC_PAGE_SIZE") // 1024
RESOURCE_INTERVAL_SECONDS = .1


def process_role(process, root_pid, chromium_roles):
    if process == root_pid:
        return "main"
    if process in chromium_roles:
        return chromium_roles[process]
    try:
        args = Path(f"/proc/{process}/cmdline").read_bytes().split(b"\0")
    except OSError:
        return "exited"
    for arg in args:
        if arg in (b"--type=renderer", b"--type=gpu-process", b"--type=utility", b"--type=zygote"):
            return arg.decode().split("=")[1]
    executable = os.path.basename(args[0])
    if executable == b"span-workbench-core":
        return "agent-fixture" if b"--fixture" in args else "workbench-service"
    if executable in (b"sh", b"bash", b"dash", b"sleep"):
        return "shell"
    return "other"


def process_tree(pid):
    children = {}
    processes = {}
    for file in Path("/proc").glob("[0-9]*/stat"):
        try:
            fields = file.read_text().rsplit(")", 1)[1].split()
        except (OSError, IndexError):
            continue
        process = int(file.parent.name)
        children.setdefault(int(fields[1]), []).append(process)
        processes[process] = fields
    app = [pid]
    for process in app:
        app.extend(children.get(process, []))
    return {process: processes[process] for process in app if process in processes}


def stats(pid, chromium_roles=None):
    app = process_tree(pid)
    ticks = {process: int(fields[11]) + int(fields[12]) for process, fields in app.items()}
    memory = dict.fromkeys(("Pss", "Rss", "Private_Dirty"), 0)
    roles = {}
    chromium_roles = chromium_roles or {}
    for process in app:
        try:
            lines = Path(f"/proc/{process}/smaps_rollup").read_text().splitlines()
        except OSError:
            continue
        group = roles.setdefault(process_role(process, pid, chromium_roles), dict.fromkeys((*memory, "processes", "cpu_ms"), 0))
        group["processes"] += 1
        group["cpu_ms"] += 1000 * ticks.get(process, 0) / CLOCK_TICKS
        for line in lines:
            key, _, value = line.partition(":")
            if key in memory:
                kib = int(value.split()[0])
                memory[key] += kib
                group[key] += kib
    app_ticks = sum(ticks.get(process, 0) for process in app)
    memory.update(tree_cpu_ms=1000 * app_ticks / CLOCK_TICKS,
                  main_cpu_ms=1000 * ticks.get(pid, 0) / CLOCK_TICKS,
                  processes=len(app), by_role=roles)
    return memory


class ResourceSampler:
    """Sample kernel RSS counters outside the app's pinned CPU."""

    def __init__(self, pid):
        self.pid = pid
        self.samples = []
        self.ready = threading.Event()
        self.stopping = threading.Event()
        self.error = None
        self.thread = threading.Thread(target=self.collect)

    def collect(self):
        try:
            os.sched_setaffinity(0, {max(os.sched_getaffinity(0))})
            started = time.monotonic()
            next_sample = started
            while True:
                stopping = self.stopping.is_set()
                timestamp = time.monotonic()
                processes = process_tree(self.pid)
                if self.pid not in processes:
                    raise RuntimeError("Span exited during process-tree sampling")
                rss = sum(int(fields[21]) for fields in processes.values()) * PAGE_KIB
                # Include CPU time of already-reaped children, such as terminal commands.
                ticks = sum(sum(map(int, fields[11:15])) for fields in processes.values())
                self.samples.append({
                    "elapsed_ms": round((timestamp - started) * 1000, 2),
                    "rss_kib": rss,
                    "cpu_ms": 1000 * ticks / CLOCK_TICKS,
                    "processes": len(processes),
                })
                self.ready.set()
                if stopping:
                    return
                next_sample = max(next_sample + RESOURCE_INTERVAL_SECONDS, timestamp)
                self.stopping.wait(max(0, next_sample - time.monotonic()))
        except Exception as error:
            self.error = error
            self.ready.set()

    def __enter__(self):
        self.thread.start()
        self.ready.wait()
        return self

    def __exit__(self, *exc):
        self.stop()

    def stop(self):
        self.stopping.set()
        self.thread.join()

    def report(self):
        if self.error is not None:
            raise self.error
        if len(self.samples) < 20:
            raise RuntimeError(f"Too few process-tree samples: {len(self.samples)}")
        rss = sorted(entry["rss_kib"] for entry in self.samples)
        first, last = self.samples[0], self.samples[-1]
        elapsed = last["elapsed_ms"] - first["elapsed_ms"]
        cpu = last["cpu_ms"] - first["cpu_ms"]
        if elapsed <= 0 or cpu < 0:
            raise RuntimeError("Invalid process-tree time counters")
        return {
            "elapsed_ms": elapsed,
            "cpu_tree_ms": round(cpu, 2),
            "cpu_percent_of_one_core": round(100 * cpu / elapsed, 2),
            "rss_kib": {"p50": statistics.median(rss), "p95": rss[math.ceil(.95 * len(rss)) - 1]},
            "sample_count": len(rss),
            "samples": self.samples,
        }


def main():
    pid, observer_cpu = map(int, sys.argv[1:])
    os.sched_setaffinity(0, {observer_cpu})
    before = stats(pid)
    with ResourceSampler(pid) as sampler:
        if sampler.error is not None:
            raise sampler.error
        print("ready", flush=True)
        sys.stdin.read()
    after = stats(pid)
    memory_keys = ("Pss", "Rss", "Private_Dirty")
    print(json.dumps({**sampler.report(),
                      "observer_cpu": observer_cpu,
                      "memory_kib": {phase: {key: measurement[key] for key in memory_keys}
                                     for phase, measurement in (("before", before), ("after", after))}}))


if __name__ == "__main__":
    main()
