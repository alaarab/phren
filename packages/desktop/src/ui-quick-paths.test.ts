import { describe, expect, it } from "vitest";
// @ts-expect-error plain browser module without types
import { createPathMatcher } from "../ui/quick-paths.js";

/** The ranking written plainly: filter, then sort everything. */
function plain(query: string, paths: string[]) {
  const q = query.toLowerCase();
  const fuzzy = (text: string) => { let i = 0; for (const c of text) if (c === q[i]) i++; return i === q.length; };
  const tier = (path: string) => {
    const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
    return !q ? 3 : name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : fuzzy(name) ? 3 : 4;
  };
  return paths.filter((p) => fuzzy(p.toLowerCase()))
    .sort((a, b) => tier(a) - tier(b) || a.length - b.length || a.localeCompare(b));
}

const words = ["app", "server", "route", "Index", "store", "chat", "édit", "test", "util", "view"];
const paths = [...new Set(Array.from({ length: 3000 }, (_, i) =>
  `${words[i % 10]}/${words[(i * 7 + 3) % 9]}${i % 13}/${words[(i * 3) % 10]}-${words[(i * 11) % 7]}${i % 31}.${i % 3 ? "ts" : "JS"}`))];

describe("quick open", () => {
  it("ranks exact name, prefix, contains, letters in the name, then folder-only matches", () => {
    const match = createPathMatcher(["lib/app/x.ts", "src/my-app.ts", "src/app.ts", "a/p/p.ts", "app", "src/a-p-p.ts"]);
    expect(match("app", 10)).toEqual(["app", "src/app.ts", "src/my-app.ts", "src/a-p-p.ts", "a/p/p.ts", "lib/app/x.ts"]);
  });

  it("answers as a full filter and sort does, however the query was typed", () => {
    const match = createPathMatcher(paths);
    for (const query of ["", "s", "st", "sto", "STO", "st", "store-r", "zz", "zzz", "", "rts", "index-app3.ts", "É"])
      expect(match(query, 200), query).toEqual(plain(query, paths).slice(0, 200));
  });
});
