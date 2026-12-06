export const LINES_PER_PAGE = 8192;
const OUTPUT_CHECKPOINT_INTERVAL = 256;

export function appendOutput(previous, fragment, text) {
  if (!previous) return { fragment: text, depth: 0, length: text.length };
  if (previous.depth < OUTPUT_CHECKPOINT_INTERVAL) {
    return { previous, fragment, depth: previous.depth + 1, length: text.length };
  }
  // Let a mounted reader recognize its last indexed node without keeping old chunks alive.
  const ancestors = new WeakSet();
  for (let node = previous; node; node = node.previous) ancestors.add(node);
  return { fragment: text, depth: 0, length: text.length, ancestors };
}

// Only index chunks newer than the last committed view when its ancestry is known.
export function indexOutput(output, previous) {
  const indexed = previous?.output;
  const fragments = [];
  let node = output;
  while (node && node !== indexed) {
    if (indexed && node.ancestors?.has(indexed)) {
      fragments.push(node.fragment.slice(indexed.length));
      node = indexed;
      break;
    }
    fragments.push(node.fragment);
    node = node.previous;
  }
  let pages = node ? previous.pages : [{ start: 0 }];
  let lines = node ? previous.lines : 0;
  let offset = node?.length ?? 0;
  for (const fragment of fragments.reverse()) {
    for (let start = 0; start < fragment.length;) {
      if (lines === LINES_PER_PAGE) {
        if (pages === previous?.pages) pages = pages.slice();
        pages.push({ start: offset + start });
        lines = 0;
      }
      let end = start;
      while (lines < LINES_PER_PAGE) {
        const newline = fragment.indexOf('\n', end);
        if (newline < 0) {
          end = fragment.length;
          break;
        }
        end = newline + 1;
        lines++;
      }
      start = end;
    }
    offset += fragment.length;
  }
  return { output, pages, lines, revision: node ? previous.revision : {} };
}

export function readOutputRange(output, start, end) {
  if (start >= end) return '';
  const fragments = [];
  for (let node = output; node && node.length > start; node = node.previous) {
    const offset = node.length - node.fragment.length;
    if (offset < end) fragments.push(node.fragment.slice(Math.max(0, start - offset), end - offset));
  }
  return fragments.length === 1 ? fragments[0] : fragments.reverse().join('');
}

export function indexText(text, updateContext, previous) {
  const append = previous && !updateContext && text.startsWith(previous.text);
  let start = append ? previous.nextLine : 0;
  let lines = append ? previous.lines : 0;
  let pages = append ? previous.pages : [{ start: 0 }];
  let context;
  for (let end; (end = text.indexOf('\n', start)) !== -1 && end < text.length - 1; start = end + 1) {
    if (updateContext) context = updateContext(context, text, start);
    if (++lines % LINES_PER_PAGE === 0) {
      if (pages === previous?.pages) pages = pages.slice();
      pages.push({ start: end + 1, context });
    }
  }
  return { text, pages, nextLine: start, lines };
}

function lineWidth(text, start, end) {
  let width = 0;
  for (let index = start; index < end; index++) {
    const codePoint = text.codePointAt(index);
    width += codePoint === 0x09 ? 4 - (width % 4) : codePoint >= 0x2e80 ? 2 : 1;
    if (codePoint > 0xffff) index++;
  }
  return width;
}

function lineEnd(text, next) {
  if (text.charCodeAt(next - 1) !== 10) return next;
  return next - (text.charCodeAt(next - 2) === 13 ? 2 : 1);
}

export function textPageLine({ text, starts }, index) {
  return text.slice(starts[index], lineEnd(text, starts[index + 1] ?? text.length));
}

export function readTextPage(text, context, updateContext, classify, previous) {
  const append = previous && !updateContext && !classify && text.startsWith(previous.text);
  let start = append ? previous.nextLine : 0;
  const starts = append ? previous.starts.slice(0, previous.completeRows) : [];
  const tones = classify ? [] : undefined;
  let columns = append ? previous.completeColumns : 0;
  function addLine(end) {
    starts.push(start);
    columns = Math.max(columns, lineWidth(text, start, end));
    if (updateContext || classify) {
      const line = text.slice(start, end);
      if (updateContext) context = updateContext(context, line, 0);
      if (classify) tones.push(classify(line, context));
    }
  }
  for (let newline; (newline = text.indexOf('\n', start)) !== -1; start = newline + 1) {
    addLine(lineEnd(text, newline + 1));
  }
  const completeRows = starts.length;
  const completeColumns = columns;
  if (start < text.length) addLine(text.length);
  return { text, starts, tones, columns, completeRows, completeColumns, nextLine: start };
}
