"""Serve process-tree snapshots and interval samples for the wrapped preview comparison."""
import json
import os
import sys

from el8_resources import ResourceSampler, memory_snapshot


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
                reply = memory_snapshot(pid)
            else:
                raise RuntimeError(f"Unexpected resource sample command: {command}")
            print(json.dumps(reply), flush=True)
    finally:
        if sampler is not None:
            sampler.stop()


if __name__ == "__main__":
    serve(int(sys.argv[1]))
