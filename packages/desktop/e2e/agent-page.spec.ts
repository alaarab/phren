// The agent page: one row of tabs (Result, Files, History, Memory), the two
// answers under a finished job's result, and a header that fits a narrow pane.
import { expect, test, type Page } from "@playwright/test";
import { linkUi, overviewFrame, startHarness, type Harness } from "./helpers.js";

let h: Harness | undefined;
let unlinkUi: () => void;
test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => unlinkUi());
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });
test.beforeEach(async ({ page }) => page.setViewportSize({ width: 1440, height: 900 }));

const chat = (id: string, title: string, agentStatus: string, extra = {}) => ({
  id, title, label: "shop", project: "shop", agent: "claude", agentStatus, cwd: "/Users/you/shop", branch: "fix/login-session",
  lastChangedAt: new Date().toISOString(), statusSince: new Date().toISOString(),
  target: { server: "default", workspace: "1", tab: id, pane: id, source: "claude", session: id }, ...extra,
});
const tab = (page: Page, name: string) => page.locator("#side .bench-bar .segment", { hasText: name });
const open = async (page: Page, title: string) => {
  await page.locator(".sb-row", { hasText: title }).click();
  await expect(page.locator(".chat-title:visible")).toHaveText(title);
};

test("every tool of the agent stands under one of four tabs, and each tab comes back to what it showed", async ({ page }) => {
  h = await startHarness("agent-tabs", { overviewFrames: [overviewFrame([chat("fix", "Fix login", "working")])] });
  await page.route("**/api/memory/**", (route) => route.fulfill({ json: { items: [{ text: "Sessions end after a password change" }], topics: [], projects: [] } }));
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await open(page, "Fix login");
  await expect(tab(page, "Result")).toHaveClass(/selected/);
  await expect(page.locator(".chg-seg")).toHaveText(["Uncommitted", "This agent", "PRs"]);
  await page.locator(".chg-seg", { hasText: "This agent" }).click();
  await tab(page, "History").click();
  await expect(page.locator(".chg-seg")).toHaveText(["Commits", "Branches", "Workers"]);
  await tab(page, "Files").click();
  await page.locator(".bench-files-switch .segment", { hasText: "Search" }).click();
  await expect(page.locator(".bench-search")).toBeVisible();
  await tab(page, "Memory").click();
  await expect(page.locator(".bench-memory")).toContainText("Sessions end after a password change");
  await tab(page, "Files").click();
  await expect(page.locator(".bench-search")).toBeVisible();
  await tab(page, "Result").click();
  await expect(page.locator(".chg-seg.sel")).toHaveText("This agent");
  // The chat's menu leads there too, when the panel is closed.
  await page.locator('#side [aria-label="Close the panel"]').click();
  await page.locator(".chat-more").click();
  await page.getByRole("menuitem", { name: "What Phren knows" }).click();
  await expect(tab(page, "Memory")).toHaveClass(/selected/);
});

test("a finished job is answered under its result, and the next one is one click away", async ({ page }) => {
  const done = (id: string, title: string) => chat(id, title, "done", { completion: { id: `c-${id}`, entry: "e" } });
  h = await startHarness("agent-answer", { overviewFrames: [overviewFrame([done("fix", "Fix login"), done("guide", "Write the guide"), chat("busy", "Build it", "working")])] });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  const answer = page.locator(".bench-answer");
  await open(page, "Build it");
  await expect(answer).toBeHidden();
  await open(page, "Fix login");
  await expect(answer).toBeVisible();
  // Seen is not checked: the Hook says idle now, and the question stays.
  h.hook.pushOverview(overviewFrame([chat("fix", "Fix login", "idle"), done("guide", "Write the guide"), chat("busy", "Build it", "working")]));
  await expect(page.locator('.sb-row', { hasText: "Fix login" })).toBeVisible();
  await expect(answer.getByRole("button", { name: "Looks good" })).toBeVisible();
  await answer.getByRole("button", { name: /Send back/ }).click();
  await expect(page.locator(".pc-input:visible")).toBeFocused();
  await answer.getByRole("button", { name: "Looks good" }).click();
  await expect(answer).toContainText("Checked");
  await answer.getByRole("button", { name: "next: Write the guide" }).click();
  await expect(page.locator(".chat-title:visible")).toHaveText("Write the guide");
  // Sent back: it works again, so there is nothing to answer.
  h.hook.pushOverview(overviewFrame([chat("fix", "Fix login", "idle"), chat("guide", "Write the guide", "working"), chat("busy", "Build it", "working")]));
  await expect(answer).toBeHidden();
  await page.locator('.section-pill[data-section="home"]').click();
  await expect(page.locator('[data-block="finished"] .home-row')).toHaveCount(0);
});

test("\"All look good\" names the number and asks first", async ({ page }) => {
  h = await startHarness("agent-all-good", { overviewFrames: [overviewFrame([chat("a", "One", "done"), chat("b", "Two", "done"), chat("c", "Three", "done")])] });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  const rows = page.locator('[data-block="finished"] .home-item.check');
  await expect(rows).toHaveCount(3);
  await page.locator(".home-all-good").click();
  await expect(page.locator(".end-ask-title")).toHaveText("Mark 3 jobs as checked?");
  await page.keyboard.press("Escape");
  await expect(rows).toHaveCount(3);
  await page.locator(".home-all-good").click();
  await page.getByRole("button", { name: "All 3 look good" }).click();
  await expect(rows).toHaveCount(0);
});

test("a view that cannot load says why in plain words, with what helps", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  let broken = true;
  h = await startHarness("agent-plain-words", { overviewFrames: [overviewFrame([chat("fix", "Fix login", "working")])], routes: {
    "POST /v1/git/branches": () => (broken ? { status: 500, json: { error: "The repository is busy." } } : { json: { branch: "main", local: [], remote: [] } }),
  } });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await open(page, "Fix login");
  await tab(page, "History").click();
  const note = page.locator("#side .chg-empty");
  await expect(note).toContainText("This computer needs a newer Phren for this.");
  await expect(page.locator("#side")).not.toContainText("route");
  await note.getByRole("button", { name: "Copy the update command" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("bridge update");
  await page.locator(".chg-seg", { hasText: "Branches" }).click();
  await expect(note).toContainText("The repository is busy.");
  broken = false;
  await note.getByRole("button", { name: "Try again" }).click();
  await expect(note.getByRole("button", { name: "Try again" })).toHaveCount(0);
});

test("the pane actions share the tabs' row and never cover a tab", async ({ page }) => {
  h = await startHarness("agent-corner", { overviewFrames: [overviewFrame(["a", "b", "c", "d", "e", "f"].map((id) => chat(id, `A rather long title ${id}`, "working")))] });
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  for (const id of ["a", "b", "c", "d", "e", "f"]) await open(page, `A rather long title ${id}`);
  const last = (await page.locator(".doc-tab.selected").boundingBox())!;
  const corner = (await page.locator(".layout-bar").boundingBox())!;
  expect(last.x + last.width).toBeLessThanOrEqual(corner.x + 1);
  await page.locator(".layout-more").click();
  await page.getByRole("menuitem", { name: "Split →" }).click();
  await expect(page.locator(".tile")).toHaveCount(2);
  await expect(page.locator(".tile-corner")).toHaveCount(1);
});

test("files and memory that cannot be read say so, and the tree loads on another try", async ({ page }) => {
  let broken = true;
  h = await startHarness("agent-unread", { overviewFrames: [overviewFrame([chat("fix", "Fix login", "working")])], routes: {
    "POST /v1/git/tree": () => (broken ? { status: 500, json: { error: "The folder could not be read." } } : { json: { entries: [{ name: "app.ts", path: "app.ts", kind: "file" }] } }),
  } });
  await page.route("**/api/memory/**", (route) => route.fulfill({ status: 500, json: { error: "busy" } }));
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await open(page, "Fix login");
  await tab(page, "Memory").click();
  await expect(page.locator(".bench-memory")).toContainText("could not be read");
  await expect(page.locator(".bench-memory")).not.toContainText("No findings in this project yet");
  await tab(page, "Files").click();
  await expect(page.locator(".ed-note")).toContainText("The folder could not be read.");
  broken = false;
  await page.locator(".ed-note button").click();
  await expect(page.locator(".ed-node", { hasText: "app.ts" })).toBeVisible();
  await expect(page.locator(".ed-note")).toHaveCount(0);
});

test("under 1200 px a finished agent's answers stand under Result, although the chat was already seen", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  const rows = (status: string) => overviewFrame([chat("fix", "Fix login", status, { statusSince: "2026-01-01T10:00:00.000Z" })]);
  h = await startHarness("agent-narrow-answer", { overviewFrames: [rows("done")] });
  await page.goto(`${h.url}#/agents`, { waitUntil: "domcontentloaded" });
  await open(page, "Fix login");
  h.hook.pushOverview(rows("idle")); // the chat told the Hook it was seen
  await expect(page.locator(".sb-row .sb-state.done")).toHaveCount(0);
  await page.locator(".layout-panel").click();
  await expect(page.getByRole("button", { name: "Looks good" })).toBeVisible();
  await page.getByRole("button", { name: "Looks good" }).click();
  await expect(page.locator(".bench-answer")).toContainText("Checked");
});
