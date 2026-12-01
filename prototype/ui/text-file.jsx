import { lazy, memo, Suspense } from 'react';

const CodeFile = lazy(() => import('./code-file.jsx'));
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

export const TextFile = memo(function TextFile({ path = '', text, wrap, onReady }) {
  const language = codeLanguage(path);
  const plain = <pre ref={onReady}>{text}</pre>;
  if (!language || text.length > 64 * 1024) return plain;
  return <Suspense fallback={plain}>
    <CodeFile language={language} text={text} wrap={wrap} onReady={onReady} />
  </Suspense>;
});
