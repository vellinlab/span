import { memo, use, useMemo } from 'react';
import { toJsxRuntime } from 'hast-util-to-jsx-runtime';
import { CodeLayout } from './code-layout.jsx';
import { highlightCode, loadSyntax } from './code-syntax.js';

export default memo(function CodeFile({ language, text, wrap, onReady }) {
  const ready = use(loadSyntax(language));
  const tokens = useMemo(() => ready ? { tree: highlightCode(language, text), convert: toJsxRuntime } : null,
    [language, text, ready]);
  return <CodeLayout tokens={tokens} text={text} wrap={wrap} onReady={onReady} />;
});
