param([long]$Handle, [int]$X, [int]$Y, [int]$Width, [int]$Height, [switch]$VerifyResourceLineage, [switch]$ResourcesOnly)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$assemblies = @(
    [Drawing.Bitmap].Assembly.Location,
    [Diagnostics.Process].Assembly.Location,
    [Collections.Generic.HashSet[int]].Assembly.Location
) | Select-Object -Unique
Add-Type -ReferencedAssemblies $assemblies -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;

public sealed class SpanResources : IDisposable {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry {
        public uint Size, Usage, Id;
        public UIntPtr DefaultHeap;
        public uint ModuleId, Threads, Parent;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
    }

    private sealed class ProcessReading {
        public long Created;
        public long WorkingSet;
        public double CpuMs;
        public string Name;
        public long PrivateBytes;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);

    private readonly int root;
    private readonly int renderer;
    private readonly ManualResetEvent ready = new ManualResetEvent(false);
    private readonly ManualResetEvent stopping = new ManualResetEvent(false);
    private readonly List<object> samples = new List<object>();
    private readonly Dictionary<Tuple<int, long>, double> observedCpu =
        new Dictionary<Tuple<int, long>, double>();
    private readonly Thread collector;
    private Exception fault;

    public SpanResources(int root, int renderer) {
        this.root = root;
        this.renderer = renderer;
        collector = new Thread(Collect) { IsBackground = true, Priority = ThreadPriority.BelowNormal };
        collector.Start();
        ready.WaitOne();
        if (fault != null) {
            Dispose();
            throw new InvalidOperationException("Could not sample the Span process tree.", fault);
        }
    }

    private static Dictionary<int, int> Descendants(int root) {
        const uint processSnapshot = 2;
        var snapshot = CreateToolhelp32Snapshot(processSnapshot, 0);
        if (snapshot == new IntPtr(-1)) throw new Win32Exception();
        var children = new Dictionary<int, List<int>>();
        try {
            var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
            if (!Process32First(snapshot, ref entry)) throw new Win32Exception();
            do {
                List<int> siblings;
                int parent = (int)entry.Parent;
                if (!children.TryGetValue(parent, out siblings)) {
                    siblings = new List<int>();
                    children[parent] = siblings;
                }
                siblings.Add((int)entry.Id);
            } while (Process32Next(snapshot, ref entry));
        } finally {
            CloseHandle(snapshot);
        }
        var tree = new Dictionary<int, int> { { root, 0 } };
        var queue = new Queue<int>();
        queue.Enqueue(root);
        while (queue.Count > 0) {
            int parent = queue.Dequeue();
            List<int> descendants;
            if (!children.TryGetValue(parent, out descendants)) continue;
            foreach (int child in descendants) {
                if (tree.ContainsKey(child)) continue;
                tree.Add(child, parent);
                queue.Enqueue(child);
            }
        }
        return tree;
    }

    private static bool ReachesRoot(int pid, int root, Dictionary<int, int> parents,
            Dictionary<int, ProcessReading> readings, out bool staleParent) {
        staleParent = false;
        var child = readings[pid];
        while (pid != root) {
            pid = parents[pid];
            ProcessReading parent;
            if (!readings.TryGetValue(pid, out parent)) return false;
            // Toolhelp keeps the original parent's PID even after Windows assigns it to a new process.
            if (parent.Created > child.Created) {
                staleParent = true;
                return false;
            }
            child = parent;
        }
        return true;
    }

    public static void VerifyLineage() {
        var parents = new Dictionary<int, int> { { 10, 0 }, { 11, 10 }, { 12, 11 }, { 13, 12 } };
        var readings = new Dictionary<int, ProcessReading> {
            { 10, new ProcessReading { Created = 100 } }, { 11, new ProcessReading { Created = 110 } },
            { 12, new ProcessReading { Created = 90 } }, { 13, new ProcessReading { Created = 120 } }
        };
        bool stale;
        if (!ReachesRoot(11, 10, parents, readings, out stale) || stale)
            throw new InvalidOperationException("A real child must reach the root.");
        if (ReachesRoot(12, 10, parents, readings, out stale) || !stale ||
            ReachesRoot(13, 10, parents, readings, out stale) || !stale)
            throw new InvalidOperationException("A recycled parent PID must reject its stale subtree.");
        readings.Remove(11);
        if (ReachesRoot(12, 10, parents, readings, out stale) || stale)
            throw new InvalidOperationException("An unavailable parent must not be counted as a recycled PID.");
    }

    private static object ReadSample(int root, int renderer, double elapsedMs,
            Dictionary<Tuple<int, long>, double> observedCpu, bool includeDetails) {
        long sampleStartedAtMs = includeDetails ? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() : 0;
        var tree = Descendants(root);
        var readings = new Dictionary<int, ProcessReading>();
        var details = includeDetails ? new List<object>() : null;
        long workingSet = 0;
        long mainWorkingSet = 0, rendererWorkingSet = 0;
        int processes = 0;
        int rejectedStaleLineage = 0;
        double? mainCpuMs = null;
        double? rendererCpuMs = null;
        foreach (Process process in Process.GetProcesses()) {
            using (process) {
                if (!tree.ContainsKey(process.Id)) continue;
                try {
                    readings.Add(process.Id, new ProcessReading {
                        Created = process.StartTime.ToUniversalTime().Ticks,
                        CpuMs = process.TotalProcessorTime.TotalMilliseconds,
                        WorkingSet = process.WorkingSet64,
                        Name = includeDetails ? process.ProcessName : null,
                        PrivateBytes = includeDetails ? process.PrivateMemorySize64 : 0
                    });
                } catch (InvalidOperationException) {
                    if (process.Id == root) throw;
                } catch (Win32Exception) {
                    if (process.Id == root) throw;
                }
            }
        }
        foreach (var entry in readings) {
            bool staleParent;
            if (!ReachesRoot(entry.Key, root, tree, readings, out staleParent)) {
                if (staleParent) rejectedStaleLineage++;
                continue;
            }
            var reading = entry.Value;
            workingSet += reading.WorkingSet;
            observedCpu[Tuple.Create(entry.Key, reading.Created)] = reading.CpuMs;
            if (entry.Key == root) {
                mainCpuMs = reading.CpuMs;
                mainWorkingSet = reading.WorkingSet;
            }
            if (entry.Key == renderer) {
                rendererCpuMs = reading.CpuMs;
                rendererWorkingSet = reading.WorkingSet;
            }
            if (details != null) details.Add(new {
                pid = entry.Key, parentPid = tree[entry.Key], name = reading.Name,
                workingSetKiB = reading.WorkingSet / 1024, privateKiB = reading.PrivateBytes / 1024,
                cpuMs = reading.CpuMs
            });
            processes++;
        }
        if (!mainCpuMs.HasValue) throw new InvalidOperationException("Span exited during process-tree sampling.");
        if (!rendererCpuMs.HasValue)
            throw new InvalidOperationException("The active renderer is missing from the process-tree sample.");
        double cpuMs = 0;
        foreach (double value in observedCpu.Values) cpuMs += value;
        var totals = new { elapsedMs, workingSetKiB = workingSet / 1024,
            mainWorkingSetKiB = mainWorkingSet / 1024, rendererWorkingSetKiB = rendererWorkingSet / 1024,
            cpuMs, mainCpuMs, rendererCpuMs, processes, rejectedStaleLineage,
            unavailable = tree.Count - processes - rejectedStaleLineage };
        return details == null ? (object)totals : new { totals, processDetails = details,
            sampleStartedAtMs, sampleFinishedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };
    }

    public static object Snapshot(int root, int renderer) {
        return ReadSample(root, renderer, 0, new Dictionary<Tuple<int, long>, double>(), true);
    }

    private void Collect() {
        const int intervalMs = 100;
        var clock = Stopwatch.StartNew();
        double due = 0;
        try {
            while (true) {
                bool stop = stopping.WaitOne(0);
                double elapsedMs = clock.Elapsed.TotalMilliseconds;
                samples.Add(ReadSample(root, renderer, elapsedMs, observedCpu, false));
                ready.Set();
                if (stop) return;
                due = Math.Max(due + intervalMs, elapsedMs);
                stopping.WaitOne(Math.Max(0, (int)Math.Ceiling(due - clock.Elapsed.TotalMilliseconds)));
            }
        } catch (Exception error) {
            fault = error;
            ready.Set();
        }
    }

    public object[] Finish() {
        stopping.Set();
        collector.Join();
        if (fault != null) throw new InvalidOperationException("Could not sample the Span process tree.", fault);
        return samples.ToArray();
    }

    public void Dispose() {
        stopping.Set();
        collector.Join();
        stopping.Dispose();
        ready.Dispose();
    }
}

public sealed class SpanScroll : IDisposable {
    [StructLayout(LayoutKind.Sequential)]
    private struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr window, ref Point point);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool GetClientRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern void mouse_event(uint flags, uint x, uint y, int data, UIntPtr extra);
    [DllImport("winmm.dll")] private static extern uint timeBeginPeriod(uint milliseconds);
    [DllImport("winmm.dll")] private static extern uint timeEndPeriod(uint milliseconds);

    private readonly IntPtr window;
    private readonly Point origin;
    private readonly Bitmap bitmap;
    private readonly Graphics graphics;
    private readonly Rectangle area;
    private readonly byte[] pixels;
    private SpanResources resources;

    public SpanScroll(long handle, int x, int y, int width, int height) {
        SetProcessDPIAware();
        window = new IntPtr(handle);
        Point point = new Point { X = x, Y = y };
        if (!ClientToScreen(window, ref point)) throw new InvalidOperationException("Cannot locate the Span client area.");
        origin = point;
        area = new Rectangle(0, 0, width, height);
        bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb);
        graphics = Graphics.FromImage(bitmap);
        pixels = new byte[width * height * 4];
    }

    public void Position() {
        if (GetForegroundWindow() != window ||
            !SetCursorPos(origin.X + area.Width / 2, origin.Y + area.Height / 2)) {
            throw new InvalidOperationException("Span must be the foreground window for native wheel input.");
        }
    }

    public string Frame() {
        graphics.CopyFromScreen(origin.X, origin.Y, 0, 0, area.Size);
        var data = bitmap.LockBits(area, ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
        try {
            Marshal.Copy(data.Scan0, pixels, 0, pixels.Length);
        } finally {
            bitmap.UnlockBits(data);
        }
        // Hash the screen region without writing images or sending the pixels through the harness.
        ulong hash = 14695981039346656037UL;
        unchecked {
            for (int offset = 0; offset < pixels.Length; offset += 4) {
                hash ^= (uint)(pixels[offset] | pixels[offset + 1] << 8 | pixels[offset + 2] << 16);
                hash *= 1099511628211UL;
            }
        }
        return hash.ToString("X16");
    }

    public int ClientWidth() {
        Rect rect;
        if (!GetClientRect(window, out rect)) throw new Win32Exception();
        return rect.Right - rect.Left;
    }

    public object WaitForFrame(string target, string previous, int timeoutMs, int? targetWidth) {
        var clock = Stopwatch.StartNew();
        int captures = 0, changes = 0;
        long? geometryAt = null;
        while (clock.ElapsedMilliseconds < timeoutMs) {
            if (targetWidth.HasValue && !geometryAt.HasValue && ClientWidth() == targetWidth.Value)
                geometryAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var frame = Frame();
            long sampledAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            captures++;
            if (frame != previous) changes++;
            if (frame == target && (!targetWidth.HasValue || geometryAt.HasValue))
                return new { frame, captures, changes, geometryAt, shownAt = (long?)sampledAt };
            previous = frame;
            Thread.Sleep(5);
        }
        return new { frame = previous, captures, changes, geometryAt, shownAt = (long?)null };
    }

    public object RecordFrames(string previous, int durationMs) {
        var clock = Stopwatch.StartNew();
        var changes = new List<object>();
        int captures = 0;
        while (clock.ElapsedMilliseconds < durationMs) {
            string frame = Frame();
            long shownAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            captures++;
            if (frame != previous) {
                changes.Add(new { frame, shownAt });
                previous = frame;
            }
            Thread.Sleep(5);
        }
        return new { captures, changes };
    }

    public void Wheel(int direction) {
        mouse_event(0x0800, 0, 0, -direction * 120, UIntPtr.Zero);
    }

    public void StartResources(int renderer) {
        if (resources != null) throw new InvalidOperationException("Resource sampling is already active.");
        int pid;
        if (GetWindowThreadProcessId(window, out pid) == 0) throw new Win32Exception();
        resources = new SpanResources(pid, renderer);
    }

    public object[] StopResources() {
        if (resources == null) throw new InvalidOperationException("Resource sampling has not started.");
        try {
            return resources.Finish();
        } finally {
            resources.Dispose();
            resources = null;
        }
    }

    public static object Cpu() {
        double? compositor = null;
        using (var current = Process.GetCurrentProcess()) {
            foreach (var process in Process.GetProcessesByName("dwm")) {
                using (process) {
                    try {
                        if (process.SessionId == current.SessionId) {
                            compositor = process.TotalProcessorTime.TotalMilliseconds;
                        }
                    } catch (System.ComponentModel.Win32Exception) {
                        // Some Windows runner sessions restrict access to the compositor.
                    }
                }
            }
            return new { driver = current.TotalProcessorTime.TotalMilliseconds, compositor };
        }
    }

    public object Observe(string target, int direction, int count, int interval) {
        Position();
        string start = Frame();
        if (start == target) throw new InvalidOperationException("The wheel target must differ from the starting pixels.");
        string previous = start;
        int issued = 0, changed = 0, captures = 0;
        double? first = null, expected = null;
        var sent = new double[count];
        var clock = Stopwatch.StartNew();
        Action<int> dispatch = index => {
            sent[index] = clock.Elapsed.TotalMilliseconds;
            Wheel(direction);
            Volatile.Write(ref issued, index + 1);
        };
        Thread input = null;
        bool highResolution = count > 1 && timeBeginPeriod(1) == 0;
        try {
            if (count == 1) {
                dispatch(0);
            } else {
                // Desktop capture can block on composition. Keep it off the wheel's dispatch path.
                input = new Thread(() => {
                    dispatch(0);
                    for (int index = 1; index < count; index++) {
                        double due = sent[0] + index * interval;
                        while (clock.Elapsed.TotalMilliseconds < due) Thread.Sleep(1);
                        dispatch(index);
                    }
                });
                input.Start();
            }
            while (true) {
                string frame = Frame();
                double captured = clock.Elapsed.TotalMilliseconds;
                captures++;
                if (frame != previous) {
                    changed++;
                    previous = frame;
                }
                int delivered = Volatile.Read(ref issued);
                if (delivered > 0 && captured >= sent[0] && frame != start && !first.HasValue) first = captured - sent[0];
                if (delivered == count && captured >= sent[count - 1]) {
                    if (frame == target) {
                        expected = captured - sent[count - 1];
                        break;
                    }
                    if (captured - sent[count - 1] >= 700) break;
                }
                Thread.Sleep(5);
            }
        } finally {
            if (input != null) input.Join();
            if (highResolution) timeEndPeriod(1);
        }
        return new { first, expected, captures, changed, sent, frame = previous };
    }

    public void Dispose() {
        if (resources != null) resources.Dispose();
        graphics.Dispose();
        bitmap.Dispose();
    }
}
'@

if ($VerifyResourceLineage) {
    [SpanResources]::VerifyLineage()
    return
}

$driver = if (!$ResourcesOnly) { [SpanScroll]::new($Handle, $X, $Y, $Width, $Height) }
try {
    if ($ResourcesOnly) {
        # Warm the native sampler and the full JSON response before the app launches.
        $sample = [SpanResources]::Snapshot($PID, $PID)
        $null = ConvertTo-Json -InputObject $sample -Compress -Depth 4
    }
    [Console]::WriteLine('"ready"')
    while ($null -ne ($line = [Console]::ReadLine())) {
        $command, $target, $direction, $count, $interval = $line.Split(' ')
        $result = switch ($command) {
            'position' { $driver.Position(); 'positioned' }
            'frame' { $driver.Frame() }
            'client-width' { $driver.ClientWidth() }
            'wait-frame' {
                $initial = $driver.Frame()
                [Console]::WriteLine((ConvertTo-Json -InputObject $initial -Compress))
                $timeoutMs = if ($direction) { [int]$direction } else { 1600 }
                $targetWidth = if ($count) { [int]$count } else { $null }
                $driver.WaitForFrame($target, $initial, $timeoutMs, $targetWidth)
            }
            'record-frames' {
                $initial = $driver.Frame()
                [Console]::WriteLine((ConvertTo-Json -InputObject $initial -Compress))
                $driver.RecordFrames($initial, [int]$target)
            }
            'cpu' { [SpanScroll]::Cpu() }
            'resources-snapshot' { [SpanResources]::Snapshot([int]$target, [int]$direction) }
            'resources-start' { $driver.StartResources([int]$target); 'sampling' }
            'resources-stop' { [pscustomobject]@{ samples = $driver.StopResources() } }
            'wheel' { $driver.Wheel([int]$target); 'sent' }
            'observe' { $driver.Observe($target, [int]$direction, [int]$count, [int]$interval) }
            default { throw "Unknown driver command $command" }
        }
        [Console]::WriteLine((ConvertTo-Json -InputObject $result -Compress -Depth 4))
    }
} finally {
    if ($null -ne $driver) { $driver.Dispose() }
}
