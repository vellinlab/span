import { memo, use, useMemo } from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import { toJsxRuntime } from 'hast-util-to-jsx-runtime';
import { createLowlight } from 'lowlight';

const syntax = createLowlight();
const grammars = {
  bash: () => import('highlight.js/lib/languages/bash'),
  c: () => import('highlight.js/lib/languages/c'),
  cmake: () => import('highlight.js/lib/languages/cmake'),
  cpp: () => import('highlight.js/lib/languages/cpp'),
  csharp: () => import('highlight.js/lib/languages/csharp'),
  css: () => import('highlight.js/lib/languages/css'),
  diff: () => import('highlight.js/lib/languages/diff'),
  dockerfile: () => import('highlight.js/lib/languages/dockerfile'),
  go: () => import('highlight.js/lib/languages/go'),
  graphql: () => import('highlight.js/lib/languages/graphql'),
  ini: () => import('highlight.js/lib/languages/ini'),
  java: () => import('highlight.js/lib/languages/java'),
  javascript: () => import('highlight.js/lib/languages/javascript'),
  json: () => import('highlight.js/lib/languages/json'),
  kotlin: () => import('highlight.js/lib/languages/kotlin'),
  lua: () => import('highlight.js/lib/languages/lua'),
  makefile: () => import('highlight.js/lib/languages/makefile'),
  php: () => import('highlight.js/lib/languages/php'),
  powershell: () => import('highlight.js/lib/languages/powershell'),
  python: () => import('highlight.js/lib/languages/python'),
  r: () => import('highlight.js/lib/languages/r'),
  ruby: () => import('highlight.js/lib/languages/ruby'),
  rust: () => import('highlight.js/lib/languages/rust'),
  scss: () => import('highlight.js/lib/languages/scss'),
  sql: () => import('highlight.js/lib/languages/sql'),
  swift: () => import('highlight.js/lib/languages/swift'),
  typescript: () => import('highlight.js/lib/languages/typescript'),
  xml: () => import('highlight.js/lib/languages/xml'),
  yaml: () => import('highlight.js/lib/languages/yaml'),
};
const webGrammars = ['javascript', 'xml', 'css', 'graphql'];
const relatedGrammars = {
  dockerfile: ['dockerfile', 'bash'],
  javascript: webGrammars,
  toml: ['ini'],
  typescript: ['typescript', ...webGrammars],
  xml: webGrammars,
  yaml: ['yaml', 'ruby'],
};
const grammarRequests = new Map();

function loadSyntax(language) {
  if (!grammarRequests.has(language)) {
    const names = relatedGrammars[language] ?? [language];
    const request = Promise.all(names.map(async name => {
      if (syntax.registered(name)) return;
      const { default: grammar } = await grammars[name]();
      // Another preview can finish loading the same embedded language first.
      if (!syntax.registered(name)) syntax.register(name, grammar);
    })).then(() => syntax.registered(language), () => false);
    grammarRequests.set(language, request);
  }
  return grammarRequests.get(language);
}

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

export default memo(function CodeFile({ language, text, wrap, onReady }) {
  const ready = use(loadSyntax(language));
  const tree = useMemo(() => ready && syntax.highlight(language, text), [language, text, ready]);
  // The reading callback can change when the same code is parked or restored.
  const { content, style } = useMemo(() => layoutCode(tree, text, wrap), [tree, text, wrap]);
  return <pre ref={onReady} className="code-file" data-wrap={wrap ? '' : undefined} style={style}>{content}</pre>;
});
