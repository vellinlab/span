import { memo } from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import { toJsxRuntime } from 'hast-util-to-jsx-runtime';
import { common, createLowlight } from 'lowlight';
import cmake from 'highlight.js/lib/languages/cmake';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import powershell from 'highlight.js/lib/languages/powershell';

const syntax = createLowlight({ ...common, cmake, dockerfile, powershell });

export default memo(function CodeFile({ language, text }) {
  const tree = syntax.registered(language) && syntax.highlight(language, text);
  const lines = text.split(/\r\n?|\n/).length - Number(/[\r\n]$/.test(text));
  const numbers = Array.from({ length: Math.max(1, lines) }, (_, index) => index + 1).join('\n');
  return <pre className="code-file">
    <span className="code-line-numbers" aria-hidden="true" data-line-numbers={numbers} />
    <code>{tree ? toJsxRuntime(tree, { Fragment, jsx, jsxs }) : text}</code>
  </pre>;
});
