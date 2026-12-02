import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import DOMPurify from 'dompurify';
import OfficeWorker from './office-worker.js?worker&inline';

function WordDocument({ html, onReady }) {
  const article = useRef(null);
  useEffect(() => {
    const target = article.current;
    const fragment = DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: ['p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'u', 's', 'sup', 'sub',
        'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'img', 'hr'],
      ALLOWED_ATTR: ['alt', 'src', 'rowspan', 'colspan'],
      ALLOWED_URI_REGEXP: /^data:image\/(?:png|jpeg|gif|webp);base64,/i,
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
    });
    for (const table of fragment.querySelectorAll('table')) {
      const scroll = document.createElement('div');
      scroll.className = 'table-scroll';
      table.before(scroll);
      scroll.append(table);
    }
    const urls = [];
    for (const image of fragment.querySelectorAll('img')) {
      const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([a-z0-9+/=]+)$/i.exec(image.getAttribute('src') ?? '');
      if (!match) image.remove();
      else {
        const url = URL.createObjectURL(new Blob([Uint8Array.fromBase64(match[2])], { type: match[1] }));
        urls.push(url);
        image.src = url;
      }
    }
    target.replaceChildren(fragment);
    onReady?.();
    return () => {
      target.replaceChildren();
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, [html, onReady]);
  return <article className="prose word-preview" aria-label="Word 文档内容" ref={article} />;
}

const visibleRows = 50;
const visibleColumns = 16;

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

export default memo(function OfficePreview({ kind, data, view, update, scroll, onScroll, onReady }) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    let worker;
    let timer;
    function finish(value) {
      clearTimeout(timer);
      worker?.terminate();
      setResult(value);
    }
    try {
      worker = new OfficeWorker();
      worker.onmessage = event => finish(event.data);
      worker.onerror = () => finish({ error: '无法解析此文档。' });
      const bytes = data.slice();
      worker.postMessage({ kind, bytes }, [bytes.buffer]);
      timer = setTimeout(() => finish({ error: '文档超出预览处理时间。' }), 20_000);
    } catch {
      finish({ error: '无法启动文档预览。' });
    }
    return () => {
      clearTimeout(timer);
      worker?.terminate();
    };
  }, [kind, data]);
  if (!result) return <p role="status">正在解析文档…</p>;
  if (result.error) return <p role="alert">无法预览此文件。{result.error}</p>;
  return kind === 'docx' ? <WordDocument html={result.html} onReady={onReady} />
    : <ExcelWorkbook sheets={result.sheets} view={view} update={update} scroll={scroll} onScroll={onScroll} onReady={onReady} />;
});
