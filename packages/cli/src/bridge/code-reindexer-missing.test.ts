import { afterEach, expect, it, vi } from "vitest";
import { CODE_PACKAGE_HINT } from "../modules/code-package.js";
import { CodeReindexer } from "./code-routes.js";

const load = vi.hoisted(() => vi.fn(async (): Promise<undefined> => undefined));
vi.mock("../modules/code-package.js", async importOriginal => ({
  ...await importOriginal<typeof import("../modules/code-package.js")>(), loadCodePackage: load,
}));

const change = { root: "/repo", path: "a.ts", status: "M", patch: "", added: 1, removed: 0 };

afterEach(() => { vi.restoreAllMocks(); load.mockClear(); });

it("does not look for the missing package again on every change, only after ten minutes", async () => {
  const lines: string[] = [];
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  const reindexer = new CodeReindexer({ store: "/store", log: line => { lines.push(line); } });
  reindexer.record([change]);
  await vi.waitFor(() => expect(lines).toHaveLength(1));
  for (let i = 0; i < 5; i++) reindexer.record([change]);
  expect(load).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(1_000_000 + 10 * 60_000);
  reindexer.record([change]);
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  reindexer.close();
});

it("says once per Hook start that the optional code package is missing, and still logs other failures", async () => {
  const lines: string[] = [];
  const reindexer = new CodeReindexer({ store: "/store", log: line => { lines.push(line); } });
  for (let i = 0; i < 3; i++) reindexer.record([change]);
  await vi.waitFor(() => expect(lines).toHaveLength(1));
  const later = Date.now() + 10 * 60_000;
  vi.spyOn(Date, "now").mockReturnValue(later);
  load.mockRejectedValueOnce(new Error("disk failure"));
  reindexer.record([change]);
  reindexer.record([change]);
  await vi.waitFor(() => expect(lines).toContain("disk failure"));
  await new Promise(resolve => setImmediate(resolve));
  reindexer.close();
  expect(lines.filter(line => line.startsWith(CODE_PACKAGE_HINT))).toHaveLength(1);
  expect(lines).toHaveLength(2);
});
