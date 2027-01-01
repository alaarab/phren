import { expect, type Page, test } from "@playwright/test";
import { attachShell } from "../src/pty-bridge.js";
import type { FakeHookReply } from "../src/testing/fake-hook.js";
import { chatRow, linkUi, LOCAL, overviewFrame, showDone, startHarness, type Harness } from "./helpers.js";

let h: Harness | undefined;
let unlinkUi: () => void;
let closes: Array<{ url: string; body: unknown }>;
let stops: unknown[];
let shellReply: (body: { shell?: string }) => FakeHookReply;
let refuseStop = false;

test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => { unlinkUi(); });
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });

async function start(page: Page, { hook = { shellClose: 1, shellJobs: 1 }, layout }: { hook?: object; layout?: unknown } = {}) {
  closes = []; stops = []; refuseStop = false; shellReply = () => ({ json: { ok: true } });
  const frame = overviewFrame([chatRow("alpha", "Alpha chat", "working", { cwd: "/tmp" }), chatRow("bravo", "Bravo chat", "idle", { cwd: "/tmp" })]);
  Object.assign(frame.phren.capabilities, hook);
  h = await startHarness("end-session", {
    overviewFrames: [frame],
    attachShell: (_c, _folder, cols, rows) => attachShell(LOCAL, "/tmp", cols, rows),
    routes: {
      "POST /v1/workspaces/close": (_req, body, url) => { closes.push({ url: url.search, body }); return shellReply(body as { shell?: string }); },
      "POST /v1/sessions/stop": (_req, body) => { stops.push(body); return refuseStop ? { status: 409, json: { error: "The session changed." } } : { json: { ...(body as object), closed: true } }; },
    },
  });
  await page.addInitScript((saved) => { if (saved && !localStorage.getItem("phren.desktop.layout")) localStorage.setItem("phren.desktop.layout", JSON.stringify(saved)); }, layout);
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await page.locator('.section-pill[data-section="agents"]').click();
  await showDone(page);
  await expect(page.locator(".sb-row")).toHaveCount(2);
}
const consoleTab = (pane: string) => { const doc = { kind: "console", computer: "This computer", server: "tmux-work", pane }; return { docs: [doc], active: doc, focused: true }; };
const tabs = (page: Page) => page.locator(".doc-tab");
const closeTab = (page: Page, title: string) => page.locator(".doc-tab", { hasText: title }).locator(".doc-tab-close").click();
const dialog = (page: Page) => page.getByRole("dialog");
const toast = (page: Page) => page.locator(".pt-toast");

test("\u00d7 on an agent closes the tab, says it goes on and offers End agent", async ({ page }) => {
  await start(page);
  await page.locator(".sb-row", { hasText: "Alpha chat" }).click();
  await closeTab(page, "Alpha chat");
  await expect(tabs(page)).toHaveCount(0);
  await expect(toast(page)).toContainText("Alpha chat\u201d goes on in the background.");
  expect(stops).toEqual([]);
  await toast(page).getByRole("button", { name: "End agent" }).click();
  await expect(dialog(page)).toContainText("It is not finished.");
  await expect(dialog(page).getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  expect(stops).toEqual([]);
});

test("the message leaves when the chat is opened again", async ({ page }) => {
  await start(page);
  await page.locator(".sb-row", { hasText: "Alpha chat" }).click();
  await closeTab(page, "Alpha chat");
  await expect(toast(page)).toHaveCount(1);
  await page.locator(".sb-row", { hasText: "Alpha chat" }).click();
  await expect(toast(page)).toHaveCount(0);
});

test("End agent in the tab's menu ends exactly that session and closes its tab", async ({ page }) => {
  await start(page);
  await page.locator(".sb-row", { hasText: "Alpha chat" }).click();
  await page.locator(".sb-row", { hasText: "Bravo chat" }).click();
  await page.locator(".doc-tab", { hasText: "Bravo chat" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "End agent\u2026" }).click();
  await dialog(page).getByRole("button", { name: "End agent" }).click();
  await expect(tabs(page)).toHaveText([/Alpha chat/]);
  expect(stops).toEqual([{ session: "bravo" }]);
  expect(closes).toEqual([]);
  await expect(toast(page)).toHaveCount(0);
});

test("End agent is in the sidebar's menu too, and a refusal is shown", async ({ page }) => {
  await start(page);
  refuseStop = true;
  const row = page.locator(".sb-row", { hasText: "Bravo chat" });
  await row.click({ button: "right" });
  await row.locator(".sb-menu button", { hasText: "End agent\u2026" }).click();
  await dialog(page).getByRole("button", { name: "End agent" }).click();
  await expect(toast(page)).toHaveText("Could not end the agent: The session changed.");
  expect(stops).toEqual([{ session: "bravo" }]);
});

test("\u00d7 on an idle shell's pane ends it without asking", async ({ page }) => {
  await start(page, { layout: consoleTab("p7") });
  await expect(tabs(page)).toHaveCount(1);
  await closeTab(page, "Pane p7");
  await expect(tabs(page)).toHaveCount(0);
  expect(closes).toEqual([{ url: "?server=tmux-work", body: { paneId: "p7", shell: "idle" } }]);
});

test("a shell with a running command asks once: Cancel stays, Keep running closes the tab, End ends it", async ({ page }) => {
  await start(page, { layout: consoleTab("p7") });
  shellReply = ({ shell }) => shell === "idle" ? { status: 409, json: { error: "A command is running in this shell.", code: "shell-busy" } } : { json: { ok: true } };
  await closeTab(page, "Pane p7");
  await expect(dialog(page)).toContainText("A command is running in this shell.");
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(tabs(page)).toHaveCount(1);
  await closeTab(page, "Pane p7");
  await dialog(page).getByRole("button", { name: "End", exact: true }).click();
  await expect(tabs(page)).toHaveCount(0);
  expect(closes.map((c) => (c.body as { shell: string }).shell)).toEqual(["idle", "idle", "any"]);
});

for (const [name, hook] of [["an older Hook, which cannot tell,", {}], ["a Hook that takes a paused job for idle", { shellClose: 1 }]] as const) test(`${name} is never asked to close before the person says so`, async ({ page }) => {
  await start(page, { hook, layout: consoleTab("p7") });
  await closeTab(page, "Pane p7");
  await expect(dialog(page)).toContainText("cannot tell whether something still runs");
  expect(closes).toEqual([]);
  await dialog(page).getByRole("button", { name: "Keep running" }).click();
  await expect(tabs(page)).toHaveCount(0);
  expect(closes).toEqual([]);
});

test("\u00d7 on a pane that runs an agent only closes the tab", async ({ page }) => {
  const doc = { kind: "console", computer: "This computer", server: "default", pane: "alpha" };
  await start(page, { layout: { docs: [doc], active: doc, focused: true } });
  await closeTab(page, "Pane alpha");
  await expect(tabs(page)).toHaveCount(0);
  await expect(toast(page)).toContainText("goes on in the background.");
  expect(closes).toEqual([]);
});

test("this app's own shell: idle closes at once, a running command is asked about", async ({ page }) => {
  await start(page);
  await page.locator(".sb-row", { hasText: "Alpha chat" }).click();
  await page.locator(".layout-more").click();
  await page.locator('[data-act="terminal"]').click();
  await expect(page.locator(".doc-tab", { hasText: "Shell" })).toHaveCount(1);
  await expect(page.locator(".term-host .xterm-rows, .term-host canvas").first()).toBeVisible();
  await page.waitForTimeout(1500); // the login shell reaches its prompt
  await closeTab(page, "Shell");
  await expect(page.locator(".doc-tab", { hasText: "Shell" })).toHaveCount(0);

  await page.locator(".layout-more").click();

  await page.locator('[data-act="terminal"]').click();
  await page.waitForTimeout(1500);
  await page.locator(".term-host").click();
  await page.keyboard.type("sleep 60\n");
  await page.waitForTimeout(500);
  await closeTab(page, "Shell");
  await expect(dialog(page)).toContainText("A command is still running in it.");
  await dialog(page).getByRole("button", { name: "End", exact: true }).click();
  await expect(page.locator(".doc-tab", { hasText: "Shell" })).toHaveCount(0);
  await expect(tabs(page)).toHaveCount(1);
});
