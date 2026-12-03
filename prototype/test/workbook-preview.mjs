import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { officeFile } from './workspace-canvas.mjs';

const rows = 10001;
const columns = 32;
const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const documentRels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRels = 'http://schemas.openxmlformats.org/package/2006/relationships';

export async function createBenchmarkWorkbook(directory, kind) {
  const mixed = kind === 'mixed';
  const filename = mixed ? '工作簿文本对照.xlsx' : '工作簿数字对照.xlsx';
  const labels = Array.from({ length: columns }, (_, column) =>
    column < 26 ? String.fromCharCode(65 + column) : 'A' + String.fromCharCode(65 + column - 26));
  const sheet = Array.from({ length: rows }, (_, index) => {
    const row = index + 1;
    const cells = labels.map((label, column) => {
      const reference = `${label}${row}`;
      if (mixed && column % 2 === 1) {
        return `<c r="${reference}" t="inlineStr"><is><t>项目 ${row}-${label}</t></is></c>`;
      }
      return `<c r="${reference}"><v>${row * 100 + column}</v></c>`;
    }).join('');
    return `<row r="${row}">${cells}</row>`;
  }).join('');
  const workbook = officeFile('xl/workbook.xml', {
    'xl/workbook.xml': `<workbook xmlns="${spreadsheet}" xmlns:r="${documentRels}"><sheets>
      <sheet name="验收" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageRels}">
      <Relationship Id="rId1" Type="${documentRels}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${spreadsheet}"><sheetData>${sheet}</sheetData></worksheet>`,
  });
  await writeFile(join(directory, filename), workbook);
  return { kind, filename, rows, columns, textCells: mixed ? rows * columns / 2 : 0, fileBytes: workbook.byteLength };
}

export async function measureWorkbook(app, page, { workspace, fixture }, capture, photograph) {
  await app.evaluate(({ dialog }, workspace) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
  }, workspace);
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await page.getByRole('button', { name: '选择本地工作区', exact: true }).click();
  await page.waitForFunction(name => document.querySelector('.file-directory')?.textContent === name, basename(workspace));
  const file = page.getByRole('button', { name: fixture.filename, exact: true });
  const preview = page.getByRole('complementary', { name: '文件预览', exact: true });
  const before = await capture();
  const probe = await file.evaluateHandle(button => {
    const Original = window.Worker;
    const state = { started: 0, responses: [], ended: 0 };
    const ended = new WeakSet();
    button.addEventListener('click', () => { state.started = performance.now(); }, { once: true, capture: true });
    window.Worker = class extends Original {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          const sheet = data?.sheets?.[0];
          if (!sheet) return;
          const packed = sheet.values instanceof Float64Array && sheet.types instanceof Uint8Array;
          const packedText = sheet.text instanceof Uint8Array && sheet.textOffsets instanceof Uint32Array;
          state.responses.push({ at: performance.now() - state.started,
            cells: packed ? sheet.values.length : sheet.data.length * sheet.data[0].length,
            packedBytes: packed ? sheet.values.byteLength + sheet.types.byteLength : 0,
            packedTextCells: packedText ? sheet.textOffsets.length - 1 : packed ? sheet.literals.length : 0,
            textBytes: packedText ? sheet.text.buffer.byteLength : 0,
            textIndexBytes: packedText ? sheet.textOffsets.buffer.byteLength : 0 });
        });
      }
      terminate() {
        if (!ended.has(this)) {
          ended.add(this);
          state.ended++;
        }
        return super.terminate();
      }
    };
    return { state, restore() { window.Worker = Original; } };
  });
  try {
    await file.click();
    await preview.getByRole('cell', { name: '100', exact: true }).waitFor();
    if (fixture.textCells) await preview.getByRole('cell', { name: '项目 1-B', exact: true }).waitFor();
    const { firstPageMs, released } = await probe.evaluate(async ({ state }) => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return { firstPageMs: performance.now() - state.started, released: state.ended === 1 };
    });
    assert.ok(released, 'The parser worker must be terminated before the first page is ready.');
    const firstPage = await capture();
    if (photograph) await page.screenshot({ path: photograph });
    await preview.getByRole('button', { name: '下一组行', exact: true }).click();
    await preview.getByRole('cell', { name: '5100', exact: true }).waitFor();
    await preview.getByRole('button', { name: '下一组列', exact: true }).click();
    await preview.getByRole('cell', { name: '5116', exact: true }).waitFor();
    if (fixture.textCells) await preview.getByRole('cell', { name: '项目 51-R', exact: true }).waitFor();
    const paged = await capture();
    await preview.getByRole('button', { name: '关闭预览', exact: true }).click();
    await preview.waitFor({ state: 'detached' });
    await delay(2000);
    const closed = await capture();
    const { started, responses, ended } = await probe.evaluate(({ state }) => state);
    assert.ok(started > 0 && responses[0]?.at > 0, 'Measure the correct preview after actual worker delivery.');
    assert.equal(ended, 1, 'The worksheet worker was terminated exactly once.');
    return { firstPageMs, responses, before, firstPage, paged, closed };
  } finally {
    await probe.evaluate(probe => probe.restore());
    await probe.dispose();
  }
}
