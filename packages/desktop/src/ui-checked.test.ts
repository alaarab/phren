import { afterEach, beforeEach, expect, it, vi } from "vitest";

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  vi.resetModules();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) });
});
afterEach(() => vi.unstubAllGlobals());
const load = () => import("../ui/shell/checked.js");

const receipt = { id: "r1", returned: { at: "2026-01-01T10:00:00.000Z" } };

it("asks again when a checked job comes back a second time", async () => {
  const { checked, returnKey } = await load();
  checked.add(returnKey(receipt));
  expect(checked.return(receipt)).toBe(true);
  expect(checked.return({ ...receipt, returned: { at: "2026-01-01T12:00:00.000Z" } })).toBe(false);
});

it("does not ask about work an earlier version marked as seen on Home", async () => {
  store.set("phren.desktop.home.seen", JSON.stringify(["return:r1:2026-01-01T10:00:00.000Z", "run-7"]));
  const { checked } = await load();
  expect(checked.return(receipt)).toBe(true);
  expect(checked.run("run-7")).toBe(true);
  expect(checked.run("run-8")).toBe(false);
});

it("starts empty when the stored marks are unreadable", async () => {
  store.set("phren.desktop.review.reviewed", "{broken");
  const { checked } = await load();
  expect(checked.return(receipt)).toBe(false);
});

it("counts changed lines without the file headers", async () => {
  const { countLines } = await load();
  expect(countLines([{ sections: [{ patch: "--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-old\n+new\n+more\n same" }] }, {}])).toEqual({ add: 2, del: 1 });
});
