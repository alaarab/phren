import { afterEach, describe, expect, it, vi } from "vitest";
import { cosineSimilarity } from "../embedding.js";
import { invalidateDfCache, tfidfCosine } from "../shared/search-fallback.js";

const word = (n: number) => `w${n.toString(36)}zq`;

/** Repeatable documents that share some terms, repeat others and tie on purpose. */
function corpus(count: number): string[] {
  let seed = 11;
  const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const docs = Array.from({ length: count }, () =>
    Array.from({ length: 5 + Math.floor(next() * 60) }, () => word(Math.floor(next() ** 2 * 400))).join(" "));
  return [...docs, docs[0], docs[1], "", "!!"];
}

/** The dense form of the same score: one slot per corpus term. */
function dense(docs: string[], query: string, corpusN: number): number[] {
  const lists = docs.map(doc => doc.split(" ").filter(token => token.length > 2));
  const queryTokens = query.split(" ");
  const terms = [...new Set([...queryTokens, ...lists.flat()])];
  const df = terms.map(term => lists.filter(list => list.includes(term)).length);
  const vector = (tokens: string[]) => terms.map((term, i) =>
    (tokens.filter(token => token === term).length / (tokens.length || 1)) * (Math.log((corpusN + 1) / (df[i] + 1)) + 1));
  const queryVector = vector(queryTokens);
  return lists.map(list => cosineSimilarity(queryVector, vector(list)));
}

describe("tfidfCosine", () => {
  afterEach(() => { vi.restoreAllMocks(); invalidateDfCache(); });

  it("gives the very same doubles as dense vectors, so ties and order hold", () => {
    invalidateDfCache();
    const docs = corpus(80);
    const query = [word(1), word(7), word(7), word(33), word(399), "absentzq"].join(" ");
    const expected = dense(docs, query, 500);
    expect(tfidfCosine(docs, query, 500)).toEqual(expected);
    expect(expected.some(score => score > 0)).toBe(true);
    // Same documents again: the document frequencies now come from the cache.
    expect(tfidfCosine(docs, query, 500)).toEqual(expected);
  });

  it("weighs each corpus term once, not once per document", () => {
    invalidateDfCache();
    const docs = corpus(80);
    const terms = new Set(docs.flatMap(doc => doc.split(" ")));
    const log = vi.spyOn(Math, "log");
    tfidfCosine(docs, word(1), 500);
    expect(log.mock.calls.length).toBeLessThanOrEqual(terms.size + 1);
  });
});
