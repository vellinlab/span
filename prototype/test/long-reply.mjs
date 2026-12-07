import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { captureWindowDesktop, dragWindowEdge, windowsFullWindowDrag } from './window-edge.mjs';
import { summarizeWindowsResources, windowsDesktopDriver } from './windows-desktop.mjs';

const following = process.argv.includes('--following');
const processHistory = process.argv.includes('--process-history');
const sameProcessHistoryLayout = processHistory && process.argv.includes('--same-process-history-layout');
const compareHistoryObservers = processHistory && process.argv.includes('--compare-history-observers');
const compareFollowingObservers = following && process.argv.includes('--compare-following-observers');
const compareObservers = compareHistoryObservers || compareFollowingObservers;
const grouped = processHistory || process.argv.includes('--grouped-history');
const toolOutput = process.argv.includes('--tool-output');
const reasoningFollowing = process.argv.includes('--reasoning-following');
const compareReasoningRefresh = process.argv.includes('--compare-reasoning-refresh');
const reasoningIndex = compareReasoningRefresh || process.argv.includes('--reasoning-index');
const reasoningDetails = reasoningIndex || reasoningFollowing || process.argv.includes('--reasoning-details');
const streamedReasoning = reasoningDetails || process.argv.includes('--reasoning');
const [candidate, baseline, screenshot] = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
const candidateCommit = process.env.SPAN_BENCHMARK_COMMIT ?? process.env.GITHUB_SHA;
const baselineCommit = compareObservers ? candidateCommit : baseline && process.env.SPAN_BENCHMARK_BASELINE;
if (candidateCommit && baseline && !baselineCommit) {
  throw Error('A paired transcript benchmark must record the revision of its reference preview.');
}
const linux = process.platform === 'linux';
const windows = process.platform === 'win32';
const compareFullWindowDrag = process.argv.includes('--compare-full-window-drag');
const deviceScaleFactor = Number(process.env.SPAN_TEST_DEVICE_SCALE ?? 1);
const lastFragment = `追加记录 ${following ? '160' : '040'}。继续核对正在生成的结果。`;

const settleFrame = page => page.evaluate(async () => {
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
});

function placeInTimeline(locator, inset, edge = 'top') {
  return locator.evaluate(async (element, { inset, edge }) => {
    const timeline = element.closest('.timeline');
    // Nearby rows can mount and replace their estimated heights after the first scroll.
    let stableFrames = 0;
    for (let frame = 0; frame < 30; frame++) {
      const row = element.getBoundingClientRect();
      const viewport = timeline.getBoundingClientRect();
      const offset = edge === 'bottom' ? viewport.bottom - row.bottom : row.top - viewport.top;
      const delta = offset - inset;
      if (Math.abs(delta) <= 2) {
        if (++stableFrames === 3) return;
      } else {
        stableFrames = 0;
        timeline.scrollTop += edge === 'bottom' ? -delta : delta;
      }
      await new Promise(requestAnimationFrame);
    }
    throw new Error(`Could not position the row ${inset}px from the ${edge} of the timeline.`);
  }, { inset, edge });
}

async function checkSidebarReflow(app, page, transcript, latest, tailInView) {
  const size = [880, 640];
  await app.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0].setContentSize(width, height), size);
  await page.waitForFunction(([width, height]) => innerWidth === width && innerHeight === height, size);
  const passage = transcript.getByText('第 080 项。', { exact: true }).locator('..');
  await placeInTimeline(passage, 8);
  await latest.waitFor();
  const measure = () => passage.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return { top: bounds.top - element.closest('.timeline').getBoundingClientRect().top, height: bounds.height };
  });
  const before = await measure();
  if (screenshot) await page.screenshot({ path: `${screenshot}-sidebar-reading-before.png` });
  const grip = page.getByRole('separator', { name: '调整侧栏宽度' });
  const maximum = Number(await grip.getAttribute('aria-valuemax'));
  const current = Number(await grip.getAttribute('aria-valuenow'));
  const bounds = await grip.boundingBox();
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + maximum - current, y, { steps: 8 });
  await settleFrame(page);
  const dragging = await measure();
  await page.mouse.up();
  await settleFrame(page);
  const resized = await measure();
  assert.equal(Number(await grip.getAttribute('aria-valuenow')), maximum);
  assert.ok(resized.height > before.height, 'The paragraph must wrap onto another line.');
  assert.ok([dragging, resized].every(({ top }) => Math.abs(top - before.top) <= 2),
    `The paragraph moved during sidebar reflow: ${before.top}, ${dragging.top}, ${resized.top}.`);
  if (screenshot) await page.screenshot({ path: `${screenshot}-sidebar-reading-after.png` });
  await grip.press('Home');
  await settleFrame(page);
  assert.ok(Math.abs((await measure()).top - before.top) <= 2, 'Keyboard resizing should keep the same paragraph in place.');
  await latest.click();
  await tailInView();
  await grip.press('End');
  await settleFrame(page);
  await tailInView();
  const answer = transcript.getByText('长回复已全部生成。', { exact: true });
  assert.ok(await answer.evaluate(element => {
    const text = element.getBoundingClientRect();
    const viewport = element.closest('.timeline').getBoundingClientRect();
    return text.top >= viewport.top && text.bottom <= viewport.bottom;
  }), 'Resizing while following should keep the final text visible.');
}

async function checkWindowReflow(app, page, transcript, latest, tailInView) {
  const setWidth = async width => {
    await app.evaluate(({ BrowserWindow }, width) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setPosition(20, 20);
      window.setContentSize(width, 640);
      window.focus();
    }, width);
    await page.waitForFunction(width => innerWidth === width && innerHeight === 640, width);
  };
  const passage = transcript.getByText('第 080 项。', { exact: true }).locator('..');
  const measure = (paragraph = passage) => paragraph.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const timeline = element.closest('.timeline');
    return { top: bounds.top - timeline.getBoundingClientRect().top,
      height: bounds.height, width: bounds.width, left: bounds.left, scrollTop: timeline.scrollTop };
  });
  const resize = async (distance, holdMs) => {
    const width = await page.evaluate(() => innerWidth);
    const expected = Math.max(740, width + distance);
    const started = Date.now();
    const [handle, movement] = await Promise.all([
      page.waitForFunction(target => Math.abs(innerWidth - target) <= 4 &&
        { width: innerWidth, at: Date.now() }, expected, { timeout: 8000 }),
      dragWindowEdge(app, distance, holdMs),
    ]);
    const geometry = await handle.jsonValue();
    await handle.dispose();
    await settleFrame(page);
    return { width: await page.evaluate(() => innerWidth), geometryAt: geometry.at,
      geometryMs: geometry.at - started, started, ...movement };
  };
  const capture = async (name, timing) => {
    if (screenshot) await captureWindowDesktop(app, `${screenshot}-window-${name}.png`);
    if (timing) return { width: timing.width, geometryMs: timing.geometryMs,
      desktopCaptureMs: screenshot ? Date.now() - timing.started : undefined };
  };

  async function sampleWindowsResizePaint(startWidth, distance, finalWidth) {
    const { handle, rendererPid } = await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      return {
        handle: String(window.getNativeWindowHandle().readBigUInt64LE()),
        rendererPid: window.webContents.getOSProcessId(),
      };
    });
    const area = await passage.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return { x: Math.ceil(bounds.left), y: Math.floor(bounds.top),
        width: Math.min(480, Math.floor(bounds.width) - 1), height: Math.ceil(bounds.height) + 4 };
    });
    const originalFullWindowDrag = await windowsFullWindowDrag();
    const driver = windowsDesktopDriver(handle, area);
    try {
      assert.equal(await driver.request(), 'ready');
      await delay(60);
      const expected = await driver.request('frame');
      const nativeWidth = await driver.request('client-width');
      const fullWindowDrag = originalFullWindowDrag === 'On' ? 'On' : await windowsFullWindowDrag('On');
      const samples = [];
      const alternateSamples = [];
      const holdMs = 250;
      const sampleDrag = async () => {
        await setWidth(startWidth);
        await placeInTimeline(passage, 8);
        await settleFrame(page);
        assert.notEqual(await driver.request('client-width'), nativeWidth, 'The drag must start at a different native width.');
        // The observer acknowledges the old desktop pixels before the native drag starts.
        const initial = await driver.request(`wait-frame ${expected} 5000 ${nativeWidth}`);
        assert.notEqual(initial, expected, 'The final desktop frame must differ from the initial frame.');
        const [timing, paint] = await Promise.all([resize(distance, holdMs), driver.request()]);
        assert.equal(timing.width, finalWidth, 'The repeated drag must reach the calibrated width.');
        assert.ok(Number.isFinite(paint.shownAt) && Number.isFinite(paint.geometryAt) &&
          paint.frame === expected && paint.changes > 0,
          `Drag did not paint the calibrated transcript: ${JSON.stringify({ expected, initial, ...paint })}`);
        assert.ok(paint.geometryAt >= timing.finalMoveAt && timing.geometryAt >= timing.finalMoveAt,
          'The native width and target viewport must follow the final mouse move.');
        return { holdMs, finalMoveAt: timing.finalMoveAt, releaseAt: timing.releaseAt,
          nativeWidthAt: paint.geometryAt, viewportAt: timing.geometryAt, desktopAt: paint.shownAt,
          nativeWidthMs: paint.geometryAt - timing.finalMoveAt,
          viewportMs: timing.geometryAt - timing.finalMoveAt, desktopMs: paint.shownAt - timing.finalMoveAt,
          captures: paint.captures, changes: paint.changes, initial };
      };
      // Keep the resource interval confined to the standard full-window drags.
      if (!compareFullWindowDrag) assert.equal(await driver.request(`resources-start ${rendererPid}`), 'sampling');
      for (let index = 0; index < 20; index++) {
        // Keep the button held so the compositor can paint the resize before releasing it.
        samples.push(await sampleDrag());
        if (compareFullWindowDrag && index % 5 === 4) {
          try {
            await windowsFullWindowDrag('Off');
            alternateSamples.push(await sampleDrag());
          } finally {
            await windowsFullWindowDrag('On');
          }
        }
      }
      const processTree = compareFullWindowDrag
        ? undefined : summarizeWindowsResources(await driver.request('resources-stop'));
      const summarize = key => {
        const values = samples.map(sample => sample[key]).sort((a, b) => a - b);
        return { p95: values[Math.ceil(.95 * values.length) - 1], max: values.at(-1) };
      };
      const beforeRelease = group => ({
        samples: group.length,
        nativeWidth: group.filter(sample => sample.nativeWidthAt < sample.releaseAt).length,
        viewport: group.filter(sample => sample.viewportAt < sample.releaseAt).length,
        desktop: group.filter(sample => sample.desktopAt < sample.releaseAt).length,
      });
      const liveFrames = beforeRelease(samples);
      assert.ok(liveFrames.desktop > 0, 'Full-window dragging should paint at least one exact frame before mouse release.');
      return { nativeWidth, expected, fullWindowDrag, originalFullWindowDrag, holdMs, samples, processTree,
        nativeWidthMs: summarize('nativeWidthMs'),
        viewportMs: summarize('viewportMs'), desktopMs: summarize('desktopMs'),
        beforeRelease: liveFrames,
        alternateFullWindowDrag: compareFullWindowDrag ? {
          mode: 'Off', samples: alternateSamples, beforeRelease: beforeRelease(alternateSamples),
        } : undefined };
    } finally {
      driver.close();
      if (originalFullWindowDrag !== 'On') await windowsFullWindowDrag(originalFullWindowDrag);
    }
  }

  await setWidth(880);
  await placeInTimeline(passage, 8);
  await latest.waitFor();
  const before = await measure();
  await capture('wide');
  const narrowTiming = await resize(-145);
  const narrow = await measure();
  assert.ok(narrow.height > before.height && narrow.width < before.width, 'The window resize must wrap the text.');
  assert.ok(Math.abs(narrow.top - before.top) <= 2, `The paragraph moved during window reflow: ${before.top} -> ${narrow.top}.`);
  const reflow = await capture('narrow', narrowTiming);
  if (windows && deviceScaleFactor === 1) reflow.finalMove = await sampleWindowsResizePaint(880, -145, narrowTiming.width);
  await resize(140);
  assert.ok(Math.abs((await measure()).top - before.top) <= 2, 'Widening the window should keep the same paragraph visible.');

  const foldSidebar = page.getByRole('button', { name: '收起侧栏', exact: true });
  await foldSidebar.click();
  await setWidth(960);
  await placeInTimeline(passage, 8);
  const centerBefore = await measure();
  const centerTiming = await resize(-80);
  const centerAfter = await measure();
  assert.equal(centerAfter.width, centerBefore.width);
  assert.equal(centerAfter.height, centerBefore.height);
  assert.notEqual(centerAfter.left, centerBefore.left);
  assert.ok(Math.abs(centerAfter.top - centerBefore.top) <= 2, 'Recentering the reading column should preserve its offset.');
  const centered = await capture('centered', centerTiming);
  if (windows && deviceScaleFactor === 1) centered.finalMove = await sampleWindowsResizePaint(960, -80, centerTiming.width);
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();

  await latest.click();
  await tailInView();
  await resize(-145);
  await tailInView();
  assert.ok(await transcript.getByText('长回复已全部生成。', { exact: true }).evaluate(element => {
    const text = element.getBoundingClientRect();
    const viewport = element.closest('.timeline').getBoundingClientRect();
    return text.top >= viewport.top && text.bottom <= viewport.bottom;
  }), 'Resizing the window while following should keep the final text visible.');

  await setWidth(1120);
  await placeInTimeline(passage, 8);
  await latest.waitFor();
  const beforePreview = await measure();
  await page.getByRole('button', { name: '文件', exact: true }).click();
  const openPreview = () => page.getByRole('button', { name: 'README.md', exact: true }).click();
  const preview = page.getByRole('complementary', { name: '文件预览' });
  const closePreview = () => preview.getByRole('button', { name: '关闭预览' }).click();
  await openPreview();
  await preview.getByText('Span 工作台预览', { exact: true }).waitFor();
  await settleFrame(page);
  const besidePreview = await measure();
  assert.ok(besidePreview.width < beforePreview.width && besidePreview.height > beforePreview.height,
    'The split preview must cause the conversation text to wrap.');
  assert.ok(Math.abs(besidePreview.top - beforePreview.top) <= 2,
    `The paragraph moved beside the file preview: ${JSON.stringify({ beforePreview, besidePreview })}`);
  console.error(`Split preview reflow at a fixed window width: ${beforePreview.width} → ${besidePreview.width} CSS px.`);
  if (screenshot) await page.screenshot({ path: `${screenshot}-split-preview-reading.png` });
  await closePreview();
  await settleFrame(page);
  assert.ok(Math.abs((await measure()).top - beforePreview.top) <= 2, 'Closing the preview must restore the reading width without a jump.');

  const previousMargin = await passage.evaluate(element => {
    const margin = element.style.marginBlockStart;
    element.style.marginBlockStart = '88px';
    return margin;
  });
  try {
    await placeInTimeline(passage, 56);
    const beforeGap = await measure();
    assert.ok(await passage.evaluate(element => {
      const viewport = element.closest('.timeline').getBoundingClientRect();
      return element.previousElementSibling.getBoundingClientRect().bottom < viewport.top &&
        element.getBoundingClientRect().top > viewport.top + 25;
    }), 'The viewport starts in the margin between paragraphs.');
    await openPreview();
    await preview.getByText('Span 工作台预览', { exact: true }).waitFor();
    await settleFrame(page);
    const besideGap = await measure();
    assert.ok(besideGap.width < beforeGap.width && besideGap.height > beforeGap.height);
    assert.ok(Math.abs(besideGap.top - beforeGap.top) <= 2 && besideGap.scrollTop !== beforeGap.scrollTop,
      `Opening the preview while the viewport starts in a gap moved the next paragraph: ${JSON.stringify({ beforeGap, besideGap })}`);
  } finally {
    await passage.evaluate((element, margin) => { element.style.marginBlockStart = margin; }, previousMargin);
  }
  await placeInTimeline(passage, 8);
  const nextPassage = transcript.getByText('第 084 项。', { exact: true }).locator('..');
  const beforeRapidClose = await nextPassage.evaluate(element => {
    const timeline = element.closest('.timeline');
    const viewportTop = timeline.getBoundingClientRect().top;
    const oldScrollTop = timeline.scrollTop;
    timeline.scrollTop += element.getBoundingClientRect().top - viewportTop - 8;
    const before = { top: element.getBoundingClientRect().top - viewportTop, oldScrollTop, scrollTop: timeline.scrollTop };
    // Close in the same task as the scrollbar move, before a new scrollend can update the anchor.
    document.querySelector('#file-preview .preview-close').click();
    return before;
  });
  assert.ok(beforeRapidClose.scrollTop > beforeRapidClose.oldScrollTop && Math.abs(beforeRapidClose.top - 8) <= 1);
  await preview.waitFor({ state: 'detached' });
  await settleFrame(page);
  const afterRapidClose = await measure(nextPassage);
  assert.ok(Math.abs(afterRapidClose.top - beforeRapidClose.top) <= 2,
    `Closing a preview before scrolling settles moved the paragraph: ${JSON.stringify({ beforeRapidClose, afterRapidClose })}`);
  console.error(`Rapid preview close kept the current paragraph at ${afterRapidClose.top.toFixed(2)} CSS px.`);
  if (screenshot) await page.screenshot({ path: `${screenshot}-split-preview-rapid-close.png` });

  await latest.click();
  await tailInView();
  await openPreview();
  await preview.waitFor();
  await tailInView();
  await closePreview();
  await tailInView();
  await page.getByRole('button', { name: '会话', exact: true }).click();
  return { reflow, centered };
}

async function waitForMarker(file) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (existsSync(file)) return;
    await delay(25);
  }
  throw Error('The fixture did not publish all fragments.');
}

async function observeEl8Resources(app, rendererPid) {
  const appPid = await app.evaluate(() => process.pid);
  const script = fileURLToPath(new URL('./el8_resources.py', import.meta.url));
  const collector = spawn('python3.9', [script, appPid, rendererPid], { stdio: ['pipe', 'pipe', 'inherit'] });
  await once(collector, 'spawn');
  const lines = createInterface({ input: collector.stdout });
  const replies = lines[Symbol.asyncIterator]();
  async function read() {
    const { value, done } = await replies.next();
    assert.ok(!done, 'The EL8 process-tree sampler exited without a report.');
    return JSON.parse(value);
  }
  const close = () => { lines.close(); collector.kill(); };
  try {
    assert.equal(await read(), 'sampling');
  } catch (error) {
    close();
    throw error;
  }
  return {
    stop() {
      collector.stdin.end('stop\n');
      return read();
    },
    close,
  };
}

async function observeDesktopDraft(app, area) {
  const origin = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentBounds());
  const script = fileURLToPath(new URL('./observe-draft-x11.py', import.meta.url));
  const observer = spawn('python3.9', [script, origin.x + area.x, origin.y + area.y, area.width, area.height],
    { stdio: ['pipe', 'pipe', 'inherit'] });
  await once(observer, 'spawn');
  const lines = createInterface({ input: observer.stdout });
  const replies = lines[Symbol.asyncIterator]();
  let resources;
  return {
    async startResources(rendererPid) {
      resources = await observeEl8Resources(app, rendererPid);
    },
    stopResources() {
      return resources.stop();
    },
    async request(command) {
      observer.stdin.write(command + '\n');
      const { value, done } = await replies.next();
      assert.ok(!done, 'The X11 draft observer exited before acknowledging ' + command);
      return JSON.parse(value);
    },
    close() {
      resources?.close();
      lines.close();
      observer.kill();
    },
  };
}

async function observeWindowsDraft(app, area) {
  const handle = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.center();
    window.focus();
    return String(window.getNativeWindowHandle().readBigUInt64LE());
  });
  const driver = windowsDesktopDriver(handle, area);
  try {
    assert.equal(await driver.request(), 'ready');
  } catch (error) {
    driver.close();
    throw error;
  }
  const reference = new Map();
  return {
    async startResources(rendererPid) {
      assert.equal(await driver.request(`resources-start ${rendererPid}`), 'sampling');
    },
    async stopResources() {
      return summarizeWindowsResources(await driver.request('resources-stop'));
    },
    async request(value) {
      // Wait for the system compositor after the frame used for Electron's calibration.
      await delay(60);
      reference.set(value, await driver.request('frame'));
    },
    async observeInput(value, send) {
      const expected = reference.get(value);
      const previous = reference.get(value === 'MMW' ? 'MM' : 'MMW');
      assert.ok(expected && previous && previous !== expected, 'Windows desktop pixels must reflect the draft.');
      const initial = await driver.request(`wait-frame ${expected}`);
      assert.equal(initial, previous, 'The Windows draft must start at the calibrated pixels.');
      const sample = await send();
      const desktopPaint = await driver.request();
      assert.ok(Number.isFinite(desktopPaint.shownAt) && desktopPaint.frame === expected && desktopPaint.changes > 0,
        `Windows desktop did not paint ${value}: ${JSON.stringify({ initial, expected, ...desktopPaint })}`);
      assert.ok(desktopPaint.shownAt >= Math.floor(sample.sentAt), 'The Windows desktop frame must follow the input.');
      const { previousCaptureStartedAt, previousCaptureFinishedAt, captureStartedAt, shownAt } = desktopPaint;
      const previousCaptureOrdered = (previousCaptureStartedAt === null && previousCaptureFinishedAt === null) ||
        (Number.isFinite(previousCaptureStartedAt) && Number.isFinite(previousCaptureFinishedAt) &&
          previousCaptureStartedAt <= previousCaptureFinishedAt && previousCaptureFinishedAt <= captureStartedAt);
      assert.ok(Number.isFinite(captureStartedAt) && captureStartedAt <= shownAt && previousCaptureOrdered,
        'Capture timestamps must follow the desktop observer’s sampling order.');
      return { ...sample, desktopPaint };
    },
    close: driver.close,
  };
}

async function prepareInputSampling(app, page, composer, area, desktop, measureElectronFrames = true) {
  assert.ok(measureElectronFrames || desktop, 'Desktop pixels must be verified outside Electron.');
  await composer.evaluate(element => { element.style.caretColor = 'transparent'; });
  const pixels = async value => {
    await composer.fill(value);
    await settleFrame(page);
    const captured = measureElectronFrames ? await app.evaluate(async ({ BrowserWindow }, rect) => {
      const capture = await BrowserWindow.getAllWindows()[0].webContents.capturePage(rect);
      return capture.toBitmap().toString('hex');
    }, area) : undefined;
    if (desktop) await desktop.request(value);
    return captured;
  };
  const inserted = await pixels('MMW');
  const removed = await pixels('MM');
  if (measureElectronFrames) {
    assert.ok(inserted.length && removed.length && inserted !== removed, 'Composer pixels must reflect the input.');
  }
  await composer.press('End');
  await composer.evaluate(element => {
    element.spanInputStages = [];
    element.addEventListener('input', () => {
      const stage = { value: element.value, receivedAt: performance.timeOrigin + performance.now() };
      element.spanInputStages.push(stage);
      requestAnimationFrame(() => { stage.frameRequestedAt = performance.timeOrigin + performance.now(); });
    });
  });
  if (measureElectronFrames) await app.evaluate(({ BrowserWindow }, rect) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const state = { frames: 0, pending: null };
    globalThis.spanLongReplyInput = state;
    contents.beginFrameSubscription(false, image => {
      state.frames++;
      if (state.pending && image.crop(rect).toBitmap().equals(state.pending.pixels)) {
        state.pending.resolve(performance.now() - state.pending.start);
      }
    });
  }, area);
  const sendInput = append => app.evaluate(({ BrowserWindow }, { append, expected }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const start = performance.now();
    const sentAt = performance.timeOrigin + start;
    const observed = expected && new Promise((resolve, reject) => {
      const state = globalThis.spanLongReplyInput;
      const timer = setTimeout(() => {
        state.pending = null;
        reject(Error('The frame observer did not see the expected draft pixels.'));
      }, 2_000);
      state.pending = {
        pixels: Buffer.from(expected, 'hex'),
        start,
        resolve(latency) {
          clearTimeout(timer);
          state.pending = null;
          resolve({ latency, sentAt });
        },
      };
    });
    if (append) contents.sendInputEvent({ type: 'char', keyCode: 'W' });
    else {
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
      contents.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
    }
    return observed ?? { sentAt };
  }, { append, expected: append ? inserted : removed });
  const input = append => desktop?.observeInput ? desktop.observeInput(append ? 'MMW' : 'MM', () => sendInput(append)) : sendInput(append);
  const continuousDesktop = desktop && !desktop.observeInput;
  // Verify each warmup edit before sending the next one. The timed run uses the scheduled cadence.
  if (continuousDesktop) await desktop.request('observe');
  await input(true);
  if (continuousDesktop) assert.equal((await desktop.request('wait 1')).value, 'MMW');
  await input(false);
  if (continuousDesktop) {
    assert.equal((await desktop.request('wait 2')).value, 'MM');
    const warmup = await desktop.request('finish');
    assert.deepEqual(warmup.edits.map(edit => edit.value), ['MMW', 'MM']);
  }
  return async () => {
    const startFrames = measureElectronFrames ? await app.evaluate(() => globalThis.spanLongReplyInput.frames) : undefined;
    await composer.evaluate(element => { element.spanInputStages.length = 0; });
    if (continuousDesktop) await desktop.request('observe');
    const samples = [];
    let scheduled = performance.now();
    for (let index = 0; index < 14; index++) {
      const interval = index % 2 ? 139 : 73;
      scheduled += interval;
      await delay(processHistory || following || !measureElectronFrames ? Math.max(0, scheduled - performance.now()) : interval);
      samples.push(await input(index % 2 === 0));
    }
    const frames = measureElectronFrames ? await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.endFrameSubscription();
      return globalThis.spanLongReplyInput.frames;
    }) : undefined;
    await settleFrame(page);
    const received = await composer.evaluate(element => element.spanInputStages);
    assert.deepEqual(received.map(event => event.value), samples.map((_, index) => index % 2 ? 'MM' : 'MMW'));
    const desktopPaints = continuousDesktop && await desktop.request('finish');
    if (desktopPaints) assert.deepEqual(desktopPaints.edits.map(edit => edit.value), received.map(event => event.value));
    const stages = samples.map(({ sentAt, latency, desktopPaint }, index) => {
      const { receivedAt, frameRequestedAt } = received[index];
      assert.ok(Number.isFinite(frameRequestedAt), 'Each edit must reach a renderer animation frame.');
      const shownAt = desktopPaint?.shownAt ?? desktopPaints?.edits[index].shownAt;
      if (desktop) assert.ok(Number.isFinite(shownAt) && shownAt >= Math.floor(sentAt),
        'The correct desktop pixels must appear after the edit was sent.');
      const { captureStartedAt, previousCaptureStartedAt, previousCaptureFinishedAt } = desktopPaint ?? {};
      return {
        inputSpacingMs: index ? sentAt - samples[index - 1].sentAt : undefined,
        inputMs: receivedAt - sentAt,
        animationFrameMs: frameRequestedAt - sentAt,
        electronMs: latency,
        previousDesktopCaptureStartMs: previousCaptureStartedAt == null ? undefined : previousCaptureStartedAt - sentAt,
        previousDesktopCaptureFinishMs: previousCaptureFinishedAt == null ? undefined : previousCaptureFinishedAt - sentAt,
        desktopCaptureStartMs: captureStartedAt === undefined ? undefined : captureStartedAt - sentAt,
        desktopMs: shownAt === undefined ? undefined : shownAt - sentAt,
      };
    });
    const latencies = measureElectronFrames ? samples.map(({ latency }) => latency) : undefined;
    const p95 = values => [...values].sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1];
    return {
      observation: [measureElectronFrames && 'electron', desktop && 'desktop'].filter(Boolean).join('-and-'),
      samples: latencies, stages, p95Ms: latencies && p95(latencies),
      observedFrames: measureElectronFrames ? frames - startFrames : undefined,
      desktopCaptures: desktop?.observeInput ? samples.reduce((count, sample) => count + sample.desktopPaint.captures, 0) : desktopPaints?.captures,
      desktopP95Ms: desktop ? p95(stages.map(stage => stage.desktopMs)) : undefined,
    };
  };
}

async function rendererMemory(app, rendererPid) {
  if (!linux) {
    const memory = await app.evaluate(({ app }, pid) => app.getAppMetrics().find(metric => metric.pid === pid)?.memory,
      rendererPid);
    assert.ok(memory?.workingSetSize > 0 && memory.privateBytes > 0);
    return { workingSetKiB: memory.workingSetSize, privateKiB: memory.privateBytes };
  }
  const memory = await readFile(`/proc/${rendererPid}/smaps_rollup`, 'utf8');
  const kib = field => Number(memory.match(new RegExp(`^${field}:\\s+(\\d+)`, 'm'))[1]);
  return { pssKiB: kib('Pss'), rssKiB: kib('Rss'), privateDirtyKiB: kib('Private_Dirty') };
}

async function checkToolOutput(app, page, composer, profile, rendererPid, label, trial) {
  await composer.fill('验证流式命令输出。');
  await composer.press('Enter');
  const command = page.getByTestId('transcript').locator('[data-card="command"]').filter({ hasText: 'workspace verify --all' });
  const summary = command.locator('summary');
  await summary.waitFor();
  const output = command.getByLabel('工具输出');
  const next = command.getByRole('button', { name: '下一段' });
  await settleFrame(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics
    .map(({ name, value }) => [name, value]));
  const readPage = async (button, marker) => {
    const start = await metrics();
    await button.press('Enter');
    await output.getByText(marker, { exact: false }).waitFor();
    await settleFrame(page);
    const end = await metrics();
    return {
      mainThreadCpuMs: (end.ThreadTime - start.ThreadTime) * 1000,
      scriptMs: (end.ScriptDuration - start.ScriptDuration) * 1000,
    };
  };
  const openPage = await readPage(summary, 'feature_00001.rs');
  const nextPages = [await readPage(next, 'feature_08192.rs'), await readPage(next, 'feature_16384.rs')];
  let desktop;
  try {
    let sampleInput;
    if (linux && baseline) {
      const box = await composer.boundingBox();
      const area = { x: Math.ceil(box.x), y: Math.ceil(box.y), width: 56, height: 24 };
      desktop = await observeDesktopDraft(app, area);
      sampleInput = await prepareInputSampling(app, page, composer, area, desktop);
    }
    await output.evaluate(element => { element.scrollTop = 90; });
    await settleFrame(page);
    const offsets = () => output.evaluate(element => ({
      log: element.scrollTop, conversation: element.closest('.timeline').scrollTop,
    }));
    const position = await offsets();
    assert.equal(position.log, 90);
    const startMemory = await rendererMemory(app, rendererPid);
    const start = await metrics();
    await writeFile(join(profile, 'append'), '');
    const [typing] = await Promise.all([sampleInput?.(), waitForMarker(join(profile, 'appended'))]);
    await delay(160);
    await settleFrame(page);
    const end = await metrics();
    const endMemory = await rendererMemory(app, rendererPid);
    assert.deepEqual(await offsets(), position);
    await command.getByText('16385–20073 行', { exact: true }).waitFor();
    await output.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await output.getByText('workspace/source/stream_072.rs', { exact: false }).waitFor();
    assert.equal(await output.evaluate(element => element.tabIndex), 0);
    await writeFile(join(profile, 'finish'), '');
    await page.getByRole('button', { name: '发送', exact: true }).waitFor();
    await output.getByText('workspace/source/stream_072.rs', { exact: false }).waitFor();
    if (screenshot && trial === 0) {
      await settleFrame(page);
      await page.screenshot({ path: `${screenshot}-${label}.png` });
    }
    return { label, openPage, nextPages, startPssKiB: startMemory.pssKiB, endPssKiB: endMemory.pssKiB, typing,
      startMemory: { ...startMemory, usedHeapBytes: start.JSHeapUsedSize },
      endMemory: { ...endMemory, usedHeapBytes: end.JSHeapUsedSize },
      rendererCpuMs: (end.ProcessTime - start.ProcessTime) * 1000,
      mainThreadCpuMs: (end.ThreadTime - start.ThreadTime) * 1000,
      scriptMs: (end.ScriptDuration - start.ScriptDuration) * 1000 };
  } finally {
    desktop?.close();
  }
}

async function sampleLatestAnimation(page, latest, metrics, trial) {
  const setMotion = moving => latest.evaluate(async (element, moving) => {
    const dots = element.querySelector('.jump-dots');
    const animations = dots?.getAnimations({ subtree: true }) ?? [];
    if (animations.length !== 3) throw new Error('Expected three visible jump indicator animations.');
    for (const animation of animations) {
      if (moving) animation.play();
      else animation.pause();
    }
    await Promise.all(animations.map(animation => animation.ready));
    return animations.every(animation => animation.playState === (moving ? 'running' : 'paused'));
  }, moving);
  const readTime = () => latest.evaluate(element => element.querySelector('.jump-dots i').getAnimations()[0].currentTime);
  const samples = [];
  try {
    for (const moving of trial % 2 === 0 ? [true, false] : [false, true]) {
      assert.ok(await setMotion(moving));
      await settleFrame(page);
      const firstFrameTime = await readTime();
      const start = await metrics();
      await delay(2300);
      const end = await metrics();
      const motionTimeMs = await readTime() - firstFrameTime;
      assert.ok(moving ? motionTimeMs >= 2000 : motionTimeMs === 0);
      const elapsedMs = (end.Timestamp - start.Timestamp) * 1000;
      const rendererCpuMs = (end.ProcessTime - start.ProcessTime) * 1000;
      samples.push({ moving, elapsedMs, motionTimeMs, rendererCpuMs,
        rendererCpuPercentOfOneCore: 100 * rendererCpuMs / elapsedMs,
        mainThreadCpuMs: (end.ThreadTime - start.ThreadTime) * 1000,
        layoutMs: (end.LayoutDuration - start.LayoutDuration) * 1000,
        styleMs: (end.RecalcStyleDuration - start.RecalcStyleDuration) * 1000 });
    }
  } finally {
    await setMotion(true);
  }
  return samples;
}

async function sampleMinimizedLatestAnimation(app, page, latest, metrics, rendererPid, trial) {
  const override = await page.addStyleTag({
    content: '.transcript-jump[data-window-hidden] .jump-dots i { animation-name: jump-dot; animation-play-state: paused; }',
  });
  const toggleWindow = minimized => app.evaluate(({ BrowserWindow }, minimized) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (minimized) window.minimize();
    else window.restore();
  }, minimized);
  const animations = () => latest.locator('.jump-dots i').evaluateAll(dots => dots.map(dot => {
    const style = getComputedStyle(dot);
    const [animation] = dot.getAnimations();
    return {
      name: style.animationName, requestedState: style.animationPlayState,
      playState: animation?.playState ?? null, pending: animation?.pending ?? null,
      time: animation?.currentTime ?? null,
    };
  }));
  const checkMotion = (dots, removed) => {
    assert.equal(dots.length, 3);
    assert.ok(dots.every(dot => removed ? dot.name === 'none' && dot.playState === null
      : dot.name === 'jump-dot' && dot.requestedState === 'paused' && dot.playState !== null), JSON.stringify(dots));
  };
  let driver;
  const samples = [];
  try {
    if (windows) {
      const handle = await app.evaluate(({ BrowserWindow }) =>
        String(BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readBigUInt64LE()));
      driver = windowsDesktopDriver(handle, { x: 0, y: 0, width: 1, height: 1 });
      assert.equal(await driver.request(), 'ready');
    }
    await toggleWindow(true);
    await page.waitForFunction(() => document.querySelector('.transcript-jump[data-window-hidden]'), null, { polling: 50 });
    const order = trial % 2 === 0 ? [true, false, false, true] : [false, true, true, false];
    for (const removed of order) {
      await override.evaluate((style, removed) => { style.sheet.disabled = removed; }, removed);
      await delay(160);
      const first = await animations();
      checkMotion(first, removed);
      const start = await metrics();
      const native = linux ? await observeEl8Resources(app, rendererPid) : undefined;
      let processTree;
      try {
        if (driver) assert.equal(await driver.request(`resources-start ${rendererPid}`), 'sampling');
        await delay(5000);
        processTree = native ? await native.stop() : summarizeWindowsResources(await driver.request('resources-stop'));
      } finally {
        native?.close();
      }
      const end = await metrics();
      const last = await animations();
      checkMotion(last, removed);
      assert.ok(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized()));
      const motionTimeMs = last.map(({ time }, index) => {
        const initial = first[index].time;
        return time === null || initial === null ? null : time - initial;
      });
      samples.push({ removed, processTree, rendererCpuMs: (end.ProcessTime - start.ProcessTime) * 1000,
        rendererElapsedMs: (end.Timestamp - start.Timestamp) * 1000, first, last, motionTimeMs });
    }
  } finally {
    driver?.close();
    await toggleWindow(false);
    await override.evaluate(style => style.remove());
  }
  await page.waitForFunction(() => document.querySelector('.transcript-jump:not([data-window-hidden])'), null, { polling: 50 });
  await settleFrame(page);
  return samples;
}

async function checkReasoning(app, page, composer, transcript, profile, rendererPid, label, trial) {
  const deferredDetails = label === 'candidate' || reasoningIndex;
  const keepsArchive = label === 'candidate' || reasoningIndex;
  const goalText = '核对 Windows 与 EL8 的会话状态和历史阅读位置';
  await composer.fill('/goal ' + goalText);
  await composer.press('Enter');
  const goal = page.locator('.goal-strip');
  await goal.getByText(goalText).waitFor();
  await composer.fill('验证高频推理摘要。');
  await composer.press('Enter');
  const strip = page.getByRole('button', { name: label === 'candidate' ? '实时任务进度' : '实时推理摘要' });
  const lastBatch = '步骤 072';
  await strip.getByText('开始复核长会话。').waitFor();
  const panel = page.getByRole('region', { name: label === 'candidate' ? '任务过程' : '推理摘要' });
  const detail = reasoningDetails ? panel.locator('.agent-panel-content') : null;
  const heading = detail?.getByRole('heading', { name: '复核顺序' });
  let detailPosition;
  let detailOffsetBeforeArchive;
  let initialHeading;
  const revealBottom = () => page.waitForFunction(() => {
    const region = document.querySelector('#reasoning-panel .agent-panel-content');
    return region.scrollHeight - region.clientHeight - region.scrollTop <= 2;
  });
  if (detail) {
    const fittedSummary = reasoningFollowing && label === 'candidate' ? await page.addStyleTag({
      content: '#reasoning-panel .reasoning-text { max-height: 116px; overflow: hidden; }',
    }) : null;
    await strip.press('Enter');
    await heading.waitFor();
    await detail.locator('ul ul').getByText('保留两级缩进', { exact: true }).waitFor();
    if (reasoningIndex) {
      await detail.getByRole('heading', { name: '已核对记录 8', exact: true }).waitFor();
      await detail.getByText('开始复核长会话。', { exact: true }).waitFor();
    }
    detailPosition = await heading.boundingBox();
    if (deferredDetails) {
      const bounds = await detail.boundingBox();
      assert.ok(detailPosition.y - bounds.y >= 8 && detailPosition.y - bounds.y <= 14,
        'The first heading should start just inside the summary viewport.');
    }
    if (reasoningFollowing) {
      initialHeading = await heading.elementHandle();
      if (fittedSummary) {
        assert.ok(await detail.evaluate(element => element.scrollHeight === element.clientHeight));
        await detail.press('End');
        await settleFrame(page);
        assert.equal(await detail.evaluate(element => element.scrollTop), 0, 'End should have no scroll range yet.');
        await fittedSummary.evaluate(element => element.remove());
      } else await detail.evaluate(element => { element.scrollTop = element.scrollHeight; });
      await revealBottom();
    }
  }
  let desktop;
  try {
    let sampleInput;
    if (linux && baseline) {
      const box = await composer.boundingBox();
      const area = { x: Math.ceil(box.x), y: Math.ceil(box.y), width: 56, height: 24 };
      desktop = await observeDesktopDraft(app, area);
      sampleInput = await prepareInputSampling(app, page, composer, area, desktop);
    }
    const draft = !sampleInput && '推理更新期间保留的草稿';
    if (draft) {
      await composer.fill(draft);
      await composer.press('End');
      await composer.press('Shift+ArrowLeft');
    }
    // The fixed strip changes the timeline height. Let its resize observer
    // settle before leaving the bottom to inspect an older message.
    await settleFrame(page);
    await transcript.evaluate(element => {
      element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight - 640);
    });
    const latest = page.getByRole('button', { name: '滚到最新消息' });
    await latest.waitFor();
    await settleFrame(page);
    const position = () => transcript.evaluate(element => element.scrollTop);
    const before = await position();
    const geometry = await strip.boundingBox();
    assert.ok(geometry);
    const mutating = await strip.evaluateHandle(element => {
      const preview = element.querySelector('bdi');
      const seen = new Set();
      const observer = new MutationObserver(() => seen.add(preview.textContent));
      observer.observe(preview, { subtree: true, childList: true, characterData: true });
      return () => {
        observer.disconnect();
        return { connected: element.isConnected, updates: seen.size };
      };
    });
    const detailMutations = await detail?.locator('.prose').last().evaluateHandle(element => {
      let mutations = 0;
      const observer = new MutationObserver(() => { mutations++; });
      observer.observe(element, { subtree: true, childList: true, characterData: true });
      return () => {
        observer.disconnect();
        return mutations;
      };
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics
      .map(({ name, value }) => [name, value]));
    const memorySample = (process, performance) => ({
      ...process, usedHeapBytes: performance.JSHeapUsedSize, domNodes: performance.Nodes,
    });
    const startMemory = await rendererMemory(app, rendererPid);
    const start = await metrics();
    await writeFile(join(profile, 'append'), '');
    const [typing] = await Promise.all([sampleInput?.(), waitForMarker(join(profile, 'appended'))]);
    await strip.getByText(lastBatch, { exact: false }).waitFor();
    if (reasoningFollowing) {
      await detail.getByText(lastBatch, { exact: false }).waitFor();
      await revealBottom();
    }
    await settleFrame(page);
    const end = await metrics();
    const endMemory = await rendererMemory(app, rendererPid);
    let diagnosticMemory;
    if (linux && reasoningIndex && !compareReasoningRefresh) {
      await cdp.send('HeapProfiler.collectGarbage');
      await settleFrame(page);
      diagnosticMemory = {
        before: memorySample(startMemory, start),
        after: memorySample(endMemory, end),
        afterGc: memorySample(await rendererMemory(app, rendererPid), await metrics()),
      };
    }
    const { connected, updates } = await mutating.evaluate(read => read());
    await mutating.dispose();
    const bodyUpdates = await detailMutations?.evaluate(read => read());
    await detailMutations?.dispose();
    assert.ok(connected && updates >= 20, `Only ${updates} updates reached the original strip.`);
    assert.equal(await position(), before);
    assert.deepEqual(await strip.boundingBox(), geometry);
    if (draft) assert.deepEqual(await composer.evaluate(element => ({
      value: element.value, focused: element === document.activeElement,
      start: element.selectionStart, end: element.selectionEnd,
    })), { value: draft, focused: true, start: draft.length - 1, end: draft.length });
    assert.ok(await goal.evaluate(element => {
      const goal = element.getBoundingClientRect();
      const strip = element.previousElementSibling.getBoundingClientRect();
      const composer = element.nextElementSibling.getBoundingClientRect();
      return strip.bottom < goal.top && goal.bottom < composer.top && strip.x === goal.x && goal.x === composer.x
        && strip.width === goal.width && goal.width === composer.width;
    }));
    let progressFrames;
    if (compareReasoningRefresh) {
      progressFrames = {};
      for (const [name, locator] of [['strip', strip], ['panel-header', panel.locator(':scope > header')]]) {
        const image = await locator.screenshot({ animations: 'disabled', caret: 'hide', scale: 'css' });
        progressFrames[name] = createHash('sha256').update(image).digest('hex');
      }
    } else if (screenshot && trial === 0) await page.screenshot({ path: `${screenshot}-${label}.png` });
    // Compare both states of the same indicator with Agent output paused by the fixture.
    const latestAnimation = reasoningIndex && label === 'candidate' && !compareReasoningRefresh
      ? await sampleLatestAnimation(page, latest, metrics, trial) : undefined;
    const minimizedAnimation = latestAnimation && (linux || windows)
      ? await sampleMinimizedLatestAnimation(app, page, latest, metrics, rendererPid, trial) : undefined;
    if (minimizedAnimation) assert.equal(await position(), before, 'Minimizing the window preserves the history offset.');

    if (detail) {
      if (reasoningFollowing) {
        assert.ok(bodyUpdates >= 15, 'The summary should continue to refresh while following.');
        assert.ok(await initialHeading.evaluate(element => element.isConnected));
        await initialHeading.dispose();
      } else {
        assert.deepEqual(await heading.boundingBox(), detailPosition);
        assert.equal(await detail.evaluate(element => element.scrollTop), 0);
        if (deferredDetails) assert.equal(bodyUpdates, 0);
        else assert.ok(bodyUpdates > 0, 'The baseline must render updates below the viewport.');
        await detail.evaluate(element => { element.scrollTop = element.scrollHeight; });
        await detail.getByText(lastBatch, { exact: false }).waitFor();
      }
      if (deferredDetails) await revealBottom();
      if (compareReasoningRefresh) {
        const steps = await detail.locator('.reasoning-section').last().evaluate(section =>
          Array.from(section.textContent.matchAll(/步骤 (\d{3})/gu), ([, step]) => Number(step)));
        assert.deepEqual(steps, Array.from({ length: 72 }, (_, index) => index + 1));
      }
      await writeFile(join(profile, 'follow-detail'), '');
      if (reasoningFollowing) {
        if (label === 'candidate') {
          await detail.locator('ol > li').filter({ hasText: /^\s*$/ }).waitFor({ state: 'attached' });
          await strip.getByText(lastBatch, { exact: false }).waitFor();
          assert.deepEqual(await strip.boundingBox(), geometry);
          assert.equal(await position(), before);
        }
        await writeFile(join(profile, 'follow-detail-content'), '');
      }
      await detail.getByText('步骤 073', { exact: false }).waitFor();
      if (label === 'candidate') await strip.getByText('收尾复核完成。步骤 073', { exact: true }).waitFor();
      if (deferredDetails) await revealBottom();
      if (screenshot && trial === 0 && !compareReasoningRefresh) await page.screenshot({ path: `${screenshot}-${label}-tail.png` });
    }
    let archived = detail ? '步骤 073' : lastBatch;
    let goalEditorScriptMs;
    if (!detail) {
      await goal.press('Enter');
      const goalPanel = page.getByRole('region', { name: '会话目标' });
      await goalPanel.getByRole('button', { name: '编辑', exact: true }).press('Enter');
      const objective = goalPanel.getByRole('textbox', { name: '目标', exact: true });
      const value = '这段目标草稿会保留原来的选区。';
      await objective.fill(value);
      await objective.evaluate(element => element.setSelectionRange(2, 8));
      const bounds = await goalPanel.boundingBox();
      const previewBounds = await strip.boundingBox();
      assert.ok(bounds.y + bounds.height < previewBounds.y);
      const goalEditorHeight = await objective.evaluate(element => element.clientHeight);
      archived = '检查推理更新期间的目标编辑。步骤 016';
      const start = await metrics();
      await writeFile(join(profile, 'goal-editor'), '');
      await strip.getByText(archived, { exact: true }).waitFor();
      await settleFrame(page);
      const end = await metrics();
      goalEditorScriptMs = (end.ScriptDuration - start.ScriptDuration) * 1000;
      assert.deepEqual(await goalPanel.boundingBox(), bounds);
      assert.deepEqual(await strip.boundingBox(), previewBounds);
      assert.deepEqual(await objective.evaluate(element => ({ value: element.value, start: element.selectionStart,
        end: element.selectionEnd, focused: element === document.activeElement })), { value, start: 2, end: 8, focused: true });
      if (screenshot && trial === 0) await page.screenshot({ path: `${screenshot}-${label}-goal-editor.png` });
      if (label === 'candidate') {
        assert.ok(goalEditorHeight <= 55, 'A single-line goal should fit a compact editor.');
        await objective.fill(Array(18).fill(value).join('\n'));
        const long = await objective.evaluate(element => ({ height: element.clientHeight, scrollHeight: element.scrollHeight }));
        assert.ok(long.height >= goalEditorHeight + 32 && long.height <= 142 && long.scrollHeight > long.height,
          'A multiline goal should grow within a bounded, scrollable editor.');
        const expanded = await goalPanel.boundingBox();
        assert.ok(Math.abs(expanded.y + expanded.height - bounds.y - bounds.height) <= 1);
        assert.deepEqual(await strip.boundingBox(), previewBounds);
      }
      await objective.press('Escape');
      await goalPanel.waitFor({ state: 'detached' });
      assert.ok(await goal.evaluate(element => element === document.activeElement));
      assert.equal(await goal.locator('#goal-strip-objective').textContent(), goalText);
    }
    if (reasoningFollowing) {
      await writeFile(join(profile, 'reference-prefix'), '');
      await detail.getByText('[迟到引用]', { exact: true }).waitFor();
      if (label === 'candidate') {
        const ending = 'آخر خطوة: مراجعة النتائج.';
        await strip.getByText(ending, { exact: false }).waitFor();
        const endingVisible = await strip.locator('bdi').evaluate((preview, ending) => {
          const text = preview.firstChild;
          const view = preview.parentElement.getBoundingClientRect();
          const range = document.createRange();
          range.setStart(text, text.length - ending.length);
          range.setEnd(text, text.length);
          const boxes = Array.from(range.getClientRects());
          return preview.getBoundingClientRect().width > view.width && boxes.length > 0 &&
            boxes.every(box => box.left >= view.left - 1 && box.right <= view.right + 1);
        }, ending);
        assert.ok(endingVisible, 'The fixed strip should show the end of a long right-to-left summary.');
        assert.deepEqual(await strip.boundingBox(), geometry);
        if (screenshot && trial === 0) await page.screenshot({ path: `${screenshot}-${label}-rtl.png` });
      }
      await writeFile(join(profile, 'reference-definition'), '');
      const link = detail.getByRole('link', { name: '迟到引用', exact: true });
      await link.waitFor();
      assert.equal(await link.getAttribute('href'), 'https://example.com/span/reference');
      if (label === 'candidate') {
        await panel.getByRole('button', { name: '关闭面板' }).press('Tab');
        assert.ok(await detail.evaluate(element => element === document.activeElement),
          'The reasoning viewport stays keyboard-focusable when it contains a link.');
        await page.keyboard.press('Home');
        await page.waitForFunction(() => document.querySelector('#reasoning-panel .agent-panel-content').scrollTop <= 2);
        await page.keyboard.press('PageDown');
        await page.waitForFunction(() => {
          const body = document.querySelector('#reasoning-panel .agent-panel-content');
          return body.scrollTop >= body.clientHeight / 2;
        });
        await page.keyboard.press('End');
        await revealBottom();
        assert.equal(await position(), before);

        const [width, height] = await page.evaluate(() => [innerWidth, innerHeight]);
        const resize = async size => {
          await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), size);
          await page.waitForFunction(height => innerHeight === height, size[1]);
          await settleFrame(page);
        };
        const detailHeight = () => detail.evaluate(element => element.clientHeight);
        const detailTop = () => detail.evaluate(element => element.scrollTop);
        await resize([width, height + 140]);
        await revealBottom();
        const tall = await detailHeight();
        await resize([width, height]);
        assert.ok(tall - await detailHeight() >= 16, 'Resizing should shorten the summary viewport.');
        await revealBottom();
        await detail.evaluate(element => { element.scrollTop = 120; });
        await settleFrame(page);
        await resize([width, height + 140]);
        assert.equal(await detailTop(), 120, 'Growing the summary should preserve an earlier reading position.');
        await resize([width, height]);
        assert.equal(await detailTop(), 120, 'Shrinking the summary should preserve an earlier reading position.');
        detailOffsetBeforeArchive = await detailTop();
      }
      archived = '引用检查完成。';
      await strip.getByText(archived, { exact: true }).waitFor();
      assert.deepEqual(await strip.boundingBox(), geometry);
    }
    if (detail && keepsArchive) await strip.focus();
    await writeFile(join(profile, 'finish'), '');
    await strip.waitFor({ state: 'detached' });
    if (detail && keepsArchive) {
      await panel.getByText('已归档', { exact: true }).waitFor();
      assert.ok(await detail.evaluate(element => element === document.activeElement));
      if (detailOffsetBeforeArchive !== undefined) {
        assert.equal(await detail.evaluate(element => element.scrollTop), detailOffsetBeforeArchive);
      }
      await detail.press('Escape');
      assert.ok(await composer.evaluate(element => element === document.activeElement));
    }
    if (detail) await detail.waitFor({ state: 'detached' });
    await latest.click();
    const archive = transcript.locator('[data-card="reasoning"]').filter({ hasText: archived });
    if (reasoningFollowing && label === 'candidate') {
      const process = transcript.getByRole('button', { name: '任务过程', exact: true }).last();
      await process.waitFor();
      if (await process.getAttribute('aria-expanded') === 'false') await process.press('Enter');
    }
    await archive.getByText(archived, { exact: false }).waitFor();
    if (reasoningFollowing && label === 'candidate') {
      const header = archive.locator('summary');
      if (await latest.isVisible()) await latest.click();
      await latest.waitFor({ state: 'detached' });
      // Leave room for one line of the summary, but less than the old 44px preview allowance.
      await placeInTimeline(header, 34, 'bottom');
      const beforeOpen = await header.boundingBox();
      if (screenshot && trial === 0) await page.screenshot({ path: `${screenshot}-${label}-archive-closed.png` });
      await header.press('Enter');
      const startOfSummary = archive.getByRole('link', { name: '迟到引用', exact: true });
      await startOfSummary.waitFor();
      await latest.waitFor();
      await settleFrame(page);
      const expandedHeader = await header.boundingBox();
      assert.ok(Math.abs(beforeOpen.y - expandedHeader.y) <= 2,
        `Opening a summary with room for its first line moved the title from ${beforeOpen.y} to ${expandedHeader.y}.`);
      assert.ok(await header.evaluate(element => element === document.activeElement));
      const beginningInView = () => startOfSummary.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        const view = element.closest('.timeline').getBoundingClientRect();
        return bounds.top >= view.top && bounds.bottom <= view.bottom;
      });
      assert.ok(await beginningInView(), 'The beginning of the summary should be in view.');
      if (screenshot && trial === 0) await page.screenshot({ path: `${screenshot}-${label}-archive.png` });
      await header.press('Enter');
      await startOfSummary.waitFor({ state: 'detached' });
      await settleFrame(page);
      assert.ok(Math.abs(expandedHeader.y - (await header.boundingBox()).y) <= 2,
        'Closing a visible summary should preserve its reading position.');
      await placeInTimeline(header, 3, 'bottom');
      const edge = await header.evaluate(element =>
        element.closest('.timeline').getBoundingClientRect().bottom - element.getBoundingClientRect().bottom);
      assert.ok(edge >= 0 && edge <= 5, `The closed title is ${edge}px from the lower edge of the viewport.`);
      const atEdge = await header.boundingBox();
      await header.press('Enter');
      await startOfSummary.waitFor();
      await settleFrame(page);
      const moved = atEdge.y - (await header.boundingBox()).y;
      assert.ok(moved > 0 && moved <= 55 && await beginningInView(), 'Opening should reveal the start with a short scroll.');
      assert.ok(await header.evaluate(element => element === document.activeElement));
      if (screenshot && trial === 0) await page.screenshot({ path: `${screenshot}-${label}-archive-edge.png` });
      await header.evaluate(element => {
        const view = element.closest('.timeline');
        view.scrollTop += element.getBoundingClientRect().bottom - view.getBoundingClientRect().top + 120;
      });
      await settleFrame(page);
      assert.ok(await header.evaluate(element => element === document.activeElement &&
        element.getBoundingClientRect().bottom < element.closest('.timeline').getBoundingClientRect().top));
      await page.keyboard.press('Enter');
      await startOfSummary.waitFor({ state: 'detached' });
      await settleFrame(page);
      assert.ok(await header.evaluate(element => {
        const title = element.getBoundingClientRect();
        const view = element.closest('.timeline').getBoundingClientRect();
        return element === document.activeElement && title.top >= view.top && title.bottom <= view.bottom;
      }), 'Closing a long summary from its focused offscreen title should bring the title back into view.');
      if (await latest.isVisible()) await latest.click();
      await latest.waitFor({ state: 'detached' });
      const answer = transcript.getByText('推理核对已完成。', { exact: true });
      assert.ok(await answer.evaluate(element => element.getBoundingClientRect().bottom <=
        element.closest('.timeline').getBoundingClientRect().bottom));
    }
    return { label, updates, bodyUpdates, goalEditorScriptMs, startPssKiB: startMemory.pssKiB, endPssKiB: endMemory.pssKiB,
      startMemory, endMemory, typing, diagnosticMemory, latestAnimation, minimizedAnimation, progressFrames,
      rendererCpuMs: (end.ProcessTime - start.ProcessTime) * 1000,
      mainThreadCpuMs: (end.ThreadTime - start.ThreadTime) * 1000,
      scriptMs: (end.ScriptDuration - start.ScriptDuration) * 1000,
      layoutMs: (end.LayoutDuration - start.LayoutDuration) * 1000, layouts: end.LayoutCount - start.LayoutCount };
  } finally {
    desktop?.close();
  }
}

async function check(binary, label, trial) {
  const currentProcessLayout = label === 'candidate' || sameProcessHistoryLayout || compareHistoryObservers;
  const profile = await mkdtemp(join(tmpdir(), 'span-long-reply-'));
  let app;
  let desktop;
  try {
    if (following) await writeFile(join(profile, 'fast'), '');
    if (grouped || reasoningIndex) await writeFile(join(profile, 'grouped-history'), '');
    if (processHistory) await writeFile(join(profile, 'process-history'), '');
    if (streamedReasoning && !reasoningDetails) await writeFile(join(profile, 'check-goal-editor'), '');
    if (reasoningDetails) await writeFile(join(profile, reasoningFollowing ? 'reasoning-following' : 'reasoning-details'), '');
    if (reasoningIndex) await writeFile(join(profile, 'reasoning-index'), '');
    app = await electron.launch({
      executablePath: binary,
      args: ['--demo', `--force-device-scale-factor=${deviceScaleFactor}`,
        ...(linux ? ['--no-sandbox', '--disable-gpu', '--disable-webgl'] : [])],
      env: { ...process.env, SPAN_PREVIEW_PROFILE: profile, SPAN_PREVIEW_STREAM_GATE: profile },
    });
    const page = await app.firstWindow();
    const size = streamedReasoning ? [740, 520] : [800, 640];
    await page.waitForLoadState('domcontentloaded');
    const readViewport = () => page.evaluate(() => [innerWidth, innerHeight]);
    assert.equal(await page.evaluate(() => devicePixelRatio), deviceScaleFactor);
    const rendererPid = await app.evaluate(({ BrowserWindow }, size) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setContentSize(...size);
      return window.webContents.getOSProcessId();
    }, size);
    // At Windows 125%, resizing to the native minimum can yield a 742 × 522 CSS viewport.
    const tolerance = deviceScaleFactor === 1 ? 0 : 2;
    try {
      await page.waitForFunction(({ size: [width, height], tolerance }) =>
        Math.abs(innerWidth - width) <= tolerance && Math.abs(innerHeight - height) <= tolerance, { size, tolerance });
    } catch (error) {
      const contentSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
      throw new Error(`Expected a ${size.join(' × ')} CSS viewport at ${deviceScaleFactor}×, observed ` +
        `${(await readViewport()).join(' × ')}. Native content: ${contentSize.join(' × ')}.`, { cause: error });
    }
    const composer = page.getByRole('textbox', { name: '消息' });
    const transcript = page.getByTestId('transcript');
    await transcript.getByText('第 160 项', { exact: false }).waitFor();
    if (grouped || reasoningIndex) assert.equal(await transcript.getAttribute('data-items'), '2901');
    if (toolOutput) return await checkToolOutput(app, page, composer, profile, rendererPid, label, trial);
    if (streamedReasoning) {
      const viewport = await readViewport();
      return { viewport, ...await checkReasoning(app, page, composer, transcript, profile, rendererPid, label, trial) };
    }
    if (processHistory) {
      const group = transcript.getByRole('button', { name: /任务过程.*用时 3 分 18 秒/ }).last();
      const progress = transcript.getByText('复核第 160 项的步骤 000。', { exact: true });
      const failure = transcript.getByText('workspace verify --record 160-142', { exact: true });
      await group.waitFor();
      await failure.waitFor();
      assert.equal(await group.getAttribute('aria-expanded'), 'false');
      assert.equal(await progress.count(), 0);
      if (currentProcessLayout) {
        assert.equal(await group.innerText(), '用时 3 分 18 秒');
        assert.ok(await group.evaluate(button => {
          const title = button.querySelector('.card-title').getBoundingClientRect();
          const arrow = button.querySelector('.card-chevron').getBoundingClientRect();
          const column = button.closest('.reading-column').getBoundingClientRect();
          return Math.abs(title.left - column.left) <= 1 && arrow.left > title.right;
        }), 'The elapsed time leads the disclosure and aligns with the reply.');
      }
      if (screenshot && trial === 0) await page.screenshot({ path: `${screenshot}-${label}-closed.png` });
      await group.scrollIntoViewIfNeeded();
      await group.press('Enter');
      await progress.waitFor();
      assert.equal(await group.getAttribute('aria-expanded'), 'true');
      assert.ok(await group.evaluate(element => element === document.activeElement));
      if (currentProcessLayout) {
        await settleFrame(page);
        const spacing = await progress.evaluate(line => {
          const row = line.closest('.message');
          const next = row.nextElementSibling;
          const bounds = row.getBoundingClientRect();
          return {
            height: bounds.height,
            lineHeight: parseFloat(getComputedStyle(line).lineHeight),
            gap: next.getBoundingClientRect().top - bounds.bottom,
          };
        });
        assert.ok(Math.abs(spacing.height - 28) <= 1 && spacing.lineHeight === 18 && Math.abs(spacing.gap) <= 1,
          `Archived progress should keep its text spacing in a shorter row: ${JSON.stringify(spacing)}`);
      }
      if (screenshot && trial === 0) await page.screenshot({ path: `${screenshot}-${label}-opened.png` });
      await group.press('Enter');
      await progress.waitFor({ state: 'detached' });
      assert.equal(await group.getAttribute('aria-expanded'), 'false');
      await failure.waitFor();
    } else if (grouped) {
      const group = transcript.getByRole('button', { name: '6 条命令', exact: true }).last();
      const titleOffset = () => group.evaluate(button =>
        button.getBoundingClientRect().top - button.closest('.timeline').getBoundingClientRect().top);
      if (label === 'candidate') {
        // Start while reading history, with room above the disclosure for the row that will grow.
        const inset = await group.evaluate(button => {
          const viewport = button.closest('.timeline');
          const title = button.getBoundingClientRect();
          const offset = title.top - viewport.getBoundingClientRect().top;
          return Math.min(viewport.clientHeight - title.height - 24, Math.max(128, offset + 64));
        });
        await placeInTimeline(group, inset);
      }
      const closedTop = label === 'candidate' ? await titleOffset() : undefined;
      const lastCommand = transcript.getByText('workspace verify --record 160-143', { exact: true });
      await group.press('Enter');
      await lastCommand.waitFor();
      if (label === 'candidate') {
        // Deliver a height change between the viewport's top and the open group.
        const { before, resized, restored } = await group.evaluate(async button => {
          const viewport = button.closest('.timeline');
          const row = button.closest('.message').previousElementSibling;
          const titleOffset = () => button.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
          const frame = async () => {
            await new Promise(requestAnimationFrame);
            await new Promise(requestAnimationFrame);
          };
          await frame();
          const rowTop = row?.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
          if (!(rowTop >= 0 && rowTop < viewport.clientHeight)) {
            throw new Error(`The row being resized is at ${rowTop}px in a ${viewport.clientHeight}px viewport.`);
          }
          const before = titleOffset();
          const padding = row.style.paddingBottom;
          row.style.paddingBottom = `${Number.parseFloat(getComputedStyle(row).paddingBottom) + 96}px`;
          await frame();
          const resized = titleOffset();
          row.style.paddingBottom = padding;
          await frame();
          return { before, resized, restored: titleOffset() };
        });
        assert.ok(Math.abs(resized - before) <= 2 && Math.abs(restored - before) <= 2,
          `The group moved during a late resize: ${before}, ${resized}, ${restored}.`);
        assert.ok(await group.evaluate(button => button === document.activeElement));
        if (screenshot && trial === 0) await page.screenshot({ path: `${screenshot}-candidate-anchor.png` });
        await group.press('Enter');
        await lastCommand.waitFor({ state: 'detached' });
        await settleFrame(page);
        assert.equal(await group.getAttribute('aria-expanded'), 'false');
        assert.ok(Math.abs(await titleOffset() - closedTop) <= 2);
        await group.press('Enter');
        await lastCommand.waitFor();
      }
    }
    await composer.fill('验证长回复末尾。');
    await composer.press('Enter');
    const heading = transcript.getByRole('heading', { name: '长回复的开头', exact: true });
    const initialTail = transcript.getByRole('heading', { name: '预置正文末尾', exact: true });
    const latest = page.getByRole('button', { name: '滚到最新消息' });
    const tailInView = () => page.waitForFunction(() => {
      const timeline = document.querySelector('.timeline');
      return timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 2;
    });
    await initialTail.waitFor();
    await tailInView();
    let sampleInput;
    if ((baseline || compareObservers) && (linux || (windows && following) || processHistory)) {
      const box = await composer.boundingBox();
      const area = { x: Math.ceil(box.x), y: Math.ceil(box.y), width: 56, height: 24 };
      if (linux && (following || grouped)) desktop = await observeDesktopDraft(app, area);
      if (windows && (following || processHistory)) desktop = await observeWindowsDraft(app, area);
      const measureElectronFrames = !(processHistory || following) || (compareObservers && label === 'baseline');
      sampleInput = await prepareInputSampling(app, page, composer, area, desktop, measureElectronFrames);
    }
    await settleFrame(page);
    const headingOffset = () => heading.evaluate(element =>
      element.getBoundingClientRect().top - element.closest('.timeline').getBoundingClientRect().top);
    let position;
    if (!following) {
      await placeInTimeline(heading, 28);
      await latest.waitFor();
      position = await headingOffset();
      assert.ok(Math.abs(position - 28) <= 2, `Expected to start reading the reply at 28 pixels, observed ${position}.`);
    }
    const firstLink = following ? await transcript.getByRole('link', { name: '复核链接' }).elementHandle() : undefined;
    if (following) await transcript.getByText('查看[后补引用][later]的链接。', { exact: true }).waitFor();

    const observation = await heading.evaluateHandle(element => {
      const parent = element.closest('.prose');
      let mutationBatches = 0;
      let lastBatch;
      let maxBatchGapMs = 0;
      const observer = new MutationObserver(() => {
        mutationBatches++;
        const now = performance.now();
        if (lastBatch !== undefined) maxBatchGapMs = Math.max(maxBatchGapMs, now - lastBatch);
        lastBatch = now;
      });
      observer.observe(parent, { childList: true, subtree: true, characterData: true });
      return () => { observer.disconnect(); return { mutationBatches, maxBatchGapMs }; };
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics
      .map(({ name, value }) => [name, value]));
    const startMemory = await rendererMemory(app, rendererPid);
    const start = await metrics();
    const fragment = transcript.getByText(lastFragment, { exact: true });
    const sampleProcessTree = (processHistory || following) && desktop;
    if (sampleProcessTree) await desktop.startResources(rendererPid);
    await writeFile(join(profile, 'append'), '');
    const [typing] = await Promise.all([sampleInput?.(), waitForMarker(join(profile, 'appended'))]);
    if (following) {
      await fragment.waitFor();
      await tailInView();
    }
    await settleFrame(page);
    const processTree = sampleProcessTree ? await desktop.stopResources() : undefined;
    const end = await metrics();
    const endMemory = await rendererMemory(app, rendererPid);
    const { mutationBatches, maxBatchGapMs } = await observation.evaluate(read => read());
    await observation.dispose();
    if (typing) assert.equal(await composer.inputValue(), 'MM');
    if (following) {
      assert.ok(mutationBatches >= 10, `Only ${mutationBatches} updates reached the viewport.`);
      if (label === 'candidate' || compareFollowingObservers) assert.ok(mutationBatches <= 70 && maxBatchGapMs < 350,
        `Unexpected visible rendering cadence: ${mutationBatches} updates, gap ${maxBatchGapMs} ms.`);
    } else {
      const offset = await headingOffset();
      assert.ok(Math.abs(offset - position) <= 2, `Reading anchor moved from ${position} to ${offset}.`);
      if (grouped) {
        await latest.click();
        await tailInView();
        await transcript.getByText('workspace verify --live 40', { exact: true }).waitFor();
      } else if (label === 'baseline') assert.ok(mutationBatches > 0);
      else {
        assert.equal(mutationBatches, 0);
        assert.equal(await fragment.count(), 0);
      }
      if (!grouped) {
        await initialTail.evaluate(element => {
          const timeline = element.closest('.timeline');
          timeline.scrollTop += element.getBoundingClientRect().bottom - timeline.getBoundingClientRect().bottom - 74;
        });
        await fragment.waitFor();
        await latest.click();
        await tailInView();
      }
    }

    if (!grouped) assert.ok(await fragment.evaluate(element => {
      const text = element.getBoundingClientRect();
      const viewport = element.closest('.timeline').getBoundingClientRect();
      return text.top >= viewport.top && text.bottom <= viewport.bottom;
    }));
    await writeFile(join(profile, 'finish'), '');
    await transcript.getByText('长回复已全部生成。', { exact: true }).waitFor();
    if (grouped) {
      await tailInView();
      const group = transcript.getByRole('button', { name: '40 条命令', exact: true });
      if (currentProcessLayout) {
        const finished = transcript.getByRole('button', { name: '任务过程', exact: true }).last();
        const lastCommand = transcript.getByText('workspace verify --live 40', { exact: true });
        await finished.waitFor();
        assert.equal(await finished.getAttribute('aria-expanded'), 'false');
        assert.equal(await group.count(), 0);
        assert.equal(await lastCommand.count(), 0);
        if (screenshot) await page.screenshot({ path: `${screenshot}-${label}-${trial}.png` });
        const offset = () => transcript.evaluate(element => element.scrollTop);
        const move = async top => {
          await transcript.evaluate((element, top) => { element.scrollTop = top ?? element.scrollHeight; }, top);
          await settleFrame(page);
        };
        await finished.scrollIntoViewIfNeeded();
        const processTop = await offset();
        await finished.press('Enter');
        await move();
        await group.waitFor();
        assert.equal(await group.getAttribute('aria-expanded'), 'false');
        const groupTop = await offset();
        await group.press('Enter');
        assert.ok(await group.evaluate(button => button === document.activeElement));
        await move();
        await lastCommand.waitFor();
        await move(groupTop);
        await group.press('Enter');
        await lastCommand.waitFor({ state: 'detached' });
        await move(processTop);
        await finished.press('Enter');
        await group.waitFor({ state: 'detached' });
        await move();
      } else {
        await group.waitFor();
        assert.equal(await group.getAttribute('aria-expanded'), 'false');
        if (screenshot) await page.screenshot({ path: `${screenshot}-${label}-${trial}.png` });
      }
    }
    if (following) {
      await tailInView();
      assert.equal(await transcript.getByRole('link', { name: '后补引用' }).getAttribute('href'),
        'https://example.com/span/reference');
      assert.ok(await firstLink.evaluate(element => element.isConnected));
      await firstLink.dispose();
    }
    let windowResize;
    if (!following && !grouped && label === 'candidate' && trial === 0) {
      windowResize = await checkWindowReflow(app, page, transcript, latest, tailInView);
      await checkSidebarReflow(app, page, transcript, latest, tailInView);
    }
    const link = transcript.getByRole('link', { name: '复核链接' });
    assert.equal(await link.getAttribute('href'), 'https://example.com/span');
    assert.equal(await link.evaluate(element => {
      const selection = element.ownerDocument.getSelection();
      selection.selectAllChildren(element);
      return selection.toString();
    }), '复核链接');
    let afterGcMemory;
    if (processHistory) {
      await cdp.send('HeapProfiler.collectGarbage');
      await settleFrame(page);
      afterGcMemory = { ...await rendererMemory(app, rendererPid), usedHeapBytes: (await metrics()).JSHeapUsedSize };
    }
    return { label, following, grouped, mutationBatches, maxBatchGapMs, typing, windowResize, processTree,
      startPssKiB: startMemory.pssKiB, endPssKiB: endMemory.pssKiB,
      startMemory: { ...startMemory, usedHeapBytes: start.JSHeapUsedSize },
      endMemory: { ...endMemory, usedHeapBytes: end.JSHeapUsedSize },
      afterGcMemory,
      rendererCpuMs: (end.ProcessTime - start.ProcessTime) * 1000,
      mainThreadCpuMs: (end.ThreadTime - start.ThreadTime) * 1000,
      scriptMs: (end.ScriptDuration - start.ScriptDuration) * 1000,
      layouts: end.LayoutCount - start.LayoutCount };
  } finally {
    desktop?.close();
    await app?.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

const trials = [];
const alternate = following || grouped || toolOutput || streamedReasoning;
async function checkBaseline(trial) {
  // The refresh comparison uses two builds with the same UI, including its accessibility names.
  const report = await check(compareObservers ? candidate : baseline,
    compareReasoningRefresh ? 'candidate' : 'baseline', trial);
  return { ...report, label: 'baseline' };
}
if (compareReasoningRefresh) assert.ok(baseline, 'Provide the renderer baseline for the refresh comparison.');
const compare = Boolean(baseline || compareObservers);
for (let trial = 0; trial < (compare ? 2 : 1); trial++) {
  if (compare && (!alternate || trial === 0)) trials.push(await checkBaseline(trial));
  trials.push(await check(candidate, 'candidate', trial));
  if (compare && alternate && trial === 1) trials.push(await checkBaseline(trial));
}
const scenario = toolOutput ? 'tool-output' : reasoningFollowing ? 'reasoning-following' :
  compareReasoningRefresh ? 'reasoning-refresh' : reasoningIndex ? 'reasoning-index' :
  reasoningDetails ? 'reasoning-details' : streamedReasoning ? 'reasoning' :
  compareHistoryObservers ? 'process-history-observers' : processHistory ? 'process-history' :
  compareFollowingObservers ? 'following-reply-observers' : following ? 'following-reply' : undefined;
console.log(JSON.stringify({ platform: process.platform, scenario, deviceScaleFactor, candidateCommit, baselineCommit, trials }, null, 2));
if (compareReasoningRefresh) {
  const original = trials.filter(trial => trial.label === 'baseline');
  const batched = trials.filter(trial => trial.label === 'candidate');
  assert.ok(Math.max(...batched.map(trial => trial.updates)) < Math.min(...original.map(trial => trial.updates)),
    'Batching should consistently reduce the number of visible updates.');
  for (const trial of trials) assert.deepEqual(trial.progressFrames, original[0].progressFrames);
}
