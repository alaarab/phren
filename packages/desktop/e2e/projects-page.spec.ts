// Projects: each one once, whichever computers have it, and a page for each.
import { expect, test, type Page } from "@playwright/test";
import { chatRow, linkUi, overviewFrame, startHarness, type Harness } from "./helpers.js";

let h: Harness | undefined;
let unlinkUi: () => void;
test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => unlinkUi());
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });
test.beforeEach(async ({ page }) => page.setViewportSize({ width: 1440, height: 900 }));

const at = new Date().toISOString();
const repo = (name: string, lastSeen = at) => ({ name, project: name, directory: `/Users/you/${name}`, registered: true, lastSeen });
const agent = (id: string, title: string, project: string, status: string) =>
  chatRow(id, title, status, { label: project, project, cwd: `/Users/you/${project}`, lastChangedAt: at });
const row = (page: Page, name: string) => page.locator(`.pj-card[data-project="${name}"]`);

test("a project on two computers is one row, and its page shows the agents of both", async ({ page }) => {
  const caps = { issues: 1, memoryStore: false };
  const frame = (rows: unknown[]) => { const f = overviewFrame(rows as never) as { phren: { capabilities: object } }; f.phren.capabilities = { ...f.phren.capabilities, ...caps }; return f; };
  h = await startHarness("projects-page", {
    overviewFrames: [frame([agent("a", "Fix login", "shop", "working"), agent("b", "Write the guide", "shop", "idle")])],
    routes: { "GET /v1/projects/repos": () => ({ json: { repos: [repo("shop"), repo("blog", "2026-01-01T00:00:00Z")] } }),
      "GET /v1/projects/shop/git": () => ({ json: { host: { kind: "github", name: "GitHub", domain: "github.com", webUrl: "https://github.com/you/shop" }, branch: "main", available: true, pulls: [] } }),
      "GET /v1/projects/shop/memory": () => ({ json: { findings: [{ id: "f1", text: "[pitfall] The cart test needs the clock set to UTC.", created: "2025-01-02" }] } }),
      "GET /v1/issues": (_r: unknown, _b: unknown, u: URL) => ({ json: { issues: u.searchParams.get("project") === "shop" ? [{ repo: "you/shop", number: 218, title: "Guests cannot pay with a gift card", url: "https://github.com/you/shop/issues/218", labels: ["bug"], state: "open", updatedAt: at }] : [] } }) },
    peer: { name: "Devbox", options: { overviewFrames: [frame([agent("c", "Check old links", "shop", "done")])],
      routes: { "GET /v1/projects/repos": () => ({ json: { repos: [repo("shop"), repo("tools")] } }) } } },
  });
  await page.goto(`${h.url}#/projects`, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".pj-card")).toHaveCount(3);
  await expect(row(page, "shop").locator(".pj-agent")).toHaveCount(3);
  await expect(page.locator(".pj-group-head").first()).toHaveText(/With agents\s*1/);
  // A press on a computer shows its projects only; again shows all.
  await page.locator(".pj-header .pj-host", { hasText: "Devbox" }).click();
  await expect(page.locator(".pj-card")).toHaveCount(2);
  await page.locator(".pj-header .pj-host", { hasText: "Devbox" }).click();
  await expect(page.locator(".pj-card")).toHaveCount(3);

  await row(page, "shop").click();
  await expect(page.locator(".pj-sessions .pj-row-title")).toHaveText(["Fix login", "Write the guide", "Check old links"]);
  await expect(page.locator(".pj-places .pj-row")).toHaveCount(2);
  const first = page.locator('.pj-header .pj-host[aria-pressed="true"]');
  await expect(first).toHaveCount(1);
  await page.locator(".pj-header .pj-host", { hasText: "This computer" }).click();
  await expect(first).toHaveText("This computer");
  await expect(page.locator(".pj-issue")).toContainText("Guests cannot pay with a gift card");
  await expect(page.locator(".pj-finding")).toContainText("The cart test needs the clock set to UTC.");
  await page.getByRole("button", { name: "Shell" }).click();
  await expect(page.locator(".doc-tab", { hasText: "Shell · shop" })).toBeVisible();
});

test("a Hook without issues has no issues block", async ({ page }) => {
  h = await startHarness("projects-no-issues", { overviewFrames: [overviewFrame([])], routes: { "GET /v1/projects/repos": () => ({ json: { repos: [repo("shop")] } }) } });
  await page.goto(`${h.url}#/projects`, { waitUntil: "domcontentloaded" });
  await row(page, "shop").click();
  await expect(page.locator(".pj-sessions")).toContainText("No agents here now.");
  await expect(page.locator(".pj-issues")).toHaveCount(0);
});

test("an agent on a computer that never registered the project still counts", async ({ page }) => {
  h = await startHarness("projects-elsewhere", { overviewFrames: [overviewFrame([])], routes: { "GET /v1/projects/repos": () => ({ json: { repos: [repo("shop")] } }) },
    peer: { name: "Devbox", options: { overviewFrames: [overviewFrame([agent("c", "Check old links", "shop", "working")])], routes: { "GET /v1/projects/repos": () => ({ json: { repos: [] } }) } } } });
  await page.goto(`${h.url}#/projects`, { waitUntil: "domcontentloaded" });
  await expect(row(page, "shop").locator(".pj-agent.working")).toHaveText("1");
  await row(page, "shop").click();
  await expect(page.locator(".pj-sessions .pj-row")).toContainText("Devbox");
});
