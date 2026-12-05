"""X11 comparison on the same pinned CPU, terminal stream and conversation fixture."""
from contextlib import ExitStack
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import re
from select import select
import statistics
import subprocess
import sys
import tempfile
import threading
import time

from Xlib import X, Xatom, display, error, protocol
from Xlib.ext import damage, xtest

screen = display.Display()
root = screen.screen().root
CPU = str(min(os.sched_getaffinity(0)))
CLOCK_TICKS = os.sysconf("SC_CLK_TCK")
PAGE_KIB = os.sysconf("SC_PAGE_SIZE") // 1024
RESOURCE_INTERVAL_SECONDS = .1
PREVIEW = "/artifacts/linux/span-preview"
CORE = "/artifacts/linux/resources/app/bin/span-workbench-core"
WIDGET_SOCKET, OUTPUT = sys.argv[1:]
BASE = ("baseline", "/usr/bin/span")
NEXT = ("prototype", PREVIEW)
WHEEL_BURST_INTERVAL_MS = 36


def xdo(*args):
    return subprocess.check_output(["xdotool", *map(str, args)], text=True).strip()


def widget(*args):
    return subprocess.check_output(
        ["/usr/libexec/platform-python", "packaging/test-widget.py", "--request",
         WIDGET_SOCKET, *args], text=True,
    ).strip()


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

    def report(self):
        if self.error is not None:
            raise self.error
        if len(self.samples) < 20:
            raise RuntimeError(f"Too few process-tree samples: {len(self.samples)}")
        ordered = sorted(self.samples, key=lambda sample: sample["rss_kib"])
        rss = [sample["rss_kib"] for sample in ordered]
        p95 = ordered[math.ceil(.95 * len(ordered)) - 1]
        first, last = self.samples[0], self.samples[-1]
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
            "samples": self.samples,
        }


def terminal_memory(pid, browser, phase):
    snapshot = json.loads(subprocess.check_output([*browser, phase], text=True, timeout=28))
    roles = {process["id"]: process["type"] for process in snapshot["processes"]}
    if "renderer" not in roles.values():
        raise RuntimeError("Chromium did not report a renderer PID")
    measurement = stats(pid, roles)
    if "renderer" not in measurement["by_role"]:
        raise RuntimeError("Chromium renderer PID did not match the process tree")
    return roles, {key: measurement[key] for key in ("Pss", "Rss", "Private_Dirty", "by_role")} | {
        "js_heap_bytes": snapshot["heap"], "dom": snapshot["dom"],
        "terminal": snapshot.get("terminal"), "graphics": snapshot.get("graphics"),
    }


def try_until(check, timeout=3):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        value = check()
        if value:
            return value
        time.sleep(.002)
    return None


def wait_for_window(app, title):
    pattern = re.compile(title)
    client_list = screen.intern_atom("_NET_CLIENT_LIST")
    pid_property = screen.intern_atom("_NET_WM_PID")
    title_property = screen.intern_atom("_NET_WM_NAME")
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        status = app.poll()
        if status is not None:
            raise RuntimeError(f"Process {app.pid} exited with status {status} before its window appeared")
        clients = root.get_full_property(client_list, Xatom.WINDOW)
        for wid in clients.value if clients else ():
            window = screen.create_resource_object("window", wid)
            try:
                owner = window.get_full_property(pid_property, Xatom.CARDINAL)
                if not owner or app.pid not in owner.value:
                    continue
                utf8_title = window.get_full_property(title_property, X.AnyPropertyType)
                name = utf8_title.value if utf8_title else window.get_wm_name()
                if isinstance(name, bytes):
                    name = name.decode("utf-8", errors="replace")
                if name and pattern.search(name) and window.get_attributes().map_state == X.IsViewable:
                    return wid
            except error.BadWindow:
                # A client from the previous trial can disappear after Openbox lists it.
                continue
        time.sleep(.05)
    raise TimeoutError(f"No visible window matching {title!r} for process {app.pid}")


def sample(values):
    if not values:
        return None
    return {"median_ms": round(statistics.median(values), 2),
            "p95_ms": round(sorted(values)[math.ceil(.95 * len(values)) - 1], 2),
            "samples": len(values), "max_ms": round(max(values), 2)}


def pointer(x, y):
    xtest.fake_input(screen, X.MotionNotify, x=x, y=y)
    screen.sync()


def mouse(button, pressed):
    xtest.fake_input(screen, X.ButtonPress if pressed else X.ButtonRelease, button)


def process_cpu_ms(pid):
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return 1000 * (int(fields[11]) + int(fields[12])) / CLOCK_TICKS


def wait_for_desktop_frame(pixels, frame, bounds, deadline):
    left, top, width, height = bounds
    while (remaining := deadline - time.monotonic()) > 0:
        if not screen.pending_events():
            select([screen], [], [], remaining)
            continue
        event = screen.next_event()
        if event.type != screen.extension_event.DamageNotify:
            continue
        rect = event.area
        if rect.x >= left + width or rect.x + rect.width <= left or rect.y >= top + height or rect.y + rect.height <= top:
            continue
        if pixels() == frame:
            return time.monotonic()
    return None


def trace_sidebar_drag(app, browser, chromium_roles, origin):
    def grip():
        return json.loads(subprocess.check_output([*browser, "--sidebar-grip"], text=True, timeout=16))

    initial = grip()
    pos = origin()
    x = pos.x + round(initial["x"])
    y = pos.y + round(initial["y"])
    left, top, width, height = x - 32, y - 200, 540, 400
    distance = 56
    captures = 0

    def pixels():
        nonlocal captures
        captures += 1
        return root.get_image(left, top, width, height, X.ZPixmap, 0xffffffff).data

    def move(offset):
        xtest.fake_input(screen, X.MotionNotify, x=x + offset, y=y)
        screen.flush()

    pointer(x, y)
    mouse(1, True)
    screen.sync()
    try:
        frames = {}
        for offset in (0, distance, 0):
            move(offset)
            time.sleep(.18)
            target = grip()
            if not target["dragging"] or target["size"] != initial["size"] + offset:
                raise RuntimeError(f"Sidebar grip did not apply the expected size: {target}")
            if (target["readingWidth"] < initial["readingWidth"]) != bool(offset):
                raise RuntimeError(f"The conversation did not follow the sidebar width: {target}")
            frame = pixels()
            if offset in frames and frames[offset] != frame:
                raise RuntimeError("Returning the sidebar grip did not restore the original pixels.")
            frames[offset] = frame
        if frames[0] == frames[distance]:
            raise RuntimeError("Both sidebar sizes painted the same frame.")

        before = stats(app.pid, chromium_roles)
        display_pid = int(os.environ["SPAN_TEST_DISPLAY_PID"])
        display_before = process_cpu_ms(display_pid)
        captures = 0
        movements = []
        screen.damage_query_version()
        watched = root.damage_create(damage.DamageReportRawRectangles)
        screen.sync()
        try:
            with ResourceSampler(app.pid, chromium_roles) as usage:
                previous_start = time.monotonic()
                for index in range(28):
                    interval = .06 if 4 <= index < 16 else .12
                    time.sleep(max(0, previous_start + interval - time.monotonic()))
                    while screen.pending_events():
                        screen.next_event()
                    offset = distance if index % 2 == 0 else 0
                    started = time.monotonic()
                    move(offset)
                    painted = wait_for_desktop_frame(pixels, frames[offset], (left, top, width, height), started + .6)
                    if painted is None:
                        raise RuntimeError(f"Sidebar grip did not paint its reference frame on movement {index}.")
                    if index >= 4:
                        movements.append({"offset": offset, "interval_ms": interval * 1000,
                                          "dispatch_gap_ms": (started - previous_start) * 1000,
                                          "paint_ms": (painted - started) * 1000})
                    previous_start = started
        finally:
            screen.damage_destroy(watched)
        display_cpu = process_cpu_ms(display_pid) - display_before
        after = stats(app.pid, chromium_roles)
    finally:
        mouse(1, False)
        screen.sync()
    return {
        "size_endpoints": [initial["size"], initial["size"] + distance],
        "frame_hashes": {offset: sha256(frame).hexdigest() for offset, frame in frames.items()},
        "paint": sample([movement["paint_ms"] for movement in movements]),
        "samples": movements, "captures": captures, "process_tree": usage.report(),
        "tree_memory_kib": {phase: {key: measurement[key] for key in ("Pss", "Rss", "Private_Dirty")}
                            for phase, measurement in (("before", before), ("after", after))},
        "main_cpu_ms": after["main_cpu_ms"] - before["main_cpu_ms"],
        "renderer_cpu_ms": after["by_role"]["renderer"]["cpu_ms"] - before["by_role"]["renderer"]["cpu_ms"],
        "renderer_pss_kib": after["by_role"]["renderer"]["Pss"], "display_cpu_ms": display_cpu,
    }


def trace_scroll(app, browser, chromium_roles, area):
    x, y, width, height = area
    display_pid = int(os.environ["SPAN_TEST_DISPLAY_PID"])

    def clock():
        return time.time_ns() / 1_000_000

    def browser_trace(phase):
        output = subprocess.check_output([*browser, f"--trace-scroll-{phase}"], text=True, timeout=15)
        return json.loads(output)

    def pixels():
        return root.get_image(x, y, width, height, X.ZPixmap, 0xffffffff).data

    def roll(direction):
        button = 4 if direction < 0 else 5
        mouse(button, True)
        mouse(button, False)
        screen.flush()

    def observe_wheel(direction, target, count=1):
        before = pixels()
        while screen.pending_events():
            screen.next_event()
        sent = []
        next_wheel = deadline = time.monotonic()
        first_pixel = exact_pixel = None
        captures = changes = 0
        previous = before
        while exact_pixel is None:
            now = time.monotonic()
            if len(sent) < count and now >= next_wheel:
                sent.append((now, clock()))
                roll(direction)
                next_wheel = now + WHEEL_BURST_INTERVAL_MS / 1000
                deadline = now + .55
            if now >= deadline:
                break
            if not screen.pending_events():
                wake = min(deadline, next_wheel) if len(sent) < count else deadline
                select([screen], [], [], max(0, wake - time.monotonic()))
                continue
            event = screen.next_event()
            if event.type != screen.extension_event.DamageNotify:
                continue
            rect = event.area
            if rect.x >= x + width or rect.x + rect.width <= x or rect.y >= y + height or rect.y + rect.height <= y:
                continue
            rendered = pixels()
            captured = clock()
            captures += 1
            if rendered != previous:
                changes += 1
                previous = rendered
            if first_pixel is None and rendered != before:
                first_pixel = captured - sent[0][1]
            if len(sent) == count and rendered == target and rendered != before:
                exact_pixel = captured - sent[-1][1]
        return sent[0][0], {"sent_at": sent[0][1], "direction": direction, "first_pixel_ms": first_pixel,
                            "expected_pixel_ms": exact_pixel, "captures": captures, "pixel_changes": changes,
                            "dispatch_offsets_ms": [round((timestamp - sent[0][0]) * 1000, 2) for timestamp, _ in sent]}

    directions = [-1] * 6 + [1] * 6
    directions *= 3
    # Replay the same real wheel path after the virtualized rows have been measured.
    browser_trace("start")
    for direction in directions:
        roll(direction)
        time.sleep(.09)
    calibration_top = browser_trace("start")["top"]
    time.sleep(.18)
    initial = pixels()
    reference = []
    for direction in directions:
        roll(direction)
        # Chromium's wheel animation can still be moving after 180 ms.
        time.sleep(.45)
        reference.append(pixels())
    calibration = browser_trace("finish")["events"]
    assert [entry["direction"] for entry in calibration] == directions
    offsets = [entry["top"] for entry in calibration]
    assert all((right - left) * direction > 0 for left, right, direction in
               zip([calibration_top, *offsets], offsets, directions)), "Scroll calibration must reach each next offset"
    assert all(left != right for left, right in zip([initial, *reference], reference)), "Scroll calibration must move visible text"

    browser_trace("start")
    time.sleep(.18)
    assert pixels() == initial, "The scroll replay starts on different desktop pixels"
    screen.damage_query_version()
    watched = root.damage_create(damage.DamageReportRawRectangles)
    screen.sync()
    samples = []
    bursts = []
    # Keep identical wheel and terminal workloads when the animation changes.
    intervals = (254, 293, 331)
    try:
        for direction, target in ((-1, reference[0]), (1, initial)):
            _, warm = observe_wheel(direction, target)
            assert warm["expected_pixel_ms"] is not None and warm["captures"] > 0, "X11 must report correct wheel frames"
        initial_state = browser_trace("start")
        start = stats(app.pid, chromium_roles)
        start_display = process_cpu_ms(display_pid)
        started = time.monotonic()
        for index, (direction, target) in enumerate(zip(directions, reference)):
            gap = intervals[(index + index // 3) % len(intervals)]
            sent_monotonic, observed = observe_wheel(direction, target)
            samples.append({**observed, "wheel_interval_ms": gap})
            time.sleep(max(0, sent_monotonic + gap / 1000 - time.monotonic()))
        elapsed = (time.monotonic() - started) * 1000
        end_display = process_cpu_ms(display_pid)
        end = stats(app.pid, chromium_roles)
        final_state = browser_trace("finish")
        for _ in range(2):
            top = browser_trace("start")["top"]
            time.sleep(.18)
            assert pixels() == initial, "The wheel burst must start on the calibrated pixels."
            for direction, target, target_top in ((-1, reference[2], offsets[2]), (1, initial, calibration_top)):
                _, observed = observe_wheel(direction, target, count=3)
                state = browser_trace("finish")
                delivered = state["events"][-3:]
                assert [entry["direction"] for entry in delivered] == [direction] * 3
                assert (state["top"] - top) * direction > 0 and observed["pixel_changes"] > 0
                bursts.append({**observed, "scroll_top": state["top"], "expected_scroll_top": target_top,
                               "correct_offset": abs(state["top"] - target_top) <= 1,
                               "correct_pixels": pixels() == target})
                top = state["top"]
    finally:
        screen.damage_destroy(watched)
    terminal_lines = final_state["terminalLine"] - initial_state["terminalLine"]
    assert terminal_lines > 0, "The terminal must continue writing during the scroll benchmark"
    recorded = final_state["events"]
    assert [entry["direction"] for entry in recorded] == directions, "Every X11 wheel must reach the transcript"
    previous = initial_state["top"]
    for result, event, calibrated in zip(samples, recorded, calibration):
        offset = event.get("top")
        assert offset is not None and (offset - previous) * event["direction"] > 0, "A wheel did not move the transcript"
        result["scroll_top"] = offset
        result["expected_scroll_top"] = calibrated.get("top")
        result["correct_offset"] = abs(offset - calibrated["top"]) <= 1
        previous = offset
        for name, field in (("dispatch_ms", "dispatchedAt"), ("receive_ms", "receivedAt"),
                            ("scroll_ms", "scrolledAt"), ("frame_ms", "frameAt")):
            if field in event:
                result[name] = event[field] - result["sent_at"]
    verified = [entry for entry in samples if entry["correct_offset"] and entry["expected_pixel_ms"] is not None]
    return {"scroll_first_pixel": sample([entry["first_pixel_ms"] for entry in verified]),
            "scroll_expected_pixel": sample([entry["expected_pixel_ms"] for entry in verified]),
            "renderer_cpu_ms": end["by_role"]["renderer"]["cpu_ms"] - start["by_role"]["renderer"]["cpu_ms"],
            "app_cpu_ms": end["tree_cpu_ms"] - start["tree_cpu_ms"], "xvfb_cpu_ms": end_display - start_display,
            "renderer_pss_kib": end["by_role"]["renderer"]["Pss"], "matched": len(verified),
            "terminal_lines": terminal_lines, "elapsed_ms": elapsed, "initial_scroll_top": initial_state["top"],
            "captures": sum(entry["captures"] for entry in samples), "samples": samples, "bursts": bursts}


def trace_reading_resize(app, browser, chromium_roles, win, origin, widths, expected_containment):
    wide, narrow = widths
    pos = origin()
    left, top, height = pos.x, pos.y + 52, 675
    x, y = pos.x + wide - 20, pos.y + 395
    captures = 0

    def pixels():
        nonlocal captures
        captures += 1
        return root.get_image(left, top, win.get_geometry().width, height, X.ZPixmap, 0xffffffff).data

    pointer(x, y)
    frames, layouts = {}, {}
    for width in (wide, narrow, wide):
        xdo("windowsize", win.id, width, 800)
        layout = json.loads(subprocess.check_output(
            [*browser, "--reading-geometry", str(width)], text=True, timeout=24))
        assert layout["railContainment"] == "none", "Containment must leave the virtual scroll rail open."
        containment = layout.pop("containment")
        assert containment == expected_containment, f"Expected layout containment {expected_containment}, got {containment}."
        time.sleep(.16)
        frame = pixels()
        if width in frames and frames[width] != frame:
            raise RuntimeError(f"Returning to {width}px did not restore the reference frame: {layouts[width]} → {layout}")
        frames[width], layouts[width] = frame, layout
    assert frames[wide] != frames[narrow]
    if wide == 1266:
        assert layouts[wide]["width"] == layouts[narrow]["width"] == 736
        assert layouts[wide]["left"] - layouts[narrow]["left"] > 30
    else:
        assert layouts[wide]["width"] - layouts[narrow]["width"] >= 120
        assert [layouts[width]["bubbleWidth"] for width in widths] == ["74%", "87%"], layouts
        assert [layouts[width]["cellPadding"] for width in widths] == ["14px", "9px"], layouts

    with subprocess.Popen([*browser, "--reading-performance"], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as renderer:
        if not select([renderer.stdout], [], [], 15)[0] or renderer.stdout.readline().strip() != "ready":
            renderer.kill()
            raise RuntimeError("The renderer performance probe did not start.")
        screen.damage_query_version()
        watched = root.damage_create(damage.DamageReportRawRectangles)
        try:
            # Openbox handles the right-edge resize through the same pointer path as a border drag.
            root.send_event(protocol.event.ClientMessage(
                window=win, client_type=screen.intern_atom("_NET_WM_MOVERESIZE"),
                data=(32, [x, y, 3, 1, 2]),
            ), event_mask=X.SubstructureRedirectMask | X.SubstructureNotifyMask)
            screen.sync()
            time.sleep(.12)
            mouse(1, True)
            screen.sync()
            before = stats(app.pid, chromium_roles)
            display_pid = int(os.environ["SPAN_TEST_DISPLAY_PID"])
            display_before = process_cpu_ms(display_pid)
            captures = 0
            movements = []
            with ResourceSampler(app.pid) as usage:
                previous_start = time.monotonic()
                for index in range(28):
                    interval = .06 if 4 <= index < 16 else .12
                    time.sleep(max(0, previous_start + interval - time.monotonic()))
                    while screen.pending_events():
                        screen.next_event()
                    target = narrow if index % 2 == 0 else wide
                    started = time.monotonic()
                    xtest.fake_input(screen, X.MotionNotify, x=x + target - wide, y=y)
                    screen.flush()
                    resized = try_until(lambda: win.get_geometry().width == target, .6)
                    geometry_at = time.monotonic() if resized else None
                    painted_at = wait_for_desktop_frame(pixels, frames[target], (left, top, target, height), started + .65)
                    if geometry_at is None or painted_at is None:
                        raise RuntimeError(f"Resize movement {index} missed the {target}px reference: width {win.get_geometry().width}")
                    if index >= 4:
                        movements.append({"width": target, "interval_ms": interval * 1000,
                                          "dispatch_gap_ms": (started - previous_start) * 1000,
                                          "geometry_ms": (geometry_at - started) * 1000,
                                          "paint_ms": (painted_at - started) * 1000})
                    previous_start = started
            display_cpu = process_cpu_ms(display_pid) - display_before
            after = stats(app.pid, chromium_roles)
            metrics, _ = renderer.communicate(timeout=15)
            if renderer.returncode != 0:
                raise RuntimeError("The renderer performance probe failed.")
        except BaseException:
            renderer.kill()
            raise
        finally:
            mouse(1, False)
            screen.sync()
            screen.damage_destroy(watched)
    performance = json.loads(metrics)
    assert performance["layout_count"] > 0, "The renderer did not lay out the resized page."
    return {"layout": layouts, "containment": expected_containment,
            "frame_hashes": {width: sha256(frame).hexdigest() for width, frame in frames.items()},
            "paint": sample([movement["paint_ms"] for movement in movements]),
            "geometry": sample([movement["geometry_ms"] for movement in movements]),
            "movements": movements, "captures": captures, "process_tree": usage.report(),
            "memory_kib": {phase: {key: measurement[key] for key in ("Pss", "Rss", "Private_Dirty", "by_role")}
                           for phase, measurement in (("before", before), ("after", after))},
            "renderer_performance": performance, "xvfb_cpu_ms": display_cpu}


def benchmark(name, binary, scroll_trace=False, animate_scroll=False, terminal_renderer=None, sidebar_drag=False,
              reading_widths=None, expected_containment=None):
    electron = scroll_trace or sidebar_drag or name == "prototype" or terminal_renderer is not None or reading_widths is not None
    with tempfile.TemporaryDirectory(prefix="span-desktop-") as tmp:
        workspace = Path(tmp)
        wrapper = workspace / "codex"
        wrapper.write_text(f'#!/bin/bash\nexec "{CORE}" --fixture\n')
        wrapper.chmod(0o755)
        env = dict(os.environ, HOME=tmp, CODEX_HOME=tmp, XDG_CONFIG_HOME=tmp,
                   GTK_THEME="Adwaita:dark", GDK_BACKEND="x11",
                   SPAN_PREVIEW_PROFILE=str(workspace / "profile"),
                   PATH=f"{tmp}:{os.environ['PATH']}")
        if reading_widths:
            env["SPAN_PREVIEW_MARKDOWN_REVISIT"] = "1"
        args = ["--demo", "--no-sandbox", "--remote-debugging-port=0",
                f"--user-data-dir={workspace / 'profile'}"] if electron else []
        if terminal_renderer is not None:
            args.extend(["--use-gl=angle", "--use-angle=swiftshader"])
        elif electron:
            args.append("--disable-gpu")
        if electron and terminal_renderer != "webgl":
            args.append("--terminal-renderer=dom")
        if animate_scroll:
            args.append("--enable-smooth-scrolling")
        output = (r"\033[48;2;190;55;80m                        \033[0m span-bench-%04d\n"
                  if terminal_renderer else r"span-bench-%04d\n")
        command = ('touch "$HOME/span-terminal-ready"; n=0; while :; do '
                   f'printf \'{output}\' "$n"; n=$((n+1)); sleep .055; done')
        with open(workspace / "app.log", "w+") as log, subprocess.Popen(
            ["taskset", "-c", CPU, binary, *args], env=env, stdout=log, stderr=log,
        ) as app, ExitStack() as observers:
            try:
                chromium_roles = None
                title = "^Span" if electron else "^Span$"
                wid = wait_for_window(app, title)
                win = screen.create_resource_object("window", wid)
                width = reading_widths[0] if reading_widths else (880 if sidebar_drag else 1180)
                xdo("windowactivate", "--sync", wid, "windowmove", wid, 60, 50,
                    "windowsize", wid, width, 800)
                time.sleep(.6)
                if electron:
                    port_file = workspace / "profile" / "DevToolsActivePort"
                    if not try_until(port_file.is_file, 12):
                        raise RuntimeError("Could not open the benchmark automation port")
                    port = port_file.read_text().splitlines()[0]
                    browser = ["/artifacts/node", "prototype/test/prepare-benchmark.mjs", port]
                    chromium_roles, before_terminal = terminal_memory(app.pid, browser, "--wait-for-history")
                else:
                    xdo("key", "ctrl+shift+h")
                    widget("mouse", "工作台架构评审")
                    widget("state", "复制会话 ID", "showing")
                    # GTK can apply its first scroll anchor after the session controls appear.
                    for attempt in range(2):
                        hx, hy, hw, hh = map(int, widget("bounds", "对话记录").split())
                        xdo("mousemove", hx + hw // 2, hy + hh // 2,
                            "click", "--repeat", 40, "--delay", 20, 5)
                        try:
                            widget("contains", "第 160 项")
                            break
                        except subprocess.CalledProcessError:
                            if attempt == 1:
                                raise
                def origin():
                    return root.translate_coords(win, 0, 0)

                if sidebar_drag:
                    return {"app": name, **trace_sidebar_drag(app, browser, chromium_roles, origin)}
                if reading_widths:
                    return {"app": name, **trace_reading_resize(app, browser, chromium_roles, win, origin,
                                                               reading_widths, expected_containment)}
                if not scroll_trace:
                    with ResourceSampler(app.pid, chromium_roles) as idle:
                        time.sleep(3)
                if electron:
                    open_terminal = f"--open-terminal-{terminal_renderer}" if terminal_renderer else "--open-terminal"
                    chromium_roles, quiet_terminal = terminal_memory(app.pid, browser, open_terminal)
                    subprocess.run([*browser, command], check=True, timeout=28)
                else:
                    widget("click", "会话页终端面板")
                time.sleep(.9)

                def pixels():
                    pos = origin()
                    return root.get_image(pos.x + 365, pos.y + 105, 450, 220,
                                          X.ZPixmap, 0xffffffff).data

                def terminal_marker(area):
                    pos = origin()
                    data = root.get_image(pos.x + math.ceil(area["x"]) + 4, pos.y + math.ceil(area["y"]),
                                          120, math.floor(area["height"]), X.ZPixmap, 0xffffffff).data
                    # The stream continuously paints a broad true-color red background.
                    return sum(1 for blue, green, red in zip(data[0::4], data[1::4], data[2::4])
                               if red >= 160 and 35 <= green <= 70 and 55 <= blue <= 105)

                if not electron:
                    xdo("mousemove", "--window", wid, 650, 740, "click", 1, "type", command)
                    xdo("key", "Return")
                if not try_until((workspace / "span-terminal-ready").is_file, 5):
                    raise RuntimeError(f"{name}: the terminal stream did not start")
                if terminal_renderer and not try_until(lambda: terminal_marker(quiet_terminal["terminal"]) > 100, 5):
                    raise RuntimeError(f"{name}: the terminal stream did not paint its marker")
                time.sleep(.35)
                if scroll_trace:
                    pos = origin()
                    pointer(pos.x + 650, pos.y + 240)
                    return {"app": name, **trace_scroll(app, browser, chromium_roles, (pos.x + 365, pos.y + 105, 450, 220))}
                start_stats = stats(app.pid, chromium_roles)
                xdo("mousemove", "--window", wid, 650, 240)
                interaction = observers.enter_context(ResourceSampler(app.pid, chromium_roles))
                scroll = []
                timeouts = 0
                for index in range(36):
                    before = pixels()
                    start = time.monotonic()
                    button = 4 if index % 12 < 6 else 5
                    mouse(button, True)
                    mouse(button, False)
                    screen.flush()
                    changed = try_until(lambda: pixels() != before, .55)
                    if not changed:
                        timeouts += 1
                    if index >= 4 and changed:
                        scroll.append((time.monotonic() - start) * 1000)
                    time.sleep(.045)

                drag = []
                geometry = []
                # Request Openbox's normal interactive right-edge resize.
                # Subsequent positions are real pointer motions, not ConfigureWindow.
                pos = origin()
                width = win.get_geometry().width
                x, y = pos.x + width - 20, pos.y + 395
                pointer(x, y)
                root.send_event(protocol.event.ClientMessage(
                    window=win,
                    client_type=screen.intern_atom("_NET_WM_MOVERESIZE"),
                    data=(32, [x, y, 3, 1, 2]),
                ), event_mask=X.SubstructureRedirectMask | X.SubstructureNotifyMask)
                screen.sync()
                time.sleep(.12)
                mouse(1, True)
                screen.sync()
                resize_error = None
                try:
                    for index in range(28):
                        old_width = win.get_geometry().width
                        before = pixels()
                        direction = -1 if index % 2 == 0 else 1
                        start = time.monotonic()
                        xtest.fake_input(screen, X.MotionNotify,
                                         x=x + (-82 if direction < 0 else 0), y=y)
                        screen.flush()
                        resized = try_until(lambda: (win.get_geometry().width - old_width) * direction > 50, 1)
                        if not resized:
                            resize_error = f"Interactive resize did not reach the target width ({old_width} → {win.get_geometry().width})."
                            break
                        now = time.monotonic()
                        painted = try_until(lambda: pixels() != before, .65)
                        if index >= 4:
                            geometry.append((now - start) * 1000)
                            if painted:
                                drag.append((time.monotonic() - start) * 1000)
                        time.sleep(.045)
                finally:
                    mouse(1, False)
                    screen.sync()

                interaction.stop()
                end = stats(app.pid, chromium_roles)
                record = {"app": name, "memory_kib": {key: end[key] for key in
                          ("Pss", "Rss", "Private_Dirty")}, "processes": end["processes"],
                          "by_role": end["by_role"],
                          "cpu_tree_ms": end["tree_cpu_ms"] - start_stats["tree_cpu_ms"],
                          "cpu_main_ms": end["main_cpu_ms"] - start_stats["main_cpu_ms"],
                          "scroll": sample(scroll), "scroll_no_pixel_change": timeouts,
                          "resize_geometry": sample(geometry), "resize_visible": sample(drag),
                          "resize_error": resize_error,
                          "resource_usage": {"idle": idle.report(), "scroll_resize_with_terminal": interaction.report()}}
                if electron:
                    _, active_terminal = terminal_memory(app.pid, browser, "--snapshot")
                    if terminal_renderer:
                        marker = terminal_marker(active_terminal["terminal"])
                        if active_terminal["terminal"]["renderer"] != terminal_renderer or marker <= 100:
                            raise RuntimeError(f"{name}: expected renderer and output after the interaction")
                        record["terminal_marker_pixels"] = marker
                    _, after_close = terminal_memory(app.pid, browser, "--close-terminal")
                    time.sleep(2)
                    _, after_settle = terminal_memory(app.pid, browser, "--snapshot")
                    _, after_diagnostic_gc = terminal_memory(app.pid, browser, "--collect-heap")
                    record["terminal_memory_kib"] = {
                        "before_open": before_terminal,
                        "open_idle": quiet_terminal,
                        "active": active_terminal,
                        "closed": after_close,
                        "settled_2s": after_settle,
                        "after_diagnostic_gc": after_diagnostic_gc,
                    }
                print(json.dumps({**record, "resource_usage": {
                    name: {key: value for key, value in phase.items() if key != "samples"}
                    for name, phase in record["resource_usage"].items()
                }}), flush=True)
                return record
            except Exception:
                log.seek(0)
                print(log.read()[-5000:], file=sys.stderr)
                raise
            finally:
                app.terminate()
                try:
                    app.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    app.kill()


def catalog_benchmark(name, binary):
    with tempfile.TemporaryDirectory(prefix="span-catalog-") as tmp:
        profile = Path(tmp) / "profile"
        env = dict(os.environ, HOME=tmp, SPAN_PREVIEW_PROFILE=str(profile),
                   SPAN_PREVIEW_CATALOG_FIXTURE="benchmark")
        args = ["--demo", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0",
                f"--user-data-dir={profile}"]
        with subprocess.Popen(["taskset", "-c", CPU, binary, *args], env=env, stdout=sys.stderr) as app:
            try:
                wid = wait_for_window(app, "^Span")
                xdo("windowactivate", "--sync", wid, "windowmove", wid, 60, 50,
                    "windowsize", wid, 1180, 800)
                port_file = profile / "DevToolsActivePort"
                if not try_until(port_file.is_file, 12):
                    raise RuntimeError("Could not open the catalog benchmark automation port")
                port = port_file.read_text().splitlines()[0]
                browser = ["/artifacts/node", "prototype/test/prepare-benchmark.mjs", port]
                top = json.loads(subprocess.check_output([*browser, "--catalog-top"], text=True, timeout=32))
                roles = {process["id"]: process["type"] for process in top["processes"]}
                win = screen.create_resource_object("window", wid)
                origin = root.translate_coords(win, 0, 0)
                pointer(origin.x + 105, origin.y + 380)
                time.sleep(.35)

                def pixels():
                    return root.get_image(origin.x + 68, origin.y + 255, 115, 360, X.ZPixmap, 0xffffffff).data

                start_stats = stats(app.pid, roles)
                latencies = []
                for index in range(24):
                    before = pixels()
                    start = time.monotonic()
                    button = 5 if index % 12 < 6 else 4
                    mouse(button, True)
                    mouse(button, False)
                    screen.flush()
                    if try_until(lambda: pixels() != before, .45):
                        latencies.append((time.monotonic() - start) * 1000)
                    time.sleep(.13)
                end_stats = stats(app.pid, roles)
                bottom = json.loads(subprocess.check_output([*browser, "--catalog-bottom"], text=True, timeout=32))
                record = {"app": name, "mounted_top": top["mounted"], "mounted_bottom": bottom["mounted"],
                          "dom_nodes_top": top["dom"]["nodes"], "wheel_to_pixel_change": sample(latencies),
                          "wheel_no_pixel_change": 24 - len(latencies),
                          "cpu_tree_ms": end_stats["tree_cpu_ms"] - start_stats["tree_cpu_ms"],
                          "cpu_main_ms": end_stats["main_cpu_ms"] - start_stats["main_cpu_ms"],
                          "memory_kib": {key: start_stats[key] for key in ("Pss", "Rss", "Private_Dirty")},
                          "renderer_kib": start_stats["by_role"]["renderer"]}
                print(json.dumps(record), flush=True)
                return record
            finally:
                app.terminate()
                try:
                    app.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    app.kill()


report = {"runner": "AlmaLinux 8 / Xvfb 1440×960 / Openbox / one constrained CPU / software rendering",
          "runs": []}
if WIDGET_SOCKET == "--scroll-trace":
    report["comparison"] = "Same Electron binary, EL8 default or --enable-smooth-scrolling"
    report["wheel_burst_interval_ms"] = WHEEL_BURST_INTERVAL_MS
    os.sched_setaffinity(0, {max(os.sched_getaffinity(0))})
    for animate in (True, False, False, True):
        name = "animation-enabled" if animate else "default"
        run = benchmark(name, PREVIEW, scroll_trace=True, animate_scroll=animate)
        report["runs"].append(run)
        Path(OUTPUT).write_text(json.dumps(report, indent=2) + "\n")
        print(json.dumps({key: value for key, value in run.items() if key != "samples"}), flush=True)
    if any(run["matched"] < 30 for run in report["runs"]):
        raise SystemExit("Too few scrolls reached the calibrated offset and pixels.")
    if any(not (burst["correct_offset"] and burst["correct_pixels"])
           for run in report["runs"] for burst in run["bursts"]):
        raise SystemExit("A wheel burst settled on a different offset or desktop frame.")
    paths = [[entry["expected_scroll_top"] - run["initial_scroll_top"] for entry in run["samples"]]
             for run in report["runs"]]
    if any(abs(offset - reference) > 1 for path in paths[1:] for offset, reference in zip(path, paths[0])):
        raise SystemExit("The two scrolling modes did not traverse equivalent positions.")
elif WIDGET_SOCKET == "--sidebar":
    report["comparison"] = "Same Electron runtime, sidebar widths written through React or directly"
    report["commits"] = {
        "react": Path("/artifacts/sidebar-drag-baseline-commit.txt").read_text().strip(),
        "direct": os.environ["SPAN_BENCHMARK_COMMIT"],
    }
    baseline = ("react", "/artifacts/sidebar-drag-baseline/span-preview")
    candidate = ("direct", PREVIEW)
    os.sched_setaffinity(0, {max(os.sched_getaffinity(0))})
    for target in (baseline, candidate, candidate, baseline, candidate, baseline, baseline, candidate):
        report["runs"].append(benchmark(*target, sidebar_drag=True))
        Path(OUTPUT).write_text(json.dumps(report, indent=2) + "\n")
    reference = report["runs"][0]
    if any(run["paint"]["samples"] != 24 or run["frame_hashes"] != reference["frame_hashes"] or
           run["size_endpoints"] != reference["size_endpoints"]
           for run in report["runs"]):
        raise SystemExit("The sidebar divider variants produced different desktop frames.")
elif WIDGET_SOCKET == "--transcript-layout":
    report["comparison"] = "Same Electron runtime, with and without layout containment on message rows"
    report["commits"] = {
        "baseline": Path("/artifacts/transcript-layout-baseline-commit.txt").read_text().strip(),
        "candidate": os.environ["SPAN_BENCHMARK_COMMIT"],
    }
    baseline = ("baseline", "/artifacts/transcript-layout-baseline/span-preview")
    candidate = ("candidate", PREVIEW)
    os.sched_setaffinity(0, {max(os.sched_getaffinity(0))})
    for scene, widths, order in (
        ("rewrap", (960, 792), (baseline, candidate, candidate, baseline)),
        ("centered", (1266, 1098), (candidate, baseline, baseline, candidate)),
    ):
        references = []
        for target in order:
            run = benchmark(*target, reading_widths=widths,
                            expected_containment="layout" if target == candidate else "none")
            report["runs"].append({"scene": scene, **run})
            Path(OUTPUT).write_text(json.dumps(report, indent=2) + "\n")
            references.append((run["frame_hashes"], run["layout"]))
        if any(reference != references[0] for reference in references[1:]):
            raise SystemExit(f"The {scene} resize trials produced different desktop frames or layout.")
elif WIDGET_SOCKET == "--catalog":
    base = ("baseline", "/artifacts/catalog-baseline/span-preview")
    report["baseline_renderer"] = Path("/artifacts/catalog-baseline-commit.txt").read_text().strip()
    report["sessions"] = 1201
    for target in (base, NEXT, NEXT, base):
        report["runs"].append(catalog_benchmark(*target))
        Path(OUTPUT).write_text(json.dumps(report, indent=2) + "\n")
    for run in report["runs"]:
        counts = (run["mounted_top"], run["mounted_bottom"])
        expected = counts == (1201, 1201) if run["app"] == "baseline" else all(0 < n < 40 for n in counts)
        if not expected or not run["wheel_to_pixel_change"]:
            raise SystemExit("Catalog comparison did not reach the expected endpoints or paint.")
else:
    terminal_comparison = WIDGET_SOCKET == "--terminal-renderers"
    if terminal_comparison:
        report["comparison"] = "Same Electron binary and SwiftShader backend, DOM or xterm WebGL"
        targets = [(renderer, PREVIEW, renderer) for renderer in ("dom", "webgl", "webgl", "dom")]
    else:
        report["baseline"] = "Span 0.1.0 EL8 x86_64"
        targets = [(name, binary, None) for name, binary in (BASE, NEXT, NEXT, BASE)]
    report["candidate_commit"] = os.environ.get("SPAN_BENCHMARK_COMMIT")
    report["process_tree_sampling"] = {
        "interval_ms": RESOURCE_INTERVAL_SECONDS * 1000,
        "rss": "Sum of Linux /proc/<pid>/stat resident pages with shared pages counted for each process",
        "rss_by_role": "RSS from the same process-tree sample, grouped by process role",
        "cpu": "Process-tree CPU time including reaped children divided by wall-clock phase duration",
    }
    for name, binary, renderer in targets:
        report["runs"].append(benchmark(name, binary, terminal_renderer=renderer))
        Path(OUTPUT).write_text(json.dumps(report, indent=2) + "\n")
    if any(run["resize_error"] or not run["resize_visible"] or not run["scroll"] for run in report["runs"]):
        raise SystemExit("One or more interactive runs did not reach their expected resize or paint.")
