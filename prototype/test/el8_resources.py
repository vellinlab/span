"""Sample Linux process-tree resident pages and kernel CPU counters."""

import json
import math
import os
from pathlib import Path
import re
import statistics
import sys
import threading
import time

CLOCK_TICKS = os.sysconf("SC_CLK_TCK")
PAGE_KIB = os.sysconf("SC_PAGE_SIZE") // 1024
RESOURCE_INTERVAL_SECONDS = .1
CHROMIUM_TYPE = re.compile(rb"--type=(renderer|gpu-process|utility|zygote|crashpad-handler)")
CHROMIUM_TYPE_IN_TITLE = re.compile(rb"(?:^|[\0 ])" + CHROMIUM_TYPE.pattern + rb"(?=[\0 ]|$)")
NETWORK_SERVICE = "network.mojom.NetworkService"
NETWORK_SWITCH = f"--utility-sub-type={NETWORK_SERVICE}".encode()
NETWORK_SWITCH_IN_TITLE = re.compile(rb"(?:^| )" + re.escape(NETWORK_SWITCH) + rb"(?= |$)")


def chromium_type_switches(command):
    return sorted({value.decode() for value in CHROMIUM_TYPE_IN_TITLE.findall(command)})


def process_role(process, root_pid, chromium_roles):
    if process == root_pid:
        return "main"
    reported = chromium_roles.get(process)
    # CDP can group Chromium child processes under a generic role.
    if reported and reported.lower() not in ("other", "utility"):
        return reported
    directory = Path(f"/proc/{process}")
    try:
        args = (directory / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
    except OSError:
        return "exited"
    types = [match.group(1).decode() for arg in args if (match := CHROMIUM_TYPE.fullmatch(arg))]
    title = b""
    if not types and len(args) == 1 and b" --type=" in args[0]:
        # Chromium on EL8 rewrites argv to one process title with embedded switches.
        try:
            image = (directory / "exe").readlink().name
        except OSError:
            image = None
        if image in ("span-preview", "electron"):
            title = args[0]
            types = chromium_type_switches(title)
    if len(types) == 1:
        if types[0] == "utility" and (NETWORK_SWITCH in args or NETWORK_SWITCH_IN_TITLE.search(title)):
            return NETWORK_SERVICE
        return "crashpad" if types[0] == "crashpad-handler" else types[0]
    executable = os.path.basename(args[0])
    if executable == b"chrome_crashpad_handler":
        return "crashpad"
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


def describe_process(process, parent, role, cdp_role, memory):
    directory = Path(f"/proc/{process}")
    try:
        executable = os.path.basename((directory / "exe").readlink())
    except OSError:
        executable = None
    try:
        name = (directory / "comm").read_text().strip()
    except OSError:
        name = None
    try:
        command = (directory / "cmdline").read_bytes()
    except OSError:
        command = b""
    # Keep only Chromium role switches. Command lines themselves can include paths and arguments.
    return {"pid": process, "parent_pid": parent, "comm": name, "executable": executable,
            "role": role, "cdp_role": cdp_role, "argv_count": len(command.rstrip(b"\0").split(b"\0")) if command else 0,
            "type_switches": chromium_type_switches(command), "memory_kib": memory}


def snapshot_process_tree(pid, chromium_roles=None, *, include_process_details=False):
    app = process_tree(pid)
    ticks = {process: int(fields[11]) + int(fields[12]) for process, fields in app.items()}
    memory = dict.fromkeys(("Pss", "Rss", "Private_Dirty"), 0)
    pss_classes = {"Pss_Anon", "Pss_File", "Pss_Shmem"}
    roles = {}
    details = []
    chromium_roles = chromium_roles or {}
    for process in app:
        try:
            lines = Path(f"/proc/{process}/smaps_rollup").read_text().splitlines()
        except OSError:
            continue
        role = process_role(process, pid, chromium_roles)
        group = roles.setdefault(role, dict.fromkeys((*memory, "processes", "cpu_ms"), 0))
        group["processes"] += 1
        group["cpu_ms"] += 1000 * ticks.get(process, 0) / CLOCK_TICKS
        resident = {}
        for line in lines:
            key, _, value = line.partition(":")
            if key in memory:
                kib = int(value.split()[0])
                memory[key] += kib
                group[key] += kib
            if include_process_details and (key in memory or key in pss_classes):
                resident[key] = int(value.split()[0])
        if include_process_details:
            details.append(describe_process(process, int(app[process][1]), role, chromium_roles.get(process), resident))
    app_ticks = sum(ticks.get(process, 0) for process in app)
    memory.update(tree_cpu_ms=1000 * app_ticks / CLOCK_TICKS,
                  main_cpu_ms=1000 * ticks.get(pid, 0) / CLOCK_TICKS,
                  processes=len(app), by_role=roles)
    if include_process_details:
        memory["process_details"] = details
    return memory


class ResourceSampler:
    """Sample kernel RSS counters outside the app's pinned CPU."""

    def __init__(self, pid, chromium_roles=None, *, cpu_by_role=False):
        self.pid = pid
        self.chromium_roles = chromium_roles or {}
        self.cpu_by_role = cpu_by_role
        self.samples = []
        self.ready = threading.Event()
        self.stopping = threading.Event()
        self.error = None
        self.thread = threading.Thread(target=self.collect)

    def collect(self):
        try:
            os.sched_setaffinity(0, {max(os.sched_getaffinity(0))})
            self.started = time.monotonic()
            next_sample = self.started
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
                sample = {
                    "elapsed_ms": round((timestamp - self.started) * 1000, 2),
                    "rss_kib": sum(rss_by_role.values()),
                    "rss_by_role_kib": rss_by_role,
                    "cpu_ms": 1000 * ticks / CLOCK_TICKS,
                    "processes": len(processes),
                }
                if self.cpu_by_role:
                    # Use only this process's time. The inclusive tree total above also retains reaped children.
                    sample["process_cpu"] = {
                        f"{pid}:{fields[19]}": {
                            "role": live_roles[(pid, fields[19])],
                            "ticks": int(fields[11]) + int(fields[12]),
                        }
                        for pid, fields in processes.items()
                    }
                self.samples.append(sample)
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

    def elapsed_ms(self):
        if self.error is not None:
            raise self.error
        return (time.monotonic() - self.started) * 1000

    def report(self, phases=()):
        if self.error is not None:
            raise self.error
        if len(self.samples) < 20:
            raise RuntimeError(f"Too few process-tree samples: {len(self.samples)}")
        result = {**self.summarize(self.samples), "samples": self.samples}
        if phases:
            result["phases"] = {}
            for name, start, end in phases:
                start, end = round(start, 2), round(end, 2)
                samples = [sample for sample in self.samples if start <= sample["elapsed_ms"] < end]
                phase = {"window_ms": [start, end], "sample_count": len(samples)}
                if len(samples) >= 2:
                    phase.update(self.summarize(samples))
                    phase["first_rss_kib"] = samples[0]["rss_kib"]
                result["phases"][name] = phase
        return result

    @staticmethod
    def summarize(samples):
        ordered = sorted(samples, key=lambda sample: sample["rss_kib"])
        rss = [sample["rss_kib"] for sample in ordered]
        p95 = ordered[math.ceil(.95 * len(ordered)) - 1]
        first, last = samples[0], samples[-1]
        elapsed = last["elapsed_ms"] - first["elapsed_ms"]
        cpu = last["cpu_ms"] - first["cpu_ms"]
        if elapsed <= 0 or cpu < 0:
            raise RuntimeError("Invalid process-tree time counters")
        result = {
            "elapsed_ms": elapsed,
            "cpu_tree_ms": round(cpu, 2),
            "cpu_percent_of_one_core": round(100 * cpu / elapsed, 2),
            "rss_kib": {"p50": statistics.median(rss), "p95": p95["rss_kib"]},
            "rss_p95_sample": p95,
            "sample_count": len(rss),
        }
        if "process_cpu" in first:
            # Attribute the CPU of processes observed at both endpoints. The start tick guards against PID reuse.
            role_ticks = {}
            for identity, after in last["process_cpu"].items():
                before = first["process_cpu"].get(identity)
                if before is None:
                    continue
                role = after["role"]
                role_ticks[role] = role_ticks.get(role, 0) + after["ticks"] - before["ticks"]
            result["cpu_by_role_ms"] = {
                role: round(1000 * ticks / CLOCK_TICKS, 2) for role, ticks in role_ticks.items()
            }
            result["cpu_unattributed_ms"] = round(cpu - 1000 * sum(role_ticks.values()) / CLOCK_TICKS, 2)
        return result


def main():
    observer_cpu = os.environ.get("SPAN_INPUT_OBSERVER_CPU")
    if observer_cpu is not None:
        os.sched_setaffinity(0, {int(observer_cpu)})
    if sys.argv[1:2] == ["--snapshot"]:
        pid, renderer = map(int, sys.argv[2:])
        print(json.dumps(snapshot_process_tree(pid, {renderer: "renderer"}, include_process_details=True)))
        return
    pid, renderer = map(int, sys.argv[1:])
    with ResourceSampler(pid, {renderer: "renderer"}) as sampler:
        if sampler.error is not None:
            raise sampler.error
        if not sampler.samples[0]["rss_by_role_kib"].get("renderer"):
            raise RuntimeError("The active renderer is missing from the initial process-tree sample")
        print(json.dumps("sampling"), flush=True)
        if sys.stdin.readline().strip() != "stop":
            raise RuntimeError("The process-tree sampling interval was not completed")
    print(json.dumps(sampler.report()), flush=True)


if __name__ == "__main__":
    main()
