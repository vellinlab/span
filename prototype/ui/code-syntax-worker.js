import { highlightCode, loadSyntax } from './code-syntax.js';
import { syntaxRanges } from './code-syntax-ranges.js';

self.onmessage = async ({ data: { language, text } }) => {
  try {
    const ranges = await loadSyntax(language) ? syntaxRanges(highlightCode(language, text), text) : null;
    postMessage(ranges, ranges ? [ranges.buffer] : []);
  } catch {
    postMessage(null);
  }
};
