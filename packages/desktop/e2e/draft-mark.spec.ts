import { expect, test } from "@playwright/test";
import { chatRow, linkUi, openChat, overviewFrame, startHarness, type Harness } from "./helpers.js";

let h: Harness | undefined;
let unlinkUi: () => void;
test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => { unlinkUi(); });
test.afterEach(async () => { await h?.close(); h = undefined; });

const reply = [{ line: 1, raw: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Patched the login form." }] } } }];
const row = (page: import("@playwright/test").Page, title: string) => page.locator(".sb-row", { hasText: title });

test("an unsent draft marks its sidebar row once you leave the chat, and sending clears it", async ({ page }) => {
  h = await startHarness("draft-mark", { overviewFrames: [overviewFrame([chatRow("login", "Fix login", "idle"), chatRow("docs", "Write docs", "idle")])], transcriptFrames: reply });
  await openChat(page, h.url, "Fix login", "Patched the login form");
  await expect(page.locator(".sb-draft")).toHaveCount(0);

  const input = page.locator(".pc-input:visible");
  await input.fill("remember to add a test");
  const key = await page.evaluate(() => Object.keys(localStorage).find((k) => k.startsWith("phren.composer.draft.") && localStorage.getItem(k) === "remember to add a test") ?? "");
  expect(key).not.toBe("");
  // Shown on its own row too: the set only changes when a draft becomes empty or non-empty.
  await expect(row(page, "Fix login").locator(".sb-draft")).toBeVisible();

  await row(page, "Write docs").click();
  await expect(page.locator(".chat-title", { hasText: "Write docs" })).toBeVisible();
  await expect(row(page, "Fix login").locator(".sb-draft")).toBeVisible();
  await expect(row(page, "Write docs").locator(".sb-draft")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("draft-mark.png") });

  // Marks survive a reload for chats that are not open.
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(row(page, "Fix login").locator(".sb-draft")).toBeVisible();

  await row(page, "Fix login").click();
  await expect(page.locator(".pc-input:visible")).toHaveValue("remember to add a test");
  await page.locator(".pc-input:visible").press("Enter");
  await expect(page.locator(".pc-input:visible")).toHaveValue("");
  await row(page, "Write docs").click();
  await expect(page.locator(".sb-draft")).toHaveCount(0);

  // Another window changing a draft updates the mark through the storage event.
  const fire = (newValue: string) => page.evaluate(([k, v]) => window.dispatchEvent(new StorageEvent("storage", { key: k, newValue: v })), [key, newValue]);
  await fire("typed in another window");
  await expect(row(page, "Fix login").locator(".sb-draft")).toBeVisible();
  await fire("");
  await expect(page.locator(".sb-draft")).toHaveCount(0);

  // The 64 px icon strip has no room for the chip.
  await fire("typed again");
  await expect(row(page, "Fix login").locator(".sb-draft")).toBeVisible();
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await expect(page.locator(".sidebar.compact")).toBeVisible();
  await expect(page.locator(".sidebar.compact .sb-draft")).toBeHidden();
});

test("a reused terminal tab switches transcript, send target and draft together", async ({ page }) => {
  const chat = chatRow("tab", "First chat", "idle");
  const frame = (session: string, title: string) => overviewFrame([{
    ...chat, title, sessionId: session, target: { ...chat.target, session },
  }]);
  h = await startHarness("reuse", { overviewFrames: [frame("first", "First chat")], transcriptFrames: reply });
  await page.routeWebSocket("**/v1/status?**", socket => {
    socket.send(JSON.stringify({ agentStatus: { status: "idle" } }));
  });
  await openChat(page, h.url, "First chat", "Patched the login form");
  const input = page.locator(".pc-input");
  await input.fill("First draft");
  h.hook.pushOverview(frame("second", "Second chat"));
  await row(page, "Second chat").first().click();
  await expect(page.locator(".doc-tab")).toHaveCount(1);
  await expect(page.locator(".chat-title")).toHaveText("Second chat");
  await expect(input).toHaveValue("");
  await expect(page.locator(".ct-column")).toContainText("Patched the login form");
  h.hook.pushTranscript("second", { type: "append", source: "claude", startLine: 2, totalLines: 3,
    entries: [{ line: 2, raw: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Second reply" }] } } }] });
  await expect(page.locator(".ct-column")).toContainText("Second reply");
  await input.fill("Send to second");
  await input.press("Enter");
  await expect.poll(() => h!.hook.calls.find(c => c.path === "/v1/prompt")?.body).toMatchObject({ target: { session: "second" } });
  await input.fill("Second draft");
  h.hook.pushOverview(frame("first", "First chat"));
  await row(page, "First chat").first().click();
  await expect(input).toHaveValue("First draft");
  await expect(page.locator(".ct-column")).not.toContainText("Second reply");
  h.hook.pushOverview(frame("second", "Second chat"));
  await row(page, "Second chat").first().click();
  await expect(input).toHaveValue("Second draft");
});

for (const size of [32767, 32768]) {
  test(`a ${size}-byte paste survives closing and reopening its chat`, async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    h = await startHarness("paste", { overviewFrames: [overviewFrame([chatRow("paste", "Paste here", "idle")])], transcriptFrames: reply });
    await openChat(page, h.url, "Paste here", "Patched the login form");
    const input = page.locator(".pc-input");
    const text = "x".repeat(size);
    await page.evaluate(value => navigator.clipboard.writeText(value), text);
    await input.press("ControlOrMeta+v");
    const chip = page.locator(".pc-attach-document");
    if (size === 32768) await expect(chip).toContainText("pasted-text.txt");
    else await expect(input).toHaveValue(text);
    const reopen = async () => {
      await page.locator(".doc-tab.selected .doc-tab-close").click();
      await expect(input).toHaveCount(0);
      await row(page, "Paste here").first().click();
    };
    await reopen();
    if (size === 32768) {
      await expect(input).toHaveValue("");
      await chip.getByRole("button", { name: /Keep .* inline/ }).click();
      await reopen();
    }
    await expect(chip).toHaveCount(0);
    await expect(input).toHaveValue(text);
  });
}

test("Keep inline keeps a quota-limited paste across chat remounts", async ({ page }) => {
  h = await startHarness("quota-draft", { overviewFrames: [overviewFrame([chatRow("paste", "Paste here", "idle")])], transcriptFrames: reply });
  await openChat(page, h.url, "Paste here", "Patched the login form");
  const input = page.locator(".pc-input");
  const text = "q".repeat(32768);
  await input.evaluate((el, value) => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, data) {
      if (data.length >= 32768) throw new DOMException("Full", "QuotaExceededError");
      save.call(this, key, data);
    };
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", value);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  }, text);
  await page.getByRole("button", { name: "Keep pasted-text.txt inline" }).click();
  await expect(input).toHaveValue(text);
  await page.locator(".doc-tab.selected .doc-tab-close").click();
  await expect(input).toHaveCount(0);
  await row(page, "Paste here").first().click();
  await expect(input).toHaveValue(text);
  await expect(page.locator(".pc-attach-document")).toHaveCount(0);
});
