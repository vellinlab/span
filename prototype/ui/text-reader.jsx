import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { observeElementRect, useVirtualizer } from '@tanstack/react-virtual';
import { AlertCircle, Check, Copy } from 'lucide-react';
import { indexOutput, indexText, LINES_PER_PAGE, readOutputRange, readTextPage, textPageLine } from './text-pages.js';

const LINE_HEIGHT = 18;
const estimateLine = () => LINE_HEIGHT;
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

function observeTextRect(instance, notify) {
  const viewport = instance.scrollElement;
  const diff = viewport.classList.contains('diff-scroll');
  let previousHeight = viewport.clientHeight;
  return observeElementRect(instance, rect => {
    const height = viewport.clientHeight;
    if (height < previousHeight) {
      const previousEnd = viewport.scrollHeight - previousHeight;
      if (previousEnd > 0 && viewport.scrollTop >= previousEnd - 1) {
        viewport.scrollTop = viewport.scrollHeight;
      }
    }
    previousHeight = height;
    if (diff) updateDiffScrollBoundary(viewport);
    notify(rect);
  });
}

const TextViewport = memo(function TextViewport({ data, text, kind, label, position, page, scroll }) {
  const initialPosition = useRef(position);
  const mounted = useRef(false);
  const virtual = useVirtualizer({ count: data?.starts.length ?? 0, getScrollElement: () => scroll.current,
    enabled: Boolean(data), estimateSize: estimateLine, overscan: 8,
    observeElementRect: observeTextRect,
    // During a page change the shared ref can still point to the previous viewport.
    initialOffset: () => initialPosition.current?.top ?? (mounted.current ? scroll.current?.scrollTop ?? 0 : 0) });
  const height = data ? virtual.getTotalSize() : 0;

  useLayoutEffect(() => {
    mounted.current = true;
    const saved = initialPosition.current;
    if (saved) scroll.current.scrollTo({
      left: saved.left, top: saved.atEnd ? scroll.current.scrollHeight : saved.top,
    });
  }, [scroll]);
  useLayoutEffect(() => {
    if (kind === 'diff') updateDiffScrollBoundary(scroll.current);
  }, [height, kind, scroll]);

  return <pre ref={scroll} className={`${data ? 'text-scroll ' : ''}${kind}-scroll`} tabIndex={0} aria-label={label} data-page={page}
    style={{ '--text-line-height': `${LINE_HEIGHT}px` }}>
    {data ? <code className="text-rail" style={{ height, minWidth: `max(100%, ${data.columns}ch)` }}>
      {virtual.getVirtualItems().map(({ key, index, start }) => <span key={key} className={`text-line ${kind}-line`}
        data-tone={data.tones?.[index]} style={{ top: start }}>{textPageLine(data, index)}{'\n'}</span>)}
    </code> : text}
  </pre>;
});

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
