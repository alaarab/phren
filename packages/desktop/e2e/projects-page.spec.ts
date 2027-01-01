// Projects: each one of each store once, and a page for each.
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

const inStore = (...stores: Array<[string, string, string[], boolean?]>) => () => ({ json: { stores: stores.map(([id, repository, projects, attached]) => ({
  id, name: repository.split("/")[1], role: attached ? "team" : "primary", primary: !attached, available: true, projects, remote: { host: "gitboy.test", repository } })) } });

test("one name in two stores is two rows with their stores, and a synced copy is no place of a project", async ({ page }) => {
  const asked: string[] = [];
  const memory = (_r: unknown, _b: unknown, u: URL) => { asked.push(u.searchParams.get("store") ?? ""); return { json: { findings: [{ id: "f", text: u.searchParams.get("store") === "bbbb2222" ? "The team pays by invoice." : "The cart needs UTC.", created: "2025-01-02" }] } }; };
  h = await startHarness("projects-stores", { overviewFrames: [overviewFrame([agent("a", "Fix login", "shop", "working")])],
    routes: { "GET /v1/projects/repos": () => ({ json: { repos: [repo("shop")] } }), "GET /v1/projects/shop/memory": memory,
      "GET /v1/store/directory": inStore(["aaaa1111", "me/my-phren", ["shop", "notes"]], ["bbbb2222", "team/team-phren", ["shop"], true]) },
    peer: { name: "Devbox", options: { overviewFrames: [overviewFrame([])], routes: { "GET /v1/projects/repos": () => ({ json: { repos: [] } }), "GET /v1/store/directory": inStore(["aaaa1111", "me/my-phren", ["shop", "notes"]]) } } } });
  await page.goto(`${h.url}#/projects`, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".pj-card")).toHaveCount(3);
  await expect(page.locator(".pj-group-head")).toHaveText([/With agents\s*1/, /gitboy \u00b7 my-phren\s*1/, /gitboy \u00b7 team-phren\s*1/]);
  await expect(row(page, "shop").locator(".pj-store")).toHaveText(["gitboy \u00b7 my-phren"]);
  await expect(row(page, "shop").first().locator(".pj-marks")).toHaveAttribute("title", "Checked out on This computer");
  await expect(row(page, "notes").locator(".pj-marks i")).toHaveCount(0);
  await row(page, "shop").nth(1).click();
  await expect(page.locator(".pj-header .pj-store")).toHaveText("gitboy \u00b7 team-phren");
  await expect(page.locator(".pj-finding")).toContainText("The team pays by invoice.");
  await expect(page.locator(".pj-places")).toContainText("On no computer that is online.");
  expect(asked).toContain("bbbb2222");
  // Search lists each once too, and Memory names the store instead of a computer.
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("notes");
  await expect(page.locator(".palette-row", { hasText: "Project" })).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.locator('.section-pill[data-section="memory"]').click();
  await expect(page.locator(".mem-computer-name")).toHaveText("gitboy \u00b7 my-phren");
  await expect(page.locator(".mem-computer-select")).toHaveCount(0);
});

test("a project opened from one computer's list starts its work there, and a failed agent is counted", async ({ page }) => {
  h = await startHarness("projects-filter", { overviewFrames: [overviewFrame([agent("a", "Fix login", "shop", "error")])],
    routes: { "GET /v1/projects/repos": () => ({ json: { repos: [repo("shop")] } }) },
    peer: { name: "Devbox", options: { overviewFrames: [overviewFrame([])], routes: { "GET /v1/projects/repos": () => ({ json: { repos: [repo("shop", "2026-01-01T00:00:00Z")] } }) } } } });
  await page.setViewportSize({ width: 960, height: 800 });
  await page.goto(`${h.url}#/projects`, { waitUntil: "domcontentloaded" });
  await expect(row(page, "shop").locator(".pj-agent.error")).toHaveText("1");
  await page.locator(".pj-header .pj-host", { hasText: "Devbox" }).click();
  await row(page, "shop").click();
  await expect(page.locator('.pj-header .pj-host[aria-pressed="true"]')).toHaveText("Devbox");
  // At this width the header breaks into lines; nothing lies over anything else.
  const over = await page.locator(".pj-header").evaluate((header) => {
    const boxes = [...header.querySelectorAll("button")].map((button) => button.getBoundingClientRect());
    return boxes.some((a, i) => a.right > innerWidth || boxes.slice(i + 1).some((b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1));
  });
  expect(over).toBe(false);
});

test("a project's page has its pull requests, checks and code, and keeps the tab on another computer", async ({ page }) => {
  const git = { host: { kind: "github", name: "GitHub", webUrl: "https://github.com/you/shop", terms: { ref: "#" } }, directory: "/Users/you/shop", branch: "pay", available: true,
    current: { number: 3, title: "New payment page", state: "OPEN", checks: "failing", checkRuns: [{ name: "checkout tests", state: "failing" }, { name: "types", state: "passing" }] },
    pulls: [{ number: 3, title: "New payment page", head: "pay", checks: "failing", updated: at, url: "https://github.com/you/shop/pull/3" },
      { number: 2, title: "Smaller pictures", head: "small", checks: "passing", updated: at, url: "https://github.com/you/shop/pull/2" },
      { number: 1, title: "Gift cards", head: "gift", draft: true, checks: "passing", updated: at, url: "https://github.com/you/shop/pull/1" }] };
  const overview = (rows: object[]) => { const frame = overviewFrame(rows); Object.assign(frame.phren.capabilities, { code: true }); return frame; };
  const routes = {
    "GET /v1/projects/repos": () => ({ json: { repos: [repo("shop")] } }), "GET /v1/projects/shop/git": () => ({ json: git }),
    "GET /v1/authority": () => ({ json: { source: "file", projects: [{ project: "shop", go: ["merge"], ask: ["publish"] }] } }),
    "GET /v1/code/status": () => ({ json: { available: true, files: 12, kinds: [], lastIndexedAt: at } }), "GET /v1/code/changed": () => ({ json: { symbols: [] } }) };
  h = await startHarness("projects-tabs", { overviewFrames: [overview([agent("a", "Fix login", "shop", "working")])], routes,
    peer: { name: "Devbox", options: { overviewFrames: [overview([])], routes } } });
  await page.goto(`${h.url}#/projects`, { waitUntil: "domcontentloaded" });
  await row(page, "shop").click();
  const tab = (name: string) => page.locator(".pj-tabs").getByRole("tab", { name });
  await expect(tab("Overview")).toHaveAttribute("aria-selected", "true");
  await expect(tab("Pull requests")).toHaveText("Pull requests3");

  // Each pull request once, those that can be merged first; the policy's buttons stay.
  await tab("Pull requests").click();
  const pulls = page.locator(".pj-pane.pulls");
  await expect(pulls.locator(".ready .trains-pr-title")).toHaveText(["#2 Smaller pictures"]);
  await expect(pulls.locator(".work .trains-pr-title")).toHaveText(["#3 New payment page", "#1 Gift cards"]);
  await pulls.locator(".ready").getByRole("button", { name: "Publish" }).click();
  await expect(pulls.locator(".trains-inline-text")).toContainText("Allow publish for shop #2 Smaller pictures?");
  await expect(pulls.locator(".trains-repos")).toBeHidden();

  await tab("Checks").click();
  await expect(pulls).toBeHidden();
  const checks = page.locator(".pj-pane.checks");
  await expect(checks.locator(".pj-checks-group.failing")).toContainText("checkout tests");
  await expect(checks.locator(".pj-checks-group.failing").getByRole("button", { name: "Fix it" })).toBeVisible();
  await expect(checks.locator(".pj-checks-group.passing .pj-row-title")).toHaveText(["#2 Smaller pictures", "#1 Gift cards"]);
  await expect(checks.getByRole("button", { name: "Open on GitHub" })).toBeVisible();
  await expect(checks).not.toContainText("sample"); // nothing that is not this project's

  await tab("Code").click();
  await expect(page.locator(".pj-pane.code .cd-status")).toContainText("12 files");
  await expect(page.locator(".pj-pane.code .cd-rail")).toBeHidden();
  // The same project on another computer keeps the tab; another visit starts at the overview.
  await page.locator(".pj-header").getByRole("button", { name: "Devbox" }).click();
  await expect(tab("Code")).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => h!.peerHook!.calls.filter((call) => call.path.startsWith("/v1/code/status")).length).toBeGreaterThan(0);
  await page.getByRole("button", { name: "\u2039 Projects" }).click();
  await expect(page.locator(".pj-tabs")).toBeHidden();
  await row(page, "shop").click();
  await expect(tab("Overview")).toHaveAttribute("aria-selected", "true");
});
