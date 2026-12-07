import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const desktopDriver = fileURLToPath(new URL('./scroll-win.ps1', import.meta.url));

function launchWindowsDriver(args) {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', desktopDriver, ...args].map(String),
  { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let fault;
  for (const emitter of [child, child.stdin]) emitter.on('error', error => { fault = error; });
  return {
    async request(command) {
      if (command) child.stdin.write(command + '\n');
      const line = await output.next();
      if (line.done) throw fault ?? new Error('The Windows desktop driver exited.');
      return JSON.parse(line.value);
    },
    close: () => child.stdin.end(),
  };
}

export function windowsDesktopDriver(handle, { x, y, width, height }) {
  return launchWindowsDriver(['-Handle', handle, '-X', x, '-Y', y, '-Width', width, '-Height', height]);
}

export function windowsResourceSampler() {
  return launchWindowsDriver(['-ResourcesOnly']);
}

export function assertWindowsCaptureOrder(paint) {
  const { previousCaptureStartedAt, previousCaptureFinishedAt, captureStartedAt, shownAt } = paint;
  const previousCaptureOrdered = (previousCaptureStartedAt === null && previousCaptureFinishedAt === null) ||
    (Number.isFinite(previousCaptureStartedAt) && Number.isFinite(previousCaptureFinishedAt) &&
      previousCaptureStartedAt <= previousCaptureFinishedAt && previousCaptureFinishedAt <= captureStartedAt);
  assert.ok(Number.isFinite(captureStartedAt) && captureStartedAt <= shownAt && previousCaptureOrdered,
    'Capture timestamps must follow the desktop observer’s sampling order.');
}

export function summarizeWindowsResources({ samples }) {
  assert.ok(samples.length >= 20, `Too few process-tree samples: ${samples.length}`);
  const ranked = [...samples].sort((a, b) => a.workingSetKiB - b.workingSetKiB);
  const lowerMiddle = ranked[Math.floor((ranked.length - 1) / 2)];
  const upperMiddle = ranked[Math.floor(ranked.length / 2)];
  const tail = ranked[Math.ceil(.95 * ranked.length) - 1];
  const first = samples[0], last = samples.at(-1);
  const elapsedMs = last.elapsedMs - first.elapsedMs;
  const cpuTreeMs = last.cpuMs - first.cpuMs;
  const nativeMainCpuMs = last.mainCpuMs - first.mainCpuMs;
  const nativeRendererCpuMs = last.rendererCpuMs - first.rendererCpuMs;
  assert.ok(ranked[0].workingSetKiB > 0 && samples.every(sample => sample.processes > 1));
  assert.ok(elapsedMs > 0 && nativeMainCpuMs >= 0 && nativeRendererCpuMs >= 0);
  assert.ok(cpuTreeMs >= nativeMainCpuMs + nativeRendererCpuMs,
    'The tree CPU time must include the main process and the active renderer.');
  const summary = {
    elapsedMs, cpuTreeMs, nativeMainCpuMs, nativeRendererCpuMs,
    cpuPercentOfOneCore: Number((100 * cpuTreeMs / elapsedMs).toFixed(2)),
    workingSetKiB: {
      p50: (lowerMiddle.workingSetKiB + upperMiddle.workingSetKiB) / 2,
      p95: tail.workingSetKiB,
    },
    sampleCount: ranked.length,
    samples,
  };
  if ('rendererWorkingSetKiB' in first) {
    assert.ok(samples.every(({ workingSetKiB, mainWorkingSetKiB, rendererWorkingSetKiB }) =>
      mainWorkingSetKiB > 0 && rendererWorkingSetKiB > 0 && mainWorkingSetKiB + rendererWorkingSetKiB <= workingSetKiB),
      'Main and active renderer working sets must fit inside each process-tree sample.');
    const main = (lowerMiddle.mainWorkingSetKiB + upperMiddle.mainWorkingSetKiB) / 2;
    const renderer = (lowerMiddle.rendererWorkingSetKiB + upperMiddle.rendererWorkingSetKiB) / 2;
    summary.workingSetByRoleKiB = {
      p50: { main, renderer, other: summary.workingSetKiB.p50 - main - renderer },
      p95: { main: tail.mainWorkingSetKiB, renderer: tail.rendererWorkingSetKiB,
        other: tail.workingSetKiB - tail.mainWorkingSetKiB - tail.rendererWorkingSetKiB },
    };
  }
  return summary;
}
