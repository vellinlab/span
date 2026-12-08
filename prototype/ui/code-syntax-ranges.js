const colors = {
  comment: ['comment', 'quote'],
  keyword: ['keyword', 'selector-tag', 'literal'],
  string: ['string', 'regexp', 'addition'],
  number: ['number', 'symbol', 'deletion'],
  name: ['title', 'name', 'type', 'attribute', 'built_in'],
};

export const syntaxHighlights = Object.keys(colors).map(name => `span-code-${name}`);
const tokenColor = new Map(Object.values(colors).flatMap((tokens, color) =>
  tokens.map(token => [`hljs-${token}`, color])));

// Offsets use UTF-16 code units, as do browser text ranges.
export function syntaxRanges(tree, source) {
  let offset = 0;
  const triplets = [];
  function visit(children, inherited) {
    for (const child of children) {
      if (child.type === 'text') {
        const start = offset;
        offset += child.value.length;
        if (!source.startsWith(child.value, start)) return false;
        if (inherited < 0 || offset === start) continue;
        const previous = triplets.length - 3;
        if (previous >= 0 && triplets[previous + 1] === start && triplets[previous + 2] === inherited) {
          triplets[previous + 1] = offset;
        } else {
          triplets.push(start, offset, inherited);
        }
      } else if (child.type === 'element') {
        let color = -1;
        for (const name of child.properties.className ?? []) color = Math.max(color, tokenColor.get(name) ?? -1);
        if (!visit(child.children, color < 0 ? inherited : color)) return false;
      } else {
        return false;
      }
    }
    return true;
  }
  return visit(tree.children, -1) && offset === source.length ? Uint32Array.from(triplets) : null;
}
