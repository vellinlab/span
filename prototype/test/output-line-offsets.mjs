import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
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
    stop: () => request('stop'),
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

export async function pageOutput(page, viewport, navigation, resources) {
  const previous = navigation.getByRole('button', { name: '上一段' });
  const next = navigation.getByRole('button', { name: '下一段' });
  const lines = viewport.locator('.output-line');
  const ranges = ['1–8192 行', '8193–16384 行', '16385–20001 行'];
  const firstLines = ['prepare', 'feature_08192.rs', 'feature_16384.rs'];
  async function changePage(button, index) {
    await button.focus();
    const receivedAt = performance.now();
    await button.press('Enter');
    await navigation.getByText(ranges[index], { exact: true }).waitFor();
    await lines.getByText(firstLines[index], { exact: false }).waitFor();
    await viewport.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const updateMs = performance.now() - receivedAt;
    const mountedLines = await lines.count();
    assert.equal(Number(await viewport.getAttribute('data-page')), index);
    assert.ok(mountedLines > 0 && mountedLines <= 40);
    return { page: index + 1, updateMs, mountedLines };
  }
  const afterOpen = await resources.snapshot();
  await resources.start();
  const epoch = performance.now();
  const pageChanges = [];
  const intervalMs = 300;
  const sequence = [1, 2, 1, 0, 1, 2, 1, 0, 1, 2, 1, 0];
  let index = 0;
  for (const target of sequence) {
    pageChanges.push(await changePage(target > index ? next : previous, target));
    index = target;
    await delay(Math.max(0, epoch + pageChanges.length * intervalMs - performance.now()));
  }
  const tree = await resources.stop();
  const afterPaging = await resources.snapshot();

  const pixelHashes = [];
  for (let target = 0; target < ranges.length; target++) {
    if (target > 0) await changePage(next, target);
    const bounds = await viewport.boundingBox();
    const x = Math.ceil(bounds.x) + 2;
    const y = Math.ceil(bounds.y) + 2;
    const width = Math.floor(bounds.x + bounds.width) - x - 2;
    const height = Math.floor(bounds.y + bounds.height) - y - 2;
    assert.ok(width > 100 && height > 30, 'The capture must contain the visible output, including multiple lines.');
    const pixels = await page.screenshot({ clip: { x, y, width, height }, animations: 'disabled', caret: 'hide', scale: 'css' });
    pixelHashes.push(createHash('sha256').update(pixels).digest('hex'));
  }
  assert.equal(new Set(pixelHashes).size, ranges.length, 'Each page must have distinct visible output.');
  const updates = pageChanges.map(change => change.updateMs).sort((a, b) => a - b);
  const pageUpdateMs = { p50: (updates[5] + updates[6]) / 2, p95: updates[Math.ceil(.95 * updates.length) - 1] };
  return { afterOpen, afterPaging, tree, intervalMs, pageChanges, pageUpdateMs, pixelHashes };
}

export async function compare(baseline, candidate, check) {
  const baselineCommit = process.env.OUTPUT_OFFSET_BASELINE;
  const candidateCommit = process.env.SPAN_BENCHMARK_COMMIT ?? process.env.GITHUB_SHA;
  assert.match(baselineCommit ?? '', /^[0-9a-f]{40}$/);
  assert.match(candidateCommit ?? '', /^[0-9a-f]{40}$/);
  const trials = [];
  for (const [variant, binary] of [['baseline', baseline], ['candidate', candidate],
    ['candidate', candidate], ['baseline', baseline]]) {
    trials.push({ variant, ...await check(binary, false, undefined, { monitor, pageOutput }) });
  }
  console.log(JSON.stringify({ platform: process.platform, baselineCommit, candidateCommit, trials }, null, 2));
  for (const trial of trials.slice(1)) {
    assert.deepEqual(trial.pixelHashes, trials[0].pixelHashes, `Output pixels changed on ${trial.variant}`);
  }
}
