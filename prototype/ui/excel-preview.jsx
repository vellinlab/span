import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { worksheetPageColumns, worksheetPageRows } from './excel-page.js';
import ExcelWorker from './excel-worker.js?worker&inline';
import { OfficeStatus } from './office-preview.jsx';

function useWorksheet(data, sheet, row, column) {
  const worker = useRef(null);
  const latest = useRef(0);
  const [result, setResult] = useState(null);

  useEffect(() => {
    let parser;
    let timeout;
    function fail(error) {
      clearTimeout(timeout);
      parser?.terminate();
      worker.current = null;
      setResult({ error });
    }
    try {
      parser = new ExcelWorker();
      worker.current = parser;
      parser.onmessage = ({ data: response }) => {
        if (worker.current !== parser || response.id !== latest.current) return;
        clearTimeout(timeout);
        if (response.error) fail(response.error);
        else setResult(response);
      };
      parser.onerror = () => {
        if (worker.current === parser) fail('无法解析此文档。');
      };
      const bytes = data.slice();
      parser.postMessage({ bytes }, [bytes.buffer]);
      timeout = setTimeout(() => fail('文档超出预览处理时间。'), 20_000);
    } catch {
      fail('无法启动文档预览。');
    }
    return () => {
      clearTimeout(timeout);
      parser?.terminate();
      worker.current = null;
    };
  }, [data]);

  useEffect(() => {
    worker.current?.postMessage({ id: ++latest.current, sheet, row, column });
  }, [data, sheet, row, column]);
  return result;
}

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

function ExcelWorkbook({ names, page, update, scroll, onScroll, onReady }) {
  useLayoutEffect(() => { onReady?.(); }, [onReady, page]);
  const { sheet, row, rowCount, column, columnCount, cells } = page;
  if (sheet < 0) return <p role="status">工作簿没有可显示的工作表。</p>;
  const name = names[sheet];
  const width = Math.min(worksheetPageColumns, columnCount - column);
  const visible = Array.from({ length: width }, (_, index) => column + index);
  return <div className="excel-preview">
    <div className="document-toolbar excel-toolbar">
      <select aria-label="工作表" title={name} value={sheet}
        onChange={event => update({ sheet: Number(event.target.value), row: 0, column: 0 })}>
        {names.map((name, index) => <option key={index} value={index}>{name}</option>)}
      </select>
      {(rowCount > worksheetPageRows || columnCount > worksheetPageColumns) && <div className="excel-pagination">
        {rowCount > worksheetPageRows && <GridNavigation label="行" range={`${row + 1}–${row + cells.length} 行`}
          offset={row} length={rowCount} step={worksheetPageRows} change={row => update({ row })} />}
        {columnCount > worksheetPageColumns && <GridNavigation label="列" range={`${columnName(column)}–${columnName(visible.at(-1))} 列`}
          offset={column} length={columnCount} step={worksheetPageColumns} change={column => update({ column })} />}
      </div>}
    </div>
    {width > 0 ? <div className="excel-scroll" ref={scroll} onScroll={onScroll}
      tabIndex={0} role="region" aria-label="工作表单元格" key={`${sheet}:${row}:${column}`}>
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
  const result = useWorksheet(data, view.sheet ?? 0, view.row ?? 0, view.column ?? 0);
  if (!result || result.error) return <OfficeStatus result={result} />;
  return <ExcelWorkbook names={result.names} page={result.page} update={update} scroll={scroll} onScroll={onScroll} onReady={onReady} />;
});
