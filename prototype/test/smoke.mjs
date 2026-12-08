import { _electron as electron } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { pasteNativeImage, samplePng } from './clipboard-image.mjs';
import { burstMarker, terminalBurst } from './terminal-fixture.mjs';
import { verifyWorkspaceCanvas } from './workspace-canvas.mjs';

const [binary, screenshot, renderer] = process.argv.slice(2);
const exerciseWebgl = renderer === 'webgl';
const profile = await mkdtemp(join(tmpdir(), 'span-preview-'));
const linux = process.platform === 'linux';
const verifySandbox = process.env.SPAN_TEST_SANDBOX === '1';
const app = await electron.launch({
  executablePath: binary,
  chromiumSandbox: verifySandbox,
  args: [
    '--demo',
    ...(linux && !verifySandbox ? ['--no-sandbox'] : []),
    ...(exerciseWebgl ? ['--use-gl=angle', '--use-angle=swiftshader']
      : [linux ? '--disable-webgl' : '--terminal-renderer=dom']),
  ],
  env: { ...process.env, SPAN_PREVIEW_PROFILE: profile, SPAN_PREVIEW_STREAM_GATE: profile },
});

async function captureZoomedWindow(page, suffix, verifyFrame) {
  if (!screenshot) return;
  const deadline = performance.now() + 1500;
  let png;
  let failure;
  do {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    png = await app.evaluate(async ({ BrowserWindow }) => {
      const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage();
      return image.toPNG().toString('base64');
    });
    try {
      await verifyFrame?.(png);
      failure = undefined;
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      failure = error;
    }
    // A capture immediately after changing zoom can still contain the old compositor frame.
  } while (failure && performance.now() < deadline);
  await writeFile(screenshot.replace(/\.png$/, suffix + '.png'), Buffer.from(png, 'base64'));
  if (failure) throw failure;
  return png;
}

async function checkCompactComposer(page, actionCount) {
  const layout = await page.locator('.composer-bar').evaluate(bar => {
    const bounds = bar.getBoundingClientRect();
    const actions = bar.querySelector('.composer-actions');
    const actionButtons = [...actions.querySelectorAll('button')];
    const actionBounds = actions.getBoundingClientRect();
    const conversation = bar.closest('.conversation').getBoundingClientRect();
    const center = rect => (rect.top + rect.bottom) / 2;
    const controls = [...bar.children].filter(element => element.matches('button, .agent-menu'))
      .map(element => element.getBoundingClientRect());
    return {
      actions: actionButtons.length,
      aligned: controls.every(rect => Math.abs(center(rect) - center(actionBounds)) <= 1),
      fits: controls.every(rect => rect.left >= bounds.left && rect.right <= actionBounds.left)
        && Math.abs(actionBounds.right - bounds.right) <= 1,
      reachable: actionBounds.bottom <= conversation.bottom && actionButtons.every(button => {
        const rect = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint((rect.left + rect.right) / 2, center(rect)));
      }),
    };
  });
  assert.deepEqual(layout, { actions: actionCount, aligned: true, fits: true, reachable: true },
    'The compact composer keeps its controls in one row, with the main actions on the right.');
}

async function checkQuotaFill(meter, remaining, frame) {
  const png = frame ?? (await meter.screenshot()).toString('base64');
  const meterFrame = frame && await meter.evaluate(element => ({ rect: element.getBoundingClientRect().toJSON(), viewportWidth: innerWidth }));
  const fill = await app.evaluate(({ nativeImage }, { png, meterFrame }) => {
    const image = nativeImage.createFromBuffer(Buffer.from(png, 'base64'));
    const { width, height } = image.getSize();
    const pixels = image.toBitmap();
    const scale = meterFrame ? width / meterFrame.viewportWidth : 1;
    const rect = meterFrame?.rect ?? { left: 0, right: width, top: 0, bottom: height };
    const start = Math.ceil(rect.left * scale);
    const end = Math.floor(rect.right * scale);
    const row = 4 * Math.floor((rect.top + rect.bottom) / 2 * scale) * width;
    let filled = 0;
    for (let x = start; x < end; x++) {
      if (pixels[row + x * 4 + 1] > 160) filled++;
    }
    return 100 * filled / (end - start);
  }, { png, meterFrame });
  assert.ok(Math.abs(fill - remaining) <= 2, `Quota meter shows ${fill.toFixed(1)}% fill, expected ${remaining}%`);
}

async function checkAlignment(page) {
  const { reading, composer, brand, sidebar, controls, send, pageWidth } = await page.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    return {
      reading: rect('.timeline .reading-column'), composer: rect('.composer'),
      brand: rect('.brand'), sidebar: rect('.sidebar'), controls: rect('.titlebar-content'),
      send: rect('.send'), pageWidth: document.documentElement.scrollWidth,
    };
  });
  const close = (a, b) => Math.abs(a - b) <= 1;
  assert.ok(close(reading.left, composer.left) && close(reading.right, composer.right),
    `Reading column [${reading.left}, ${reading.right}] and composer [${composer.left}, ${composer.right}] must align`);
  assert.ok(close(brand.right, sidebar.right), 'Title bar and sidebar edges must align');
  assert.ok(close(controls.left, sidebar.right), 'Title bar controls must start in the workspace column');
  assert.ok(send.right <= composer.right && composer.right <= pageWidth, 'Composer must fit within the window');
}

async function checkCompactTitlebar(page) {
  const layout = await page.locator('.breadcrumb strong').evaluate(title => {
    const bar = title.closest('.titlebar-content');
    const workspace = bar.querySelector('.breadcrumb-workspace');
    const overlay = navigator.windowControlsOverlay;
    const rightEdge = overlay.visible ? overlay.getTitlebarAreaRect().right : innerWidth;
    const actions = [...bar.querySelectorAll(':scope > button')];
    const titleRight = title.getBoundingClientRect().right;
    return {
      title: title.textContent,
      available: title.closest('.titlebar-location').clientWidth,
      width: title.clientWidth,
      needed: title.scrollWidth,
      metadata: title.title.includes(workspace.title),
      workspaceHidden: getComputedStyle(workspace).display === 'none',
      actionsUsable: actions.every(button => {
        const { left, right, top, bottom } = button.getBoundingClientRect();
        return left >= titleRight && right <= rightEdge + 0.5 &&
          button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
      }),
    };
  });
  assert.ok(layout.width > 0 && layout.needed === layout.width && layout.metadata && layout.actionsUsable &&
    layout.workspaceHidden === (layout.available <= 152),
    `The session name and window actions should fit at 200%: ${JSON.stringify(layout)}`);
}

async function checkPreviewTitlebar(page) {
  const size = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const original = window.getContentSize();
    window.setContentSize(828, 640);
    return original;
  });
  const read = () => page.locator('.titlebar-location').evaluate(location => {
    const workspace = location.querySelector('.breadcrumb-workspace span');
    const title = location.querySelector('.breadcrumb strong');
    const branch = location.querySelector('.branch');
    const edge = navigator.windowControlsOverlay.getTitlebarAreaRect().right;
    const locationRight = location.getBoundingClientRect().right;
    const actionsFit = [...location.parentElement.querySelectorAll(':scope > button')].every(button => {
      const { left, right, top, bottom } = button.getBoundingClientRect();
      return left >= locationRight && right <= edge + 0.5 &&
        button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
    });
    const clipped = label => label.scrollWidth - label.clientWidth;
    return { available: location.clientWidth, workspaceClipped: clipped(workspace), titleClipped: clipped(title),
      branchVisible: branch?.clientWidth > 0, branchInTooltip: Boolean(branch && workspace.parentElement.title.includes(branch.title)), actionsFit };
  });
  try {
    await page.waitForFunction(() => innerWidth === 828 && navigator.windowControlsOverlay.visible);
    const oldWidth = await page.addStyleTag({ content: '.breadcrumb-workspace { max-width: min(32%, 156px); }' });
    let before;
    try {
      before = await read();
      await captureZoomedWindow(page, '-titlebar-preview-before');
    } finally {
      await oldWidth.evaluate(element => element.remove());
    }
    const after = await read();
    await captureZoomedWindow(page, '-titlebar-preview-after');
    console.log(`Preview titlebar at 828 CSS px: ${JSON.stringify({ before, after })}`);
    assert.equal(after.workspaceClipped, 0, 'The workspace name fits beside the open preview.');
    assert.equal(after.titleClipped, 0, 'The session name fits beside the workspace.');
    assert.equal(after.branchVisible, before.branchVisible);
    assert.ok(after.branchInTooltip && after.actionsFit);
  } finally {
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), size);
    await page.waitForFunction(width => innerWidth === width, size[0]);
  }
}

function readingPosition(transcript) {
  return transcript.evaluate(async element => {
    let previous;
    let stable = 0;
    for (let frame = 0; frame < 30; frame++) {
      await new Promise(requestAnimationFrame);
      const viewport = element.getBoundingClientRect();
      const first = [...element.querySelectorAll('.message[data-empty="false"] > *')].find(row => {
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > viewport.top + 2 && bounds.top < viewport.bottom;
      });
      if (!first) continue;
      const offset = first.getBoundingClientRect().top - viewport.top;
      const current = { text: first.textContent.trim().slice(0, 100), offset, scrollTop: element.scrollTop };
      stable = current.text === previous?.text && current.offset === previous.offset &&
        current.scrollTop === previous.scrollTop ? stable + 1 : 0;
      if (stable === 2) return current;
      previous = current;
    }
    throw new Error('The reading position did not settle.');
  });
}

async function checkTranscriptEdge(app, page, transcript, screenshot) {
  const originalTop = await transcript.evaluate(element => element.scrollTop);
  try {
    const { crop, focusPoint, scrollTop } = await transcript.evaluate(async timeline => {
      const viewport = timeline.getBoundingClientRect();
      const nearby = [...timeline.querySelectorAll('.message[data-kind="message"] strong')]
        .filter(node => /^第 \d+ 项/.test(node.textContent) && Math.abs(node.getBoundingClientRect().top - viewport.bottom) < 100)
        .sort((a, b) => Math.abs(a.getBoundingClientRect().top - viewport.bottom) - Math.abs(b.getBoundingClientRect().top - viewport.bottom));
      const heading = nearby[0];
      if (!heading) throw Error('No history heading near the bottom edge');
      for (let frame = 0; frame < 6; frame++) {
        const rect = heading.getBoundingClientRect();
        timeline.scrollTop += rect.top + rect.height / 2 - viewport.bottom;
        await new Promise(requestAnimationFrame);
      }
      const rect = heading.getBoundingClientRect();
      if (rect.top + 5 >= viewport.bottom || rect.bottom - 5 <= viewport.bottom) throw Error('The history heading was not clipped');
      const x = Math.ceil(rect.left);
      const y = Math.floor(viewport.bottom) - 10;
      return { crop: { x, y, width: Math.floor(rect.right) - x, height: 10 },
        focusPoint: { x: x + 2, y: y + 8 }, scrollTop: timeline.scrollTop };
    });
    const baseline = await page.addStyleTag({ content: '.transcript-viewport::before, .transcript-viewport::after { visibility: hidden }' });
    const before = await page.screenshot({ path: screenshot.replace(/\.png$/, '-transcript-edge-before.png'), scale: 'css' });
    await baseline.evaluate(element => element.remove());
    const after = await page.screenshot({ path: screenshot.replace(/\.png$/, '-transcript-edge-after.png'), scale: 'css' });
    const subdued = await app.evaluate(({ nativeImage }, { before, after, crop }) => {
      const pixels = png => nativeImage.createFromBuffer(Buffer.from(png, 'base64')).crop(crop).toBitmap();
      const original = pixels(before), softened = pixels(after);
      let changed = 0;
      for (let index = 0; index < original.length; index += 4) {
        if (original[index] > 110 && softened[index] < original[index] - 25) changed++;
      }
      return changed;
    }, { before: before.toString('base64'), after: after.toString('base64'), crop });
    assert.ok(subdued >= 12, `Expected the clipped heading to recede, observed ${subdued} toned-down pixels`);
    assert.ok(await transcript.evaluate((element, { focusPoint, scrollTop }) => {
      const overlay = getComputedStyle(element.parentElement, '::after');
      return element.scrollTop === scrollTop && overlay.pointerEvents === 'none' && Number.parseFloat(overlay.height) <= 14 &&
        element.contains(document.elementFromPoint(focusPoint.x, focusPoint.y));
    }, { focusPoint, scrollTop }));
  } finally {
    await transcript.evaluate(async (element, top) => {
      element.scrollTop = top;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    }, originalTop);
  }
}

try {
  const page = await app.firstWindow();
  page.on('pageerror', error => console.error(error));
  page.on('console', message => {
    if (message.type() === 'error') console.error(message.text());
  });
  await page.getByText('第 160 项', { exact: false }).waitFor({ timeout: 20_000 });
  const transcript = page.getByTestId('transcript');
  await page.waitForFunction(() => {
    const timeline = document.querySelector('[data-testid="transcript"]');
    return timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 2;
  });
  assert.equal(Number(await transcript.getAttribute('data-items')), 21, 'Open on the first page of recent history.');
  const branch = page.locator('.topbar .branch');
  await branch.filter({ hasText: /^prototype\/web-workbench$/ }).waitFor();
  assert.equal(await branch.getAttribute('title'), 'prototype/web-workbench');
  assert.equal(await branch.locator('svg').count(), 0);
  await page.waitForFunction(() => {
    const overlay = navigator.windowControlsOverlay;
    if (!overlay?.visible) return false;
    const region = overlay.getTitlebarAreaRect();
    const terminal = document.querySelector('.topbar .terminal-toggle').getBoundingClientRect();
    return region.width > 0 && region.width < innerWidth && region.height > 0
      && terminal.left >= region.left && terminal.right <= region.right;
  });
  await checkAlignment(page);
  await page.getByRole('button', { name: '搜索' }).click();
  const search = page.getByRole('textbox', { name: '搜索会话' });
  await search.fill('没有对应的会话名称');
  await page.getByText('没有匹配的会话', { exact: true }).waitFor();
  await search.press('Escape');
  await page.getByRole('button', { name: '收起侧栏' }).click();
  await page.getByRole('button', { name: '展开侧栏' }).click();
  const windowId = linux && await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readUInt32LE(0));
  const grip = page.getByRole('separator', { name: '调整侧栏宽度' });
  const sidebar = page.locator('#workbench-sidebar');
  const original = Math.round((await sidebar.boundingBox()).width);
  const handle = await grip.boundingBox();
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 56, y, { steps: 4 });
  await page.waitForFunction(expected => {
    const grip = document.querySelector('.sidebar-grip');
    return grip.parentElement.offsetWidth === expected && Number(grip.getAttribute('aria-valuenow')) === expected;
  }, original + 56);
  await checkAlignment(page);
  assert.ok(await grip.evaluate(element => {
    const mark = getComputedStyle(element, '::after');
    return element.dataset.dragging === 'true' && mark.content !== 'none' &&
      parseFloat(mark.height) < element.clientHeight / 2 && mark.backgroundColor !== 'rgba(0, 0, 0, 0)';
  }));
  await page.mouse.move(x + 72, y);
  await page.mouse.up();
  await page.waitForFunction(expected => {
    const grip = document.querySelector('.sidebar-grip');
    return grip.parentElement.offsetWidth === expected && Number(grip.getAttribute('aria-valuenow')) === expected;
  }, original + 72);
  const dragPointer = await grip.evaluateHandle(element => {
    const active = {};
    element.addEventListener('pointerdown', event => { active.id = event.pointerId; }, { once: true });
    return active;
  });
  const resizedHandle = await grip.boundingBox();
  const resizedX = resizedHandle.x + resizedHandle.width / 2;
  await page.mouse.move(resizedX, y);
  await page.mouse.down();
  await page.mouse.move(resizedX - 36, y, { steps: 3 });
  await page.waitForFunction(expected => document.querySelector('#workbench-sidebar').offsetWidth === expected,
    original + 36);
  await grip.evaluate((element, pointer) => element.releasePointerCapture(pointer.id), dragPointer);
  await page.mouse.up();
  await dragPointer.dispose();
  await page.waitForFunction(expected => {
    const grip = document.querySelector('.sidebar-grip');
    return grip.dataset.dragging !== 'true' && grip.parentElement.offsetWidth === expected &&
      Number(grip.getAttribute('aria-valuenow')) === expected &&
      Number(localStorage.getItem('span.sidebar.width')) === expected;
  }, original + 72);
  await checkAlignment(page);
  if (verifySandbox) {
    await page.reload();
    await page.getByText('第 160 项', { exact: false }).waitFor();
    assert.equal(Math.round((await sidebar.boundingBox()).width), original + 72);
  }
  await grip.dblclick();
  assert.equal(Math.round((await sidebar.boundingBox()).width), original);
  await checkAlignment(page);
  console.log('Verified sidebar drag, rollback on lost capture, and double-click reset.');
  if (verifySandbox) {
    const rendererPid = await app.evaluate(({ app, BrowserWindow }) => {
      if (app.commandLine.hasSwitch('no-sandbox')) throw new Error('The sandbox was disabled.');
      return BrowserWindow.getAllWindows()[0].webContents.getOSProcessId();
    });
    assert.match(await readFile(`/proc/${rendererPid}/status`, 'utf8'), /^Seccomp:\s+2$/m);
    console.log('Verified the installed preview as a regular user with the renderer sandbox enabled.');
    const position = await page.evaluate(() => ({ x: screenX, y: screenY, width: innerWidth, height: innerHeight }));
    const dragPoint = await page.evaluate(() => {
      const region = navigator.windowControlsOverlay.getTitlebarAreaRect();
      return [region.x + Math.floor(region.width / 2), region.y + Math.floor(region.height / 2)];
    });
    execFileSync('xdotool', ['mousemove', '--window', String(windowId), ...dragPoint.map(String),
      'mousedown', '1', 'sleep', '0.08', 'mousemove_relative', '24', '18',
      'sleep', '0.08', 'mousemove_relative', '24', '18', 'sleep', '0.08', 'mouseup', '1']);
    await page.waitForFunction(({ x, y }) => screenX !== x || screenY !== y, position, { timeout: 5000 });
    const doubleClickTitlebar = () => execFileSync('xdotool', ['mousemove', '--window', String(windowId),
      ...dragPoint.map(String), 'click', '--repeat', '2', '--delay', '100', '1']);
    doubleClickTitlebar();
    await page.waitForFunction(() => outerWidth >= screen.availWidth - 2, null, { timeout: 5000 });
    doubleClickTitlebar();
    await page.waitForFunction(({ width, height }) =>
      outerWidth < screen.availWidth - 2 && innerWidth === width && innerHeight === height, position, { timeout: 5000 });
    console.log('Verified moving, maximizing and restoring the window using the integrated title bar.');
  }
  const historyBeforeScroll = Number(await transcript.getAttribute('data-items'));
  try {
    const point = await transcript.evaluate(element => {
      const area = element.getBoundingClientRect();
      const left = area.left + element.clientLeft;
      const column = element.querySelector('.reading-column').getBoundingClientRect();
      // Use the gutter so a command or diff card cannot consume the wheel input.
      const x = Math.floor((left + column.left) / 2);
      const y = area.top + Math.min(150, area.height / 2);
      if (document.elementFromPoint(x, y) !== element) throw new Error('The history wheel target is covered.');
      return { x, y };
    });
    await page.mouse.move(point.x, point.y);
    const approach = await transcript.evaluate(element => Math.round(240 - element.scrollTop));
    assert.ok(approach < 0, 'History opens below the pagination threshold.');
    // The first wheel leaves follow mode even if the native window has just been restored.
    await page.mouse.wheel(0, approach);
    await page.waitForFunction(() => {
      const timeline = document.querySelector('[data-testid="transcript"]');
      return timeline?.dataset.readingHistory === 'true' && timeline.scrollTop >= 160 && timeline.scrollTop <= 320;
    });
    assert.equal(Number(await transcript.getAttribute('data-items')), historyBeforeScroll);
    await page.mouse.wheel(0, -420);
    await page.waitForFunction(previous =>
      Number(document.querySelector('[data-testid="transcript"]').dataset.items) >= previous + 20, historyBeforeScroll);
  } catch (error) {
    console.log('History pagination state:', await transcript.evaluate((element, before) => ({
      before, items: element.dataset.items, top: element.scrollTop,
      viewport: [element.clientWidth, element.clientHeight], readingHistory: element.dataset.readingHistory,
    }), historyBeforeScroll));
    throw error;
  }
  assert.ok(await transcript.locator('.message').count() < 30);

  await page.getByRole('button', { name: '文件', exact: true }).click();
  await page.getByRole('button', { name: 'README.md' }).click();
  const previewHeading = page.locator('.preview').getByRole('heading', { name: 'Span 工作台预览', exact: true });
  await previewHeading.waitFor();
  await checkAlignment(page);
  const splitWindow = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const size = window.getContentSize();
    window.setContentSize(1400, 760);
    window.webContents.setZoomFactor(1.25);
    return size;
  });
  await page.waitForFunction(() => Math.abs(innerWidth * 1.25 - 1400) <= 2);
  const readingSplit = page.getByRole('separator', { name: '调整预览宽度' });
  const conversationWidth = () => transcript.evaluate(element => element.closest('.conversation').clientWidth);
  const { x: splitX, y: splitY, width: splitHandleWidth, height: splitHandleHeight } = await readingSplit.boundingBox();
  const splitStartX = splitX + splitHandleWidth / 2;
  const splitCenterY = splitY + splitHandleHeight / 2;
  const splitStartWidth = await conversationWidth();
  await page.mouse.move(splitStartX, splitCenterY);
  await page.mouse.down();
  const splitSamples = [];
  try {
    for (const width of [554, 566]) {
      await page.mouse.move(splitStartX + width - splitStartWidth, splitCenterY, { steps: 4 });
      await page.waitForFunction(expected => {
        const grip = document.querySelector('.preview-grip');
        const pane = grip.parentElement;
        const workspace = pane.parentElement;
        const minimum = parseFloat(getComputedStyle(workspace).getPropertyValue('--conversation-min'));
        return Math.abs(workspace.querySelector('.conversation').clientWidth - expected) <= 2 &&
          Number(grip.getAttribute('aria-valuenow')) === pane.offsetWidth &&
          Number(grip.getAttribute('aria-valuemax')) === workspace.clientWidth - minimum &&
          grip.getAttribute('aria-valuetext') === `${pane.offsetWidth} 像素`;
      }, width);
      await checkAlignment(page);
      splitSamples.push(await transcript.evaluate(element => ({
        pane: element.closest('.conversation').clientWidth,
        reading: element.querySelector('.reading-column').getBoundingClientRect().width,
      })));
    }
  } finally {
    await page.mouse.up();
  }
  const [narrowSplit, wideSplit] = splitSamples;
  assert.ok(wideSplit.reading > narrowSplit.reading &&
    wideSplit.reading - narrowSplit.reading <= wideSplit.pane - narrowSplit.pane + 1,
  `Widening the conversation grows the reading column without a gutter jump: ${JSON.stringify(splitSamples)}`);
  assert.ok(await readingSplit.evaluate(grip => {
    const pane = grip.parentElement;
    const property = '--preview-width';
    const read = element => getComputedStyle(element).getPropertyValue(property).trim();
    return pane.style.getPropertyValue(property) && read(pane) !== '49%' &&
      read(pane.querySelector('.preview-content')) === '49%' && read(grip.closest('.workspace-area')) === '49%';
  }), 'The dragged width applies only to the preview pane.');
  const verifyPreviewFrame = async png => {
    const area = await previewHeading.evaluate(heading => {
      const { left, top, right, bottom } = heading.getBoundingClientRect();
      return { left, top, right, bottom, viewportWidth: innerWidth };
    });
    const visibleTextPixels = await app.evaluate(({ nativeImage }, { png, area }) => {
      const image = nativeImage.createFromBuffer(Buffer.from(png, 'base64'));
      const scale = image.getSize().width / area.viewportWidth;
      const x = Math.ceil(area.left * scale);
      const y = Math.ceil(area.top * scale);
      const width = Math.floor(area.right * scale) - x;
      const height = Math.floor(area.bottom * scale) - y;
      const pixels = image.crop({ x, y, width, height }).toBitmap();
      let bright = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] > 140 && pixels[i + 1] > 140 && pixels[i + 2] > 140) bright++;
      }
      return bright;
    }, { png, area });
    assert.ok(visibleTextPixels >= 30, 'The resized frame must contain the rendered Markdown heading.');
  };
  await captureZoomedWindow(page, '-conversation-gutters-125', verifyPreviewFrame);
  if (screenshot) {
    const previous = await page.addStyleTag({ content:
      '.reading-column { --reading-gutter: clamp(16px, 4vw, 40px); }' });
    try {
      const previousWidth = await transcript.locator('.reading-column').evaluate(element => element.getBoundingClientRect().width);
      assert.ok(wideSplit.reading - previousWidth >= 35, 'The same split gives the conversation more reading space.');
      await captureZoomedWindow(page, '-conversation-gutters-125-before', verifyPreviewFrame);
    } finally {
      await previous.evaluate(element => element.remove());
    }
  }
  console.log(`Conversation width and reading width at 125%: ${JSON.stringify(splitSamples)}`);
  await readingSplit.press('End');
  await page.waitForFunction(() => {
    const grip = document.querySelector('.preview-grip');
    return grip.getAttribute('aria-valuenow') === grip.getAttribute('aria-valuemax') &&
      grip.parentElement.offsetWidth === Number(grip.getAttribute('aria-valuenow'));
  });
  await readingSplit.dblclick();
  await app.evaluate(({ BrowserWindow }, size) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.webContents.setZoomFactor(1);
    window.setContentSize(...size);
  }, splitWindow);
  await page.waitForFunction(([width, height]) => innerWidth === width && innerHeight === height, splitWindow);
  if (!linux) {
    const size = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(800, 640));
    await page.waitForFunction(() => innerWidth <= 850);
    await checkAlignment(page);
    await app.evaluate(({ BrowserWindow }, [width, height]) =>
      BrowserWindow.getAllWindows()[0].setContentSize(width, height), size);
    await page.waitForFunction(width => innerWidth === width, size[0]);
  }
  await page.getByRole('button', { name: '关闭预览' }).click();

  const terminalToggle = page.getByRole('button', { name: '切换终端' });
  await terminalToggle.click();
  const terminal = page.locator('.xterm-helper-textarea');
  await terminal.waitFor();
  if (!linux) {
    await page.waitForFunction(() => [...document.querySelectorAll('.xterm-rows > div')]
      .some(line => /app\\sample>/i.test(line.textContent)));
    assert.equal(await page.locator('.xterm-rows').getByText('UNC paths are not supported.', { exact: false }).count(), 0);
  }
  await terminal.focus();
  const localEcho = exerciseWebgl ? 'printf "\\033[31mspan_%s_%s\\033[0m\\n" local pty'
    : linux ? 'printf "span_%s_%s\\n" local pty' : 'echo span_local_pty';
  await page.keyboard.type(localEcho);
  await page.keyboard.press('Enter');
  if (exerciseWebgl) {
    const accelerated = page.locator('.terminal-canvas[data-renderer="webgl"]');
    await accelerated.waitFor();
    assert.equal(await accelerated.locator('.xterm-rows').count(), 0);
    let redPixels = 0;
    for (let frame = 0; frame < 12 && redPixels < 12; frame++) {
      const png = await accelerated.screenshot({ scale: 'css', timeout: 10_000 });
      redPixels = await app.evaluate(({ nativeImage }, data) => {
        const pixels = nativeImage.createFromBuffer(Buffer.from(data, 'base64')).toBitmap();
        let red = 0;
        for (let index = 0; index < pixels.length; index += 4) {
          if (Math.abs(pixels[index] - 121) <= 3 && Math.abs(pixels[index + 1] - 127) <= 3 &&
            Math.abs(pixels[index + 2] - 225) <= 3) red++;
        }
        return red;
      }, png.toString('base64'));
    }
    assert.ok(redPixels >= 12, `WebGL terminal echo painted ${redPixels} pixels matching the error red`);
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-terminal-color.png') });
    assert.ok(await accelerated.evaluate(host => {
      for (const canvas of host.querySelectorAll('.xterm-screen canvas')) {
        const extension = canvas.getContext('webgl2')?.getExtension('WEBGL_lose_context');
        if (extension) {
          extension.loseContext();
          return true;
        }
      }
      return false;
    }));
    const restored = page.locator('.terminal-canvas[data-renderer="dom"] .xterm-rows');
    await restored.locator('.xterm-fg-1').filter({ hasText: /^span_local_pty$/ }).waitFor();
    console.log('Verified the terminal returned to DOM rendering after WebGL context loss.');
  }
  await page.waitForFunction(() => [...document.querySelectorAll('.xterm-rows > div')]
    .some(line => line.textContent.trim() === 'span_local_pty'), null, { timeout: 10_000 });
  const composer = page.getByRole('textbox', { name: '消息' });
  const insertSelection = page.getByRole('button', { name: '加入选区', exact: true });
  assert.equal(await insertSelection.count(), 0);
  const selectionDraft = '核对输出。继续编辑。';
  const insertionPoint = selectionDraft.indexOf('继续');
  await composer.fill(selectionDraft);
  await composer.evaluate((element, end) => element.setSelectionRange(1, end), insertionPoint);
  const selectedLine = await page.locator('.xterm-rows > div').filter({ hasText: /^\s*span_local_pty\s*$/ }).boundingBox();
  assert.ok(selectedLine);
  const selectionX = selectedLine.x + 12;
  const selectionY = selectedLine.y + selectedLine.height / 2;
  await page.mouse.dblclick(selectionX, selectionY);
  await insertSelection.press('Enter');
  const insertedSelection = '\n\n[终端选区]\nspan_local_pty\n[/终端选区]\n';
  assert.equal(await composer.inputValue(), selectionDraft.slice(0, insertionPoint) + insertedSelection +
    selectionDraft.slice(insertionPoint));
  assert.ok(await composer.evaluate((element, end) => document.activeElement === element &&
    element.selectionStart === end && element.selectionEnd === end, insertionPoint + insertedSelection.length));
  await composer.fill('');
  await page.mouse.click(selectionX, selectionY);
  await insertSelection.waitFor({ state: 'detached' });
  const mountedTerminal = page.locator('#workbench-terminal');
  await terminalToggle.press('Enter');
  await mountedTerminal.waitFor({ state: 'hidden' });
  assert.equal(await mountedTerminal.count(), 1);
  assert.equal(await terminalToggle.getAttribute('aria-pressed'), 'false');
  await composer.fill(selectionDraft);
  await composer.evaluate((element, end) => element.setSelectionRange(1, end), insertionPoint);
  await composer.press('Control+Shift+J');
  await page.waitForFunction(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
  await page.keyboard.press('Control+Shift+J');
  await mountedTerminal.waitFor({ state: 'hidden' });
  assert.deepEqual(await composer.evaluate(element => [
    document.activeElement === element, element.value, element.selectionStart, element.selectionEnd,
  ]), [true, selectionDraft, 1, insertionPoint]);
  await composer.fill('');
  await terminalToggle.press('Enter');
  await mountedTerminal.locator('.xterm-rows').getByText('span_local_pty', { exact: true }).waitFor();

  const dockWindowSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
  await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520);
  const dockLines = ['Loading workspace', 'Reading configuration', 'Starting checks', 'Checking source files',
    'Checking package metadata', 'Writing report'];
  const terminalLine = text => mountedTerminal.locator('.xterm-rows').getByText(text, { exact: true });
  async function showDockReport(completion) {
    const lines = [...dockLines, completion].map(line => `'${line}'`);
    await terminal.focus();
    // Give ConPTY a chance to deliver each row instead of coalescing the short report.
    await page.keyboard.type(linux ? `printf '%s\\n' ${lines.join(' ')}`
      : `powershell -NoLogo -NoProfile -Command "@(${lines.join(',')}) | ForEach-Object { [Console]::WriteLine($_); Start-Sleep -Milliseconds 30 }"`);
    await page.keyboard.press('Enter');
    await terminalLine(completion).waitFor();
  }
  await showDockReport('Checks complete');
  assert.equal(await terminalLine(dockLines[0]).count(), 0);
  const dockGrip = page.getByRole('separator', { name: '调整终端高度', exact: true });
  const dockHeight = () => mountedTerminal.evaluate(element => element.offsetHeight);
  const defaultDockHeight = await dockHeight();
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-terminal-dock-default.png') });
  await dockGrip.press('ArrowUp');
  const keyboardDockHeight = await dockHeight();
  assert.equal(keyboardDockHeight, defaultDockHeight + 24);
  const dockHandle = await dockGrip.boundingBox();
  const handleX = dockHandle.x + 12;
  const handleY = dockHandle.y + dockHandle.height / 2;
  const dockDragBurst = await dockGrip.evaluateHandle(element => {
    let start;
    element.addEventListener('pointerdown', event => { start = event; }, { once: true });
    return async () => {
      if (!start || !element.hasPointerCapture(start.pointerId)) throw new Error('Terminal grip did not capture the pointer.');
      const { pointerId, clientX, clientY } = start;
      const dock = element.parentElement;
      let writes = 0;
      const observer = new MutationObserver(records => { writes += records.length; });
      observer.observe(dock, { attributeFilter: ['style'] });
      for (const offset of [4, 8, 12, 16, 20, 24, 28, 32]) {
        element.dispatchEvent(new PointerEvent('pointermove', {
          bubbles: true, isPrimary: true, pointerType: 'mouse', pointerId, clientX, clientY: clientY - offset,
        }));
      }
      await new Promise(requestAnimationFrame);
      writes += observer.takeRecords().length;
      observer.disconnect();
      return { writes, height: dock.offsetHeight };
    };
  });
  await page.mouse.move(handleX, handleY);
  await page.mouse.down();
  assert.deepEqual(await dockDragBurst.evaluate(run => run()), { writes: 1, height: keyboardDockHeight + 32 },
    'Pointer updates in one frame write only the final dock height.');
  await dockDragBurst.dispose();
  await page.mouse.up();
  assert.equal(await dockHeight(), keyboardDockHeight, 'Releasing at the pointer origin restores the dock height.');
  await page.mouse.move(handleX, handleY);
  await page.mouse.down();
  await page.mouse.move(handleX, handleY - 80, { steps: 8 });
  await page.mouse.up();
  const expandedDockHeight = await dockHeight();
  assert.equal(expandedDockHeight, keyboardDockHeight + 80);
  await terminalLine('Checks complete').waitFor();
  await showDockReport('Report ready');
  await terminalLine(dockLines[0]).waitFor();
  const reportReady = terminalLine('Report ready');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-terminal-dock-expanded.png') });
  await terminalToggle.press('Enter');
  await mountedTerminal.waitFor({ state: 'hidden' });
  await terminalToggle.press('Enter');
  await mountedTerminal.waitFor({ state: 'visible' });
  assert.equal(await dockHeight(), expandedDockHeight);
  await reportReady.waitFor();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(() => innerWidth === 592 && innerHeight === 416);
  assert.ok(await mountedTerminal.evaluate(element => {
    const dock = element.getBoundingClientRect();
    const main = element.parentElement.getBoundingClientRect();
    const composer = document.querySelector('.composer').getBoundingClientRect();
    return Math.abs(dock.bottom - main.bottom) <= 1 && dock.top - main.top >= 219 &&
      dock.height > 130 && composer.bottom <= dock.top;
  }), 'The taller terminal respects the conversation space at 125% zoom.');
  try {
    // A fit at the new zoom can replace every output row. Read the current grid in one frame.
    const sample = await page.waitForFunction(() => {
      const host = document.querySelector('#workbench-terminal .terminal-canvas');
      const rows = host?.querySelector('.xterm-rows');
      const line = rows && [...rows.children].find(row => row.textContent.trim() === 'Report ready');
      const viewport = host?.querySelector('.xterm-screen');
      if (!line || !viewport) return false;
      const frame = host.getBoundingClientRect();
      const screen = viewport.getBoundingClientRect();
      const padding = getComputedStyle(host);
      const bottom = frame.bottom - parseFloat(padding.paddingBottom) - screen.bottom;
      const right = frame.right - parseFloat(padding.paddingRight) - screen.right;
      // The CSS layout can update a frame before xterm fits its character grid.
      if (bottom < -0.5 || right < -0.5) return false;
      return {
        fontSize: getComputedStyle(line).fontSize,
        rows: rows.childElementCount,
      };
    }, null, { timeout: 5_000 });
    const grid = await sample.jsonValue();
    await sample.dispose();
    assert.equal(grid.fontSize, '12px');
    console.log(`Terminal text at 125%: ${grid.fontSize}, ${grid.rows} visible grid rows.`);
  } catch (error) {
    await captureZoomedWindow(page, '-terminal-dock-125-failed');
    const dock = await mountedTerminal.evaluate(element => {
      const viewport = element.querySelector('.xterm-viewport');
      const screen = element.querySelector('.xterm-screen');
      return {
        height: element.clientHeight,
        devicePixelRatio,
        scrollTop: viewport?.scrollTop,
        scrollHeight: viewport?.scrollHeight,
        viewportHeight: viewport?.clientHeight,
        screen: screen?.getBoundingClientRect().toJSON(),
        lines: [...element.querySelectorAll('.xterm-rows > div')].map(row => row.textContent),
      };
    });
    console.error('Terminal state after resizing at 125%', JSON.stringify(dock));
    throw error;
  }
  await captureZoomedWindow(page, '-terminal-dock-125');
  await dockGrip.focus();
  const resizeFocus = () => dockGrip.evaluate(element => {
    const grip = getComputedStyle(element);
    const marker = getComputedStyle(element, '::after');
    return {
      focused: element.matches(':focus-visible'),
      gripOutline: grip.outlineStyle,
      markerWidth: marker.width,
      markerOutline: marker.outlineStyle,
      markerMatchesOutline: marker.backgroundColor === marker.outlineColor,
    };
  });
  const resizeFocusExpected = {
    focused: true, gripOutline: 'none', markerWidth: '36px', markerOutline: 'solid', markerMatchesOutline: true,
  };
  assert.deepEqual(await resizeFocus(), resizeFocusExpected);
  await captureZoomedWindow(page, '-terminal-resize-focus-125');
  if (screenshot) {
    const previousFocus = await page.addStyleTag({ content: `
      .terminal-grip:focus-visible { outline: 2px solid var(--accent); outline-offset: -3px; }
      .terminal-grip:focus-visible::after {
        inset: 4px 0 auto;
        width: 30px;
        height: auto;
        border-radius: 2px;
        border-top: 2px solid var(--accent);
        background: none;
        outline: none;
      }
    ` });
    try {
      await captureZoomedWindow(page, '-terminal-resize-focus-125-before');
    } finally {
      await previousFocus.evaluate(element => element.remove());
    }
  }
  await page.emulateMedia({ forcedColors: 'active' });
  try {
    assert.deepEqual(await resizeFocus(), resizeFocusExpected);
  } finally {
    await page.emulateMedia({ forcedColors: null });
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520);
  assert.equal(await dockHeight(), expandedDockHeight);
  await reportReady.waitFor();
  await showDockReport('Report after collapse');
  const latestReport = terminalLine('Report after collapse');
  const visibleRows = mountedTerminal.locator('.xterm-rows > div');
  const unzoomedRows = await visibleRows.count();
  const wheelProbe = await mountedTerminal.evaluateHandle(terminal => {
    const events = [];
    const capture = event => events.push(event);
    document.addEventListener('wheel', capture, { capture: true, passive: true });
    return {
      read() {
        const slider = terminal.querySelector('.xterm-scrollable-element > .scrollbar.vertical > .slider');
        return {
          devicePixelRatio,
          thumb: slider ? { top: slider.offsetTop, height: slider.offsetHeight,
            trackHeight: slider.parentElement.clientHeight } : null,
          rows: [...terminal.querySelectorAll('.xterm-rows > div')].map(row => row.textContent.trim()),
          events: events.splice(0).map(event => ({
            delta: event.deltaY, wheelDelta: event.wheelDeltaY, mode: event.deltaMode, time: event.timeStamp,
            x: event.clientX, y: event.clientY, target: event.target?.className,
            terminal: terminal.contains(event.target), prevented: event.defaultPrevented,
          })),
        };
      },
      close: () => document.removeEventListener('wheel', capture, true),
    };
  });
  const wheelResults = [];
  const wheelSamples = linux ? 3 : 12;
  for (let sample = 0; sample < wheelSamples; sample++) {
    await terminalToggle.press('Enter');
    await mountedTerminal.waitFor({ state: 'hidden' });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
    await page.waitForFunction(() => innerWidth === 592 && innerHeight === 416);
    await terminalToggle.press('Enter');
    await mountedTerminal.waitFor({ state: 'visible' });
    try {
      await page.waitForFunction(rows => document.querySelectorAll('#workbench-terminal .xterm-rows > div').length < rows, unzoomedRows);
      await latestReport.waitFor({ timeout: 4000 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await latestReport.count(), 1);
    } catch (error) {
      await captureZoomedWindow(page, '-terminal-dock-collapsed-zoom-failed');
      throw error;
    }
    if (sample === 0) await captureZoomedWindow(page, '-terminal-dock-collapsed-zoom');
    // Verify that the re-synced scrollbar can still scroll away from and back
    // to the latest output, in the zoomed viewport.
    await mountedTerminal.locator('.xterm-screen').hover();
    for (const [delta, state] of [[-640, 'hidden'], [640, 'visible']]) {
      const before = await wheelProbe.evaluate(probe => probe.read());
      const events = [];
      let after;
      try {
        // xterm can aggregate several events at 125% zoom. Allow a second bounded burst
        // after confirming the first visibly moved the scrollback in the right direction.
        for (let burst = 0; burst < 2; burst++) {
          for (let tick = 0; tick <= before.rows.length; tick++) {
            await page.mouse.wheel(0, delta);
            await page.evaluate(() => new Promise(requestAnimationFrame));
          }
          after = await wheelProbe.evaluate(probe => probe.read());
          events.push(...after.events);
          assert.ok(before.thumb && after.thumb && (after.thumb.top - before.thumb.top) * delta > 0,
            'Wheel input visibly moves terminal scrollback in the intended direction.');
          const atBottom = Math.abs(after.thumb.top + after.thumb.height - after.thumb.trackHeight) <= 1;
          if (delta < 0 ? !await latestReport.isVisible() : atBottom) break;
        }
        await latestReport.waitFor({ state, timeout: 4000 });
        after = await wheelProbe.evaluate(probe => probe.read());
        events.push(...after.events);
        if (delta > 0) {
          const { thumb } = after;
          assert.ok(thumb && Math.abs(thumb.top + thumb.height - thumb.trackHeight) <= 1,
            'Downward wheel input reaches the bottom of the terminal scrollback.');
        }
      } catch (error) {
        after ??= await wheelProbe.evaluate(probe => probe.read());
        console.error('Terminal wheel after revealing a zoomed dock:', JSON.stringify({
          sample, delta, before, after: { ...after, events: events.length ? events : after.events }, previous: wheelResults.slice(-2),
        }));
        await captureZoomedWindow(page, '-terminal-dock-wheel-failed');
        throw error;
      }
      wheelResults.push({ sample, delta, before, after: { ...after, events } });
    }
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
    await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520);
    await latestReport.waitFor();
  }
  await wheelProbe.evaluate(probe => probe.close());
  await wheelProbe.dispose();
  console.log('Terminal wheel samples after revealing at 125%:', JSON.stringify(wheelResults.map(({ sample, delta, before, after }) => ({
    sample, delta, from: before.thumb, to: after.thumb, wheelEvents: after.events.length,
  }))));
  await dockGrip.dblclick();
  assert.equal(await dockHeight(), defaultDockHeight);
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), dockWindowSize);
  await page.waitForFunction(([width, height]) => Math.abs(innerWidth - width) <= 2 && Math.abs(innerHeight - height) <= 2,
    dockWindowSize);
  console.log('Verified terminal dock sizing and reset, zoom before and after reveal, and terminal wheel scrolling at 125%.');
  await terminal.focus();

  if (!verifySandbox && !exerciseWebgl) {
    await page.keyboard.type(terminalBurst(!linux, true));
    await page.keyboard.press('Enter');
    await page.waitForFunction(marker => [...document.querySelectorAll('.xterm-rows > div')]
      .some(line => line.textContent.trim() === marker), burstMarker, { timeout: 25_000 });
    console.log('Verified terminal output larger than the acknowledgment window reached the screen.');
  }

  if (process.env.SPAN_TEST_SSH_ALIAS) {
    await page.getByRole('textbox', { name: '消息' }).fill('这段文字只属于本机会话。');
    await page.getByRole('button', { name: '主机', exact: true }).click();
    await page.getByLabel('SSH 目标').fill(process.env.SPAN_TEST_SSH_ALIAS);
    await page.getByRole('button', { name: '连接 SSH' }).click();
    await page.waitForFunction(() => [...document.querySelectorAll('.xterm-rows > div')]
      .some(line => line.textContent.trim() === 'span_ssh_connected'));
    await terminal.focus();
    await page.keyboard.type('printf "span_%s_%s\\n" remote pty');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => [...document.querySelectorAll('.xterm-rows > div')]
      .some(line => line.textContent.trim() === 'span_remote_pty'));
    assert.equal(await page.getByRole('textbox', { name: '消息' }).inputValue(), '');
  }
  await page.getByRole('button', { name: '会话', exact: true }).click();
  const goal = page.getByRole('button', { name: '会话目标', exact: true });
  await composer.fill('/goal 验证会话目标');
  await composer.press('Enter');
  await goal.getByText('验证会话目标').waitFor();
  assert.deepEqual(await goal.evaluate(button => button.getAttribute('aria-describedby').split(' ')
    .map(id => button.ownerDocument.getElementById(id)?.textContent)), ['进行中', '验证会话目标']);
  assert.ok(await goal.evaluate(card => {
    const form = card.nextElementSibling;
    if (!form?.matches('form.composer')) return false;
    const a = card.getBoundingClientRect();
    const b = form.getBoundingClientRect();
    return a.bottom < b.top && Math.abs(a.left - b.left) <= 1 && Math.abs(a.right - b.right) <= 1;
  }));
  await goal.press('Enter');
  const goalPanel = page.getByRole('region', { name: '会话目标' });
  const dismissGoal = goalPanel.getByRole('button', { name: '关闭面板' });
  assert.ok(await goalPanel.evaluate(panel => {
    const bounds = panel.getBoundingClientRect();
    const card = document.querySelector('.goal-strip').getBoundingClientRect();
    return Math.abs(bounds.left - card.left) <= 1 && bounds.right <= card.right + 1;
  }), 'The Goal panel should start at the left edge of its card and fit its column.');
  assert.ok(await dismissGoal.evaluate(button => button === document.activeElement));
  await page.keyboard.press('Escape');
  await goalPanel.waitFor({ state: 'detached' });
  assert.ok(await goal.evaluate(button => button === document.activeElement));
  await composer.fill('/goal pause');
  await composer.press('Enter');
  await goal.getByText('已暂停').waitFor();
  const goalWindowSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
  await page.waitForFunction(() => innerWidth <= 760 && innerHeight <= 540);
  const longDraft = Array.from({ length: 12 }, (_, index) =>
    `草稿第 ${index + 1} 行，准备继续核对会话。`).join('\n');
  const draftHeight = () => composer.evaluate(element => element.getBoundingClientRect().height);
  async function attachReviewFiles() {
    const names = Array.from({ length: 4 }, (_, index) => `验收 ${index + 1} · 工作区走查记录与附加参考清单.txt`);
    const paths = names.map(name => join(profile, name));
    await Promise.all(paths.map(path => writeFile(path, '工作区验收记录')));
    await app.evaluate(({ dialog }, filePaths) => {
      const original = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => {
        dialog.showOpenDialog = original;
        return { canceled: false, filePaths };
      };
    }, paths);
    const tray = page.getByRole('list', { name: '待发送的附件' });
    await page.getByRole('button', { name: '添加本机文件', exact: true }).click();
    await tray.getByTitle(paths.at(-1), { exact: true }).waitFor();
    const removeButtons = names.map(name => tray.getByRole('button', { name: '移除附件 · ' + name, exact: true }));
    return { tray, removeButtons };
  }
  await composer.fill(longDraft);
  const originalDraftHeight = await draftHeight();
  assert.ok(originalDraftHeight >= 80);
  await composer.evaluate(element => element.setSelectionRange(12, 20));
  await goal.press('Enter');
  const editGoal = goalPanel.getByRole('button', { name: '编辑', exact: true });
  const saveGoal = goalPanel.getByRole('button', { name: '保存目标' });
  const goalInput = goalPanel.getByRole('textbox', { name: '目标', exact: true });
  const goalBudget = goalPanel.getByRole('spinbutton', { name: 'Token 预算' });
  const goalText = goalPanel.locator('.goal-objective');
  assert.equal(await goalText.textContent(), '验证会话目标');
  assert.equal(await goalInput.count(), 0);
  await editGoal.press('Enter');
  assert.ok(await goalInput.evaluate(field => field === document.activeElement));
  const goalObjective = goal.locator('#goal-strip-objective');
  const shortRtlGoal = 'راجع السجل';
  await goalInput.fill(shortRtlGoal);
  await saveGoal.press('Enter');
  await goal.getByText(shortRtlGoal, { exact: true }).waitFor();
  assert.ok(await goalObjective.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const icon = element.previousElementSibling.getBoundingClientRect();
    const status = element.nextElementSibling.getBoundingClientRect();
    return bounds.left - icon.right <= 10 && status.left - bounds.right > bounds.width;
  }), 'A short Arabic objective should sit next to the Goal icon.');
  await editGoal.press('Enter');
  const rtlGoal = 'راجع حالة Windows وEL8، واحفظ موضع القراءة قبل المتابعة. '.repeat(8).trim();
  await goalInput.fill(rtlGoal);
  await saveGoal.press('Enter');
  await goal.getByText(rtlGoal, { exact: true }).waitFor();
  assert.equal(await goalText.evaluate(element => getComputedStyle(element).direction), 'rtl');
  assert.ok(await goalObjective.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const start = document.createRange();
    start.setStart(element.firstChild, 0);
    start.setEnd(element.firstChild, 1);
    const first = start.getBoundingClientRect();
    const icon = element.previousElementSibling.getBoundingClientRect();
    const status = element.nextElementSibling.getBoundingClientRect();
    return getComputedStyle(element).direction === 'rtl' && element.scrollWidth > element.clientWidth &&
      first.left >= bounds.left && Math.abs(first.right - bounds.right) <= 4 &&
      icon.right < bounds.left && bounds.right < status.left;
  }), 'The clipped Goal should retain its Arabic start with the icon and status in their original positions.');
  if (screenshot) {
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-goal-rtl.png') });
    const objectiveText = page.locator('#goal-strip-objective, #goal-panel .goal-objective');
    const setDirection = direction => objectiveText.evaluateAll((nodes, value) => {
      for (const node of nodes) node.setAttribute('dir', value);
    }, direction);
    await setDirection('ltr');
    try {
      await page.screenshot({ path: screenshot.replace(/\.png$/, '-goal-rtl-before.png') });
    } finally {
      await setDirection('auto');
    }
  }
  await editGoal.press('Enter');
  assert.equal(await goalInput.evaluate(element => getComputedStyle(element).direction), 'rtl');
  const longGoal = Array.from({ length: 10 }, (_, index) =>
    `第 ${index + 1} 项。对照窗口尺寸、输入响应与会话恢复，记录对应的验收证据。`).join('\n');
  await goalInput.fill(longGoal);
  assert.equal(await goalInput.evaluate(element => getComputedStyle(element).direction), 'ltr');
  await goalBudget.fill('40000');
  await saveGoal.press('Enter');
  await goalText.waitFor();
  assert.equal(await goalText.textContent(), longGoal);
  assert.ok(await editGoal.evaluate(button => button === document.activeElement));
  await goal.getByText('已暂停', { exact: true }).waitFor();
  const compactGoal = await goalPanel.evaluate(panel => {
    const bounds = panel.getBoundingClientRect();
    const timeline = document.querySelector('.timeline').getBoundingClientRect();
    const card = document.querySelector('.goal-strip').getBoundingClientRect();
    const close = panel.querySelector('header button').getBoundingClientRect();
    const body = panel.querySelector('.agent-panel-content');
    const actions = panel.querySelector('.goal-actions');
    const hit = document.elementFromPoint(close.left + close.width / 2, close.top + close.height / 2);
    const actionsVisible = [...actions.querySelectorAll('button')].every(button => {
      const rect = button.getBoundingClientRect();
      return rect.height >= 28 && button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    });
    return { fits: bounds.top >= timeline.top + 34 && bounds.bottom < card.top,
      fillsColumn: Math.abs(bounds.left - card.left) <= 1 && Math.abs(bounds.right - card.right) <= 1,
      scrolls: body.scrollTop === 0 && body.scrollHeight > body.clientHeight,
      closeVisible: panel.querySelector('header button').contains(hit),
      actionsVisible: actionsVisible && actions.getBoundingClientRect().top > body.getBoundingClientRect().top };
  });
  assert.deepEqual(compactGoal, {
    fits: true, fillsColumn: true, scrolls: true, closeVisible: true, actionsVisible: true,
  });
  assert.equal(await draftHeight(), 46);
  const goalViewport = goalPanel.locator('.agent-panel-content');
  const goalReadingHeight = () => goalViewport.evaluate(element => {
    const panelTop = element.closest('.agent-panel').getBoundingClientRect().top;
    const timelineTop = document.querySelector('.timeline').getBoundingClientRect().top;
    return element.clientHeight + panelTop - timelineTop;
  });
  const largerGoalReading = await goalReadingHeight();
  await composer.evaluate(element => { element.style.maxHeight = 'max(48px, min(156px, 25cqb))'; });
  try {
    assert.equal(await draftHeight(), originalDraftHeight);
    const originalGoalReading = await goalReadingHeight();
    assert.ok(largerGoalReading - originalGoalReading >= 32);
    console.log(`Conversation and Goal reading height with the terminal open: ${originalGoalReading} → ${largerGoalReading} CSS px.`);
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-goal-compact-before.png') });
  } finally {
    await composer.evaluate(element => element.style.removeProperty('max-height'));
  }
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-goal-compact.png') });
  if (!process.env.SPAN_TEST_SSH_ALIAS) {
    const { tray, removeButtons } = await attachReviewFiles();
    await dismissGoal.focus();
    const compact = await tray.evaluate(element => ({ height: element.clientHeight, scrollable: element.scrollHeight > element.clientHeight }));
    assert.deepEqual(compact, { height: 28, scrollable: true });
    assert.equal(await draftHeight(), 24);
    const readingSpace = () => goalViewport.evaluate(element => {
      const panel = element.closest('.agent-panel');
      const timeline = document.querySelector('.timeline');
      const abovePanel = panel.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
      const style = getComputedStyle(element);
      const objectiveHeight = element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      const objectiveLineHeight = parseFloat(getComputedStyle(element.querySelector('.goal-objective')).lineHeight);
      return { abovePanel, objectiveHeight, objectiveLineHeight, scrolls: element.scrollHeight > element.clientHeight };
    });
    const compactReading = await readingSpace();
    assert.ok(compactReading.scrolls && compactReading.objectiveHeight >= 2 * compactReading.objectiveLineHeight);
    await tray.evaluate(element => { element.style.maxHeight = '56px'; });
    try {
      const fullTray = await readingSpace();
      assert.ok(compactReading.abovePanel + compactReading.objectiveHeight - fullTray.abovePanel - fullTray.objectiveHeight >= 22,
        'The compact attachment tray must make room for another line of the conversation or goal.');
    } finally {
      await tray.evaluate(element => { element.style.removeProperty('max-height'); });
    }
    const originalSpacing = await page.addStyleTag({ content: `
      #goal-panel { --panel-height: max(128px, calc(100% - 64px)); }
      #goal-panel > header, #goal-panel :is(.goal-actions, .agent-panel-content) { padding-block: 4px; }
    ` });
    try {
      const original = await readingSpace();
      assert.ok(compactReading.abovePanel + compactReading.objectiveHeight - original.abovePanel - original.objectiveHeight >= 10,
        'Goal spacing should free room for reading while the action buttons stay reachable.');
    } finally {
      await originalSpacing.evaluate(element => element.remove());
    }
    const fullGoalLayout = await page.addStyleTag({ content: `
      #goal-panel { --panel-height: 400px; }
      #goal-panel .agent-panel-content { padding-block: 8px; }
      .composer-wrap:has(#goal-panel) .composer textarea { min-height: 32px; max-height: 46px; }
    ` });
    try {
      const fullPanel = await readingSpace();
      assert.ok(compactReading.abovePanel - fullPanel.abovePanel >= 22,
        'The conversation should keep at least one extra line above the expanded goal.');
      console.log(`Conversation space above the goal: ${fullPanel.abovePanel} → ${compactReading.abovePanel} CSS px.`);
      if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-goal-compact-attachments-before.png') });
    } finally {
      await fullGoalLayout.evaluate(element => element.remove());
    }
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-goal-compact-attachments.png') });
    await removeButtons.at(-1).focus();
    assert.ok(await tray.evaluate(element => element.clientHeight > 28 && element.contains(document.activeElement)));
    assert.equal(await draftHeight(), 24);
    for (const button of removeButtons) await button.press('Enter');
    await tray.waitFor({ state: 'detached' });
    await dismissGoal.focus();
    assert.equal(await composer.inputValue(), longDraft);
  }
  await goalPanel.getByRole('button', { name: '继续', exact: true }).click();
  await goal.getByText('进行中', { exact: true }).waitFor();
  await goalPanel.getByRole('button', { name: '暂停', exact: true }).click();
  await goal.getByText('已暂停', { exact: true }).waitFor();
  await editGoal.click();
  const editorFits = await goalInput.evaluate(field => {
    const editor = field.closest('form');
    const budget = editor.querySelector('input[type="number"]');
    const save = editor.querySelector('button[type="submit"]');
    const rect = control => control.getBoundingClientRect();
    const reachable = control => {
      const { x, y, width, height } = rect(control);
      return control.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    };
    const budgetTop = rect(budget).top;
    const scrollTop = field.scrollTop;
    field.scrollTop = field.scrollHeight;
    const scrolls = field.scrollTop > scrollTop && rect(budget).top === budgetTop;
    field.scrollTop = scrollTop;
    return scrolls && field.clientHeight >= 42 && reachable(field) && reachable(budget) && reachable(save)
      && Math.abs(rect(budget).top - rect(save).top) <= 1;
  });
  assert.ok(editorFits, 'The editor scrolls independently and the budget and save stay in the same visible row');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-goal-editor-compact.png') });
  await goalInput.press('Tab');
  assert.ok(await goalBudget.evaluate(field => field === document.activeElement));
  if (!process.env.SPAN_TEST_SSH_ALIAS) {
    await goalInput.fill('验收延迟目标保存。');
    await saveGoal.press('Enter');
    await goalPanel.getByText('320 / 40,000 tokens', { exact: true }).waitFor();
    const newer = '确认后保留的目标草稿。';
    await goalInput.fill(newer);
    await goalBudget.fill('64000');
    await goalInput.focus();
    await goalInput.evaluate(field => field.setSelectionRange(2, 6));
    await writeFile(join(profile, 'goal-save'), '');
    await goal.getByText('验收延迟目标保存。', { exact: true }).waitFor();
    await goalPanel.locator('button[type="submit"][aria-disabled="false"]').waitFor();
    assert.equal(await goalInput.inputValue(), newer);
    assert.equal(await goalBudget.inputValue(), '64000');
    assert.deepEqual(await goalInput.evaluate(field => [
      field === document.activeElement, field.selectionStart, field.selectionEnd,
    ]), [true, 2, 6]);
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-goal-edit.png') });
    await saveGoal.press('Enter');
    await goalPanel.getByText(newer, { exact: true }).waitFor();
    await goalPanel.getByText('320 / 64,000 tokens', { exact: true }).waitFor();
    await editGoal.press('Enter');
    await goalBudget.fill('');
    await saveGoal.press('Enter');
    await goalText.waitFor();
    await goal.getByText('已暂停', { exact: true }).waitFor();
    await goalPanel.getByText('320 tokens', { exact: true }).waitFor();
  }
  await dismissGoal.press('Escape');
  await goalPanel.waitFor({ state: 'detached' });
  assert.ok(await goal.evaluate(button => button === document.activeElement));
  assert.equal(await draftHeight(), originalDraftHeight);
  assert.deepEqual(await composer.evaluate(element => [element.value, element.selectionStart, element.selectionEnd]),
    [longDraft, 12, 20]);
  await composer.fill('/goal edit');
  await composer.press('Enter');
  assert.ok(await goalInput.evaluate(field => field === document.activeElement));
  await goalInput.press('Escape');
  await goalPanel.waitFor({ state: 'detached' });
  assert.ok(await composer.evaluate(field => field === document.activeElement));
  await composer.fill('/');
  const commandList = page.getByRole('listbox', { name: '会话命令' });
  await commandList.waitFor();
  assert.ok(await commandList.getByRole('option').count() > 8);
  const compactCommand = commandList.getByRole('option').filter({ hasText: '/compact' });
  const reviewCommand = commandList.getByRole('option').filter({ hasText: '/review' });
  await compactCommand.waitFor();
  await reviewCommand.waitFor();
  const commandLayout = () => commandList.evaluate(list => {
    const rows = [...list.querySelectorAll('button')];
    const bounds = element => element.getBoundingClientRect();
    const centers = (a, b) => Math.abs((a.top + a.bottom) - (b.top + b.bottom)) <= 4;
    const onOneLine = row => centers(bounds(row.querySelector('strong')), bounds(row.querySelector('small')));
    const shortcutEnds = [...list.querySelectorAll('.command-content > code')].map(code => bounds(code).right);
    const listBounds = bounds(list);
    const visibleRows = rows.filter(row => bounds(row).top >= listBounds.top && bounds(row).bottom <= listBounds.bottom);
    const longRow = rows.find(row => row.querySelector('code')?.textContent === '/delete');
    const longDescription = longRow.querySelector('small');
    return {
      singleLine: rows.every(onOneLine),
      firstRowsInline: rows.slice(0, 4).every(onOneLine),
      longDescriptionWrapped: !onOneLine(longRow) && longDescription.scrollWidth === longDescription.clientWidth
        && Math.abs(bounds(longDescription).left - bounds(longRow.querySelector('strong')).left) <= 1,
      alignedShortcuts: Math.max(...shortcutEnds) - Math.min(...shortcutEnds) <= 1,
      fits: list.scrollWidth === list.clientWidth && listBounds.left >= 0 && listBounds.right <= innerWidth,
      visibleRows: visibleRows.length,
    };
  });
  const standardCommands = await commandLayout();
  assert.ok(standardCommands.singleLine && standardCommands.alignedShortcuts && standardCommands.fits);
  await captureZoomedWindow(page, '-commands');
  for (let index = 1, count = await commandList.locator('button').count(); index < count; index++) await composer.press('ArrowDown');
  const activeCommandVisible = () => commandList.locator('button[aria-selected="true"]').evaluate(button => {
    const item = button.getBoundingClientRect(), list = button.parentElement.getBoundingClientRect();
    return item.top >= list.top && item.bottom <= list.bottom;
  });
  assert.ok(await activeCommandVisible());
  await composer.press('Escape');
  await composer.fill('');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(() => innerWidth === 592 && innerHeight === 416);
  await grip.press('End');
  await composer.fill('/');
  await commandList.waitFor();
  const narrowCommands = await commandLayout();
  assert.ok(narrowCommands.firstRowsInline && narrowCommands.longDescriptionWrapped && narrowCommands.alignedShortcuts &&
    narrowCommands.fits && narrowCommands.visibleRows >= 5, `Keep five full commands and wrap long descriptions at 125%: ${JSON.stringify(narrowCommands)}`);
  await captureZoomedWindow(page, '-commands-125');
  console.log(`The narrow command menu shows ${narrowCommands.visibleRows} complete entries at 125%.`);
  await reviewCommand.hover();
  await composer.press('ArrowDown');
  const commandSelection = await commandList.evaluate(list => {
    const active = list.querySelector('button[aria-selected="true"]');
    const hovered = list.querySelector('button:hover');
    const marker = getComputedStyle(active, '::before');
    return {
      active: active.querySelector('code').textContent,
      hovered: hovered?.querySelector('code').textContent,
      fill: getComputedStyle(active).backgroundColor !== 'rgba(0, 0, 0, 0)',
      marker: marker.content === '""' && marker.inlineSize === '2px' && marker.backgroundColor === 'rgb(194, 219, 201)',
      hoverOutline: hovered && getComputedStyle(hovered).backgroundColor === 'rgba(0, 0, 0, 0)' &&
        getComputedStyle(hovered).outlineStyle === 'solid',
    };
  });
  assert.deepEqual(commandSelection, { active: '/reasoning', hovered: '/review', fill: true, marker: true, hoverOutline: true });
  assert.equal(await composer.getAttribute('aria-activedescendant'),
    await commandList.locator('button[aria-selected="true"]').getAttribute('id'));
  await captureZoomedWindow(page, '-commands-navigation-125');
  await composer.press('ArrowUp');
  await composer.press('ArrowUp');
  assert.ok(await activeCommandVisible());
  await composer.fill('/压缩');
  assert.equal(await commandList.getByRole('option').count(), 1);
  await compactCommand.waitFor();
  assert.match(await compactCommand.getAttribute('title'), /压缩上下文.*\/compact/);
  await composer.press('Tab');
  assert.equal(await composer.inputValue(), '/compact ');
  await composer.press('Escape');
  await grip.dblclick();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2));
  await page.waitForFunction(() => innerWidth === 370 && innerHeight === 260);
  await goal.waitFor();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const goalAtHighZoom = await goal.boundingBox();
  await composer.fill('/');
  await composer.press('ArrowDown');
  assert.ok(await activeCommandVisible());
  const highZoomCommands = await commandLayout();
  assert.ok(highZoomCommands.fits && highZoomCommands.visibleRows >= 3,
    `Keep three full commands visible at 200% with the terminal and goal open: ${JSON.stringify(highZoomCommands)}`);
  assert.deepEqual(await goal.boundingBox(), goalAtHighZoom);
  await captureZoomedWindow(page, '-commands-200');
  await composer.press('Escape');
  await commandList.waitFor({ state: 'detached' });
  assert.ok(await goal.evaluate(button => {
    const { left, top, width, height } = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  }), 'Closing the command menu makes the goal available in the same position.');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), goalWindowSize);
  await page.waitForFunction(([width, height]) => Math.abs(innerWidth - width) <= 2 && Math.abs(innerHeight - height) <= 2, goalWindowSize);
  await writeFile(join(profile, 'hold-layout-review'), '');
  await composer.fill('验证流式会话与底部终端。');
  await composer.press('Enter');
  const liveReasoning = page.getByRole('button', { name: '实时任务进度' });
  const archivedReasoning = transcript.locator('[data-card="reasoning"]');
  const liveElement = await liveReasoning.elementHandle();
  const liveRect = await liveElement.evaluate(element => element.getBoundingClientRect().toJSON());
  assert.ok(await liveElement.evaluate(element => {
    const preview = element.querySelector('.reasoning-preview').textContent;
    return [...document.querySelectorAll('.timeline [data-card="reasoning"] summary')]
      .every(summary => !summary.textContent.includes(preview));
  }));
  assert.equal(await page.locator('#reasoning-panel').count(), 0);
  const reasoningJump = page.getByRole('button', { name: '滚到最新消息' });
  const agentToggle = page.getByRole('button', { name: '功能菜单', exact: true });
  const jumpPlacement = () => reasoningJump.evaluate(button => {
    const conversation = button.closest('.conversation');
    const { top, bottom, left, right } = button.getBoundingClientRect();
    const x = (left + right) / 2, y = (top + bottom) / 2;
    if (!button.matches('.conversation > .transcript-area > .transcript-jump-slot > button') ||
      !button.contains(document.elementFromPoint(x, y))) return false;
    const timeline = conversation.querySelector('.timeline').getBoundingClientRect();
    const controls = [...conversation.querySelectorAll('.approval, .reasoning-strip, .goal-strip, .composer')]
      .find(element => element.getClientRects().length).getBoundingClientRect();
    const clearance = Math.min(top - timeline.bottom, controls.top - bottom);
    const roomy = conversation.getBoundingClientRect().height >= 420;
    return clearance >= (roomy ? 5.5 : 3.5) &&
      Math.abs(right - left - (roomy ? 28 : 24)) <= 0.5 &&
      Math.abs(x - (timeline.left + timeline.right) / 2) <= 1;
  });
  const toolbarBeforeScrolling = await page.locator('.composer-bar').boundingBox();
  const viewportBeforeScrolling = await transcript.boundingBox();
  assert.equal(await reasoningJump.count(), 0);
  await transcript.hover({ position: { x: 12, y: 80 } });
  const beforeReasoningScroll = await transcript.evaluate(element => element.scrollTop);
  await page.mouse.wheel(0, -640);
  await page.waitForFunction(previous => {
    const element = document.querySelector('.timeline');
    return previous - element.scrollTop >= 400 && element.scrollHeight - element.clientHeight - element.scrollTop >= 400;
  }, beforeReasoningScroll);
  await reasoningJump.waitFor();
  assert.ok(await jumpPlacement(), 'The centered jump button leaves visible space above and below it');
  assert.deepEqual(await page.locator('.composer-bar').boundingBox(), toolbarBeforeScrolling);
  assert.deepEqual(await transcript.boundingBox(), viewportBeforeScrolling,
    'Showing the jump button keeps the reading viewport fixed');
  const jumpDots = reasoningJump.locator('.jump-dots');
  const jumpArrow = reasoningJump.locator('.jump-arrow');
  await page.mouse.move(0, 0);
  await jumpDots.waitFor();
  assert.equal(await reasoningJump.getAttribute('aria-description'), '任务仍在运行');
  assert.deepEqual(await jumpDots.evaluate(element => [...element.children].map(dot => {
    const style = getComputedStyle(dot);
    return [style.animationName, style.animationDelay];
  })), [['jump-dot', '0s'], ['jump-dot', '0.12s'], ['jump-dot', '0.24s']]);
  const runningJumpBounds = await reasoningJump.boundingBox();
  await captureZoomedWindow(page, '-jump-running-100');
  const historyTop = await transcript.evaluate(timeline => timeline.scrollTop);
  const waitForJumpMotion = name => page.waitForFunction(expected => {
    const dots = [...document.querySelectorAll('.transcript-jump .jump-dots i')];
    return dots.length === 3 && dots.every(dot => getComputedStyle(dot).animationName === expected &&
      dot.getAnimations().length === (expected === 'none' ? 0 : 1));
  }, name, { polling: 50 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
  try {
    await waitForJumpMotion('none');
    assert.ok(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized()));
  } finally {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].restore());
  }
  await waitForJumpMotion('jump-dot');
  await jumpDots.waitFor();
  assert.equal(await transcript.evaluate(timeline => timeline.scrollTop), historyTop);
  assert.deepEqual(await reasoningJump.boundingBox(), runningJumpBounds);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  try {
    await jumpDots.waitFor();
    assert.ok(await jumpDots.evaluate(element => [...element.children].every(dot => getComputedStyle(dot).animationName === 'none')));
  } finally {
    await page.emulateMedia({ reducedMotion: null });
  }
  await reasoningJump.hover();
  await jumpArrow.waitFor();
  await jumpDots.waitFor({ state: 'hidden' });
  assert.ok(await jumpPlacement(), 'Hover keeps the arrow in the same centered control');
  assert.ok(await reasoningJump.evaluate(button => getComputedStyle(button).backgroundColor.startsWith('rgb(')),
    'The hovered circle has an opaque surface');
  assert.deepEqual(await reasoningJump.boundingBox(), runningJumpBounds);
  await captureZoomedWindow(page, '-jump-arrow-100');
  await page.mouse.move(0, 0);
  await jumpDots.waitFor();
  await liveReasoning.press('Shift+Tab');
  assert.ok(await reasoningJump.evaluate(button => button.matches(':focus-visible')));
  await jumpArrow.waitFor();
  await composer.focus();
  const reasoningAnchor = await transcript.evaluate(element => element.scrollTop);
  const liveGoalRect = await goal.boundingBox();
  await composer.fill('/goal resume');
  await composer.press('Enter');
  await goal.getByText('进行中', { exact: true }).waitFor();
  await liveReasoning.getByText('确认目标卡片和输入区之间的间距。', { exact: true }).waitFor();
  assert.ok(await liveElement.evaluate((element, initial) => {
    const rect = element.getBoundingClientRect();
    const goalRect = element.nextElementSibling.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return element.contains(hit) && rect.y === initial.y && rect.height === initial.height
      && rect.x === goalRect.x && rect.width === goalRect.width && rect.bottom < goalRect.top;
  }, liveRect));
  assert.deepEqual(await goal.boundingBox(), liveGoalRect);
  assert.equal(await transcript.evaluate(element => element.scrollTop), reasoningAnchor);
  if (screenshot) {
    await checkTranscriptEdge(app, page, transcript, screenshot);
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-reasoning.png') });
  }
  const steerWhileReading = '保持历史阅读位置，继续核对。';
  await composer.fill(steerWhileReading);
  await composer.press('Enter');
  await page.getByRole('status').filter({ hasText: '已追加' }).waitFor();
  await reasoningJump.waitFor();
  assert.equal(await composer.inputValue(), '');
  assert.ok(Math.abs(await transcript.evaluate(element => element.scrollTop) - reasoningAnchor) <= 2);
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-steer-while-reading.png') });
  await liveReasoning.press('Enter');
  const reasoningPanel = page.getByRole('region', { name: '任务过程' });
  const reasoningBody = reasoningPanel.getByRole('group', { name: '任务过程详情' });
  await reasoningBody.locator('ul ul').getByText('保留列表缩进', { exact: true }).waitFor();
  await reasoningBody.getByText('再确认工具结果和最终回复的前后顺序。', { exact: true }).waitFor();
  await reasoningBody.getByText('确认目标卡片和输入区之间的间距。', { exact: false }).waitFor();
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-expanded.png') });
  const summaryLayout = await reasoningPanel.evaluate(panel => {
    const [earlier, later] = panel.querySelectorAll('.reasoning-sections');
    const [first, second] = earlier.querySelectorAll('.prose');
    const x = element => element.getBoundingClientRect().left;
    const title = panel.querySelector('header strong');
    const list = first.querySelector('ul');
    const indent = x(list.querySelector(':scope > li > ul > li')) - x(list.querySelector(':scope > li'));
    return {
      aligned: Math.abs(x(title) - x(first)) <= 1 && Math.abs(x(first) - x(second)) <= 1,
      nested: indent >= 16 && indent <= 23,
      groups: getComputedStyle(earlier).borderTopWidth === '0px' && getComputedStyle(later).borderTopWidth === '1px',
      aboveStrip: panel.getBoundingClientRect().bottom <= document.querySelector('.reasoning-strip').getBoundingClientRect().top,
    };
  });
  assert.deepEqual(summaryLayout, { aligned: true, nested: true, groups: true, aboveStrip: true });
  await reasoningPanel.getByRole('button', { name: '关闭面板' }).press('Tab');
  assert.ok(await reasoningBody.evaluate(element => element === document.activeElement));
  await reasoningBody.press('Escape');
  await reasoningPanel.waitFor({ state: 'detached' });
  assert.ok(await liveReasoning.evaluate(element => element === document.activeElement));
  assert.ok(Math.abs(await transcript.evaluate(element => element.scrollTop) - reasoningAnchor) <= 2);

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
  await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520);
  await composer.fill(longDraft);
  assert.equal(await draftHeight(), originalDraftHeight);
  const currentProgress = await liveReasoning.locator('bdi').textContent();
  await liveReasoning.press('Enter');
  await reasoningBody.getByText('保留列表缩进', { exact: true }).waitFor();
  const compactProgress = reasoningPanel.locator('.reasoning-panel-progress');
  await compactProgress.getByText(currentProgress, { exact: true }).waitFor();
  await liveReasoning.waitFor({ state: 'hidden' });
  const draftPreview = page.locator('.composer-draft-preview');
  await draftPreview.waitFor();
  assert.equal(await draftPreview.textContent(), longDraft.split('\n')[0] + '…');
  assert.equal(await draftHeight(), 24);
  assert.ok(await reasoningPanel.evaluate(panel => {
    const jump = document.querySelector('.transcript-jump');
    const card = document.querySelector('.goal-strip');
    const form = document.querySelector('.composer');
    const box = element => element.getBoundingClientRect();
    const timeline = document.querySelector('.timeline');
    return box(panel).bottom <= box(jump).top && box(jump).bottom < box(card).top &&
      box(card).bottom < box(form).top && box(panel).left === box(form).left && box(panel).top >= box(timeline).top + 34;
  }));
  const compactReadingHeight = () => reasoningPanel.evaluate(panel => {
    const detail = panel.querySelector('.agent-panel-content');
    const style = getComputedStyle(detail);
    const detailHeight = detail.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    return panel.getBoundingClientRect().top - document.querySelector('.timeline').getBoundingClientRect().top + detailHeight;
  });
  const unifiedReadingHeight = await compactReadingHeight();
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-reasoning-compact-draft.png') });
  const previousLayout = await page.addStyleTag({ content: `
    .reasoning-strip[aria-expanded="true"] { display: flex; }
    #reasoning-panel .reasoning-panel-progress { display: none; }
    .composer-wrap:has(#reasoning-panel) .composer-input > textarea:not(:focus) {
      min-height: 32px; max-height: 46px;
    }
    .composer-wrap:has(#reasoning-panel) .composer-input > textarea:not(:focus):has(+ .composer-draft-preview) { opacity: 1; }
    .composer-wrap:has(#reasoning-panel) .composer-input > textarea:not(:focus) + .composer-draft-preview {
      display: none;
    }
  ` });
  try {
    const previousReadingHeight = await compactReadingHeight();
    assert.ok(unifiedReadingHeight - previousReadingHeight >= 38,
      `The combined reading area should gain at least 38 CSS px: ${previousReadingHeight} → ${unifiedReadingHeight}`);
    console.log(`Compact reasoning and transcript reading area: ${previousReadingHeight} → ${unifiedReadingHeight} CSS px.`);
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-reasoning-compact-draft-before.png') });
  } finally {
    await previousLayout.evaluate(element => element.remove());
  }
  await composer.focus();
  assert.equal(await draftHeight(), 46);
  await composer.evaluate(element => element.setSelectionRange(2, 8));
  await reasoningPanel.getByRole('button', { name: '关闭面板' }).focus();
  await draftPreview.waitFor();
  await composer.click();
  assert.deepEqual(await composer.evaluate(element => [element.selectionStart, element.selectionEnd]), [2, 8]);
  assert.equal(await composer.inputValue(), longDraft);
  await reasoningPanel.getByRole('button', { name: '关闭面板' }).focus();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(() => innerWidth === 592 && innerHeight === 416);
  await compactProgress.getByText(currentProgress, { exact: true }).waitFor();
  await compactProgress.locator('svg').waitFor();
  await reasoningPanel.locator('header > strong').waitFor({ state: 'hidden' });
  await liveReasoning.waitFor({ state: 'hidden' });
  assert.ok(await jumpPlacement(), 'The centered jump button stays reachable with process details open at 125%');
  assert.ok(await reasoningPanel.evaluate(panel => {
    const bounds = panel.getBoundingClientRect();
    const above = bounds.top - document.querySelector('.timeline').getBoundingClientRect().top;
    const close = panel.querySelector('header button').getBoundingClientRect();
    const send = document.querySelector('.composer .send').getBoundingClientRect();
    return above >= 30 && panel.querySelector('.agent-panel-content').clientHeight >= 42
      && bounds.right <= innerWidth && close.width > 0 && close.right <= bounds.right
      && send.width > 0 && send.right <= innerWidth;
  }), 'Keep room for the conversation and the process details with the terminal open at 125%.');
  assert.ok(await page.locator('.composer-bar').evaluate(bar => {
    const name = bar.querySelector('.composer-model-name');
    const stop = bar.querySelector('.stop');
    const send = bar.querySelector('button[type="submit"]');
    return name.clientWidth > 0 && name.scrollWidth <= name.clientWidth && stop && send
      && stop.getBoundingClientRect().right <= send.getBoundingClientRect().left
      && send.getBoundingClientRect().right <= bar.getBoundingClientRect().right + 1;
  }), 'The selected model and both actions fit in a running turn at 125% zoom');
  await captureZoomedWindow(page, '-reasoning-compact-125');
  await composer.focus();
  assert.equal(await draftHeight(), 46);
  await page.getByRole('button', { name: '主机', exact: true }).focus();
  assert.equal(await draftHeight(), 24);
  assert.equal(await composer.inputValue(), longDraft);
  await reasoningBody.press('Escape');
  await liveReasoning.waitFor();
  assert.ok(await liveReasoning.evaluate(element => element === document.activeElement));
  assert.ok(await jumpPlacement(), 'At 125% the jump button fits between the transcript and composer without covering text');
  await jumpDots.waitFor();
  const compactMenuIcon = agentToggle.locator('.agent-menu-icon');
  await compactMenuIcon.waitFor();
  assert.equal(await compactMenuIcon.locator('circle').count(), 0,
    'The compact feature menu uses a different symbol from the running jump indicator');
  assert.equal(await agentToggle.getAttribute('title'), '功能菜单');
  await composer.focus();
  await composer.evaluate(element => element.setSelectionRange(2, 8));
  const jumpDraftHeight = await draftHeight();
  await captureZoomedWindow(page, '-jump-running-125');
  await reasoningJump.hover();
  await jumpArrow.waitFor();
  await captureZoomedWindow(page, '-jump-arrow-125');
  const jumpBounds = await reasoningJump.boundingBox();
  await page.mouse.down();
  try {
    assert.ok(await composer.evaluate(element => element === document.activeElement),
      'Pressing the jump button leaves the long draft focused until the click activates it');
    assert.deepEqual(await reasoningJump.boundingBox(), jumpBounds);
    assert.ok(await jumpPlacement(), 'The pressed jump button stays outside the composer at 125%');
  } finally {
    await page.mouse.up();
  }
  await reasoningJump.waitFor({ state: 'detached' });
  await page.waitForFunction(() => {
    const element = document.querySelector('.timeline');
    return element.scrollHeight - element.clientHeight - element.scrollTop < 40;
  });
  assert.ok(await composer.evaluate(element => element === document.activeElement),
    'Clicking the jump keeps the composer focused for continued typing.');
  assert.equal(await draftHeight(), jumpDraftHeight, 'Jumping with the mouse keeps the draft expanded.');
  assert.equal(await composer.inputValue(), longDraft);
  assert.deepEqual(await composer.evaluate(element => [element.selectionStart, element.selectionEnd]), [2, 8]);
  await transcript.hover({ position: { x: 12, y: 24 } });
  await page.mouse.wheel(0, -640);
  await reasoningJump.waitFor();
  const compactTerminalHeight = await page.locator('.terminal-panel').evaluate(panel => panel.clientHeight);
  await goal.press('Enter');
  await goal.waitFor({ state: 'hidden' });
  await goalPanel.locator('header .goal-panel-status').getByText('进行中', { exact: true }).waitFor();
  await composer.focus();
  assert.equal(await draftHeight(), 46);
  assert.ok(await jumpPlacement(), 'The centered jump button stays reachable with Goal details open at 125%');
  const zoomedGoal = await goalPanel.evaluate(panel => {
    const above = panel.getBoundingClientRect().top - document.querySelector('.timeline').getBoundingClientRect().top;
    const details = panel.querySelector('.agent-panel-content');
    return { above, detail: details.clientHeight - 4, line: parseFloat(getComputedStyle(details.querySelector('.goal-objective')).lineHeight) };
  });
  await captureZoomedWindow(page, '-goal-jump-125');
  assert.ok(zoomedGoal.above >= 34 && zoomedGoal.detail >= zoomedGoal.line,
    `Goal and conversation reading space with a long draft and a visible terminal at 125%: ${JSON.stringify(zoomedGoal)}`);
  await editGoal.press('Enter');
  await goalInput.fill(longGoal);
  const zoomedEditor = await goalInput.evaluate(field => ({ focused: field === document.activeElement, height: field.clientHeight }));
  assert.ok(zoomedEditor.focused && zoomedEditor.height >= 42,
    `Goal editor reading space and focus at 125%: ${JSON.stringify(zoomedEditor)}`);
  assert.ok(await jumpPlacement(), 'The centered jump button stays reachable while editing a Goal at 125%');
  await goalInput.press('Escape');
  await goalPanel.waitFor({ state: 'detached' });
  assert.ok(await goal.evaluate(button => button === document.activeElement));
  assert.equal(await draftHeight(), 24);
  assert.equal(await composer.inputValue(), longDraft);
  await draftPreview.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.terminal-panel').evaluate(panel => panel.clientHeight), compactTerminalHeight);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2));
  await page.waitForFunction(() => innerWidth === 370 && innerHeight === 260);
  await checkCompactComposer(page, 2);
  await checkCompactTitlebar(page);
  const compactCatalog = page.getByTestId('session-catalog');
  const compactSelection = compactCatalog.locator('.catalog-session[aria-current="true"]');
  const catalogLayout = await compactSelection.evaluate(session => {
    const workspace = session.closest('.catalog-group').querySelector('.catalog-workspace');
    const catalog = session.closest('.workspaces');
    const workspaceName = workspace.querySelector('span');
    const sessionName = session.querySelector('span');
    const chevron = workspace.querySelector('.group-chevron');
    const rect = element => element.getBoundingClientRect();
    const arrow = rect(chevron);
    const target = document.elementFromPoint((arrow.left + arrow.right) / 2, (arrow.top + arrow.bottom) / 2);
    const fits = label => label.clientWidth > 0 && label.scrollWidth === label.clientWidth;
    return {
      workspace: workspaceName.textContent,
      session: sessionName.textContent,
      namesFit: fits(workspaceName) && fits(sessionName),
      rowsVisible: rect(workspace).top >= rect(catalog).top && rect(session).bottom <= rect(catalog).bottom,
      nested: rect(sessionName).left - rect(workspaceName).left >= 6,
      expandTarget: arrow.width > 0 && arrow.left > rect(workspaceName).right && workspace.contains(target),
    };
  });
  assert.ok(catalogLayout.namesFit && catalogLayout.rowsVisible && catalogLayout.nested && catalogLayout.expandTarget,
    `At 200% the workspace and current session fit beside the scroll bar: ${JSON.stringify(catalogLayout)}`);
  assert.equal(await dockHeight(), 50);
  const compactTranscriptHeight = await transcript.evaluate(element => element.clientHeight);
  assert.ok(compactTranscriptHeight >= 18,
    `The running composer leaves room for a line above the compact terminal: ${compactTranscriptHeight}px.`);
  await dockGrip.press('End');
  assert.equal(await dockHeight(), 60, 'The terminal can still use its former height at 200%.');
  assert.equal(await transcript.evaluate(element => element.clientHeight), compactTranscriptHeight - 10);
  await dockGrip.press('Enter');
  assert.equal(await dockHeight(), 50);
  assert.equal(await transcript.evaluate(element => element.clientHeight), compactTranscriptHeight);
  await page.waitForFunction(() => {
    const host = document.querySelector('#workbench-terminal .terminal-canvas');
    const frame = host.getBoundingClientRect();
    const screen = host.querySelector('.xterm-screen')?.getBoundingClientRect();
    const rows = host.querySelector('.xterm-rows');
    return screen?.height > 0 && screen.bottom <= frame.bottom - 1.5 &&
      rows && [...rows.children].some(row => row.textContent.trim());
  }, null, { timeout: 5000 });
  assert.ok(await jumpPlacement(), 'At 200% the jump has its own row below the history and above the running composer.');
  await page.mouse.move(0, 0);
  await jumpDots.waitFor();
  await captureZoomedWindow(page, '-jump-running-200');
  const compactJumpBounds = await reasoningJump.boundingBox();
  await reasoningJump.hover();
  await jumpArrow.waitFor();
  await jumpDots.waitFor({ state: 'hidden' });
  assert.deepEqual(await reasoningJump.boundingBox(), compactJumpBounds,
    'At 200% the arrow replaces the running dots without moving toward the composer.');
  await captureZoomedWindow(page, '-jump-arrow-200');
  await page.mouse.move(0, 0);
  await jumpDots.waitFor();
  const composerStatus = page.locator('.composer-status');
  await composerStatus.filter({ hasText: '已追加' }).waitFor({ state: 'detached' });
  const lineText = await transcript.evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const heading = [...element.querySelectorAll('.message .prose strong')]
      .filter(node => /^第 \d+ 项/.test(node.textContent))
      .sort((a, b) => Math.abs(a.getBoundingClientRect().top - top) - Math.abs(b.getBoundingClientRect().top - top))[0];
    if (!heading) throw Error('No history heading near the compact reading area');
    element.scrollTop += heading.getBoundingClientRect().top - top - 8;
    return heading.textContent;
  });
  const compactLine = transcript.locator('.prose strong').filter({ hasText: lineText });
  const compactReadingPosition = () => compactLine.evaluate(async heading => {
    await new Promise(requestAnimationFrame);
    const timeline = heading.closest('.timeline');
    const viewport = timeline.getBoundingClientRect();
    const fade = parseFloat(getComputedStyle(timeline.parentElement, '::before').blockSize);
    const range = document.createRange();
    range.selectNodeContents(heading);
    const line = range.getBoundingClientRect();
    return { top: timeline.scrollTop, height: viewport.height, lineOffset: line.top - viewport.top,
      readable: line.top >= viewport.top + fade - 0.5 && line.bottom <= viewport.bottom + 0.5 };
  });
  const beforeFeedback = await compactReadingPosition();
  assert.ok(beforeFeedback.readable, `Keep a full text line visible at 200%: ${JSON.stringify(beforeFeedback)}`);
  await composer.fill('在窄窗查看历史时核对追加回执。');
  await composer.press('Enter');
  const compactReceipt = liveReasoning.locator('.reasoning-feedback').filter({ hasText: /^已追加$/ });
  await compactReceipt.waitFor();
  await page.getByRole('status').filter({ hasText: '已追加' }).waitFor();
  await composer.fill(longDraft);
  await composer.evaluate(field => {
    field.setSelectionRange(field.value.length - 2, field.value.length, 'backward');
    field.scrollTop = field.scrollHeight;
  });
  const draftPosition = () => composer.evaluate(field => ({
    start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection, scrollTop: field.scrollTop,
  }));
  const endOfDraft = await draftPosition();
  assert.ok(endOfDraft.scrollTop > 0, 'The focused editor is showing the end of the draft.');
  await goal.focus();
  await draftPreview.waitFor();
  assert.equal(await draftPreview.textContent(), `${longDraft.split('\n')[0]}…`);
  const currentStep = '确认目标卡片和输入区之间的间距。';
  const compactStep = liveReasoning.locator('.reasoning-preview');
  assert.equal(await compactStep.getAttribute('title'), currentStep);
  assert.ok(await compactStep.locator('bdi').evaluate(text => {
    const view = text.parentElement.getBoundingClientRect();
    const opening = document.createRange();
    opening.setStart(text.firstChild, 0);
    opening.setEnd(text.firstChild, '确认目标卡片'.length);
    const prefix = opening.getBoundingClientRect();
    return text.getBoundingClientRect().width > view.width &&
      prefix.left >= view.left - 1 && prefix.right <= view.right + 1;
  }), 'The clipped step keeps its action and object visible beside the delivery receipt.');
  assert.deepEqual(await compactReadingPosition(), beforeFeedback, 'Showing the receipt keeps the history line and viewport fixed.');
  const compactFrame = await captureZoomedWindow(page, '-composer-running-200');
  if (compactFrame) {
    const regions = await compactLine.evaluate(heading => {
      const timeline = heading.closest('.timeline');
      const jump = timeline.closest('.conversation').querySelector('.transcript-jump').getBoundingClientRect();
      const { left, top, bottom } = heading.getBoundingClientRect();
      const right = jump.left - 2;
      return { viewportWidth: innerWidth, line: { left, top, right, bottom },
        edge: { left, top: jump.top, right, bottom: jump.bottom } };
    });
    const brightness = await app.evaluate(({ nativeImage }, { png, viewportWidth, line, edge }) => {
      const image = nativeImage.createFromBuffer(Buffer.from(png, 'base64'));
      const scale = image.getSize().width / viewportWidth;
      const brightPixels = ({ left, top, right, bottom }) => {
        const x = Math.ceil(left * scale), y = Math.ceil(top * scale);
        const pixels = image.crop({ x, y, width: Math.floor(right * scale) - x, height: Math.floor(bottom * scale) - y }).toBitmap();
        let count = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] > 100) count++;
        }
        return count;
      };
      return { line: brightPixels(line), edge: brightPixels(edge) };
    }, { png: compactFrame, ...regions });
    assert.ok(brightness.line >= 50, `Keep the full heading readable: ${JSON.stringify(brightness)}`);
    assert.equal(brightness.edge, 0, 'No history text extends into the row beside the jump button.');
  }
  const compactFrameGeometry = () => transcript.evaluate(log => {
    const win = navigator.windowControlsOverlay;
    const bar = document.querySelector('.topbar').getBoundingClientRect();
    return { titlebar: bar.height, native: win.visible ? win.getTitlebarAreaRect().bottom : 0, history: log.clientHeight };
  });
  const shorterBar = await compactFrameGeometry();
  const previousBar = await page.addStyleTag({ content: ':root { --titlebar-height: max(44px, env(titlebar-area-height, 44px)); }' });
  try {
    const tallerBar = await compactFrameGeometry();
    assert.ok(shorterBar.titlebar >= shorterBar.native &&
      tallerBar.titlebar - shorterBar.titlebar >= 10 && shorterBar.history - tallerBar.history >= 10,
    `At 200% reclaim titlebar space for history while retaining the native window controls: ${JSON.stringify({ shorterBar, tallerBar })}`);
    console.log(`At 200%, titlebar ${tallerBar.titlebar} → ${shorterBar.titlebar} CSS px; history ${tallerBar.history} → ${shorterBar.history} CSS px.`);
    await captureZoomedWindow(page, '-composer-running-titlebar-before-200');
  } finally {
    await previousBar.evaluate(style => style.remove());
  }
  assert.equal(await composer.inputValue(), longDraft);
  assert.deepEqual(await draftPosition(), endOfDraft);
  await checkCompactTitlebar(page);
  for (const enterEditor of [() => composer.click(), () => goal.press('Tab')]) {
    await enterEditor();
    assert.ok(await composer.evaluate(field => field === document.activeElement));
    await draftPreview.waitFor({ state: 'hidden' });
    assert.equal(await composer.inputValue(), longDraft);
    assert.deepEqual(await draftPosition(), endOfDraft, 'Re-entering the editor preserves the selection and its scroll position.');
    await goal.focus();
  }
  await compactReceipt.waitFor({ state: 'detached' });
  assert.deepEqual(await compactReadingPosition(), beforeFeedback, 'Clearing the receipt keeps the history line and viewport fixed.');
  await liveReasoning.press('Enter');
  await compactProgress.waitFor({ state: 'hidden' });
  const fullStep = reasoningBody.getByText(currentStep, { exact: false });
  await fullStep.waitFor();
  const processReaderFocus = () => reasoningBody.evaluate(body => {
    const panel = getComputedStyle(body.parentElement);
    const reader = getComputedStyle(body);
    return { focused: body.matches(':focus-visible'), border: panel.borderColor,
      borderWidth: panel.borderTopWidth, outline: reader.outlineStyle };
  });
  const restingReader = await processReaderFocus();
  assert.equal(restingReader.focused, false);
  await reasoningBody.press('End');
  const focusedReader = await processReaderFocus();
  assert.ok(focusedReader.focused && focusedReader.borderWidth === '1px' && focusedReader.outline === 'none');
  assert.notEqual(focusedReader.border, restingReader.border, 'Keyboard focus highlights the panel edge.');
  assert.ok(await fullStep.evaluate(async paragraph => {
    await new Promise(requestAnimationFrame);
    const viewport = paragraph.closest('.agent-panel-content').getBoundingClientRect();
    const { top, bottom } = paragraph.getBoundingClientRect();
    return top >= viewport.top - 0.5 && bottom <= viewport.bottom + 0.5;
  }), 'The full progress paragraph fits inside the scrollable detail viewport at 200%.');
  await goal.waitFor({ state: 'hidden' });
  await page.mouse.move(0, 0);
  await jumpDots.waitFor();
  assert.ok(await reasoningPanel.evaluate(panel => {
    const conversation = panel.closest('.conversation');
    const jump = conversation.querySelector('.transcript-jump');
    const timeline = conversation.querySelector('.timeline');
    const close = panel.querySelector('header > button');
    const rect = element => element.getBoundingClientRect();
    const centerX = element => (rect(element).left + rect(element).right) / 2;
    const centerY = element => (rect(element).top + rect(element).bottom) / 2;
    const hit = element => element.contains(document.elementFromPoint(centerX(element), centerY(element)));
    const composer = panel.closest('.composer-wrap').querySelector('.composer');
    return rect(timeline).bottom <= rect(panel).bottom + 0.5 &&
      rect(jump).top >= rect(panel).bottom + 3.5 && rect(jump).bottom + 3.5 <= rect(composer).top &&
      Math.abs(centerX(jump) - centerX(composer)) <= 1 && Math.abs(centerY(jump) - centerY(close)) <= 1 &&
      rect(jump).right + 4 <= rect(close).left && hit(jump) && hit(close);
  }), 'The centered jump and close button share a reachable strip clear of the history, details and composer.');
  await captureZoomedWindow(page, '-progress-details-200');
  if (screenshot) {
    const previousFocus = await page.addStyleTag({ content: `
      #reasoning-panel:has(> .agent-panel-content:focus-visible) { border-color: ${restingReader.border}; }
      #reasoning-panel > .agent-panel-content:focus-visible { outline: 2px solid var(--accent); }
    ` });
    try { await captureZoomedWindow(page, '-progress-details-focus-before-200'); }
    finally { await previousFocus.evaluate(element => element.remove()); }
  }
  await reasoningJump.hover();
  await jumpArrow.waitFor();
  await jumpDots.waitFor({ state: 'hidden' });
  await captureZoomedWindow(page, '-progress-details-arrow-200');
  await page.mouse.move(0, 0);
  await reasoningBody.press('Shift+Tab');
  const processClose = reasoningPanel.getByRole('button', { name: '关闭面板' });
  assert.ok(await processClose.evaluate(button => button.matches(':focus-visible')));
  assert.deepEqual(await processReaderFocus(), restingReader, 'Focus on the close button clears the reader highlight.');
  await reasoningBody.press('Escape');
  await reasoningPanel.waitFor({ state: 'detached' });
  assert.ok(await liveReasoning.evaluate(button => button === document.activeElement));
  assert.deepEqual(await compactReadingPosition(), beforeFeedback, 'Reading the full step leaves the history in place.');
  await liveReasoning.press('Enter');
  await reasoningPanel.waitFor();
  await reasoningJump.press('Enter');
  await reasoningPanel.waitFor({ state: 'detached' });
  await reasoningJump.waitFor({ state: 'detached' });
  await page.waitForFunction(() => {
    const log = document.querySelector('.timeline');
    return document.activeElement === log && log.scrollHeight - log.clientHeight - log.scrollTop < 40;
  });
  assert.ok(await transcript.evaluate(log => {
    const { outlineStyle, boxShadow } = getComputedStyle(log);
    return log.matches(':focus-visible') && (matchMedia('(forced-colors: active)').matches
      ? outlineStyle === 'solid' : outlineStyle === 'none' && boxShadow.includes('inset'));
  }), 'The keyboard jump focuses the transcript and displays its focus indicator.');
  await captureZoomedWindow(page, '-transcript-keyboard-focus-200');
  assert.equal(await composer.inputValue(), longDraft);
  await readingPosition(transcript);
  await transcript.hover({ position: { x: 12, y: 14 } });
  await page.mouse.wheel(0, -1200);
  await reasoningJump.waitFor({ timeout: 5000 }).catch(async cause => {
    const position = await transcript.evaluate(log => ({ top: log.scrollTop, viewport: log.clientHeight,
      remaining: log.scrollHeight - log.clientHeight - log.scrollTop, reading: log.dataset.readingHistory }));
    throw new Error(`Expected to re-enter history at 200%: ${JSON.stringify(position)}`, { cause });
  });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2.5));
  await page.waitForFunction(() => innerWidth === 296 && innerHeight === 208 &&
    document.querySelector('.workbench[data-compact-sidebar].sidebar-collapsed'));
  await checkCompactComposer(page, 2);
  await reasoningJump.waitFor();
  const highZoomGeometry = () => transcript.evaluate(log => {
    const area = log.closest('.workspace-area');
    const terminal = area.querySelector('.terminal-panel');
    const canvas = terminal.querySelector('.terminal-canvas');
    const screen = canvas.querySelector('.xterm-screen');
    const bounds = canvas.getBoundingClientRect();
    return { width: area.clientWidth, history: log.clientHeight, top: log.scrollTop, dock: terminal.clientHeight,
      terminalRowFits: screen?.clientHeight > 0 && screen.getBoundingClientRect().bottom <= bounds.bottom + 0.5 };
  });
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.terminal-canvas');
    const screen = canvas.querySelector('.xterm-screen');
    return screen?.clientHeight > 0 && screen.getBoundingClientRect().bottom <= canvas.getBoundingClientRect().bottom + 0.5;
  });
  const highZoom = await highZoomGeometry();
  assert.ok(highZoom.width === 296 && highZoom.history >= 18 && highZoom.dock >= 26 && highZoom.terminalRowFits,
    `At 250%, conversation and terminal each have a full row: ${JSON.stringify(highZoom)}`);
  const highZoomDraft = await draftPosition();
  await captureZoomedWindow(page, '-composer-running-250');
  const openSidebar = page.getByRole('button', { name: '展开侧栏' });
  const closeSidebar = page.getByRole('button', { name: '收起侧栏' });
  await openSidebar.press('Enter');
  await compactSelection.waitFor();
  assert.ok(await compactSelection.evaluate(row => {
    const catalog = row.closest('.workspaces').getBoundingClientRect();
    const selection = row.getBoundingClientRect();
    const [create, search] = document.querySelectorAll('.sidebar-actions > button');
    return selection.top >= catalog.top && selection.bottom <= catalog.bottom + 0.5 &&
      create.getBoundingClientRect().top === search.getBoundingClientRect().top;
  }), 'At 250%, the sidebar has room for the current session and keeps search beside the new-session action.');
  assert.equal(await page.locator('.workspace-area').evaluate(element => element.inert), true);
  assert.deepEqual(await highZoomGeometry(), highZoom);
  await captureZoomedWindow(page, '-sidebar-overlay-250');
  await page.getByRole('button', { name: '搜索', exact: true }).press('Enter');
  const highZoomSearch = page.getByRole('textbox', { name: '搜索会话' });
  await highZoomSearch.waitFor();
  await page.waitForFunction(() => document.activeElement.matches('input[aria-label="搜索会话"]'));
  await highZoomSearch.press('Escape');
  await closeSidebar.press('Escape');
  assert.ok(await openSidebar.evaluate(button => button === document.activeElement));
  assert.equal(await page.locator('.workspace-area').evaluate(element => element.inert), false);
  await openSidebar.press('Enter');
  await page.locator('.sidebar-backdrop').click({ position: { x: 278, y: 50 } });
  await openSidebar.waitFor();
  assert.deepEqual(await draftPosition(), highZoomDraft);
  assert.equal(await composer.inputValue(), longDraft);
  assert.deepEqual(await highZoomGeometry(), highZoom);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(() => innerWidth === 592 && innerHeight === 416);
  await page.getByRole('separator', { name: '调整侧栏宽度' }).waitFor();
  await liveReasoning.press('Enter');
  await compactProgress.waitFor();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520);
  await compactProgress.waitFor();
  if (!process.env.SPAN_TEST_SSH_ALIAS) {
    const { tray, removeButtons } = await attachReviewFiles();
    const closeReasoning = reasoningPanel.getByRole('button', { name: '关闭面板' });
    await closeReasoning.focus();
    assert.equal(await draftHeight(), 24);
    assert.equal(await tray.evaluate(element => element.clientHeight), 28);
    assert.ok(await jumpPlacement(), 'Attachments and a long draft keep the jump button clear of the input area');
    const readingSpace = () => reasoningPanel.evaluate(panel => {
      const above = panel.getBoundingClientRect().top - document.querySelector('.timeline').getBoundingClientRect().top;
      const body = panel.querySelector('.agent-panel-content');
      const style = getComputedStyle(body);
      return { above, detail: body.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) };
    });
    const compact = await readingSpace();
    assert.ok(compact.above >= 34);
    const originalSpacing = await page.addStyleTag({ content: `
      .composer-wrap:has(#reasoning-panel) { padding-block-end: 15px; }
      .composer-wrap:has(#reasoning-panel) > .composer { padding-block: 8px; }
      #reasoning-panel { --panel-height: max(112px, calc(100% - 52px)); }
      #reasoning-panel .agent-panel-content { padding-block: 10px 12px; }
    ` });
    try {
      const original = await readingSpace();
      assert.ok(compact.above + compact.detail - original.above - original.detail >= 17,
        'Compact spacing should preserve room for another line across the transcript and reasoning detail.');
      console.log(`Conversation and reasoning reading height with attachments: ${original.above + original.detail} → ${compact.above + compact.detail} CSS px.`);
    } finally {
      await originalSpacing.evaluate(element => element.remove());
    }
    await page.mouse.move(0, 0);
    await jumpDots.waitFor();
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-reasoning-compact-attachments.png') });
    await reasoningJump.hover();
    await jumpArrow.waitFor();
    assert.ok(await jumpPlacement(), 'With attachments the arrow still belongs to the transcript, above the entire draft.');
    await captureZoomedWindow(page, '-jump-arrow-attachments');
    const last = removeButtons.at(-1);
    await last.focus();
    assert.ok(await last.evaluate(button => {
      const bounds = button.getBoundingClientRect();
      const list = button.closest('ul').getBoundingClientRect();
      return document.activeElement === button && bounds.top >= list.top && bounds.bottom <= list.bottom;
    }));
    assert.equal(await draftHeight(), 24);
    assert.equal(await composer.inputValue(), longDraft);

    await closeReasoning.press('Escape');
    await reasoningPanel.waitFor({ state: 'detached' });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2));
    await page.waitForFunction(() => innerWidth === 370 && innerHeight === 260);
    await page.mouse.move(0, 0);
    await jumpDots.waitFor();
    const attachedViewport = await transcript.boundingBox();
    await last.focus();
    assert.deepEqual(await transcript.boundingBox(), attachedViewport, 'Focusing an attachment keeps the reading viewport fixed.');
    const attachmentLayout = await tray.evaluate(element => {
      const box = selector => document.querySelector(selector).getBoundingClientRect();
      const tray = element.getBoundingClientRect();
      const draft = box('.composer-input');
      return { shareLine: tray.right < draft.left && Math.abs(tray.top - draft.top) <= 1,
        historyHeight: box('.timeline').height, gap: box('.reasoning-strip').top - box('.transcript-jump').bottom };
    });
    assert.ok(attachmentLayout.shareLine && attachedViewport.height >= 18 && await jumpPlacement(),
      `The jump stays above the attached draft and leaves room to read a line of history at 200%: ${JSON.stringify(attachmentLayout)}`);
    assert.ok(await last.evaluate(button => {
      const tray = button.closest('ul');
      const bounds = button.getBoundingClientRect();
      return document.activeElement === button && tray.scrollTop > 0 &&
        bounds.top >= tray.getBoundingClientRect().top && bounds.bottom <= tray.getBoundingClientRect().bottom;
    }), 'The final attachment can be reached by keyboard inside the compact tray.');
    const compactFilename = await last.evaluate(button => {
      const name = button.parentElement.querySelector('.file-reference-name');
      const prefix = document.createRange();
      prefix.setStart(name.firstElementChild.firstChild, 0);
      prefix.setEnd(name.firstElementChild.firstChild, '验收 4'.length);
      const style = getComputedStyle(name);
      return {
        prefix: prefix.toString(),
        fits: prefix.getBoundingClientRect().right + parseFloat(style.fontSize) <= name.getBoundingClientRect().right,
        ellipsis: style.display === 'block' && style.textOverflow === 'ellipsis' && name.scrollWidth > name.clientWidth,
      };
    });
    assert.deepEqual(compactFilename, { prefix: '验收 4', fits: true, ellipsis: true },
      'The opening words and distinguishing number fit before the ellipsis at 200%.');
    await checkCompactComposer(page, 2);
    if (screenshot) {
      const oldAttachmentHeight = await page.addStyleTag({ content: `
        .conversation:not(.conversation-empty) .composer-wrap > .composer:has(> .composer-files) { display: block; }
        .conversation .composer-wrap > .composer .composer-files:focus-within { max-height: 56px; margin-block-end: 5px; }
      ` });
      try {
        assert.ok((await transcript.boundingBox()).height < attachedViewport.height,
          'The former attachment height takes space from the transcript when a file gains focus.');
        await captureZoomedWindow(page, '-jump-attachments-200-before');
      } finally {
        await oldAttachmentHeight.evaluate(element => element.remove());
      }
    }
    console.log(`The 200% conversation with a focused attachment keeps ${attachedViewport.height}px of history above the jump.`);
    await captureZoomedWindow(page, '-jump-running-attachments-200');
    await reasoningJump.hover();
    await jumpArrow.waitFor();
    await jumpDots.waitFor({ state: 'hidden' });
    assert.ok(await jumpPlacement());
    await captureZoomedWindow(page, '-jump-arrow-attachments-200');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
    await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520);
    await liveReasoning.press('Enter');
    await reasoningPanel.waitFor();

    for (const button of removeButtons) await button.press('Enter');
    await tray.waitFor({ state: 'detached' });
    await closeReasoning.focus();
    assert.equal(await draftHeight(), 24);
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1040, 520));
  await page.waitForFunction(() => innerWidth === 1040 && innerHeight === 520);
  const wideReadingSpace = panel => panel.evaluate(element => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    const bounds = element.getBoundingClientRect();
    const detail = element.querySelector('.agent-panel-content');
    const readable = detail.clientHeight > 0 && detail.clientHeight >= Math.min(42, detail.scrollHeight);
    return {
      above: bounds.top - box('.timeline').top,
      detail: detail.clientHeight,
      readable,
      composerClear: box('.composer').bottom < box('section.terminal-panel').top,
      jumpClearance: box('.transcript-jump').top - bounds.bottom,
    };
  });
  const assertWideReadingSpace = async panel => {
    const space = await wideReadingSpace(panel);
    assert.ok(space.above >= 48 && space.readable && space.composerClear && space.jumpClearance >= 2.5,
      `A short wide window should leave room above the panel and jump button with the terminal open: ${JSON.stringify(space)}`);
  };
  await assertWideReadingSpace(reasoningPanel);
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-reasoning-wide-short.png') });
  await goal.press('Enter');
  await goalPanel.waitFor();
  await assertWideReadingSpace(goalPanel);
  await liveReasoning.press('Enter');
  await reasoningPanel.waitFor();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 665));
  await page.waitForFunction(() => innerWidth === 740 && innerHeight === 665);
  const stripColors = locator => locator.evaluate(element => {
    const style = getComputedStyle(element);
    return {
      expanded: element.getAttribute('aria-expanded') === 'true',
      foreground: style.color, background: style.backgroundColor,
      colorAdjust: style.forcedColorAdjust,
      uniform: [...element.querySelectorAll('span, small, svg')].every(child => getComputedStyle(child).color === style.color),
      iconsMatchText: [...element.querySelectorAll('svg')].every(icon => getComputedStyle(icon).stroke === style.color),
    };
  });
  await page.emulateMedia({ forcedColors: 'active' });
  try {
    await reasoningPanel.getByRole('button', { name: '关闭面板' }).press('Tab');
    const highContrastReader = await processReaderFocus();
    assert.ok(highContrastReader.focused && highContrastReader.outline === 'solid', 'The system focus outline remains in forced colors.');
    const openReasoning = await stripColors(liveReasoning);
    assert.ok(openReasoning.expanded && openReasoning.uniform && openReasoning.colorAdjust === 'none');
    const closedGoal = await stripColors(goal);
    assert.ok(closedGoal.iconsMatchText);
    assert.notEqual(openReasoning.background, closedGoal.background);
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-reasoning-forced-colors.png') });
    await reasoningBody.press('Escape');
    await reasoningPanel.waitFor({ state: 'detached' });
    assert.ok(await liveReasoning.evaluate(element => element.matches(':focus-visible')));
    await goal.press('Enter');
    await goalPanel.waitFor();
    assert.deepEqual(await stripColors(goal), openReasoning);
    const closedReasoning = await stripColors(liveReasoning);
    assert.ok(closedReasoning.iconsMatchText);
    assert.notEqual(closedReasoning.background, openReasoning.background);
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-goal-forced-colors.png') });
    await dismissGoal.press('Escape');
    await goalPanel.waitFor({ state: 'detached' });
    assert.ok(await goal.evaluate(element => element.matches(':focus-visible')));
  } finally {
    await page.emulateMedia({ forcedColors: null });
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
  await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520);
  assert.equal(await draftHeight(), originalDraftHeight);
  assert.equal(await composer.inputValue(), longDraft);
  await composer.fill('');
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), goalWindowSize);
  await page.waitForFunction(([width, height]) => innerWidth === width && innerHeight === height, goalWindowSize);
  await reasoningJump.waitFor();
  const restoredReasoningAnchor = await readingPosition(transcript);
  await liveReasoning.press('Enter');
  await reasoningPanel.waitFor();
  const openedReasoningAnchor = await readingPosition(transcript);
  assert.equal(openedReasoningAnchor.text, restoredReasoningAnchor.text, 'Opening the process panel preserves the visible message.');
  assert.ok(Math.abs(openedReasoningAnchor.offset - restoredReasoningAnchor.offset) <= 2,
    `Opening the process panel moved the message: ${JSON.stringify({ restoredReasoningAnchor, openedReasoningAnchor })}`);
  const stop = page.getByRole('button', { name: '停止', exact: true });
  await stop.press('Enter');
  await page.getByRole('button', { name: '发送', exact: true }).waitFor();
  await liveReasoning.waitFor({ state: 'detached' });
  await reasoningPanel.getByText('已归档', { exact: true }).waitFor();
  assert.ok(await composer.evaluate(element => element === document.activeElement));
  const archivedReasoningAnchor = await readingPosition(transcript);
  assert.equal(archivedReasoningAnchor.text, openedReasoningAnchor.text, 'Stopping the turn preserves the visible message.');
  assert.ok(Math.abs(archivedReasoningAnchor.offset - openedReasoningAnchor.offset) <= 2,
    `Stopping the turn moved the message: ${JSON.stringify({ openedReasoningAnchor, archivedReasoningAnchor })}`);
  const reasoningPositions = [restoredReasoningAnchor, openedReasoningAnchor, archivedReasoningAnchor];
  console.log(`Process panel and archive kept the visible message at ${reasoningPositions.map(position => position.offset).join(' → ')} CSS px ` +
    `(scrollTop ${reasoningPositions.map(position => position.scrollTop).join(' → ')}).`);
  assert.ok(await jumpPlacement(), 'The centered jump button stays reachable with archived process details open');
  await jumpArrow.waitFor();
  assert.equal(await jumpDots.count(), 0);
  assert.equal(await reasoningJump.getAttribute('aria-description'), null);
  await reasoningJump.press('Enter');
  await reasoningPanel.waitFor({ state: 'detached' });
  await reasoningJump.waitFor({ state: 'detached' });
  assert.ok(await transcript.evaluate(element => element === document.activeElement));
  await transcript.getByText('流式输出已接通。', { exact: true }).waitFor();
  await transcript.getByText(steerWhileReading, { exact: true }).waitFor();
  const earlyReasoning = archivedReasoning.filter({ hasText: '再确认工具结果和最终回复的前后顺序。' });
  const lateReasoning = archivedReasoning.filter({ hasText: '确认目标卡片和输入区之间的间距。' });
  await earlyReasoning.getByText('已完成', { exact: true }).waitFor();
  await earlyReasoning.locator('summary').click();
  await earlyReasoning.locator('ul ul').getByText('保留列表缩进', { exact: true }).waitFor();
  await lateReasoning.locator('summary').waitFor();
  assert.equal(await lateReasoning.locator('.card-body').count(), 0);
  assert.equal(await transcript.locator('[data-card="command"] pre').count(), 0);
  await earlyReasoning.locator('summary').click();
  assert.equal(await page.getByRole('alert').count(), 0);
  console.log('Verified the fixed reasoning strip and Goal positions during a Goal status change, nested details, and archived summary.');
  console.log('Verified steering while reading, acknowledgement, and keyboard return to the latest conversation.');

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
  await page.waitForFunction(() => Math.abs(innerWidth - 740) <= 2 && Math.abs(innerHeight - 520) <= 2);
  const agentMenu = page.locator('.agent-menu-entries');
  const createGoal = agentMenu.getByRole('button', { name: '会话目标', exact: true });
  const usageEntry = agentMenu.getByRole('button', { name: '用量', exact: true });
  const agentsEntry = agentMenu.getByRole('button', { name: '代理与团队', exact: true });
  const settingsEntry = agentMenu.getByRole('button', { name: '运行设置' });
  const settings = page.getByRole('region', { name: '运行设置' });
  const closeSettings = settings.getByRole('button', { name: '关闭面板' });
  const modelSetting = settings.getByRole('combobox', { name: '模型', exact: true });
  const runtime = page.getByRole('button', { name: '模型、推理与速度', exact: true });
  const compute = page.getByRole('region', { name: '模型、推理与速度', exact: true });
  const closeCompute = compute.getByRole('button', { name: '关闭面板' });
  const quickPermissions = page.locator('.composer-bar').getByRole('button', { name: '权限', exact: true });
  const permissionPanel = page.getByRole('region', { name: '权限', exact: true });
  const permissionChoices = permissionPanel.getByRole('listbox', { name: '权限', exact: true });
  const selectedPermission = permissionChoices.getByRole('option', { selected: true });
  const quickModel = compute.getByRole('button', { name: '选择模型', exact: true });
  const quickEffort = compute.getByRole('slider', { name: '推理强度', exact: true });
  const quickSpeed = compute.getByRole('button', { name: 'Fast 速度', exact: true });
  const modelChoices = compute.getByRole('listbox', { name: '选择模型', exact: true });
  const quota = page.getByRole('button', { name: '订阅额度', exact: true });
  const contextRing = page.getByRole('button', { name: '上下文余量', exact: true });
  await quota.getByText('76%', { exact: true }).waitFor();
  assert.ok(await quota.evaluate(button => Boolean(button.closest('.sidebar-footer'))));
  assert.ok(await contextRing.evaluate(button => button.nextElementSibling.matches('.composer-runtime')));
  const settingsDraft = '检查设置关闭后，原草稿和选区都保留。';
  await composer.fill(settingsDraft);
  await composer.evaluate(element => element.setSelectionRange(2, 6));
  await quickPermissions.press('Enter');
  await selectedPermission.getByText('跟随会话', { exact: true }).waitFor();
  assert.equal(await quickPermissions.getAttribute('aria-controls'), await permissionChoices.getAttribute('id'));
  assert.ok(await selectedPermission.evaluate(option => option === document.activeElement));
  await page.keyboard.press('End');
  const fullAccess = permissionChoices.getByRole('option', { name: /完全访问/ });
  assert.ok(await fullAccess.evaluate(option => option === document.activeElement));
  await fullAccess.getByText('在运行 Agent 的主机上关闭沙箱与审批', { exact: true }).waitFor();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await permissionPanel.waitFor({ state: 'detached' });
  assert.equal(await quickPermissions.getAttribute('aria-description'), '只读');
  assert.ok(await quickPermissions.evaluate(button => button === document.activeElement));

  await quickPermissions.click();
  await selectedPermission.getByText('只读', { exact: true }).waitFor();
  await captureZoomedWindow(page, '-composer-permissions');
  await page.keyboard.press('Escape');
  await permissionPanel.waitFor({ state: 'detached' });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(() => innerWidth === 592 && innerHeight === 416);
  await quickPermissions.press('Enter');
  await selectedPermission.getByText('只读', { exact: true }).waitFor();
  await captureZoomedWindow(page, '-composer-permissions-125');
  assert.ok(await permissionPanel.evaluate(element => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    const composer = document.querySelector('.composer-wrap').getBoundingClientRect();
    const list = element.querySelector('[role="listbox"]');
    const listBounds = list.getBoundingClientRect();
    const options = [...list.querySelectorAll('[role="option"]')];
    return left >= composer.left && right <= composer.right && top >= 0 && bottom < composer.top &&
      options.length === 4 && list.scrollHeight === list.clientHeight && options.every(option => {
        const row = option.getBoundingClientRect();
        const label = option.querySelector(':scope > span > span').getBoundingClientRect();
        const detail = option.querySelector('small');
        const caption = detail.getBoundingClientRect();
        const hit = document.elementFromPoint(row.x + row.width / 2, row.y + row.height / 2);
        return row.top >= listBounds.top && row.bottom <= listBounds.bottom && option.contains(hit) &&
          label.right < caption.left && Math.abs(label.top - caption.top) <= 1 &&
          detail.scrollHeight === detail.clientHeight && detail.scrollWidth === detail.clientWidth;
      });
  }), 'All four permissions and their inline descriptions are visible and reachable at 125%.');
  assert.equal(await quickPermissions.locator('span:visible').count(), 0);
  await page.keyboard.press('Escape');
  await permissionPanel.waitFor({ state: 'detached' });
  assert.ok(await quickPermissions.evaluate(button => button === document.activeElement));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2));
  await page.waitForFunction(() => innerWidth === 370 && innerHeight === 260);
  await quickPermissions.press('Enter');
  await selectedPermission.getByText('只读', { exact: true }).waitFor();
  const compactPermissionLayout = () => fullAccess.evaluate(option => {
    const list = option.parentElement;
    const panel = list.closest('.permission-picker');
    const conversation = panel.closest('.conversation');
    const bounds = element => element.getBoundingClientRect();
    const row = bounds(option);
    const viewport = bounds(list);
    const description = option.querySelector('small');
    const caption = bounds(description);
    return {
      focused: option === document.activeElement,
      rowFits: row.top >= viewport.top - 1 && row.bottom <= viewport.bottom + 1,
      descriptionFits: description.scrollWidth === description.clientWidth &&
        description.scrollHeight === description.clientHeight &&
        description.contains(document.elementFromPoint(caption.left + 2, caption.bottom - 2)),
      withinConversation: bounds(panel).top >= bounds(conversation).top && bounds(panel).bottom <= bounds(conversation).bottom,
      listHeight: viewport.height,
    };
  });
  if (screenshot) {
    const oldListHeight = await page.addStyleTag({ content: `
      .runtime-picker.permission-picker { inset-block-end: 5px; max-height: min(100% - 10px, 315px); }
    ` });
    try {
      await page.keyboard.press('End');
      const before = await compactPermissionLayout();
      assert.ok(!before.rowFits, `The old list clips the complete permission at 200%: ${JSON.stringify(before)}`);
      await captureZoomedWindow(page, '-composer-permissions-before-200');
    } finally {
      await oldListHeight.evaluate(element => element.remove());
    }
  }
  await page.keyboard.press('Home');
  await page.keyboard.press('End');
  const compactPermission = await compactPermissionLayout();
  assert.ok(compactPermission.focused && compactPermission.rowFits && compactPermission.descriptionFits &&
    compactPermission.withinConversation,
    `At 200% the full access option and its consequences fit inside the conversation: ${JSON.stringify(compactPermission)}`);
  console.log(`The 200% permission menu leaves ${compactPermission.listHeight}px for its choices and shows the full access description.`);
  await captureZoomedWindow(page, '-composer-permissions-200');
  await page.keyboard.press('Escape');
  await permissionPanel.waitFor({ state: 'detached' });
  assert.ok(await quickPermissions.evaluate(button => button === document.activeElement));
  assert.equal(await quickPermissions.getAttribute('aria-description'), '只读');
  assert.equal(await composer.inputValue(), settingsDraft);
  assert.deepEqual(await composer.evaluate(element => [element.selectionStart, element.selectionEnd]), [2, 6]);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520);
  await runtime.press('Enter');
  assert.equal(await quickEffort.getAttribute('aria-valuetext'), '中（默认）');
  await quickEffort.press('ArrowRight');
  await quickSpeed.click();
  assert.equal(await quickEffort.getAttribute('aria-valuetext'), '高');
  assert.equal(await quickSpeed.getAttribute('aria-pressed'), 'true');
  assert.match(await runtime.getAttribute('aria-description'), /Fixture · 推理 高 · Fast/);
  assert.equal(await runtime.locator('.composer-effort').innerText(), '高');
  assert.ok(await runtime.evaluate(button => {
    const labels = [...button.querySelectorAll('.composer-model-name, .composer-effort')];
    const speed = button.querySelector('.composer-fast').getBoundingClientRect();
    return labels.every(label => label.clientWidth > 0 && label.scrollWidth <= label.clientWidth) &&
      labels[1].getBoundingClientRect().right <= speed.left && speed.right <= button.getBoundingClientRect().right;
  }), 'The model, short effort label and Fast indicator fit in the narrow composer.');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-composer-runtime.png') });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(() => innerWidth === 592 && innerHeight === 416);
  const effortMarks = compute.locator('.runtime-effort-marks');
  const effortFill = () => effortMarks.evaluate(element =>
    parseFloat(getComputedStyle(element).getPropertyValue('--effort-progress')));
  assert.equal(await effortFill(), 60);
  assert.ok(await effortMarks.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const input = element.nextElementSibling;
    const field = input.getBoundingClientRect();
    const thumb = parseFloat(getComputedStyle(input).getPropertyValue('--effort-thumb-size'));
    return element.children.length === 6 && Math.abs(bounds.left - field.left - thumb / 2) <= 0.5 &&
      Math.abs(field.right - bounds.right - thumb / 2) <= 0.5 &&
      getComputedStyle(element, '::before').backgroundImage.startsWith('linear-gradient');
  }), 'The effort track follows the native thumb travel at 125%.');
  assert.ok(await compute.evaluate(panel => {
    const model = panel.querySelector('.runtime-model').getBoundingClientRect();
    const effort = panel.querySelector('.runtime-effort');
    const heading = effort.querySelector('.runtime-effort-heading');
    const bounds = panel.getBoundingClientRect();
    return Math.abs((model.left + model.right) / 2 - (bounds.left + bounds.right) / 2) <= 1
      && getComputedStyle(heading).justifyContent === 'center'
      && getComputedStyle(effort).backgroundColor === 'rgba(0, 0, 0, 0)';
  }), 'The compact runtime card keeps its controls centered over one surface at 125%.');
  await captureZoomedWindow(page, '-composer-runtime-125');
  await quickEffort.press('End');
  assert.equal(await quickEffort.getAttribute('aria-valuetext'), '最高');
  assert.equal(await effortFill(), 100);
  await quickEffort.press('Home');
  assert.equal(await quickEffort.getAttribute('aria-valuetext'), '极低');
  assert.equal(await effortFill(), 0);
  const mark = await effortMarks.locator('i').nth(3).evaluate(element => {
    const { x, y } = element.getBoundingClientRect();
    return { x, y };
  });
  await page.mouse.click(mark.x, mark.y);
  assert.equal(await quickEffort.getAttribute('aria-valuetext'), '高');
  assert.equal(await effortFill(), 60);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520);
  await quickModel.press('Enter');
  const activeModel = modelChoices.getByRole('option', { selected: true });
  assert.equal(await activeModel.textContent(), 'Fixture', 'The model list marks the model restored with the session');
  assert.ok(await activeModel.evaluate(element => document.activeElement === element));
  const longModelName = 'Fixture Tool-Using Agent Long Context';
  const longModelChoice = modelChoices.getByRole('option', { name: longModelName, exact: true });
  assert.equal(await longModelChoice.getAttribute('title'), longModelName);
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-composer-models.png') });
  await page.keyboard.press('End');
  const textModel = modelChoices.getByRole('option', { name: 'Fixture Text', exact: true });
  assert.ok(await textModel.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const list = element.parentElement;
    return document.activeElement === element && list.scrollTop > 0 &&
      bounds.bottom <= list.getBoundingClientRect().bottom + 1;
  }), 'The focused model is visible at the end of a scrollable list');
  await page.keyboard.press('Enter');
  assert.equal(await quickModel.getAttribute('aria-description'), 'Fixture Text');
  assert.equal(await quickEffort.count(), 0);
  assert.equal(await quickSpeed.count(), 0);
  await quickModel.press('Enter');
  await page.keyboard.press('Home');
  await page.keyboard.press('Enter');
  assert.equal(await quickEffort.getAttribute('aria-valuetext'), '中（默认）');
  assert.equal(await quickSpeed.getAttribute('aria-pressed'), 'false');
  await closeCompute.press('Escape');
  await compute.waitFor({ state: 'detached' });
  assert.ok(await runtime.evaluate(element => document.activeElement === element));
  assert.equal(await composer.inputValue(), settingsDraft);
  assert.deepEqual(await composer.evaluate(element => [element.selectionStart, element.selectionEnd]), [2, 6]);
  await quickPermissions.click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Enter');
  assert.equal(await quickPermissions.getAttribute('aria-description'), '跟随会话');
  await quickPermissions.click();
  await composer.click();
  await permissionPanel.waitFor({ state: 'detached' });
  await runtime.click();
  await composer.click();
  await compute.waitFor({ state: 'detached' });
  assert.equal(await composer.inputValue(), settingsDraft);
  await composer.evaluate(element => element.setSelectionRange(2, 6));
  assert.equal(await agentToggle.locator('.agent-menu-label:visible').count(), 1);
  await agentToggle.press('Enter');
  assert.equal(await createGoal.count(), 0, 'The Goal card is the sole entry point while an objective exists.');
  assert.equal(await usageEntry.locator('code').textContent(), '/usage');
  assert.equal(await agentsEntry.locator('code').textContent(), '/agents');
  assert.match(await agentToggle.getAttribute('aria-description'), /用量、代理与团队/);
  await settingsEntry.getByText('Fixture', { exact: true }).waitFor();
  assert.match(await settingsEntry.getAttribute('aria-description'), /^Fixture/);
  await page.keyboard.press('Tab');
  assert.ok(await settingsEntry.evaluate(element => document.activeElement === element));
  assert.ok(await settingsEntry.evaluate(element => {
    const menu = element.closest('.agent-menu-entries').getBoundingClientRect();
    const trigger = element.closest('.agent-menu').querySelector('.composer-control').getBoundingClientRect();
    return Math.abs(menu.right - trigger.right) <= 1 && menu.bottom < trigger.top;
  }), 'Agent menu should align with its trigger');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-agent-menu.png') });
  await page.keyboard.press('Escape');
  await settingsEntry.waitFor({ state: 'detached' });
  assert.ok(await agentToggle.evaluate(element => document.activeElement === element));
  const beforeMenuNavigation = await transcript.evaluate(element => element.scrollTop);
  await page.keyboard.press('ArrowDown');
  assert.equal(await agentToggle.getAttribute('aria-controls'), await agentMenu.getAttribute('id'));
  assert.ok(await settingsEntry.evaluate(element => document.activeElement === element));
  await page.keyboard.press('ArrowDown');
  assert.ok(await usageEntry.evaluate(element => document.activeElement === element));
  await page.keyboard.press('ArrowDown');
  assert.ok(await agentsEntry.evaluate(element => document.activeElement === element));
  await page.keyboard.press('End');
  const lastEntry = agentMenu.getByRole('button').last();
  assert.ok(await lastEntry.evaluate(element => document.activeElement === element));
  await page.keyboard.press('Home');
  assert.ok(await settingsEntry.evaluate(element => document.activeElement === element));
  await page.keyboard.press('ArrowUp');
  assert.ok(await lastEntry.evaluate(element => document.activeElement === element));
  await page.keyboard.press('Escape');
  await agentMenu.waitFor({ state: 'detached' });
  assert.ok(await agentToggle.evaluate(element => document.activeElement === element));
  assert.equal(await transcript.evaluate(element => element.scrollTop), beforeMenuNavigation);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await closeSettings.waitFor();
  assert.ok(await closeSettings.evaluate(element => document.activeElement === element));
  await page.keyboard.press('Tab');
  assert.ok(await modelSetting.evaluate(element => document.activeElement === element));
  assert.ok(await settings.evaluate(panel => {
    const body = panel.querySelector('.agent-panel-content');
    const selects = [...body.querySelectorAll('select')].map(element => element.getBoundingClientRect());
    const composer = document.querySelector('.composer').getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    return selects.length === 5 && selects.every(select => select.left === selects[0].left && select.right === selects[0].right)
      && body.scrollWidth === body.clientWidth && body.scrollHeight === body.clientHeight
      && Math.abs(bounds.left - composer.left) <= 1
      && Math.abs(bounds.right - composer.right) <= 1 && bounds.bottom < composer.top;
  }), 'The compact settings should align with the composer and show all five settings without scrolling');
  if (screenshot) {
    const previousSpacing = await page.addStyleTag({ content: `
      .agent-panel[data-kind="settings"] { width: min(100%, 420px); }
      .agent-panel[data-kind="settings"] .agent-panel-content { padding: 12px; }
      .agent-panel[data-kind="settings"] > header .icon-button { width: 30px; height: 30px; }
      .settings-grid { grid-template-columns: none; gap: 10px; }
      .agent-setting { grid-column: auto; grid-template-columns: 92px minmax(0, 1fr); gap: 8px; }
      .agent-setting select { min-height: 0; padding-block: 6px; }
    ` });
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-agent-settings-before.png') });
    await previousSpacing.evaluate(element => element.remove());
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-agent-settings.png') });
  }
  await modelSetting.dispatchEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true });
  assert.ok(await settings.isVisible(), 'Cancelling IME composition should keep the panel open');
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'detached' });
  assert.ok(await agentToggle.evaluate(element => document.activeElement === element));
  await page.keyboard.press('Enter');
  await page.keyboard.press('Shift+Tab');
  await settingsEntry.waitFor({ state: 'detached' });
  assert.equal(await composer.inputValue(), settingsDraft);
  assert.deepEqual(await composer.evaluate(element => [element.selectionStart, element.selectionEnd]), [2, 6]);
  const usage = page.getByRole('region', { name: '用量', exact: true });
  const subscription = page.getByRole('region', { name: '订阅额度', exact: true });
  await quota.press('Enter');
  await subscription.getByText('Codex', { exact: true }).waitFor();
  await subscription.getByText('76%', { exact: true }).waitFor();
  await subscription.getByText('Plus', { exact: true }).waitFor();
  const shortQuota = subscription.getByRole('progressbar', { name: '5 小时', exact: true });
  const weeklyQuota = subscription.getByRole('progressbar', { name: '每周', exact: true });
  assert.equal(await shortQuota.getAttribute('aria-valuetext'), '剩余 76%');
  assert.equal(await weeklyQuota.getAttribute('aria-valuetext'), '剩余 87%');
  assert.equal(await subscription.getByRole('progressbar').count(), 2);
  assert.equal(await subscription.locator('.quota-heading time').count(), 2);
  assert.equal(await subscription.getByText('刷新用量', { exact: true }).count(), 0);
  assert.equal(await subscription.getByRole('region', { name: '会话用量', exact: true }).count(), 0);
  await checkQuotaFill(shortQuota, 76);
  await checkQuotaFill(weeklyQuota, 87);
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-subscription-remaining.png') });
  const originalWidth = await page.evaluate(() => innerWidth);
  const compactSubscription = () => subscription.evaluate(panel => {
    const bounds = panel.getBoundingClientRect();
    const footer = panel.closest('.sidebar-footer').getBoundingClientRect();
    const body = panel.querySelector('.agent-panel-content');
    const labels = [...panel.querySelectorAll('header strong, header .panel-meta')];
    return {
      insideSidebar: bounds.left >= footer.left - 1 && bounds.right <= footer.right + 1 && bounds.top >= 0,
      noScroll: body.scrollWidth === body.clientWidth && body.scrollHeight === body.clientHeight,
      identityFits: labels.every(label => label.scrollWidth === label.clientWidth),
      controlsReachable: [...panel.querySelectorAll('header button')].every(button => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return width >= 24 && height >= 24 && button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }),
      quotaRows: [...panel.querySelectorAll('.quota-heading')].map(row => {
        const [label, percentage, time] = row.children;
        const labelBox = label.getBoundingClientRect();
        const percentBox = percentage.getBoundingClientRect();
        const timeBox = time.getBoundingClientRect();
        return Math.abs(labelBox.top - percentBox.top) <= 1 && labelBox.right < percentBox.left
          && timeBox.top >= percentBox.bottom - 1 && time.scrollWidth === time.clientWidth;
      }),
    };
  });
  for (const zoom of [1.25, 2]) {
    await app.evaluate(({ BrowserWindow }, factor) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(factor), zoom);
    await page.waitForFunction(({ width, zoom }) => Math.abs(innerWidth * zoom - width) <= 2, { width: originalWidth, zoom });
    assert.deepEqual(await compactSubscription(), {
      insideSidebar: true, noScroll: true, identityFits: true, controlsReachable: true, quotaRows: [true, true],
    }, `Subscription and reset times fit inside the sidebar at ${zoom * 100}% zoom.`);
    await captureZoomedWindow(page, `-subscription-${zoom * 100}`);
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(width => innerWidth === width, originalWidth);
  const refreshSubscription = subscription.getByRole('button', { name: '刷新用量', exact: true });
  const proPlan = join(profile, 'usage-pro-plan');
  await writeFile(proPlan, '');
  await refreshSubscription.click();
  await subscription.getByText('Pro 200', { exact: true }).waitFor();
  assert.equal(await weeklyQuota.getAttribute('aria-valuetext'), '剩余 58%');
  assert.equal(await subscription.getByRole('progressbar').count(), 1);
  await quota.getByText('58%', { exact: true }).waitFor();
  await checkQuotaFill(weeklyQuota, 58);
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-subscription-pro.png') });
  await rm(proPlan);
  await refreshSubscription.click();
  await quota.getByText('76%', { exact: true }).waitFor();
  await subscription.getByRole('button', { name: '关闭面板' }).press('Escape');
  await subscription.waitFor({ state: 'detached' });
  assert.ok(await quota.evaluate(element => document.activeElement === element));
  const context = page.getByRole('region', { name: '上下文余量', exact: true });
  await contextRing.press('Enter');
  await context.getByText('140 / 512', { exact: true }).waitFor();
  await context.getByText('剩余 73%', { exact: true }).waitFor();
  assert.equal(await contextRing.getAttribute('aria-description'), '剩余 73%');
  assert.equal(await context.getByRole('region', { name: '账号额度', exact: true }).count(), 0);
  assert.equal(await context.getByRole('region', { name: '会话用量', exact: true }).count(), 0);
  assert.equal(await context.getByRole('region', { name: '最近一次用量', exact: true }).count(), 0);
  assert.equal(await context.locator('dl').count(), 0);
  const contextMeter = context.getByRole('progressbar', { name: '上下文', exact: true });
  assert.deepEqual(await contextMeter.evaluate(meter => [meter.value, meter.max]), [73, 100]);
  assert.equal(await contextMeter.getAttribute('aria-valuetext'), '剩余 73%');
  const contextLayout = (compact = false) => context.evaluate((panel, compact) => {
    const rect = element => element.getBoundingClientRect();
    const frame = rect(panel);
    const form = rect(panel.closest('.composer-wrap').querySelector('.composer'));
    const conversation = rect(panel.closest('.conversation'));
    const bottomLimit = compact ? rect(panel.closest('.composer-wrap').querySelector('.composer-bar')).top : form.top;
    const body = panel.querySelector('.agent-panel-content');
    const viewport = rect(body);
    const remaining = rect(panel.querySelector('.quota-label'));
    const amount = rect(panel.querySelector('.usage-value'));
    const meter = rect(panel.querySelector('progress'));
    const close = panel.querySelector('header > button');
    const button = rect(close);
    return {
      withinComposer: Math.abs(frame.width - Math.min(form.width, 224)) <= 1 && frame.left >= form.left - 1
        && frame.right <= form.right + 1 && frame.top >= conversation.top && frame.bottom <= bottomLimit,
      fitsHeight: frame.height <= 76,
      withoutOverflow: body.scrollWidth === body.clientWidth && body.scrollHeight === body.clientHeight,
      inline: Math.abs(remaining.top - amount.top) <= 1 && remaining.right < amount.left,
      summaryVisible: Math.min(remaining.top, amount.top) >= viewport.top && meter.bottom <= viewport.bottom + 0.5,
      reachable: close.contains(document.elementFromPoint(button.left + button.width / 2, button.top + button.height / 2)),
    };
  }, compact);
  const readableContext = { withinComposer: true, fitsHeight: true, withoutOverflow: true, inline: true, summaryVisible: true, reachable: true };
  await captureZoomedWindow(page, '-context-remaining');
  assert.deepEqual(await contextLayout(), readableContext);
  for (const zoom of [1.25, 2]) {
    await app.evaluate(({ BrowserWindow }, factor) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(factor), zoom);
    await page.waitForFunction(({ width, zoom }) => Math.abs(innerWidth * zoom - width) <= 2, { width: originalWidth, zoom });
    await captureZoomedWindow(page, `-context-remaining-${zoom * 100}`, frame => checkQuotaFill(contextMeter, 73, frame));
    assert.deepEqual(await contextLayout(zoom === 2), readableContext,
      `The complete context meter and its close button fit at ${zoom * 100}% zoom.`);
  }
  await context.getByRole('button', { name: '关闭面板' }).press('Escape');
  await context.waitFor({ state: 'detached' });
  assert.ok(await contextRing.evaluate(element => document.activeElement === element));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(width => innerWidth === width, originalWidth);
  assert.equal(await composer.inputValue(), settingsDraft);

  await composer.fill('/model');
  await composer.press('Enter');
  const currentModelChoice = modelChoices.getByRole('option', { selected: true });
  await currentModelChoice.waitFor();
  assert.ok(await currentModelChoice.evaluate(element => document.activeElement === element));
  await page.keyboard.press('Escape');
  await compute.waitFor({ state: 'detached' });
  assert.ok(await composer.evaluate(element => document.activeElement === element));
  await composer.fill('/reasoning');
  await composer.press('Enter');
  await quickEffort.waitFor();
  assert.ok(await quickEffort.evaluate(element => document.activeElement === element));
  await page.keyboard.press('Escape');
  await compute.waitFor({ state: 'detached' });
  assert.ok(await composer.evaluate(element => document.activeElement === element));
  await composer.fill('/pwd');
  await composer.press('Enter');
  const directoryPanel = page.getByRole('region', { name: '工作目录', exact: true });
  const directoryDetails = directoryPanel.getByRole('group', { name: '工作目录正文' });
  await directoryPanel.waitFor();
  assert.ok(await directoryPanel.getByRole('button', { name: '关闭面板' }).evaluate(element => document.activeElement === element));
  await page.keyboard.press('Tab');
  assert.ok(await directoryDetails.evaluate(element => document.activeElement === element));
  await page.keyboard.press('Escape');
  await directoryPanel.waitFor({ state: 'detached' });
  assert.ok(await composer.evaluate(element => document.activeElement === element));
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), goalWindowSize);
  await page.waitForFunction(([width, height]) => Math.abs(innerWidth - width) <= 2 && Math.abs(innerHeight - height) <= 2, goalWindowSize);
  console.log('Verified Agent menu and settings keyboard paths, compact alignment, and preserved draft selection.');

  await composer.fill('/usage');
  await composer.press('Enter');
  const sessionUsage = usage.getByRole('region', { name: '会话用量' });
  const accountUsage = usage.getByRole('region', { name: '账号额度' });
  await sessionUsage.getByText('140 / 512', { exact: true }).waitFor();
  assert.deepEqual(await sessionUsage.getByRole('progressbar', { name: '上下文', exact: true })
    .evaluate(meter => [meter.value, meter.max]), [140, 512]);
  assert.deepEqual((await sessionUsage.locator('dt').allTextContents()).slice(0, 3), ['总计', '输入', '输出']);
  await accountUsage.getByText('剩余 76%', { exact: true }).waitFor();
  const weekly = accountUsage.getByRole('progressbar', { name: /项目共享额度与连续交付窗口 · 每周$/ });
  const specificQuota = accountUsage.locator('.quota-disclosure > summary');
  const specificAmount = specificQuota.locator('.quota-disclosure-remaining');
  await specificQuota.getByText('专项额度', { exact: true }).waitFor();
  await specificAmount.waitFor();
  assert.equal(await specificAmount.textContent(), '剩余 8%');
  assert.equal(await weekly.count(), 0, 'The full quota name stays behind its disclosure.');
  const usageSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
  await page.waitForFunction(() => Math.abs(innerWidth - 740) <= 2 && Math.abs(innerHeight - 520) <= 2);
  await specificQuota.scrollIntoViewIfNeeded();
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-usage-compact.png') });
  await specificQuota.press('Enter');
  await weekly.waitFor();
  await specificAmount.waitFor({ state: 'hidden' });
  await weekly.locator('..').getByText('剩余 8%', { exact: true }).waitFor();
  const quotaDetailFits = () => weekly.evaluate(meter => {
    const quota = meter.closest('.quota');
    const name = quota.querySelector('.quota-label');
    const period = quota.querySelector('.quota-meta span');
    const reset = quota.querySelector('.quota-meta time');
    const percent = quota.querySelector('.usage-value');
    const outer = quota.closest('.agent-panel-content');
    const textRange = document.createRange();
    textRange.selectNodeContents(name);
    const lines = [...textRange.getClientRects()];
    const nameBox = name.getBoundingClientRect();
    const valueBox = percent.getBoundingClientRect();
    const meterBottom = meter.getBoundingClientRect().bottom;
    return quota.dataset.nearLimit === 'true' && lines.length > 1
      && lines.every(line => line.left >= nameBox.left - 1 && line.right <= nameBox.right + 1)
      && name.title === meter.getAttribute('aria-label') && name.textContent.endsWith('连续交付窗口')
      && valueBox.left > nameBox.right && Math.abs(valueBox.top - nameBox.top) <= 1
      && period.getBoundingClientRect().top >= meterBottom && reset.getBoundingClientRect().top >= meterBottom
      && outer.scrollWidth === outer.clientWidth && meter.value === 8;
  });
  assert.ok(await quotaDetailFits(), 'A long quota title wraps within the detail, with the amount aligned and timing below.');
  assert.equal(await weekly.locator('..').locator('time').getAttribute('datetime'), new Date(1795670400000).toISOString());
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  try {
    await page.waitForFunction(() => Math.abs(innerWidth - 592) <= 2);
    assert.ok(await quotaDetailFits(), 'The complete quota title and timing also fit at 125%.');
    assert.ok(!await specificAmount.isVisible(), 'The expanded quota shows the amount only in the meter.');
    await weekly.locator('..').scrollIntoViewIfNeeded();
    await captureZoomedWindow(page, '-usage-specific-expanded-125');
  } finally {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
    await page.waitForFunction(() => Math.abs(innerWidth - 740) <= 2);
  }
  const closeUsage = usage.getByRole('button', { name: '关闭面板' });
  const refreshUsage = usage.getByRole('button', { name: '刷新用量' });
  const usageDetails = usage.getByRole('group', { name: '用量明细' });
  await closeUsage.press('Tab');
  assert.ok(await usageDetails.evaluate(element => document.activeElement === element));
  assert.ok(await usageDetails.evaluate(element => element.scrollHeight > element.clientHeight));
  const refreshPosition = await refreshUsage.boundingBox();
  await usageDetails.press('End');
  await page.waitForFunction(() => {
    const body = document.querySelector('[data-kind="usage"] .agent-panel-content');
    return body.scrollHeight - body.clientHeight - body.scrollTop <= 2;
  });
  assert.deepEqual(await refreshUsage.boundingBox(), refreshPosition);
  const usageScroll = await usageDetails.evaluate(element => element.scrollTop);
  await refreshUsage.focus();
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-usage-specific-expanded.png') });
  await writeFile(join(profile, 'usage-live-update'), '');
  await refreshUsage.press('Enter');
  await accountUsage.getByText('剩余 33%', { exact: true }).waitFor();
  await quota.getByText('33%', { exact: true }).waitFor();
  assert.equal(await contextRing.getAttribute('aria-description'), '剩余 73%');
  assert.equal(await weekly.count(), 1);
  await usage.getByRole('button', { name: '刷新中…' }).waitFor();
  await writeFile(join(profile, 'usage-reply'), '');
  await refreshUsage.waitFor();
  await accountUsage.getByText('剩余 33%', { exact: true }).waitFor();
  assert.equal(await accountUsage.getByText('剩余 69%', { exact: true }).count(), 0);
  assert.ok(Math.abs(await usageDetails.evaluate(element => element.scrollTop) - usageScroll) <= 2);
  await specificQuota.press('Space');
  await weekly.waitFor({ state: 'detached' });
  await specificAmount.waitFor();
  await Promise.all([rm(join(profile, 'usage-live-update')), rm(join(profile, 'usage-reply'))]);
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), usageSize);
  await page.waitForFunction(([width, height]) => Math.abs(innerWidth - width) <= 2 && Math.abs(innerHeight - height) <= 2, usageSize);
  await writeFile(join(profile, 'usage-context-only'), '');
  await refreshUsage.click();
  await usage.getByRole('button', { name: '刷新中…' }).waitFor();
  await writeFile(join(profile, 'usage-reply'), '');
  await sessionUsage.getByText('上限 512', { exact: true }).waitFor();
  await accountUsage.waitFor({ state: 'detached' });
  assert.equal(await quota.innerText(), '');
  assert.equal(await contextRing.getAttribute('aria-description'), '暂无上下文余量');
  assert.equal(await usage.getByRole('progressbar').count(), 0);
  assert.equal(await usage.getByText('当前没有可显示的用量。').count(), 0);
  await refreshUsage.waitFor();
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-usage-context-only.png') });
  await Promise.all([rm(join(profile, 'usage-context-only')), rm(join(profile, 'usage-reply'))]);
  await closeUsage.press('Tab');
  assert.ok(await usageDetails.evaluate(element => document.activeElement === element));
  await page.keyboard.press('Escape');
  await usage.waitFor({ state: 'detached' });
  assert.ok(await composer.evaluate(element => document.activeElement === element));
  await contextRing.press('Enter');
  await context.getByText('上限 512', { exact: true }).waitFor();
  assert.equal(await contextMeter.count(), 0);
  await context.getByRole('button', { name: '关闭面板' }).press('Escape');
  await context.waitFor({ state: 'detached' });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
  await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520);
  await composer.fill('/mcp');
  await composer.press('Enter');
  const inventory = page.getByRole('region', { name: 'MCP 服务器' });
  const inventoryBody = inventory.getByRole('group', { name: 'MCP 服务器正文' });
  const docsName = '团队文档与历史记录检索服务';
  const docsServer = inventory.locator('summary').filter({ hasText: docsName });
  const tools = inventory.getByRole('list', { name: docsName + ' 的工具' });
  await docsServer.getByText('已连接 · 42 个工具', { exact: true }).waitFor();
  assert.equal(await tools.count(), 0);
  await docsServer.press('Enter');
  await tools.getByText('document_tool_01', { exact: true }).waitFor();
  assert.equal(await tools.locator('li').count(), 40);
  await inventory.getByText('OAuth 鉴权', { exact: true }).waitFor();
  await inventory.getByRole('button', { name: '显示更多工具' }).press('Enter');
  await tools.getByText('document_tool_42', { exact: true }).waitFor();
  await docsServer.press('Enter');
  await tools.waitFor({ state: 'detached' });
  const failedServer = inventory.locator('summary').filter({ hasText: '缺陷跟踪服务' });
  await failedServer.getByText('需要登录 · 工具读取失败', { exact: true }).waitFor();
  await failedServer.press('Enter');
  await inventory.getByText('登录已过期，请重新授权后读取工具。', { exact: true }).waitFor();
  assert.equal(await inventory.getByText('未登录', { exact: true }).count(), 0);
  assert.ok(await inventoryBody.evaluate(element => element.scrollWidth === element.clientWidth));
  assert.ok(await inventory.evaluate(element => {
    const panel = element.getBoundingClientRect();
    const input = document.querySelector('form.composer').getBoundingClientRect();
    return panel.left === input.left && panel.right === input.right;
  }));
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-mcp-compact.png') });
  await writeFile(join(profile, 'mcp-next-error'), '');
  await inventory.getByRole('button', { name: '加载更多' }).press('Enter');
  await inventory.getByRole('alert').filter({ hasText: '模拟读取下一页失败' }).waitFor();
  assert.equal(await docsServer.count(), 1);
  await inventory.getByRole('button', { name: '重试' }).press('Enter');
  await inventory.getByText('不支持登录 · 0 个工具', { exact: true }).waitFor();
  assert.equal(await docsServer.count(), 1);
  assert.ok(await inventoryBody.evaluate(element => element === document.activeElement));
  await page.keyboard.press('Escape');
  await inventory.waitFor({ state: 'detached' });
  await composer.fill('/mcp verbose');
  await composer.press('Enter');
  await tools.getByText('document_tool_01', { exact: true }).waitFor();
  await inventoryBody.press('Escape');
  await inventory.waitFor({ state: 'detached' });
  assert.ok(await composer.evaluate(element => document.activeElement === element));
  await composer.fill('/skills');
  await composer.press('Enter');
  const skills = page.getByRole('region', { name: '技能', exact: true });
  const searchSkills = skills.getByRole('searchbox', { name: '搜索技能' });
  const skillRows = skills.locator('.extension-skill');
  await skills.getByText('工作区复核', { exact: true }).waitFor();
  await skills.getByText('核对改动、测试证据和交付记录。', { exact: true }).waitFor();
  const disabledSkill = skillRows.filter({ hasText: 'offline-handbook' });
  await disabledSkill.getByText('用户 · 已停用', { exact: true }).waitFor();
  assert.equal(await skillRows.count(), 30);
  assert.equal(await skills.getByText('workspace-checklist-32', { exact: true }).count(), 0);
  assert.ok(await skills.getByRole('group').evaluate(element => element.scrollWidth === element.clientWidth));
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-skills-compact.png') });
  await searchSkills.fill('workspace-review');
  await skillRows.nth(1).waitFor({ state: 'detached' });
  await skillRows.getByText('工作区复核', { exact: true }).waitFor();
  await searchSkills.fill('交接清单 32');
  await skills.getByText('workspace-checklist-32', { exact: true }).waitFor();
  assert.equal(await skillRows.count(), 1);
  await searchSkills.fill('不存在的技能');
  await skills.getByRole('status').getByText('没有匹配的技能。', { exact: true }).waitFor();
  await searchSkills.fill('');
  assert.equal(await skillRows.count(), 30);
  const moreSkills = skills.getByRole('button', { name: '加载更多' });
  await moreSkills.press('Enter');
  await moreSkills.waitFor({ state: 'detached' });
  assert.equal(await skillRows.count(), 34);
  assert.ok(await skills.getByRole('group').evaluate(element => document.activeElement === element));
  await page.keyboard.press('Escape');
  await skills.waitFor({ state: 'detached' });
  assert.ok(await composer.evaluate(element => document.activeElement === element));
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), usageSize);
  await page.waitForFunction(([width, height]) => Math.abs(innerWidth - width) <= 2 && Math.abs(innerHeight - height) <= 2, usageSize);
  await composer.fill('/permissions');
  await composer.press('Enter');
  await selectedPermission.getByText('跟随会话', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await permissionPanel.waitFor({ state: 'detached' });
  assert.ok(await composer.evaluate(element => element === document.activeElement));
  await composer.fill('/agents');
  await composer.press('Enter');
  await page.getByRole('region', { name: '代理与团队' }).getByText('fixture-subagent', { exact: true }).waitFor();
  await page.getByRole('button', { name: '关闭面板' }).click();
  if (screenshot) {
    const latest = page.getByRole('button', { name: '滚到最新消息' });
    if (await latest.isVisible()) await latest.click();
    if (linux) execFileSync('import', ['-window', String(windowId), screenshot]);
    else {
      await page.getByRole('button', { name: '切换终端' }).click();
      await checkAlignment(page);
      await page.screenshot({ path: screenshot });
    }
  }
  await composer.fill('验证审批与表单。');
  await composer.press('Enter');
  await transcript.getByText('验证审批与表单。', { exact: true }).waitFor();
  await page.locator('.send.stop:enabled').waitFor();
  const approvalSummary = '已核对待执行命令和工作目录。';
  await liveReasoning.getByText(approvalSummary, { exact: true }).waitFor();
  const approvalContext = archivedReasoning.filter({ hasText: approvalSummary });
  assert.equal(await approvalContext.count(), 0);
  await transcript.hover({ position: { x: 12, y: 24 } });
  await page.mouse.wheel(0, -640);
  await page.waitForFunction(() => {
    const element = document.querySelector('.timeline');
    return element.scrollHeight - element.clientHeight - element.scrollTop >= 400;
  });
  const latest = page.getByRole('button', { name: '滚到最新消息' });
  await latest.waitFor();
  const anchor = await readingPosition(transcript);
  await composer.fill('/usage');
  await composer.press('Enter');
  const approval = page.getByRole('region', { name: '确认命令操作' });
  await approval.getByText('还有 1 项', { exact: true }).waitFor();
  await approval.getByText(process.env.SPAN_TEST_SSH_ALIAS || '本机', { exact: true }).waitFor();
  await approval.getByText('工作目录', { exact: true }).waitFor();
  const pendingAnnouncement = page.locator('.interaction-announcement');
  assert.equal(await pendingAnnouncement.innerText(), '等待审批');
  assert.equal(await page.locator('.composer-status').innerText(), '');
  const afterApproval = await readingPosition(transcript);
  assert.equal(afterApproval.text, anchor.text);
  assert.ok(Math.abs(afterApproval.offset - anchor.offset) <= 2,
    `Approval moved the visible message from ${anchor.offset}px to ${afterApproval.offset}px.`);
  const layout = await approval.evaluate(element => {
    const body = element.querySelector('.approval-body');
    const actions = element.querySelector('.approval-actions');
    const button = actions.querySelector('button').getBoundingClientRect();
    const hit = document.elementFromPoint(button.left + button.width / 2, button.top + button.height / 2);
    return { scrolls: body.scrollHeight > body.clientHeight, canAnswer: actions.contains(hit),
      popoverAbove: document.querySelector('.agent-panel')?.getBoundingClientRect().bottom <= element.getBoundingClientRect().top };
  });
  assert.deepEqual(layout, { scrolls: true, canAnswer: true, popoverAbove: true });
  await composer.press('Escape');
  await usage.waitFor({ state: 'detached' });
  await liveReasoning.waitFor({ state: 'detached' });
  await jumpArrow.waitFor();
  assert.equal(await jumpDots.count(), 0, 'Waiting for approval shows the arrow without running dots');
  assert.ok(await jumpPlacement(), 'The jump button sits above the approval card');
  await latest.press('Enter');
  const waitingCommand = transcript.locator('[data-card="command"][data-awaiting="approval"]');
  await waitingCommand.getByText('待审批', { exact: true }).waitFor();
  const contextTitle = approvalContext.locator('summary');
  await contextTitle.press('Enter');
  await approvalContext.locator('.card-body').getByText(approvalSummary, { exact: true }).waitFor();
  assert.ok(await approval.isVisible());
  await contextTitle.press('Enter');
  await transcript.evaluate((element, top) => { element.scrollTop = top; }, anchor.scrollTop);
  await latest.waitFor();
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-approval.png') });
  const windowSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
  const wasTerminalOpen = await terminalToggle.getAttribute('aria-pressed') === 'true';
  if (!wasTerminalOpen) await terminalToggle.click();
  await page.locator('section.terminal-panel').waitFor();
  const preview = page.getByRole('complementary', { name: '文件预览' });
  const restorePreview = page.getByRole('button', { name: '继续预览', exact: true });
  const canvasAction = page.getByRole('button', { name: '打开画布', exact: true });
  let fileContent;
  let fileOpener;
  if (!process.env.SPAN_TEST_SSH_ALIAS) {
    await page.getByRole('button', { name: '文件', exact: true }).click();
    const readme = page.getByRole('button', { name: 'README.md' });
    fileOpener = await readme.elementHandle();
    await readme.click();
    const content = preview.locator('.preview-content');
    await content.focus();
    fileContent = await content.elementHandle();
    assert.ok(await approval.evaluate(element =>
      element.getBoundingClientRect().right <= document.querySelector('#file-preview').getBoundingClientRect().left));
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
  await page.waitForFunction(() => innerWidth <= 760 && innerHeight <= 540);
  if (fileContent) {
    await preview.waitFor({ state: 'hidden' });
    await restorePreview.waitFor();
    assert.equal(await restorePreview.isEnabled(), false);
    assert.equal(await restorePreview.getAttribute('title'), '处理请求后可继续预览');
    assert.ok(await restorePreview.locator('svg').isVisible());
    assert.equal(await restorePreview.locator('span').isVisible(), false);
    assert.equal(await canvasAction.count(), 0);
    assert.ok(await approval.evaluate(element => document.activeElement === element));
  }
  await mountedTerminal.evaluate((element, height) => { element.style.height = `${height}px`; }, expandedDockHeight);
  assert.equal(await dockHeight(), defaultDockHeight, 'An approval leaves room for the full interaction in a narrow window.');
  await composer.fill(Array(20).fill('处理审批后请继续，保留本次检查的结果。').join('\n'));
  assert.ok(await composer.evaluate(element => element.scrollHeight > element.clientHeight));
  const draftAction = page.getByRole('button', { name: '追加', exact: true });
  assert.ok(await draftAction.isEnabled());
  assert.ok(await draftAction.evaluate(button => {
    const [red, green, blue] = getComputedStyle(button).backgroundColor.match(/\d+/g).map(Number);
    return Math.max(red, green, blue) < 120;
  }), 'Pending approval should take visual priority over the enabled draft action.');
  assert.ok(await branch.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const breadcrumb = element.previousElementSibling;
    const title = breadcrumb.querySelector('strong');
    const fits = bounds.left >= breadcrumb.getBoundingClientRect().right &&
      bounds.right <= element.parentElement.nextElementSibling.getBoundingClientRect().left &&
      bounds.bottom <= element.closest('.topbar').getBoundingClientRect().bottom;
    const branchInTooltip = breadcrumb.querySelector('.breadcrumb-workspace').title.includes(element.title);
    return title.scrollWidth === title.clientWidth && (bounds.width ? fits : branchInTooltip);
  }), 'The branch fits before the window actions or appears in the workspace tooltip.');
  const compactApproval = await page.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const body = rect('.approval-body');
    const command = document.querySelector('.approval-operation pre').firstChild;
    const firstLine = document.createRange();
    firstLine.setStart(command, 0);
    firstLine.setEnd(command, command.textContent.indexOf('\n'));
    const commandStart = firstLine.getBoundingClientRect();
    const refuse = rect('.approval-actions button');
    const hit = document.elementFromPoint(refuse.left + refuse.width / 2, refuse.top + refuse.height / 2);
    return {
      history: rect('.timeline').height,
      terminal: rect('.terminal-canvas').height,
      scope: rect('.approval-context').bottom <= body.bottom,
      command: commandStart.top >= body.top && commandStart.bottom <= body.bottom + 1,
      order: rect('.approval').bottom < rect('.goal-strip').top && rect('.goal-strip').bottom < rect('.composer').top &&
        rect('.composer').bottom <= rect('.terminal-panel').top,
      action: Boolean(hit?.closest('.approval-actions button')),
    };
  });
  assert.ok(compactApproval.history >= 44 && compactApproval.terminal >= 70 && compactApproval.scope && compactApproval.command &&
    compactApproval.order && compactApproval.action, `Approval layout at the minimum window size: ${JSON.stringify(compactApproval)}`);
  assert.ok(await jumpPlacement(), 'The centered jump button stays above the approval and clear of the transcript');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-approval-compact.png') });
  const pendingDraft = await composer.inputValue();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2.5));
  await page.waitForFunction(() => innerWidth === 296 && innerHeight === 208 &&
    document.querySelector('.workbench[data-compact-sidebar]'));
  if (fileOpener) {
    assert.equal(await fileOpener.evaluate(element => element.isConnected), false,
      'The file list unmounts when the docked sidebar switches to the closed overlay.');
  }
  await approval.focus();
  assert.ok(await approval.evaluate(element => {
    const conversation = element.closest('.conversation');
    const { top, bottom } = conversation.getBoundingClientRect();
    return [...element.querySelectorAll('.approval-actions button')].every(button => {
      const rect = button.getBoundingClientRect();
      return rect.top >= top && rect.bottom <= bottom + 0.5 &&
        button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    });
  }), 'At 250%, approvals remain reachable with the terminal docked.');
  await captureZoomedWindow(page, '-approval-250');
  await composer.scrollIntoViewIfNeeded();
  await composer.focus();
  assert.ok(await composer.evaluate(field => {
    const clip = field.closest('.conversation').getBoundingClientRect();
    const bounds = field.getBoundingClientRect();
    return field === document.activeElement && bounds.top >= clip.top - 0.5 && bounds.bottom <= clip.bottom + 0.5;
  }), 'The draft remains reachable by scrolling while an approval is pending at 250%.');
  assert.equal(await composer.inputValue(), pendingDraft);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520 &&
    !document.querySelector('.workbench[data-compact-sidebar]'));
  const approvalDetails = approval.getByRole('group', { name: '操作详情' });
  await approval.focus();
  await page.keyboard.press('Tab');
  assert.ok(await approvalDetails.evaluate(element => document.activeElement === element));
  await page.keyboard.press('End');
  await page.waitForFunction(() => {
    const reason = document.querySelector('.approval-reason');
    const body = reason.parentElement.getBoundingClientRect();
    const text = reason.getBoundingClientRect();
    return text.top >= body.top && text.bottom <= body.bottom + 1;
  });
  await page.keyboard.press('Home');
  await page.waitForFunction(() => document.querySelector('.approval-body').scrollTop === 0);
  await composer.fill('');
  await approval.getByRole('button', { name: '拒绝' }).press('Enter');
  const question = page.getByRole('region', { name: 'Agent 请求输入' });
  await question.waitFor();
  assert.ok(await question.evaluate(element => document.activeElement === element));
  assert.equal(await pendingAnnouncement.innerText(), '等待回答');
  assert.equal(await page.locator('.composer-status').innerText(), '');
  const platformField = question.getByRole('combobox', { name: '验证平台' });
  await page.keyboard.press('Tab');
  assert.ok(await platformField.evaluate(element => document.activeElement === element));
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-question-compact.png') });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(() => innerWidth === 592 && innerHeight === 416);
  const answerLayout = await question.evaluate(element => {
    const body = element.querySelector('.approval-body');
    const viewport = body.getBoundingClientRect();
    const controls = [...element.querySelectorAll('.interaction-field')].map(field => {
      const control = field.querySelector('select, input').getBoundingClientRect();
      const label = field.querySelector('label').getBoundingClientRect();
      return { control, label };
    });
    const submit = element.querySelector('button.primary');
    const { x, y, width, height } = submit.getBoundingClientRect();
    const conversation = element.closest('.conversation');
    return {
      fieldsFit: controls.every(({ control, label }) =>
        label.bottom <= control.top && label.top >= viewport.top && control.bottom <= viewport.bottom + 1) &&
        controls[0].control.right < controls[1].control.left && body.scrollHeight === body.clientHeight,
      canSubmit: submit.contains(document.elementFromPoint(x + width / 2, y + height / 2)),
      history: conversation.querySelector('.timeline').clientHeight,
      composerFits: conversation.querySelector('.composer').getBoundingClientRect().bottom <=
        conversation.getBoundingClientRect().bottom,
    };
  });
  assert.ok(answerLayout.fieldsFit && answerLayout.canSubmit && answerLayout.history >= 19 && answerLayout.composerFits,
    `Answer layout with the terminal open at 125%: ${JSON.stringify(answerLayout)}`);
  assert.ok(await jumpPlacement(), 'The centered jump button stays above the answer form at 125%');
  await captureZoomedWindow(page, '-question-compact-125');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520);
  await platformField.selectOption('@other');
  const otherPlatform = question.getByRole('textbox', { name: '验证平台（其他）' });
  await otherPlatform.fill('其他平台');
  assert.deepEqual(await otherPlatform.evaluate(element => new FormData(element.form).getAll('platform')), ['其他平台']);
  await platformField.selectOption('桌面');
  await otherPlatform.waitFor({ state: 'detached' });
  await question.getByRole('textbox', { name: '验证结果' }).fill('布局正常');
  await question.getByRole('button', { name: '提交回答' }).press('Enter');
  await question.waitFor({ state: 'detached' });
  assert.ok(await composer.evaluate(element => document.activeElement === element));
  assert.equal(await dockHeight(), expandedDockHeight, 'The selected dock height returns after the last interaction.');
  await dockGrip.press('Enter');
  assert.equal(await dockHeight(), defaultDockHeight);
  await latest.click();
  await page.getByText('审批回复：拒绝，已收到回答。', { exact: true }).waitFor();
  const approvalProcess = transcript.getByRole('button', { name: '任务过程', exact: true }).last();
  await approvalProcess.waitFor();
  if (await approvalProcess.getAttribute('aria-expanded') === 'false') await approvalProcess.press('Enter');
  await approvalContext.waitFor();
  assert.equal(await approvalContext.count(), 1);
  await approvalProcess.press('Enter');
  if (fileContent) {
    await canvasAction.waitFor();
    await restorePreview.click();
    await preview.getByText('README.md', { exact: true }).waitFor();
    assert.ok(await fileContent.evaluate(element => element.isConnected && document.activeElement === element));
    assert.equal(await page.locator('main[inert]').count(), 1);
    assert.ok(await preview.evaluate(element => element.offsetWidth === element.parentElement.offsetWidth));
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-preview-restored.png') });
    await terminalToggle.click();
    await preview.waitFor({ state: 'hidden' });
    assert.equal(await terminalToggle.getAttribute('aria-pressed'), 'true');
    await restorePreview.click();
    await fileContent.press('Escape');
    await preview.waitFor({ state: 'detached' });
    assert.equal(await fileContent.evaluate(element => element.isConnected), false);
    assert.ok(await page.getByRole('button', { name: 'README.md' }).evaluate(element => element === document.activeElement),
      'Closing the preview returns focus to the replacement file row after a zoom transition.');
    await fileOpener.dispose();
    console.log('Verified the compact preview fills the workspace, yields to approval or terminal, and restores keyboard focus.');
  }
  await page.getByRole('button', { name: '停止', exact: true }).waitFor({ state: 'detached' });
  await composer.fill('验证后台撤回审批。');
  await composer.press('Enter');
  await liveReasoning.getByText('已准备可撤回的审批请求。', { exact: true }).waitFor();
  await liveReasoning.press('Enter');
  const approvalReference = reasoningPanel.getByRole('link', { name: '审批说明' });
  await approvalReference.focus();
  assert.ok(await approvalReference.evaluate(element => document.activeElement === element));
  await writeFile(join(profile, 'show-withdrawable-approval'), '');
  await reasoningPanel.waitFor({ state: 'detached' });
  await approvalDetails.waitFor();
  assert.ok(await approval.evaluate(element => document.activeElement === element),
    'A new approval should take focus from a link inside the closing reasoning panel.');
  if (await latest.isVisible()) await latest.click();
  const inlineSummary = archivedReasoning.filter({ hasText: '已准备可撤回的审批请求。' });
  await inlineSummary.locator('summary').press('Enter');
  const inlineReference = inlineSummary.getByRole('link', { name: '审批说明' });
  await inlineReference.focus();
  assert.ok(await inlineReference.evaluate(element => document.activeElement === element));
  await writeFile(join(profile, 'withdraw-focused-approval'), '');
  await approval.waitFor({ state: 'detached' });
  await liveReasoning.waitFor();
  assert.ok(await liveReasoning.evaluate(element => document.activeElement === element),
    'When the approval ends during the turn, focus should follow the reasoning back to its fixed line.');
  await writeFile(join(profile, 'show-withdrawable-approval-again'), '');
  await approvalDetails.waitFor();
  await approvalDetails.focus();
  await approvalDetails.evaluate(element => element.blur());
  const focusOutsideCard = () => page.evaluate(() => document.activeElement === document.body);
  assert.ok(await focusOutsideCard());
  await readingPosition(transcript);
  await transcript.hover({ position: { x: 12, y: 12 } });
  await page.mouse.wheel(0, -640);
  await page.waitForFunction(() => {
    const element = document.querySelector('.timeline');
    return element.scrollHeight - element.clientHeight - element.scrollTop >= 240;
  });
  const beforeWithdrawal = await readingPosition(transcript);
  assert.ok(await transcript.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop >= 240),
    'The reader should be well above the live turn before the approval is withdrawn.');
  await writeFile(join(profile, 'withdraw-approval'), '');
  await approval.waitFor({ state: 'detached' });
  assert.ok(await focusOutsideCard(), 'Withdrawing an approval after the reader left it must not focus the composer.');
  const afterWithdrawal = await readingPosition(transcript);
  assert.equal(afterWithdrawal.text, beforeWithdrawal.text);
  assert.ok(Math.abs(afterWithdrawal.offset - beforeWithdrawal.offset) <= 2);
  await page.getByRole('button', { name: '停止', exact: true }).waitFor({ state: 'detached' });
  console.log('Verified backend approval withdrawal preserves the reading position and leaves focus outside the card.');
  const heading = page.locator('.breadcrumb strong');
  const previousTitle = await heading.textContent();
  const longTitle = '工作台架构评审与 Windows 和 EL8 桌面的窗口布局验收';
  await composer.fill('/rename ' + longTitle);
  await composer.press('Enter');
  await heading.filter({ hasText: longTitle }).waitFor();
  await grip.press('End');
  await page.waitForFunction(() => {
    const grip = document.querySelector('.sidebar-grip');
    return grip.getAttribute('aria-valuenow') === grip.getAttribute('aria-valuemax');
  });
  const separatorFocusVisible = () => grip.evaluate(element => {
    const mark = getComputedStyle(element, '::after');
    return element.matches(':focus-visible') && getComputedStyle(element).outlineStyle === 'none' &&
      mark.outlineStyle === 'solid' && parseFloat(mark.height) < element.clientHeight / 2 &&
      mark.backgroundColor !== getComputedStyle(element.parentElement).backgroundColor;
  });
  assert.ok(await separatorFocusVisible(), 'The focused separator should show a local focus indicator.');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-sidebar-focus.png') });
  await page.emulateMedia({ forcedColors: 'active' });
  assert.ok(await separatorFocusVisible(), 'The separator focus should remain visible in forced colors.');
  await page.emulateMedia({ forcedColors: null });
  const titlebarLayout = () => heading.evaluate(element => {
    const location = element.closest('.titlebar-location');
    const workspace = location.querySelector('.breadcrumb-workspace');
    const workspaceName = workspace.lastElementChild;
    const branch = location.querySelector('.branch');
    const terminal = location.parentElement.querySelector('.terminal-toggle').getBoundingClientRect();
    const region = navigator.windowControlsOverlay.getTitlebarAreaRect();
    return {
      width: element.clientWidth, available: location.clientWidth, path: workspace.title,
      title: element.title.split('\n')[0], titleMetadata: element.title.includes(workspace.title),
      workspaceNameHidden: getComputedStyle(workspaceName).clipPath !== 'none',
      workspaceNameFits: workspaceName.scrollWidth === workspaceName.clientWidth,
      branchNameHidden: getComputedStyle(branch).display === 'none',
      branchInTooltip: workspace.title.includes(branch.title),
      terminalFits: terminal.left >= location.getBoundingClientRect().right && terminal.right <= region.right,
    };
  });
  const narrowTitle = await titlebarLayout();
  assert.equal(narrowTitle.title, longTitle);
  assert.ok(narrowTitle.path && narrowTitle.branchInTooltip && narrowTitle.titleMetadata && narrowTitle.terminalFits);
  const compactTitlebar = narrowTitle.available <= 280;
  assert.equal(narrowTitle.workspaceNameHidden, compactTitlebar);
  assert.equal(narrowTitle.branchNameHidden, narrowTitle.available <= 400);
  if (compactTitlebar) assert.ok(narrowTitle.width >= narrowTitle.available - 73);
  if (screenshot) {
    await composer.focus();
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-titlebar-narrow.png') });
  }
  await grip.press('Home');
  const mediumTitle = await titlebarLayout();
  assert.ok(mediumTitle.available > 280 && mediumTitle.available <= 400 && mediumTitle.width > narrowTitle.width,
    `Expected the intermediate title bar after narrowing the sidebar: ${JSON.stringify(mediumTitle)}`);
  assert.ok(!mediumTitle.workspaceNameHidden && mediumTitle.workspaceNameFits && mediumTitle.branchNameHidden &&
    mediumTitle.branchInTooltip && mediumTitle.terminalFits);
  if (screenshot) {
    await composer.focus();
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-titlebar-medium.png') });
  }
  await grip.press('End');
  const showSidebar = page.getByRole('button', { name: '展开侧栏' });
  await page.getByRole('button', { name: '收起侧栏' }).press('Enter');
  await showSidebar.waitFor();
  assert.ok(await showSidebar.evaluate(element => element === document.activeElement));
  assert.ok(await heading.evaluate((element, previous) => element.clientWidth > previous &&
    getComputedStyle(element.closest('.breadcrumb').querySelector('.breadcrumb-workspace span')).clipPath === 'none',
  narrowTitle.width));
  await showSidebar.press('Enter');
  await grip.dblclick();
  await composer.fill('/rename ' + previousTitle);
  await composer.press('Enter');
  await page.waitForFunction(title => document.querySelector('.breadcrumb strong')?.textContent === title, previousTitle);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2));
  await page.waitForFunction(() => innerWidth === 370 && innerHeight === 260);
  await page.waitForFunction(() => {
    const grip = document.querySelector('.sidebar-grip');
    const width = String(grip.parentElement.offsetWidth);
    return grip.getAttribute('aria-valuenow') === width && grip.getAttribute('aria-valuemin') === width &&
      grip.getAttribute('aria-valuemax') === width && grip.getAttribute('aria-valuetext') === `${width} 像素`;
  });
  await checkCompactTitlebar(page);
  if (!process.env.SPAN_TEST_SSH_ALIAS) {
    await sidebar.getByRole('button', { name: '文件', exact: true }).click();
    const fileSidebar = sidebar.locator('.file-list');
    const fileChooser = sidebar.getByRole('button', { name: '选择本地工作区', exact: true });
    const readme = fileSidebar.getByRole('button', { name: 'README.md', exact: true });
    const settings = fileSidebar.getByRole('button', { name: 'settings.json', exact: true });
    await settings.waitFor();
    const fileLayout = await fileSidebar.evaluate(list => {
      const header = list.previousElementSibling;
      const chooser = header.querySelector('.file-choose');
      const readme = list.querySelector('button[aria-label="README.md"]');
      const settings = list.querySelector('button[aria-label="settings.json"]');
      const rect = element => element.getBoundingClientRect();
      const title = readme.querySelector('.file-reference-name');
      const stem = title.firstElementChild;
      const suffix = document.createRange();
      suffix.selectNode(settings.querySelector('.file-reference-name').lastChild);
      const hit = element => {
        const { left, top, width, height } = rect(element);
        return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
      };
      return {
        readmeFits: stem.clientWidth === stem.scrollWidth && rect(title).right <= rect(readme).right,
        settingsSuffixFits: settings.querySelector('.file-reference-name').lastChild.textContent === '.json' &&
          suffix.getBoundingClientRect().right <= rect(settings).right - 2,
        rowsVisible: rect(readme).top >= rect(list).top && rect(settings).bottom <= rect(list).bottom,
        workspaceAction: header.querySelector('.file-directory').textContent === 'sample' && hit(chooser),
      };
    });
    assert.deepEqual(fileLayout, { readmeFits: true, settingsSuffixFits: true, rowsVisible: true, workspaceAction: true });
    await fileChooser.press('Tab');
    assert.ok(await readme.evaluate(file => file === document.activeElement));
    await captureZoomedWindow(page, '-file-location-200');
  }
  const titleActions = page.getByRole('button', { name: `会话操作 · ${previousTitle}`, exact: true });
  const titleMenu = page.getByRole('region', { name: '会话操作', exact: true });
  await titleActions.press('Enter');
  await titleMenu.getByRole('button', { name: '重命名', exact: true }).waitFor();
  await captureZoomedWindow(page, '-titlebar-actions-200');
  await page.keyboard.press('Escape');
  await titleMenu.waitFor({ state: 'hidden' });
  assert.ok(await titleActions.evaluate(button => button === document.activeElement));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  console.log('Verified that a long session title keeps space beside the native window controls and sidebar.');
  await app.evaluate(({ BrowserWindow }, [width, height]) =>
    BrowserWindow.getAllWindows()[0].setContentSize(width, height), windowSize);
  await page.waitForFunction(([width, height]) => innerWidth === width && innerHeight === height, windowSize);
  if (!wasTerminalOpen) await terminalToggle.click();
  console.log('Verified long approvals, action visibility, queued input, focus and the backend reply.');
  await writeFile(join(profile, 'hold-goal-clear'), '');
  await composer.fill('/goal clear');
  await composer.press('Enter');
  await goal.focus();
  assert.ok(await goal.evaluate(button => document.activeElement === button));
  await writeFile(join(profile, 'goal-clear'), '');
  await goal.waitFor({ state: 'detached' });
  assert.ok(await composer.evaluate(element => document.activeElement === element));

  await rm(join(profile, 'goal-clear'));
  await composer.fill('/goal 验证展开时清除目标');
  await composer.press('Enter');
  await goal.getByText('验证展开时清除目标', { exact: true }).waitFor();
  await composer.fill('/goal clear');
  await composer.press('Enter');
  const draftAfterClear = '后端清除目标时保留这段草稿。';
  await composer.fill(draftAfterClear);
  await composer.evaluate(element => element.setSelectionRange(2, 5));
  await goal.press('Enter');
  await dismissGoal.press('Tab');
  assert.ok(await goalText.evaluate(element => document.activeElement === element));
  await writeFile(join(profile, 'goal-clear'), '');
  await goalInput.waitFor();
  assert.ok(await goalInput.evaluate(element => document.activeElement === element));
  await page.keyboard.press('Escape');
  await goalPanel.waitFor({ state: 'detached' });
  assert.deepEqual(await composer.evaluate(element => [
    document.activeElement === element, element.value, element.selectionStart, element.selectionEnd,
  ]), [true, draftAfterClear, 2, 5]);
  console.log('Verified focus stays in the expanded Goal panel after a delayed clear and Escape restores the message draft.');
  await agentToggle.press('Enter');
  await createGoal.waitFor();
  await agentToggle.press('Escape');
  await createGoal.waitFor({ state: 'detached' });

  const sendPlanMessage = async text => {
    await composer.fill(text);
    await composer.press('Enter');
  };
  const plan = transcript.locator('[data-card="plan"]').last();
  const planSummary = plan.locator('summary');
  const steps = plan.getByRole('list', { name: '计划步骤' });
  await sendPlanMessage('验证任务计划。');
  await planSummary.getByText('已完成 1/3', { exact: true }).waitFor();
  for (const status of ['已完成', '进行中', '等待中']) {
    await steps.getByRole('img', { name: status, exact: true }).waitFor();
  }
  const waitForTranscriptEnd = () => page.waitForFunction(() => {
    const element = document.querySelector('[data-testid="transcript"]');
    return element && element.scrollHeight - element.clientHeight - element.scrollTop <= 2;
  });
  await waitForTranscriptEnd();
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-plan-active.png') });
  await sendPlanMessage('完成计划。');
  const planAnswer = transcript.getByText('计划验收完成。', { exact: true });
  await planAnswer.waitFor();
  await page.getByRole('button', { name: '停止', exact: true }).waitFor({ state: 'detached' });
  await planSummary.getByText('已完成 3/3', { exact: true }).waitFor();
  await steps.waitFor({ state: 'detached' });
  await waitForTranscriptEnd();
  assert.ok(await planAnswer.evaluate(element => {
    const answer = element.getBoundingClientRect();
    const viewport = element.closest('[data-testid="transcript"]').getBoundingClientRect();
    return answer.top >= viewport.top && answer.bottom <= viewport.bottom;
  }));
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-plan-complete.png') });
  await planSummary.press('Enter');
  await steps.waitFor();
  assert.equal(await steps.getByRole('img', { name: '已完成', exact: true }).count(), 3);
  await planSummary.press('Enter');
  await steps.waitFor({ state: 'detached' });

  await sendPlanMessage('验证任务计划。');
  await planSummary.getByText('已完成 1/3', { exact: true }).waitFor();
  await steps.waitFor();
  await planSummary.press('Enter');
  await steps.waitFor({ state: 'detached' });
  await sendPlanMessage('推进计划。');
  await planSummary.getByText('已完成 2/3', { exact: true }).waitFor();
  assert.equal(await steps.count(), 0);
  await planSummary.getByText('复核窄窗中的长草稿。', { exact: true }).waitFor();
  await planSummary.press('Enter');
  await steps.waitFor();
  await sendPlanMessage('完成计划。');
  await page.getByRole('button', { name: '停止', exact: true }).waitFor({ state: 'detached' });
  await planSummary.getByText('已完成 3/3', { exact: true }).waitFor();
  assert.equal(await steps.getByRole('img', { name: '已完成', exact: true }).count(), 3);
  console.log('Verified live and archived plan details, progress updates, and manual disclosure.');

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
  await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520);
  await sendPlanMessage('验证任务计划。');
  await planSummary.getByText('已完成 1/3', { exact: true }).waitFor();
  await composer.fill('保留准备好的草稿和选区。');
  await composer.evaluate(element => element.setSelectionRange(2, 7));
  await writeFile(join(profile, 'hold-stop'), '');
  await writeFile(join(profile, 'fail-stop'), '');
  await stop.press('Enter');
  const stopError = page.getByRole('alert').filter({ hasText: '模拟停止请求失败' });
  await stopError.waitFor();
  assert.ok(await stop.isEnabled());
  await stop.press('Enter');
  const stopping = page.getByRole('status').filter({ hasText: '正在停止…' });
  await stopping.waitFor();
  await stopError.waitFor({ state: 'detached' });
  assert.equal(await stop.getAttribute('aria-disabled'), 'true');
  assert.ok(await stop.evaluate(element => element === document.activeElement));
  assert.ok(await stopping.evaluate(element => element.clientWidth >= element.scrollWidth));
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-stop-pending.png') });
  await writeFile(join(profile, 'release-stop'), '');
  await stop.waitFor({ state: 'detached' });
  await stopping.waitFor({ state: 'detached' });
  assert.deepEqual(await composer.evaluate(element => [element === document.activeElement,
    element.value, element.selectionStart, element.selectionEnd]), [true, '保留准备好的草稿和选区。', 2, 7]);
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), windowSize);
  await page.waitForFunction(([width, height]) => innerWidth === width && innerHeight === height, windowSize);

  await composer.fill('验证连续工具活动。');
  await composer.press('Enter');
  const progressHeading = transcript.getByRole('heading', { name: '正在核对工作区', level: 1 });
  const reasoningHeading = transcript.getByRole('heading', { name: '已核对记录', level: 2, exact: true });
  const group = transcript.getByRole('button', { name: '任务过程，用时 3 分 18 秒', exact: true }).last();
  const progressDetail = transcript.locator('[data-card="reasoning"] ul ul').getByText('确认记录格式', { exact: true });
  const groupAnswer = transcript.getByRole('heading', { name: '连续工具活动验收完成。', level: 2 });
  const firstCommand = transcript.locator('[data-card="command"]').filter({ hasText: 'git status --short -- review-1' });
  const failedCommand = transcript.locator('[data-card="command"]').filter({ hasText: 'git diff --check -- review-missing' });
  const change = transcript.locator('[data-card="patch"]').filter({ hasText: 'review-notes.md' });
  const inspectedImage = transcript.locator('[data-card="artifact"]').filter({ hasText: 'fixture-inspection.png' });
  await groupAnswer.waitFor();
  await group.waitFor();
  assert.equal(await group.getAttribute('aria-expanded'), 'false');
  assert.equal(await progressHeading.count(), 0);
  assert.equal(await progressDetail.count(), 0);
  assert.equal(await inspectedImage.count(), 0);
  assert.equal(await readFile(join(profile, 'stop-requests'), 'utf8'), '11');
  await rm(join(profile, 'hold-stop'));
  await change.waitFor();
  assert.equal(await change.locator('summary .file-reference-name').getAttribute('title'), 'review/notes/review-notes.md');
  await failedCommand.getByText('失败', { exact: true }).waitFor();
  await failedCommand.getByText('退出码 1', { exact: true }).waitFor();
  assert.equal(await failedCommand.getAttribute('data-failed'), 'true');
  assert.equal(await change.getAttribute('data-failed'), null);
  assert.ok(await failedCommand.locator('summary').evaluate(element => {
    const lead = element.querySelector('.card-icon.lucide-circle-alert');
    const title = element.querySelector('.card-title');
    const status = element.querySelector('.card-status');
    return lead?.getBoundingClientRect().right < title.getBoundingClientRect().left &&
      title.getBoundingClientRect().right < status.getBoundingClientRect().left &&
      getComputedStyle(lead).color === getComputedStyle(status).color;
  }), 'Failed activities use the same warning at the leading icon and the status label.');
  const failureSummary = failedCommand.locator('summary');
  const diagnostic = failureSummary.locator('.card-failure-preview');
  await diagnostic.filter({ hasText: '缺少待复核的记录。' }).waitFor();
  assert.equal(await failedCommand.locator('.tool-output').count(), 0);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
  await page.waitForFunction(() => Math.abs(innerWidth - 740) <= 2 && Math.abs(innerHeight - 520) <= 2);
  const terminalPanel = page.locator('section.terminal-panel');
  const showTerminalAfterReview = await terminalToggle.getAttribute('aria-pressed') === 'true';
  if (showTerminalAfterReview) {
    await terminalToggle.click();
    await terminalPanel.waitFor({ state: 'hidden' });
  }
  await waitForTranscriptEnd();
  await group.press('Enter');
  await progressHeading.waitFor();
  await progressDetail.waitFor();
  const messageType = heading => {
    const prose = getComputedStyle(heading.closest('.prose'));
    return {
      headingSize: parseFloat(getComputedStyle(heading).fontSize),
      bodySize: parseFloat(prose.fontSize),
      lineHeight: parseFloat(prose.lineHeight),
    };
  };
  const progressType = await progressHeading.evaluate(messageType);
  const reasoningType = await reasoningHeading.evaluate(messageType);
  assert.deepEqual(reasoningType, progressType, 'Structured reasoning and commentary use the same typography in the expanded process.');
  const progressGuide = heading => {
    const row = heading.closest('.message');
    const next = row.nextElementSibling;
    if (!next) return null;
    const guide = getComputedStyle(row, '::before');
    const nextGuide = getComputedStyle(next, '::before');
    return {
      index: Number(row.dataset.index),
      nextIndex: Number(next.dataset.index),
      grouped: row.hasAttribute('data-grouped') && next.hasAttribute('data-grouped'),
      borders: [guide.borderInlineStartWidth, nextGuide.borderInlineStartWidth],
      insets: [guide.insetInlineStart, nextGuide.insetInlineStart],
      gap: next.getBoundingClientRect().top - row.getBoundingClientRect().bottom,
    };
  };
  const hasContinuousGuide = ({ index, nextIndex, grouped, borders, insets, gap }) =>
    grouped && nextIndex === index + 1 && borders.every(border => border === '1px') &&
    insets[0] === insets[1] && Math.abs(gap) <= 1;
  let guide;
  const guideDeadline = performance.now() + 1000;
  do {
    guide = await progressHeading.evaluate(progressGuide, undefined, { timeout: 1000 });
    if (guide && hasContinuousGuide(guide)) break;
    // Newly unfolded rows receive their measured offsets on the next layout pass.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  } while (performance.now() < guideDeadline);
  if (!guide || !hasContinuousGuide(guide)) await captureZoomedWindow(page, '-progress-guide-failed');
  assert.ok(guide && hasContinuousGuide(guide),
    `Consecutive progress rows share the same guide without adding vertical space: ${JSON.stringify(guide)}`);
  assert.ok(await progressHeading.evaluate(heading => {
    const prose = heading.closest('.prose');
    const outer = prose.querySelector(':scope > ul');
    const inner = outer.querySelector('li > ul');
    return inner.querySelector('li').getBoundingClientRect().left > outer.querySelector('li').getBoundingClientRect().left;
  }), 'Nested steps in the progress message should remain indented.');
  const progressBox = await progressHeading.boundingBox();
  const groupBox = await group.boundingBox();
  assert.ok(groupBox.y < progressBox.y);
  const rowIndex = element => Number(element.closest('.message').dataset.index);
  const progressIndex = await progressHeading.evaluate(rowIndex);
  const processTop = await transcript.evaluate(element => element.scrollTop);
  // The expanded process retains its anchor. In the compact window the answer can be outside the virtual rows.
  await transcript.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await waitForTranscriptEnd();
  await inspectedImage.getByText('已查看图片', { exact: true }).waitFor();
  assert.ok(await inspectedImage.evaluate(rowIndex) > await groupAnswer.evaluate(rowIndex));
  const answerType = await groupAnswer.evaluate(messageType);
  for (const item of [groupAnswer, failedCommand]) {
    assert.ok(await item.evaluate(element => !element.closest('.message').hasAttribute('data-grouped')));
  }
  assert.equal(answerType.bodySize, 11);
  assert.equal(answerType.lineHeight, 19);
  assert.equal(progressType.bodySize, answerType.bodySize);
  assert.ok(progressType.headingSize < answerType.headingSize && progressType.lineHeight < answerType.lineHeight,
    `Expected a clear reading hierarchy in view. ${JSON.stringify({ progressType, answerType })}`);
  console.log(`Process and answer typography: ${JSON.stringify({ progressType, reasoningType, answerType })}`);
  assert.ok(progressIndex < await failedCommand.evaluate(rowIndex));
  assert.ok((await failedCommand.boundingBox()).y < (await groupAnswer.boundingBox()).y);
  await transcript.evaluate((element, top) => { element.scrollTop = top; }, processTop);
  if (screenshot) {
    const progressBlock = await progressHeading.evaluateHandle(heading => heading.closest('.agent-commentary'));
    await progressBlock.evaluate(element => {
      element.style.color = getComputedStyle(element).color;
      element.classList.remove('agent-commentary');
    });
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-commentary-before.png') });
    await progressBlock.evaluate(element => {
      element.classList.add('agent-commentary');
      element.style.removeProperty('color');
    });
    await progressBlock.dispose();
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-commentary.png') });
  }
  await group.press('Enter');
  await progressHeading.waitFor({ state: 'detached' });
  assert.equal(await progressDetail.count(), 0);
  assert.equal(await inspectedImage.count(), 0);
  await waitForTranscriptEnd();
  if (showTerminalAfterReview) {
    await terminalToggle.click();
    await terminalPanel.waitFor();
    // Reposition the test viewport after resizing it. The inspected process can leave following paused.
    await transcript.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await waitForTranscriptEnd();
  }
  assert.ok(await failureSummary.evaluate(summary => {
    const title = summary.querySelector('.card-title').getBoundingClientRect();
    const preview = summary.querySelector('.card-failure-preview').getBoundingClientRect();
    const viewport = summary.closest('.timeline').getBoundingClientRect();
    return Math.abs(title.left - preview.left) <= 1 && title.bottom <= preview.top &&
      preview.top >= viewport.top && preview.bottom <= viewport.bottom;
  }), 'The compact failure diagnostic should align beneath the title and be fully visible');
  if (screenshot) {
    const previous = await page.addStyleTag({ content:
      '.activity summary:has(> .card-failure-preview) { padding-block-end: 4px; } .card-failure-preview { display: none; }' });
    await waitForTranscriptEnd();
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-failure-diagnostic-before.png') });
    await previous.evaluate(element => element.remove());
    await waitForTranscriptEnd();
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-failure-diagnostic.png') });
  }
  await failureSummary.press('Enter');
  await failedCommand.locator('.tool-output').getByText('缺少待复核的记录。', { exact: true }).waitFor();
  assert.equal(await diagnostic.count(), 0);
  assert.ok(await failureSummary.evaluate(element =>
    document.activeElement === element && getComputedStyle(element).outlineOffset === '-1px'));
  await failureSummary.press('Enter');
  await diagnostic.waitFor();
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), windowSize);
  await page.waitForFunction(([width, height]) => Math.abs(innerWidth - width) <= 2 && Math.abs(innerHeight - height) <= 2, windowSize);
  await waitForTranscriptEnd();
  assert.ok(await groupAnswer.evaluate(element => {
    const answer = element.getBoundingClientRect();
    const viewport = element.closest('[data-testid="transcript"]').getBoundingClientRect();
    return answer.top >= viewport.top && answer.bottom <= viewport.bottom;
  }));
  assert.equal(await group.getAttribute('aria-expanded'), 'false');
  assert.equal(await firstCommand.count(), 0);
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-activity-group.png') });
  await group.press('Enter');
  const routine = transcript.getByRole('button', { name: '6 条命令 · 2 次工具调用', exact: true });
  await routine.waitFor();
  assert.equal(await routine.getAttribute('aria-expanded'), 'false');
  assert.equal(await firstCommand.count(), 0);
  const routineTop = await transcript.evaluate(element => element.scrollTop);
  await routine.press('Enter');
  assert.equal(await routine.getAttribute('aria-expanded'), 'true');
  // Expanding keeps the heading in place. The last tool may need a scroll before it mounts.
  await transcript.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await waitForTranscriptEnd();
  const fileTool = transcript.locator('[data-card="tool"]').filter({ hasText: '复核记录 2' });
  const fileTarget = 'review/checks/工作区检查-2.txt';
  const fileSummary = fileTool.locator('summary');
  assert.equal(await fileSummary.locator('.file-reference-name').getAttribute('title'), fileTarget);
  assert.equal(await fileSummary.locator('.file-reference-name').textContent(), '工作区检查-2.txt');
  assert.equal(await fileTool.locator('.tool-context').count(), 0);
  await fileSummary.press('Enter');
  await fileTool.locator('.tool-context').getByText(fileTarget, { exact: true }).waitFor();
  await fileTool.locator('.tool-context').getByText('工作区', { exact: true }).waitFor();
  await fileTool.getByText('记录可读。', { exact: true }).waitFor();
  await fileSummary.press('Enter');
  await fileTool.locator('.tool-context').waitFor({ state: 'detached' });
  await fileSummary.getByRole('img', { name: '已完成', exact: true }).waitFor();
  await transcript.evaluate((element, top) => { element.scrollTop = top; }, routineTop);
  await firstCommand.getByRole('img', { name: '已完成', exact: true }).waitFor();
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-process-tools.png') });
  await firstCommand.locator('summary').press('Enter');
  await firstCommand.getByText('第 1 条命令的输出。', { exact: true }).waitFor();
  assert.equal(await group.getAttribute('aria-expanded'), 'true');
  await group.press('Enter');
  await firstCommand.waitFor({ state: 'detached' });
  assert.ok(await group.evaluate(element => element === document.activeElement));
  await failedCommand.getByText('退出码 1', { exact: true }).waitFor();
  console.log('Verified completed tool groups, concise failure diagnostics, and unmounting folded output.');

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
  await page.waitForFunction(() => Math.abs(innerWidth - 740) <= 2 && Math.abs(innerHeight - 520) <= 2);
  if (showTerminalAfterReview) {
    await terminalToggle.click();
    await terminalPanel.waitFor({ state: 'hidden' });
  }
  await composer.fill('验证结构化工具错误。');
  await composer.press('Enter');
  const errorTool = transcript.locator('[data-card="tool"]').filter({ hasText: '打开复核记录' });
  const errorHeading = errorTool.locator('summary');
  await errorHeading.getByText('失败', { exact: true }).waitFor();
  const errorPreview = errorHeading.locator('.card-failure-preview');
  await errorHeading.getByText('无法读取共享资料。', { exact: true }).waitFor();
  await transcript.getByText('已保留错误详情供复核。', { exact: true }).waitFor();
  assert.equal(await errorTool.locator('.tool-output').count(), 0);
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-tool-error-collapsed.png') });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(() => innerWidth === 592 && innerHeight === 416);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await captureZoomedWindow(page, '-tool-error-compact-125');
  for (const heading of [failureSummary, errorHeading]) {
    const layout = await heading.evaluate(summary => {
      const box = element => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        return { left, right, top, bottom };
      };
      const status = summary.querySelector('.card-status');
      return { title: box(summary.querySelector('.card-title')), subject: box(summary.querySelector('.card-subject')),
        diagnostic: box(summary.querySelector('.card-failure-preview')), outcome: box(status), card: box(summary),
        overflow: status.scrollWidth - status.clientWidth, layout: getComputedStyle(summary).display };
    });
    const { title, diagnostic, outcome, subject, card, overflow } = layout;
    assert.ok(layout.layout === 'grid' && title.bottom <= diagnostic.top + 1 && title.bottom <= outcome.top + 1 &&
      subject.right > outcome.left && Math.abs(title.left - diagnostic.left) <= 1 &&
      diagnostic.right < outcome.left && outcome.right <= card.right + 1 && diagnostic.bottom <= card.bottom + 1 &&
      overflow <= 1, `At 125% the title should get the first line and the diagnostic and status should share the second: ${JSON.stringify(layout)}`);
  }
  await errorHeading.press('Enter');
  await errorTool.getByText('错误详情', { exact: true }).waitFor();
  assert.ok(await errorHeading.evaluate(summary => {
    const title = summary.querySelector('.card-title').getBoundingClientRect();
    const status = summary.querySelector('.card-status').getBoundingClientRect();
    return title.bottom <= status.top + 1 && !summary.querySelector('.card-failure-preview');
  }), 'Opening the error keeps the title in the first line without repeating its diagnostic.');
  await errorHeading.press('Enter');
  await errorPreview.waitFor();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(() => innerWidth === 740 && innerHeight === 520);
  await errorHeading.press('Enter');
  const errorDetail = errorTool.locator('pre[aria-label="工具错误"]');
  await errorDetail.waitFor();
  await errorTool.getByText('错误详情', { exact: true }).waitFor();
  assert.equal(await errorPreview.count(), 0);
  const diagnosticText = await errorDetail.textContent();
  assert.match(diagnosticText, /^无法读取共享资料。\n请核对共享资料的访问权限/);
  assert.match(diagnosticText, /\n错误码 WORKSPACE_ACCESS$/);
  assert.ok(await errorDetail.evaluate(element => getComputedStyle(element).whiteSpace === 'pre-wrap' &&
    element.scrollWidth <= element.clientWidth + 1), 'The full diagnostic should wrap within the compact tool card.');
  await page.waitForFunction(() => {
    const detail = document.querySelector('pre[aria-label="工具错误"]');
    const viewport = detail?.closest('.timeline').getBoundingClientRect();
    const heading = detail?.closest('details').querySelector('summary').getBoundingClientRect();
    return viewport && heading.top >= viewport.top - 1 && detail.getBoundingClientRect().bottom <= viewport.bottom + 1;
  });
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-tool-error-detail.png') });
  await errorTool.getByRole('button', { name: '复制错误详情', exact: true }).press('Enter');
  await errorTool.locator('[title="已复制错误详情"]').waitFor();
  assert.equal((await app.evaluate(({ clipboard }) => clipboard.readText())).replaceAll('\r\n', '\n'), diagnosticText);
  await errorHeading.press('Enter');
  await errorDetail.waitFor({ state: 'detached' });
  assert.ok(await errorHeading.evaluate(element => element === document.activeElement));
  if (showTerminalAfterReview) {
    await terminalToggle.click();
    await terminalPanel.waitFor();
  }
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), windowSize);
  await page.waitForFunction(([width, height]) => innerWidth === width && innerHeight === height, windowSize);
  console.log('Verified a readable structured tool error, compact wrapping, and full diagnostic copy.');

  await composer.fill('这段草稿留在原会话。');
  await page.getByRole('button', { name: /新会话/ }).click();
  const welcome = page.getByRole('heading', { name: '开始新会话' });
  await welcome.waitFor();
  assert.equal(await branch.count(), 0);
  assert.ok(await composer.evaluate(element => document.activeElement === element));
  assert.equal(await composer.inputValue(), '');
  const welcomeInputHeight = await composer.evaluate(element => element.clientHeight);
  assert.ok(await welcome.evaluate(element => {
    const heading = element.getBoundingClientRect();
    const form = element.closest('.composer-wrap').querySelector('.composer').getBoundingClientRect();
    return heading.bottom < form.top && Math.abs(heading.left + heading.right - form.left - form.right) <= 1
      && form.width <= 600 && getComputedStyle(element).textAlign === 'center';
  }), 'The welcome heading and composer share a centered column.');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-composer-welcome.png') });
  const retryDraft = '验证新会话草稿重试。';
  await composer.fill(retryDraft);
  const attach = page.getByRole('button', { name: '添加本机文件', exact: true });
  const draftFiles = page.getByRole('list', { name: '待发送的附件' });
  const fileName = '会话交接记录.txt';
  const settingsName = 'settings.json';
  const previewSettingsName = `预览附件 · ${settingsName}`;
  const imageName = '会话窗口示意.png';
  const previewImageName = '预览图片 · ' + imageName;
  const checkSettingsPreview = async button => {
    await button.press('Enter');
    await preview.locator('.code-file .hljs-attr').filter({ hasText: /^"workspace"$/ }).waitFor();
    await preview.getByRole('button', { name: '关闭预览', exact: true }).press('Escape');
    await preview.waitFor({ state: 'detached' });
    assert.ok(await button.evaluate(element => element === document.activeElement));
  };
  if (process.env.SPAN_TEST_SSH_ALIAS) {
    assert.equal(await attach.count(), 0);
  } else {
    const reference = join(profile, fileName);
    const image = join(profile, imageName);
    const removedName = '较长文件名用于核对会话附件的省略和键盘移除.txt';
    const removed = join(profile, removedName);
    await Promise.all([writeFile(reference, '附件验收'), writeFile(removed, '这份文件应从草稿移除'), page.screenshot({ path: image })]);
    const pick = async paths => {
      await app.evaluate(({ dialog }, filePaths) => {
        dialog.showOpenDialog = async (_window, options) => ({
          canceled: false, filePaths: options.properties.includes('openFile') &&
            options.properties.includes('multiSelections') ? filePaths : [],
        });
      }, paths);
      await attach.click();
      await page.waitForFunction(() => document.activeElement === document.querySelector('.composer textarea'));
    };
    await pick([reference, image, removed]);
    await draftFiles.getByTitle(removed, { exact: true }).waitFor();
    const draftImage = draftFiles.getByRole('button', { name: previewImageName, exact: true });
    await draftImage.press('Enter');
    const closeImage = preview.getByRole('button', { name: '关闭预览' });
    await page.waitForFunction(() => document.querySelector('#file-preview img')?.naturalWidth > 0);
    const imageUrl = await preview.getByRole('img', { name: imageName }).getAttribute('src');
    assert.match(imageUrl, /^blob:/);
    assert.ok(await closeImage.evaluate(element => document.activeElement === element));
    await closeImage.press('Escape');
    await preview.waitFor({ state: 'detached' });
    assert.ok(await draftImage.evaluate(element => document.activeElement === element));
    await pick([reference]);
    assert.equal(await draftFiles.getByRole('listitem').count(), 3);
    await draftFiles.getByRole('button', { name: '移除附件 · ' + removedName }).press('Enter');
    assert.ok(await composer.evaluate(element => document.activeElement === element));
    assert.equal(await draftFiles.getByRole('listitem').count(), 2);
    assert.equal(await draftFiles.getByText(fileName, { exact: true }).getAttribute('title'), reference);
    await pasteNativeImage(app, composer);
    const pasted = draftFiles.getByRole('button', { name: '预览图片 · 截图 1.png', exact: true });
    await pasted.waitFor();
    assert.equal(await composer.inputValue(), retryDraft);
    const previewPaths = [image, await pasted.getAttribute('title')];
    const transfers = await page.evaluate(async paths => {
      const results = [];
      for (const path of paths) {
        const { kind, mime, data } = await window.span.previewImage(path, -1);
        const base64 = await window.span.previewImage(path);
        results.push({ kind, mime, wireType: data.constructor.name, encoded: data.toBase64(), modelData: base64.data });
      }
      return results;
    }, previewPaths);
    for (const [index, transfer] of transfers.entries()) {
      const encoded = (await readFile(previewPaths[index])).toString('base64');
      assert.deepEqual(transfer, { kind: 'image', mime: 'image/png', wireType: 'Uint8Array', encoded, modelData: encoded });
    }
    await app.evaluate(async ({ BrowserWindow, clipboard }) => {
      await clipboard.writeText('继续核对');
      BrowserWindow.getAllWindows()[0].webContents.paste();
    });
    await page.waitForFunction(() => document.querySelector('.composer textarea').value.includes('继续核对'));
    await composer.fill(retryDraft);
    assert.equal(await draftFiles.getByRole('listitem').count(), 3);
    await draftFiles.getByRole('button', { name: '移除附件 · 截图 1.png', exact: true }).press('Enter');
    await pasted.waitFor({ state: 'detached' });
    assert.ok(await composer.evaluate(element => document.activeElement === element));
    await pasteNativeImage(app, composer);
    const retryScreenshot = draftFiles.getByRole('button', { name: '预览图片 · 截图 2.png', exact: true });
    await retryScreenshot.waitFor();
    assert.equal((await readdir(join(profile, 'screenshots'))).length, 1);
    await page.getByTestId('session-catalog').getByRole('treeitem', { name: previousTitle, exact: true }).click();
    await transcript.getByText('第 160 项', { exact: false }).waitFor();
    assert.equal(await draftFiles.count(), 0);
    assert.equal(await composer.inputValue(), '这段草稿留在原会话。');
    await page.getByRole('button', { name: /新会话/ }).click();
    await draftFiles.getByText(fileName, { exact: true }).waitFor();
    await retryScreenshot.waitFor();
    assert.equal(await composer.inputValue(), retryDraft);
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-composer-files.png') });
    const { cwd } = await page.evaluate(() => window.span.workspace());
    await pick([join(cwd, settingsName)]);
    await checkSettingsPreview(draftFiles.getByRole('button', { name: previewSettingsName, exact: true }));
    assert.equal(await draftFiles.getByRole('button', { name: `预览附件 · ${fileName}`, exact: true }).count(), 0);
    assert.equal(await composer.inputValue(), retryDraft);
  }
  await composer.press('Enter');
  await page.getByRole('alert').getByText('模拟发送失败，请重试。', { exact: true }).waitFor();
  assert.equal(await composer.inputValue(), retryDraft);
  if (!process.env.SPAN_TEST_SSH_ALIAS) await draftFiles.getByText(fileName, { exact: true }).waitFor();
  assert.equal(await transcript.getByText(retryDraft, { exact: true }).count(), 0);
  await composer.press('Enter');
  await transcript.getByText('草稿已成功重试。', { exact: true }).waitFor();
  assert.equal(await transcript.getByText(retryDraft, { exact: true }).count(), 1);
  if (!process.env.SPAN_TEST_SSH_ALIAS) {
    const sentFiles = transcript.getByRole('list', { name: '已发送的附件' });
    await sentFiles.getByText(fileName, { exact: true }).waitFor();
    await sentFiles.getByRole('button', { name: '预览图片 · 截图 2.png', exact: true }).waitFor();
    const sentImage = sentFiles.getByRole('button', { name: previewImageName, exact: true });
    await sentImage.waitFor();
    await checkSettingsPreview(sentFiles.getByRole('button', { name: previewSettingsName, exact: true }));
    const attachmentsAlignWithPrompt = () => sentFiles.evaluate((list, draft) => {
      const prompt = list.nextElementSibling;
      if (prompt?.textContent !== draft) return false;
      const files = list.getBoundingClientRect();
      const message = prompt.getBoundingClientRect();
      return files.bottom + 4 <= message.top && Math.abs(files.right - message.right) <= 1 &&
        message.width < files.width && list.scrollWidth <= list.clientWidth;
    }, retryDraft);
    assert.ok(await attachmentsAlignWithPrompt(), 'The sent attachments align above the shorter text bubble.');
    assert.equal(await transcript.getByText('Span 附件路径', { exact: false }).count(), 0);
    assert.equal(await draftFiles.count(), 0);
    const previousSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
    await page.waitForFunction(() => innerWidth <= 760 && innerHeight <= 540);
    await sentImage.focus();
    const readingTop = await transcript.evaluate(element => element.scrollTop);
    const imageReleases = await page.evaluateHandle(() => {
      const revoke = URL.revokeObjectURL;
      const released = [];
      URL.revokeObjectURL = url => {
        released.push(url);
        revoke.call(URL, url);
      };
      return {
        released,
        stop() { URL.revokeObjectURL = revoke; },
      };
    });
    await sentImage.press('Enter');
    const image = page.locator('#file-preview img');
    const waitForImage = () => page.waitForFunction(() => document.querySelector('#file-preview img')?.naturalWidth > 0);
    await waitForImage();
    assert.ok(await page.locator('main').evaluate(element => element.inert));
    const originalUrl = await image.getAttribute('src');
    assert.match(originalUrl, /^blob:/);
    const imageZoom = preview.getByRole('combobox', { name: '图片缩放' });
    const imageViewport = preview.locator('.preview-content[data-kind="image"]');
    const storedImageSize = await image.evaluate(node => `${node.naturalWidth} × ${node.naturalHeight} px`);
    await preview.getByText(storedImageSize, { exact: true }).waitFor();
    assert.equal(await imageZoom.inputValue(), '');
    assert.ok(await image.evaluate(node => node.clientWidth < node.naturalWidth &&
      node.parentElement.scrollWidth === node.parentElement.clientWidth &&
      node.parentElement.scrollHeight === node.parentElement.clientHeight));
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-image-preview-fit.png') });
    const imageCenter = () => image.evaluate(node => {
      const reader = node.parentElement;
      const viewport = reader.getBoundingClientRect();
      const bounds = node.getBoundingClientRect();
      return {
        x: (viewport.x + reader.clientWidth / 2 - bounds.x) / bounds.width,
        y: (viewport.y + reader.clientHeight / 2 - bounds.y) / bounds.height,
      };
    });
    const fitCenter = await imageCenter();
    await imageZoom.selectOption('75');
    assert.ok(await image.evaluate(node => {
      const bounds = node.getBoundingClientRect();
      return Math.abs(bounds.width - node.naturalWidth * .75) < 1 &&
        Math.abs(bounds.height - node.naturalHeight * .75) < 1;
    }), 'The intermediate scale uses 75% of the original image dimensions');
    const zoomedCenter = await imageCenter();
    assert.ok(Math.abs(fitCenter.x - zoomedCenter.x) < .01 && Math.abs(fitCenter.y - zoomedCenter.y) < .01,
      'Changing scale keeps the image point at the center of the viewport');
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-image-preview-75.png') });
    await imageZoom.selectOption('100');
    assert.ok(await image.evaluate(node => node.clientWidth === node.naturalWidth && node.clientHeight === node.naturalHeight));
    await imageViewport.press('ArrowRight');
    await page.waitForFunction(() => document.querySelector('#file-preview .preview-content').scrollLeft > 0);
    const imagePosition = await imageViewport.evaluate(reader => {
      reader.scrollTo(reader.scrollWidth, reader.scrollHeight);
      return { left: reader.scrollLeft, top: reader.scrollTop };
    });
    assert.ok(imagePosition.left > 0 && imagePosition.top > 0);
    assert.deepEqual(await imageViewport.evaluate(reader => ({
      width: getComputedStyle(reader, '::-webkit-scrollbar').width,
      height: getComputedStyle(reader, '::-webkit-scrollbar').height,
      buttons: getComputedStyle(reader, '::-webkit-scrollbar-button').display,
    })), { width: '8px', height: '8px', buttons: 'none' }, 'A zoomed image uses the workbench scrollbar on both axes.');
    if (screenshot) {
      await page.screenshot({ path: screenshot.replace(/\.png$/, '-image-preview-detail.png') });
      const nativeImageScrollbars = await page.addStyleTag({ content: '.preview-content[data-kind="image"] { scrollbar-width: thin; }' });
      try {
        await imageViewport.evaluate(reader => reader.scrollTo(reader.scrollWidth, reader.scrollHeight));
        await page.screenshot({ path: screenshot.replace(/\.png$/, '-image-preview-detail-before.png') });
      } finally {
        await nativeImageScrollbars.evaluate(element => element.remove());
        await imageViewport.evaluate((reader, position) => reader.scrollTo(position.left, position.top), imagePosition);
      }
    }
    await page.getByRole('button', { name: '返回会话', exact: true }).click();
    await image.waitFor({ state: 'detached' });
    assert.deepEqual(await imageReleases.evaluate(state => state.released), [originalUrl]);
    assert.equal(await transcript.evaluate(element => element.scrollTop), readingTop);
    await restorePreview.click();
    await waitForImage();
    assert.equal(await imageZoom.inputValue(), '100');
    await page.waitForFunction(({ left, top }) => {
      const reader = document.querySelector('#file-preview .preview-content');
      return reader.scrollLeft === left && reader.scrollTop === top;
    }, imagePosition);
    const resumedUrl = await image.getAttribute('src');
    assert.match(resumedUrl, /^blob:/);
    assert.notEqual(resumedUrl, originalUrl);
    const closeImage = preview.getByRole('button', { name: '关闭预览' });
    assert.ok(await closeImage.evaluate(element => element === document.activeElement));
    await imageZoom.selectOption('');
    assert.equal(await imageZoom.inputValue(), '');
    assert.ok(await imageViewport.evaluate(reader => reader.scrollLeft === 0 && reader.scrollTop === 0));
    await closeImage.press('Escape');
    await preview.waitFor({ state: 'detached' });
    assert.deepEqual(await imageReleases.evaluate(state => {
      state.stop();
      return state.released;
    }), [originalUrl, resumedUrl]);
    await imageReleases.dispose();
    assert.ok(await sentImage.evaluate(element => document.activeElement === element));
    assert.equal(await transcript.evaluate(element => element.scrollTop), readingTop);

    await sentImage.press('Enter');
    await waitForImage();
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setContentSize(1090, 720);
      window.webContents.setZoomFactor(1.25);
    });
    await page.waitForFunction(() => {
      const main = document.querySelector('main');
      return innerWidth > 830 && innerWidth < 920 && !main.inert && main.clientWidth >= 360 && main.clientWidth < 456;
    });
    await page.locator('.composer-bar .connection-icon').waitFor();
    await page.locator('.agent-menu-icon').waitFor();
    const splitModel = runtime.locator('.composer-model-name');
    await splitModel.waitFor();
    assert.equal(await splitModel.textContent(), 'Fixture');
    assert.ok(await splitModel.evaluate(name => name.scrollWidth <= name.clientWidth));
    assert.equal(await runtime.locator('.composer-effort').innerText(), '中');
    assert.ok(await runtime.evaluate(button => {
      const model = button.querySelector('.composer-model-name').getBoundingClientRect();
      const label = button.querySelector('.composer-effort');
      const effort = label.getBoundingClientRect();
      return label.clientWidth > 0 && label.scrollWidth <= label.clientWidth && Math.abs(model.top - effort.top) <= 1 &&
        model.right < effort.left && effort.right <= button.getBoundingClientRect().right;
    }), 'A short model and its reasoning level fit on the same line at 125%.');
    const splitDraft = '缩放后仍可在文件预览旁输入。';
    await composer.fill(splitDraft);
    assert.ok(await composer.evaluate(input => {
      const bar = input.closest('.composer').querySelector('.composer-bar');
      const preview = document.querySelector('#file-preview');
      const main = input.closest('main').getBoundingClientRect();
      const within = bar.getBoundingClientRect();
      return preview.clientWidth >= 250 && Math.abs(preview.getBoundingClientRect().left - main.right) <= 1 &&
        [...bar.querySelectorAll('button, select')].filter(control => control.getClientRects().length).every(control => {
          const bounds = control.getBoundingClientRect();
          const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
          return bounds.left >= within.left && bounds.right <= within.right + 1 && control.contains(hit);
        });
    }));
    await runtime.press('Enter');
    await quickModel.press('Enter');
    await modelChoices.waitFor();
    assert.ok(await modelChoices.evaluate(list => {
      const box = list.getBoundingClientRect();
      const frame = list.closest('.conversation').getBoundingClientRect();
      return box.width > 0 && box.height > 0 && box.top >= frame.top && box.right <= frame.right;
    }));
    await page.keyboard.press('Escape');
    await modelChoices.waitFor({ state: 'detached' });
    assert.ok(await quickModel.evaluate(button => button === document.activeElement));
    await closeCompute.press('Escape');
    await compute.waitFor({ state: 'detached' });
    assert.equal(await composer.inputValue(), splitDraft);
    const splitColumns = () => preview.evaluate(pane => ({
      sidebar: document.getElementById('workbench-sidebar').offsetWidth,
      conversation: pane.previousElementSibling.offsetWidth,
      preview: pane.offsetWidth,
    }));
    const compactColumns = await splitColumns();
    const narrowSidebarTools = sidebar.getByRole('navigation', { name: '工作台面板' });
    for (const label of ['会话', '文件']) {
      await narrowSidebarTools.getByRole('button', { name: label, exact: true }).getByText(label).waitFor();
    }
    assert.ok(await narrowSidebarTools.evaluate(tools => {
      const footer = tools.getBoundingClientRect();
      return [...tools.querySelectorAll('button')].every(button => {
        const bounds = button.getBoundingClientRect();
        const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        return bounds.left >= footer.left && bounds.right <= footer.right + 1
          && bounds.width >= 24 && bounds.height >= 24 && button.contains(hit);
      });
    }), 'Sidebar navigation and the subscription ring remain separate and reachable at 125%.');
    const oldSidebar = await page.addStyleTag({ content:
      '.workbench[data-side-preview] .sidebar { width: 205px; min-width: 190px; }' });
    try {
      const oldColumns = await splitColumns();
      assert.ok(compactColumns.sidebar <= oldColumns.sidebar - 24 && compactColumns.conversation >= 368 &&
        compactColumns.preview >= oldColumns.preview + 24,
      `The default sidebar leaves the preview more room at 125%: ${JSON.stringify({ oldColumns, compactColumns })}`);
      await captureZoomedWindow(page, '-split-view-before-125');
    } finally {
      await oldSidebar.evaluate(element => element.remove());
    }
    assert.deepEqual(await splitColumns(), compactColumns);
    assert.ok(await attachmentsAlignWithPrompt(), 'At 125% in split view, the attachments stay aligned above the text bubble.');
    await captureZoomedWindow(page, '-split-view-125');
    await runtime.press('Enter');
    await quickModel.press('Enter');
    await longModelChoice.click();
    const modelCardLayout = () => quickModel.locator('span').evaluate(name => ({
      width: name.clientWidth,
      lines: name.clientHeight / parseFloat(getComputedStyle(name).lineHeight),
      fullNameVisible: name.scrollHeight <= name.clientHeight && name.scrollWidth <= name.clientWidth,
    }));
    const modelCard = await modelCardLayout();
    assert.equal(await quickSpeed.count(), 0);
    const oldModelCardColumns = await page.addStyleTag({ content: `
      .runtime-picker-toolbar:not(:has(> .runtime-speed)) {
        grid-template-columns: minmax(0, 1fr) minmax(0, 2fr) minmax(0, 1fr);
      }
      .runtime-model > span { text-wrap: wrap; }
    ` });
    try {
      const oldModelCard = await modelCardLayout();
      assert.ok(modelCard.width >= oldModelCard.width + 32 && modelCard.lines <= 2 && modelCard.fullNameVisible,
        `The full model name uses the free space in the quick card at 125%: ${JSON.stringify({ oldModelCard, modelCard })}`);
      console.log(`Model card at 125%: ${JSON.stringify({ oldModelCard, modelCard })}`);
      await captureZoomedWindow(page, '-composer-runtime-split-before-125');
    } finally {
      await oldModelCardColumns.evaluate(element => element.remove());
    }
    await captureZoomedWindow(page, '-composer-runtime-split-125');
    await closeCompute.press('Escape');
    await compute.waitFor({ state: 'detached' });
    assert.ok(await runtime.evaluate(button => {
      const model = button.querySelector('.composer-model-name').getBoundingClientRect();
      const effort = button.querySelector('.composer-effort').getBoundingClientRect();
      const bounds = button.getBoundingClientRect();
      const attach = button.closest('.composer-bar').querySelector('.composer-attach').getBoundingClientRect();
      return model.width > 80 && effort.width > 60 && effort.left === model.left
        && model.bottom <= effort.top && effort.bottom <= bounds.bottom && effort.right <= bounds.right
        && Math.abs(bounds.height - attach.height) <= 1;
    }), 'The split composer gives the model and effort separate lines in one toolbar-height button.');
    assert.equal(await runtime.getAttribute('title'), `${longModelName} · 推理 Extended Multi-Stage Context Analysis`);
    await captureZoomedWindow(page, '-composer-runtime-trigger-split-125');
    await runtime.press('Enter');
    await quickModel.press('Enter');
    assert.ok(await longModelChoice.evaluate(option => option === document.activeElement && option.getAttribute('aria-selected') === 'true'));
    await captureZoomedWindow(page, '-composer-models-split-125');
    await modelChoices.getByRole('option', { name: 'Fixture Tool-Using Agent Fast Context', exact: true }).click();
    const fastModelCard = await modelCardLayout();
    const oldFastModelColumns = await page.addStyleTag({ content: `
      .runtime-picker-toolbar:has(> .runtime-speed[aria-pressed]) {
        grid-template-columns: minmax(0, 1fr) minmax(0, 2fr) minmax(0, 1fr);
      }
      .runtime-speed[aria-pressed] { width: auto; justify-content: normal; padding-inline: 6px; }
      .runtime-speed[aria-pressed] > span { display: inline; }
    ` });
    try {
      const oldFastModelCard = await modelCardLayout();
      assert.ok(fastModelCard.width >= oldFastModelCard.width + 32 && fastModelCard.lines <= 2 && fastModelCard.fullNameVisible,
        `The Fast toggle leaves room for the full model name at 125%: ${JSON.stringify({ oldFastModelCard, fastModelCard })}`);
      console.log(`Fast model card at 125%: ${JSON.stringify({ oldFastModelCard, fastModelCard })}`);
      await captureZoomedWindow(page, '-composer-runtime-fast-before-125');
    } finally {
      await oldFastModelColumns.evaluate(element => element.remove());
    }
    await captureZoomedWindow(page, '-composer-runtime-fast-125');
    assert.equal(await quickSpeed.getAttribute('aria-pressed'), 'true');
    await quickSpeed.press('Space');
    assert.equal(await quickSpeed.getAttribute('aria-pressed'), 'false');
    assert.equal(await quickSpeed.getAttribute('title'), 'Fast 速度');
    await quickSpeed.press('Space');
    assert.equal(await quickSpeed.getAttribute('aria-pressed'), 'true');
    await quickModel.press('Enter');
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    await closeCompute.press('Escape');
    await compute.waitFor({ state: 'detached' });
    assert.equal(await splitModel.textContent(), 'Fixture');
    assert.equal(await composer.inputValue(), splitDraft);
    await grip.press('End');
    await page.locator('main[inert]').waitFor();
    assert.ok(await grip.evaluate(element => element === document.activeElement));
    await page.keyboard.press('Home');
    await page.locator('main:not([inert])').waitFor();
    await page.waitForFunction(() => {
      const separator = document.querySelector('.sidebar-grip');
      return separator.parentElement.offsetWidth === 170 && separator.getAttribute('aria-valuemin') === '170' &&
        separator.getAttribute('aria-valuenow') === '170';
    });
    await grip.dblclick();
    await closeImage.press('Escape');
    await preview.waitFor({ state: 'detached' });
    assert.equal(await composer.inputValue(), splitDraft);
    assert.equal(await sidebar.evaluate(element => element.offsetWidth), 205);
    await composer.fill('/model fixture-long-fast');
    await composer.press('Enter');
    await page.waitForFunction(() => document.querySelector('.composer-runtime')?.title.endsWith(' · Fast'));
    const fastCommand = page.getByRole('listbox', { name: '会话命令' }).getByRole('option').filter({ hasText: '/fast' });
    await composer.fill('/fast');
    await fastCommand.getByText('已开启', { exact: true }).waitFor();
    await composer.press('Enter');
    await page.waitForFunction(() => !document.querySelector('.composer-runtime')?.title.endsWith(' · Fast'));
    await runtime.press('Enter');
    assert.equal(await quickSpeed.getAttribute('aria-pressed'), 'false');
    await quickSpeed.press('Space');
    assert.equal(await quickSpeed.getAttribute('aria-pressed'), 'true');
    await closeCompute.press('Escape');
    await compute.waitFor({ state: 'detached' });
    await composer.fill('/fast');
    await fastCommand.getByText('已开启', { exact: true }).waitFor();
    await composer.press('Enter');
    await page.waitForFunction(() => !document.querySelector('.composer-runtime')?.title.endsWith(' · Fast'));
    await runtime.press('Enter');
    await quickModel.press('Enter');
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    await closeCompute.press('Escape');
    await compute.waitFor({ state: 'detached' });
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setContentSize(740, 520);
      window.webContents.setZoomFactor(2);
    });
    await page.waitForFunction(() => innerWidth >= 360 && innerWidth < 395);
    await runtime.locator('.composer-runtime-icon').waitFor();
    assert.match(await runtime.getAttribute('aria-description'), /^Fixture · 推理 中/);
    await composer.fill(splitDraft);
    await checkCompactComposer(page, 1);
    await captureZoomedWindow(page, '-composer-ready-200');
    await composer.fill('');
    await runtime.press('Enter');
    await quickModel.press('Enter');
    await page.keyboard.press('Home');
    await page.keyboard.type('Long');
    assert.ok(await longModelChoice.evaluate(option => {
      const bounds = option.getBoundingClientRect();
      const list = option.parentElement.getBoundingClientRect();
      return option === document.activeElement && bounds.top >= list.top && bounds.bottom <= list.bottom + 1;
    }), 'Typing a model name fragment reveals the matching option in the 200% list.');
    assert.equal(await longModelChoice.getAttribute('aria-selected'), 'false', 'Typing moves focus without changing the model.');
    await page.keyboard.press('Enter');
    assert.equal(await quickModel.getAttribute('aria-description'), longModelName);
    await quickModel.press('Enter');
    await captureZoomedWindow(page, '-composer-models-200');
    const narrowModel = await longModelChoice.evaluate(option => {
      const list = option.parentElement;
      const visible = list.getBoundingClientRect();
      const row = option.getBoundingClientRect();
      const panel = list.closest('.runtime-picker').getBoundingClientRect();
      const conversation = list.closest('.conversation').getBoundingClientRect();
      const title = option.querySelector('span > span');
      const shortTitle = option.nextElementSibling.querySelector('span > span');
      const lineHeight = parseFloat(getComputedStyle(title).lineHeight);
      const checkmark = option.querySelector('svg').getBoundingClientRect();
      return {
        selectedAndFocused: option === document.activeElement && option.getAttribute('aria-selected') === 'true',
        withinConversation: panel.top >= conversation.top && panel.bottom <= conversation.bottom,
        scrollTop: list.scrollTop, rowTop: row.top - visible.top, rowBottom: visible.bottom - row.bottom,
        listOverflow: list.scrollWidth - list.clientWidth, titleOverflow: title.scrollWidth - title.clientWidth,
        lines: title.clientHeight / lineHeight, titleWidth: title.clientWidth, shortTitleWidth: shortTitle.clientWidth,
        checkmarkGap: checkmark.left - title.getBoundingClientRect().right,
      };
    });
    assert.ok(narrowModel.selectedAndFocused && narrowModel.withinConversation && narrowModel.scrollTop > 0 &&
      narrowModel.rowTop >= -1 && narrowModel.rowBottom >= -1 &&
      narrowModel.listOverflow === 0 && narrowModel.titleOverflow === 0 && narrowModel.lines >= 2 &&
      narrowModel.titleWidth === narrowModel.shortTitleWidth && narrowModel.checkmarkGap >= 0,
    `At 200% the selected long model wraps in view and keeps its check mark clear of the name: ${JSON.stringify(narrowModel)}`);
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    await closeCompute.press('Escape');
    await compute.waitFor({ state: 'detached' });
    assert.ok(await runtime.evaluate(element => document.activeElement === element));
    await agentToggle.press('ArrowUp');
    const compactAgentMenu = page.getByRole('group', { name: '功能菜单选项' });
    await compactAgentMenu.waitFor();
    assert.ok(await compactAgentMenu.evaluate(menu => {
      const bounds = menu.getBoundingClientRect();
      const frame = menu.closest('.conversation').getBoundingClientRect();
      const last = menu.lastElementChild.getBoundingClientRect();
      return bounds.left >= frame.left && bounds.right <= frame.right && bounds.top >= frame.top &&
        menu.lastElementChild === document.activeElement && last.bottom <= bounds.bottom + 1;
    }), 'At 200% zoom the feature menu fits the conversation and scrolls to the selected entry');
    await compactAgentMenu.locator('button').last().press('Escape');
    await compactAgentMenu.waitFor({ state: 'detached' });
    const sidebarHeading = page.locator('.sidebar .section-heading');
    const checkSidebarHeading = async (heading, action) => {
      await sidebarHeading.getByText(heading, { exact: true }).waitFor();
      const toggle = sidebarHeading.getByRole('button', { name: action, exact: true });
      assert.equal(await toggle.getAttribute('title'), action);
      assert.ok(await toggle.evaluate(button => {
        const row = button.parentElement;
        const heading = row.querySelector('strong');
        const folder = button.nextElementSibling;
        const [titleBounds, actionBounds, folderBounds, rowBounds] = [heading, button, folder, row]
          .map(element => element.getBoundingClientRect());
        return getComputedStyle(button.querySelector('span')).display === 'none' &&
          button.querySelector('svg').getBoundingClientRect().width > 0 &&
          titleBounds.height <= 21 && titleBounds.right <= actionBounds.left &&
          actionBounds.right <= folderBounds.left && folderBounds.right <= rowBounds.right;
      }), 'The sidebar heading and both actions fit without breaking Chinese labels.');
      return toggle;
    };
    const archive = await checkSidebarHeading('工作区', '已归档');
    await archive.press('Enter');
    const browse = await checkSidebarHeading('已归档', '查看会话');
    await captureZoomedWindow(page, '-sidebar-archive-200');
    await browse.press('Enter');
    await sidebarHeading.getByText('工作区', { exact: true }).waitFor();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), previousSize);
  }
  await page.waitForFunction(() => document.querySelector('.composer textarea').value === '');
  assert.ok(await composer.evaluate((element, initialHeight) =>
    element.clientHeight <= initialHeight - 12, welcomeInputHeight), 'The empty composer leaves more room for the reply.');
  assert.equal(await page.getByRole('alert').count(), 0);
  console.log('Verified history paging, file preview, PTY, streaming and interrupt.');
  console.log('Verified a new session keeps a rejected draft and clears it after one successful retry.');

  await composer.fill('验证子代理导航。');
  await composer.press('Enter');
  await transcript.getByText('代理导航验收完成。', { exact: true }).waitFor();
  const agentName = '键盘导航与窄窗口布局复核，核对 Windows 和 EL8 下的状态、结果与会话归属，并逐项检查审批、文件预览和历史恢复';
  const agentModel = 'fixture-review-workbench-layout-keyboard-navigation-window-rendering-delegated-agent-long-model-identifier';
  const openAgent = `查看 ${agentName} 的会话记录`;
  const agentCards = transcript.locator('[data-card="delegation"]');
  const spawnCard = agentCards.filter({ hasText: '启动子代理' });
  const waitCard = agentCards.filter({ hasText: '等待子代理' });
  await spawnCard.getByText(agentName, { exact: true }).waitFor();
  await spawnCard.locator('.card-status[data-recorded="true"]').getByText('当时进行中', { exact: true }).waitFor();
  await spawnCard.locator('summary').press('Enter');
  await spawnCard.locator('.agent-state[data-recorded="true"]').getByText('当时进行中', { exact: true }).waitFor();
  await spawnCard.locator('summary').press('Enter');
  await waitCard.getByText('1 个失败', { exact: true }).waitFor();
  assert.equal(await waitCard.getAttribute('data-failed'), 'true');
  assert.equal(await spawnCard.getAttribute('data-failed'), null);
  assert.equal(await waitCard.getByRole('list', { name: '代理成员' }).count(), 0);
  await waitCard.locator('summary').press('Enter');
  const cardAgent = waitCard.getByRole('button', { name: openAgent });
  await cardAgent.waitFor();
  await waitCard.getByText('已核对键盘焦点。', { exact: true }).waitFor();
  await waitCard.getByText('失败', { exact: true }).waitFor();
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-agents-card.png') });
  const agentsSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
  await page.waitForFunction(() => Math.abs(innerWidth - 740) <= 2 && Math.abs(innerHeight - 520) <= 2);
  await composer.fill('/agents');
  await composer.press('Enter');
  const agents = page.getByRole('region', { name: '代理与团队' });
  const rosterAgent = agents.getByRole('button', { name: openAgent });
  await rosterAgent.waitFor();
  await agents.getByText(agentModel, { exact: true }).waitFor();
  await agents.getByText('已完成', { exact: true }).waitFor();
  await agents.getByText('失败', { exact: true }).waitFor();
  const failedAgent = agents.getByText('截图校验失败。', { exact: false });
  await failedAgent.waitFor();
  assert.match(await failedAgent.textContent(), /截图校验失败。\n需要重新采样。/);
  assert.equal(await agents.getByText('已核对键盘焦点。', { exact: true }).count(), 0);
  const memberLayout = await rosterAgent.evaluate(button => {
    const row = button.closest('.agent-member-row');
    const name = button.querySelector('.agent-member-label');
    const model = row.querySelector('.agent-member-meta');
    const status = row.querySelector('.agent-state');
    const view = row.closest('.agent-panel-content');
    const box = element => element.getBoundingClientRect();
    const wraps = element => box(element).height > 1.5 * Number.parseFloat(getComputedStyle(element).lineHeight);
    return {
      nameWraps: wraps(name), modelWraps: wraps(model),
      statusOnFirstLine: Math.abs(box(button).top - box(status).top) <= 2 && box(button).right < box(status).left,
      modelBelowName: box(model).top >= box(button).bottom,
      fitsViewport: view.scrollWidth === view.clientWidth,
    };
  });
  assert.deepEqual(memberLayout, {
    nameWraps: true, modelWraps: true, statusOnFirstLine: true, modelBelowName: true, fitsViewport: true,
  }, 'Long member names and model IDs should wrap with the status on the first line');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-agents-panel.png') });
  assert.ok(await failedAgent.evaluate(detail => detail.getBoundingClientRect().bottom <=
    detail.closest('.agent-panel-content').getBoundingClientRect().bottom + 1),
    'Both lines of the failure detail should be visible in the narrow roster');
  assert.equal(await latest.count(), 0, 'The roster uses the conversation space while its panel is open');
  const rosterBounds = await agents.boundingBox();
  const agentDetails = agents.getByRole('group', { name: '代理与团队明细' });
  await agents.getByRole('button', { name: '关闭面板' }).press('Tab');
  assert.ok(await agentDetails.evaluate(element => element === document.activeElement));
  await page.keyboard.press('Escape');
  await agents.waitFor({ state: 'detached' });
  assert.ok(await composer.evaluate(element => element === document.activeElement));
  const trace = page.getByTestId('subagent-transcript');
  const panel = page.getByRole('region', { name: agentName, exact: true });
  await cardAgent.focus();
  const parentTop = await transcript.evaluate(element => element.scrollTop);
  await cardAgent.press('Enter');
  const taskNote = trace.locator('.user-message').filter({ hasText: '复核工作台键盘导航。' });
  await taskNote.waitFor();
  await trace.getByText('子代理的会话记录。', { exact: true }).waitFor();
  const childProcess = trace.getByRole('button', { name: '任务过程', exact: true });
  const childProgress = trace.getByText('检查窄窗口与返回焦点。', { exact: true });
  assert.equal(await childProcess.getAttribute('aria-expanded'), 'false');
  assert.equal(await childProgress.count(), 0);
  const traceBounds = await panel.boundingBox();
  assert.ok(Math.abs(traceBounds.x - rosterBounds.x) <= 1 && Math.abs(traceBounds.width - rosterBounds.width) <= 1,
    'The roster and the child transcript should occupy the same horizontal space');
  assert.ok(await taskNote.evaluate(element => {
    const task = element.getBoundingClientRect();
    const track = element.closest('.message').getBoundingClientRect();
    return Math.abs(task.left - track.left) <= 1;
  }), 'The delegated instruction should start at the same edge as the child conversation');
  assert.ok(await panel.evaluate(element => element.getBoundingClientRect().height <= 244),
    'The child panel should fit the short transcript instead of using its full height.');
  assert.equal(await trace.getByText('已记录首轮检查。', { exact: true }).count(), 0);
  await childProcess.press('Enter');
  await childProgress.waitFor();
  await childProcess.press('Enter');
  await childProgress.waitFor({ state: 'detached' });
  await trace.hover();
  await page.mouse.wheel(0, -240);
  await trace.getByText('已记录首轮检查。', { exact: true }).waitFor();
  assert.equal(await transcript.getByText('子代理的会话记录。', { exact: true }).count(), 0);
  assert.equal(await transcript.evaluate(element => element.scrollTop), parentTop);
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-codex-child-trace.png') });
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'detached' });
  assert.ok(await cardAgent.evaluate(element => element === document.activeElement));
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), agentsSize);
  await page.waitForFunction(([width, height]) => Math.abs(innerWidth - width) <= 2 && Math.abs(innerHeight - height) <= 2, agentsSize);
  await composer.fill('/agents');
  await composer.press('Enter');
  await rosterAgent.press('Enter');
  await agents.waitFor({ state: 'detached' });
  await trace.getByText('子代理的会话记录。', { exact: true }).waitFor();
  assert.equal((await panel.getByRole('button', { name: '返回代理与团队' }).textContent()).trim(), '返回');
  await page.keyboard.press('Escape');
  await rosterAgent.waitFor();
  assert.ok(await rosterAgent.evaluate(element => element === document.activeElement));
  await rosterAgent.press('Enter');
  await panel.getByRole('button', { name: '打开会话', exact: true }).press('Enter');
  await transcript.getByText('子代理的会话记录。', { exact: true }).waitFor();
  await page.locator('.topbar').getByText(agentName, { exact: true }).waitFor();
  console.log('Verified delegation summaries, shared member rows, and keyboard navigation to the child session.');

  if (await terminalToggle.getAttribute('aria-pressed') === 'true') await terminalToggle.click();
  await composer.fill('整理检查结果，给出可复查的步骤。');
  await composer.press('Enter');
  const titleInReply = page.getByRole('heading', { name: '工作台会话验收', level: 1 });
  const reply = transcript.locator('.agent-reply').filter({ has: titleInReply });
  const readingTitle = reply.getByRole('heading', { level: 1 });
  await readingTitle.waitFor();
  const table = reply.getByRole('table').filter({ has: page.getByRole('columnheader', { name: '核对项目' }) });
  const peakColumn = page.getByRole('columnheader', { name: '峰值' });
  const wideScroll = reply.locator('.table-scroll').filter({ has: peakColumn });
  const wideTable = wideScroll.getByRole('table');
  const code = reply.locator('pre');
  const copyCode = reply.getByRole('button', { name: '复制代码' });
  const captureReading = async suffix => {
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, `-reading-${suffix}.png`) });
  };
  for (const [width, height] of [[1240, 840], [740, 520]]) {
    await app.evaluate(({ BrowserWindow }, [w, h]) =>
      BrowserWindow.getAllWindows()[0].setContentSize(w, h), [width, height]);
    await page.waitForFunction(([w, h]) => innerWidth === w && innerHeight === h, [width, height]);
    const tableLayout = await table.evaluate(element => {
      const prose = element.closest('.prose');
      const cell = getComputedStyle(element.querySelector('td:last-child'));
      return {
        compact: element.offsetWidth < prose.clientWidth / 2,
        rightAligned: cell.textAlign === 'right',
        fontSize: cell.fontSize,
        proseSize: getComputedStyle(prose).fontSize,
      };
    });
    assert.ok(tableLayout.compact && tableLayout.rightAligned, 'Short tables keep related values together and preserve Markdown alignment.');
    assert.equal(tableLayout.proseSize, '11px');
    assert.equal(tableLayout.fontSize, tableLayout.proseSize);
    const wideLayout = await wideTable.evaluate(element => {
      const scroll = element.parentElement;
      const numbers = [...element.querySelectorAll('tbody td:nth-child(n+4)')];
      return {
        overflow: scroll.scrollWidth > scroll.clientWidth,
        fitsProse: scroll.clientWidth === element.closest('.prose').clientWidth,
        numbersOnOneLine: numbers.every(cell => {
          const text = new Range();
          text.selectNodeContents(cell);
          return text.getClientRects().length === 1 && getComputedStyle(cell).textAlign === 'right';
        }),
      };
    });
    assert.deepEqual(wideLayout, { overflow: width === 740, fitsProse: true, numbersOnOneLine: true });
    const codeOverflow = await code.evaluate(element => element.scrollWidth - element.clientWidth);
    assert.equal(codeOverflow > 0, width === 740, 'The long command scrolls horizontally when the reading column is narrow.');
    const hasNestedList = await reply.locator('ul ul').getByText('审批出现后，仍可看到原先阅读的段落。').count();
    assert.equal(hasNestedList, 1);
    if (width === 1240) {
      assert.ok(await page.locator('.breadcrumb-workspace span').evaluate(label =>
        label.clientWidth > 1 && label.scrollWidth === label.clientWidth),
      'A long session title leaves room for the complete short workspace name.');
    }
    if (width === 740) {
      await readingTitle.evaluate(async element => {
        // Let the resized transcript reach its new end before starting a separate scroll.
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        const timeline = element.closest('.timeline');
        timeline.scrollTop += element.getBoundingClientRect().top - timeline.getBoundingClientRect().top - 14;
      });
      await page.waitForFunction(() => {
        const heading = document.querySelector('.agent-reply h1');
        const top = heading.getBoundingClientRect().top - heading.closest('.timeline').getBoundingClientRect().top;
        return top >= 0 && top <= 20;
      });
      await captureReading('narrow');
      for (const scroller of [wideScroll, code]) {
        await scroller.scrollIntoViewIfNeeded();
        await scroller.press('ArrowRight');
        await page.waitForFunction(element => element.scrollLeft > 0, await scroller.elementHandle());
        await scroller.evaluate(element => { element.scrollLeft = 0; });
      }
      await code.evaluate(element => { element.scrollLeft = element.scrollWidth; });
      assert.equal(await copyCode.innerText(), '复制');
      await copyCode.click();
      const expectedCode = await code.textContent();
      const copiedCode = await app.evaluate(async ({ clipboard }, expected) => {
        const deadline = Date.now() + 1500;
        let text = (await clipboard.readText()).replaceAll('\r\n', '\n');
        while (text !== expected && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 25));
          text = (await clipboard.readText()).replaceAll('\r\n', '\n');
        }
        return text;
      }, expectedCode);
      assert.equal(copiedCode, expectedCode);
      await code.evaluate(element => { element.scrollLeft = 0; });
      const distanceFromEnd = await transcript.evaluate(element =>
        element.scrollHeight - element.clientHeight - element.scrollTop);
      if (distanceFromEnd >= 40) {
        await page.getByRole('button', { name: '滚到最新消息' }).click();
      } else {
        await transcript.evaluate(element => { element.scrollTop = element.scrollHeight; });
      }
      await page.waitForFunction(() => {
        const timeline = document.querySelector('.timeline');
        return timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 2;
      });
    }
    await captureReading(width === 740 ? 'narrow-end' : 'wide');
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(() => Math.abs(innerWidth * 1.25 - 740) <= 2);
  await wideScroll.scrollIntoViewIfNeeded();
  assert.ok(await wideScroll.evaluate(element => element.scrollWidth > element.clientWidth &&
    element.getBoundingClientRect().right <= element.closest('.prose').getBoundingClientRect().right));
  const readingRow = await reply.evaluate(element => element.closest('.message').dataset.index);
  const readingCss = await page.context().newCDPSession(page);
  try {
    await readingCss.send('DOM.enable');
    await readingCss.send('CSS.enable');
    const { root } = await readingCss.send('DOM.getDocument');
    const fonts = {};
    for (const [language, selector] of [['Chinese', 'tbody td:first-child'], ['Latin', 'tbody td:nth-child(3)']]) {
      const { nodeId } = await readingCss.send('DOM.querySelector', { nodeId: root.nodeId,
        selector: `.timeline .message[data-index="${readingRow}"] .table-scroll:has(thead th:nth-child(4)) ${selector}` });
      assert.ok(nodeId, `The ${language} reading sample is mounted.`);
      const result = await readingCss.send('CSS.getPlatformFontsForNode', { nodeId });
      fonts[language] = result.fonts.filter(font => font.glyphCount).map(font => font.familyName);
    }
    assert.ok(fonts.Chinese.some(name => linux ? name === 'Noto Sans CJK SC' : name.startsWith('Microsoft YaHei')),
      `Use the platform CJK font in the 125% answer: ${JSON.stringify(fonts)}`);
    if (!linux) assert.ok(fonts.Latin.some(name => name.startsWith('Segoe UI')),
      `Use Segoe UI for Latin text in the 125% answer: ${JSON.stringify(fonts)}`);
    console.log(`125% answer fonts: ${JSON.stringify(fonts)}`);
  } finally {
    await readingCss.detach();
  }
  await captureZoomedWindow(page, '-reading-table-125');
  if (screenshot) {
    const nativeBars = await page.addStyleTag({ content: `
      .agent-reply > .prose :is(.table-scroll, .code-card pre) {
        scrollbar-width: thin; scrollbar-color: #697477 transparent;
      }
    ` });
    try { await captureZoomedWindow(page, '-reading-table-native-scrollbar-125'); }
    finally { await nativeBars.evaluate(element => element.remove()); }
  }
  const scrollHandle = await wideScroll.evaluate(element => {
    element.scrollLeft = 0;
    const bounds = element.getBoundingClientRect();
    const height = element.offsetHeight - element.clientHeight;
    return { height, x: bounds.left + 24, y: bounds.bottom - height / 2 };
  });
  assert.ok(scrollHandle.height >= 7 && scrollHandle.height <= 9, 'Keep an eight-pixel target for horizontal scrolling.');
  await page.mouse.move(scrollHandle.x, scrollHandle.y);
  await page.mouse.down();
  try { await page.mouse.move(scrollHandle.x + 52, scrollHandle.y, { steps: 6 }); }
  finally { await page.mouse.up(); }
  assert.ok(await wideScroll.evaluate(element => element.scrollLeft > 0), 'The scrollbar thumb can be dragged at 125%.');
  await wideScroll.evaluate(element => { element.scrollLeft = 0; });
  await page.emulateMedia({ forcedColors: 'active' });
  try {
    assert.equal(await wideScroll.evaluate(element => getComputedStyle(element).scrollbarWidth), 'thin');
    await wideScroll.press('ArrowRight');
    const target = await wideScroll.elementHandle();
    try { await page.waitForFunction(element => element.scrollLeft > 0, target); }
    finally { await target.dispose(); }
  } finally {
    await page.emulateMedia({ forcedColors: null });
    await wideScroll.evaluate(element => {
      element.scrollTo({ left: 0, behavior: 'instant' });
      element.blur();
    });
  }
  const resetTable = await wideScroll.elementHandle();
  try {
    // The keyboard scroll and the CSS scroll-state snapshot settle on separate frames.
    await page.waitForFunction(element => element.scrollLeft === 0 &&
      getComputedStyle(element.querySelector('thead th')).boxShadow === 'none', resetTable, { timeout: 3000 });
  } finally { await resetTable.dispose(); }
  const scrollTable = progress => wideScroll.evaluate(async (element, progress) => {
    const cells = [...element.querySelectorAll('tr > :first-child')];
    const leftEdges = () => cells.map(cell => cell.getBoundingClientRect().left);
    const before = leftEdges();
    const flatAtStart = getComputedStyle(cells[0]).boxShadow === 'none';
    element.scrollLeft = (element.scrollWidth - element.clientWidth) * progress;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const bounds = element.getBoundingClientRect();
    const peak = element.querySelector('thead th:last-child').getBoundingClientRect();
    return {
      labelsStay: leftEdges().every((left, index) => Math.abs(left - before[index]) <= 1),
      labelsFit: cells.every(cell => cell.getBoundingClientRect().width <= bounds.width / 3),
      scrolled: element.scrollLeft > 0,
      peakVisible: peak.left >= cells[0].getBoundingClientRect().right + 4 && peak.right <= bounds.right + 1,
      flatAtStart,
      shadowWhileScrolled: getComputedStyle(cells[0]).boxShadow !== 'none',
      tallRows: [...element.querySelectorAll('tbody > tr')].flatMap(row => {
        const height = row.getBoundingClientRect().height;
        if (height <= 40) return [];
        const cells = [...row.cells].map(cell => [cell.textContent, cell.getBoundingClientRect().width]);
        return [{ height, cells }];
      }),
    };
  }, progress);
  const readableTableEnd = {
    labelsStay: true, labelsFit: true, scrolled: true, peakVisible: true, flatAtStart: true,
    shadowWhileScrolled: true, tallRows: [],
  };
  const scrolledTable = await scrollTable(1);
  await captureZoomedWindow(page, '-reading-table-scrolled-125');
  assert.deepEqual(scrolledTable, readableTableEnd);
  const captureUnpinnedTable = async suffix => {
    if (!screenshot) return;
    const movingLabels = await page.addStyleTag({ content: `
      .agent-reply > .prose .table-scroll :is(thead, tbody) > tr > :first-child {
        position: static !important; box-shadow: none !important;
      }
    ` });
    try {
      await captureZoomedWindow(page, suffix);
    } finally {
      await movingLabels.evaluate(element => element.remove());
    }
  };
  await captureUnpinnedTable('-reading-table-scrolled-125-unpinned');
  await wideScroll.evaluate(element => { element.scrollLeft = 0; });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2));
  await page.waitForFunction(() => innerWidth === 370 && innerHeight === 260);
  await wideScroll.evaluate(async element => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const timeline = element.closest('.timeline');
    timeline.scrollTop += element.getBoundingClientRect().top - timeline.getBoundingClientRect().top - 14;
  });
  const atEndCompact = await scrollTable(1);
  await captureZoomedWindow(page, '-reading-table-scrolled-200');
  assert.deepEqual(atEndCompact, readableTableEnd,
    'The first column and last data column fit together when scrolling at 200%.');
  await captureUnpinnedTable('-reading-table-scrolled-200-unpinned');
  await wideScroll.evaluate(element => { element.scrollLeft = 0; });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(() => innerWidth === 740);
  console.log('Verified compact and wide tables, frozen row labels at 125% and 200%, keyboard scrolling, and code copying.');

  await page.getByRole('button', { name: '停止', exact: true }).waitFor({ state: 'detached' });
  const readClipboard = () => app.evaluate(async ({ clipboard }) => {
    const [item] = await clipboard.read();
    const read = async type => item?.types.includes(type) ? (await item.getType(type)).text() : '';
    return { text: (await read('text/plain')).replaceAll('\r\n', '\n'), html: await read('text/html') };
  });
  const feedback = page.locator('.composer-status');
  await composer.fill('/copy');
  await commandList.getByRole('option', { name: '/copy 复制 Markdown', exact: true }).waitFor();
  await commandList.getByRole('option', { name: '/copy rich 复制富文本', exact: true }).waitFor();
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-copy-formats.png') });
  await composer.press('ArrowDown');
  await composer.press('Enter');
  const copyReady = feedback.filter({ hasText: /^已复制富文本$/ });
  const copyError = page.getByRole('alert');
  await copyReady.or(copyError).first().waitFor();
  if (!await copyReady.isVisible()) assert.fail(await copyError.innerText());
  const richReply = await readClipboard();
  assert.ok(richReply.text.startsWith('# 工作台会话验收\n') &&
    richReply.text.endsWith('回放和继续会话均已验证。'));
  const pasted = await page.evaluate(html => {
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    return {
      heading: parsed.querySelector('h1')?.textContent,
      nested: parsed.querySelector('ul ul li')?.textContent,
      value: parsed.querySelector('tbody tr td:last-child')?.textContent,
      alignment: parsed.querySelector('tbody tr td:last-child')?.style.textAlign,
      command: parsed.querySelector('pre code')?.textContent?.trim(),
      link: parsed.querySelector('a')?.getAttribute('href'),
    };
  }, richReply.html);
  assert.deepEqual(pasted, {
    heading: '工作台会话验收', nested: '审批出现后，仍可看到原先阅读的段落。',
    value: '已通过', alignment: 'right',
    command: 'git diff --check -- prototype/ui/transcript.jsx prototype/core/src/fixture.rs prototype/ui/workbench.css',
    link: 'https://example.com/span',
  });
  assert.ok(await composer.evaluate(element => document.activeElement === element));
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-copy-feedback.png') });
  await composer.fill('/copy markdown');
  await composer.press('Enter');
  await feedback.filter({ hasText: /^已复制 Markdown$/ }).waitFor();
  assert.deepEqual(await readClipboard(), { text: richReply.text, html: '' });

  const markup = '<script data-example>字面示例</script>\n\n' +
    '[本地](file:///tmp/span-copy) ![图片](https://example.com/sample.png) [文档](https://example.com/guide)';
  assert.ok(await page.evaluate(text => window.span.copyRich(text), markup));
  const safe = await readClipboard();
  assert.equal(safe.text, markup);
  assert.match(safe.html, /&lt;script/);
  assert.match(safe.html, /href="https:\/\/example\.com\/guide"/);
  assert.doesNotMatch(safe.html, /<script|<img|href="file:/i);
  await assert.rejects(page.evaluate(() => window.span.copyRich({ text: '无效' })), /无效的剪贴板文本/);
  await assert.rejects(page.evaluate(() => window.span.copyRich('文'.repeat(350000))), /富文本超出长度限制/);
  assert.deepEqual(await readClipboard(), safe);
  console.log('Verified rich and Markdown copies through the native clipboard and kept untrusted markup inert.');

  const reviewWorkspace = join(profile, 'review-workspace');
  const reviewDirectory = join(reviewWorkspace, 'workbench-guides', 'interface-review');
  const reviewName = 'windows-and-el8-workbench-navigation-checklist.md';
  const notesName = 'windows-and-el8-workbench-verification-notes.md';
  await mkdir(reviewDirectory, { recursive: true });
  await writeFile(join(reviewWorkspace, reviewName), '# 工作区索引');
  const reviewSteps = Array.from({ length: 36 }, (_, index) =>
    `${index + 1}. 确认文件名、目录与预览内容对应。`).join('\n');
  await writeFile(join(reviewDirectory, reviewName),
    `# 窗口布局复核\n\n检查窄窗里的文件位置与阅读顺序。\n\n${reviewSteps}\n\n${markup}`);
  await writeFile(join(reviewDirectory, notesName), `# 键盘操作记录\n\n通过键盘切换和关闭预览。\n\n${reviewSteps}`);
  await app.evaluate(({ dialog }, workspace) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
  }, reviewWorkspace);
  await page.getByRole('button', { name: '停止', exact: true }).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await page.getByRole('button', { name: '选择本地工作区', exact: true }).click();
  const location = sidebar.locator('.file-directory');
  const locationHeader = sidebar.locator('.file-location');
  const parentLocation = sidebar.locator('.file-parent');
  const upDirectory = sidebar.getByRole('button', { name: '上一级', exact: true });
  await page.waitForFunction(() => document.querySelector('.file-directory')?.textContent === 'review-workspace');
  assert.equal(await parentLocation.count(), 0);
  assert.equal(await upDirectory.count(), 0);
  await sidebar.getByRole('button', { name: 'workbench-guides', exact: true }).press('Enter');
  assert.equal(await parentLocation.textContent(), 'review-workspace');
  await sidebar.getByRole('button', { name: 'interface-review', exact: true }).press('Enter');
  assert.equal(await parentLocation.textContent(), 'workbench-guides');
  assert.equal(await location.textContent(), 'interface-review');
  assert.equal(await location.getAttribute('title'), reviewDirectory);
  assert.ok(await location.evaluate(element => element === document.activeElement));
  assert.equal(await upDirectory.getAttribute('title'), '上一级 · workbench-guides');
  await page.keyboard.press('Tab');
  assert.ok(await upDirectory.evaluate(element => element === document.activeElement));

  const reviewFile = sidebar.getByRole('button', { name: reviewName, exact: true });
  const notesFile = sidebar.getByRole('button', { name: notesName, exact: true });
  await reviewFile.press('Enter');
  const previewContent = preview.locator('.preview-content');
  const previewTitle = preview.locator('header strong');
  const previewFolder = preview.locator('.preview-directory');
  const checkPreviewHeader = async () => {
    assert.ok(await previewFolder.evaluate(folder => {
      const name = folder.previousElementSibling;
      const nameBounds = name.getBoundingClientRect();
      const folderBounds = folder.getBoundingClientRect();
      return nameBounds.left === folderBounds.left && nameBounds.bottom <= folderBounds.top &&
        folder.scrollWidth === folder.clientWidth;
    }), 'The nested folder uses a separate line below the file title and fits without clipping');
  };
  await preview.getByRole('heading', { name: '窗口布局复核' }).waitFor();
  assert.ok((await previewContent.textContent()).includes('<script data-example>字面示例</script>'));
  assert.equal(await previewContent.locator('script, img').count(), 0);
  assert.ok(!(await previewContent.getByText('本地', { exact: true }).getAttribute('href')));
  assert.equal(await previewContent.getByRole('link', { name: '文档' }).getAttribute('href'), 'https://example.com/guide');
  assert.equal(await reviewFile.getAttribute('aria-current'), 'true');
  assert.equal(await previewTitle.textContent(), reviewName);
  assert.equal(await previewFolder.textContent(), 'workbench-guides/interface-review');
  await checkPreviewHeader();
  assert.ok(await reviewFile.evaluate(element => {
    const name = element.querySelector('.file-reference-name');
    const start = name.firstElementChild;
    const range = document.createRange();
    range.selectNode(name.lastChild);
    return start.scrollWidth > start.clientWidth && name.textContent.endsWith('.md') &&
      range.getBoundingClientRect().right <= element.getBoundingClientRect().right;
  }), 'The side list clips the long filename stem while keeping its suffix visible');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-file-location-narrow.png') });
  const directoryWidth = await page.evaluate(() => innerWidth);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(width => Math.abs(innerWidth * 1.25 - width) <= 2, directoryWidth);
  assert.ok(await locationHeader.evaluate(header => {
    const location = header.querySelector('.file-directory');
    const parent = header.querySelector('.file-parent');
    const upButton = header.querySelector('.file-up');
    const up = upButton.getBoundingClientRect();
    const choose = header.querySelector('.file-choose');
    const hit = element => {
      const { left, top, width, height } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    };
    const sidebar = header.closest('.sidebar').getBoundingClientRect();
    return parent.scrollWidth === parent.clientWidth && location.scrollWidth === location.clientWidth &&
      parent.getBoundingClientRect().bottom <= location.getBoundingClientRect().top &&
      location.getBoundingClientRect().right < up.left && up.right <= sidebar.right && hit(upButton) && hit(choose);
  }), 'Both directory names and the parent control fit together at 125% zoom');
  await captureZoomedWindow(page, '-file-location-125');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(width => innerWidth === width, directoryWidth);

  await previewContent.press('End');
  await page.waitForFunction(() => document.querySelector('#file-preview .preview-content').scrollTop > 100);
  await notesFile.press('Enter');
  await preview.getByRole('heading', { name: '键盘操作记录' }).waitFor();
  assert.equal(await previewContent.evaluate(element => element.scrollTop), 0);
  assert.equal(await notesFile.getAttribute('aria-current'), 'true');
  assert.equal(await reviewFile.getAttribute('aria-current'), null);
  await previewContent.press('Escape');
  assert.equal(await notesFile.getAttribute('aria-current'), null);
  assert.ok(await notesFile.evaluate(element => element === document.activeElement));

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1240, 840));
  await page.waitForFunction(() => innerWidth === 1240 && innerHeight === 840);
  await reviewFile.press('Enter');
  await preview.getByRole('heading', { name: '窗口布局复核' }).waitFor();
  await checkPreviewHeader();
  const permissionInSplitView = () => quickPermissions.evaluate(button => {
    const label = button.querySelector('span');
    const conversation = button.closest('.conversation').clientWidth;
    const toolbar = button.closest('.composer-bar');
    const bounds = toolbar.getBoundingClientRect();
    const controls = [...toolbar.querySelectorAll('button')].filter(control => control.getClientRects().length);
    return {
      conversation,
      labelVisible: label.clientWidth > 0 && label.scrollWidth <= label.clientWidth &&
        label.textContent === button.getAttribute('aria-description'),
      controlsFit: controls.every(control => {
        const box = control.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return box.left >= bounds.left && box.right <= bounds.right + 1 && control.contains(hit);
      }),
    };
  });
  const splitPermission = await permissionInSplitView();
  assert.ok(splitPermission.conversation > 456 && splitPermission.conversation <= 520 &&
    splitPermission.labelVisible && splitPermission.controlsFit,
    `A mid-width split keeps the current permission readable and the toolbar reachable: ${JSON.stringify(splitPermission)}`);
  if (screenshot) {
    const oldPermissionLayout = await page.addStyleTag({ content: `
      .composer-bar .composer-permission { display: grid; place-items: center; inline-size: 28px; padding: 0; flex: none; }
      .composer-permission > :is(span, .permission-chevron) { display: none; }
    ` });
    try {
      assert.equal((await permissionInSplitView()).labelVisible, false);
      await captureZoomedWindow(page, '-composer-permission-label-before');
    } finally {
      await oldPermissionLayout.evaluate(element => element.remove());
    }
  }
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-file-location-wide.png') });

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 840));
  await page.waitForFunction(() => innerWidth === 1440 && innerHeight === 840);
  await page.waitForFunction(() => {
    const preview = document.querySelector('#file-preview');
    const width = preview.parentElement.clientWidth;
    return preview.clientWidth >= 550 && Math.abs(preview.offsetWidth / width - 0.49) < 0.01;
  });
  if (screenshot) {
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-roomier-preview.png') });
    const oldSplit = await page.addStyleTag({ content: '.preview { flex-basis: clamp(252px, 40%, 450px); }' });
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-roomier-preview-before.png') });
    await oldSplit.evaluate(element => element.remove());
  }
  const previewGrip = preview.getByRole('separator', { name: '调整预览宽度', exact: true });
  const splitWidth = await preview.evaluate(element => element.offsetWidth);
  const divider = await previewGrip.boundingBox();
  const dividerX = divider.x + divider.width / 2;
  const dividerY = divider.y + divider.height / 2;
  const dragBurst = await previewGrip.evaluateHandle(element => {
    let start;
    element.addEventListener('pointerdown', event => { start = event; }, { once: true });
    return async () => {
      if (!start || !element.hasPointerCapture(start.pointerId)) {
        throw new Error('The preview divider did not capture the pointer.');
      }
      const { pointerId, clientX, clientY } = start;
      const pane = element.parentElement;
      let writes = 0;
      const observer = new MutationObserver(records => { writes += records.length; });
      observer.observe(pane, { attributeFilter: ['style'] });
      observer.observe(pane.parentElement, { attributeFilter: ['style'] });
      for (const offset of [4, 8, 12, 16, 20, 24, 28, 32]) {
        element.dispatchEvent(new PointerEvent('pointermove', {
          bubbles: true, isPrimary: true, pointerType: 'mouse', pointerId, clientX: clientX - offset, clientY,
        }));
      }
      await new Promise(requestAnimationFrame);
      writes += observer.takeRecords().length;
      observer.disconnect();
      return { writes, width: pane.offsetWidth };
    };
  });
  await page.mouse.move(dividerX, dividerY);
  await page.mouse.down();
  assert.deepEqual(await dragBurst.evaluate(run => run()), { writes: 1, width: splitWidth + 32 },
    'Pointer updates in one frame write only the final split width.');
  await dragBurst.dispose();
  await page.mouse.up();
  await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, splitWidth);
  await page.mouse.move(dividerX, dividerY);
  await page.mouse.down();
  await page.mouse.move(dividerX - 72, dividerY, { steps: 4 });
  await page.mouse.up();
  await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, splitWidth + 72);
  assert.ok(await page.evaluate(() => Number(localStorage.getItem('span.preview.share')) > 0.49));
  await previewGrip.press('End');
  await page.waitForFunction(() => document.querySelector('main').offsetWidth === 368);
  await previewGrip.dblclick();
  await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, splitWidth);
  await previewGrip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  assert.deepEqual(await previewFolder.evaluate(folder => {
    const [parent, leaf] = folder.children;
    const filename = folder.previousElementSibling.querySelector('.file-reference-name');
    const suffix = document.createRange();
    suffix.selectNode(filename.lastChild);
    return {
      parentClipped: parent.scrollWidth > parent.clientWidth,
      leafVisible: leaf.clientWidth > 0 && leaf.scrollWidth === leaf.clientWidth,
      leaf: leaf.textContent,
      suffixVisible: suffix.getBoundingClientRect().right <= filename.getBoundingClientRect().right + 1,
      suffix: filename.lastChild.textContent,
    };
  }), { parentClipped: true, leafVisible: true, leaf: '/interface-review', suffixVisible: true, suffix: 'cklist.md' });
  assert.equal(await previewFolder.getAttribute('title'), 'workbench-guides/interface-review');
  await previewContent.focus();
  const compactChecklist = () => previewContent.evaluate(reader => {
    const list = reader.querySelector('.prose > ol');
    const entries = [...list.children];
    const viewport = reader.getBoundingClientRect();
    return {
      width: list.getBoundingClientRect().width,
      height: entries[0].getBoundingClientRect().height,
      indent: getComputedStyle(list).paddingInlineStart,
      readable: entries.filter(entry => {
        const bounds = entry.getBoundingClientRect();
        return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
      }).length,
    };
  });
  const compactList = await compactChecklist();
  assert.ok(compactList.height === 20 && compactList.indent === '25px',
    `The checklist fits one line per item while retaining its indentation: ${JSON.stringify(compactList)}`);
  await captureZoomedWindow(page, '-preview-directory-compact');
  if (screenshot) {
    const previousGutter = await page.addStyleTag({ content: '.preview-content[data-kind="markdown"] { --preview-gutter: 14px; }' });
    try {
      const original = await compactChecklist();
      await captureZoomedWindow(page, '-preview-directory-compact-before');
      const widthGain = compactList.width - original.width;
      assert.ok(Math.abs(widthGain - 8) <= 0.2 && compactList.readable >= 1.8 * original.readable && original.height > compactList.height,
        `The narrower margins keep more checklist items in view: ${JSON.stringify({ original, compactList })}`);
      console.log(`The 252px Markdown pane shows ${original.readable} → ${compactList.readable} complete checklist items.`);
    } finally {
      await previousGutter.evaluate(element => element.remove());
    }
  }
  await previewGrip.dblclick();
  await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, splitWidth);
  const layoutDraft = '展开文件预览时保留这条草稿。';
  await composer.fill(layoutDraft);
  await preview.getByRole('button', { name: '展开预览', exact: true }).click();
  await page.locator('main[inert]').waitFor();
  assert.ok(await preview.evaluate(element => element.offsetWidth === element.parentElement.clientWidth));
  await preview.getByRole('button', { name: '恢复并排', exact: true }).click();
  await page.locator('main:not([inert])').waitFor();
  assert.equal(await composer.inputValue(), layoutDraft);
  assert.equal(await preview.evaluate(element => element.offsetWidth), splitWidth);
  await composer.fill('');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1240, 840));
  await page.waitForFunction(() => innerWidth === 1240 && innerHeight === 840);
  console.log('Verified the wider preview, pointer and keyboard resizing, and draft preservation across expanded and split layouts.');

  const notesPath = 'workbench-guides/interface-review/' + notesName;
  const openingFile = sidebar.locator('.file-list button[aria-busy="true"]');
  const delayedText = '延迟返回的预览内容';
  const holdNotesPreview = async () => {
    await app.evaluate(({ BrowserWindow, ipcMain }, { cwd, path }) => {
      const { ipc } = BrowserWindow.getAllWindows()[0].webContents;
      const channel = 'span:request';
      // The test holds one file reply while the renderer can still send other requests.
      const forward = ipcMain._invokeHandlers.get(channel);
      if (!forward) throw new Error('The workbench request handler is unavailable');
      let receive;
      let release;
      let requests = 0;
      const request = new Promise(resolve => { receive = resolve; });
      const reply = new Promise(resolve => { release = resolve; });
      globalThis.spanNotesPreview = {
        request,
        requests: () => requests,
        release(result) {
          ipc.removeHandler(channel);
          release(result);
        },
      };
      ipc.handle(channel, (event, method, params) => {
        if (method !== 'files.preview' || params?.path !== path || params.cwd !== cwd) return forward(event, method, params);
        requests++;
        receive({ method, path: params?.path });
        return reply;
      });
    }, { cwd: reviewWorkspace, path: notesPath });
    const entries = await page.evaluate(cwd => window.span.request('files.list', { cwd, path: '' }), reviewWorkspace);
    assert.ok(entries.some(entry => entry.name === 'workbench-guides'));
    await notesFile.press('Enter');
    const request = await app.evaluate(() => Promise.race([
      globalThis.spanNotesPreview.request,
      new Promise(resolve => setTimeout(resolve, 5000).unref()),
    ]));
    assert.deepEqual(request, { method: 'files.preview', path: notesPath });
    await openingFile.waitFor();
    assert.equal(await openingFile.getAttribute('aria-label'), notesName);
    assert.equal(await reviewFile.getAttribute('aria-current'), 'true');
    assert.equal(await previewTitle.textContent(), reviewName);
  };
  const releaseNotesPreview = async (accepted = false) => {
    await app.evaluate((_electron, data) => {
      globalThis.spanNotesPreview.release({ kind: 'text', data });
      delete globalThis.spanNotesPreview;
    }, delayedText);
    // A subsequent renderer request and frame let the earlier preview reply reach its caller.
    await page.evaluate(async cwd => {
      await window.span.request('files.list', { cwd, path: '' });
      await new Promise(requestAnimationFrame);
    }, reviewWorkspace);
    await openingFile.waitFor({ state: 'detached' });
    if (accepted) await preview.getByText(delayedText, { exact: true }).waitFor();
    assert.equal(await previewTitle.textContent(), accepted ? notesName : reviewName);
  };
  await holdNotesPreview();
  await captureZoomedWindow(page, '-file-preview-pending');
  await upDirectory.press('Enter');
  const interfaceDirectory = sidebar.getByRole('button', { name: 'interface-review', exact: true });
  await interfaceDirectory.waitFor();
  assert.equal(await location.textContent(), 'workbench-guides');
  await releaseNotesPreview();
  await interfaceDirectory.press('Enter');
  await holdNotesPreview();
  await sidebar.getByRole('button', { name: '会话', exact: true }).click();
  await releaseNotesPreview();
  await sidebar.getByRole('button', { name: '文件', exact: true }).click();
  await holdNotesPreview();
  await notesFile.press('Enter');
  await notesFile.click();
  await page.evaluate(cwd => window.span.request('files.list', { cwd, path: '' }), reviewWorkspace);
  assert.equal(await app.evaluate(() => globalThis.spanNotesPreview.requests()), 1,
    'Repeated activation must keep using the pending file read.');
  await releaseNotesPreview(true);
  await notesFile.press('Enter');
  await preview.getByRole('heading', { name: '键盘操作记录' }).waitFor();
  await reviewFile.press('Enter');
  await preview.getByRole('heading', { name: '窗口布局复核' }).waitFor();
  await upDirectory.press('Enter');
  await upDirectory.press('Enter');
  await reviewFile.waitFor();
  assert.equal(await location.textContent(), 'review-workspace');
  assert.equal(await reviewFile.getAttribute('aria-current'), null);
  assert.equal(await previewTitle.textContent(), reviewName);
  console.log('Verified delayed-preview feedback clears when a read succeeds, the directory changes, or the file list closes.');
  console.log('Verified folder context, current-file styling, filename suffix, scroll reset, and keyboard navigation in the file preview.');

  await previewContent.press('Escape');
  const denseDirectory = join(reviewWorkspace, 'dense-files');
  await mkdir(denseDirectory);
  await writeFile(join(denseDirectory, '验收-1999.txt'), '最后一个文件可以打开。');
  // Reload the real workspace listing, then return a large snapshot through the desktop bridge.
  await sidebar.getByRole('button', { name: '会话', exact: true }).click();
  await sidebar.getByRole('button', { name: '文件', exact: true }).click();
  const denseFolder = sidebar.getByRole('button', { name: 'dense-files', exact: true });
  await denseFolder.waitFor();
  await app.evaluate(({ BrowserWindow }) => {
    const { ipc } = BrowserWindow.getAllWindows()[0].webContents;
    ipc.handleOnce('span:request', (_event, method, params) => {
      if (method !== 'files.list' || params?.path !== 'dense-files') throw new Error('Expected the large directory request');
      return Array.from({ length: 2000 }, (_, index) => ({
        name: '验收-' + String(index).padStart(4, '0') + '.txt', directory: false,
      }));
    });
  });
  await denseFolder.press('Enter');
  const denseList = sidebar.locator('.file-list[data-items="2000"]');
  const firstFile = denseList.getByRole('button', { name: '验收-0000.txt', exact: true });
  const secondFile = denseList.getByRole('button', { name: '验收-0001.txt', exact: true });
  const lastFile = denseList.getByRole('button', { name: '验收-1999.txt', exact: true });
  await firstFile.focus();
  assert.equal(await firstFile.locator('.file-type-icon').getAttribute('data-file-type'), 'text');
  assert.ok(await denseList.evaluate(list => list.querySelectorAll('button').length <= Math.ceil(list.clientHeight / 32) + 16));
  const headerAtTop = await locationHeader.boundingBox();
  await denseList.evaluate(list => { list.scrollTop = list.scrollHeight; });
  await lastFile.waitFor();
  assert.deepEqual(await locationHeader.boundingBox(), headerAtTop);
  assert.ok(await upDirectory.evaluate(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  }), 'The parent directory control stays reachable after scrolling 2,000 files');
  assert.equal(await firstFile.getAttribute('tabindex'), '-1');
  await page.keyboard.press('Tab');
  assert.ok(await secondFile.evaluate(file => file === document.activeElement));
  await secondFile.press('End');
  assert.ok(await lastFile.evaluate(file => file === document.activeElement && file.closest('.file-list').scrollTop > 60000));
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-file-location-dense.png') });
  await lastFile.press('Enter');
  await previewContent.getByText('最后一个文件可以打开。', { exact: true }).waitFor();
  await previewContent.press('Escape');
  assert.ok(await lastFile.evaluate(file => file === document.activeElement));
  await lastFile.press('Home');
  assert.ok(await upDirectory.evaluate(button => button === document.activeElement));
  await upDirectory.press('ArrowDown');
  assert.ok(await firstFile.evaluate(file => file === document.activeElement && file.closest('.file-list').scrollTop === 0));
  await firstFile.press('Shift+Tab');
  assert.ok(await upDirectory.evaluate(button => button === document.activeElement));
  console.log('Verified fixed folder navigation, viewport file mounting, and preview focus in a 2,000-file directory.');

  try {
    await verifyWorkspaceCanvas(app, page, sidebar, preview, reviewWorkspace, screenshot);
  } finally {
    await page.evaluate(() => window.span.canvasDrafts(0));
  }

  if (!process.env.SPAN_TEST_SSH_ALIAS) {
    const artifactName = '工作台键盘导航与窄窗验收最终版.png';
    await writeFile(join(reviewWorkspace, artifactName), samplePng);
    await composer.fill('验证交付文件。');
    await composer.press('Enter');
    const delivered = transcript.getByRole('button', { name: '预览 · ' + artifactName, exact: true });
    const answer = transcript.getByText('窗口复核完成，已附上截图。', { exact: true });
    await delivered.waitFor();
    await page.locator('.breadcrumb-workspace').filter({ hasText: /^review-workspace$/ }).waitFor();
    assert.ok(await answer.evaluate((reply, filename) => {
      const rows = reply.closest('.rail');
      const file = [...rows.querySelectorAll('.artifact-result-name')]
        .find(name => name.textContent === filename);
      return file && Boolean(reply.compareDocumentPosition(file) & Node.DOCUMENT_POSITION_FOLLOWING);
    }, artifactName));
    assert.equal(await transcript.getByText('已查看图片', { exact: true }).count(), 0);
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-delivered-artifact.png') });
    await delivered.press('Enter');
    const previewedImage = previewContent.getByRole('img', { name: artifactName, exact: true });
    await page.waitForFunction(() => document.querySelector('.preview-content img, .composer-wrap .error-message'));
    assert.deepEqual(await page.locator('.composer-wrap .error-message').allTextContents(), []);
    await previewedImage.waitFor();
    await page.waitForFunction(name => [...document.images].some(image => image.alt === name && image.naturalWidth > 0), artifactName);
    assert.ok(await previewContent.evaluate(content => content === document.activeElement));
    await checkPreviewTitlebar(page);
    await page.keyboard.press('Escape');
    await previewedImage.waitFor({ state: 'detached' });
    assert.ok(await delivered.evaluate(button => button === document.activeElement));
    const artifactProcess = transcript.getByRole('button', { name: '任务过程，用时 3 分 18 秒', exact: true }).last();
    await artifactProcess.press('Enter');
    await transcript.getByText('已查看图片', { exact: true }).waitFor();
    assert.equal(await delivered.count(), 1);
    await artifactProcess.press('Enter');

    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setContentSize(740, 520);
      window.webContents.setZoomFactor(2);
    });
    await page.waitForFunction(() => Math.abs(innerWidth - 370) <= 1 && Math.abs(innerHeight - 260) <= 1);
    await delivered.scrollIntoViewIfNeeded();
    const artifactLayout = await delivered.evaluate(card => {
      const name = card.querySelector('.artifact-result-name');
      const range = document.createRange();
      range.selectNodeContents(name);
      const lines = [...range.getClientRects()];
      const bounds = name.getBoundingClientRect();
      const icon = card.querySelector('.artifact-result-icon').getBoundingClientRect();
      const hit = document.elementFromPoint(icon.left + icon.width / 2, icon.top + icon.height / 2);
      return {
        visibleNameLines: lines.filter(line => line.bottom <= bounds.bottom + 1 && line.right <= bounds.right + 1).length,
        totalNameLines: lines.length,
        previewLabelHidden: getComputedStyle(card.querySelector('.artifact-result-action > span')).display === 'none',
        fileType: card.querySelector('.file-type-icon').dataset.fileType,
        iconClickable: card.contains(hit),
      };
    });
    assert.deepEqual(artifactLayout, {
      visibleNameLines: 2, totalNameLines: 2, previewLabelHidden: true, fileType: 'image', iconClickable: true,
    }, 'At 200% the full filename wraps ahead of a compact preview action.');
    await artifactProcess.focus();
    await page.waitForFunction(() => document.activeElement.matches('.turn-process > button:focus-visible'));
    const processPadding = await artifactProcess.evaluate(button => {
      const bounds = button.getBoundingClientRect();
      const title = button.querySelector('.card-title').getBoundingClientRect();
      const chevron = button.querySelector('.card-chevron').getBoundingClientRect();
      const process = button.parentElement.getBoundingClientRect();
      const viewport = button.closest('.timeline').getBoundingClientRect();
      const x = bounds.left + (title.left - bounds.left) / 2;
      const y = bounds.top + bounds.height / 2;
      return {
        start: Math.round(title.left - bounds.left),
        end: Math.round(bounds.right - chevron.right),
        alignment: Math.round(title.left - process.left),
        visible: bounds.left >= viewport.left && bounds.right <= viewport.right,
        insetClickable: button.contains(document.elementFromPoint(x, y)),
      };
    });
    assert.deepEqual(processPadding, { start: 6, end: 6, alignment: 0, visible: true, insetClickable: true },
      'The focused elapsed-time disclosure has padding on both sides and keeps its text aligned at 200%.');
    if (screenshot) {
      const oldProcessPadding = await page.addStyleTag({ content: `
        .turn-process button.card-heading { max-width: 100%; margin-inline-start: 0; padding-inline-start: 0; }
      ` });
      try { await captureZoomedWindow(page, '-delivered-artifact-before-200'); }
      finally { await oldProcessPadding.evaluate(element => element.remove()); }
    }
    await captureZoomedWindow(page, '-delivered-artifact-200');
    await delivered.locator('.artifact-result-icon').click();
    await previewedImage.waitFor();
    await page.keyboard.press('Escape');
    await previewedImage.waitFor({ state: 'detached' });
    assert.ok(await delivered.evaluate(button => button === document.activeElement));
    console.log('Verified delivered artifacts outside folded tool history, complete compact filenames, and card-wide image preview with restored focus.');
  }
} finally {
  await app.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
