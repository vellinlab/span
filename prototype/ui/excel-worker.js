import { strFromU8 } from 'fflate';
import readExcel from 'read-excel-file/web-worker';
import { Parser } from 'saxen';
import { packWorksheet } from './excel-page.js';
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

serveOfficeDocument(async archive => ({ sheets: (await readExcel(archive)).map(packWorksheet) }),
  checkSpreadsheet, ({ sheets }) => sheets.flatMap(({ values, types, text, textOffsets }) =>
    [values.buffer, types.buffer, text.buffer, textOffsets.buffer]));
