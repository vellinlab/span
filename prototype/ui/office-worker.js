import { strFromU8, unzipSync, zipSync } from 'fflate';
import mammoth from 'mammoth';
import readExcel from 'read-excel-file/web-worker';
import { Parser } from 'saxen';

function boundedArchive(data) {
  let expanded = 0;
  let count = 0;
  return unzipSync(data, { filter({ name, originalSize }) {
    expanded += originalSize;
    if (++count > 1000 || originalSize > 24 * 1024 * 1024 || expanded > 48 * 1024 * 1024) {
      throw new Error('文档展开后超出预览大小限制。');
    }
    if (name.split('/').some(part => ['__proto__', 'constructor', 'prototype', '..'].includes(part))) {
      throw new Error('文档包含无效的内部路径。');
    }
    return true;
  } });
}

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

self.onmessage = async ({ data: { kind, bytes } }) => {
  try {
    const files = boundedArchive(bytes);
    if (kind === 'xlsx') checkSpreadsheet(files);
    // Hand the parsers only the entries whose actual decompressed sizes were bounded.
    const safe = zipSync(files, { level: 0 });
    if (kind === 'docx') {
      const result = await mammoth.convertToHtml({ arrayBuffer: safe.buffer }, { externalFileAccess: false });
      postMessage({ html: result.value });
    } else {
      const sheets = await readExcel(safe);
      postMessage({ sheets });
    }
  } catch (error) {
    postMessage({ error: String(error.message || error) });
  }
};
