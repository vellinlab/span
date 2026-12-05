import { lazy, memo, Suspense } from 'react';
import { WrapText } from 'lucide-react';

const CodeFile = lazy(() => import('./code-file.jsx'));
const maxHighlightedText = 64 * 1024;
const scrollPositions = new WeakMap();
const languages = {
  bash: 'bash', c: 'c', cc: 'cpp', cmake: 'cmake', cpp: 'cpp', cs: 'csharp', css: 'css', cxx: 'cpp',
  diff: 'diff', go: 'go', h: 'c', hpp: 'cpp', htm: 'xml', html: 'xml', ini: 'ini', java: 'java',
  js: 'javascript', cjs: 'javascript', mjs: 'javascript', json: 'json', jsx: 'javascript', kt: 'kotlin',
  lua: 'lua', php: 'php', ps1: 'powershell', py: 'python', r: 'r', rb: 'ruby', rs: 'rust',
  scss: 'scss', sh: 'bash', sql: 'sql', swift: 'swift', toml: 'ini', ts: 'typescript', mts: 'typescript',
  cts: 'typescript', tsx: 'typescript', xml: 'xml', yaml: 'yaml', yml: 'yaml', zsh: 'bash',
  dockerfile: 'dockerfile', makefile: 'makefile',
};

function fittedPdfHeight(reader) {
  return reader.matches('.pdf-page[data-fit="width"]')
    ? reader.querySelector('.pdf-paper > canvas')?.getBoundingClientRect().height : undefined;
}

export function previewPosition(reader) {
  const { scrollTop: top, scrollLeft: left } = reader;
  const position = { top, left };
  if (!top) return position;
  const pdfHeight = fittedPdfHeight(reader);
  if (pdfHeight) return { ...position, pdfHeight };
  const viewportTop = reader.getBoundingClientRect().top;
  const code = reader.querySelector(':scope > .code-file > code');
  const wrap = code?.parentElement.hasAttribute('data-wrap');
  const width = reader.clientWidth;
  if (code && !wrap) {
    const lineHeight = parseFloat(getComputedStyle(code).lineHeight);
    const firstLine = code.getBoundingClientRect().top;
    const index = Math.max(0, Math.floor((viewportTop - firstLine) / lineHeight));
    position.anchor = { index, offset: firstLine + index * lineHeight - viewportTop, width, wrap };
    return position;
  }
  const blocks = (code ?? reader.querySelector(':scope > .prose'))?.children;
  if (!blocks?.length) return position;
  let start = 0;
  let end = blocks.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (blocks[middle].getBoundingClientRect().bottom <= viewportTop) start = middle + 1;
    else end = middle;
  }
  const block = blocks[start];
  if (block) position.anchor = { index: start, offset: block.getBoundingClientRect().top - viewportTop, width, wrap };
  return position;
}

export function previewScrollPosition(event) {
  const measured = scrollPositions.get(event);
  if (measured) return measured;
  const position = previewPosition(event.target);
  scrollPositions.set(event, position);
  return position;
}

export function restorePreviewPosition(reader, { top, left, anchor, pdfHeight }) {
  if (pdfHeight) {
    const height = fittedPdfHeight(reader);
    if (height) top *= height / pdfHeight;
  }
  if (anchor) {
    const code = reader.querySelector(':scope > .code-file > code');
    const wrap = code?.parentElement.hasAttribute('data-wrap');
    if (reader.clientWidth !== anchor.width || wrap !== anchor.wrap) {
      const block = wrap === undefined ? reader.querySelector(':scope > .prose')?.children[anchor.index]
        : wrap ? code.children[anchor.index] : code;
      if (block) {
        const rect = block.getBoundingClientRect();
        const lineHeight = wrap === false ? parseFloat(getComputedStyle(block).lineHeight) : 0;
        const lineOffset = wrap === false ? anchor.index * lineHeight : 0;
        const height = wrap === false ? lineHeight : rect.height;
        let offset = anchor.offset;
        if (wrap !== undefined) {
          offset = Math.max(offset, 1 - height);
        } else if (offset <= -height) {
          // Keep the last visual line readable when the former offset no longer fits in the block.
          const leading = parseFloat(getComputedStyle(block).lineHeight);
          offset = Math.min(leading > 0 ? leading : 1, height) - height;
        }
        top = reader.scrollTop + rect.top + lineOffset - reader.getBoundingClientRect().top - offset;
      }
    }
  }
  reader.scrollTo({ top, left });
}

export function copyWrappedCode(event) {
  const code = event.currentTarget.querySelector('.code-file[data-wrap] > code');
  const selection = event.currentTarget.ownerDocument.getSelection();
  if (!code || !selection || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!code.contains(range.commonAncestorContainer)) return;
  event.clipboardData.setData('text/plain', range.toString());
  event.preventDefault();
}

export function codeLanguage(path) {
  const filename = path.split('/').at(-1).toLowerCase();
  const extension = filename.slice(filename.lastIndexOf('.') + 1);
  return Object.hasOwn(languages, extension) ? languages[extension] : undefined;
}

export function TextWrapButton({ wrap, onToggle }) {
  return <button type="button" className="icon-button code-wrap" aria-label="自动换行"
    title="自动换行" aria-pressed={wrap} onClick={onToggle}><WrapText size={15} aria-hidden="true" /></button>;
}

export const TextFile = memo(function TextFile({ path = '', text, wrap, onReady }) {
  const language = codeLanguage(path);
  const highlight = Boolean(language && text.length <= maxHighlightedText);
  const plain = <pre ref={onReady}>{text}</pre>;
  if (!highlight) return plain;
  return <Suspense fallback={plain}>
    <CodeFile language={language} text={text} wrap={wrap} onReady={onReady} />
  </Suspense>;
});
