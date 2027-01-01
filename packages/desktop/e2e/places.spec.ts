// A page moves between computers, stores and projects while buttons stand there and answers are still on their way:
// every action goes to the place it was drawn for, and an answer for a place left behind changes nothing.
import { expect, test, type Page } from "@playwright/test";
import { chatRow, linkUi, openChat, overviewFrame, showDone, startHarness, type Harness } from "./helpers.js";

let h: Harness | undefined;
let unlinkUi: () => void;
test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => unlinkUi());
test.beforeEach(async ({ page }) => page.setViewportSize({ width: 1440, height: 900 }));
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });

const at = new Date().toISOString();
const repo = (name: string) => ({ name, project: name, directory: `/Users/you/${name}`, registered: true, lastSeen: at });
const agent = (id: string, title: string, project: string) => chatRow(id, title, "working", { label: project, project, cwd: `/Users/you/${project}`, lastChangedAt: at });
const frame = (rows: object[] = []) => { const one = overviewFrame(rows); Object.assign(one.phren.capabilities, { code: true, browsers: true }); return one; };
const pull = (owner: string, number: number, title: string, checks = "passing") => ({ number, title, head: `b${number}`, checks, updated: at, url: `https://github.com/${owner}/shop/pull/${number}` });
const git = (pulls: object[], more: object = {}) => ({ host: { kind: "github", name: "GitHub", webUrl: "https://github.com/you/shop" }, directory: "/Users/you/shop", branch: "pay", available: true, pulls, ...more });
const askFor = (...ask: string[]) => () => ({ json: { source: "file", projects: [{ project: "shop", go: [], ask }] } });
const confirmed = () => ({ json: { confirmation: { expiresAt: at } } });
const base = (pulls: object[] = [], more: object = {}) => ({
  "GET /v1/projects/repos": () => ({ json: { repos: [repo("shop")] } }),
  "GET /v1/projects/shop/git": () => ({ json: git(pulls, more) }),
  "GET /v1/authority": askFor("merge"),
  "POST /v1/authority/confirm": confirmed,
  "GET /v1/code/status": () => ({ json: { available: true, files: 12, kinds: [], lastIndexedAt: at } }),
  "GET /v1/code/changed": () => ({ json: { files: [] } }),
});
const calls = (side: "hook" | "peerHook", method: string, path: string) => h![side]!.calls.filter((call) => call.method === method && call.path.split("?")[0] === path);
const tab = (page: Page, name: string) => page.locator(".pj-tabs").getByRole("tab", { name });
async function openShop(page: Page, computer?: string) {
  await page.goto(`${h!.url}#/projects`, { waitUntil: "domcontentloaded" });
  await page.locator('.pj-card[data-project="shop"]').first().click();
  if (computer) await on(page, computer);
}
const on = (page: Page, computer: string) => page.locator(".pj-header .pj-host", { hasText: computer }).click();
/** A route that answers only once it is let go. */
function held(json: object) {
  let go = () => {};
  const open = new Promise<void>((resolve) => { go = resolve; });
  return { go, route: async () => { await open; return { json }; } };
}

test("release rights are confirmed on the computer the Conductor page was on, and on another once it is picked", async ({ page }) => {
  const routes = { "GET /v1/authority": askFor("merge"), "GET /v1/conductor/grants": () => ({ json: { grants: [] } }), "POST /v1/authority/confirm": confirmed };
  h = await startHarness("places-rights", { overviewFrames: [frame()], routes, peer: { name: "Devbox", options: { overviewFrames: [frame()], routes } } });
  await page.goto(`${h.url}#/conductor`, { waitUntil: "domcontentloaded" });
  await page.locator(".conductor-field select").first().selectOption("Devbox");
  await page.getByRole("button", { name: "What it may do" }).click();
  const rights = page.locator(".settings-page-rights");
  await expect(rights.getByLabel("Computer", { exact: true })).toHaveValue("Devbox");
  await rights.getByRole("button", { name: "Confirm" }).click();
  await expect.poll(() => calls("peerHook", "POST", "/v1/authority/confirm").length).toBe(1);
  // One read of each list when they come into view, and one after the confirmation.
  expect(calls("peerHook", "GET", "/v1/conductor/grants").length).toBe(1);
  expect(calls("peerHook", "GET", "/v1/authority").length).toBeLessThanOrEqual(2);
  expect(calls("hook", "POST", "/v1/authority/confirm")).toHaveLength(0);
  await rights.getByLabel("Computer", { exact: true }).selectOption("This computer");
  await expect.poll(() => calls("hook", "GET", "/v1/authority").length).toBeGreaterThan(0);
  await rights.getByRole("button", { name: "Confirm" }).click();
  await expect.poll(() => calls("hook", "POST", "/v1/authority/confirm").length).toBe(1);
  expect(calls("peerHook", "POST", "/v1/authority/confirm")).toHaveLength(1);
});

test("Code of a second store's project asks for that store in every request, and its namesake's knobs are not offered", async ({ page }) => {
  const stores = [["aaaa1111", "me/my-phren", true], ["bbbb2222", "team/team-phren", false]].map(([id, repository, primary]) => ({ id, name: String(repository).split("/")[1], role: primary ? "primary" : "team", primary, available: true, projects: ["shop"], remote: { host: "gitboy.test", repository } }));
  h = await startHarness("places-store", { overviewFrames: [frame()], routes: { ...base(),
    "GET /v1/store/directory": () => ({ json: { stores } }), "POST /v1/code/reindex": () => ({ json: { available: true, files: 3, kinds: [] } }),
    "GET /v1/projects/shop/memory": () => ({ json: { findings: [] } }), "GET /v1/code/tree": () => ({ json: { entries: [] } }), "GET /v1/code/usage-page": () => ({ json: { entries: [], total: 0 } }) } });
  await page.goto(`${h.url}#/projects`, { waitUntil: "domcontentloaded" });
  const open = async (store: string) => page.locator(".pj-group", { hasText: store }).locator('.pj-card[data-project="shop"]').click();
  await open("team-phren");
  await expect(page.locator(".pj-header .pj-store")).toHaveText("gitboy \u00b7 team-phren");
  await expect(page.locator(".pj-header").getByRole("button", { name: "Knobs" })).toHaveCount(0);
  await tab(page, "Code").click();
  const code = page.locator(".pj-pane.code");
  await expect(code.locator(".cd-status")).toContainText("12 files");
  for (const name of ["Files", "Most used", "Notes"]) await code.getByRole("tab", { name }).click();
  await code.getByRole("button", { name: "Reindex" }).click();
  await expect.poll(() => calls("hook", "POST", "/v1/code/reindex").length).toBe(1);
  expect(calls("hook", "POST", "/v1/code/reindex")[0].body).toEqual({ project: "shop", store: "bbbb2222" });
  const reads = h.hook.calls.filter((call) => call.path.startsWith("/v1/code/") && call.method === "GET");
  expect(reads.length).toBeGreaterThan(3);
  expect(reads.filter((call) => !call.path.includes("store=bbbb2222"))).toEqual([]);
  // The main store's own project goes on asking without one.
  await page.getByRole("button", { name: "\u2039 Projects" }).click();
  h.hook.calls.length = 0;
  await open("my-phren");
  await expect(page.locator(".pj-header").getByRole("button", { name: "Knobs" })).toBeVisible();
  await tab(page, "Code").click();
  await expect.poll(() => calls("hook", "GET", "/v1/code/status").length).toBe(1);
  expect(calls("hook", "GET", "/v1/code/status")[0].path).not.toContain("store=");
});

test("Pull requests joins computers only for the same repository, and each request keeps its own computer's rights", async ({ page }) => {
  const agentPulls = (owner: string, ...pulls: object[]) => () => ({ json: { available: true, host: { kind: "github", name: "GitHub", webUrl: `https://github.com/${owner}/shop` }, pulls } });
  const returned = (owner: string, number: number) => ({ id: `r${number}`, label: "Worker", project: "shop", state: "done", returned: { state: "done", at, prs: [{ repo: `${owner}/shop`, branch: "b", url: `https://github.com/${owner}/shop/pull/${number}` }] } });
  h = await startHarness("places-repos", { overviewFrames: [frame([agent("a", "Fix login", "shop")])],
    routes: { ...base([pull("you", 2, "Smaller pictures")]), "GET /v1/authority": askFor("publish"), "POST /v1/git/pulls": agentPulls("you", pull("you", 2, "Smaller pictures")), "GET /v1/dispatch": () => ({ json: { dispatches: [] } }) },
    peer: { name: "Devbox", options: { overviewFrames: [frame()],
      routes: { "GET /v1/projects/repos": () => ({ json: { repos: [repo("shop")] } }), "GET /v1/authority": askFor("merge"), "POST /v1/authority/confirm": confirmed, "GET /v1/dispatch": () => ({ json: { dispatches: [returned("you", 9), returned("other", 2), returned("other", 5)] } }) } } } });
  await openShop(page, "This computer");
  await tab(page, "Pull requests").click();
  const pulls = page.locator(".pj-pane.pulls");
  await expect(pulls.locator(".trains-pr-number")).toHaveText(["#2 ", "#9 "]);
  const own = pulls.locator(".trains-pr", { hasText: "#2" }), far = pulls.locator(".trains-pr", { hasText: "#9" });
  await expect(own.getByRole("button")).toHaveText(["Publish"]);
  await expect(far.getByRole("button")).toHaveText(["Merge"]);
  await expect(far.locator(".trains-row-host")).toHaveText("Devbox");
  await far.getByRole("button", { name: "Merge" }).click();
  await far.getByRole("button", { name: "Allow merge" }).click();
  await expect.poll(() => calls("peerHook", "POST", "/v1/authority/confirm").length).toBe(1);
  expect(calls("hook", "POST", "/v1/authority/confirm")).toHaveLength(0);
  // Together on the page of every repository they stay three: two owners are two repositories.
  await page.evaluate(() => { location.hash = "#/trains"; });
  await expect(page.locator(".section-trains .trains-row-title")).toHaveText(["other/shop", "shop", "you/shop"]);
});

test("the same checks on another computer: Fix it starts the agent there", async ({ page }) => {
  const routes = base([pull("you", 3, "New payment page", "failing")], { current: { number: 3, title: "New payment page", state: "OPEN", checks: "failing", checkRuns: [{ name: "checkout tests", state: "failing" }] } });
  h = await startHarness("places-fix", { overviewFrames: [frame()], routes, peer: { name: "Devbox", options: { overviewFrames: [frame()], routes } } });
  await openShop(page, "This computer");
  await tab(page, "Checks").click();
  const fix = page.locator(".pj-pane.checks").getByRole("button", { name: "Fix it" });
  await expect(fix).toBeVisible();
  await on(page, "Devbox");
  await expect.poll(() => calls("peerHook", "GET", "/v1/projects/shop/git").length).toBe(1);
  await fix.click();
  await expect(page.locator(".launch-computer.selected")).toContainText("Devbox");
});

test("the same pull requests on another computer: its buttons ask that computer, and opening them reads once", async ({ page }) => {
  const routes = base([pull("you", 2, "Smaller pictures"), pull("you", 1, "Gift cards")]);
  h = await startHarness("places-rows", { overviewFrames: [frame()], routes, peer: { name: "Devbox", options: { overviewFrames: [frame()], routes } } });
  await openShop(page, "This computer");
  await tab(page, "Pull requests").click();
  const first = page.locator(".pj-pane.pulls .trains-pr", { hasText: "#2" });
  await expect(first.getByRole("button", { name: "Merge" })).toBeVisible();
  await page.waitForTimeout(300);
  expect(calls("hook", "GET", "/v1/authority")).toHaveLength(1);
  await on(page, "Devbox");
  await expect(page.locator(".pj-pane.pulls .trains-head .trains-row-host")).toHaveText("Devbox");
  await first.getByRole("button", { name: "Merge" }).click();
  await first.getByRole("button", { name: "Allow merge" }).click();
  await expect.poll(() => calls("peerHook", "POST", "/v1/authority/confirm").length).toBe(1);
  expect(calls("hook", "POST", "/v1/authority/confirm")).toHaveLength(0);
  // The header's computers are this project's, too.
  await on(page, "This computer");
  await expect(page.locator('.pj-header .pj-host[aria-pressed="true"]')).toHaveText("This computer");
});

test("while another project is still being read, the last one's pull requests are not on screen", async ({ page }) => {
  const repos = held({ repos: [repo("tools")] });
  h = await startHarness("places-loading", { overviewFrames: [frame()], routes: base([pull("you", 2, "Smaller pictures")]),
    peer: { name: "Devbox", options: { overviewFrames: [frame()], routes: { "GET /v1/projects/repos": repos.route, "GET /v1/projects/tools/git": () => ({ json: git([{ ...pull("you", 8, "New hammer"), url: "https://github.com/you/tools/pull/8" }], { host: { kind: "github", name: "GitHub", webUrl: "https://github.com/you/tools" } }) }) } } } });
  await openShop(page);
  await tab(page, "Pull requests").click();
  await expect(page.locator(".trains-pr")).toContainText("Smaller pictures");
  await page.evaluate(async () => {
    const { sectionHandle } = await import(new URL("./shell/sections.js", document.baseURI).href);
    sectionHandle("projects").open({ computer: "Devbox", name: "tools", tab: "pulls" });
  });
  await expect(page.locator(".pj-title")).toHaveText("tools");
  await expect(page.locator(".pj-body")).toContainText("Reading");
  await expect(page.locator(".pj-pane.pulls")).toBeHidden();
  repos.go();
  await expect(page.locator(".pj-pane.pulls .trains-pr")).toContainText("New hammer");
});

test("a late answer about one computer's code index leaves another's as it is", async ({ page }) => {
  const off = held({ ok: true });
  h = await startHarness("places-index", { overviewFrames: [frame()], routes: { ...base(), "POST /v1/code/disable": off.route }, peer: { name: "Devbox", options: { overviewFrames: [frame()], routes: base() } } });
  await openShop(page, "This computer");
  await tab(page, "Code").click();
  const code = page.locator(".pj-pane.code");
  await expect(code.locator(".cd-status")).toContainText("12 files");
  await code.getByRole("button", { name: "More actions" }).click();
  await code.getByRole("button", { name: "Turn off code index" }).click();
  await code.getByRole("button", { name: "Turn off", exact: true }).click();
  await expect.poll(() => calls("hook", "POST", "/v1/code/disable").length).toBe(1);
  await on(page, "Devbox");
  await expect.poll(() => calls("peerHook", "GET", "/v1/code/status").length).toBe(1);
  await expect(code.locator(".cd-status")).toContainText("12 files");
  off.go();
  await page.waitForTimeout(400);
  await expect(code.locator(".cd-status")).toContainText("12 files");
  await expect(code.getByRole("button", { name: "Reindex" })).toBeVisible();
});

test("a pull request's runs go on leading to it when the project's host has been read, until Checks is pressed", async ({ page }) => {
  const host = held(git([pull("you", 3, "New payment page")]));
  h = await startHarness("places-runs", { overviewFrames: [frame()], routes: { ...base(), "GET /v1/projects/shop/git": host.route } });
  await page.addInitScript(() => { const seen: string[] = (window as unknown as { opened: string[] }).opened = []; window.open = ((url: string) => { seen.push(url); return null; }) as typeof window.open; });
  await openShop(page);
  await page.evaluate(async () => {
    const { openForge } = await import(new URL("./sections/forge.js", document.baseURI).href);
    openForge({ computer: "This computer", project: "shop", branch: "b3", pull: 3, webUrl: "https://github.com/you/shop/pull/3" });
  });
  const runs = page.locator(".pj-runs");
  await expect(runs).toContainText("PR #3");
  host.go();
  await expect(page.locator(".pj-checks-list")).toContainText("New payment page");
  await runs.getByRole("button", { name: "Open on GitHub" }).click();
  await tab(page, "Checks").click();
  await expect(runs).not.toContainText("PR #3");
  await runs.getByRole("button", { name: "Open on GitHub" }).click();
  expect(await page.evaluate(() => (window as unknown as { opened: string[] }).opened)).toEqual(["https://github.com/you/shop/pull/3", "https://github.com/you/shop"]);
});

test("with no computer online nothing is called unrestricted", async ({ page }) => {
  h = await startHarness("places-offline", { overviewFrames: [frame()], routes: { "GET /v1/authority": () => ({ json: { projects: [] } }) } });
  await page.goto(`${h.url}#/settings`, { waitUntil: "domcontentloaded" });
  await h.hook.close();
  await page.locator(".settings-tab", { hasText: "Release rights" }).click();
  await expect(page.locator(".settings-rights-authority .conductor-error")).toContainText("online, so release authority cannot be read", { timeout: 20_000 });
  await expect(page.locator(".settings-rights-authority")).not.toContainText("Everything is go");
  await expect(page.locator(".settings-rights-grants")).not.toContainText("No standing grants");
});

test("the arrows walk a project's tabs and a computer's pages, which have one stop for Tab", async ({ page }) => {
  h = await startHarness("places-tabs", { overviewFrames: [frame()], routes: { ...base(), "GET /v1/browsers": () => ({ json: { browsers: [] } }), "GET /v1/browsers/recordings": () => ({ json: { recordings: [] } }), "GET /v1/web-servers": () => ({ json: { servers: [] } }), "GET /v1/simulators": () => ({ json: { simulators: [] } }) } });
  await openShop(page);
  const walk = async (row: ReturnType<Page["locator"]>, steps: Array<[string, string]>) => {
    for (const [key, name] of steps) {
      await page.keyboard.press(key);
      const now = row.getByRole("tab", { name });
      await expect(now).toBeFocused();
      await expect(now).toHaveAttribute("aria-selected", "true");
      await expect(row.locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
      await expect(page.locator(`#${await now.getAttribute("aria-controls")}`)).toBeVisible();
    }
  };
  await tab(page, "Overview").focus();
  await walk(page.locator(".pj-tabs"), [["ArrowRight", "Pull requests"], ["ArrowRight", "Checks"], ["End", "Code"], ["ArrowRight", "Overview"], ["ArrowLeft", "Code"], ["Home", "Overview"]]);
  await page.evaluate(() => { location.hash = "#/computers"; });
  await page.getByRole("button", { name: "Open pages and browsers" }).click();
  const pages = page.locator(".cm-pages .pages-switch");
  await pages.getByRole("tab", { name: "Pages" }).focus();
  await walk(pages, [["ArrowRight", "Browsers"], ["ArrowRight", "Pages"]]);
});

const helper = { id: "child-1", provider: "claude", kind: "worker", path: "Read the session code", callId: "c", state: "running", startedAt: at, children: [], fanout: { resumable: true } };
async function startAgents(name: string, more: object = {}) {
  let helpers: object[] = [helper];
  const rows = [chatRow("lead", "Fix the login", "working"), chatRow("other", "Write docs", "idle")];
  h = await startHarness(name, { overviewFrames: [frame(rows)], transcriptFrames: [{ raw: { type: "assistant", uuid: "a", message: { role: "assistant", content: [{ type: "text", text: "On it." }] } } }], routes: {
    "GET /v1/web-servers": () => ({ json: { servers: [{ name: "Shop", port: 5173, origin: "http://127.0.0.1:5173", process: "node" }] } }), "GET /v1/simulators": () => ({ json: { simulators: [] } }),
    "GET /v1/browsers": () => ({ json: { browsers: [{ id: "b1", live: true, session: "lead", startedAt: Date.now(), pages: [{ id: "p1", live: true, title: "Checkout", url: "https://shop.example/cart", width: 400, height: 200 }] }] } }), "GET /v1/browsers/recordings": () => ({ json: { recordings: [] } }),
    "GET /v1/subagents": (_r: unknown, _b: unknown, url: URL) => ({ json: { agents: url.searchParams.get("session") === "other" ? [] : helpers } }), ...more } });
  return { gone() { helpers = []; } };
}

test("a helper opened from the panel is seen: the covering panel makes room, at both widths", async ({ page }) => {
  await startAgents("places-helper");
  await openChat(page, h!.url, "Fix the login", "On it.");
  const side = page.locator("#side");
  const openHelper = async () => {
    await side.getByRole("button", { name: "Helpers", exact: true }).click();
    await side.locator(".chat-work-top").click();
    await expect(page.locator(".chat-child-title")).toBeVisible();
    await expect(page.locator(".chat-child-title")).toBeInViewport();
  };
  await side.getByRole("button", { name: "Cover the chat" }).click();
  await openHelper();
  await expect(page.locator("body")).not.toHaveClass(/bench-max/);
  await page.locator(".chat-child").getByRole("button").first().click();
  await page.setViewportSize({ width: 960, height: 800 });
  await page.locator(".layout-panel").click();
  await openHelper();
  await expect(side).toBeHidden();
});

test("a message typed for a helper waits while another agent is open, and a helper's end leads the panel to the result", async ({ page }) => {
  const agents = await startAgents("places-draft");
  await openChat(page, h!.url, "Fix the login", "On it.");
  const side = page.locator("#side");
  await side.getByRole("button", { name: "Helpers", exact: true }).click();
  const box = side.locator(".chat-work-input");
  await side.locator(".chat-work-row").hover();
  await box.fill("Also check the logout");
  await showDone(page);
  await page.locator(".sb-row, .sidebar-row, [data-session]", { hasText: "Write docs" }).first().click();
  await expect(side.getByRole("button", { name: "Helpers", exact: true })).toBeHidden();
  await page.locator(".doc-tab", { hasText: "Fix the login" }).click();
  await side.getByRole("button", { name: "Helpers", exact: true }).click();
  await expect(box).toHaveValue("Also check the logout");
  await box.evaluate((el: HTMLInputElement) => el.blur());
  agents.gone();
  // Coming back to the tab reads them again.
  await side.getByRole("button", { name: "Result", exact: true }).click();
  await side.getByRole("button", { name: "Helpers", exact: true }).click();
  await expect(side.getByRole("button", { name: "Helpers", exact: true })).toBeHidden({ timeout: 15_000 });
  await expect(side.getByRole("button", { name: "Result", exact: true })).toHaveClass(/selected/);
  await expect(side.locator(".bench-helpers")).toBeHidden();
});

test("a preview that opens after its page was left is closed again", async ({ page }) => {
  await startAgents("places-preview");
  let go = () => {};
  const open = new Promise<void>((resolve) => { go = resolve; });
  const closed: string[] = [];
  let asked = 0;
  await page.route("**/api/previews", async (route) => { asked++; await open; await route.fulfill({ json: { id: "late", computer: "This computer", port: 5173, url: `${h!.url}favicon.ico` } }); });
  await page.route("**/api/previews/*", (route) => { closed.push(`${route.request().method()} ${new URL(route.request().url()).pathname}`); return route.fulfill({ json: {} }); });
  await openChat(page, h!.url, "Fix the login", "On it.");
  await page.locator("#side").getByRole("button", { name: "Preview", exact: true }).click();
  await page.locator("#side .pv-row", { hasText: "Shop" }).click();
  await expect.poll(() => asked).toBe(1);
  await showDone(page);
  await page.locator(".sb-row, .sidebar-row, [data-session]", { hasText: "Write docs" }).first().click();
  await page.waitForTimeout(200);
  expect(closed).toEqual([]);
  go();
  await expect.poll(() => closed).toEqual(["DELETE /api/previews/late"]);
});

test("an agent's browser has the whole width of a narrow panel, under the list", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 800 });
  await startAgents("places-narrow");
  await page.goto(`${h!.url}#/computers`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Open pages and browsers" }).click();
  const pages = page.locator(".cm-pages");
  await pages.getByRole("tab", { name: "Browsers" }).click();
  await pages.locator(".br-row", { hasText: "Checkout" }).click();
  const [whole, stage, rail] = await Promise.all([".pages-view:not([hidden])", ".br-stage", ".br-rail"].map(async (one) => (await pages.locator(one).boundingBox())!));
  expect(stage.width).toBeGreaterThan(whole.width - 4);
  expect(stage.y).toBeGreaterThanOrEqual(rail.y + rail.height - 1);
  expect(stage.height).toBeGreaterThan(250);
});

for (const action of ["New agent", "Quick chat", "Older Hook", "Older Hook unique", "Main copy", "Legacy unique", "Legacy duplicate"]) {
  test(`store launch from a second project store with ${action}`, async ({ page }) => {
    const overview = frame();
    const legacy = action.startsWith("Legacy"), main = action === "Main copy" || legacy;
    const older = action.startsWith("Older Hook"), unique = action === "Older Hook unique" || action === "Legacy unique";
    Object.assign(overview.phren.capabilities, { quickChat: true, launchStore: !older });
    const stores = [
      { id: legacy ? null : "aaaa1111", name: "personal", primary: true, projects: older && unique ? ["docs"] : ["shop", "docs"] },
      { id: "bbbb2222", name: "shared", primary: false, projects: legacy && unique ? ["tools"] : ["shop"] },
    ];
    const peerStores = [{ id: "cccc3333", name: "remote", primary: true, projects: unique ? ["docs"] : ["shop", "docs"] }];
    h = await startHarness("places-launch", { overviewFrames: [overview],
      peer: { name: "Devbox", options: { overviewFrames: [frame()], routes: {
        "GET /v1/store/directory": () => ({ json: { stores: peerStores } }),
        "POST /v1/workspaces/launch": () => ({ status: 500, json: { error: "Stopped by test" } }),
      } } },
      routes: { ...base(),
        "GET /v1/store/directory": () => ({ json: { stores } }),
        "GET /v1/dispatch/capacity": () => ({ status: 404, json: {} }),
        "GET /v1/harnesses": () => ({ json: { harnesses: ["claude", "phren"].map(source => ({ source, installed: true, usable: true })) } }),
        "POST /v1/workspaces/launch": () => ({ status: 500, json: { error: "Stopped by test" } }),
      } });
    await page.goto(`${h.url}#/projects`, { waitUntil: "domcontentloaded" });
    await page.locator(".pj-group", { hasText: main ? "personal" : "shared" }).locator('.pj-card[data-project="shop"]').click();
    await page.locator(".pj-header").getByRole("button", { name: older || main ? "New agent" : action }).click();
    const sheet = page.locator(".launch-sheet"), go = sheet.locator(".launch-btn.accent");
    const launches = () => calls("hook", "POST", "/v1/workspaces/launch");
    if (unique) {
      await expect(go).toBeEnabled();
      await expect(sheet.locator(".launch-error")).toBeEmpty();
      await go.click();
      await expect.poll(() => launches().length).toBe(1);
      expect(launches()[0].body).not.toHaveProperty("store");
      return;
    }
    if (legacy) {
      await expect(sheet.locator(".launch-error")).toContainText("no available ID");
      await expect(go).toBeDisabled();
      expect(launches()).toHaveLength(0);
      return;
    }
    if (older) {
      await expect(sheet.locator(".launch-error")).toContainText("Update Phren on This computer");
      await expect(go).toBeDisabled();
      expect(launches()).toHaveLength(0);
      return;
    }
    await go.click();
    await expect.poll(() => launches().length).toBe(1);
    expect(launches()[0].body).toMatchObject({ project: "shop", store: main ? "aaaa1111" : "bbbb2222", ...(action === "Quick chat" ? { kind: "phren", mode: "chat" } : {}) });
    if (main) return;
    await expect(sheet.getByLabel("Store", { exact: true })).toHaveValue("bbbb2222");
    await sheet.getByLabel("Project", { exact: true }).fill("docs");
    await go.click();
    await expect.poll(() => launches().length).toBe(2);
    expect(launches()[1].body).toMatchObject({ project: "docs", store: "aaaa1111" });
    if (action === "New agent") {
      await sheet.getByLabel("Project", { exact: true }).fill("shop");
      await sheet.getByLabel("Store", { exact: true }).selectOption("bbbb2222");
      await sheet.locator(".launch-computer", { hasText: "Devbox" }).click();
      await expect(sheet.getByLabel("Store", { exact: true })).toBeHidden();
      await go.click();
      const peerLaunches = () => calls("peerHook", "POST", "/v1/workspaces/launch");
      await expect.poll(() => peerLaunches().length).toBe(1);
      expect(peerLaunches()[0].body).not.toHaveProperty("store");
    }
  });
}

test("a late rights answer cannot clear the offline warning", async ({ page }) => {
  let online!: (value: boolean) => void;
  await page.routeWebSocket("**/api/overview", socket => {
    const server = socket.connectToServer();
    server.onMessage(data => {
      const message = JSON.parse(String(data));
      if (online || message.merged.computers[0]?.state !== "online") return;
      online = value => {
        message.merged.computers[0].state = value ? "online" : "offline";
        socket.send(JSON.stringify(message));
      };
      online(true);
    });
  });
  const late = held({ projects: [] });
  let reads = 0;
  h = await startHarness("places-late", { overviewFrames: [frame()], routes: {
    "GET /v1/authority": () => ++reads === 1 ? late.route() : askFor("merge")(),
  } });
  await page.goto(`${h.url}#/conductor`, { waitUntil: "domcontentloaded" });
  await expect.poll(() => Boolean(online)).toBe(true);
  await page.getByRole("button", { name: "What it may do" }).click();
  await expect.poll(() => reads).toBe(1);
  online(false);
  const rights = page.locator(".settings-rights-authority");
  await expect(rights).toContainText("not online");
  const answer = page.waitForResponse("**/v1/authority");
  late.go();
  await (await answer).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(rights).toContainText("not online");
  online(true);
  await expect(rights).toContainText("shop");
});
