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

function characterBounds(node, index, range = node.ownerDocument.createRange()) {
  const offset = Math.min(index, node.length);
  const length = node.data.codePointAt(offset) > 0xffff ? 2 : 1;
  range.setStart(node, offset);
  range.setEnd(node, Math.min(node.length, offset + length));
  return range.getBoundingClientRect();
}

function plainTextAnchor(source, viewport, width, wrap) {
  const node = source.firstChild;
  if (!node?.length) return;
  const left = Math.max(source.getBoundingClientRect().left, viewport.left) + 1;
  // Try the visible glyph and the adjacent line if the top edge cuts through the leading.
  for (const inset of [1, 13, 25]) {
    const range = source.ownerDocument.caretRangeFromPoint(left, viewport.top + inset);
    if (range?.startContainer !== node) continue;
    const character = range.startOffset;
    const bounds = characterBounds(node, character, range);
    if (bounds.height && bounds.bottom > viewport.top && bounds.top < viewport.bottom) {
      return { character, offset: bounds.top - viewport.top, width, wrap };
    }
  }
}

function fittedPdfHeight(reader) {
  return reader.matches('.pdf-page[data-fit="width"]')
    ? reader.querySelector('.pdf-paper > canvas')?.getBoundingClientRect().height : undefined;
}

export function previewPosition(reader, previousIndex) {
  const { scrollTop: top, scrollLeft: left } = reader;
  const position = { top, left };
  if (!top) return position;
  const pdfHeight = fittedPdfHeight(reader);
  if (pdfHeight) return { ...position, pdfHeight };
  const viewport = reader.getBoundingClientRect();
  const width = reader.clientWidth;
  const source = reader.firstElementChild;
  if (source?.classList.contains('plain-text')) {
    position.anchor = plainTextAnchor(source, viewport, width, reader.hasAttribute('data-wrap'));
    return position;
  }
  const viewportTop = viewport.top;
  const code = reader.querySelector(':scope > .code-file > code');
  const wrap = code?.parentElement.hasAttribute('data-wrap');
  if (code && !wrap) {
    const lineHeight = parseFloat(getComputedStyle(code).lineHeight);
    const firstLine = code.getBoundingClientRect().top;
    const index = Math.max(0, Math.floor((viewportTop - firstLine) / lineHeight));
    position.anchor = { index, offset: firstLine + index * lineHeight - viewportTop, width, wrap };
    return position;
  }
  const blocks = (code ?? reader.querySelector(':scope > .prose'))?.children;
  if (!blocks?.length) return position;
  const previous = wrap ? blocks[previousIndex] : undefined;
  if (previous && (previousIndex === 0 || blocks[previousIndex - 1].getBoundingClientRect().bottom <= viewportTop)) {
    const bounds = previous.getBoundingClientRect();
    if (bounds.bottom > viewportTop) {
      position.anchor = { index: previousIndex, offset: bounds.top - viewportTop, width, wrap };
      return position;
    }
  }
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
  if (anchor?.character !== undefined) {
    const source = reader.firstElementChild;
    const wrap = reader.hasAttribute('data-wrap');
    if (source?.classList.contains('plain-text') && source.firstChild?.length &&
      (reader.clientWidth !== anchor.width || wrap !== anchor.wrap)) {
      const bounds = characterBounds(source.firstChild, anchor.character);
      if (bounds.height) top = reader.scrollTop + bounds.top - reader.getBoundingClientRect().top - anchor.offset;
    }
  } else if (anchor) {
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
  const plain = <pre ref={onReady} className="plain-text">{text}</pre>;
  if (!highlight) return plain;
  return <Suspense fallback={plain}>
    <CodeFile language={language} text={text} wrap={wrap} onReady={onReady} />
  </Suspense>;
});
