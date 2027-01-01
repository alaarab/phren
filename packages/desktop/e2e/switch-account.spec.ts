import { expect, type Page, test } from "@playwright/test";
import { chatRow, linkUi, overviewFrame, showDone, startHarness, type Harness } from "./helpers.js";

let h: Harness | undefined;
let unlinkUi: () => void;
test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => { unlinkUi(); });
test.afterEach(async () => { await h?.close(); h = undefined; });

const fix = chatRow("fix", "Fix login", "idle", { account: { id: "default", label: "Team" } });
const codex = chatRow("cdx", "Codex chat", "idle", { agent: "codex", target: { server: "default", workspace: "1", tab: "cdx", pane: "cdx", source: "codex", session: "cdx" } });
const accounts = [
  { id: "default", label: "Team", signedIn: true, usable: true },
  { id: "gmail", label: "Personal Max", signedIn: true, usable: true },
  { id: "max", label: "Second Max", signedIn: true, usable: true },
  { id: "spare", label: "Spare", signedIn: false, usable: false, reason: "Not signed in" },
];

async function start(page: Page, capabilities: Record<string, unknown>, onUsage = () => {}, routes: Record<string, () => { json: unknown }> = {}) {
  const frame = overviewFrame([fix, codex]);
  frame.phren.capabilities = { ...frame.phren.capabilities, moveNewChat: true, ...capabilities };
  let polls = 0;
  h = await startHarness("switch-account", {
    overviewFrames: [frame],
    routes: {
      "GET /v1/health": () => ({ json: { ok: true, capabilities: frame.phren.capabilities } }),
      "GET /v1/harnesses": () => ({ json: { harnesses: [{ source: "claude", installed: true, usable: true, accounts }, { source: "codex", installed: true, usable: true }] } }),
      "POST /v1/sessions/move": (_req: unknown, body: unknown) => ({ json: { ok: true, move: { id: (body as { id: string }).id, state: "exiting", continuation: "resume" } } }),
      "GET /v1/sessions/move": () => ({ json: { move: { state: (polls += 1) < 2 ? "launching" : "moved", continuation: "resume" } } }),
      ...routes,
    },
  });
  const reset = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const row = (account: string, used: number) => ({ id: `claude-${account}`, harness: "claude", name: "Claude", account,
    computers: [{ name: "This computer", account }], windows: [{ id: "five_hour", name: "5-hour", usedPercent: used, resetsAt: reset, exhausted: used >= 100 }] });
  await page.route("**/api/usage", (route) => { onUsage(); return route.fulfill({ json: { accounts: [row("default", 100), row("gmail", 30), row("max", 100)],
    computers: ["This computer"], noData: [], unreachable: [], at: new Date().toISOString() } }); });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await page.locator('.section-pill[data-section="agents"]').click();
  await showDone(page);
}

test("Switch account is the Claude chat's first menu item and resumes the same conversation on the picked account", async ({ page }) => {
  await start(page, { moveResume: true });
  await page.locator(".sb-row", { hasText: "Fix login" }).click();
  await page.locator(".chat-more").click();
  await expect(page.locator(".chat-menu button").first()).toHaveText("Switch account…");
  await page.locator(".chat-menu button").first().click();
  const sheet = page.getByRole("dialog", { name: "Switch account" });
  const rows = sheet.locator(".switch-account-row");
  await expect(rows).toHaveCount(4);
  // The chat's own account first, then room, then the ones that can't take it.
  await expect(rows.nth(0)).toContainText("Team · current");
  await expect(rows.nth(0)).toBeDisabled();
  await expect(rows.nth(1)).toContainText("Personal Max");
  await expect(rows.nth(1)).toContainText("70% left of 5-hour");
  await expect(rows.nth(1)).toBeEnabled();
  await expect(sheet.locator('.switch-account-row[data-account="max"]')).toContainText(/Out of usage · resets/);
  await expect(sheet.locator('.switch-account-row[data-account="max"]')).toBeDisabled();
  await expect(sheet.locator('.switch-account-row[data-account="spare"]')).toBeDisabled();
  await expect(sheet.locator(".move-copy-command")).toHaveText("CLAUDE_CONFIG_DIR=~/.claude-spare claude /login");
  await page.waitForTimeout(200);
  await sheet.screenshot({ path: test.info().outputPath("switch-account.png") });
  await rows.nth(1).click();
  await expect.poll(() => h!.hook.calls.filter((c) => c.method === "POST" && c.path === "/v1/sessions/move").length).toBe(1);
  expect(h!.hook.calls.find((c) => c.method === "POST" && c.path === "/v1/sessions/move")!.body)
    .toEqual({ target: fix.target, to: { harness: "claude", account: "gmail" }, continuation: "resume", id: expect.any(String) });
  await expect(sheet.locator(".launch-status")).toHaveText("Switched", { timeout: 10_000 });
});

test("Continue in lists a computer that is too busy to say what it can run as busy", async ({ page }) => {
  await start(page, { moveToComputer: true }, undefined, { "GET /v1/sessions/move/computers": () => ({ json: { localClaudeLogins: 1, computers: [
    { name: "This computer", computerId: "test-computer", self: true, online: true, hasCheckout: true, harnesses: [{ source: "claude", usable: true, accounts: [{ id: "default", label: "Personal", usable: true, fiveHourLeft: 62, weekLeft: 48 }] }] },
    { name: "Studio", computerId: "sample-studio", self: false, online: true, hasCheckout: true, harnessesPending: true, harnesses: [{ source: "claude", usable: false, accounts: [{ id: "work", label: "Work", usable: false }] }] },
  ] } }) });
  const row = page.locator(".sb-row", { hasText: "Codex chat" });
  await row.hover();
  await row.locator(".sb-more").click();
  await row.locator(".sb-menu button", { hasText: "Continue in…" }).click();
  const sheet = page.getByRole("dialog", { name: "Continue in another agent" });
  const busy = sheet.locator(".move-destination", { hasText: "Studio" });
  await expect(busy).toContainText("Work");
  await page.waitForTimeout(200);
  await sheet.screenshot({ path: test.info().outputPath("continue-busy.png") });
  await expect(busy).toContainText("Busy, try again in a moment");
  await expect(busy).toBeDisabled();
});

test("the out-of-usage card's Switch opens Switch account for a Claude chat", async ({ page }) => {
  await start(page, { moveResume: true });
  await page.locator(".sb-row", { hasText: "Fix login" }).click();
  const warning = page.getByRole("region", { name: /Claude is at/ });
  await warning.getByRole("button", { name: "Switch", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Switch account" })).toBeVisible();
  await expect(page.locator(".switch-account-row")).toHaveCount(4);
});

test("an older Hook says so, and other agents stay one click away", async ({ page }) => {
  await start(page, {});
  const row = page.locator(".sb-row", { hasText: "Fix login" });
  await row.hover();
  await row.locator(".sb-more").click();
  await row.locator(".sb-menu button", { hasText: "Switch account…" }).click();
  const sheet = page.getByRole("dialog", { name: "Switch account" });
  await expect(sheet).toContainText("can't switch accounts without a hand-off yet");
  await expect(sheet.locator(".switch-account-row")).toHaveCount(0);
  await sheet.getByRole("button", { name: "Other agents and computers…" }).click();
  await expect(page.getByRole("dialog", { name: "Continue in another agent" })).toBeVisible();
});

test("a chat in another harness keeps Continue in…", async ({ page }) => {
  await start(page, { moveResume: true });
  const row = page.locator(".sb-row", { hasText: "Codex chat" });
  await row.hover();
  await row.locator(".sb-more").click();
  await expect(row.locator(".sb-menu button", { hasText: "Continue in…" })).toBeVisible();
  await expect(row.locator(".sb-menu button", { hasText: "Switch account…" })).toHaveCount(0);
  await page.locator(".sb-row", { hasText: "Codex chat" }).click();
  await page.locator(".chat-more").click();
  await expect(page.locator(".chat-menu button", { hasText: "Switch account…" })).toHaveCount(0);
});

test("a usage refresh keeps focus on the account it was on", async ({ page }) => {
  let usageCalls = 0;
  await page.clock.install();
  await start(page, { moveResume: true }, () => { usageCalls += 1; });
  await page.locator(".sb-row", { hasText: "Fix login" }).click();
  await page.locator(".chat-more").click();
  await page.locator(".chat-menu button").first().click();
  const sheet = page.getByRole("dialog", { name: "Switch account" });
  const gmail = sheet.locator('.switch-account-row[data-account="gmail"]');
  await expect(gmail).toBeEnabled();
  await gmail.focus();
  const before = usageCalls;
  await page.clock.runFor(61_000);
  await expect.poll(() => usageCalls).toBeGreaterThan(before);
  await page.waitForTimeout(200);
  await expect(sheet.locator('.switch-account-row[data-account="gmail"]')).toBeFocused();
});
