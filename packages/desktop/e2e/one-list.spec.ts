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
const chat = (id: string, title: string, project: string, agentStatus: string, minutes = 5, more: object = {}) =>
  chatRow(id, title, agentStatus, { label: project, project, cwd: `/Users/you/${project}`, lastChangedAt: iso(minutes), ...more });
const receipt = (id: string, label: string, minutesAgo: number) => ({
  id, label, project: "phren", harness: "claude", createdAt: iso(minutesAgo + 5),
  target: { server: "default", workspace: "1", tab: id, pane: id, source: "claude", session: id },
  returned: { state: "done", at: iso(minutesAgo), reply: `${label} is ready.` },
});
const finished = (page: Page) => page.locator('[data-block="finished"]');

const SEEN = "phren.desktop.sidebar.seen";
/** The app as somebody left it who has opened these chats since they last changed. */
const seen = (page: Page, ids: string[]) => page.addInitScript(([key, all]) => { if (!localStorage.getItem(key!)) localStorage.setItem(key!, all!); },
  [SEEN, JSON.stringify(Object.fromEntries(ids.map((id) => [`This computer/${id}`, new Date(START + 60_000).toISOString()])))]);

test("agents that ask for you have two lines, working ones one, and what is done stands in one line at the foot", async ({ page }) => {
  const more = (row: object, fields: object) => ({ ...row, ...fields });
  const rows = [
    more(chat("fix", "Fix login", "shop", "working", 9), { branch: "fix/login" }),
    more(chat("long", "Explain in the guide why the login asks twice", "shop", "working", 8), { branch: "docs/login-asks-twice" }),
    more(chat("ask", "Pick a colour", "shop", "waiting", 20), { branch: "colours", lastReply: "Two fit the brand. Shall I take the blue one?" }),
    more(chat("new", "Tidy the docs", "website", "done", 3), { branch: "docs" }),
    chat("stop", "Load the prices", "website", "error", 4),
    ...Array.from({ length: 4 }, (_, i) => chat(`i${i}`, `Idle in shop ${i}`, "shop", "idle", 60 + i)),
    ...Array.from({ length: 2 }, (_, i) => chat(`q${i}`, `Quiet ${i}`, "archive", "done", 600 + i)),
  ];
  await seen(page, ["i0", "i1", "i2", "i3", "q0", "q1"]);
  h = await startHarness("one-list", { overviewFrames: [overviewFrame(rows)] });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  const list = page.locator("#sidebar"), row = (title: string) => list.locator(".sb-row", { hasText: title });
  await expect(list.locator(".sb-row")).toHaveCount(5);
  await expect(list.locator(".sb-row.sb-calls")).toHaveCount(3);
  await expect(row("Pick a colour")).toContainText("coloursShall I take the blue one?");
  await expect(row("Tidy the docs")).toContainText("Done, not looked at");
  await expect(row("Load the prices")).toContainText("Stopped with an error");
  await expect(list.locator(".sb-project-name")).toHaveText(["website", "shop"]); // the newest first
  // A branch stands beside its title whole or not at all.
  const shown = (title: string) => row(title).locator(".sb-beside").evaluate((n) => n.getBoundingClientRect().top < n.parentElement!.getBoundingClientRect().bottom);
  expect(await shown("Fix login")).toBe(true);
  expect(await shown("Explain in the guide")).toBe(false);
  expect((await row("Fix login").boundingBox())!.height).toBe(23);

  const fold = list.getByRole("button", { name: "6 done" });
  await fold.click();
  await expect(row("Quiet")).toHaveCount(2);
  await expect(row("Quiet 0")).toContainText("archive");
  await fold.click();
  await expect(row("Quiet")).toHaveCount(0);

  // A row comes back by itself when something happens, and projects keep their place.
  const again = (changed: Record<string, object>) => h!.hook.pushOverview(overviewFrame(rows.map((one) => ({ ...one, ...changed[(one as { id: string }).id] }))));
  again({ q0: { agentStatus: "waiting", lastReply: "Which folder?" }, fix: { title: "Fix login again", lastChangedAt: iso(0) } });
  await expect(row("Quiet 0")).toContainText("Which folder?");
  await expect(list.getByRole("button", { name: "5 done" })).toBeVisible();
  await expect(row("Fix login again")).toBeVisible();
  const names = await list.locator(".sb-project-name").allTextContents();
  expect(names.indexOf("website")).toBeLessThan(names.indexOf("shop"));
});

test("looked at, a result goes to the foot; a pinned, drafted or open chat stays", async ({ page }) => {
  const rows = [chat("one", "First result", "shop", "done", 3), chat("two", "Second result", "shop", "done", 4), chat("good", "Third result", "shop", "done", 5), chat("kept", "Kept close", "shop", "idle", 90)];
  await seen(page, ["kept"]);
  await page.addInitScript(() => localStorage.setItem("phren.desktop.sidebar.pinned", JSON.stringify(["This computer/kept"])));
  h = await startHarness("one-list-seen", { overviewFrames: [overviewFrame(rows)] });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  const list = page.locator("#sidebar"), row = (title: string) => list.locator(".sb-row", { hasText: title });
  await expect(list.locator(".sb-calls")).toHaveCount(3);
  await page.getByRole("button", { name: "Third result: looks good" }).click(); // found good on Home
  await expect(list.locator(".sb-calls")).toHaveCount(2);
  await expect(list.getByRole("button", { name: "1 done" })).toBeVisible();
  await row("First result").click();
  await expect(row("First result")).not.toHaveClass(/sb-calls/); // open: one line, in its place
  await row("Second result").click();
  await expect(page.locator(".chat-title", { hasText: "Second result" })).toBeVisible();
  await expect(row("First result")).toBeVisible(); // still open in its tab
  const tab = page.locator(".doc-tab", { hasText: "First result" });
  await tab.hover();
  await tab.locator(".doc-tab-close").click();
  await expect(list.getByRole("button", { name: "2 done" })).toBeVisible();
  await expect(row("First result")).toHaveCount(0);
  await expect(row("Second result")).toBeVisible();
  await expect(row("Kept close")).toBeVisible();
  // The icon strip keeps them in reach.
  await page.setViewportSize({ width: 860, height: 800 });
  await expect(list).toHaveClass(/compact/);
  await list.getByRole("button", { name: "2 done" }).click();
  await expect(list.locator(".sb-row")).toHaveCount(4);
});

test("Home's number, its heading and the list count the same agents, also while one is snoozed or a computer is offline", async ({ page }) => {
  const mine = [chat("a", "Pick a colour", "shop", "waiting"), chat("b", "Name the page", "website", "waiting", 8), chat("c", "Write the intro", "website", "working")];
  h = await startHarness("one-list-count", { overviewFrames: [overviewFrame(mine)], peer: { name: "Devbox", options: { overviewFrames: [overviewFrame([chat("p", "Choose a font", "shop", "waiting", 12)])] } } });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  const same = async (count: number) => {
    await expect(page.locator("#sidebar .sb-row .sb-why.needs")).toHaveCount(count);
    await expect(page.locator('.section-pill[data-section="home"]')).toContainText(String(count));
    await expect(page.locator('[data-block="needs"] .home-row-title')).toHaveCount(count);
    await expect(page.locator('[data-block="needs"]')).toContainText(`Needs you ${count}`);
  };
  await same(3);
  await page.evaluate(async () => { const { snoozes } = await import("/shell/snooze.js" as string), { needsYou } = await import("/shell/store.js" as string);
    snoozes.snooze(needsYou().find((row: { key: string }) => row.key.endsWith("/b")), Date.now() + 3_600_000); });
  await same(2);
  await expect(page.locator("#sidebar .sb-row", { hasText: "Name the page" })).toBeVisible(); // still there, quietly
  await h.peerHook!.close();
  await same(1);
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

test("an agent that stopped with an error counts as Needs you, until it is looked at or snoozed", async ({ page }) => {
  const sent: string[] = [];
  const stop = (id: string, title: string) => chat(id, title, "shop", "error", 3, { lastReply: "The disk is full.", statusSince: new Date(Date.now() - 180_000).toISOString() });
  h = await startHarness("stopped", { overviewFrames: [overviewFrame([stop("one", "Load prices"), stop("two", "Load sizes"), chat("ask", "Ask about tax", "shop", "waiting", 2, { lastReply: "Which rate?" })])],
    routes: { "POST /v1/prompt": (_req, body) => { sent.push((body as { text: string }).text); return { json: { ok: true } }; } } });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  const list = page.locator("#sidebar"), needs = page.locator('[data-block="needs"]'), quiet = page.locator('[data-block="quiet"]');
  const counts = async (count: number) => {
    await expect(needs.locator("h2, .home-head, .home-block-head").first()).toContainText(new RegExp(`Needs you\\s*${count}`));
    await expect(page.locator('.section-pill[data-section="home"]')).toContainText(String(count));
    await expect(list.locator(".sb-calls")).toHaveCount(count);
  };
  await counts(3);
  await expect(needs).toContainText("Stopped with an error");
  await expect(page.locator("body")).not.toContainText("The disk is full.");
  await expect(list.locator(".sb-row", { hasText: "Load prices" })).toContainText("Stopped with an error");
  await expect(quiet).toBeHidden();
  await needs.getByLabel("Send a message to Load prices").fill("Free some space and go on");
  await page.keyboard.press("Enter");
  await expect.poll(() => sent).toEqual(["Free some space and go on"]);
  await expect(needs.locator(".home-reply-row", { hasText: "Load prices" })).toContainText("Sent");
  // Snoozed: under Snoozed, and at the foot of the list.
  const sizes = needs.locator(".home-reply-row", { hasText: "Load sizes" });
  await sizes.getByRole("button", { name: /Snooze/ }).click();
  await page.getByRole("menuitem", { name: "1 hour" }).click();
  await counts(2);
  await expect(needs.locator(".home-snoozed-label")).toHaveText("Snoozed (1)");
  await expect(quiet).toBeHidden();
  await expect(list.getByRole("button", { name: "1 done" })).toBeVisible();
  // Looked at: quiet on Home, also after a reload, and at the foot once its chat is closed.
  await list.locator(".sb-row", { hasText: "Load prices" }).click();
  await expect(page.locator('.section-pill[data-section="home"]')).toContainText("1");
  await page.locator('.section-pill[data-section="home"]').click();
  await counts(1);
  await expect(quiet).toContainText("Load prices");
  await page.reload({ waitUntil: "domcontentloaded" });
  await counts(1);
  // Its chat is still open in this window, so it keeps its place until that is closed.
  await expect(list.getByRole("button", { name: "1 done" })).toBeVisible();
  await expect(list.locator(".sb-row", { hasText: "Load prices" })).toBeVisible();
  await page.locator('.section-pill[data-section="agents"]').click();
  await page.locator(".doc-tab", { hasText: "Load prices" }).hover();
  await page.locator(".doc-tab", { hasText: "Load prices" }).locator(".doc-tab-close").click();
  await expect(list.getByRole("button", { name: "2 done" })).toBeVisible();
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
  await expect(page.locator("#sidebar .sb-fold")).toBeVisible(); // what was found good stands at the foot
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

test("an agent whose turn broke off says why in fixed words, in the list and on Home", async ({ page }) => {
  const broke = (id: string, title: string, minutes: number, reason: string, more = {}) => chat(id, title, "shop", "idle", minutes,
    { lastReply: "raw words of the error", stopped: { reason, at: new Date(Date.now() - minutes * 60_000).toISOString(), ...more } });
  const until = new Date(Date.now() + 3 * 86_400_000).toISOString(), sent: string[] = [], asked: object[] = [];
  let refuse = false;
  const rows = [broke("limit", "Load prices", 3, "usage-limit", { until }), broke("server", "Load sizes", 5, "server"), broke("sign", "Write the guide", 8, "sign-in"),
    broke("new", "Tidy the docs", 9, "other"), chat("work", "Fix login", "shop", "working", 1)] as (object & { stopped: { at: string } })[];
  h = await startHarness("broke", { overviewFrames: [overviewFrame(rows)], routes: {
    "POST /v1/prompt": (_req, body) => { const { target, text, deliveryId } = body as { target: { pane: string }; text: string; deliveryId: string }; sent.push(`${target.pane}: ${text} ${deliveryId}`); return { json: { ok: true } }; },
    "POST /v1/prompt/when-back": (_req, body) => {
      if (refuse) return { status: 409, json: { error: "This agent has moved on since. Look at it again.", code: "moved-on" } };
      asked.push(body as object); return { json: { ok: true, ...((body as { on: boolean }).on ? { continueAt: until } : {}) } };
    } } });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  const list = page.locator("#sidebar"), needs = page.locator('[data-block="needs"]');
  await expect(list.locator(".sb-calls")).toHaveCount(4);
  for (const place of [list, needs]) {
    await expect(place).toContainText(/Stopped: usage limit, back \S+ \d+:\d\d/);
    await expect(place).toContainText("Stopped: server fault");
    await expect(place).toContainText("Stopped: signed out");
    await expect(place).toContainText("Stopped with an error");
  }
  await expect(page.locator("body")).not.toContainText("raw words of the error");
  if (process.env.ROWS_SHOTS) await page.screenshot({ path: `${process.env.ROWS_SHOTS}/agent-stopped-why.png` });
  const item = (title: string) => needs.locator(".home-reply-row", { hasText: title });
  // The selection's frame holds the whole card, with its message field.
  const frame = (part: string) => needs.locator(part).first().evaluate((n) => getComputedStyle(n).boxShadow);
  expect(await frame(".home-reply-row")).toContain("inset");
  expect(await frame(".home-row.selected")).toBe("none");
  // A server fault: one press, one message.
  const again = item("Load sizes").getByRole("button", { name: "Try again" });
  await again.dblclick();
  await expect(item("Load sizes")).toContainText("Sent");
  await expect(again).toBeDisabled();
  expect(sent).toEqual([`server: continue again-${Date.parse(rows[1].stopped.at)}-server`]);
  await expect(item("Tidy the docs").locator("button.home-act")).toHaveCount(0);
  // A limit: the Hook continues it, and it no longer asks for the person.
  refuse = true;
  await item("Load prices").getByRole("button", { name: /^Continue / }).click();
  await expect(item("Load prices")).toContainText("This agent has moved on since.");
  refuse = false;
  await item("Load prices").getByRole("button", { name: /^Continue / }).click();
  await expect(item("Load prices")).toHaveCount(0);
  expect(asked.at(-1)).toMatchObject({ on: true, at: rows[0].stopped.at, target: { pane: "limit" } });
  h.hook.pushOverview(overviewFrame([{ ...rows[0], stopped: { ...rows[0].stopped, continueAt: until } }, ...rows.slice(1)]));
  await needs.getByText("Snoozed (1)").click();
  await expect(needs.locator(".home-snoozed-row")).toContainText(/continues \S+ \d+:\d\d/);
  if (process.env.ROWS_SHOTS) await page.screenshot({ path: `${process.env.ROWS_SHOTS}/agent-stopped-step.png` });
  await needs.getByRole("button", { name: "Wake Load prices now" }).click();
  await item("Load prices").getByRole("button", { name: "Do not continue" }).click();
  await expect.poll(() => asked.at(-1)).toMatchObject({ on: false });
  // Signed out: that computer's terminal.
  await item("Write the guide").getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Terminal · default on This computer")).toBeVisible();
});
