// The polled sections keep what is on screen: an unchanged read redraws nothing, a changed one keeps typed
// text, focus and open menus, and one slow or failing computer neither blanks the list nor holds up the rest.
import { expect, test, type Page, type Route } from "@playwright/test";
import { chatRow, linkUi, overviewFrame, startHarness, type Harness } from "./helpers.js";

const POLL = 15_500;
let h: Harness | undefined;
let unlinkUi: () => void;
test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => unlinkUi());
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });

const START = Date.now(); // one origin, so every read of a fixture answers the same
const iso = (minutesAgo: number) => new Date(START - minutesAgo * 60_000).toISOString();
const target = { server: "default", workspace: "1", tab: "w1", pane: "w1", source: "claude", session: "w1" };
const receipt = (id: string, label: string, minutesAgo: number, extra: object = {}) => ({
  id, label, project: "phren", harness: "claude", target, createdAt: iso(minutesAgo + 5),
  returned: { state: "needs-you", at: iso(minutesAgo), reply: `${label} is ready.`, question: "Merge it?" }, ...extra,
});
const overview = (rows: object[], caps: object = {}) => {
  const frame = overviewFrame(rows);
  Object.assign(frame.phren.capabilities, caps);
  return frame;
};

async function open(page: Page, section: string) {
  await page.clock.install();
  await page.goto(`${h!.url}#/${section}`, { waitUntil: "domcontentloaded" });
}
/** Count nodes added or removed under `selector` from now on. */
async function watch(page: Page, selector: string, subtree = true) {
  await page.evaluate(([sel, deep]) => {
    const w = window as unknown as { churn: number; churnObserver?: MutationObserver };
    w.churnObserver?.disconnect();
    w.churn = 0;
    w.churnObserver = new MutationObserver((records) => { for (const r of records) w.churn += r.addedNodes.length + r.removedNodes.length; });
    w.churnObserver.observe(document.querySelector(sel as string)!, { childList: true, subtree: deep as boolean });
  }, [selector, subtree] as const);
}
const churn = (page: Page) => page.evaluate(() => (window as unknown as { churn: number }).churn);
/** Let the next poll run and its reads land: `path` must be asked `times` more often than now. */
async function nextPoll(page: Page, path: string, times = 1) {
  const count = () => h!.hook.calls.filter((c) => c.path.split("?")[0] === path).length;
  const before = count();
  await page.clock.fastForward(POLL);
  await expect.poll(count).toBeGreaterThanOrEqual(before + times);
  await page.waitForTimeout(150);
}
/** Push a frame and wait until the page has handled it (its marker chat reaches the store). */
async function pushFrame(page: Page, frame: object) {
  h!.hook.pushOverview(frame);
  await page.waitForTimeout(150);
}

test("Review keeps a half-typed line comment, the selection and the queue through polls and a failed read", async ({ page }) => {
  let failing = false;
  h = await startHarness("sec-review", { routes: {
    "GET /v1/dispatch": () => failing ? { status: 500, json: { error: "busy" } }
      : { json: { dispatches: [receipt("r1", "Fix the login guard", 70), receipt("r2", "Tidy the router", 130)] } },
  } });
  await open(page, "review");
  await expect(page.locator(".review-row")).toHaveCount(2);
  await page.locator(".review-line.add").first().click();
  await page.locator(".review-editor-input").fill("This drops the old");
  await watch(page, "[data-queue]");
  await nextPoll(page, "/v1/dispatch");
  await expect(page.locator(".review-editor-input")).toHaveValue("This drops the old");
  await expect(page.locator(".review-editor-input")).toBeFocused();
  expect(await churn(page)).toBe(0);
  failing = true;
  await nextPoll(page, "/v1/dispatch");
  await expect(page.locator(".review-row")).toHaveCount(2);
  await expect(page.locator(".review-editor-input")).toHaveValue("This drops the old");
});

test("Conductor keeps an open grant form, a pending confirm and unchanged rows through polls", async ({ page }) => {
  const grant = { scope: "global", actions: ["dispatch"] };
  h = await startHarness("sec-conductor", { routes: {
    "GET /v1/dispatch": () => ({ json: { dispatches: [receipt("r1", "Fix the login guard", 70)] } }),
    "GET /v1/conductor/grants": () => ({ json: { grants: [grant] } }),
    "GET /v1/sets": () => ({ json: { sets: [{ name: "Desk", local: true, computers: [{ name: "This computer", link: "self" }] }], unlinked: [] } }),
  } });
  await open(page, "conductor");
  await expect(page.locator(".conductor-row")).toHaveCount(1);
  await watch(page, '[data-panel="dispatches"]');
  await nextPoll(page, "/v1/dispatch");
  expect(await churn(page)).toBe(0);
  // What it may do stands in Settings; the Conductor page leads there.
  await page.locator(".conductor-tab", { hasText: "What it may do" }).click();
  await expect(page.locator(".settings-tab.selected")).toHaveText("Release rights");
  await page.getByRole("button", { name: "Add grant" }).click();
  await page.getByPlaceholder(/Computers \(names/).fill("Devbox, Mac");
  await page.locator(".conductor-card-row").getByRole("button", { name: "Revoke" }).click();
  await expect(page.locator(".conductor-ask")).toHaveText("Revoke?");
  await page.getByPlaceholder(/Computers \(names/).focus();
  await nextPoll(page, "/v1/conductor/grants");
  await expect(page.getByPlaceholder(/Computers \(names/)).toHaveValue("Devbox, Mac");
  await expect(page.getByPlaceholder(/Computers \(names/)).toBeFocused();
  await expect(page.locator(".conductor-ask")).toHaveText("Revoke?");
  await page.locator('.section-pill[data-section="conductor"]').click();
  await page.locator(".conductor-tab", { hasText: "Works across" }).click();
  await page.getByPlaceholder("Set name").fill("Studio");
  await nextPoll(page, "/v1/sets");
  await expect(page.getByPlaceholder("Set name")).toHaveValue("Studio");
});

test("Conductor keeps the chosen harness and the promote list still while agents come and go", async ({ page }) => {
  const rows = [chatRow("a", "Fix login", "working"), chatRow("b", "Write docs", "idle")];
  h = await startHarness("sec-promote", { overviewFrames: [overview(rows)] });
  await open(page, "conductor");
  await expect(page.locator(".conductor-promote-row")).toHaveCount(2);
  await page.locator(".conductor-select").nth(1).selectOption("opencode");
  await pushFrame(page, overview([...rows, chatRow("c", "New agent", "working")]));
  await expect(page.locator(".conductor-promote-row")).toHaveCount(3);
  await expect(page.locator(".conductor-select").nth(1)).toHaveValue("opencode");
});

test("a computer that does not answer holds up neither Conductor nor Review nor Trains", async ({ page }) => {
  const caps = { schedules: true };
  h = await startHarness("sec-slow", {
    routes: { "GET /v1/dispatch": () => ({ json: { dispatches: [receipt("r1", "Fix the login guard", 70, {
      returned: { state: "needs-you", at: iso(70), reply: "Ready.", question: "Merge?", prs: [{ repo: "you/phren", branch: "fix", url: "https://git.example.com/you/phren/pull/7" }] } })] } }) },
    peer: { name: "Devbox", options: { overviewFrames: [overview([], caps)] } },
  });
  // Devbox accepts the connection and never answers.
  await page.route("**/hosts/Devbox/v1/**", (_route: Route) => {});
  await open(page, "conductor");
  await expect(page.locator(".conductor-row")).toHaveCount(1, { timeout: 4000 });
  await page.evaluate(() => { location.hash = "#/review"; });
  await expect(page.locator(".review-row")).toHaveCount(1, { timeout: 4000 });
  await page.evaluate(() => { location.hash = "#/trains"; });
  await expect(page.locator(".trains-pr")).toHaveCount(1, { timeout: 4000 });
  await page.evaluate(() => { location.hash = "#/schedules"; });
  await expect(page.locator(".sch-row").first()).toBeVisible({ timeout: 4000 });
});

test("Trains keeps its rows and an open confirmation through identical polls", async ({ page }) => {
  h = await startHarness("sec-trains", { overviewFrames: [overview([chatRow("worker", "Fix login", "working")])], routes: {
    "POST /v1/git/pulls": () => ({ json: { available: true, pulls: [
      { number: 7, head: "fix", headSha: "a".repeat(40), url: "https://git.example.com/you/phren/pull/7" },
    ] } }),
    "GET /v1/dispatch": () => ({ json: { dispatches: [receipt("r1", "Fix the login guard", 70, {
      returned: { state: "done", at: iso(70), prs: [{ repo: "you/phren", branch: "fix", url: "https://git.example.com/you/phren/pull/7" }] } })] } }),
    "GET /v1/authority": () => ({ json: { source: "store", projects: [{ project: "phren", go: [], ask: ["merge"] }] } }),
  } });
  await open(page, "trains");
  await page.locator(".trains-pr").getByRole("button", { name: "Merge" }).click();
  await page.locator(".trains-inline").getByRole("button", { name: "Cancel" }).focus();
  await watch(page, ".section-trains");
  await nextPoll(page, "/v1/authority");
  expect(await churn(page)).toBe(0);
  await expect(page.locator(".trains-inline").getByRole("button", { name: "Cancel" })).toBeFocused();
});

test("Schedules does not flash Loading over the status on every poll", async ({ page }) => {
  h = await startHarness("sec-schedules");
  await open(page, "schedules");
  await expect(page.locator(".sch-row").first()).toBeVisible();
  await expect(page.locator(".sch [data-status]")).toHaveText("1 computer online");
  await page.evaluate(() => {
    const seen: string[] = (window as unknown as { seen: string[] }).seen = [];
    const node = document.querySelector(".sch [data-status]")!;
    new MutationObserver(() => seen.push(node.textContent ?? "")).observe(node, { childList: true, characterData: true, subtree: true });
  });
  await watch(page, "[data-tonight-strip]");
  await page.clock.fastForward(POLL);
  await nextPoll(page, "/v1/schedules");
  expect(await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).not.toContain("Loading…");
  expect(await churn(page)).toBe(0);
});

test("Previews keeps simulator screens and an open Apps menu through polls, and lets a slow screen finish", async ({ page }) => {
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  let shots = 0, busy = 0, most = 0;
  h = await startHarness("sec-previews", { routes: {
    "GET /v1/web-servers": () => ({ json: { servers: [{ port: 5173, name: "Docs", process: "vite" }] } }),
    "GET /v1/simulators": () => ({ json: { simulators: [{ udid: "u1", name: "iPhone", runtime: "iOS 26" }] } }),
    "GET /v1/simulators/apps": () => ({ json: { apps: [{ name: "Notes", bundleId: "app.notes" }] } }),
    // The first screen is quick, later ones take longer than the 2 s refresh.
    "GET /v1/simulators/screenshot": async () => {
      shots++; busy++; most = Math.max(most, busy);
      if (shots > 1) await new Promise((r) => setTimeout(r, 1200));
      busy--;
      return { body: pixel, contentType: "image/png" };
    },
  } });
  await open(page, "previews");
  await expect(page.locator(".pv-sim img")).toHaveCount(1);
  await expect.poll(() => page.locator(".pv-sim img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await page.locator(".pv-sim").getByRole("button", { name: "Apps" }).click();
  await expect(page.locator(".pv-app")).toHaveText("Notes");
  await watch(page, ".pv-rail");
  await nextPoll(page, "/v1/simulators");
  expect(await churn(page)).toBe(0);
  await expect(page.locator(".pv-app")).toHaveText("Notes");
  // Three refreshes while one screen is still coming ask once, not three times.
  for (let i = 0; i < 4; i++) { await page.clock.fastForward(2000); await page.waitForTimeout(100); }
  expect(most).toBe(1);
});

test("Projects redraws nothing for unchanged frames, keeps focus and the filter being typed", async ({ page }) => {
  const rows = [chatRow("a", "Fix login", "working", { lastChangedAt: iso(70) }), chatRow("b", "Write docs", "idle", { lastChangedAt: iso(130) })];
  const git = () => ({ json: { host: { kind: "github", name: "GitHub", domain: "github.com", webUrl: "https://github.com/you/phren" }, branch: "main", available: true, pulls: [] } });
  h = await startHarness("sec-projects", { overviewFrames: [overview(rows)], routes: { "GET /v1/projects/phren/git": git },
    peer: { name: "Devbox", options: { overviewFrames: [overview([])] } } });
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/hosts/Devbox/v1/projects/repos", async (route) => { await held; await route.continue(); });
  await open(page, "projects");
  await expect(page.locator(".pj-card").first()).toBeVisible();
  // A second computer finishing its read must not take the box away mid-word.
  await page.locator(".pj-search").click();
  await page.keyboard.type("phr");
  release();
  const row = page.locator('.pj-card[data-project="phren"]');
  await expect(row).toHaveCount(1); // on two computers, listed once
  await expect(row.locator(".pj-marks")).toHaveAttribute("title", "Checked out on This computer, Devbox");
  await page.keyboard.type("en");
  await expect(page.locator(".pj-search")).toHaveValue("phren");
  await row.focus();
  await page.waitForTimeout(300);
  await watch(page, ".section-projects");
  for (let i = 0; i < 5; i++) await pushFrame(page, overview(rows));
  expect(await churn(page)).toBe(0);
  await expect(row).toBeFocused();
  // The project page: the same, and a real change still lands.
  await page.keyboard.press("Enter");
  await expect(page.locator(".pj-sessions")).toBeVisible();
  await page.locator(".pj-forge").getByRole("button", { name: "Refresh" }).focus();
  await page.waitForTimeout(400);
  await watch(page, ".section-projects");
  for (let i = 0; i < 5; i++) await pushFrame(page, overview(rows));
  expect(await churn(page)).toBe(0);
  await pushFrame(page, overview([rows[0], { ...rows[1], title: "Write more docs" }]));
  await expect(page.locator(".pj-row", { hasText: "Write more docs" }).first()).toBeVisible();
  await expect(page.locator(".pj-forge").getByRole("button", { name: "Refresh" })).toBeFocused();
  // Hidden, frames draw nothing; showing it again catches up.
  await page.locator('.section-pill[data-section="home"]').click();
  await watch(page, ".section-projects");
  await pushFrame(page, overview([rows[0], { ...rows[1], title: "Docs, once more" }]));
  expect(await churn(page)).toBe(0);
  await page.evaluate(() => { location.hash = "#/projects"; });
  await expect(page.locator(".pj-row", { hasText: "Docs, once more" }).first()).toBeVisible();
});

test("Computers keeps focus while overview frames arrive", async ({ page }) => {
  const rows = [chatRow("a", "Fix login", "working")];
  h = await startHarness("sec-settings", { overviewFrames: [overview(rows)] });
  await open(page, "computers");
  await page.locator(".comp-toggle").first().click();
  await page.locator(".comp-toggle").first().focus();
  await page.waitForTimeout(400);
  await watch(page, ".computers-page", false);
  for (let i = 0; i < 3; i++) await pushFrame(page, overview(rows));
  expect(await churn(page)).toBe(0);
  await expect(page.locator(".comp-toggle").first()).toBeFocused();
});

const manyFindings = Array.from({ length: 60 }, (_, i) => ({ id: `f${i}`, text: `[pattern] Finding number ${i} about the router.`, date: "2026-10-12" }));

test("Memory keeps its scroll and search when another computer comes or goes", async ({ page }) => {
  h = await startHarness("sec-memory", { peer: { name: "Devbox" } });
  await page.route("**/api/memory/*/projects", (r) => r.fulfill({ json: { projects: [{ name: "phren", findings: 60 }] } }));
  await page.route("**/api/memory/*/findings?*", (r) => r.fulfill({ json: { items: manyFindings } }));
  await open(page, "memory");
  await expect(page.locator(".mem-row")).toHaveCount(60);
  await page.locator(".mem-search").fill("router");
  await page.locator(".mem-pane").evaluate((el) => { el.scrollTop = 900; });
  await watch(page, ".mem-body");
  await h.peerHook!.close();
  await expect(page.locator(".mem-computer-name")).toBeVisible();
  await page.waitForTimeout(300);
  expect(await churn(page)).toBe(0);
  expect(await page.locator(".mem-pane").evaluate((el) => el.scrollTop)).toBe(900);
  await expect(page.locator(".mem-search")).toBeFocused();
});

test("searching Findings keeps the rows it still shows", async ({ page }) => {
  h = await startHarness("sec-findings");
  await page.route("**/api/memory/*/projects", (r) => r.fulfill({ json: { projects: [{ name: "phren", findings: 60 }] } }));
  await page.route("**/api/memory/*/findings?*", (r) => r.fulfill({ json: { items: manyFindings } }));
  await open(page, "memory");
  await expect(page.locator(".mem-row")).toHaveCount(60);
  await page.evaluate(() => { for (const row of document.querySelectorAll(".mem-row")) (row as any).seen = true; });
  await page.locator(".mem-search").fill("number 5");
  await expect(page.locator(".mem-row")).toHaveCount(11);
  await page.locator(".mem-search").fill("");
  await expect(page.locator(".mem-row")).toHaveCount(60);
  expect(await page.evaluate(() => [...document.querySelectorAll(".mem-row")].filter((row) => !(row as any).seen).length)).toBe(0);
});

test("a sync reads Memory again behind the page: a review edit stays, and Findings keep their place and take the new entry", async ({ page }) => {
  let pulled = false;
  const sha = () => (pulled ? "b" : "a").repeat(40);
  h = await startHarness("sec-sync", { routes: {
    "GET /v1/store/directory": () => ({ json: { stores: [{ id: "s1", name: "Personal", primary: true, available: true, projects: ["phren"], repositoryIdentity: { repository: "me/memory", branch: "main" } }] } }),
    "GET /v1/store/head": () => ({ json: { sha: sha() } }),
    "POST /v1/store/pull-now": () => { pulled = true; return { json: { ok: true } }; },
  } });
  let items: object[] = manyFindings;
  await page.route("**/api/memory/*/projects", (r) => r.fulfill({ json: { projects: [{ name: "phren", findings: 60, review: 1 }] } }));
  await page.route("**/api/memory/*/findings?*", (r) => r.fulfill({ json: { items } }));
  await page.route("**/api/memory/*/review?*", (r) => r.fulfill({ json: { items: [{ line: "- old", text: pulled ? "New text" : "Old text", date: "2026-10-12", section: "Review" }] } }));
  await page.goto(`${h.url}#/memory`, { waitUntil: "domcontentloaded" });
  const sync = async () => {
    await expect(page.locator(".mem-sync-btn")).toBeEnabled({ timeout: 15_000 });
    pulled = false;
    await page.locator(".mem-sync-btn").click();
    await expect(page.locator(".mem-sync-status")).toHaveText("Sync requested");
    await expect(page.locator(".mem-sync-status")).toHaveText("Memory updated", { timeout: 15_000 });
    await page.waitForTimeout(300);
  };
  await page.locator('.segment[data-segment="review"]').click();
  await page.locator(".mem-review-actions").getByRole("button", { name: "Edit" }).click();
  await page.locator(".mem-edit").fill("Half an edit");
  await sync();
  await expect(page.locator(".mem-edit")).toHaveValue("Half an edit");
  await page.locator('.segment[data-segment="findings"]').click();
  await expect(page.locator(".mem-row")).toHaveCount(60);
  await page.locator(".mem-pane").evaluate((el) => { el.scrollTop = 900; });
  items = [...manyFindings, { id: "new", text: "[pattern] Fresh from the sync.", date: "2026-10-11" }];
  await sync();
  await expect(page.locator(".mem-row")).toHaveCount(61);
  expect(await page.locator(".mem-pane").evaluate((el) => el.scrollTop)).toBe(900);
});

test("Memory's graph never starts in a hidden section", async ({ page }) => {
  h = await startHarness("sec-graph");
  await page.route("**/api/memory/*/projects", (r) => r.fulfill({ json: { projects: [{ name: "phren", findings: 1 }] } }));
  await page.route("**/api/memory/*/findings?*", (r) => r.fulfill({ json: { items: [] } }));
  await page.route("**/vendor/phren-graph.js", (r) => r.fulfill({ contentType: "text/javascript",
    body: "window.running=0;window.mounts=0;window.phrenGraph={mount(p){window.running++;window.mounts++},destroy(){window.running--}};" }));
  let release = () => {};
  let held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/graph/**", async (r) => { await held; await r.fulfill({ json: { nodes: [], links: [] } }); });
  await open(page, "memory");
  await page.locator('.segment[data-segment="graph"]').click();
  await expect(page.locator(".mem-graph")).toBeVisible();
  await page.waitForFunction(() => "mounts" in window);
  // Leaving while the graph's data is on its way must not start it behind another section.
  await page.locator('.section-pill[data-section="home"]').click();
  release();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as unknown as { running: number }).running)).toBe(0);
  held = Promise.resolve();
  await page.evaluate(() => { location.hash = "#/memory"; });
  await expect.poll(() => page.evaluate(() => (window as unknown as { running: number }).running)).toBe(1);
  await page.locator('.section-pill[data-section="home"]').click();
  expect(await page.evaluate(() => (window as unknown as { running: number }).running)).toBe(0);
});

test("Code keeps the file tree's scroll and keyboard place, and a slow project's status never lands on another", async ({ page }) => {
  const entries = [...Array.from({ length: 80 }, (_, i) => ({ path: `dir${String(i).padStart(2, "0")}`, directory: true, files: 2 })), { path: "last.ts", directory: false }];
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  h = await startHarness("sec-code", { overviewFrames: [overview([chatRow("a", "Fix login", "working")], { code: true })], routes: {
    "GET /v1/code/status": async (_req, _body, url) => {
      if (url.searchParams.get("project") === "slow") { await held; return { status: 404, json: { error: "No code index" } }; }
      return { json: { available: true, files: 81, kinds: [] } };
    },
    "GET /v1/code/changed": () => ({ json: { files: [] } }),
    "GET /v1/code/tree": (_req, _body, url) => ({ json: { entries: url.searchParams.get("directory")
      ? [{ path: `${url.searchParams.get("directory")}/a.ts`, directory: false }] : entries } }),
    "GET /v1/code/change-counts": () => ({ json: { entries: [] } }),
    "GET /v1/code/outline": () => ({ json: { entries: [{ name: "start", kind: "function", line: 3 }] } }),
  } });
  await page.route("**/api/memory/*/projects", (r) => r.fulfill({ json: { projects: [{ name: "phren" }, { name: "slow" }] } }));
  await open(page, "code");
  await expect(page.locator(".cd .segment", { hasText: "Files" })).toBeVisible();
  await page.locator(".cd-project", { hasText: "slow" }).click();
  await page.locator(".cd-project", { hasText: "phren" }).click();
  await expect(page.locator(".cd .segment", { hasText: "Files" })).toBeVisible();
  release();
  await page.waitForTimeout(300);
  await expect(page.locator(".cd .segment", { hasText: "Files" })).toBeVisible();
  await page.locator(".cd .segment", { hasText: "Files" }).click();
  await expect(page.locator(".cd-tree-row")).toHaveCount(81);
  await page.locator('.cd-tree-row[data-path="dir70"]').click();
  await expect(page.locator('.cd-tree-row[data-path="dir70/a.ts"]')).toBeVisible();
  const at = () => page.locator(".cd-tree").evaluate((el) => el.scrollTop);
  expect(await at()).toBeGreaterThan(200);
  const before = await at();
  await page.locator('.cd-tree-row[data-path="dir70/a.ts"]').click();
  await expect(page.locator(".cd-outline-name")).toHaveText("start");
  expect(Math.abs(await at() - before)).toBeLessThan(60);
  await page.keyboard.press("ArrowUp");
  await expect(page.locator('.cd-tree-row[data-path="dir70"]')).toHaveClass(/selected/);
});

test("Browsers lists each computer as it answers, and a recording plays without a Loading flash per frame", async ({ page }) => {
  const startedAt = 1_800_000_000_000;
  const meta = { id: "rec1", session: "Checkout", startedAt, endedAt: startedAt + 5000, pages: [] };
  const jpeg = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const routes = {
    "GET /v1/browsers": () => ({ json: { browsers: [] } }),
    "GET /v1/browsers/recordings": () => ({ json: { recordings: [meta] } }),
    "GET /v1/browsers/recordings/index": () => ({ json: { meta, frames: Array.from({ length: 8 }, (_, n) => ({ n, t: startedAt + n * 100, pageId: "p" })) } }),
    "GET /v1/browsers/recordings/frame": async () => { await new Promise((r) => setTimeout(r, 20)); return { body: jpeg, contentType: "image/png" }; },
  };
  h = await startHarness("sec-browsers", { overviewFrames: [overview([], { browsers: true })], routes,
    peer: { name: "Devbox", options: { overviewFrames: [overview([], { browsers: true })] } } });
  await page.route("**/hosts/Devbox/v1/browsers**", (_route: Route) => {});
  await page.goto(`${h.url}#/browsers`, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".br-row")).toHaveCount(1, { timeout: 4000 });
  await page.locator(".br-row").click();
  await expect(page.locator(".br-screen-status")).toBeHidden();
  await page.evaluate(() => {
    const w = window as unknown as { flashes: number };
    w.flashes = 0;
    const status = document.querySelector<HTMLElement>(".br-screen-status")!;
    new MutationObserver(() => { if (!status.hidden) w.flashes++; }).observe(status, { attributes: true });
  });
  await page.getByRole("button", { name: "Play" }).click();
  await expect(page.getByRole("slider", { name: "Recording frame" })).toHaveValue("7");
  expect(await page.evaluate(() => (window as unknown as { flashes: number }).flashes)).toBe(0);
});

test("polls rest while the window is hidden and catch up when it returns", async ({ page }) => {
  h = await startHarness("sec-hidden", { routes: { "GET /v1/dispatch": () => ({ json: { dispatches: [] } }) } });
  const reads = () => h!.hook.calls.filter((c) => c.path.startsWith("/v1/dispatch")).length;
  const setHidden = (hidden: boolean) => page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { value, configurable: true });
    Object.defineProperty(document, "visibilityState", { value: value ? "hidden" : "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await open(page, "review");
  await expect(page.locator(".review-queue-list")).toContainText("Nothing to review.");
  await setHidden(true);
  const before = reads();
  for (let i = 0; i < 4; i++) { await page.clock.fastForward(POLL); await page.waitForTimeout(100); }
  expect(reads()).toBe(before);
  await setHidden(false);
  await expect.poll(reads).toBeGreaterThan(before);
});

test("Schedules flags cached rows until a failed refresh recovers", async ({ page }) => {
  h = await startHarness("sec-schedules");
  await open(page, "schedules");
  const row = page.locator(".sch-row").first();
  await expect(row).toBeVisible();
  await page.route("**/v1/schedules", (route) => route.fulfill({ status: 503, json: { error: "Refresh unavailable" } }));
  await page.locator(".sch [data-refresh]").click();
  const warning = page.locator(".sch [data-error]");
  await expect(warning).toContainText("Refresh unavailable");
  await expect(row).toContainText("stale");
  await page.unroute("**/v1/schedules");
  await page.locator(".sch [data-refresh]").click();
  await expect(warning).toBeHidden();
  await expect(row).not.toContainText("stale");
});

test("Conductor's jobs are the open ones and the last day's; Show all brings the rest", async ({ page }) => {
  const old = (id: string, state: string) => ({ ...receipt(id, `Old ${state}`, 70), sentAt: "2026-01-02T10:00:00.000Z", at: "2026-01-02T10:00:00.000Z", state: "accepted", returned: { state, at: "2026-01-02T11:00:00.000Z" } });
  h = await startHarness("sec-jobs", { routes: { "GET /v1/dispatch": () => ({ json: { dispatches: [receipt("r1", "Fresh job", 70), old("r2", "done"), old("r3", "needs-you")] } }) } });
  await open(page, "conductor");
  const titles = page.locator(".conductor-row-title");
  await expect(titles).toHaveText(["Fresh job", "Old needs-you"]);
  await page.getByRole("button", { name: "Show all 3" }).click();
  await expect(titles).toHaveCount(3);
  await page.getByRole("button", { name: "Show only open and recent jobs" }).click();
  await expect(titles).toHaveCount(2);
});
