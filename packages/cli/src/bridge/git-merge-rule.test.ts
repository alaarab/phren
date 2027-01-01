import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { automaticMergeAllowed } from "./git-merge-rule.js";

const run = promisify(execFile);
let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "phren-merge-rule-")));
  await mkdir(path.join(root, "bridge"), { mode: 0o700 });
  vi.stubEnv("PHREN_BRIDGE_HOME", path.join(root, "bridge"));
  vi.stubEnv("PHREN_PATH", path.join(root, "store"));
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

async function project(name: string, folder: string, remote: string) {
  const checkout = path.join(root, folder);
  await run("git", ["init", "-q", "-b", "main", checkout]);
  await run("git", ["-C", checkout, "remote", "add", "origin", `https://gitlab.example/${remote}.git`]);
  await mkdir(path.join(root, "store", name), { recursive: true });
  await writeFile(path.join(root, "store", name, "phren.project.yaml"), `sourcePath: ${JSON.stringify(checkout)}\n`);
}
const rights = (projects: unknown) => writeFile(path.join(root, "bridge/authority.yaml"), JSON.stringify({ projects }), { mode: 0o600 });
const SHOP = "gitlab.example/sam/shop";

it("takes a written yes of the project whose own folder has this remote", async () => {
  await project("shop", "work/shop", "sam/shop");
  expect(await automaticMergeAllowed(SHOP)).toBe(false);
  // The rights file must be private (0600). Windows cannot show that, and the
  // Hook runs inside WSL there, so a plain Windows process always gets a no.
  const yes = process.platform !== "win32";
  await rights({ shop: { actions: { merge: "go" } } });
  expect(await automaticMergeAllowed(SHOP)).toBe(yes);
  await rights({ shop: { default: "go" } });
  expect(await automaticMergeAllowed(SHOP)).toBe(yes);
});

it.each([["silent about merging", { actions: { deploy: "ask" } }], ["empty", {}], ["ask", { default: "go", actions: { merge: "ask" } }]])("is no when the entry is %s", async (_, entry) => {
  await project("shop", "work/shop", "sam/shop");
  await rights({ shop: entry });
  expect(await automaticMergeAllowed(SHOP)).toBe(false);
});

it("never lends a yes to another repository in a folder of the same name", async () => {
  await project("shop", "work/shop", "sam/shop");
  await project("other", "elsewhere/shop", "lee/shop");
  await rights({ shop: { actions: { merge: "go" } } });
  expect(await automaticMergeAllowed("gitlab.example/lee/shop")).toBe(false);
});

it("is no when a second project of the repository does not say yes, or nothing can be read", async () => {
  await project("shop", "work/shop", "sam/shop");
  await project("shop-admin", "work/admin", "sam/shop");
  await rights({ shop: { actions: { merge: "go" } }, "shop-admin": { actions: { merge: "ask" } } });
  expect(await automaticMergeAllowed(SHOP)).toBe(false);
  // Its folder is gone here, but the store still names the repository.
  await writeFile(path.join(root, "store/shop-admin/phren.project.yaml"), "sourcePath: /nowhere/admin\nremote: git@gitlab.example:sam/shop.git\n");
  expect(await automaticMergeAllowed(SHOP)).toBe(false);
  await rights({ shop: { actions: { merge: "ask" } }, "shop-admin": { actions: { merge: "go" } } });
  expect(await automaticMergeAllowed(SHOP)).toBe(false);
  await rights({ gone: { actions: { merge: "go" } } });
  expect(await automaticMergeAllowed(SHOP)).toBe(false);
  await writeFile(path.join(root, "bridge/authority.yaml"), "projects: [", { mode: 0o600 });
  expect(await automaticMergeAllowed(SHOP)).toBe(false);
  expect(await automaticMergeAllowed(null)).toBe(false);
});
