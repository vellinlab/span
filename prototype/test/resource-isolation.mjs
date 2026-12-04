import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { captureWindowDesktop, dragWindowEdge } from './window-edge.mjs';

const compareParkedCanvas = process.argv.includes('--compare-parked-canvas');
const [binary, reportPath, baselineBinary, baselineCommit, coveredBaseline, coveredBaselineCommit,
  minimizedBaseline, minimizedBaselineCommit, collapsedBaseline, collapsedBaselineCommit,
  markdownBaseline, markdownBaselineCommit, reflowBaseline, reflowBaselineCommit] = process.argv.slice(2)
  .filter(arg => arg !== '--compare-parked-canvas');
const linux = process.platform === 'linux';
const initialSize = [880, 640];
const coveredSize = [800, initialSize[1]];
const activeWindowMs = 7500;
const interactionTimeoutMs = 10_000;
const allocationSampling = {
  samplingInterval: 16384, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
};
const settle = page => page.evaluate(async () => {
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
});

async function resize(app, page, [width, height]) {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), [width, height]);
  await page.waitForFunction(([width, height]) => Math.abs(innerWidth - width) <= 2 && Math.abs(innerHeight - height) <= 2,
    [width, height]);
}

async function terminalLine(page, command, result) {
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
  await page.waitForFunction(line => [...document.querySelectorAll('.xterm-rows > div')]
    .some(row => row.textContent.trim() === line), result, { timeout: 20_000 });
}

async function echoSample(app, page, key) {
  await app.evaluate((_, key) => {
    const state = globalThis.spanTerminalEcho;
    const pixels = state.pixels[key];
    if (!pixels) throw Error(`No reference pixels for terminal key ${key}`);
    state.result = new Promise(resolve => {
      const started = performance.now();
      const firstFrame = state.frames;
      const timer = setTimeout(() => {
        const bestMatch = state.pending.bestMatch;
        state.pending = undefined;
        resolve({ frames: state.frames - firstFrame, bestMatch });
      }, 2000);
      state.pending = { pixels, started, bestMatch: 0, finish: ms => {
        clearTimeout(timer);
        state.pending = undefined;
        resolve({ ms });
      } };
    });
  }, key);
  await page.keyboard.press(key);
  const result = await app.evaluate(() => globalThis.spanTerminalEcho.result);
  assert.ok(Number.isFinite(result.ms), `No matching echo for ${key} after ${result.frames} frames (best match ${result.bestMatch})`);
  const stages = await page.evaluate(() => {
    const probe = window.spanTerminalStages;
    return probe ? probe.sample() ?? {} : null;
  });
  if (stages) {
    assert.equal(stages.key, key);
    assert.ok(Number.isFinite(stages.keyToDomMs), `No DOM update for ${key}`);
    if (linux) {
      assert.ok(Number.isFinite(stages.keyToPacketMs), `No PTY echo packet for ${key}`);
      assert.ok(stages.keyToDomMs >= stages.keyToPacketMs);
    }
  }
  return { paintedMs: result.ms, ...stages };
}

async function prepareEchoFrames(app, page) {
  const area = await page.evaluate(() => {
    const row = [...document.querySelectorAll('.xterm-rows > div')].find(row => row.textContent.trim() === 'span_echo_ready');
    if (!row) throw Error('The ready line disappeared before measuring its bounds');
    const rect = row.getBoundingClientRect();
    return { x: Math.ceil(rect.left), y: Math.ceil(rect.top), width: 128, height: Math.floor(rect.height) - 1 };
  });
  await page.locator('.xterm-helper-textarea').focus();
  const references = {};
  for (const key of 'ab') {
    await page.keyboard.press(key);
    await page.waitForFunction(key => [...document.querySelectorAll('.xterm-rows > div')]
      .some(row => row.textContent.trim() === `span_echo_${key}`), key, { timeout: interactionTimeoutMs });
    await settle(page);
    references[key] = await app.evaluate(async ({ BrowserWindow }, area) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      const image = await Promise.race([contents.capturePage(), new Promise(resolve => setTimeout(resolve, 4000))]);
      if (!image) throw Error('The terminal reference frame was not captured');
      return image.crop(area).toBitmap().toString('hex');
    }, area);
  }
  assert.ok(references.a && references.b && references.a !== references.b, 'The two terminal keys must paint different pixels');
  console.log('Captured different reference pixels for both keys. Verifying frame notifications.');
  await app.evaluate(({ BrowserWindow }, { area, references }) => {
    const a = Buffer.from(references.a, 'hex');
    const b = Buffer.from(references.b, 'hex');
    const pixels = { a: [], b: [] };
    // Match the pixels that distinguish the two glyphs. Ignore the rest of the row and the spaces around the text.
    for (let index = 0; index < a.length; index += 4) {
      if (Math.abs(a[index] - b[index]) < 100) continue;
      const midpoint = (a[index] + b[index]) / 2;
      pixels.a.push({ index, midpoint, light: a[index] > midpoint });
      pixels.b.push({ index, midpoint, light: b[index] > midpoint });
    }
    if (pixels.a.length < 8) throw Error('The terminal reference glyphs do not differ enough for a paint probe');
    const state = { frames: 0, pixels };
    globalThis.spanTerminalEcho = state;
    BrowserWindow.getAllWindows()[0].webContents.beginFrameSubscription(false, image => {
      state.frames++;
      const pending = state.pending;
      if (!pending) return;
      const bitmap = image.crop(area).toBitmap();
      const matching = pending.pixels.filter(({ index, midpoint, light }) => (bitmap[index] > midpoint) === light).length;
      pending.bestMatch = Math.max(pending.bestMatch, matching / pending.pixels.length);
      if (matching === pending.pixels.length) pending.finish(performance.now() - pending.started);
    });
  }, { area, references });
  await delay(165);
  await echoSample(app, page, 'a');
  await delay(165);
  await echoSample(app, page, 'b');
}

async function observeEchoStages(page) {
  await page.evaluate(trackPackets => {
    const row = document.querySelector('.xterm-rows > div');
    const listeners = new AbortController();
    let sample;
    let startedAt;
    let tail;
    document.addEventListener('keydown', event => {
      if (event.key !== 'a' && event.key !== 'b') return;
      startedAt = performance.now();
      sample = { key: event.key };
      tail = '';
    }, { capture: true, signal: listeners.signal });
    const observer = new MutationObserver(() => {
      if (sample && sample.keyToDomMs === undefined && row.textContent.trim() === `span_echo_${sample.key}`) {
        sample.keyToDomMs = performance.now() - startedAt;
      }
    });
    observer.observe(row, { childList: true });
    // Linux PTYs preserve the fixture's bytes. ConPTY can emit screen diffs instead of the complete text.
    const unsubscribe = trackPackets ? window.span.onEvent(packet => {
      if (!sample || sample.keyToPacketMs !== undefined || packet.event !== 'terminal') return;
      const marker = `span_echo_${sample.key}`;
      const text = tail + atob(packet.data);
      if (text.includes(marker)) sample.keyToPacketMs = performance.now() - startedAt;
      tail = text.slice(-(marker.length - 1));
    }) : undefined;
    window.spanTerminalStages = {
      sample: () => sample,
      stop() {
        observer.disconnect();
        unsubscribe?.();
        listeners.abort();
      },
    };
  }, linux);
}

async function terminalPalette(page, screenshot, variant) {
  await page.keyboard.press('p');
  await page.locator('.xterm-rows').getByText('REVERSE', { exact: true }).waitFor();
  await page.screenshot({ path: screenshot.replace(/-end\.png$/, '-palette.png'), timeout: interactionTimeoutMs });
  const samples = await page.locator('.xterm-rows').evaluate((rows, labels) => {
    const defaultBackground = getComputedStyle(rows.closest('.xterm-scrollable-element')).backgroundColor;
    const spans = [...rows.querySelectorAll('div > span')];
    return labels.map(label => {
      const span = spans.find(item => item.textContent.trim() === label);
      if (!span) throw Error(`No terminal color sample for ${label}`);
      const style = getComputedStyle(span);
      const background = style.backgroundColor === 'rgba(0, 0, 0, 0)' ? defaultBackground : style.backgroundColor;
      return { label, foreground: style.color, background };
    });
  }, ['ERROR', 'WARN', 'READY', 'INFO', 'NOTE', 'TRACE', 'RGB', 'REVERSE']);
  const luminance = color => color.match(/\d+/g).slice(0, 3).map(value => {
    const srgb = Number(value) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  }).reduce((total, value, channel) => total + value * [0.2126, 0.7152, 0.0722][channel], 0);
  for (const sample of samples) {
    const [dark, light] = [luminance(sample.foreground), luminance(sample.background)].sort((a, b) => a - b);
    sample.contrast = (light + 0.05) / (dark + 0.05);
    if (variant === 'candidate') assert.ok(sample.contrast >= 4.5, `${sample.label}: ${JSON.stringify(sample)}`);
  }
  assert.notEqual(samples.at(-1).background, samples[0].background, 'Reverse video must paint a distinct background');
  return samples;
}

async function terminalInteraction(app, page, screenshot, variant, recordEcho) {
  const script = fileURLToPath(new URL('./terminal-echo.cjs', import.meta.url));
  await terminalLine(page, `"${process.execPath}" "${script}"`, 'span_echo_ready');
  const rows = page.locator('.xterm-rows');
  const ready = await rows.locator(':scope > div').filter({ hasText: /^\s*span_echo_ready\s*$/ }).boundingBox();
  assert.ok(ready, 'The terminal text must be visible before selecting it');
  const x = ready.x + 12;
  const y = ready.y + ready.height / 2;
  const selection = page.locator('.xterm-selection > div').first();
  await page.mouse.dblclick(x, y);
  await selection.waitFor({ state: 'visible' });
  await page.mouse.click(x, y);
  await selection.waitFor({ state: 'detached' });
  await settle(page);
  const emptyClickUpdates = await countTerminalRowUpdates(rows, async () => {
    await page.mouse.click(x, y);
    await settle(page);
  });
  const selectionMessage = `${variant} repeated empty terminal selection updated ${emptyClickUpdates} rows`;
  if (variant === 'candidate') assert.equal(emptyClickUpdates, 0, selectionMessage);
  else assert.ok(emptyClickUpdates > 0, selectionMessage);
  console.log(selectionMessage);
  console.log('The raw terminal fixture is ready. Capturing reference pixels.');
  await prepareEchoFrames(app, page);
  await observeEchoStages(page);
  console.log('The frame observer matched both reference keys. Measuring idle and streaming echo.');
  const idle = [];
  for (const key of 'abababab') {
    await delay(165);
    idle.push(await echoSample(app, page, key));
  }
  await page.keyboard.press('g');
  await page.waitForFunction(() => document.querySelector('.xterm-rows').innerText.includes('span_interaction_3'),
    null, { timeout: interactionTimeoutMs });
  const streaming = [];
  for (const key of 'ab'.repeat(12)) {
    await delay(150 + streaming.length % 5 * 19);
    streaming.push(await echoSample(app, page, key));
  }
  await page.evaluate(() => window.spanTerminalStages.stop());
  const frames = await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.endFrameSubscription();
    return globalThis.spanTerminalEcho.frames;
  });
  assert.ok(frames >= idle.length + streaming.length + 2);
  await recordEcho({ idle, streaming, frames });
  assert.match(await page.locator('.xterm-rows').innerText(), /span_interaction_\d+/);
  const palette = await terminalPalette(page, screenshot, variant);
  await page.keyboard.press(linux ? 'q' : 'f');
  console.log('The echo samples reached matching frames. Checking the final terminal output and reopening.');
  await page.waitForFunction(() => [...document.querySelectorAll('.xterm-rows > div')].some(row => {
    if (row.textContent.trim() !== '绘_echo_final') return false;
    return [...row.querySelectorAll('.xterm-fg-2')].map(span => span.textContent).join('').trim() === '绘_echo_final';
  }), null, { timeout: interactionTimeoutMs });
  if (linux) {
    await terminalLine(page, 'exit', '[终端已退出]');
    assert.match(await page.locator('.xterm-rows').innerText(), /绘_echo_final[\s\S]*\[终端已退出\]/);
  }
  await page.screenshot({ path: screenshot, timeout: interactionTimeoutMs });
  if (!linux) await page.keyboard.press('q');
  await page.getByRole('button', { name: '关闭终端' }).click();
  await page.locator('.terminal-canvas').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: '切换终端' }).click();
  await terminalLine(page, linux ? `printf '%s_%s\\n' span_echo reopened` : 'echo span_echo_reopened', 'span_echo_reopened');
  assert.doesNotMatch(await page.locator('.xterm-rows').innerText(), /绘_echo_final/);
  return palette;
}

async function countTerminalRowUpdates(rows, action) {
  const stop = await rows.evaluateHandle(container => {
    let rowUpdates = 0;
    const observe = records => {
      for (const record of records) if (record.target.parentElement === container) rowUpdates++;
    };
    const observer = new MutationObserver(observe);
    observer.observe(container, { childList: true, subtree: true });
    return () => {
      observe(observer.takeRecords());
      observer.disconnect();
      return rowUpdates;
    };
  });
  let rowUpdates;
  try {
    await action();
  } finally {
    rowUpdates = await stop.evaluate(finish => finish());
    await stop.dispose();
  }
  return rowUpdates;
}

async function output(page) {
  const command = linux
    ? `n=1; while [ "$n" -le 120 ]; do printf 'span-resource-%03d\\n' "$n"; n=$((n+1)); sleep .045; done; printf '%s_%s\\n' resources done`
    : `powershell -NoLogo -NoProfile -Command "for ($i=1; $i -le 120; $i++) { [Console]::WriteLine(('span-resource-' + $i)); Start-Sleep -Milliseconds 45 }; [Console]::WriteLine(('resources_'+'done'))"`;
  const rows = page.locator('.xterm-rows');
  // xterm's visual rows ignore pointer events. The screen handles selection.
  await page.locator('.xterm-screen').click({ position: { x: 12, y: 5 } });
  await settle(page);
  const rowUpdates = await countTerminalRowUpdates(rows, async () => {
    await terminalLine(page, command, 'resources_done');
    assert.match(await rows.innerText(), /span-resource-120/);
  });
  assert.ok(rowUpdates > 0, 'The terminal row observer must see the streamed output');
  console.log(`Terminal row updates across 120 output lines: ${rowUpdates}`);
  return { outputLines: 120, rowUpdates };
}

async function observeTerminalReveal(app, area) {
  await app.evaluate(async ({ BrowserWindow }, area) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const image = await Promise.race([contents.capturePage(), new Promise(resolve => setTimeout(resolve, 4000))]);
    if (!image) throw Error('The covered terminal reference frame was not captured');
    const covered = image.crop(area);
    const state = { covered, frames: [], notifications: 0 };
    globalThis.spanTerminalReveal = state;
    contents.beginFrameSubscription(false, image => {
      const at = performance.timeOrigin + performance.now();
      state.notifications++;
      state.frames.push({ at, image: image.crop(area) });
      if (state.frames.length > 24) state.frames.shift();
    });
  }, area);
  return async ({ clickAt, closedAt, outputAt, marker }) => app.evaluate(async ({ BrowserWindow }, stage) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    contents.endFrameSubscription();
    const { covered, frames, notifications } = globalThis.spanTerminalReveal;
    delete globalThis.spanTerminalReveal;
    const image = await Promise.race([contents.capturePage(), new Promise(resolve => setTimeout(resolve, 4000))]);
    if (!image) throw Error('The revealed terminal reference frame was not captured');
    const revealed = image.crop(stage.area).toBitmap();
    const rowPixels = image => image.crop(stage.marker).toBitmap();
    if (!revealed.length || revealed.equals(rowPixels(covered))) throw Error('The output row must change when the preview closes');
    const visible = frames.find(frame => frame.at >= stage.clickAt && rowPixels(frame.image).equals(revealed));
    return { clickToCloseMs: stage.closedAt - stage.clickAt, clickToDomMs: stage.outputAt - stage.clickAt,
      clickToFrameMs: visible ? visible.at - stage.clickAt : null, notifications, retainedFrames: frames.length };
  }, { area: { ...marker, x: area.x + marker.x, y: area.y + marker.y }, marker, clickAt, closedAt, outputAt });
}

async function hiddenOutput(app, page, { profile, capture, variant, saveImage, workload }) {
  const minimized = workload === 'minimized';
  const collapsed = workload === 'collapsed';
  const coveredByPreview = workload === 'covered';
  const script = fileURLToPath(new URL('./terminal-covered-output.cjs', import.meta.url));
  const gate = join(profile, 'begin-terminal-output');
  await terminalLine(page, `"${process.execPath}" "${script}" "${gate}"${collapsed ? ' --bulk' : ''}`, 'span_covered_ready');
  const toggleTerminal = page.getByRole('button', { name: '切换终端' });
  const screen = page.locator('.terminal-canvas .xterm-screen');
  const readyRow = page.locator('.xterm-rows > div', { hasText: 'span_covered_ready' });
  const dimensions = () => screen.evaluate(element => [element.offsetWidth, element.offsetHeight]);
  const beforeCover = await dimensions();
  const area = coveredByPreview && await screen.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return { x: Math.ceil(bounds.left), y: Math.ceil(bounds.top), width: 146, height: Math.floor(bounds.height) - 1 };
  });
  const readme = page.getByRole('button', { name: 'README.md' });
  const preview = page.getByRole('complementary', { name: '文件预览' });
  const waitForPreview = () => preview.getByText('Span 工作台预览', { exact: true }).waitFor();
  const closePreview = () => preview.getByRole('button', { name: '关闭预览' }).click();
  const checkCover = async () => {
    await page.waitForFunction(({ x, y }) => Boolean(document.elementFromPoint(x + 8, y + 8)?.closest('#file-preview')), area);
    if (variant !== 'candidate') return;
    assert.deepEqual(await screen.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return [Math.ceil(bounds.left), Math.ceil(bounds.top)];
    }), [area.x, area.y], 'The preview covers the terminal in its normal painting position');
  };
  const waitForOutput = () => page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('.xterm-rows > div')];
    const last = rows.findIndex(row => row.textContent.trim() === 'span_hidden_080');
    const done = rows.findIndex(row => row.querySelector('.xterm-fg-2')?.textContent.trim() === 'span_covered_done');
    return last >= 0 && done > last;
  });
  const observation = await screen.evaluateHandle(element => {
    let windowHidden;
    let batches = 0;
    let tail = '';
    let packets = 0;
    let bytes = 0;
    let received = false;
    const generations = new Set();
    const stopWindow = window.span.onWindowHidden(hidden => { windowHidden = hidden; });
    const observer = new MutationObserver(() => { batches++; });
    const rows = element.querySelector('.xterm-rows');
    let reveal;
    let revealObserver;
    const input = new AbortController();
    const finishedRow = () => [...rows.children].find(row =>
      row.querySelector('.xterm-fg-2')?.textContent.trim() === 'span_covered_done');
    const unsubscribe = window.span.onEvent(packet => {
      if (packet.event !== 'terminal') return;
      generations.add(packet.generation);
      packets++;
      const decoded = atob(packet.data);
      bytes += decoded.length;
      const text = tail + decoded;
      received ||= text.includes('span_covered_done');
      tail = text.slice(-32);
    });
    return {
      get windowHidden() { return windowHidden; },
      get received() { return received; },
      begin() { observer.observe(rows, { childList: true, subtree: true, characterData: true }); },
      finish() { observer.disconnect(); return { batches, packets, bytes, generations: generations.size }; },
      armReveal() {
        const preview = document.getElementById('file-preview');
        const button = preview.querySelector('.preview-close');
        const record = () => {
          if (!reveal) return;
          const at = performance.timeOrigin + performance.now();
          if (!preview.isConnected) reveal.closedAt ??= at;
          if (finishedRow()) reveal.outputAt ??= at;
        };
        revealObserver = new MutationObserver(record);
        revealObserver.observe(preview.parentElement, { childList: true });
        revealObserver.observe(rows, { childList: true, subtree: true, characterData: true });
        button.addEventListener('click', event => {
          if (!event.isTrusted) return;
          reveal = { clickAt: performance.timeOrigin + event.timeStamp };
          record();
        }, { once: true, signal: input.signal });
      },
      readReveal(area) {
        const rect = finishedRow().getBoundingClientRect();
        return { ...reveal, marker: { x: Math.ceil(rect.left) - area.x, y: Math.ceil(rect.top) - area.y,
          width: 130, height: Math.floor(rect.height) - 1 } };
      },
      stop() {
        stopWindow();
        unsubscribe();
        revealObserver?.disconnect();
        input.abort();
      },
    };
  });
  try {
    if (minimized) {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
      await page.waitForFunction(state => state.windowHidden === true, observation, { polling: 50 });
      assert.ok(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized()));
    } else if (collapsed) {
      await toggleTerminal.click();
      await screen.waitFor({ state: 'hidden' });
      assert.equal(await screen.count(), 1);
    } else {
      await page.getByRole('button', { name: '文件', exact: true }).click();
      await readme.click();
      await waitForPreview();
      await checkCover();
    }
    if (!collapsed) assert.deepEqual(await dimensions(), beforeCover);
    await observation.evaluate(state => state.begin());
    const before = await capture();
    await writeFile(gate, '');
    await page.waitForFunction(state => state.received, observation, { polling: 50, timeout: 12_000 });
    await delay(250);
    const covered = await capture();
    const events = await observation.evaluate(state => state.finish());
    assert.ok(events.packets > 0);
    assert.equal(events.generations, 1);
    if (collapsed) assert.ok(events.bytes > 256 * 1024, 'The hidden stream exceeded the PTY window and kept receiving data');
    if (!minimized || variant === 'candidate') {
      assert.equal(events.batches, 0);
      assert.equal(await readyRow.count(), 1, 'The hidden terminal keeps its previous DOM until reveal');
    }
    let readReveal;
    if (coveredByPreview) {
      readReveal = await observeTerminalReveal(app, area);
      await observation.evaluate(state => state.armReveal());
    }
    const revealStarted = performance.timeOrigin + performance.now();
    if (minimized) {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].restore());
      await page.waitForFunction(state => state.windowHidden === false, observation, { polling: 50 });
    } else if (collapsed) await toggleTerminal.click();
    else await closePreview();
    await waitForOutput();
    const assertionAt = performance.timeOrigin + performance.now();
    const revealDomMs = assertionAt - revealStarted;
    assert.deepEqual(await dimensions(), beforeCover);
    let revealStages;
    if (readReveal) {
      const stage = await observation.evaluate((state, area) => state.readReveal(area), area);
      assert.ok(stage.clickAt <= stage.closedAt && stage.clickAt <= stage.outputAt, JSON.stringify(stage));
      assert.ok(stage.marker.x >= 0 && stage.marker.x + stage.marker.width <= area.width &&
        stage.marker.y >= 0 && stage.marker.y + stage.marker.height <= area.height, JSON.stringify({ area, stage }));
      await settle(page);
      revealStages = { dispatchToClickMs: stage.clickAt - revealStarted, ...await readReveal(stage),
        domToAssertionMs: assertionAt - stage.outputAt };
      assert.ok(revealStages.notifications > 0, 'The frame observer must receive a notification as the preview closes');
      console.log(`${variant} terminal reveal: ${JSON.stringify(revealStages)}`);
    }
    const restored = collapsed ? 'reopened' : minimized ? 'restored' : 'revealed';
    if (saveImage) await page.screenshot({ path: reportPath.replace(/\.json$/, `-${variant}-terminal-${restored}.png`) });
    let resizeWhileCovered;
    if (coveredByPreview && variant === 'candidate') {
      await readme.click();
      await waitForPreview();
      await checkCover();
      const windowWidths = [770, 740];
      for (const width of windowWidths) {
        await resize(app, page, [width, initialSize[1]]);
        await settle(page);
        assert.ok(await preview.isVisible());
        assert.deepEqual(await dimensions(), beforeCover, 'Resizing under the preview must preserve the painted grid');
      }
      await closePreview();
      const expectedWidth = beforeCover[0] - (coveredSize[0] - windowWidths.at(-1));
      await page.waitForFunction(width => document.querySelector('.terminal-canvas .xterm-screen').offsetWidth <= width,
        expectedWidth + 16);
      await waitForOutput();
      const revealedGrid = await dimensions();
      assert.ok(Math.abs(revealedGrid[0] - expectedWidth) <= 16,
        `The revealed grid should match the narrower terminal: ${revealedGrid[0]} vs ${expectedWidth} pixels.`);
      resizeWhileCovered = { windowWidths, originalGrid: beforeCover, revealedGrid };
    }
    await terminalLine(page, linux ? `printf '%s_%s\\n' span_covered still_open` : 'echo span_covered_still_open', 'span_covered_still_open');
    assert.equal(await observation.evaluate(state => state.finish().generations), 1);
    return { variant, events, before, covered, revealDomMs, revealStages, resizeWhileCovered };
  } finally {
    await observation.evaluate(state => state.stop());
    await observation.dispose();
  }
}

async function scroll(page) {
  const timeline = page.getByTestId('transcript');
  await timeline.hover({ position: { x: 24, y: 80 } });
  const offsets = [];
  for (let index = 0; index < 36; index++) {
    await page.mouse.wheel(0, index % 12 < 6 ? -176 : 176);
    await delay(60);
    if (index % 6 === 5) offsets.push(await timeline.evaluate(element => element.scrollTop));
  }
  assert.ok(Math.max(...offsets) - Math.min(...offsets) >= 500, `The transcript did not scroll through history: ${offsets}`);
  return { wheelSteps: 36, offsets };
}

async function watchTerminalFit(page) {
  return page.evaluateHandle(() => {
    const observe = ResizeObserver.prototype.observe;
    const subscriptions = [];
    ResizeObserver.prototype.observe = function (element, options) {
      if (element.classList.contains('terminal-canvas')) subscriptions.push({ observer: this, element, options });
      return observe.call(this, element, options);
    };
    return {
      restore() {
        ResizeObserver.prototype.observe = observe;
        return subscriptions.length;
      },
      pause() {
        for (const { observer, element } of subscriptions) observer.unobserve(element);
      },
      resume() {
        for (const { observer, element, options } of subscriptions) observe.call(observer, element, options);
      },
    };
  });
}

async function reflow(page, app, screenshot, capture, terminalFit) {
  const column = page.locator('.timeline .reading-column');
  const screen = page.locator('.terminal-canvas .xterm-screen');
  const observation = await screen.evaluateHandle((element, staticGrid) => {
    const samples = [];
    let resizedAt;
    let sequence = 0;
    let { width, height } = element.getBoundingClientRect();
    const remember = () => {
      sequence++;
      resizedAt = performance.now();
    };
    const observer = new ResizeObserver(([{ contentRect }]) => {
      if (contentRect.width === width && (!staticGrid || contentRect.height === height)) return;
      ({ width, height } = contentRect);
      if (resizedAt === undefined) return;
      samples.push({ sequence, windowWidth: innerWidth, windowHeight: innerHeight, gridWidth: width,
        gridHeight: height, viewportToGridMs: performance.now() - resizedAt });
    });
    window.addEventListener('resize', remember);
    observer.observe(element);
    return { samples, stop() { observer.disconnect(); window.removeEventListener('resize', remember); } };
  }, Boolean(terminalFit));
  const scenes = {};
  try {
    for (const [name, large, small] of [
      ['rewrap', initialSize, [740, initialSize[1]]],
      ['centered', [1240, 840], [1158, 748]],
    ]) {
      // xterm's cell size derives from a rounded canvas width. Enter the large
      // endpoint from the same width used during the measured passes.
      await resize(app, page, small);
      await settle(page);
      await resize(app, page, large);
      await settle(page);
      // Compare the same starting grid and dock layout. Suspend only future fits
      // in the control scene, with the terminal and the PTY still running.
      await terminalFit?.evaluate(fit => fit.pause());
      const before = await capture(`${name}-before`);
      const start = await column.boundingBox();
      const initialGrid = await screen.evaluate(element => element.offsetWidth);
      let precedingGrid = initialGrid;
      await observation.evaluate(probe => { probe.samples.length = 0; });
      const startedAt = performance.now();
      for (let index = 0; index < 16; index++) {
        await resize(app, page, index % 2 === 0 ? small : large);
        const grid = await page.waitForFunction(({ before, fits }) => {
          const width = document.querySelector('.terminal-canvas .xterm-screen').offsetWidth;
          return (width !== before) === fits;
        }, { before: precedingGrid, fits: !terminalFit });
        await grid.dispose();
        await settle(page);
        precedingGrid = await screen.evaluate(element => element.offsetWidth);
        if (index === 0) {
          const next = await column.boundingBox();
          if (name === 'rewrap') assert.ok(start.width - next.width >= 80);
          else {
            assert.ok(Math.abs(start.width - next.width) <= 2, 'Wide windows retain the reading width.');
            assert.ok(start.x - next.x >= 20, 'The reading column moves as the window narrows.');
          }
        }
      }
      const activeMs = Math.round(performance.now() - startedAt);
      assert.equal(precedingGrid, initialGrid);
      assert.ok(Math.abs(start.width - (await column.boundingBox()).width) <= 2);
      const samples = await observation.evaluate(probe => probe.samples);
      const lastByResize = new Map(samples.map(sample => [sample.sequence, sample]));
      if (terminalFit) assert.equal(samples.length, 0, 'The control dock must keep the initial terminal grid.');
      else assert.ok(lastByResize.size >= 14, 'Observe both the window size and the terminal grid at most target widths.');
      const ordered = [...lastByResize.values()].map(sample => sample.viewportToGridMs).sort((a, b) => a - b);
      scenes[name] = { large, small, widthChanges: 16, activeMs, initialGrid, extraGridUpdates: samples.length - lastByResize.size,
        samples, viewportToGridP95Ms: terminalFit ? null : ordered[Math.ceil(ordered.length * 0.95) - 1],
        before, after: await capture(`${name}-after`) };
      await terminalFit?.evaluate(fit => fit.resume());
    }
  } finally {
    await observation.evaluate(probe => probe.stop());
    await observation.dispose();
  }
  await resize(app, page, initialSize);
  await settle(page);
  if (screenshot) {
    const script = fileURLToPath(new URL('./terminal-echo.cjs', import.meta.url));
    await terminalLine(page, `"${process.execPath}" "${script}"`, 'span_echo_ready');
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setPosition(20, 20);
      window.focus();
    });
    await page.keyboard.press('g');
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('span_interaction_'));
    await Promise.all([
      dragWindowEdge(app, -140),
      page.waitForFunction(width => innerWidth < width, initialSize[0]).then(handle => {
        void handle.dispose();
        return page.keyboard.press('a');
      }),
    ]);
    await page.waitForFunction(() => document.querySelector('.xterm-rows > div').textContent.trim() === 'span_echo_a'
      && innerWidth <= 744);
    assert.ok(await screen.evaluate(element => element.offsetWidth < element.closest('.terminal-canvas').offsetWidth));
    await page.keyboard.press('f');
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.xterm-rows > div')].at(-1)?.textContent.trim() === '绘_echo_final');
    await settle(page);
    await captureWindowDesktop(app, screenshot);
    await resize(app, page, [740, initialSize[1]]);
    await page.keyboard.press('p');
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('REVERSE'));
    await settle(page);
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-reference.png'), animations: 'disabled' });
    await page.keyboard.press('q');
  }
  return scenes;
}

async function directoryList(app, page, capture, variant, screenshot) {
  const list = page.locator('.file-list');
  const count = 2000;
  const quota = page.getByRole('button', { name: /^(订阅|账号)额度$/ });
  // The demo quota read shares the IPC channel with the one-shot file reply.
  if (await quota.count()) await quota.getByText(/%$/).waitFor({ state: 'attached' });
  await app.evaluate(({ BrowserWindow }, count) => {
    const { ipc } = BrowserWindow.getAllWindows()[0].webContents;
    let release;
    let receive;
    globalThis.spanDirectoryRequested = new Promise(resolve => { receive = resolve; });
    const result = new Promise(resolve => { release = resolve; });
    const items = Array.from({ length: count }, (_, index) => ({
      name: `验收-${String(index).padStart(4, '0')} · 工作区目录复核记录.txt`, directory: false,
    }));
    globalThis.spanReleaseDirectory = () => {
      const at = performance.timeOrigin + performance.now();
      release(items);
      return at;
    };
    ipc.handleOnce('span:request', (_event, method, params) => {
      if (method !== 'files.list' || params?.path !== '') throw Error('Expected the workspace file list');
      receive(true);
      return result;
    });
  }, count);
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await list.waitFor({ state: 'attached' });
  const requested = await app.evaluate(() => Promise.race([
    globalThis.spanDirectoryRequested,
    new Promise(resolve => setTimeout(resolve, 5000).unref()),
  ]));
  assert.ok(requested, 'Observe the directory request before delivering the list.');
  await settle(page);
  const beforeWorkload = await capture();
  const firstRow = await list.evaluateHandle(element => {
    const committed = new Promise(resolve => {
      const observer = new MutationObserver(() => {
        if (!element.querySelector('button')) return;
        observer.disconnect();
        resolve(performance.timeOrigin + performance.now());
      });
      observer.observe(element, { childList: true, subtree: true });
    });
    return { committed };
  });
  const startedAt = await app.evaluate(() => globalThis.spanReleaseDirectory());
  await list.getByRole('button', { name: /^验收-0000 / }).waitFor({ timeout: 10_000 });
  const mounted = await firstRow.evaluate(probe => probe.committed);
  await firstRow.dispose();
  await settle(page);
  const active = await capture();
  const events = await list.evaluate(element => ({
    mountedButtons: element.querySelectorAll('button').length, viewportHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  assert.equal(events.scrollHeight, count * 32);
  if (variant === 'candidate') assert.ok(events.mountedButtons <= Math.ceil(events.viewportHeight / 32) + 16);
  else assert.equal(events.mountedButtons, count);
  const activeMs = Math.round(mounted - startedAt);
  if (screenshot) await page.screenshot({ path: screenshot });
  await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await list.getByRole('button', { name: /^验收-1999 / }).waitFor();
  await page.getByRole('button', { name: '会话', exact: true }).click();
  await list.waitFor({ state: 'detached' });
  await settle(page);
  const closed = await capture();
  await delay(2000);
  const settled = await capture();
  return { activeMs, events: { ...events, entries: count }, beforeOpen: beforeWorkload, beforeWorkload, active, closed, settled };
}

async function sampledAllocations(cdp) {
  const { profile } = await cdp.send('HeapProfiler.stopSampling');
  const bytes = profile.samples.reduce((sum, sample) => sum + sample.size, 0);
  assert.ok(bytes > 0, 'Sample allocations during history navigation.');
  return bytes;
}

async function revisitMarkdown(page, cdp, capture, screenshot) {
  const timeline = page.getByTestId('transcript');
  const hop = end => timeline.evaluate(async (element, end) => {
    const title = number => `第 ${number} 项 · 工作区报告`;
    const expected = title(end ? 160 : 141);
    const leaving = title(end ? 141 : 160);
    let domMs;
    const started = performance.now();
    const observer = new MutationObserver(() => {
      const headings = Array.from(element.querySelectorAll('h2'), heading => heading.textContent);
      if (headings.includes(expected) && !headings.includes(leaving)) domMs ??= performance.now() - started;
    });
    observer.observe(element, { childList: true, subtree: true });
    try {
      element.scrollTop = end ? element.scrollHeight : 0;
      for (let frame = 0; frame < 90 && domMs === undefined; frame++) await new Promise(requestAnimationFrame);
      if (domMs === undefined) throw new Error(`Long reply did not remount: ${expected}`);
      await new Promise(requestAnimationFrame);
      return { domMs, mountedRows: element.querySelectorAll('.message').length,
        edgeDistance: end ? element.scrollHeight - element.clientHeight - element.scrollTop : element.scrollTop };
    } finally {
      observer.disconnect();
    }
  }, end);
  // Warm both regions, then observe virtual rows actually leave and re-enter the DOM.
  await hop(false);
  await hop(true);
  await cdp.send('HeapProfiler.collectGarbage');
  const beforeWorkload = await capture();
  await cdp.send('HeapProfiler.startSampling', allocationSampling);
  const started = performance.now();
  const hops = [];
  for (let step = 0; step < 20; step++) hops.push(await hop(step % 2 === 1));
  const activeMs = Math.round(performance.now() - started);
  const sampledAllocatedBytes = await sampledAllocations(cdp);
  const active = await capture();
  assert.ok(hops.every(sample => Math.abs(sample.edgeDistance) <= 2 && sample.mountedRows < 20), JSON.stringify(hops));

  const reply = timeline.locator('.agent-reply .prose').filter({ hasText: '报告结尾 160。' });
  assert.equal(await reply.locator('table tr').count(), 3);
  assert.equal(await reply.locator('ul ul li').first().textContent(), '保留原始层次');
  const link = reply.getByRole('link', { name: '验收链接', exact: true });
  assert.equal(await link.getAttribute('href'), 'https://example.test/report');
  if (screenshot) await page.screenshot({ path: screenshot });
  await link.evaluate(element => element.ownerDocument.getSelection().selectAllChildren(element));
  assert.equal(await page.evaluate(() => getSelection().toString()), '验收链接');
  await page.getByRole('button', { name: /^新会话/ }).click();
  await page.getByRole('heading', { name: '开始新会话' }).waitFor();
  const closed = await capture();
  await delay(2000);
  const settled = await capture();
  await cdp.send('HeapProfiler.collectGarbage');
  const diagnosticGc = await capture();
  return { activeMs, sampledAllocatedBytes, events: { hops }, beforeOpen: beforeWorkload,
    beforeWorkload, active, closed, settled, diagnosticGc };
}

const exercise = { output, scroll, reflow, 'reflow-static-grid': reflow };

async function snapshot(app, page, cdp, pid) {
  const [dom, heap, performance, scene, native] = await Promise.all([
    cdp.send('Memory.getDOMCounters'), cdp.send('Runtime.getHeapUsage'), cdp.send('Performance.getMetrics'),
    page.evaluate(() => {
      const timeline = document.querySelector('.timeline');
      const terminal = document.querySelector('.terminal-canvas');
      return { historyElements: timeline.querySelectorAll('*').length, terminalElements: terminal?.querySelectorAll('*').length ?? 0 };
    }),
    app.evaluate(({ app }, pid) => {
      const memory = process.platform === 'win32' ? app.getAppMetrics().find(metric => metric.pid === pid)?.memory : undefined;
      return { mainCpuMs: process.getCPUUsage().cumulativeCPUUsage * 1000, memory };
    }, pid),
  ]);
  const metrics = Object.fromEntries(performance.metrics.map(({ name, value }) => [name, value]));
  const renderer = {
    cpuMs: metrics.ProcessTime * 1000, mainThreadCpuMs: metrics.ThreadTime * 1000,
    scriptDurationMs: metrics.ScriptDuration * 1000,
    layoutDurationMs: metrics.LayoutDuration * 1000, layoutCount: metrics.LayoutCount,
    styleRecalcDurationMs: metrics.RecalcStyleDuration * 1000, styleRecalcCount: metrics.RecalcStyleCount,
  };
  if (linux) {
    const map = await readFile(`/proc/${pid}/smaps_rollup`, 'utf8');
    const kib = name => {
      const amount = map.match(new RegExp(`^${name}:\\s+(\\d+)`, 'm'))?.[1];
      return amount === undefined ? undefined : Number(amount);
    };
    Object.assign(renderer, { pssKiB: kib('Pss'), rssKiB: kib('Rss'), privateDirtyKiB: kib('Private_Dirty'),
      anonymousPssKiB: kib('Pss_Anon'), filePssKiB: kib('Pss_File'), sharedPssKiB: kib('Pss_Shmem') });
    assert.ok(renderer.pssKiB > 0 && renderer.rssKiB > 0 && renderer.privateDirtyKiB !== undefined);
  } else {
    assert.ok(native.memory?.workingSetSize > 0 && native.memory.privateBytes > 0);
    Object.assign(renderer, { workingSetKiB: native.memory.workingSetSize, privateKiB: native.memory.privateBytes });
  }
  return { renderer, mainCpuMs: native.mainCpuMs, dom, usedHeapBytes: heap.usedSize,
    totalHeapBytes: heap.totalSize, embedderHeapBytes: heap.embedderHeapUsedSize, backingStorageBytes: heap.backingStorageSize,
    ...scene };
}

async function measureCanvasParking(app, page, profile, variant, format, capture) {
  const workspace = join(profile, 'canvas-memory');
  const file = `canvas-memory.${format === 'code' ? 'js' : 'md'}`;
  const contents = format === 'code'
    ? Array.from({ length: 800 }, (_, index) => `const record${index + 1} = checkWorkspaceResult(workspace, ${index + 1}, true);`).join('\n')
    : Array.from({ length: 220 }, (_, index) => `## 记录 ${index + 1}\n\n- **核对文件**和窗口状态，保留交付记录。\n  - 查看[验收记录](https://example.com/check)，检查会话中的引用和文件位置。\n\n`).join('');
  await mkdir(workspace);
  await writeFile(join(workspace, file), contents);
  await app.evaluate(({ dialog }, workspace) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
  }, workspace);
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await page.getByRole('button', { name: '选择本地工作区', exact: true }).click();
  const fileButton = page.locator('.sidebar').getByRole('button', { name: file, exact: true });
  await fileButton.waitFor();
  await resize(app, page, [740, 520]);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.locator('.workspace-area[data-preview-overlay]').waitFor();

  const samplerPath = fileURLToPath(new URL('./process_tree.py', import.meta.url));
  const child = spawn('python3.9', [samplerPath, String(app.process().pid)], { stdio: ['pipe', 'pipe', 'inherit'] });
  await once(child, 'spawn');
  const exited = once(child, 'exit');
  const stream = createInterface({ input: child.stdout });
  const responses = stream[Symbol.asyncIterator]();
  async function measure(command) {
    child.stdin.write(`${command}\n`);
    const { value, done } = await responses.next();
    assert.ok(!done, `The process tree sampler exited during ${command}.`);
    return JSON.parse(value);
  }
  const record = async () => ({ tree: await measure('snapshot'), page: await capture() });
  const samplePhase = async () => {
    assert.ok((await measure('start')).started);
    await delay(2500);
    return measure('stop');
  };

  try {
    const beforeOpen = await record();
    await fileButton.press('Enter');
    const preview = page.getByRole('complementary', { name: '文件预览' });
    await preview.getByRole('button', { name: '在画布中编辑', exact: true }).press('Enter');
    await preview.getByRole('button', { name: '预览', exact: true }).press('Enter');
    if (format === 'code') await preview.getByRole('button', { name: '自动换行', exact: true }).press('Enter');
    const reader = preview.locator('.canvas-rendered');
    const block = format === 'code' ? reader.locator('[data-line="240"]:has(.hljs-keyword)')
      : reader.getByRole('heading', { name: '记录 120', exact: true });
    await block.evaluate(element => {
      const panel = element.closest('.canvas-rendered');
      panel.focus({ preventScroll: true });
      panel.scrollTop += element.getBoundingClientRect().top - panel.getBoundingClientRect().top + 2;
    });
    const reading = () => reader.evaluate(panel => ({ scrollTop: panel.scrollTop, scrollHeight: panel.scrollHeight,
      width: panel.clientWidth, elements: panel.querySelectorAll('*').length }));
    const beforeParking = await reading();
    assert.ok(beforeParking.scrollTop > 0 && beforeParking.elements > 1000);
    const frame = async () => {
      const pixels = await reader.screenshot({ animations: 'disabled', caret: 'hide', scale: 'css' });
      return createHash('sha256').update(pixels).digest('hex');
    };
    const referencePixels = await frame();
    const open = await samplePhase();
    const beforeHide = await record();
    const startedHiding = performance.now();
    await page.getByRole('button', { name: '返回会话', exact: true }).press('Enter');
    const hidden = page.locator('#file-preview[hidden] .canvas-rendered');
    await hidden.waitFor({ state: 'attached' });
    assert.equal(await hidden.evaluate(element => element.querySelectorAll('*').length), beforeParking.elements);
    await delay(Math.max(0, 6500 - (performance.now() - startedHiding)));
    const parkedElements = await hidden.evaluate(element => element.querySelectorAll('*').length);
    assert.equal(parkedElements, variant === 'candidate' ? 0 : beforeParking.elements);
    const parked = await samplePhase();
    const afterIdle = await record();
    const startingResume = performance.now();
    await page.getByRole('button', { name: '继续预览', exact: true }).press('Enter');
    await block.waitFor();
    await settle(page);
    const resumeMs = performance.now() - startingResume;
    assert.ok(await reader.evaluate(panel => panel === document.activeElement));
    assert.deepEqual(await reading(), beforeParking);
    assert.equal(await frame(), referencePixels);
    return { variant, format, contentsBytes: Buffer.byteLength(contents), parkedElements, beforeParking,
      open, parked, beforeOpen, beforeHide, afterIdle, afterResume: await record(), resumeMs, referencePixels };
  } finally {
    child.stdin.end();
    await exited;
    stream.close();
  }
}

class IncompleteMemoryTrace extends Error {
  constructor(tracePath) {
    super(`Chromium reported lost trace packets in ${tracePath}`);
    this.tracePath = tracePath;
  }
}

async function traceReflowMemory(app, page, cdp, pid, openTerminal, variant) {
  const tracePath = reportPath.replace(/\.json$/, `-${variant}-memory-trace.json`);
  const stages = [];
  const capture = async stage => {
    const { renderer, dom, usedHeapBytes, terminalElements } = await snapshot(app, page, cdp, pid);
    // The diagnostic GC happens explicitly at the end, after the normal samples.
    const { success, dumpGuid } = await cdp.send('Tracing.requestMemoryDump', {
      deterministic: false, levelOfDetail: 'detailed',
    });
    assert.ok(success && dumpGuid, `No Chromium allocator dump for ${stage}`);
    const sample = { stage, dumpGuid, renderer, dom, usedHeapBytes, terminalElements };
    stages.push(sample);
    return sample;
  };
  await cdp.send('Tracing.start', {
    transferMode: 'ReturnAsStream',
    streamFormat: 'json',
    // Each detailed dump captures the whole browser. Use Chromium's default trace buffer.
    traceConfig: { includedCategories: ['disabled-by-default-memory-infra'],
      memoryDumpConfig: { triggers: [] } },
  });
  let sizes;
  let trace;
  let dataLossOccurred;
  try {
    await capture('before-terminal');
    const fit = variant === 'fixed-grid' ? await watchTerminalFit(page) : undefined;
    await openTerminal();
    await terminalLine(page, "printf '%s_%s\\n' resources ready", 'resources_ready');
    if (fit) assert.equal(await fit.evaluate(observer => observer.restore()), 1);
    await settle(page);
    await capture('open-idle');
    sizes = await reflow(page, app, undefined, capture, fit);
    await fit?.dispose();
    await page.getByRole('button', { name: '关闭终端' }).click();
    await page.locator('.terminal-canvas').waitFor({ state: 'detached' });
    await settle(page);
    assert.equal((await capture('closed')).terminalElements, 0);
    await delay(2000);
    await capture('closed-after-2-seconds');
    await cdp.send('HeapProfiler.collectGarbage');
    await capture('after-diagnostic-gc');
  } finally {
    const complete = once(cdp, 'Tracing.tracingComplete', { signal: AbortSignal.timeout(15_000) });
    const [, [completion]] = await Promise.all([cdp.send('Tracing.end'), complete]);
    const { stream } = completion;
    dataLossOccurred = completion.dataLossOccurred;
    if (stream) {
      const chunks = [];
      try {
        let end;
        do {
          const { data, base64Encoded, eof } = await cdp.send('IO.read', { handle: stream, size: 256 * 1024 });
          chunks.push(Buffer.from(data, base64Encoded ? 'base64' : 'utf8'));
          end = eof;
        } while (!end);
      } finally {
        await cdp.send('IO.close', { handle: stream });
      }
      trace = Buffer.concat(chunks);
      await writeFile(tracePath, trace);
    }
    console.log(JSON.stringify({ memoryTrace: variant, stages: stages.map(sample => sample.stage),
      bytes: trace?.length ?? 0, dataLossOccurred }));
  }
  assert.ok(trace?.length, 'Chromium returned a memory trace stream.');
  if (dataLossOccurred === true) throw new IncompleteMemoryTrace(tracePath);
  assert.equal(dataLossOccurred, false, 'Chromium reported whether trace data was lost.');
  const dumps = JSON.parse(trace).traceEvents.filter(event =>
    event.pid === pid && Object.keys(event.args?.dumps?.allocators ?? {}).length > 0)
    .sort((a, b) => a.ts - b.ts);
  assert.equal(dumps.length, stages.length, 'Each sampled stage includes an allocator dump for the workbench renderer.');
  for (const [index, dump] of dumps.entries()) {
    // JSON export may assign its own trace IDs. Match the explicitly requested dumps by time.
    stages[index].traceEvent = { id: dump.id, timestampUs: dump.ts };
  }
  return { variant, rendererPid: pid, tracePath, sizes, stages };
}

async function trial(workload, variant, executable, recordEcho, saveImage) {
  const profile = await mkdtemp(join(tmpdir(), 'span-resource-'));
  let app;
  let interactionWatchdog;
  try {
    app = await electron.launch({ executablePath: executable,
      args: ['--demo', '--force-device-scale-factor=1', '--disable-gpu', '--terminal-renderer=dom',
        ...(linux ? ['--no-sandbox', '--disable-webgl'] : [])],
      env: { ...process.env, SPAN_PREVIEW_PROFILE: profile,
        ...(workload === 'revisit' && { SPAN_PREVIEW_MARKDOWN_REVISIT: '1' }) },
    });
    if (workload === 'interaction') {
      interactionWatchdog = setTimeout(() => {
        console.error(`${variant} terminal interaction did not finish within 45s`);
        app.process().kill();
        process.exit(1);
      }, 45_000);
    }
    const page = await app.firstWindow();
    if (workload === 'interaction') page.setDefaultTimeout(interactionTimeoutMs);
    await resize(app, page, workload === 'covered' ? coveredSize : initialSize);
    const tail = page.getByTestId('transcript').getByText('第 160 项', { exact: false });
    await tail.waitFor();
    const openTerminal = () => page.getByRole('button', { name: '切换终端' }).click();
    if (workload === 'interaction') {
      await openTerminal();
      const screenshot = reportPath.replace(/\.json$/, `-${variant}-terminal-end.png`);
      try {
        return await terminalInteraction(app, page, screenshot, variant, recordEcho);
      } catch (error) {
        console.error(`${variant} terminal interaction failed`, error);
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.endFrameSubscription())
          .catch(() => {});
        await page.screenshot({ path: screenshot, timeout: interactionTimeoutMs }).catch(() => {});
        throw error;
      }
    }
    const [pid, cdp] = await Promise.all([
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getOSProcessId()),
      page.context().newCDPSession(page),
    ]);
    await cdp.send('Performance.enable');
    if (workload === 'reflow-memory') return await traceReflowMemory(app, page, cdp, pid, openTerminal, variant);
    const capture = () => snapshot(app, page, cdp, pid);
    if (workload.startsWith('canvas-')) return await measureCanvasParking(app, page, profile, variant, workload.slice(7), capture);
    if (workload === 'files') {
      const screenshot = saveImage ? reportPath.replace(/\.json$/, `-${variant}-directory.png`) : undefined;
      const sample = await directoryList(app, page, capture, variant, screenshot);
      await cdp.send('HeapProfiler.collectGarbage');
      return { workload, variant, ...sample, diagnosticGc: await capture() };
    }
    if (workload === 'revisit') {
      const screenshot = saveImage ? reportPath.replace(/\.json$/, `-${variant}-markdown-end.png`) : undefined;
      return { workload, variant, ...await revisitMarkdown(page, cdp, capture, screenshot) };
    }
    const beforeOpen = await capture();
    const terminalFit = workload === 'reflow-static-grid' ? await watchTerminalFit(page) : undefined;
    await openTerminal();
    if (workload === 'covered' || workload === 'minimized' || workload === 'collapsed') {
      return await hiddenOutput(app, page, { profile, capture, variant, saveImage, workload });
    }
    await terminalLine(page, linux ? `printf '%s_%s\\n' resources ready` : 'echo resources_ready', 'resources_ready');
    if (terminalFit) {
      assert.equal(await terminalFit.evaluate(fit => fit.restore()), 1,
        'The control identifies one terminal-host resize subscription.');
    }
    await settle(page);
    const beforeWorkload = await capture();
    assert.ok(beforeWorkload.terminalElements > 0);
    const sampleAllocations = workload === 'scroll' && Boolean(markdownBaseline);
    if (sampleAllocations) await cdp.send('HeapProfiler.startSampling', allocationSampling);
    const startedAt = performance.now();
    const screenshot = workload === 'reflow' && saveImage
      ? reportPath.replace(/\.json$/, `-${variant}-terminal-reflow.png`) : undefined;
    const events = await exercise[workload]?.(page, app, screenshot, capture, terminalFit) ?? {};
    await terminalFit?.dispose();
    await delay(Math.max(0, activeWindowMs - (performance.now() - startedAt)));
    await settle(page);
    const activeMs = Math.round(performance.now() - startedAt);
    const sampledAllocatedBytes = sampleAllocations ? await sampledAllocations(cdp) : undefined;
    const active = await capture();
    await page.getByRole('button', { name: '关闭终端' }).click();
    await page.locator('.terminal-canvas').waitFor({ state: 'detached' });
    await settle(page);
    const closed = await capture();
    assert.equal(closed.terminalElements, 0);
    await delay(2000);
    const settled = await capture();
    await cdp.send('HeapProfiler.collectGarbage');
    const diagnosticGc = await capture();
    return { workload, variant, events, activeMs, sampledAllocatedBytes, beforeOpen, beforeWorkload, active, closed, settled, diagnosticGc };
  } finally {
    try {
      await app?.close();
    } finally {
      clearTimeout(interactionWatchdog);
      await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

if (compareParkedCanvas) {
  assert.ok(linux && baselineBinary && baselineCommit, 'Provide the EL8 baseline renderer and commit.');
  const trials = [];
  for (const format of ['code', 'markdown']) {
    for (const variant of ['baseline', 'candidate', 'candidate', 'baseline']) {
      trials.push(await trial(`canvas-${format}`, variant, variant === 'baseline' ? baselineBinary : binary));
      await writeFile(reportPath, JSON.stringify({ platform: process.platform, baselineCommit,
        candidateCommit: process.env.SPAN_BENCHMARK_COMMIT, trials }, null, 2));
    }
  }
  process.exit(0);
}

const report = {
  platform: process.platform, osRelease: release(), availableCpus: availableParallelism(), terminalRenderer: 'dom',
  window: initialSize, coveredWindow: coveredSize, activeWindowMs,
  baselineCommit, coveredBaselineCommit, minimizedBaselineCommit, collapsedBaselineCommit,
  markdownBaselineCommit, reflowBaselineCommit, fileListBaselineCommit: reflowBaselineCommit,
  trials: [], interaction: [], palettes: [], covered: [], minimized: [], collapsed: [],
};
const publish = () => writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
for (const [workload, hiddenBaseline] of [['covered', coveredBaseline], ['minimized', minimizedBaseline], ['collapsed', collapsedBaseline]]) {
  if (!hiddenBaseline) continue;
  for (const [index, variant] of ['baseline', 'candidate', 'candidate', 'baseline'].entries()) {
    const executable = variant === 'baseline' ? hiddenBaseline : binary;
    const sample = await trial(workload, variant, executable, undefined, index < 2);
    report[workload].push(sample);
    await publish();
    console.log(`${variant} ${workload} terminal DOM batches: ${sample.events.batches}`);
  }
}
const pairedBaselines = {
  output: baselineBinary, scroll: markdownBaseline, revisit: markdownBaseline, reflow: reflowBaseline, files: reflowBaseline,
};
const previousPairs = new Set();
for (const workload of ['idle', 'output', 'scroll', 'revisit', 'files', 'reflow-static-grid', 'reflow', 'reflow',
  'reflow-static-grid', 'files', 'revisit', 'scroll', 'output', 'idle']) {
  const baseline = pairedBaselines[workload];
  if ((workload === 'files' || workload === 'revisit') && !baseline) continue;
  const first = !previousPairs.has(workload);
  let variants = ['candidate'];
  if (baseline) {
    variants = first ? ['baseline', 'candidate'] : ['candidate', 'baseline'];
    previousPairs.add(workload);
  }
  for (const variant of variants) {
    const sample = await trial(workload, variant, variant === 'baseline' ? baseline : binary,
      undefined, ['reflow', 'files', 'revisit'].includes(workload) && Boolean(baseline) && first);
    report.trials.push(sample);
    await publish();
    console.log(`${variant} ${workload} ${sample.activeMs}ms, DOM nodes ${sample.beforeWorkload.dom.nodes}` +
      ` → ${sample.active.dom.nodes} → ${sample.settled.dom.nodes} → ${sample.diagnosticGc.dom.nodes}`);
  }
}
if (linux && reflowBaseline) {
  report.reflowMemory = [];
  for (const variant of ['changing-grid', 'fixed-grid']) {
    let sample;
    try {
      sample = await trial('reflow-memory', variant, binary);
    } catch (error) {
      if (!(error instanceof IncompleteMemoryTrace)) throw error;
      const incompleteTracePath = error.tracePath.replace(/\.json$/, '-incomplete.json');
      await rename(error.tracePath, incompleteTracePath);
      console.warn(`${error.message}; retained ${incompleteTracePath} and repeating the diagnostic in a fresh process.`);
      sample = await trial('reflow-memory', variant, binary);
      sample.incompleteTracePath = incompleteTracePath;
    }
    report.reflowMemory.push(sample);
    await publish();
  }
}
if (baselineBinary) {
  for (const [index, variant] of ['baseline', 'candidate', 'candidate', 'baseline'].entries()) {
    const pair = Math.floor(index / 2) + 1;
    const executable = variant === 'baseline' ? baselineBinary : binary;
    const samples = await trial('interaction', variant, executable, async sample => {
      report.interaction.push({ workload: 'interaction', variant, pair, ...sample });
      await publish();
      const painted = sample.streaming.map(key => key.paintedMs).sort((a, b) => a - b);
      const p95 = painted[Math.ceil(painted.length * 0.95) - 1];
      console.log(`${variant} terminal echo pair ${pair}: streaming P95 ${p95.toFixed(1)} ms across ${painted.length} keys`);
    });
    report.palettes.push({ variant, pair, samples });
    await publish();
  }
}
