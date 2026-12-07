import { createLowlight } from 'lowlight';

const syntax = createLowlight();
const grammars = {
  bash: () => import('highlight.js/lib/languages/bash'),
  c: () => import('highlight.js/lib/languages/c'),
  cmake: () => import('highlight.js/lib/languages/cmake'),
  cpp: () => import('highlight.js/lib/languages/cpp'),
  csharp: () => import('highlight.js/lib/languages/csharp'),
  css: () => import('highlight.js/lib/languages/css'),
  diff: () => import('highlight.js/lib/languages/diff'),
  dockerfile: () => import('highlight.js/lib/languages/dockerfile'),
  go: () => import('highlight.js/lib/languages/go'),
  graphql: () => import('highlight.js/lib/languages/graphql'),
  ini: () => import('highlight.js/lib/languages/ini'),
  java: () => import('highlight.js/lib/languages/java'),
  javascript: () => import('highlight.js/lib/languages/javascript'),
  json: () => import('highlight.js/lib/languages/json'),
  kotlin: () => import('highlight.js/lib/languages/kotlin'),
  lua: () => import('highlight.js/lib/languages/lua'),
  makefile: () => import('highlight.js/lib/languages/makefile'),
  php: () => import('highlight.js/lib/languages/php'),
  powershell: () => import('highlight.js/lib/languages/powershell'),
  python: () => import('highlight.js/lib/languages/python'),
  r: () => import('highlight.js/lib/languages/r'),
  ruby: () => import('highlight.js/lib/languages/ruby'),
  rust: () => import('highlight.js/lib/languages/rust'),
  scss: () => import('highlight.js/lib/languages/scss'),
  sql: () => import('highlight.js/lib/languages/sql'),
  swift: () => import('highlight.js/lib/languages/swift'),
  typescript: () => import('highlight.js/lib/languages/typescript'),
  xml: () => import('highlight.js/lib/languages/xml'),
  yaml: () => import('highlight.js/lib/languages/yaml'),
};
const webGrammars = ['javascript', 'xml', 'css', 'graphql'];
const relatedGrammars = {
  dockerfile: ['dockerfile', 'bash'],
  javascript: webGrammars,
  toml: ['ini'],
  typescript: ['typescript', ...webGrammars],
  xml: webGrammars,
  yaml: ['yaml', 'ruby'],
};
const grammarRequests = new Map();

export function loadSyntax(language) {
  if (!grammarRequests.has(language)) {
    const names = relatedGrammars[language] ?? [language];
    const request = Promise.all(names.map(async name => {
      if (syntax.registered(name)) return;
      const { default: grammar } = await grammars[name]();
      // Another preview can finish loading the same embedded language first.
      if (!syntax.registered(name)) syntax.register(name, grammar);
    })).then(() => syntax.registered(language), () => false);
    grammarRequests.set(language, request);
  }
  return grammarRequests.get(language);
}

export function highlightCode(language, text) {
  return syntax.highlight(language, text);
}
