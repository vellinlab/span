import { memo, useLayoutEffect, useMemo } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { worksheetPage, worksheetPageColumns, worksheetPageRows } from './excel-page.js';
import ExcelWorker from './excel-worker.js?worker&inline';
import { OfficeStatus, useOfficeDocument } from './office-preview.jsx';

function columnName(index) {
  let name = '';
  while (index >= 0) {
    name = String.fromCharCode(65 + index % 26) + name;
    index = Math.floor(index / 26) - 1;
  }
  return name;
}

function workbookCell(value) {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return '';
    const iso = value.toISOString();
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.replace('T', ' ').replace(/\.000Z$/, '');
  }
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return value == null ? '' : String(value);
}

function GridNavigation({ label, range, offset, length, step, change }) {
  return <div className="document-pagination" role="group" aria-label={`${label}分页`}>
    <button type="button" className="icon-button" aria-label={`上一组${label}`} disabled={offset === 0}
      onClick={() => change(offset - step)}><ChevronLeft size={15} /></button>
    <span>{range}</span>
    <button type="button" className="icon-button" aria-label={`下一组${label}`} disabled={offset + step >= length}
      onClick={() => change(offset + step)}><ChevronRight size={15} /></button>
  </div>;
}

function ExcelWorkbook({ sheets, view, update, scroll, onScroll, onReady }) {
  useLayoutEffect(() => { onReady?.(); }, [onReady]);
  const { sheet = 0, row: pageRow = 0, column: pageColumn = 0 } = view;
  const current = useMemo(() => worksheetPage(sheets, { sheet, row: pageRow, column: pageColumn }),
    [sheets, sheet, pageRow, pageColumn]);
  if (!current) return <p role="status">工作簿没有可显示的工作表。</p>;
  const { sheet: index, row, rowCount, column, columnCount, cells } = current;
  const { sheet: name } = sheets[index];
  const width = Math.min(worksheetPageColumns, columnCount - column);
  const visible = Array.from({ length: width }, (_, index) => column + index);
  return <div className="excel-preview">
    <div className="document-toolbar excel-toolbar">
      <select aria-label="工作表" title={name} value={index}
        onChange={event => update({ sheet: Number(event.target.value), row: 0, column: 0 })}>
        {sheets.map(({ sheet }, index) => <option key={index} value={index}>{sheet}</option>)}
      </select>
      {(rowCount > worksheetPageRows || columnCount > worksheetPageColumns) && <div className="excel-pagination">
        {rowCount > worksheetPageRows && <GridNavigation label="行" range={`${row + 1}–${row + cells.length} 行`}
          offset={row} length={rowCount} step={worksheetPageRows} change={row => update({ row })} />}
        {columnCount > worksheetPageColumns && <GridNavigation label="列" range={`${columnName(column)}–${columnName(visible.at(-1))} 列`}
          offset={column} length={columnCount} step={worksheetPageColumns} change={column => update({ column })} />}
      </div>}
    </div>
    {width > 0 ? <div className="excel-scroll" ref={scroll} onScroll={onScroll}
      tabIndex={0} role="region" aria-label="工作表单元格" key={`${index}:${row}:${column}`}>
      <table aria-label={name}>
        <thead><tr><td />{visible.map(index => <th key={index} scope="col">{columnName(index)}</th>)}</tr></thead>
        <tbody>{cells.map((values, index) => <tr key={index}>
          <th scope="row">{row + index + 1}</th>
          {visible.map((column, index) => {
            const value = values[index];
            const text = workbookCell(value);
            return <td key={column} title={text} data-number={typeof value === 'number' || undefined}>{text}</td>;
          })}
        </tr>)}</tbody>
      </table>
    </div> : <p role="status">此工作表为空。</p>}
  </div>;
}

export default memo(function ExcelPreview({ data, view, update, scroll, onScroll, onReady }) {
  const result = useOfficeDocument(ExcelWorker, data);
  if (!result || result.error) return <OfficeStatus result={result} />;
  return <ExcelWorkbook sheets={result.sheets} view={view} update={update} scroll={scroll} onScroll={onScroll} onReady={onReady} />;
});
