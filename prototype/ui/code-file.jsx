import { memo, use, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import { toJsxRuntime } from 'hast-util-to-jsx-runtime';
import { highlightCode, loadSyntax } from './code-syntax.js';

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

const renderTokens = tree => toJsxRuntime(tree, { Fragment, jsx, jsxs });

function layoutCode(tree, text, wrap) {
  const sourceLines = text.split(/\r\n?|\n/);
  if (wrap) {
    const rows = splitSourceLines(tree ? tree.children : [{ type: 'text', value: text }]);
    if (rows.length > 1 && !rows.at(-1).children.length) rows.pop();
    return {
      style: { tabSize, '--line-number-width': `${String(rows.length).length}ch` },
      content: <code>{rows.map(({ children, ending }, index) => <Fragment key={index}>
        <span className="code-line" data-line={index + 1}
          style={{ '--continuation-indent': `${indentationColumns(sourceLines[index] ?? '')}ch` }}>
          <span>{renderTokens({ type: 'root', children })}</span>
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
      <code>{tree ? renderTokens(tree) : text}</code>
    </>,
  };
}

function CodeLayout({ tree, text, wrap, onReady }) {
  // The reading callback can change when the same code is parked or restored.
  const { content, style } = useMemo(() => layoutCode(tree, text, wrap), [tree, text, wrap]);
  return <pre ref={onReady} className="code-file" data-wrap={wrap ? '' : undefined} style={style}>{content}</pre>;
}

function InlineCode({ language, text, ...view }) {
  const ready = use(loadSyntax(language));
  const tree = useMemo(() => ready && highlightCode(language, text), [language, text, ready]);
  return <CodeLayout {...view} text={text} tree={tree} />;
}

function selectedCode(code, selection) {
  if (!selection || selection.isCollapsed) return false;
  for (let index = 0; index < selection.rangeCount; index++) {
    if (selection.getRangeAt(index).intersectsNode(code)) return true;
  }
  return false;
}

function BackgroundCode({ language, text, wrap, onReady }) {
  const element = useRef(null);
  const [result, setResult] = useState(null);
  const tree = result?.language === language && result.text === text ? result.tree : null;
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
      setResult({ language, text, tree: highlighted });
    }
    void import('./code-syntax-worker.js?worker&inline').then(({ default: SyntaxWorker }) => {
      if (closed) return;
      worker = new SyntaxWorker();
      worker.onmessage = ({ data }) => {
        stopWorker();
        if (closed || !data) return;
        highlighted = data;
        // Replacing the token spans would clear a selection made while the worker ran.
        document.addEventListener('selectionchange', apply);
        apply();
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
  return <CodeLayout tree={tree} text={text} wrap={wrap} onReady={mount} />;
}

export default memo(function CodeFile(props) {
  const View = props.text.length >= 24 * 1024 ? BackgroundCode : InlineCode;
  return <View {...props} />;
});
