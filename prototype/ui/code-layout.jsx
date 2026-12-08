import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import { syntaxHighlights } from './code-syntax-ranges.js';
import { previewScrollViewport } from './preview-scroll.js';

const tabSize = 4;
const maxContinuationColumns = 12;
const lineEnding = /(\r\n?|\n)/;

function indentationColumns(line) {
  let columns = 0;
  for (const character of line) {
    if (character === ' ') columns++;
    else if (character === '\t') columns += tabSize - columns % tabSize;
    else break;
    if (columns >= maxContinuationColumns) return maxContinuationColumns;
  }
  return columns;
}

function splitSourceLines(nodes) {
  const lines = [{ children: [], ending: '' }];
  let current = lines[0];
  function nextLine(ending) {
    current.ending = ending;
    current = { children: [], ending: '' };
    lines.push(current);
  }
  for (const node of nodes) {
    if (node.type === 'text') {
      if (!lineEnding.test(node.value)) {
        if (node.value) current.children.push(node);
        continue;
      }
      const parts = node.value.split(lineEnding);
      for (let index = 0; index < parts.length; index += 2) {
        if (parts[index]) current.children.push({ ...node, value: parts[index] });
        if (parts[index + 1]) nextLine(parts[index + 1]);
      }
    } else {
      // Most syntax tokens occupy one line. Keep their existing text and span.
      const child = node.children[0];
      if (node.children.length === 1 && child.type === 'text' && !lineEnding.test(child.value)) {
        if (child.value) current.children.push(node);
        continue;
      }
      for (const line of splitSourceLines(node.children)) {
        if (line.children.length) current.children.push({ ...node, children: line.children });
        if (line.ending) nextLine(line.ending);
      }
    }
  }
  return lines;
}

const renderTokens = (convert, children) => convert({ type: 'root', children }, { Fragment, jsx, jsxs });

function layoutCode(tokens, text, wrap) {
  const sourceLines = text.split(/\r\n?|\n/);
  if (wrap) {
    const rows = splitSourceLines(tokens ? tokens.tree.children : [{ type: 'text', value: text }]);
    if (rows.length > 1 && !rows.at(-1).children.length) rows.pop();
    return {
      style: { tabSize, '--line-number-width': `${String(rows.length).length}ch` },
      content: <code>{rows.map(({ children, ending }, index) => <Fragment key={index}>
        <span className="code-line" data-line={index + 1}
          style={{ '--continuation-indent': `${indentationColumns(sourceLines[index] ?? '')}ch` }}>
          <span>{tokens ? renderTokens(tokens.convert, children) : children[0]?.value}</span>
        </span>{ending}
      </Fragment>)}</code>,
    };
  }
  const lines = sourceLines.length - Number(/[\r\n]$/.test(text));
  const numbers = Array.from({ length: Math.max(1, lines) }, (_, index) => index + 1).join('\n');
  return {
    style: { tabSize },
    content: <>
      <span className="code-line-numbers" aria-hidden="true" data-line-numbers={numbers} />
      <code>{tokens ? renderTokens(tokens.convert, tokens.tree.children) : text}</code>
    </>,
  };
}

export function CodeLayout({ tokens, text, wrap, onReady }) {
  // The reading callback can change when the same code is parked or restored.
  const { content, style } = useMemo(() => layoutCode(tokens, text, wrap), [tokens, text, wrap]);
  return <pre ref={onReady} className="code-file" data-wrap={wrap ? '' : undefined} style={style}>{content}</pre>;
}

function registerRanges(view, append) {
  const { CSS, Highlight, StaticRange } = view;
  const grouped = syntaxHighlights.map(() => []);
  append((color, node, start, end) => grouped[color].push(new StaticRange({
    startContainer: node, endContainer: node, startOffset: start, endOffset: end,
  })));
  const installed = [];
  grouped.forEach((batch, color) => {
    if (!batch.length) return;
    const name = syntaxHighlights[color];
    let highlight = CSS.highlights.get(name);
    if (!highlight) {
      highlight = new Highlight(...batch);
      CSS.highlights.set(name, highlight);
    } else {
      for (const range of batch) highlight.add(range);
    }
    installed.push({ name, highlight, batch });
  });
  return () => {
    for (const { name, highlight, batch } of installed) {
      if (CSS.highlights.get(name) !== highlight) continue;
      if (highlight.size === batch.length) {
        CSS.highlights.delete(name);
      } else {
        for (const range of batch) highlight.delete(range);
      }
    }
  };
}

function firstAfter(length, before) {
  let first = 0;
  let last = length;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    if (before(middle)) first = middle + 1;
    else last = middle;
  }
  return first;
}

function lineOffsets(text, endings = /\r\n?|\n/g) {
  const position = [0];
  for (const ending of text.matchAll(endings)) position.push(ending.index + ending[0].length);
  return position;
}

const overscan = 240;
const margin = 48;

function observeHighlightViewport(reader, paint) {
  let frame = 0;
  let scrollEvent;
  const update = event => paint(reader.clientHeight
    ? (event ? previewScrollViewport(event) : reader.getBoundingClientRect()) : null);
  const schedule = event => {
    scrollEvent = event;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const pending = scrollEvent;
      scrollEvent = undefined;
      update(pending);
    });
  };
  update();
  const resize = new ResizeObserver(() => update());
  resize.observe(reader);
  reader.addEventListener('scroll', schedule, { passive: true });
  return () => {
    resize.disconnect();
    reader.removeEventListener('scroll', schedule);
    cancelAnimationFrame(frame);
  };
}

function paintWrappedRanges(pre, code, ranges, text) {
  const view = pre.ownerDocument.defaultView;
  const rows = code.children;
  const position = lineOffsets(text);
  let first = -1;
  let last = -1;
  let clear;

  const stop = observeHighlightViewport(pre.parentElement, viewport => {
    if (!viewport) {
      clear?.();
      clear = undefined;
      first = last = -1;
      return;
    }
    if (first >= 0 &&
      (first === 0 || rows[first - 1].getBoundingClientRect().bottom <= viewport.top - margin) &&
      (last === rows.length || rows[last].getBoundingClientRect().top >= viewport.bottom + margin)) return;
    first = firstAfter(rows.length, index => rows[index].getBoundingClientRect().bottom <= viewport.top - overscan);
    last = firstAfter(rows.length, index => rows[index].getBoundingClientRect().top < viewport.bottom + overscan);
    clear?.();
    clear = registerRanges(view, add => {
      let token = firstAfter(ranges.length / 3, index => ranges[index * 3 + 1] <= position[first]) * 3;
      for (let index = first; index < last && token < ranges.length; index++) {
        const node = rows[index].firstElementChild.firstChild;
        if (!node?.length) continue;
        const startOffset = position[index];
        const endOffset = startOffset + node.length;
        while (token < ranges.length && ranges[token] < endOffset) {
          const start = Math.max(0, ranges[token] - startOffset);
          const end = Math.min(node.length, ranges[token + 1] - startOffset);
          if (end > start) add(ranges[token + 2], node, start, end);
          if (ranges[token + 1] > endOffset) break;
          token += 3;
        }
      }
    });
  });
  return () => {
    stop();
    clear?.();
  };
}

function paintUnwrappedRanges(pre, code, ranges, text) {
  const view = pre.ownerDocument.defaultView;
  // Chromium lays out lone carriage returns inside the same preformatted line.
  const position = lineOffsets(text, /\n/g);
  const node = code.firstChild;
  const height = parseFloat(view.getComputedStyle(pre).lineHeight);
  const boundedLine = line => Math.max(0, Math.min(position.length, line));
  let first = -1;
  let last = -1;
  let clear;

  const stop = observeHighlightViewport(pre.parentElement, viewport => {
    if (!viewport) {
      clear?.();
      clear = undefined;
      first = last = -1;
      return;
    }
    const top = code.getBoundingClientRect().top;
    const upper = viewport.top - top;
    const lower = viewport.bottom - top;
    if (first >= 0 && first <= boundedLine(Math.floor((upper - margin) / height))
      && last >= boundedLine(Math.ceil((lower + margin) / height))) return;
    first = boundedLine(Math.floor((upper - overscan) / height));
    last = boundedLine(Math.ceil((lower + overscan) / height));
    const start = position[first] ?? text.length;
    const end = position[last] ?? text.length;
    clear?.();
    clear = registerRanges(view, add => {
      let index = firstAfter(ranges.length / 3, token => ranges[token * 3 + 1] <= start) * 3;
      for (; index < ranges.length && ranges[index] < end; index += 3) {
        add(ranges[index + 2], node, Math.max(start, ranges[index]), Math.min(end, ranges[index + 1]));
      }
    });
  });
  return () => {
    stop();
    clear?.();
  };
}

function paintRanges(pre, ranges, text, wrap) {
  const code = pre.querySelector(':scope > code');
  const paint = wrap ? paintWrappedRanges : paintUnwrappedRanges;
  const clear = paint(pre, code, ranges, text);
  pre.setAttribute('data-syntax-highlighted', '');
  return () => {
    pre.removeAttribute('data-syntax-highlighted');
    clear();
  };
}

export function BackgroundCodeFile({ language, text, wrap, onReady }) {
  const element = useRef(null);
  const [result, setResult] = useState(null);
  const ranges = result?.language === language && result.text === text ? result.ranges : null;
  const mount = useCallback(node => {
    element.current = node;
    onReady?.(node);
  }, [onReady]);
  useLayoutEffect(() => {
    if (ranges) return paintRanges(element.current, ranges, text, wrap);
  }, [ranges, text, wrap]);
  useEffect(() => {
    let worker;
    let closed = false;
    let timer;
    function stopWorker() {
      clearTimeout(timer);
      if (!worker) return;
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
      worker = undefined;
    }
    void import('./code-syntax-worker.js?worker&inline').then(({ default: SyntaxWorker }) => {
      if (closed) return;
      worker = new SyntaxWorker();
      worker.onmessage = ({ data }) => {
        stopWorker();
        if (!closed && data) setResult({ language, text, ranges: data });
      };
      worker.onerror = stopWorker;
      timer = setTimeout(stopWorker, 10_000);
      worker.postMessage({ language, text });
    }).catch(stopWorker);
    return () => {
      closed = true;
      stopWorker();
    };
  }, [language, text]);
  return <CodeLayout text={text} wrap={wrap} onReady={mount} />;
}
