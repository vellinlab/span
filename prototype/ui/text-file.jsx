import { lazy, memo, Suspense, useEffect, useState } from 'react';

const CodeFile = lazy(() => import('./code-file.jsx'));
const maxHighlightedText = 64 * 1024;
const largePreviewText = 16 * 1024;
const parkedPreviewDelayMs = 5000;
const languages = {
  bash: 'bash', c: 'c', cc: 'cpp', cmake: 'cmake', cpp: 'cpp', cs: 'csharp', css: 'css', cxx: 'cpp',
  diff: 'diff', go: 'go', h: 'c', hpp: 'cpp', htm: 'xml', html: 'xml', ini: 'ini', java: 'java',
  js: 'javascript', cjs: 'javascript', mjs: 'javascript', json: 'json', jsx: 'javascript', kt: 'kotlin',
  lua: 'lua', php: 'php', ps1: 'powershell', py: 'python', r: 'r', rb: 'ruby', rs: 'rust',
  scss: 'scss', sh: 'bash', sql: 'sql', swift: 'swift', toml: 'ini', ts: 'typescript', mts: 'typescript',
  cts: 'typescript', tsx: 'typescript', xml: 'xml', yaml: 'yaml', yml: 'yaml', zsh: 'bash',
  dockerfile: 'dockerfile', makefile: 'makefile',
};

export function codeLanguage(path) {
  const filename = path.split('/').at(-1).toLowerCase();
  const extension = filename.slice(filename.lastIndexOf('.') + 1);
  return Object.hasOwn(languages, extension) ? languages[extension] : undefined;
}

export const TextFile = memo(function TextFile({ path = '', text, wrap, onReady, parked, preserveSelection }) {
  const language = codeLanguage(path);
  const highlight = Boolean(language && text.length <= maxHighlightedText);
  const [released, setReleased] = useState(false);
  useEffect(() => {
    if (!parked && released) {
      // Let the preview and keyboard focus paint before rebuilding the highlighted lines.
      let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setReleased(false)); });
      return () => cancelAnimationFrame(frame);
    }
    if (!parked || released || preserveSelection || !highlight || text.length < largePreviewText) return;
    const timer = setTimeout(() => setReleased(true), parkedPreviewDelayMs);
    return () => clearTimeout(timer);
  }, [parked, released, preserveSelection, highlight, text]);

  if (released) return parked ? null : <p className="preview-resuming" role="status">正在恢复预览…</p>;
  const plain = <pre ref={onReady}>{text}</pre>;
  if (!highlight) return plain;
  return <Suspense fallback={plain}>
    <CodeFile language={language} text={text} wrap={wrap} onReady={onReady} />
  </Suspense>;
});
