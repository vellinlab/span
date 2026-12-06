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
    async stop() { return summarizeWindowsResources(await driver.request('resources-stop')); },
    close: driver.close,
  };
}

async function linuxMonitor(app) {
  const { pid, rendererPid } = await app.evaluate(({ BrowserWindow }) => ({
    pid: process.pid,
    rendererPid: BrowserWindow.getAllWindows()[0].webContents.getOSProcessId(),
  }));
  assert.ok(rendererPid > 0);
  const script = fileURLToPath(new URL('./process_tree.py', import.meta.url));
  const child = spawn('python3.9', [script, pid, rendererPid], { stdio: ['pipe', 'pipe', 'inherit'] });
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
      assert.ok(resources.Pss > 0 && resources.by_role.renderer?.Pss > 0);
      return resources;
    },
    async start() { assert.deepEqual(await request('start'), { started: true }); },
    stop: () => request('stop'),
    async close() {
      child.stdin.end();
      await closed;
    },
  };
}

export function processTreeMonitor(app) {
  return process.platform === 'win32' ? windowsMonitor(app) : linuxMonitor(app);
}

export async function monitor(app, page) {
  const cdp = await page.context().newCDPSession(page);
  const resources = await processTreeMonitor(app);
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

export async function verifyPreviewComposerIsolation(page, open, { label, script, markers, snapshot }) {
  const session = await page.context().newCDPSession(page);
  const collect = async () => (await session.send('Profiler.takePreciseCoverage')).result;
  await session.send('Debugger.enable');
  await session.send('Profiler.enable');
  await session.send('Profiler.startPreciseCoverage', { callCount: true });
  try {
    await open();
    const bundle = (await collect()).find(entry => script.test(entry.url));
    assert.ok(bundle, `Opening the ${label} executes the packaged preview.`);
    const { scriptSource } = await session.send('Debugger.getScriptSource', { scriptId: bundle.scriptId });
    const renders = Object.entries(markers).map(([component, marker]) => {
      const match = marker.exec(scriptSource);
      assert.ok(match, `Locate the ${component} in the packaged preview.`);
      const [render] = bundle.functions.map(fn => fn.ranges[0])
        .filter(range => range.count > 0 && range.startOffset <= match.index && range.endOffset > match.index)
        .sort((a, b) => a.endOffset - a.startOffset - (b.endOffset - b.startOffset));
      assert.ok(render, `Opening the ${label} renders the ${component}.`);
      return [component, render.startOffset];
    });

    const composer = page.getByRole('textbox', { name: '消息', exact: true });
    const draft = await composer.inputValue();
    await composer.press('Control+End');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const displayed = await snapshot();
    await collect();
    const suffix = ' review document';
    await composer.pressSequentially(suffix);
    assert.equal(await composer.inputValue(), draft + suffix);
    assert.deepEqual(await snapshot(), displayed, `The visible ${label} and its scroll position are preserved.`);
    const edits = await collect();
    assert.ok(edits.some(script => /\/assets\/index-[^/]+\.js$/.test(script.url)), 'Record the composer input calls.');
    const functions = edits.find(entry => entry.scriptId === bundle.scriptId)?.functions;
    for (const [component, offset] of renders) {
      const calls = functions?.find(fn => fn.ranges[0].startOffset === offset)?.ranges[0].count ?? 0;
      assert.equal(calls, 0, `Conversation edits leave the ${component} idle.`);
    }
    await composer.fill(draft);
    console.log(`Verified ${suffix.length} composer input events with no renders of ${renders.map(([component]) => component).join(', ')}.`);
  } finally {
    await session.send('Profiler.stopPreciseCoverage');
    await session.detach();
  }
}
