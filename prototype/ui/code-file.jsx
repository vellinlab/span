import { memo, useMemo } from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import { toJsxRuntime } from 'hast-util-to-jsx-runtime';
import { common, createLowlight } from 'lowlight';
import cmake from 'highlight.js/lib/languages/cmake';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import powershell from 'highlight.js/lib/languages/powershell';

const syntax = createLowlight({ ...common, cmake, dockerfile, powershell });
const tabSize = 4;
const maxContinuationColumns = 12;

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
      const parts = node.value.split(/(\r\n?|\n)/);
      for (let index = 0; index < parts.length; index += 2) {
        if (parts[index]) current.children.push({ ...node, value: parts[index] });
        if (parts[index + 1]) nextLine(parts[index + 1]);
      }
    } else {
      for (const line of splitSourceLines(node.children)) {
        if (line.children.length) current.children.push({ ...node, children: line.children });
        if (line.ending) nextLine(line.ending);
      }
    }
  }
  return lines;
}

const renderTokens = tree => toJsxRuntime(tree, { Fragment, jsx, jsxs });

export default memo(function CodeFile({ language, text, wrap, onReady }) {
  const tree = useMemo(() => syntax.registered(language) && syntax.highlight(language, text), [language, text]);
  const sourceLines = text.split(/\r\n?|\n/);
  if (wrap) {
    const rows = splitSourceLines(tree ? tree.children : [{ type: 'text', value: text }]);
    if (rows.length > 1 && !rows.at(-1).children.length) rows.pop();
    return <pre ref={onReady} className="code-file" data-wrap style={{ tabSize, '--line-number-width': `${String(rows.length).length}ch` }}>
      <code>{rows.map(({ children, ending }, index) => <Fragment key={index}>
        <span className="code-line" data-line={index + 1}
          style={{ '--continuation-indent': `${indentationColumns(sourceLines[index] ?? '')}ch` }}>
          <span>{renderTokens({ type: 'root', children })}</span>
        </span>{ending}
      </Fragment>)}</code>
    </pre>;
  }
  const lines = sourceLines.length - Number(/[\r\n]$/.test(text));
  const numbers = Array.from({ length: Math.max(1, lines) }, (_, index) => index + 1).join('\n');
  return <pre ref={onReady} className="code-file" style={{ tabSize }}>
    <span className="code-line-numbers" aria-hidden="true" data-line-numbers={numbers} />
    <code>{tree ? renderTokens(tree) : text}</code>
  </pre>;
});
