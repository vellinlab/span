import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import { syntaxHighlights } from './code-syntax-ranges.js';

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

function paintRanges(pre, ranges) {
  const document = pre.ownerDocument;
  const { CSS, Highlight, NodeFilter, StaticRange } = document.defaultView;
  const walker = document.createTreeWalker(pre.querySelector(':scope > code'), NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  let offset = 0;
  function reach(position) {
    while (node && position > offset + node.length) {
      offset += node.length;
      node = walker.nextNode();
    }
  }
  const grouped = syntaxHighlights.map(() => []);
  for (let index = 0; index < ranges.length; index += 3) {
    const start = ranges[index];
    const end = ranges[index + 1];
    reach(start);
    const startContainer = node;
    const startOffset = start - offset;
    reach(end);
    if (!node) return;
    grouped[ranges[index + 2]].push(new StaticRange({
      startContainer, startOffset, endContainer: node, endOffset: end - offset,
    }));
  }
  const installed = [];
  grouped.forEach((batch, color) => {
    if (!batch.length) return;
    const name = syntaxHighlights[color];
    let highlight = CSS.highlights.get(name);
    if (!highlight) {
      highlight = new Highlight();
      CSS.highlights.set(name, highlight);
    }
    for (const range of batch) highlight.add(range);
    installed.push({ name, highlight, batch });
  });
  pre.setAttribute('data-syntax-highlighted', '');
  return () => {
    pre.removeAttribute('data-syntax-highlighted');
    for (const { name, highlight, batch } of installed) {
      for (const range of batch) highlight.delete(range);
      if (!highlight.size && CSS.highlights.get(name) === highlight) CSS.highlights.delete(name);
    }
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
    if (ranges) return paintRanges(element.current, ranges);
  }, [ranges, wrap]);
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
