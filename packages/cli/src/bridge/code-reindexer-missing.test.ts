import { expect, it, vi } from "vitest";
import { CODE_PACKAGE_HINT } from "../modules/code-package.js";
import { CodeReindexer } from "./code-routes.js";

const load = vi.hoisted(() => vi.fn(async (): Promise<undefined> => undefined));
vi.mock("../modules/code-package.js", async importOriginal => ({
  ...await importOriginal<typeof import("../modules/code-package.js")>(), loadCodePackage: load,
}));

const change = { root: "/repo", path: "a.ts", status: "M", patch: "", added: 1, removed: 0 };

it("says once per Hook start that the optional code package is missing, and still logs other failures", async () => {
  const lines: string[] = [];
  const reindexer = new CodeReindexer({ store: "/store", log: line => { lines.push(line); } });
  for (let i = 0; i < 3; i++) reindexer.record([change]);
  await vi.waitFor(() => expect(lines).toHaveLength(1));
  load.mockRejectedValueOnce(new Error("disk failure"));
  reindexer.record([change]);
  reindexer.record([change]);
  await vi.waitFor(() => expect(lines).toContain("disk failure"));
  await new Promise(resolve => setImmediate(resolve));
  reindexer.close();
  expect(lines.filter(line => line.startsWith(CODE_PACKAGE_HINT))).toHaveLength(1);
  expect(lines).toHaveLength(2);
});
