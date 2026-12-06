"""Serve process-tree snapshots and interval samples for the wrapped preview comparison."""
import json
import os
from pathlib import Path
import sys

from el8_resources import CLOCK_TICKS, ResourceSampler, process_role, process_tree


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
                if sampler.error is not None:
                    raise sampler.error
                reply = {"started": True}
            elif command == "stop" and sampler is not None:
                sampler.stop()
                reply = sampler.report()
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
