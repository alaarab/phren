// Quick open's matcher (editor.js): which of a repository's paths a typed query keeps, best first.
// It answers on every keystroke over tens of thousands of paths, so the lower-cased text is kept,
// a longer query looks only at what the shorter one matched, and only the shown rows are ordered.

const collator = new Intl.Collator();

/** True when every character of `query` appears in `text` in order; both already lower case. */
function subsequence(query, text) {
  let at = -1;
  for (let i = 0; i < query.length; i++) if ((at = text.indexOf(query[i], at + 1)) < 0) return false;
  return true;
}

/** Exact file name, then name prefix, then name contains, then letters in the name, then a match only in the folder. */
function tier(query, name) {
  if (!query) return 3;
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  return subsequence(query, name) ? 3 : 4;
}

/** `match(query, limit)` over a fixed list of paths: shorter paths first within a tier, then by name. */
export function createPathMatcher(paths) {
  const all = paths.map((path) => ({ path, text: path.toLowerCase(), name: path.slice(path.lastIndexOf("/") + 1).toLowerCase() }));
  let last = { query: "", hits: all };
  return function match(typed, limit) {
    const query = typed.toLowerCase();
    const pool = query.startsWith(last.query) ? last.hits : all;
    const hits = query === last.query ? pool : pool.filter((entry) => subsequence(query, entry.text));
    last = { query, hits };
    const byRank = [[], [], [], [], []]; // tier -> path length -> paths
    for (const { path, name } of hits) (byRank[tier(query, name)][path.length] ??= []).push(path);
    const out = [];
    for (const byLength of byRank) for (const length of Object.keys(byLength)) { // array keys come in ascending order
      for (const path of byLength[length].sort(collator.compare)) {
        if (out.length === limit) return out;
        out.push(path);
      }
    }
    return out;
  };
}
