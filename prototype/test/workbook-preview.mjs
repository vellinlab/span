import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import { monitor } from './desktop-resources.mjs';
import { officeFile } from './workspace-canvas.mjs';

const [candidate, baseline, baselineCommit, output] = process.argv.slice(2);
const linux = process.platform === 'linux';
const filename = '含嵌入图片的工作簿.xlsx';
const rows = 10001;
const labels = Array.from({ length: 32 }, (_, column) =>
  column < 26 ? String.fromCharCode(65 + column) : 'A' + String.fromCharCode(39 + column));
const packageRels = 'http://schemas.openxmlformats.org/package/2006/relationships';
const documentRels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const worksheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const sampleMs = 3000;

function workbookBackground() {
  const width = 2048;
  const height = 2048;
  const pixels = width * height * 3;
  const bitmap = Buffer.alloc(54 + pixels);
  bitmap.write('BM');
  bitmap.writeUInt32LE(bitmap.length, 2);
  bitmap.writeUInt32LE(54, 10);
  bitmap.writeUInt32LE(40, 14);
  bitmap.writeInt32LE(width, 18);
  bitmap.writeInt32LE(height, 22);
  bitmap.writeUInt16LE(1, 26);
  bitmap.writeUInt16LE(24, 28);
  bitmap.writeUInt32LE(pixels, 34);
  bitmap.fill(0xc4, 54);
  return bitmap;
}

async function createWorkbook(directory) {
  const contents = Array.from({ length: rows }, (_, index) => {
    const row = index + 1;
    const cells = labels.map((label, column) => column % 2
      ? `<c r="${label}${row}" t="inlineStr"><is><t>项目 ${row}-${label}</t></is></c>`
      : `<c r="${label}${row}"><v>${row * 100 + column}</v></c>`).join('');
    return `<row r="${row}">${cells}</row>`;
  }).join('');
  const media = workbookBackground();
  const data = officeFile('xl/workbook.xml', {
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="xml" ContentType="application/xml"/>
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="bmp" ContentType="image/bmp"/>
      <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
    </Types>`,
    'xl/workbook.xml': `<workbook xmlns="${worksheet}" xmlns:r="${documentRels}"><sheets>
      <sheet name="验收" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageRels}">
      <Relationship Id="rId1" Type="${documentRels}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${worksheet}" xmlns:r="${documentRels}">
      <sheetData>${contents}</sheetData><picture r:id="rId1"/></worksheet>`,
    'xl/worksheets/_rels/sheet1.xml.rels': `<Relationships xmlns="${packageRels}">
      <Relationship Id="rId1" Type="${documentRels}/image" Target="../media/background.bmp"/></Relationships>`,
    'xl/media/background.bmp': media,
  });
  await writeFile(join(directory, filename), data);
  return { rows, columns: labels.length, xmlBytes: Buffer.byteLength(contents), mediaBytes: media.byteLength, fileBytes: data.byteLength };
}

async function trial(executablePath, variant, workspace) {
  const profile = await mkdtemp(join(tmpdir(), 'span-workbook-profile-'));
  let app;
  let resources;
  try {
    app = await electron.launch({
      executablePath,
      args: ['--demo', '--disable-gpu', '--force-device-scale-factor=1', ...(linux ? ['--no-sandbox'] : [])],
      env: { ...process.env, SPAN_PREVIEW_PROFILE: profile },
    });
    await app.evaluate(({ BrowserWindow, dialog }, workspace) => {
      BrowserWindow.getAllWindows()[0].setContentSize(1240, 780);
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
    }, workspace);
    const page = await app.firstWindow();
    await page.getByRole('button', { name: '文件', exact: true }).click();
    await page.getByRole('button', { name: '选择本地工作区', exact: true }).click();
    await page.waitForFunction(name => document.querySelector('.file-directory')?.textContent === name, basename(workspace));
    const file = page.getByRole('button', { name: filename, exact: true });
    const preview = page.getByRole('complementary', { name: '文件预览', exact: true });
    const grid = preview.getByRole('region', { name: '工作表单元格', exact: true });
    const cell = name => preview.getByRole('cell', { name, exact: true }).waitFor();
    const frame = async () => createHash('sha256').update(await grid.screenshot({ scale: 'css', caret: 'hide' })).digest('hex');

    resources = await monitor(app, page);
    const before = await resources.snapshot();
    await resources.start();
    const samplingStarted = performance.now();
    await file.evaluate(button => {
      button.addEventListener('click', () => { window.benchmarkWorkbookOpened = performance.now(); }, { once: true });
    });
    await file.click();
    await cell('100');
    await cell('项目 1-B');
    const firstPageMs = await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return performance.now() - window.benchmarkWorkbookOpened;
    });
    assert.ok(firstPageMs > 0);
    await delay(Math.max(0, sampleMs - (performance.now() - samplingStarted)));
    const opening = await resources.stop();
    const loaded = await resources.snapshot();
    const frames = [await frame()];
    await preview.getByRole('button', { name: '下一组行', exact: true }).click();
    await cell('5100');
    frames.push(await frame());
    await preview.getByRole('button', { name: '下一组列', exact: true }).click();
    await cell('5116');
    await cell('项目 51-R');
    frames.push(await frame());
    await preview.getByRole('button', { name: '关闭预览', exact: true }).click();
    await preview.waitFor({ state: 'detached' });
    await delay(2000);
    const closed = await resources.snapshot();
    return { variant, firstPageMs, frames, before, opening, loaded, closed };
  } finally {
    try {
      await resources?.close();
    } finally {
      await app?.close();
      await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

const workspace = await mkdtemp(join(tmpdir(), 'span-workbook-benchmark-'));
try {
  const fixture = await createWorkbook(workspace);
  const trials = [];
  const report = { platform: process.platform, candidateCommit: process.env.SPAN_BENCHMARK_COMMIT,
    baselineCommit, sampleMs, fixture, trials };
  for (const variant of ['baseline', 'candidate', 'candidate', 'baseline']) {
    const result = await trial(variant === 'candidate' ? candidate : baseline, variant, workspace);
    trials.push(result);
    await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  }
  for (const result of trials.slice(1)) {
    assert.deepEqual(result.frames, trials[0].frames, `Visible workbook pages changed on ${result.variant}.`);
  }
} finally {
  await rm(workspace, { recursive: true, force: true, maxRetries: 3 });
}
