import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { strToU8, zipSync } from 'fflate';
import { _electron as electron } from 'playwright';
import { monitor } from './desktop-resources.mjs';

const [candidate, baseline, artifactPrefix] = process.argv.slice(2);
const baselineCommit = process.env.SPAN_WORD_ASSET_BASELINE;
const candidateCommit = process.env.SPAN_BENCHMARK_COMMIT ?? process.env.GITHUB_SHA;
assert.match(baselineCommit ?? '', /^[0-9a-f]{40}$/);
assert.match(candidateCommit ?? '', /^[0-9a-f]{40}$/);

const sourceName = 'workbench-review.docx';
const imageWidth = 2000;
const imageHeight = 1400;
const samplingMs = 2_500;
const surface = '#file-preview .preview-content .word-preview img';

async function withPreview(binary, use) {
  const profile = await mkdtemp(join(tmpdir(), 'span-word-images-'));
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
      const pattern = context.createImageData(width, height);
      let seed = 47;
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
      const data = canvas.toDataURL('image/jpeg', 0.95).split(',')[1];
      canvas.width = 0;
      return data;
    }, { width: imageWidth, height: imageHeight });
    const source = Buffer.from(encoded, 'base64');
    assert.ok(source.length >= 768 * 1024 && source.length <= 3 * 1024 * 1024, `Photo has ${source.length} bytes`);
    return source;
  });
}

function documentWithImages(photo, copies) {
  const schema = 'http://schemas.openxmlformats.org';
  const relations = schema + '/officeDocument/2006/relationships';
  const illustration = Array.from({ length: copies }, (_, index) => `<w:p><w:r><w:drawing><wp:inline>
    <wp:extent cx="3429000" cy="2400300"/><wp:docPr id="${index + 1}" name="Figure" descr="图 ${index + 1}"/>
    <a:graphic><a:graphicData uri="${schema}/drawingml/2006/picture">
      <pic:pic><pic:blipFill><a:blip r:embed="photo"/></pic:blipFill></pic:pic>
    </a:graphicData></a:graphic>
  </wp:inline></w:drawing></w:r></w:p>`).join('');
  return zipSync({
    '[Content_Types].xml': strToU8(`<Types xmlns="${schema}/package/2006/content-types">
      <Default Extension="xml" ContentType="application/xml"/>
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="jpeg" ContentType="image/jpeg"/></Types>`),
    '_rels/.rels': strToU8(`<Relationships xmlns="${schema}/package/2006/relationships">
      <Relationship Id="document" Type="${relations}/officeDocument" Target="word/document.xml"/>
    </Relationships>`),
    'word/document.xml': strToU8(`<w:document xmlns:w="${schema}/wordprocessingml/2006/main" xmlns:r="${relations}"
      xmlns:wp="${schema}/drawingml/2006/wordprocessingDrawing" xmlns:a="${schema}/drawingml/2006/main"
      xmlns:pic="${schema}/drawingml/2006/picture"><w:body>${illustration}</w:body></w:document>`),
    'word/_rels/document.xml.rels': strToU8(`<Relationships xmlns="${schema}/package/2006/relationships">
      <Relationship Id="photo" Type="${relations}/image" Target="media/photo.jpeg"/>
    </Relationships>`),
    'word/media/photo.jpeg': photo,
  });
}

async function trial(binary, source, copies, variant, index) {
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
      await page.evaluate(({ selector, copies }) => {
        const DesktopWorker = window.Worker;
        let assetSizes;
        window.Worker = class extends DesktopWorker {
          constructor(...args) {
            super(...args);
            this.addEventListener('message', ({ data }) => {
              if (typeof data?.html === 'string' && Array.isArray(data.images)) {
                assetSizes = data.images.map(image => image.bytes.byteLength);
              }
            }, { once: true });
          }
        };
        window.wordArtworkFrame = new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('The illustrated Word page did not appear.')), 15_000);
          let opened;
          document.addEventListener('keydown', () => { opened = performance.now(); }, { capture: true, once: true });
          async function read() {
            const images = [...document.querySelectorAll(selector)];
            if (!opened || !assetSizes || images.length !== copies) {
              requestAnimationFrame(read);
              return;
            }
            try {
              await Promise.all(images.map(image => image.decode()));
              requestAnimationFrame(() => requestAnimationFrame(() => {
                clearTimeout(timeout);
                window.Worker = DesktopWorker;
                resolve({
                  assets: assetSizes, uniqueUrls: new Set(images.map(image => image.src)).size,
                  images: images.map(image => ({ alt: image.alt, width: image.naturalWidth, height: image.naturalHeight })),
                  milliseconds: performance.now() - opened,
                });
              }));
            } catch (error) {
              clearTimeout(timeout);
              reject(error);
            }
          }
          requestAnimationFrame(read);
        });
      }, { selector: surface, copies });
      await resources.start();
      const started = performance.now();
      await file.press('Enter');
      const frame = await page.evaluate(() => window.wordArtworkFrame);
      await delay(Math.max(0, samplingMs - (performance.now() - started)));
      const tree = await resources.stop();
      const open = await resources.snapshot();
      const image = page.locator(surface).first();
      const clip = await image.evaluate(element => {
        const { left, top, right, bottom } = element.getBoundingClientRect();
        return { x: Math.ceil(left), y: Math.ceil(top),
          width: Math.floor(right) - Math.ceil(left), height: Math.min(Math.floor(bottom) - Math.ceil(top), 200) };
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
const savedDirectory = await mkdtemp(join(appDirectory, '.word-renderer-'));
const baselineRenderer = join(savedDirectory, 'dist');
const photo = await createPhoto(runtime);
const results = [1, 12].map(copies => ({ copies, document: documentWithImages(photo, copies), trials: [] }));
await rename(rendererDirectory, baselineRenderer);
try {
  for (const variant of ['baseline', 'candidate', 'candidate', 'baseline']) {
    await rm(rendererDirectory, { recursive: true, force: true });
    await cp(variant === 'baseline' ? baselineRenderer : candidateRenderer, rendererDirectory, { recursive: true });
    for (const { copies, document, trials } of results) {
      trials.push(await trial(runtime, document, copies, variant, `${copies}-${trials.length}`));
    }
  }
} finally {
  await rm(rendererDirectory, { recursive: true, force: true });
  await rename(baselineRenderer, rendererDirectory);
  await rmdir(savedDirectory);
}

const samples = results.map(({ copies, document, trials }) => ({
  copies,
  docxBytes: document.length,
  trials: trials.map(({ pixels, ...trial }) => ({ ...trial, pixelsEqual: trials[0].pixels.equals(pixels) })),
}));
console.log(JSON.stringify({ platform: process.platform, baselineCommit, candidateCommit, sharedRuntime: true,
  samplingMs, sourceBytes: photo.length, imageWidth, imageHeight, scenes: samples }, null, 2));
for (const scene of samples) {
  const [reference] = scene.trials;
  for (const { frame, variant, clip, pixelsEqual } of scene.trials) {
    assert.deepEqual(clip, reference.clip);
    assert.equal(pixelsEqual, true, `Image pixels changed in the ${scene.copies}-image scene.`);
    assert.deepEqual(frame.images, Array.from({ length: scene.copies }, (_, index) => ({
      alt: `图 ${index + 1}`, width: imageWidth, height: imageHeight,
    })));
    const distinctAssets = variant === 'baseline' ? scene.copies : 1;
    assert.deepEqual(frame.assets, Array(distinctAssets).fill(photo.length));
    assert.equal(frame.uniqueUrls, distinctAssets);
  }
}
