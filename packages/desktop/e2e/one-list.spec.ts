// The list on the left and Home's finished work, as a person uses them.
import { expect, test, type Page } from "@playwright/test";
import { chatRow, linkUi, overviewFrame, startHarness, type Harness } from "./helpers.js";

let h: Harness | undefined;
let unlinkUi: () => void;
test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => unlinkUi());
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });

const START = Date.now();
const iso = (minutesAgo: number) => new Date(START - minutesAgo * 60_000).toISOString();
const chat = (id: string, title: string, project: string, agentStatus: string, minutes = 5) =>
  chatRow(id, title, agentStatus, { label: project, project, cwd: `/Users/you/${project}`, lastChangedAt: iso(minutes) });
const receipt = (id: string, label: string, minutesAgo: number) => ({
  id, label, project: "phren", harness: "claude", createdAt: iso(minutesAgo + 5),
  target: { server: "default", workspace: "1", tab: id, pane: id, source: "claude", session: id },
  returned: { state: "done", at: iso(minutesAgo), reply: `${label} is ready.` },
});
const finished = (page: Page) => page.locator('[data-block="finished"]');

test("the list groups agents by project, folds idle ones when it is long, and keeps projects in place", async ({ page }) => {
  const rows = [
    chat("fix", "Fix login", "shop", "working", 9), chat("ask", "Pick a colour", "shop", "waiting", 20),
    chat("docs", "Tidy the docs", "website", "working", 3),
    ...Array.from({ length: 10 }, (_, i) => chat(`i${i}`, `Idle in shop ${i}`, "shop", "idle", 60 + i)),
    ...Array.from({ length: 4 }, (_, i) => chat(`q${i}`, `Quiet ${i}`, "archive", "idle", 600 + i)),
  ];
  h = await startHarness("one-list", { overviewFrames: [overviewFrame(rows)] });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  const list = page.locator("#sidebar");
  await expect(list.locator(".sb-row")).toHaveCount(3);
  await expect(list.getByText("10 idle")).toBeVisible();
  const places = () => list.evaluate((node) => {
    const text = node.textContent ?? "";
    return [...["shop", "website"]].sort((a, b) => text.indexOf(a) - text.indexOf(b));
  });
  const before = await places();

  // Quiet projects stand in one line, and open from it.
  const quiet = list.getByText("1 quiet project, 4 idle");
  await quiet.click();
  await expect(list.locator(".sb-row", { hasText: "Quiet" })).toHaveCount(4);
  await quiet.click();
  await expect(list.locator(".sb-row", { hasText: "Quiet" })).toHaveCount(0);

  // News in the lower project does not move it up.
  h.hook.pushOverview(overviewFrame(rows.map((row) => (row as { id: string }).id === "fix" ? { ...row, title: "Fix login again", lastChangedAt: iso(0) } : row)));
  await expect(list.locator(".sb-row", { hasText: "Fix login again" })).toBeVisible();
  expect(await places()).toEqual(before);
});

test("finished work stays on Home until it is checked, and a check holds after a restart", async ({ page }) => {
  const dispatches = [receipt("r1", "Fix the login guard", 20), receipt("r2", "Write the guide", 40), receipt("r3", "Old work", 3 * 24 * 60)];
  h = await startHarness("one-list-finished", { overviewFrames: [overviewFrame([])], routes: { "GET /v1/dispatch": () => ({ json: { dispatches } }) } });
  const sent: unknown[] = [];
  await page.route("**/v1/hand-off", async (route) => { sent.push(route.request().postDataJSON()); await route.fulfill({ json: { delivered: true } }); });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  const row = (title: string) => finished(page).locator(".home-row-title", { hasText: title });
  await expect(row("Fix the login guard")).toBeVisible();
  await expect(row("Write the guide")).toBeVisible();
  await expect(row("Old work")).toHaveCount(0); // older than a day: not asked about

  await page.getByRole("button", { name: "Fix the login guard: looks good" }).click();
  await expect(row("Fix the login guard")).toHaveCount(0);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(row("Write the guide")).toBeVisible();
  await expect(row("Fix the login guard")).toHaveCount(0);

  await page.getByRole("button", { name: "Send Write the guide back" }).click();
  await finished(page).locator(".home-send-back input").fill("Please add a picture");
  await page.keyboard.press("Enter");
  await expect.poll(() => sent.length).toBe(1);
  expect(JSON.stringify(sent[0])).toContain("Please add a picture");
  await expect(row("Write the guide")).toHaveCount(0);
  // Checked and older work opens from the line under the list.
  await finished(page).locator(".home-before").click();
  await expect(page).toHaveURL(/#\/review$/);
});

test("a start reads only what Home shows, however many projects there are", async ({ page }) => {
  const repos = Array.from({ length: 45 }, (_, i) => ({ name: `project-${i}`, project: `project-${i}`, directory: `/Users/you/project-${i}`, registered: true }));
  h = await startHarness("one-list-start", { overviewFrames: [overviewFrame([chat("fix", "Fix login", "project-1", "working")])], routes: {
    "GET /v1/projects/repos": () => ({ json: { repos } }),
  } });
  const asked: string[] = [];
  page.on("request", (request) => { const { pathname } = new URL(request.url()); if (/^\/(hosts|api)\//.test(pathname)) asked.push(pathname); });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-block="working"] .home-row')).toHaveCount(1);
  await page.waitForTimeout(5000);
  expect(asked.length, asked.join("\n")).toBeLessThan(20);
});

test("in a 1024 px window the panel leaves the chat free until Changes is pressed", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 700 });
  h = await startHarness("one-list-panel", { overviewFrames: [overviewFrame([chat("fix", "Fix login", "shop", "working")])] });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await page.locator(".sb-row", { hasText: "Fix login" }).click();
  await expect(page.locator(".chat-title")).toHaveText("Fix login");
  await expect(page.locator("#side")).toBeHidden();
  await page.locator(".pc-primary").click({ trial: true });
  await page.locator(".layout-panel").click();
  await expect(page.locator("#side")).toBeVisible();
  await page.locator(".chat-title").click();
  await expect(page.locator("#side")).toBeHidden();
});

test("each Send back form sends to its own agent, and a checked return takes its session's turn with it", async ({ page }) => {
  const live = (id: string, title: string) => ({ ...chat(id, title, "phren", "done", 20), statusSince: iso(20), target: receipt(id, title, 20).target });
  const dispatches = [receipt("r1", "Job one", 20), receipt("r2", "Job two", 30)];
  h = await startHarness("one-list-forms", { overviewFrames: [overviewFrame([live("r1", "Session one"), live("r2", "Session two")])], routes: { "GET /v1/dispatch": () => ({ json: { dispatches } }) } });
  const sent: Array<{ text: string; target: { session: string }; deliveryId: string }> = [];
  await page.route("**/v1/hand-off", async (route) => { sent.push(route.request().postDataJSON()); await route.fulfill({ json: sent.length === 1 ? { deliveryUncertain: true } : { delivered: true } }); });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  const rows = finished(page).locator(".home-item.check");
  await expect(rows).toHaveCount(2);
  await page.getByRole("button", { name: "Send Job one back" }).click();
  await page.getByRole("button", { name: "Send Job two back" }).click();
  await page.keyboard.type("For the second");
  await page.keyboard.press("Enter");
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]!.target.session).toBe("r2");
  // Other words after an uncertain try are another message.
  await finished(page).getByLabel("What is missing in Job two?").fill("For the second, again");
  await page.keyboard.press("Enter");
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]!.deliveryId).not.toBe(sent[0]!.deliveryId);
  await expect(rows).toHaveCount(1);
  await page.getByRole("button", { name: "Job one: looks good" }).click();
  await expect(rows).toHaveCount(0);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator(".sb-row", { hasText: "Session one" })).toBeVisible();
  await page.waitForTimeout(500);
  await expect(rows).toHaveCount(0);
});

test("a project opened from the list before Projects was read shows its page whole", async ({ page }) => {
  h = await startHarness("one-list-project", { overviewFrames: [overviewFrame([chat("fix", "Fix login", "shop", "working")])], routes: {
    "GET /v1/projects/repos": async () => { await new Promise((done) => setTimeout(done, 400)); return { json: { repos: [{ name: "shop", project: "shop", directory: "/Users/you/shop", registered: true }] } }; },
  } });
  const forge = page.waitForRequest((request) => request.url().includes("/v1/projects/shop/git"));
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await page.locator("#sidebar .sb-project-name", { hasText: "shop" }).click();
  await forge;
  await expect(page.locator(".pj-body, .section:not([hidden])").first()).not.toContainText("not on this computer");
});

test("in the narrow strip every page stays in reach, and the sidebar key folds to it", async ({ page }) => {
  await page.setViewportSize({ width: 860, height: 800 });
  h = await startHarness("one-list-strip", { overviewFrames: [overviewFrame([chat("fix", "Fix login", "shop", "working")])] });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await page.locator('.section-pill[data-section="computers"]').click();
  await expect(page).toHaveURL(/#\/computers$/);
  // A page that is part of a project's page still opens by its address, across all projects, and marks Projects.
  for (const [address, parent] of [["code", "projects"], ["forge", "projects"], ["trains", "projects"], ["previews", "computers"], ["browsers", "computers"]]) {
    await page.evaluate((id) => { location.hash = `#/${id}`; }, address);
    await expect(page.locator(`.section-${address}`)).toBeVisible();
    await expect(page.locator(`.section-pill[data-section="${parent}"]`)).toHaveClass(/selected/);
  }
});
