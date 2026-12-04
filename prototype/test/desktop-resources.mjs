import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { summarizeWindowsResources, windowsDesktopDriver } from './windows-desktop.mjs';

async function windowsMonitor(app) {
  const { handle, rendererPid } = await app.evaluate(({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows();
    return { handle: String(window.getNativeWindowHandle().readBigUInt64LE()),
      rendererPid: window.webContents.getOSProcessId() };
  });
  assert.ok(rendererPid > 0);
  const driver = windowsDesktopDriver(handle, { x: 8, y: 8, width: 8, height: 8 });
  try {
    assert.equal(await driver.request(), 'ready');
  } catch (error) {
    driver.close();
    throw error;
  }
  return {
    async snapshot() {
      const renderer = await app.evaluate(({ app }, pid) =>
        app.getAppMetrics().find(process => process.pid === pid)?.memory, rendererPid);
      assert.ok(renderer?.workingSetSize > 0 && renderer.privateBytes > 0);
      return { rendererWorkingSetKiB: renderer.workingSetSize, rendererPrivateKiB: renderer.privateBytes };
    },
    async start() { assert.equal(await driver.request(`resources-start ${rendererPid}`), 'sampling'); },
    async stop(windowMs) {
      const { samples } = await driver.request('resources-stop');
      const target = samples[0].elapsedMs + windowMs;
      let end = samples.findIndex(sample => sample.elapsedMs >= target);
      assert.ok(end > 0, 'The sampler must reach the comparison endpoint.');
      if (target - samples[end - 1].elapsedMs < samples[end].elapsedMs - target) end--;
      assert.ok(Math.abs(samples[end].elapsedMs - target) <= 100, 'A native sample must be within one interval of the endpoint.');
      return { ...summarizeWindowsResources({ samples: samples.slice(0, end + 1) }), rawSamples: samples };
    },
    close: driver.close,
  };
}

function linuxMonitor(app) {
  const script = fileURLToPath(new URL('./process_tree.py', import.meta.url));
  const child = spawn('python3.9', [script, String(app.process().pid)], { stdio: ['pipe', 'pipe', 'inherit'] });
  let fault;
  for (const emitter of [child, child.stdin]) emitter.on('error', error => { fault = error; });
  const closed = new Promise(resolve => child.once('close', resolve));
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  async function request(command) {
    child.stdin.write(command + '\n');
    const line = await output.next();
    if (line.done) throw fault ?? new Error(`The process tree monitor exited during ${command}.`);
    return JSON.parse(line.value);
  }
  return {
    async snapshot() {
      const resources = await request('snapshot');
      assert.ok(resources.Pss > 0 && resources.processes > 1);
      return resources;
    },
    async start() { assert.deepEqual(await request('start'), { started: true }); },
    stop: windowMs => request(`stop ${windowMs}`),
    async close() {
      child.stdin.end();
      await closed;
    },
  };
}

export async function monitor(app, page) {
  const cdp = await page.context().newCDPSession(page);
  const resources = process.platform === 'win32' ? await windowsMonitor(app) : linuxMonitor(app);
  return {
    async snapshot() {
      const heap = await cdp.send('Runtime.getHeapUsage');
      return { rendererHeap: heap, memory: await resources.snapshot() };
    },
    start: resources.start,
    stop: resources.stop,
    async close() {
      try {
        await cdp.detach();
      } finally {
        await resources.close();
      }
    },
  };
}
