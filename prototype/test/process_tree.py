"""Serve process-tree snapshots and interval samples for the wrapped preview comparison."""
import json
import os
import sys

from el8_resources import ResourceSampler, snapshot_process_tree


def serve(pid, renderer):
    observer_cpu = os.environ.get("SPAN_RESOURCE_OBSERVER_CPU")
    if observer_cpu is not None:
        os.sched_setaffinity(0, {int(observer_cpu)})
    roles = {renderer: "renderer"}
    sampler = None
    try:
        for command in sys.stdin:
            command = command.strip()
            if command == "start" and sampler is None:
                sampler = ResourceSampler(pid, roles).__enter__()
                if sampler.error is not None:
                    raise sampler.error
                reply = {"started": True}
            elif command == "stop" and sampler is not None:
                sampler.stop()
                reply = sampler.report()
                sampler = None
            elif command == "snapshot" and sampler is None:
                reply = snapshot_process_tree(pid, roles)
            else:
                raise RuntimeError(f"Unexpected resource sample command: {command}")
            print(json.dumps(reply), flush=True)
    finally:
        if sampler is not None:
            sampler.stop()


if __name__ == "__main__":
    serve(*map(int, sys.argv[1:]))
