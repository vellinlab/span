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
  return <pre className="code-file"><code>{tree ? toJsxRuntime(tree, { Fragment, jsx, jsxs }) : text}</code></pre>;
});
