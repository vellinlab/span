export const worksheetPageRows = 50;
export const worksheetPageColumns = 16;

const numericCell = 1;
const literalCell = 2;

export function packWorksheet({ sheet, data }) {
  const rowCount = data.length;
  const columnCount = data[0]?.length ?? 0;
  const values = new Float64Array(rowCount * columnCount);
  const types = new Uint8Array(values.length);
  const literals = [];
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
        let index = literalIndices.get(cell);
        if (index === undefined) {
          index = literals.length;
          literals.push(cell);
          literalIndices.set(cell, index);
        }
        values[offset] = index;
        types[offset] = literalCell;
      }
    }
  }
  return { sheet, rowCount, columnCount, values, types, literals };
}

export function worksheetPage(sheets, { sheet, row, column }) {
  const index = Math.min(sheet, sheets.length - 1);
  const worksheet = sheets[index];
  if (!worksheet) return;
  const { rowCount, columnCount, values, types, literals } = worksheet;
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
