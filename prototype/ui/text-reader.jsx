import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { AlertCircle, Check, Copy } from 'lucide-react';
import { indexOutput, indexText, LINES_PER_PAGE, readOutputRange, readTextPage, textPageLine } from './text-pages.js';

const LINE_HEIGHT = 18;
const OVERSCAN = 8;
const RESERVE = 3;
const FIRST_PAGE = [{ start: 0 }];

export function readTextPosition(viewport) {
  if (!viewport) return;
  const { scrollTop: top, scrollLeft: left, scrollHeight, clientHeight } = viewport;
  return { page: Number(viewport.dataset.page), top, left,
    atEnd: top > 0 && scrollHeight - clientHeight - top <= 1 };
}

export function rememberReaderPosition(positions, key, position, limit = 64) {
  positions.delete(key);
  if (!position) return;
  positions.set(key, position);
  if (positions.size > limit) positions.delete(positions.keys().next().value);
}

function updateDiffScrollBoundary(viewport) {
  viewport.toggleAttribute('data-scrollable-y', viewport.scrollHeight > viewport.clientHeight);
}

function covers(band, first, end, reserve = 0) {
  return (band.start === 0 || band.start + reserve <= first) && end <= band.end - reserve;
}

function TextViewport({ data, text, kind, label, position, page, scroll }) {
  const initialPosition = useRef(position);
  const [band, setBand] = useState({ start: 0, end: 0 });
  const rendered = useRef(band);
  const lineCount = data?.starts.length ?? 0;
  const height = lineCount * LINE_HEIGHT;
  const paged = Boolean(data);

  useLayoutEffect(() => {
    const saved = initialPosition.current;
    if (saved) scroll.current.scrollTo({
      left: saved.left, top: saved.atEnd ? scroll.current.scrollHeight : saved.top,
    });
  }, [scroll]);
  useLayoutEffect(() => { rendered.current = band; }, [band]);
  useLayoutEffect(() => {
    if (!paged) return;
    const viewport = scroll.current;
    let viewportHeight = viewport.clientHeight;
    let requested = rendered.current;
    function update(allowSync = false) {
      const top = Math.max(0, viewport.scrollTop);
      const first = Math.floor(top / LINE_HEIGHT);
      const end = Math.ceil((top + viewportHeight) / LINE_HEIGHT);
      const buffered = covers(requested, first, end, RESERVE);
      const uncovered = allowSync && !covers(rendered.current, first, end);
      if (buffered && !uncovered) return;
      const next = buffered ? requested : { start: Math.max(0, first - OVERSCAN), end: end + OVERSCAN };
      requested = next;
      // A scrollbar or keyboard jump can reach rows outside the buffered range in one event.
      if (uncovered) flushSync(() => setBand(next));
      else setBand(next);
    }
    const onScroll = () => update(true);
    const resize = new ResizeObserver(() => {
      const nextHeight = viewport.clientHeight;
      if (nextHeight < viewportHeight) {
        const previousEnd = viewport.scrollHeight - viewportHeight;
        if (previousEnd > 0 && viewport.scrollTop >= previousEnd - 1) viewport.scrollTop = viewport.scrollHeight;
      }
      viewportHeight = nextHeight;
      if (kind === 'diff') updateDiffScrollBoundary(viewport);
      update(true);
    });
    update();
    viewport.addEventListener('scroll', onScroll, { passive: true });
    resize.observe(viewport);
    return () => {
      viewport.removeEventListener('scroll', onScroll);
      resize.disconnect();
    };
  }, [kind, paged, scroll]);
  useLayoutEffect(() => {
    if (kind === 'diff') updateDiffScrollBoundary(scroll.current);
  }, [height, kind, scroll]);

  const lines = [];
  for (let index = band.start; index < Math.min(band.end, lineCount); index++) {
    lines.push(<span key={index} className={`text-line ${kind}-line`}
      data-tone={data.tones?.[index]} style={{ top: index * LINE_HEIGHT }}>{textPageLine(data, index)}{'\n'}</span>);
  }
  return <pre ref={scroll} className={`${data ? 'text-scroll ' : ''}${kind}-scroll`} tabIndex={0} aria-label={label} data-page={page}
    style={{ '--text-line-height': `${LINE_HEIGHT}px` }}>
    {data ? <code className="text-rail" style={{ height, minWidth: `max(100%, ${data.columns}ch)` }}>
      {lines}
    </code> : text}
  </pre>;
}

export function TextReader({ text, output, plain = false, kind, label, pagesLabel, position, scroll, updateContext, classify }) {
  const [view, setView] = useState(position ?? { page: 0 });
  const previous = useRef({});
  const index = useMemo(() => {
    if (plain) return;
    const last = previous.current.index;
    return output ? indexOutput(output, last) : indexText(text, updateContext, last?.output ? undefined : last);
  }, [plain, text, output, updateContext]);
  const pages = index?.pages ?? FIRST_PAGE;
  const current = Math.min(view.page, pages.length - 1);
  const page = pages[current];
  const context = page.context;
  const start = page.start;
  const end = pages[current + 1]?.start ?? text.length;
  const pageText = useMemo(() => {
    if (!index?.output) return text.slice(start, end);
    const last = previous.current;
    if (last.index?.revision === index.revision && last.start === start && last.end <= end && last.data) {
      // Earlier pages stay unchanged. On the live page only materialize the newly received range.
      return last.data.text + readOutputRange(output, last.end, end);
    }
    return readOutputRange(output, start, end);
  }, [text, start, end, index, output]);
  const data = useMemo(() => plain ? null : readTextPage(pageText, context, updateContext, classify, previous.current.data),
    [plain, pageText, context, updateContext, classify]);
  useLayoutEffect(() => {
    previous.current = { index, data, start, end };
    if (view.page !== current) setView({ page: current });
  }, [index, data, start, end, view.page, current]);
  return <>
    <TextViewport key={current} data={data} text={pageText} kind={kind} label={label} position={view.page === current ? view : null}
      page={current} scroll={scroll} />
    {pages.length > 1 && <nav className="text-pages" aria-label={pagesLabel}>
      <span className="text-page-lines">{current * LINES_PER_PAGE + 1}–{current * LINES_PER_PAGE + data.starts.length} 行</span>
      <button type="button" aria-disabled={!current} onClick={() => { if (current) setView({ page: current - 1 }); }}>上一段</button>
      <span aria-live="polite">{current + 1} / {pages.length}</span>
      <button type="button" aria-disabled={current === pages.length - 1}
        onClick={() => { if (current < pages.length - 1) setView({ page: current + 1 }); }}>下一段</button>
    </nav>}
  </>;
}

export function CopyTextButton({ text, label, copiedLabel, actionText, className = 'icon-button' }) {
  const [copy, setCopy] = useState('');
  const Icon = copy === copiedLabel ? Check : copy ? AlertCircle : Copy;
  return <button className={className} type="button" aria-label={label} title={copy || label} onClick={async () => {
    try {
      await window.span.copyText(text);
      setCopy(copiedLabel);
    } catch {
      setCopy('复制失败');
    }
  }}><Icon size={14} aria-hidden="true" />{actionText && <span aria-live="polite">{copy || actionText}</span>}</button>;
}
