// The start asks for pull requests, checks and repositories, and a Git host may take seconds to answer. A browser
// opens six connections to one address: what the person clicks must not wait until those answers are in.
import { expect, test } from "@playwright/test";
import { chatRow, linkUi, openApp, overviewFrame, showDone, startHarness, type Harness } from "./helpers.js";

let h: Harness;
let undoUi: () => void = () => {};
let release = () => {};

test.beforeAll(async () => {
  undoUi = linkUi();
  const held = new Promise<void>((resolve) => { release = resolve; });
  const slow = (body: object) => async () => { await held; return { body }; };
  const names = Array.from({ length: 8 }, (_, i) => `project-${i}`);
  const routes = {
    "POST /v1/git/pulls": slow({ pulls: [] }),
    "GET /v1/usage": slow({ accounts: [] }),
    "GET /v1/projects/repos": slow({ repos: names.map((name) => ({ directory: `/Users/you/${name}`, name, project: name, registered: true, source: "search" })) }),
  };
  const agents = names.map((name, i) => chatRow(`w${i}`, `Agent ${i}`, "working", { cwd: `/Users/you/${name}` }));
  h = await startHarness("start-reads", {
    routes, overviewFrames: [overviewFrame(agents)],
    peer: { name: "Laptop", options: { routes, overviewFrames: [overviewFrame([chatRow("p1", "Peer agent", "working")])] } },
  });
});
test.afterAll(async () => { release(); await h?.close(); undoUi(); });

test("a clicked chat reads its changes while every Git host is still silent", async ({ page }) => {
  const asked = (route: string) => h.hook.calls.filter((call) => call.path.startsWith(route)).length;
  await openApp(page, h.url);
  await expect.poll(() => asked("/v1/git/pulls")).toBeGreaterThan(0);
  await page.waitForTimeout(500); // every read of the start has had its chance to take a connection
  await showDone(page);
  await page.locator("#sidebar .sb-row", { hasText: "Agent 3" }).first().click();
  await expect.poll(() => asked("/v1/git/status"), { timeout: 3_000 }).toBeGreaterThan(0);
  await expect.poll(() => asked("/v1/diff"), { timeout: 3_000 }).toBeGreaterThan(0);
});

test("History is read ahead while every Git host is still silent", async ({ page }) => {
  const asked = (route: string) => h.hook.calls.filter((call) => call.path.startsWith(route)).length;
  await openApp(page, h.url);
  await page.waitForTimeout(500);
  await showDone(page);
  const before = asked("/v1/git/log");
  await page.locator("#sidebar .sb-row", { hasText: "Agent 4" }).first().click();
  await expect.poll(() => asked("/v1/git/log"), { timeout: 3_000 }).toBeGreaterThan(before);
});
