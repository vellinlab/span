export const worksheetPageRows = 50;
export const worksheetPageColumns = 16;

export function worksheetPage(sheets, { sheet, row, column }) {
  const index = Math.min(sheet, sheets.length - 1);
  const data = sheets[index]?.data ?? [];
  const rowCount = data.length;
  const columnCount = data[0]?.length ?? 0;
  const rowStart = row < rowCount ? row : 0;
  const columnStart = column < columnCount ? column : 0;
  return {
    sheet: index,
    row: rowStart,
    column: columnStart,
    rowCount,
    columnCount,
    cells: data.slice(rowStart, rowStart + worksheetPageRows)
      .map(cells => cells.slice(columnStart, columnStart + worksheetPageColumns)),
  };
}
