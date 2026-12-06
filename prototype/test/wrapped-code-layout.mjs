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
const diagnoseHeap = process.env.SPAN_WRAPPED_CODE_GC_PROBE === '1';
assert.match(baselineCommit ?? '', /^[0-9a-f]{40}$/);
assert.match(candidateCommit ?? '', /^[0-9a-f]{40}$/);

const rowCount = 800;
const sourceName = 'workspace-validation.js';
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
    const beforeOpen = await resources.snapshot();
    await page.getByRole('button', { name: '文件', exact: true }).click();
    await page.getByRole('button', { name: '选择本地工作区', exact: true }).click();
    await page.locator('.sidebar').getByRole('button', { name: sourceName, exact: true }).press('Enter');
    const preview = page.getByRole('complementary', { name: '文件预览' });
    const reader = preview.locator('.preview-content');
    const wrapStarted = performance.now();
    await preview.getByRole('button', { name: '自动换行', exact: true }).press('Enter');
    const code = reader.locator('.code-file[data-wrap] > code');
    const rows = code.locator(':scope > .code-line');
    const referenceLine = rows.locator('.hljs-keyword').nth(239);
    await referenceLine.waitFor();
    assert.equal(await rows.count(), rowCount);
    const sourceRowsReadyMs = performance.now() - wrapStarted;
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
    const positionLine = () => referenceLine.evaluate(mark => {
      const line = mark.closest('.code-line');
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
    let heapProbe;
    if (diagnoseHeap) {
      const forced = variant === 'candidate';
      const beforeCollection = await resources.snapshot();
      const domBefore = await cdp.send('Memory.getDOMCounters');
      const started = performance.now();
      if (forced) await cdp.send('HeapProfiler.collectGarbage');
      await settle(page);
      const elapsedMs = performance.now() - started;
      const domAfter = await cdp.send('Memory.getDOMCounters');
      heapProbe = { forced, beforeCollection, domBefore, domAfter, elapsedMs };
    }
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
      variant, rowStyle, lines: rowCount, textBytes: Buffer.byteLength(source), intervalMs, sourceRowsReadyMs, beforeOpen, afterOpen,
      heapProbe, beforeResize, afterResize, beforeCopy, afterCopy, clipboardMatches, renderer, tree, frames, readingLines, resizeTimes,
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
const report = JSON.stringify({ platform: process.platform, baselineCommit, candidateCommit, sharedRuntime: true, diagnoseHeap, trials }, null, 2);
await new Promise(resolve => process.stdout.write(report + '\n', resolve));
for (const [index, trial] of trials.entries()) {
  const label = `${trial.variant} trial ${index + 1}`;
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
  assert.deepEqual(trial.frames, trials[0].frames, `The wrapped source geometry and visible pixels changed on ${trial.variant}.`);
}
