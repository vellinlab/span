import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import { monitor } from './desktop-resources.mjs';

const [candidate, baseline, artifactPrefix] = process.argv.slice(2);
const baselineCommit = process.env.SPAN_WRAPPED_CODE_BASELINE;
const candidateCommit = process.env.SPAN_BENCHMARK_COMMIT ?? process.env.GITHUB_SHA;
assert.match(baselineCommit ?? '', /^[0-9a-f]{40}$/);
assert.match(candidateCommit ?? '', /^[0-9a-f]{40}$/);

const rowCount = 800;
const sourceName = 'workspace-validation.js';
const placeholderName = 'workspace-readme.txt';
const source = Array.from({ length: rowCount }, (_, index) => {
  if (index === 240) return '';
  const indent = index % 3 === 0 ? '\t  ' : '  ';
  return `${indent}const record${index + 1} = checkWorkspaceResult(workspace, ${index + 1}, true); // 核对`;
}).join('\r\n');
const intervalMs = process.platform === 'win32' ? 650 : 380;
const settle = page => page.evaluate(() => new Promise(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(resolve))));
const epoch = () => performance.timeOrigin + performance.now();

async function observeDraftFrames(app, page, composer, keys) {
  const area = await composer.evaluate(element => {
    const { x, y } = element.getBoundingClientRect();
    return { x: Math.ceil(x), y: Math.ceil(y), width: 72, height: 23 };
  });
  const references = [];
  for (let length = 0; length <= keys.length; length++) {
    await composer.fill(keys.slice(0, length));
    await settle(page);
    references.push(await app.evaluate(async ({ BrowserWindow }, area) => {
      const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage();
      return image.crop(area).toBitmap().toString('base64');
    }, area));
  }
  assert.equal(new Set(references).size, keys.length + 1, 'Each draft prefix paints distinct reference pixels.');
  await composer.fill('');
  await settle(page);
  await app.evaluate(({ BrowserWindow }, { area, references }) => {
    const expected = references.slice(1).map(value => Buffer.from(value, 'base64'));
    const frames = { notifications: 0, first: expected.map(() => null) };
    globalThis.spanCodeOpenFrames = frames;
    BrowserWindow.getAllWindows()[0].webContents.beginFrameSubscription(false, image => {
      frames.notifications++;
      const pixels = image.crop(area).toBitmap();
      const match = expected.findIndex((reference, index) => frames.first[index] === null && reference.equals(pixels));
      if (match !== -1) frames.first[match] = performance.timeOrigin + performance.now();
    });
  }, { area, references });
  return () => app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.endFrameSubscription();
    const frames = globalThis.spanCodeOpenFrames;
    delete globalThis.spanCodeOpenFrames;
    return frames;
  });
}

async function measureCodeOpen(app, page, file, preview, resources, performanceSnapshot) {
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  const keys = 'qwmvex';
  const samplingMs = 2500;
  const inputPacingMs = 64;
  const caret = await page.addStyleTag({ content: '.composer textarea { caret-color: transparent !important }' });
  const composerNode = await composer.elementHandle();
  const progress = await file.evaluateHandle((trigger, { draft, previewId }) => {
    const region = document.getElementById(previewId);
    const times = { enter: null, text: null, textFrame: null, color: null, colorFrame: null,
      workerSent: null, workerReply: null, input: [] };
    const clock = () => performance.timeOrigin + performance.now();
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      postMessage(message, ...options) {
        if (message?.language === 'javascript' && message.text?.includes('const record1 = checkWorkspaceResult')) {
          times.workerSent = clock();
          this.addEventListener('message', () => { times.workerReply = clock(); }, { once: true });
        }
        super.postMessage(message, ...options);
      }
    };
    const events = new AbortController();
    trigger.addEventListener('keydown', event => {
      if (event.key === 'Enter') times.enter = clock();
    }, { capture: true, signal: events.signal });
    draft.addEventListener('input', () => {
      if (times.enter !== null) times.input.push({ at: clock(), value: draft.value });
    }, { signal: events.signal });
    const nextFrame = record => requestAnimationFrame(() => requestAnimationFrame(() => { times[record] = clock(); }));
    const changes = new MutationObserver(() => {
      if (!times.enter) return;
      if (!times.text) {
        const source = region.querySelector('.code-file > code, .plain-text');
        if (source?.textContent.includes('const record1 =')) {
          times.text = clock();
          nextFrame('textFrame');
        }
      }
      if (!times.color && region.querySelector('.code-file[data-syntax-highlighted], .code-file .hljs-keyword')) {
        times.color = clock();
        nextFrame('colorFrame');
      }
    });
    changes.observe(region, { childList: true, subtree: true, characterData: true,
      attributeFilter: ['data-syntax-highlighted'] });
    return () => {
      events.abort();
      changes.disconnect();
      window.Worker = NativeWorker;
      return times;
    };
  }, { draft: composerNode, previewId: await preview.getAttribute('id') });

  let finishFrames;
  try {
    finishFrames = await observeDraftFrames(app, page, composer, keys);
    // Calibration edits precede sampling and are excluded from its input-event sequence.
    await file.focus();
    const beforeOpen = await resources.snapshot();
    const metricsBefore = await performanceSnapshot();
    await resources.start();
    const start = epoch();
    await page.keyboard.press('Enter');
    const issued = [];
    for (const [index, key] of [...keys].entries()) {
      const due = start + 36 + index * inputPacingMs;
      await delay(Math.max(0, due - epoch()));
      issued.push({ key, due, dispatched: epoch() });
      await composer.press(key);
    }
    await delay(Math.max(0, start + samplingMs - epoch()));
    const tree = await resources.stop();
    const frames = await finishFrames();
    finishFrames = undefined;
    const metricsAfter = await performanceSnapshot();
    const afterOpen = await resources.snapshot();
    const observed = await progress.evaluate(finish => finish());
    const inputs = observed.input;
    const draftMatches = await composer.inputValue() === keys && inputs.length === keys.length &&
      inputs.every(({ value }, index) => value === keys.slice(0, index + 1));
    const timing = issued.map(({ key, due, dispatched }, index) => {
      const painted = frames.first[index];
      return { key, dispatchedAfterDueMs: dispatched - due, inputMs: inputs[index] ? inputs[index].at - dispatched : null,
        paintedMs: painted === null ? null : painted - dispatched };
    });
    const sinceEnter = time => time === null || observed.enter === null ? null : time - observed.enter;
    await composer.fill('');
    const rendererMs = Object.fromEntries(['ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'ThreadTime']
      .map(key => [key, 1000 * (metricsAfter[key] - metricsBefore[key])]));
    return { samplingMs, inputPacingMs, beforeOpen, afterOpen, tree, rendererMs, timing, draftMatches,
      frameNotifications: frames.notifications, matchedDraftFrames: timing.filter(key => key.paintedMs !== null).length,
      sourceDomMs: sinceEnter(observed.text), sourceAnimationFrameMs: sinceEnter(observed.textFrame),
      workerSentMs: sinceEnter(observed.workerSent), workerReplyMs: sinceEnter(observed.workerReply),
      syntaxDomMs: sinceEnter(observed.color), syntaxAnimationFrameMs: sinceEnter(observed.colorFrame) };
  } finally {
    if (finishFrames) await finishFrames();
    await progress.evaluate(finish => finish());
    await progress.dispose();
    await composerNode.dispose();
    await caret.evaluate(node => node.remove());
  }
}

async function scrollCapture(app, page, reader, code, resources, variant, trialNumber) {
  await reader.focus();
  const panel = await reader.boundingBox();
  const clip = { x: Math.ceil(panel.x) + 4, y: Math.ceil(panel.y) + 4,
    width: Math.floor(panel.width) - 24, height: 300 };
  const references = [];
  for (const bottom of [false, true]) {
    await reader.evaluate((element, bottom) => { element.scrollTop = bottom ? element.scrollHeight : 0; }, bottom);
    await settle(page);
    const image = await app.evaluate(async ({ BrowserWindow }, clip) => {
      const screen = await BrowserWindow.getAllWindows()[0].webContents.capturePage();
      const crop = screen.crop(clip);
      return { pixels: crop.toBitmap().toString('base64'), png: crop.toPNG().toString('base64') };
    }, clip);
    const ranges = await code.evaluate(element => ({
      amount: [...CSS.highlights.values()].reduce((total, highlight) => total +
        [...highlight].filter(range => range.startContainer === element.firstChild).length, 0),
      firstLine: element.closest('.preview-content').scrollTop === 0,
    }));
    const label = bottom ? 'bottom' : 'top';
    if (artifactPrefix && trialNumber < 2) await writeFile(`${artifactPrefix}-${variant}-${label}.png`, Buffer.from(image.png, 'base64'));
    references.push({ label, pixels: image.pixels, ranges: ranges.amount, firstLine: ranges.firstLine });
  }
  assert.notEqual(references[0].pixels, references[1].pixels);
  await reader.evaluate(element => {
    element.scrollTop = 0;
    window.sourceScrollKeydown = 0;
    element.addEventListener('keydown', () => { window.sourceScrollKeydown = performance.timeOrigin + performance.now(); });
  });
  await settle(page);
  await app.evaluate(({ BrowserWindow }, { clip, references }) => {
    const expected = references.map(value => Buffer.from(value.pixels, 'base64'));
    const frames = { notifications: 0, side: null, time: null };
    globalThis.spanCodeScrollFrames = frames;
    BrowserWindow.getAllWindows()[0].webContents.beginFrameSubscription(false, image => {
      frames.notifications++;
      if (frames.side === null || frames.time !== null) return;
      if (expected[frames.side].equals(image.crop(clip).toBitmap())) {
        frames.time = performance.timeOrigin + performance.now();
      }
    });
  }, { clip, references });

  const timings = [];
  await resources.start();
  const clock = performance.now();
  let tree;
  try {
    for (let index = 0; index < 24; index++) {
      const scheduled = clock + index * intervalMs;
      if (index) await delay(Math.max(0, scheduled - performance.now()));
      const side = 1 - index % 2;
      const before = await app.evaluate((_, side) => {
        const frames = globalThis.spanCodeScrollFrames;
        frames.side = side;
        frames.time = null;
        return frames.notifications;
      }, side);
      await reader.press(side ? 'Control+End' : 'Control+Home');
      const observed = await app.evaluate(async (_, before) => {
        const frames = globalThis.spanCodeScrollFrames;
        const deadline = performance.now() + 2_000;
        while (frames.time === null && performance.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 12));
        }
        return { time: frames.time, captures: frames.notifications - before };
      }, before);
      const state = await reader.evaluate(element => ({
        keydown: window.sourceScrollKeydown, top: element.scrollTop, max: element.scrollHeight - element.clientHeight,
      }));
      timings.push({ keyToPixelMs: observed.time === null ? null : observed.time - state.keydown,
        captures: observed.captures, side, top: state.top, max: state.max });
    }
    await delay(Math.max(0, clock + timings.length * intervalMs - performance.now()));
  } finally {
    tree = await resources.stop();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.endFrameSubscription();
      delete globalThis.spanCodeScrollFrames;
    });
  }
  const matched = timings.map(value => value.keyToPixelMs).filter(value => value !== null).sort((a, b) => a - b);
  return { timings, tree, clip, keyToPixelP95Ms: matched[Math.ceil(.95 * matched.length) - 1],
    references: references.map(({ pixels, ...reference }) => ({ ...reference,
      hash: createHash('sha256').update(pixels).digest('hex'),
    })) };
}

async function verifyPreview(app, page, variant, trialNumber) {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1240, 840));
  await page.waitForFunction(() => innerWidth === 1240 && innerHeight === 840 && devicePixelRatio === 1);
  await page.getByTestId('transcript').getByText('第 160 项', { exact: false }).waitFor();
  const resources = await monitor(app, page);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Performance.enable');
    const performanceSnapshot = async () => Object.fromEntries((await cdp.send('Performance.getMetrics'))
      .metrics.map(({ name, value }) => [name, value]));
    await page.getByRole('button', { name: '文件', exact: true }).click();
    await page.getByRole('button', { name: '选择本地工作区', exact: true }).click();
    const file = name => page.locator('.sidebar').getByRole('button', { name, exact: true });
    await file(placeholderName).press('Enter');
    const preview = page.getByRole('complementary', { name: '文件预览' });
    const reader = preview.locator('.preview-content');
    await reader.getByText('Span preview reference.', { exact: true }).waitFor();
    const opening = await measureCodeOpen(app, page, file(sourceName), preview, resources, performanceSnapshot);
    const code = reader.locator('.code-file:not([data-wrap])[data-syntax-highlighted] > code');
    await code.waitFor();
    const beforeScroll = await resources.snapshot();
    const scrolling = await scrollCapture(app, page, reader, code, resources, variant, trialNumber);
    const afterScroll = await resources.snapshot();
    await app.evaluate(({ clipboard }) => clipboard.writeText('unwrapped preview clipboard fixture'));
    await code.evaluate(element => {
      const selection = element.ownerDocument.getSelection();
      const range = document.createRange();
      range.selectNodeContents(element);
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await page.keyboard.press('Control+c');
    const copied = await app.evaluate(({ clipboard }) => clipboard.readText());
    const clipboardMatches = copied.replaceAll('\r\n', '\n') === source.replaceAll('\r\n', '\n');
    await preview.getByRole('button', { name: '关闭预览', exact: true }).click();
    assert.equal(await page.evaluate(() => CSS.highlights.size), 0);
    return { variant, textBytes: Buffer.byteLength(source), rowCount, opening, scrolling, beforeScroll,
      afterScroll, clipboardMatches };
  } finally {
    try {
      await cdp.detach();
    } finally {
      await resources.close();
    }
  }
}

async function run(binary, variant, index) {
  const profile = await mkdtemp(join(tmpdir(), 'span-wrap-layout-'));
  let app;
  try {
    const workspace = join(profile, 'workspace');
    await mkdir(workspace);
    await writeFile(join(workspace, sourceName), source);
    await writeFile(join(workspace, placeholderName), 'Span preview reference.');
    app = await electron.launch({
      executablePath: binary,
      args: ['--demo', '--force-device-scale-factor=1', '--disable-gpu',
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-webgl'] : [])],
      env: { ...process.env, SPAN_PREVIEW_PROFILE: profile },
    });
    await app.evaluate(({ dialog }, workspace) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
    }, workspace);
    return await verifyPreview(app, await app.firstWindow(), variant, index);
  } finally {
    await app?.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

const trials = [];
const order = ['baseline', 'candidate', 'candidate', 'baseline'];
const runtime = await realpath(baseline);
const packaged = await realpath(candidate);
assert.notEqual(dirname(runtime), dirname(packaged), 'The comparison needs a disposable runtime copy.');
const appDirectory = join(dirname(runtime), 'resources', 'app');
const rendererDirectory = join(appDirectory, 'dist');
const candidateRenderer = join(dirname(packaged), 'resources', 'app', 'dist');
const savedDirectory = await mkdtemp(join(appDirectory, '.wrapped-code-'));
const baselineRenderer = join(savedDirectory, 'dist');
await rename(rendererDirectory, baselineRenderer);
try {
  for (const variant of order) {
    // Use the same executable and absolute asset paths even for a byte-identical control.
    // Copy before both kinds of trial so a fresh renderer directory is prepared on each launch.
    await rm(rendererDirectory, { recursive: true, force: true });
    await cp(variant === 'baseline' ? baselineRenderer : candidateRenderer, rendererDirectory, { recursive: true });
    trials.push(await run(runtime, variant, trials.length));
  }
} finally {
  await rm(rendererDirectory, { recursive: true, force: true });
  await rename(baselineRenderer, rendererDirectory);
  await rmdir(savedDirectory);
}
const report = JSON.stringify({ platform: process.platform, baselineCommit, candidateCommit, sharedRuntime: true, trials }, null, 2);
await new Promise(resolve => process.stdout.write(report + '\n', resolve));
for (const [index, trial] of trials.entries()) {
  const label = `${trial.variant} trial ${index + 1}`;
  const opening = trial.opening;
  assert.ok(opening.draftMatches, `All typed text must reach the conversation draft in ${label}.`);
  assert.ok(opening.frameNotifications > 0 && opening.timing.at(-1).paintedMs !== null,
    `The last draft pixels must match a calibrated frame in ${label}.`);
  for (const { inputMs, paintedMs } of opening.timing) {
    assert.ok(Number.isFinite(inputMs) && inputMs >= 0 && (paintedMs === null || paintedMs >= 0),
      `Observed input and pixels must follow their corresponding key in ${label}.`);
  }
  assert.ok(Number.isFinite(opening.sourceDomMs) && opening.sourceDomMs >= 0 && opening.syntaxDomMs !== null &&
    opening.syntaxDomMs >= opening.sourceDomMs && opening.sourceAnimationFrameMs >= opening.sourceDomMs &&
    opening.syntaxAnimationFrameMs >= opening.syntaxDomMs, `Observe both code states through animation frames in ${label}.`);
  assert.ok(opening.workerSentMs !== null && opening.workerSentMs >= 0 && opening.workerReplyMs !== null &&
    opening.workerReplyMs >= opening.workerSentMs && opening.syntaxDomMs >= opening.workerReplyMs,
    `Observe the syntax worker request and reply before the rendered colors in ${label}.`);
  assert.ok(trial.clipboardMatches, `Copying unwrapped text preserves every line and its indentation in ${label}.`);
  assert.deepEqual(trial.scrolling.references.map(item => item.firstLine), [true, false]);
  for (const timing of trial.scrolling.timings) {
    assert.equal(timing.top, timing.side ? timing.max : 0, `The requested endpoint was reached in ${label}.`);
    assert.ok(timing.captures > 0 && Number.isFinite(timing.keyToPixelMs) && timing.keyToPixelMs >= 0,
      `The observer captured the correct pixels after the key press in ${label}.`);
  }
  if (trial.variant === 'candidate') {
    assert.ok(trial.scrolling.references.every(item => item.ranges > 0 && item.ranges < 300), `Bounded ranges in ${label}.`);
  }
}
for (const trial of trials.slice(1)) {
  assert.deepEqual(trial.scrolling.references.map(item => item.hash), trials[0].scrolling.references.map(item => item.hash),
    `The same source pixels were captured in the ${trial.variant} trial.`);
}
