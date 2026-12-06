import { memo, useLayoutEffect } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import ExcelWorker from './excel-worker.js?worker&inline';
import { OfficeStatus, useOfficeDocument } from './office-preview.jsx';

const visibleRows = 50;
const visibleColumns = 16;
const smallWorkbooks = {
  // A parked tab keeps its original bytes. Closing or rereading the file releases that key.
  results: new WeakMap(),
  accepts: result => result.cacheable === true,
};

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
  const canBack = offset > 0;
  const canForward = offset + step < length;
  return <div className="document-pagination" role="group" aria-label={`${label}分页`}>
    <button type="button" className="icon-button" aria-label={`上一组${label}`} aria-disabled={!canBack}
      tabIndex={canBack ? undefined : -1}
      onClick={() => { if (canBack) change(offset - step); }}><ChevronLeft size={15} /></button>
    <span>{range}</span>
    <button type="button" className="icon-button" aria-label={`下一组${label}`} aria-disabled={!canForward}
      tabIndex={canForward ? undefined : -1}
      onClick={() => { if (canForward) change(offset + step); }}><ChevronRight size={15} /></button>
  </div>;
}

function ExcelWorkbook({ sheets, view, update, scroll, onScroll, onReady }) {
  useLayoutEffect(() => { onReady?.(); }, [onReady]);
  const index = Math.min(view.sheet ?? 0, sheets.length - 1);
  const workbook = sheets[index];
  if (!workbook) return <p role="status">工作簿没有可显示的工作表。</p>;
  const { data: rows } = workbook;
  const columns = rows[0]?.length ?? 0;
  const row = (view.row ?? 0) < rows.length ? view.row ?? 0 : 0;
  const column = (view.column ?? 0) < columns ? view.column ?? 0 : 0;
  const width = Math.min(visibleColumns, columns - column);
  const visible = Array.from({ length: width }, (_, index) => column + index);
  return <div className="excel-preview">
    <div className="document-toolbar excel-toolbar">
      <select aria-label="工作表" title={workbook.sheet} value={index}
        onChange={event => update({ sheet: Number(event.target.value), row: 0, column: 0 })}>
        {sheets.map(({ sheet }, index) => <option key={index} value={index}>{sheet}</option>)}
      </select>
      {(rows.length > visibleRows || columns > visibleColumns) && <div className="excel-pagination">
        {rows.length > visibleRows && <GridNavigation label="行" range={`${row + 1}–${Math.min(row + visibleRows, rows.length)} 行`}
          offset={row} length={rows.length} step={visibleRows} change={row => update({ row })} />}
        {columns > visibleColumns && <GridNavigation label="列" range={`${columnName(column)}–${columnName(visible.at(-1))} 列`}
          offset={column} length={columns} step={visibleColumns} change={column => update({ column })} />}
      </div>}
    </div>
    {width > 0 ? <div className="excel-scroll" ref={scroll} onScroll={onScroll}
      tabIndex={0} role="region" aria-label="工作表单元格" key={`${index}:${row}:${column}`}>
      <table aria-label={workbook.sheet}>
        <thead><tr><td />{visible.map(index => <th key={index} scope="col">{columnName(index)}</th>)}</tr></thead>
        <tbody>{rows.slice(row, row + visibleRows).map((cells, index) => <tr key={index}>
          <th scope="row">{row + index + 1}</th>
          {visible.map(column => {
            const text = workbookCell(cells[column]);
            return <td key={column} title={text} data-number={typeof cells[column] === 'number' || undefined}>{text}</td>;
          })}
        </tr>)}</tbody>
      </table>
    </div> : <p role="status">此工作表为空。</p>}
  </div>;
}

export default memo(function ExcelPreview({ data, view, update, scroll, onScroll, onReady }) {
  const result = useOfficeDocument(ExcelWorker, data, smallWorkbooks);
  if (!result || result.error) return <OfficeStatus result={result} />;
  return <ExcelWorkbook sheets={result.sheets} view={view} update={update} scroll={scroll} onScroll={onScroll} onReady={onReady} />;
});
