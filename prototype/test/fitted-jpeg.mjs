import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import { monitor } from './desktop-resources.mjs';

const [candidate, baseline, artifactPrefix] = process.argv.slice(2);
const baselineCommit = process.env.SPAN_FITTED_JPEG_BASELINE;
const candidateCommit = process.env.SPAN_BENCHMARK_COMMIT ?? process.env.GITHUB_SHA;
assert.match(baselineCommit ?? '', /^[0-9a-f]{40}$/);
assert.match(candidateCommit ?? '', /^[0-9a-f]{40}$/);

const sourceName = 'workspace-photo.jpeg';
const sourceWidth = 8192;
const sourceHeight = 4608;
const samplingMs = 2_000;
const surface = '#file-preview .preview-content :is(img, canvas[role=img])';

async function withPreview(binary, use) {
  const profile = await mkdtemp(join(tmpdir(), 'span-fit-photo-'));
  let app;
  try {
    app = await electron.launch({
      executablePath: binary,
      args: ['--demo', '--force-device-scale-factor=1', '--disable-gpu',
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-webgl'] : [])],
      env: { ...process.env, SPAN_PREVIEW_PROFILE: profile },
    });
    return await use(app, await app.firstWindow(), profile);
  } finally {
    await app?.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function createPhoto(binary) {
  return withPreview(binary, async (_app, page) => {
    const encoded = await page.evaluate(({ width, height }) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      context.fillStyle = '#171a1a';
      context.fillRect(0, 0, width, height);
      for (let y = 0; y < height; y += 48) {
        context.fillStyle = `rgb(${36 + Math.floor(y / 128)} ${48 + Math.floor(y / 144)} ${53 + Math.floor(y / 185)})`;
        context.fillRect(0, y, width, 18);
      }
      context.fillStyle = '#b6d3a3';
      context.fillRect(0, 0, width / 4, height / 4);
      context.fillStyle = '#96c4dd';
      context.fillRect(width * 3 / 4, height * 3 / 4, width / 4, height / 4);
      const encoded = canvas.toDataURL('image/jpeg', 0.87).split(',')[1];
      canvas.width = 0;
      return encoded;
    }, { width: sourceWidth, height: sourceHeight });
    const source = Buffer.from(encoded, 'base64');
    assert.ok(source.length > 0 && source.length < 4 * 1024 * 1024);
    return source;
  });
}

async function trial(binary, source, variant, index) {
  return withPreview(binary, async (app, page, profile) => {
    const workspace = join(profile, 'workspace');
    await mkdir(workspace);
    await writeFile(join(workspace, sourceName), source);
    await app.evaluate(({ BrowserWindow, dialog }, workspace) => {
      BrowserWindow.getAllWindows()[0].setContentSize(1240, 840);
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
    }, workspace);
    await page.waitForFunction(() => innerWidth === 1240 && innerHeight === 840 && devicePixelRatio === 1);
    await page.getByTestId('transcript').getByText('第 160 项', { exact: false }).waitFor();
    await page.getByRole('button', { name: '文件', exact: true }).click();
    await page.getByRole('button', { name: '选择本地工作区', exact: true }).click();
    const file = page.locator('.sidebar').getByRole('button', { name: sourceName, exact: true });
    await file.focus();
    const resources = await monitor(app, page);
    try {
      const before = await resources.snapshot();
      await page.evaluate(selector => {
        window.fitPreviewFrame = new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('The fitted photo did not appear.')), 15_000);
          let opened;
          document.addEventListener('keydown', () => { opened = performance.now(); }, { capture: true, once: true });
          async function read() {
            const image = document.querySelector(selector);
            const width = image?.naturalWidth ?? image?.width;
            const height = image?.naturalHeight ?? image?.height;
            if (opened && width && height) {
              try {
                await image.decode?.();
                requestAnimationFrame(() => requestAnimationFrame(() => {
                  clearTimeout(timeout);
                  resolve({ width, height, milliseconds: performance.now() - opened });
                }));
              } catch (error) {
                clearTimeout(timeout);
                reject(error);
              }
            } else requestAnimationFrame(read);
          }
          requestAnimationFrame(read);
        });
      }, surface);
      await resources.start();
      const started = performance.now();
      await file.press('Enter');
      const frame = await page.evaluate(() => window.fitPreviewFrame);
      await delay(Math.max(0, samplingMs - (performance.now() - started)));
      const tree = await resources.stop();
      const open = await resources.snapshot();
      const image = page.locator(surface);
      const clip = await image.evaluate(element => {
        const { left, top, right, bottom } = element.getBoundingClientRect();
        return { x: Math.ceil(left), y: Math.ceil(top),
          width: Math.floor(right) - Math.ceil(left), height: Math.floor(bottom) - Math.ceil(top) };
      });
      const capture = await app.evaluate(async ({ BrowserWindow }, clip) => {
        const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage(clip);
        return { rgba: image.toBitmap().toString('base64'), png: image.toPNG().toString('base64') };
      }, clip);
      await writeFile(`${artifactPrefix}-${variant}-${index}.png`, Buffer.from(capture.png, 'base64'));
      await page.getByRole('button', { name: '关闭预览', exact: true }).click();
      await image.waitFor({ state: 'detached' });
      await delay(500);
      const closed = await resources.snapshot();
      return { variant, clip, frame, before, open, closed, tree, pixels: Buffer.from(capture.rgba, 'base64') };
    } finally {
      await resources.close();
    }
  });
}

function comparePixels(reference, sample) {
  assert.equal(reference.length, sample.length);
  let sum = 0;
  let peak = 0;
  for (let offset = 0; offset < reference.length; offset++) {
    if (offset % 4 === 3) continue;
    const difference = Math.abs(reference[offset] - sample[offset]);
    sum += difference;
    peak = Math.max(peak, difference);
  }
  return { meanChannelDifference: sum * 4 / (3 * reference.length), peakChannelDifference: peak };
}

const runtime = await realpath(baseline);
const packaged = await realpath(candidate);
assert.notEqual(dirname(runtime), dirname(packaged), 'The comparison needs a disposable runtime copy.');
const appDirectory = join(dirname(runtime), 'resources', 'app');
const rendererDirectory = join(appDirectory, 'dist');
const candidateRenderer = join(dirname(packaged), 'resources', 'app', 'dist');
const savedDirectory = await mkdtemp(join(appDirectory, '.photo-renderer-'));
const baselineRenderer = join(savedDirectory, 'dist');
const photo = await createPhoto(runtime);
const trials = [];
await rename(rendererDirectory, baselineRenderer);
try {
  for (const variant of ['baseline', 'candidate', 'candidate', 'baseline']) {
    await rm(rendererDirectory, { recursive: true, force: true });
    await cp(variant === 'baseline' ? baselineRenderer : candidateRenderer, rendererDirectory, { recursive: true });
    trials.push(await trial(runtime, photo, variant, trials.length));
  }
} finally {
  await rm(rendererDirectory, { recursive: true, force: true });
  await rename(baselineRenderer, rendererDirectory);
  await rmdir(savedDirectory);
}

const samples = trials.map(({ pixels, ...trial }) => ({
  ...trial, pixels: comparePixels(trials[0].pixels, pixels),
}));
console.log(JSON.stringify({ platform: process.platform, baselineCommit, candidateCommit, sharedRuntime: true,
  samplingMs, sourceWidth, sourceHeight, sourceBytes: photo.length, trials: samples }, null, 2));
for (const trial of samples) {
  assert.deepEqual(trial.clip, samples[0].clip, 'The fitted photo should occupy the same space as the original.');
  assert.ok(trial.pixels.meanChannelDifference <= 3,
    `The preview should retain the original colors: ${JSON.stringify(trial.pixels)}`);
  if (trial.variant === 'baseline') {
    assert.equal(trial.frame.width, sourceWidth);
    assert.equal(trial.frame.height, sourceHeight);
  } else {
    assert.ok(trial.frame.width < sourceWidth && trial.frame.height < sourceHeight);
  }
}
