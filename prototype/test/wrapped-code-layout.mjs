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
const widths = [280, 480];
// The byte-identical control routinely took more than 260 ms per drag on Windows.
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
    await reader.locator('.code-file:not([data-wrap]):is([data-syntax-highlighted], :has(.hljs-keyword))').waitFor();
    await settle(page);
    const beforeWrap = await resources.snapshot();
    const beforeWrapMetrics = await performanceSnapshot();
    const wrapStarted = performance.now();
    await preview.getByRole('button', { name: '自动换行', exact: true }).press('Enter');
    const code = reader.locator('.code-file[data-wrap]:is([data-syntax-highlighted], :has(.hljs-keyword)) > code');
    const rows = code.locator(':scope > .code-line');
    const referenceLine = rows.filter({ hasText: /const record240\b/ });
    await referenceLine.waitFor();
    assert.equal(await rows.count(), rowCount);
    const sourceRowsReadyMs = performance.now() - wrapStarted;
    const afterWrapMetrics = await performanceSnapshot();
    const wrapWork = Object.fromEntries(['ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'ThreadTime']
      .map(key => [key, 1000 * (afterWrapMetrics[key] - beforeWrapMetrics[key])]));
    const rowStyle = await rows.first().evaluate(line => {
      const style = getComputedStyle(line);
      const text = line.firstElementChild;
      return {
        display: style.display,
        gutterPosition: getComputedStyle(line, '::before').position,
        lineVariable: line.style.getPropertyValue('--continuation-indent'),
        computedIndent: getComputedStyle(text).textIndent,
      };
    });
    assert.match(rowStyle.computedIndent, /\bhanging\b/);
    const afterOpen = await resources.snapshot();

    const grip = preview.getByRole('separator', { name: '调整预览宽度', exact: true });
    async function moveDivider(target) {
      const current = await preview.evaluate(element => element.offsetWidth);
      if (target === current) return;
      const { x, y, width, height } = await grip.boundingBox();
      const middle = x + width / 2;
      const center = y + height / 2;
      await page.mouse.move(middle, center);
      await page.mouse.down();
      await page.mouse.move(middle + current - target, center, { steps: 5 });
      await page.mouse.up();
      const sized = await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, target);
      await sized.dispose();
      await settle(page);
    }
    const positionLine = () => referenceLine.evaluate(line => {
      const panel = line.closest('.preview-content');
      panel.scrollTop += line.getBoundingClientRect().top - panel.getBoundingClientRect().top + 2;
    });
    const geometry = () => code.evaluate(element => {
      const panel = element.closest('.preview-content');
      const row = element.querySelector('[data-line="240"]');
      const text = row.firstElementChild;
      const box = row.getBoundingClientRect();
      const gutter = getComputedStyle(row, '::before');
      const gutterWidth = text.getBoundingClientRect().left - box.left;
      const paintedGutter = parseFloat(gutter.width) + (gutter.boxSizing === 'border-box' ? 0 :
        parseFloat(gutter.paddingInlineStart) + parseFloat(gutter.paddingInlineEnd) +
        parseFloat(gutter.borderInlineStartWidth) + parseFloat(gutter.borderInlineEndWidth));
      return {
        readerWidth: panel.clientWidth, readerScrollWidth: panel.scrollWidth, scrollHeight: panel.scrollHeight,
        lineOffset: box.top - panel.getBoundingClientRect().top,
        rowHeight: box.height, gutterWidth,
        emptyRowHeight: row.nextElementSibling.getBoundingClientRect().height,
        lineHeight: parseFloat(getComputedStyle(row).lineHeight),
        gutterAligned: Math.abs(gutterWidth - paintedGutter) < 0.05,
      };
    });
    const firstVisibleLine = () => code.evaluate(element => {
      const lines = element.children;
      const top = element.closest('.preview-content').getBoundingClientRect().top;
      let start = 0;
      let end = lines.length;
      while (start < end) {
        const middle = Math.floor((start + end) / 2);
        if (lines[middle].getBoundingClientRect().bottom <= top) start = middle + 1;
        else end = middle;
      }
      return start + 1;
    });
    await moveDivider(widths[0]);
    await positionLine();
    await settle(page);
    const beforeResize = await resources.snapshot();
    const resizeTimes = [];
    const startLateness = [];
    const readingLines = [await firstVisibleLine()];
    const start = await performanceSnapshot();
    await resources.start();
    const epoch = performance.now();
    for (let index = 0; index < 24; index++) {
      const scheduled = epoch + index * intervalMs;
      if (index) await delay(Math.max(0, scheduled - performance.now()));
      const at = performance.now();
      startLateness.push(Math.max(0, at - scheduled));
      await moveDivider(widths[(index + 1) % widths.length]);
      resizeTimes.push(performance.now() - at);
      readingLines.push(await firstVisibleLine());
    }
    await delay(Math.max(0, epoch + resizeTimes.length * intervalMs - performance.now()));
    const tree = await resources.stop();
    const end = await performanceSnapshot();
    const afterResize = await resources.snapshot();
    const renderer = Object.fromEntries(['LayoutDuration', 'LayoutCount', 'RecalcStyleDuration',
      'RecalcStyleCount', 'ThreadTime', 'ProcessTime'].map(key => [key, end[key] - start[key]]));

    const frames = [];
    for (const width of widths) {
      await moveDivider(width);
      await positionLine();
      await settle(page);
      const bounds = await reader.boundingBox();
      const x = Math.ceil(bounds.x) + 2;
      const y = Math.ceil(bounds.y) + 2;
      // Exclude the desktop's transient scrollbar; line numbers and wrapped text stay in the capture.
      const clip = { x, y, width: Math.floor(bounds.x + bounds.width) - x - 20, height: 315 };
      const pixels = await page.screenshot({ clip, animations: 'disabled', caret: 'hide', scale: 'css' });
      if (artifactPrefix && trialNumber < 2) await writeFile(`${artifactPrefix}-${variant}-${width}.png`, pixels);
      frames.push({ width, geometry: await geometry(), pixels: createHash('sha256').update(pixels).digest('hex') });
    }

    // Select and copy the full document after sampling, so that selection allocation stays outside the resize measurements.
    await app.evaluate(({ clipboard }) => clipboard.writeText('wrapped preview clipboard fixture'));
    const beforeCopy = await resources.snapshot();
    await code.evaluate(element => {
      element.closest('.preview-content').focus({ preventScroll: true });
      const range = document.createRange();
      range.selectNodeContents(element);
      element.ownerDocument.getSelection().removeAllRanges();
      element.ownerDocument.getSelection().addRange(range);
    });
    await page.keyboard.press('Control+c');
    const copied = await app.evaluate(({ clipboard }) => clipboard.readText());
    const clipboardMatches = copied.replaceAll('\r\n', '\n') === source.replaceAll('\r\n', '\n');
    await code.evaluate(element => element.ownerDocument.getSelection().removeAllRanges());
    const afterCopy = await resources.snapshot();

    const sorted = [...resizeTimes].sort((a, b) => a - b);
    return {
      variant, rowStyle, lines: rowCount, textBytes: Buffer.byteLength(source), intervalMs, sourceRowsReadyMs, wrapWork,
      beforeOpen: opening.beforeOpen, opening, beforeWrap, afterOpen,
      beforeResize, afterResize, beforeCopy, afterCopy, clipboardMatches, renderer, tree, frames, readingLines, resizeTimes,
      startLateness,
      resizeToSettledFramesP95Ms: sorted[Math.ceil(.95 * sorted.length) - 1],
    };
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
const order = ['baseline', 'candidate', 'candidate', 'baseline', 'candidate', 'baseline', 'baseline', 'candidate'];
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
  assert.ok(trial.clipboardMatches, `Copying wrapped text should preserve line breaks and indentation in ${label}.`);
  assert.ok(trial.readingLines.every(line => line === 240), `The reading line moved on ${label}: ${trial.readingLines}.`);
  for (const { width, geometry } of trial.frames) {
    const pane = `${label}, ${width} px pane`;
    assert.equal(geometry.readerScrollWidth, geometry.readerWidth, `The wrapped source overflows horizontally in ${pane}.`);
    assert.ok(Math.abs(geometry.lineOffset + 2) <= 1, `Line 240 is not aligned to the top in ${pane}.`);
    assert.equal(geometry.emptyRowHeight, geometry.lineHeight, `A blank source line should be one line high in ${pane}.`);
    assert.ok(geometry.gutterAligned, `The line number gutter should end at the source column in ${pane}.`);
  }
  const [narrow, wide] = trial.frames;
  assert.ok(narrow.geometry.rowHeight > wide.geometry.rowHeight, `The source line should rewrap in ${label}.`);
  assert.notEqual(narrow.pixels, wide.pixels, `The same wrapped preview was captured at both widths in ${label}.`);
}
for (const trial of trials.slice(1)) {
  assert.equal(trial.rowStyle.computedIndent, trials[0].rowStyle.computedIndent);
  assert.deepEqual(trial.frames.map(frame => frame.geometry), trials[0].frames.map(frame => frame.geometry),
    `The wrapped source geometry changed on ${trial.variant}.`);
  const matchingVariant = trials.find(reference => reference.variant === trial.variant);
  assert.deepEqual(trial.frames, matchingVariant.frames, `The visible source pixels changed between ${trial.variant} trials.`);
}
