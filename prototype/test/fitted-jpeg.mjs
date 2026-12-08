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
const scenes = [
  { name: 'ordinary', width: 3600, height: 2800, fitted: false },
  { name: 'fitted', width: 8192, height: 4608, fitted: true },
];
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

async function createPhoto(binary, scene) {
  return withPreview(binary, async (_app, page) => {
    const encoded = await page.evaluate(({ width, height, fitted }) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!fitted) {
        const pattern = context.createImageData(width, height);
        let seed = 23;
        for (let y = 0; y < height; y++) {
          const green = 72 + Math.floor(y * 80 / height);
          for (let x = 0; x < width; x++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            const offset = (y * width + x) * 4;
            const grain = (seed >>> 25) - 64;
            pattern.data[offset] = 74 + Math.floor(x * 85 / width) + grain;
            pattern.data[offset + 1] = green + grain;
            pattern.data[offset + 2] = 117 + grain;
            pattern.data[offset + 3] = 255;
          }
        }
        context.putImageData(pattern, 0, 0);
        for (const quality of [0.97, 0.94, 0.90, 0.86, 0.82, 0.78, 0.72, 0.65, 0.58, 0.50]) {
          const data = canvas.toDataURL('image/jpeg', quality).split(',')[1];
          if (data.length < 4 * 1024 * 1024 * 4 / 3 - 4) {
            canvas.width = 0;
            return data;
          }
        }
        throw new Error('Could not encode the photograph within the preview byte limit.');
      }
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
    }, scene);
    const source = Buffer.from(encoded, 'base64');
    assert.ok(source.length > 0 && source.length < 4 * 1024 * 1024);
    if (!scene.fitted) assert.ok(source.length >= 2 * 1024 * 1024, `Only ${source.length} compressed bytes`);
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
        const read = Blob.prototype.arrayBuffer;
        const jpegReads = [];
        Blob.prototype.arrayBuffer = function () {
          if (this.type === 'image/jpeg') jpegReads.push(this.size);
          return read.call(this);
        };
        window.fitPreviewFrame = new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('The photo did not appear.')), 15_000);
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
                  resolve({ width, height, tag: image.tagName, jpegReads, milliseconds: performance.now() - opened });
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

const runtime = await realpath(baseline);
const packaged = await realpath(candidate);
assert.notEqual(dirname(runtime), dirname(packaged), 'The comparison needs a disposable runtime copy.');
const appDirectory = join(dirname(runtime), 'resources', 'app');
const rendererDirectory = join(appDirectory, 'dist');
const candidateRenderer = join(dirname(packaged), 'resources', 'app', 'dist');
const savedDirectory = await mkdtemp(join(appDirectory, '.photo-renderer-'));
const baselineRenderer = join(savedDirectory, 'dist');
const results = [];
for (const scene of scenes) results.push({ scene, photo: await createPhoto(runtime, scene), trials: [] });
await rename(rendererDirectory, baselineRenderer);
try {
  for (const variant of ['baseline', 'candidate', 'candidate', 'baseline']) {
    await rm(rendererDirectory, { recursive: true, force: true });
    await cp(variant === 'baseline' ? baselineRenderer : candidateRenderer, rendererDirectory, { recursive: true });
    for (const { scene, photo, trials } of results) {
      trials.push(await trial(runtime, photo, variant, `${scene.name}-${trials.length}`));
    }
  }
} finally {
  await rm(rendererDirectory, { recursive: true, force: true });
  await rename(baselineRenderer, rendererDirectory);
  await rmdir(savedDirectory);
}

const samples = results.map(({ scene, photo, trials }) => ({
  ...scene,
  sourceBytes: photo.length,
  trials: trials.map(({ pixels, ...trial }) => ({ ...trial, pixelsEqual: trials[0].pixels.equals(pixels) })),
}));
console.log(JSON.stringify({ platform: process.platform, baselineCommit, candidateCommit, sharedRuntime: true,
  samplingMs, scenes: samples }, null, 2));
for (const scene of samples) {
  const [reference] = scene.trials;
  for (const trial of scene.trials) {
    assert.deepEqual(trial.clip, reference.clip);
    assert.equal(trial.pixelsEqual, true, `Image pixels changed in the ${scene.name} scene.`);
    assert.equal(trial.frame.width, reference.frame.width);
    assert.equal(trial.frame.height, reference.frame.height);
    if (scene.fitted) {
      assert.equal(trial.frame.tag, 'CANVAS');
      assert.ok(trial.frame.width < scene.width && trial.frame.height < scene.height);
    } else {
      assert.equal(trial.frame.tag, 'IMG');
      assert.equal(trial.frame.width, scene.width);
      assert.equal(trial.frame.height, scene.height);
    }
    assert.deepEqual(trial.frame.jpegReads, trial.variant === 'baseline' || scene.fitted ? [scene.sourceBytes] : []);
  }
}
