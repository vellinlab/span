import { strFromU8 } from 'fflate';
import { Parser } from 'saxen';
import parseSpreadsheetContents from 'span-excel-contents';
import parseXml from 'span-excel-xml';
import { serveOfficeDocument } from './office-worker.js';

function checkSpreadsheet(files) {
  let total = 0;
  for (const [path, bytes] of Object.entries(files)) {
    if (!path.endsWith('.xml')) continue;
    const parser = new Parser();
    parser.on('error', error => { throw error; });
    let rows = 0;
    let columns = 0;
    let worksheet;
    parser.on('openTag', (qualified, attributes, decode) => {
      const name = qualified.split(':').at(-1);
      worksheet ??= name === 'worksheet';
      if (!worksheet) return;
      if (name === 'row') {
        const number = Number(decode(attributes().r ?? '0'));
        rows = Math.max(rows + 1, number);
      }
      if (name === 'c') {
        const reference = decode(attributes().r ?? '');
        const match = /^([A-Z]+)([0-9]+)$/i.exec(reference);
        if (!match) return;
        const column = [...match[1].toUpperCase()].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0);
        columns = Math.max(columns, column);
        rows = Math.max(rows, Number(match[2]));
      }
      if (rows > 100_000 || columns > 1024 || rows * columns + total > 2_000_000) {
        throw new Error('工作簿超出表格预览的行列限制。');
      }
    });
    parser.parse(strFromU8(bytes));
    total += rows * columns;
  }
}

function isSmallWorkbook(sheets) {
  // Budget for row arrays, cell entries and their values, including heavily compressed text.
  let remaining = 64 * 1024;
  for (const { sheet, data } of sheets) {
    remaining -= 128 + sheet.length * 2 + data.length * 48;
    if (remaining < 0) return false;
    for (const row of data) {
      remaining -= row.length * 8;
      if (remaining < 0) return false;
      for (const cell of row) {
        if (typeof cell === 'string') remaining -= 24 + cell.length * 2;
        if (cell instanceof Date) remaining -= 48;
        if (remaining < 0) return false;
      }
    }
  }
  return true;
}

serveOfficeDocument(async files => {
  checkSpreadsheet(files);
  const workbook = Object.fromEntries(Object.entries(files)
    .filter(([path]) => path.endsWith('.xml') || path.endsWith('.xml.rels')));
  // The bundled reader's first argument is an unused worker factory. This code already runs off the UI thread.
  const sheets = await parseSpreadsheetContents(undefined, parseXml, workbook);
  return { sheets, cacheable: isSmallWorkbook(sheets) };
});
