export const worksheetPageRows = 50;
export const worksheetPageColumns = 16;

const numericCell = 1;
const literalCell = 2;
const textCell = 3;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

function packText(strings) {
  const offsets = new Uint32Array(strings.length + 1);
  const capacity = strings.reduce((total, value) => total + 3 * value.length, 0);
  const bytes = new Uint8Array(capacity);
  for (let index = 0; index < strings.length; index++) {
    const start = offsets[index];
    const { written } = encoder.encodeInto(strings[index], bytes.subarray(start));
    offsets[index + 1] = start + written;
  }
  // Transfer only the written bytes, even when most cells contain ASCII.
  const length = offsets.at(-1);
  const text = length === capacity ? bytes : new Uint8Array(bytes.buffer.transferToFixedLength(length));
  return { text, textOffsets: offsets };
}

export function packWorksheet({ sheet, data }) {
  const rowCount = data.length;
  const columnCount = data[0]?.length ?? 0;
  const values = new Float64Array(rowCount * columnCount);
  const types = new Uint8Array(values.length);
  const literals = [];
  const strings = [];
  const literalIndices = new Map();
  for (let row = 0; row < rowCount; row++) {
    for (let column = 0; column < columnCount; column++) {
      const cell = data[row][column];
      if (cell == null) continue;
      const offset = row * columnCount + column;
      if (typeof cell === 'number') {
        values[offset] = cell;
        types[offset] = numericCell;
      } else {
        const isText = typeof cell === 'string';
        const entries = isText ? strings : literals;
        let index = literalIndices.get(cell);
        if (index === undefined) {
          index = entries.length;
          entries.push(cell);
          literalIndices.set(cell, index);
        }
        values[offset] = index;
        types[offset] = isText ? textCell : literalCell;
      }
    }
  }
  return { sheet, rowCount, columnCount, values, types, literals, ...packText(strings) };
}

export function worksheetPage(sheets, { sheet, row, column }) {
  const index = Math.min(sheet, sheets.length - 1);
  const worksheet = sheets[index];
  if (!worksheet) return;
  const { rowCount, columnCount, values, types, literals, text, textOffsets } = worksheet;
  const rowStart = row < rowCount ? row : 0;
  const columnStart = column < columnCount ? column : 0;
  const height = Math.min(worksheetPageRows, rowCount - rowStart);
  const width = Math.min(worksheetPageColumns, columnCount - columnStart);
  const cells = Array.from({ length: height }, (_, r) => {
    const base = (rowStart + r) * columnCount + columnStart;
    return Array.from({ length: width }, (_, c) => {
      const offset = base + c;
      if (types[offset] === numericCell) return values[offset];
      if (types[offset] === literalCell) return literals[values[offset]];
      if (types[offset] === textCell) {
        const index = values[offset];
        return decoder.decode(text.subarray(textOffsets[index], textOffsets[index + 1]));
      }
      return null;
    });
  });
  return {
    sheet: index,
    row: rowStart,
    column: columnStart,
    rowCount,
    columnCount,
    cells,
  };
}
