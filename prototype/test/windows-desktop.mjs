import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const desktopDriver = fileURLToPath(new URL('./scroll-win.ps1', import.meta.url));

export function summarizeWindowsResources({ samples }) {
  assert.ok(samples.length >= 20, `Too few process-tree samples: ${samples.length}`);
  const sizes = samples.map(sample => sample.workingSetKiB).sort((a, b) => a - b);
  const first = samples[0], last = samples.at(-1);
  const elapsedMs = last.elapsedMs - first.elapsedMs;
  const cpuTreeMs = last.cpuMs - first.cpuMs;
  const nativeMainCpuMs = last.mainCpuMs - first.mainCpuMs;
  const nativeRendererCpuMs = last.rendererCpuMs - first.rendererCpuMs;
  assert.ok(sizes[0] > 0 && samples.every(sample => sample.processes > 1));
  assert.ok(elapsedMs > 0 && nativeMainCpuMs >= 0 && nativeRendererCpuMs >= 0);
  assert.ok(cpuTreeMs >= nativeMainCpuMs + nativeRendererCpuMs,
    'The tree CPU time must include the main process and the active renderer.');
  return {
    elapsedMs, cpuTreeMs, nativeMainCpuMs, nativeRendererCpuMs,
    cpuPercentOfOneCore: Number((100 * cpuTreeMs / elapsedMs).toFixed(2)),
    workingSetKiB: {
      p50: (sizes[Math.floor((sizes.length - 1) / 2)] + sizes[Math.floor(sizes.length / 2)]) / 2,
      p95: sizes[Math.ceil(.95 * sizes.length) - 1],
    },
    sampleCount: sizes.length,
    samples,
  };
}

export function windowsDesktopDriver(handle, { x, y, width, height }) {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', desktopDriver,
    '-Handle', handle, '-X', x, '-Y', y, '-Width', width, '-Height', height].map(String),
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

export function summarizeWindowsResources({ samples }) {
  assert.ok(samples.length >= 20, `Too few process-tree samples: ${samples.length}`);
  const sizes = samples.map(sample => sample.workingSetKiB).sort((a, b) => a - b);
  const first = samples[0], last = samples.at(-1);
  const elapsedMs = last.elapsedMs - first.elapsedMs;
  const cpuTreeMs = last.cpuMs - first.cpuMs;
  const nativeMainCpuMs = last.mainCpuMs - first.mainCpuMs;
  const nativeRendererCpuMs = last.rendererCpuMs - first.rendererCpuMs;
  assert.ok(sizes[0] > 0 && samples.every(sample => sample.processes > 1));
  assert.ok(elapsedMs > 0 && nativeMainCpuMs >= 0 && nativeRendererCpuMs >= 0);
  assert.ok(cpuTreeMs >= nativeMainCpuMs + nativeRendererCpuMs,
    'The tree CPU time must include the main process and the active renderer.');
  return {
    elapsedMs, cpuTreeMs, nativeMainCpuMs, nativeRendererCpuMs,
    cpuPercentOfOneCore: Number((100 * cpuTreeMs / elapsedMs).toFixed(2)),
    workingSetKiB: {
      p50: (sizes[Math.floor((sizes.length - 1) / 2)] + sizes[Math.floor(sizes.length / 2)]) / 2,
      p95: sizes[Math.ceil(.95 * sizes.length) - 1],
    },
    sampleCount: sizes.length,
    samples,
  };
}
