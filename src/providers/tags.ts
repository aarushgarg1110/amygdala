/** Linear-time extractor for `<tag>...</tag>` blocks (no regex backtracking; zero content lost). */
export function extractTags(
  text: string,
  tags: readonly string[],
): { readonly extracted: string[]; readonly rest: string } {
  const extracted: string[] = [];
  let rest = text;
  for (const tag of tags) {
    const open = `<${tag}>`;
    const close = `</${tag}>`;
    let out = '';
    let pos = 0;
    while (pos < rest.length) {
      const start = rest.indexOf(open, pos);
      if (start < 0) {
        out += rest.slice(pos);
        break;
      }
      const end = rest.indexOf(close, start + open.length);
      if (end < 0) {
        out += rest.slice(pos);
        break;
      }
      out += rest.slice(pos, start);
      const inner = rest.slice(start + open.length, end).trim();
      if (inner.length > 0) extracted.push(inner);
      pos = end + close.length;
    }
    rest = out;
  }
  return { extracted, rest: rest.trim() };
}
