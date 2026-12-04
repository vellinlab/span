"""Measure the Linux application's process tree with kernel counters."""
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

    def __init__(self, pid, chromium_roles=None):
        self.pid = pid
        self.chromium_roles = chromium_roles or {}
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
            roles = {}
            while True:
                stopping = self.stopping.is_set()
                timestamp = time.monotonic()
                processes = process_tree(self.pid)
                if self.pid not in processes:
                    raise RuntimeError("Span exited during process-tree sampling")
                live_roles = {}
                rss_by_role = {}
                for pid, fields in processes.items():
                    identity = (pid, fields[19])
                    role = roles.get(identity)
                    if role is None:
                        # CDP labels belong to processes already present at the start of this phase.
                        role = process_role(pid, self.pid, self.chromium_roles if not self.samples else {})
                    live_roles[identity] = role
                    rss_by_role[role] = rss_by_role.get(role, 0) + int(fields[21]) * PAGE_KIB
                roles = live_roles
                # Include CPU time of already-reaped children, such as terminal commands.
                ticks = sum(sum(map(int, fields[11:15])) for fields in processes.values())
                self.samples.append({
                    "elapsed_ms": round((timestamp - started) * 1000, 2),
                    "rss_kib": sum(rss_by_role.values()),
                    "rss_by_role_kib": rss_by_role,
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

    def report(self, window_ms=None):
        if self.error is not None:
            raise self.error
        samples = self.samples
        if window_ms is not None:
            target = samples[0]["elapsed_ms"] + window_ms
            if samples[-1]["elapsed_ms"] < target:
                raise RuntimeError("The sampler did not reach the comparison endpoint")
            end = min(range(len(samples)), key=lambda index: abs(samples[index]["elapsed_ms"] - target))
            if abs(samples[end]["elapsed_ms"] - target) > 100:
                raise RuntimeError("No native sample within one interval of the comparison endpoint")
            samples = samples[:end + 1]
        if len(samples) < 20:
            raise RuntimeError(f"Too few process-tree samples: {len(samples)}")
        ordered = sorted(samples, key=lambda sample: sample["rss_kib"])
        rss = [sample["rss_kib"] for sample in ordered]
        p95 = ordered[math.ceil(.95 * len(ordered)) - 1]
        first, last = samples[0], samples[-1]
        elapsed = last["elapsed_ms"] - first["elapsed_ms"]
        cpu = last["cpu_ms"] - first["cpu_ms"]
        if elapsed <= 0 or cpu < 0:
            raise RuntimeError("Invalid process-tree time counters")
        return {
            "elapsed_ms": elapsed,
            "cpu_tree_ms": round(cpu, 2),
            "cpu_percent_of_one_core": round(100 * cpu / elapsed, 2),
            "rss_kib": {"p50": statistics.median(rss), "p95": p95["rss_kib"]},
            "rss_p95_sample": p95,
            "sample_count": len(rss),
            "samples": samples,
            **({"rawSamples": self.samples} if window_ms is not None else {}),
        }


def serve(pid):
    observer_cpu = os.environ.get("SPAN_RESOURCE_OBSERVER_CPU")
    if observer_cpu is not None:
        os.sched_setaffinity(0, {int(observer_cpu)})
    sampler = None
    try:
        for command in sys.stdin:
            command = command.strip()
            if command == "start" and sampler is None:
                sampler = ResourceSampler(pid).__enter__()
                reply = {"started": True}
            elif command.startswith("stop ") and sampler is not None:
                sampler.stop()
                reply = sampler.report(int(command.split()[1]))
                sampler = None
            elif command == "snapshot" and sampler is None:
                reply = stats(pid)
            else:
                raise RuntimeError(f"Unexpected resource sample command: {command}")
            print(json.dumps(reply), flush=True)
    finally:
        if sampler is not None:
            sampler.stop()


if __name__ == "__main__":
    serve(int(sys.argv[1]))
