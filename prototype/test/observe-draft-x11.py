"""Observe the real desktop pixels of the Electron draft during a benchmark."""

import json
import os
from select import select
import sys
import time

from Xlib import X, display
from Xlib.ext import damage


def main():
    cpu = os.environ.get("SPAN_INPUT_OBSERVER_CPU")
    if cpu is not None:
        os.sched_setaffinity(0, {int(cpu)})
    x, y, width, height = map(int, sys.argv[1:])
    screen = display.Display()
    root = screen.screen().root
    screen.damage_query_version()
    root.damage_create(damage.DamageReportRawRectangles)
    screen.sync()

    def pixels():
        return root.get_image(x, y, width, height, X.ZPixmap, 0xffffffff).data

    def report(value):
        print(json.dumps(value), flush=True)

    def observe():
        previous = "MM"
        edits = []
        captures = 0
        warmup_wait = None
        assert pixels() == expected[previous], "Initial desktop draft differs from calibration"
        report(True)
        while True:
            while screen.pending_events():
                event = screen.next_event()
                if event.type != screen.extension_event.DamageNotify:
                    continue
                area = event.area
                if (area.x >= x + width or area.x + area.width <= x
                        or area.y >= y + height or area.y + area.height <= y):
                    continue
                rendered = pixels()
                captures += 1
                target = "MMW" if previous == "MM" else "MM"
                if rendered == expected[target]:
                    edits.append({"value": target, "shownAt": time.time_ns() / 1_000_000})
                    previous = target
            timeout = None
            if warmup_wait is not None:
                count, deadline = warmup_wait
                if len(edits) >= count:
                    report(edits[count - 1])
                    warmup_wait = None
                else:
                    timeout = deadline - time.monotonic()
                    assert timeout > 0, f"Desktop warmup observed {len(edits)} of {count} edits after {captures} captures"
            ready, _, _ = select([sys.stdin, screen], [], [], timeout)
            if sys.stdin in ready:
                command = sys.stdin.readline().strip()
                if command == "finish":
                    return {"edits": edits, "captures": captures}
                assert warmup_wait is None and command in ("wait 1", "wait 2"), command
                warmup_wait = int(command.split()[1]), time.monotonic() + 2

    expected = {}
    for request in sys.stdin:
        command = request.strip()
        if command == "observe":
            assert expected["MM"] != expected["MMW"], "X11 desktop pixels must reflect the draft"
            report(observe())
        elif command in ("MM", "MMW"):
            expected[command] = pixels()
            report(True)
        else:
            raise ValueError(f"Unknown draft observation command {command!r}")


if __name__ == "__main__":
    main()
