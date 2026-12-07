import { highlightCode, loadSyntax } from './code-syntax.js';

self.onmessage = async ({ data: { language, text } }) => {
  try {
    postMessage(await loadSyntax(language) ? highlightCode(language, text) : null);
  } catch {
    postMessage(null);
  }
};
