import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';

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

function selectedCode(code, selection) {
  if (!selection || selection.isCollapsed) return false;
  for (let index = 0; index < selection.rangeCount; index++) {
    if (selection.getRangeAt(index).intersectsNode(code)) return true;
  }
  return false;
}

export function BackgroundCodeFile({ language, text, wrap, onReady }) {
  const element = useRef(null);
  const [result, setResult] = useState(null);
  const tokens = result?.language === language && result.text === text ? result.tokens : null;
  const mount = useCallback(node => {
    element.current = node;
    onReady?.(node);
  }, [onReady]);
  useEffect(() => {
    const code = element.current;
    const document = code.ownerDocument;
    let worker;
    let closed = false;
    let timer;
    let highlighted;
    function stopWorker() {
      clearTimeout(timer);
      if (!worker) return;
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
      worker = undefined;
    }
    function apply() {
      if (closed || element.current !== code || selectedCode(code, document.getSelection())) return;
      document.removeEventListener('selectionchange', apply);
      setResult({ language, text, tokens: highlighted });
    }
    // Load syntax processing alongside the readable preview, independent of the short-file code chunk.
    const rendering = import('hast-util-to-jsx-runtime').catch(() => null);
    void import('./code-syntax-worker.js?worker&inline').then(({ default: SyntaxWorker }) => {
      if (closed) return;
      worker = new SyntaxWorker();
      worker.onmessage = ({ data }) => {
        stopWorker();
        if (closed || !data) return;
        void rendering.then(renderer => {
          if (closed || !renderer) return;
          highlighted = { tree: data, convert: renderer.toJsxRuntime };
          // Replacing the token spans would clear a selection made while the worker ran.
          document.addEventListener('selectionchange', apply);
          apply();
        });
      };
      worker.onerror = stopWorker;
      timer = setTimeout(stopWorker, 10_000);
      worker.postMessage({ language, text });
    }).catch(stopWorker);
    return () => {
      closed = true;
      stopWorker();
      document.removeEventListener('selectionchange', apply);
    };
  }, [language, text]);
  return <CodeLayout tokens={tokens} text={text} wrap={wrap} onReady={mount} />;
}
