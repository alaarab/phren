import { expect, test, type Page } from "@playwright/test";
import { chatRow, linkUi, openApp, overviewFrame, startHarness, type Harness } from "./helpers.js";

// A private chat on the desktop: from the switch in New agent to its end, and that no word of it stays in the page or
// its storage. The Hook's side, with real processes, is packages/cli/src/bridge/private-chat.test.ts.

const WORD = "quokka-plans", ANSWER = "numbat-answer", FILE = "wombat-list";
const KEY = "k".repeat(43);
type Message = { id: string; role: string; text: string; state: string; revision: number; note?: string; files?: string[] };

let h: Harness, unlink: () => void, asked: Array<{ route: string; body: any }>, messages: Message[], revision: number, over: boolean, lose: boolean;
const ended = { status: 410, json: { error: "This private chat has ended.", code: "private-chat-ended" } };
const view = (after = 0) => ({ status: 200, json: { revision, busy: messages.some((one) => one.state === "answering"), messages: messages.filter((one) => one.revision > after) } });
const put = (message: Omit<Message, "revision">) => { const next = { ...message, revision: ++revision }; const at = messages.findIndex((one) => one.id === next.id && one.role === next.role); if (at < 0) messages.push(next); else messages[at] = next; };
const count = (route: string) => asked.filter((one) => one.route === route).length;

test.beforeAll(() => { unlink = linkUi(); });
test.afterAll(() => unlink());
test.beforeEach(async ({ page }) => {
  asked = []; messages = []; revision = 0; over = false; lose = false;
  const on = (route: string, answer: (body: any) => unknown) => ({ [`POST /v1/private-chat/${route}`]: async (_request: unknown, body: any) => { asked.push({ route, body }); return (over && route !== "options" && route !== "start" ? ended : await answer(body)) as any; } });
  const frame = overviewFrame([chatRow("s1", "Fix login", "idle")]) as any;
  frame.phren.capabilities = { ...frame.phren.capabilities, privateChat: 1 };
  h = await startHarness("private", { overviewFrames: [frame], routes: {
    ...on("options", () => ({ status: 200, json: { available: true, computer: "This computer", models: [{ id: "model-server/sample", name: "Sample 32B" }], serverLog: "unchecked", idleMinutes: 30 } })),
    ...on("start", () => ({ status: 200, json: { key: KEY, model: "model-server/sample", name: "Sample 32B", computer: "This computer", serverLog: "unchecked", idleMinutes: 30 } })),
    ...on("read", async (body) => { for (let i = 0; i < 20 && body.wait && revision <= body.after && !over; i++) await new Promise((done) => setTimeout(done, 50)); return over ? ended : view(body.after); }),
    ...on("say", (body) => {
      if (!messages.some((one) => one.id === body.id)) { put({ id: body.id, role: "user", text: body.text, state: "done", ...(body.files.length ? { files: body.files.map((one: any) => one.name) } : {}) }); put({ id: body.id, role: "assistant", text: "", state: "answering" }); }
      if (lose) { lose = false; return { status: 502, json: { error: `lost ${WORD}` } }; }
      return view();
    }),
    ...on("stop", () => { const last = messages.at(-1)!; put({ ...last, state: "stopped" }); return view(); }),
    ...on("again", () => view()),
    ...on("end", () => { over = true; return { status: 200, json: { ended: true } }; }),
  } as any });
  await openApp(page, h.url);
});
test.afterEach(async ({ page }) => { over = true; await page.close(); await h?.close(); });

async function start(page: Page) {
  await page.locator("#list-new").click();
  await page.getByRole("checkbox", { name: /Private/ }).check();
  await expect(page.getByLabel("Private chat model")).toHaveValue("model-server/sample");
  await page.getByRole("button", { name: "Start private chat" }).click();
  await expect(page.locator(".pc-panel")).toBeVisible();
}
/** Everything the browser keeps for this page, and the page itself. */
const kept = (page: Page) => page.evaluate(async () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, (await indexedDB.databases()).map((one) => one.name), await caches.keys(), location.href, document.title, history.state]));
const clean = (text: string) => { for (const word of [WORD, ANSWER, FILE, KEY]) expect(text).not.toContain(word); };

test("a private chat starts from New agent, and nothing of it stays", async ({ page }, info) => {
  await page.locator("#list-new").click();
  const sheet = page.locator(".launch-sheet");
  await page.getByRole("checkbox", { name: /Private/ }).check();
  await expect(sheet.locator(".launch-title")).toHaveText("Private chat");
  await expect(sheet.getByLabel("Project")).toBeHidden();
  // What nobody can promise is one tap away.
  const limit = sheet.getByText("Phren doesn’t check whether it keeps a log");
  await expect(limit).toBeHidden();
  await sheet.getByText("What this means").click();
  await expect(limit).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Start private chat" })).toBeEnabled();
  await page.screenshot({ path: info.outputPath("1-switch.png") });
  await sheet.getByRole("button", { name: "Start private chat" }).click();

  const panel = page.locator(".pc-panel"), input = page.getByLabel("Private message");
  await expect(panel.locator(".pc-sub")).toHaveText("Sample 32B on This computer");
  await expect(input).toBeFocused();
  await page.screenshot({ path: info.outputPath("2-empty.png") });
  await panel.locator("input[type=file]").setInputFiles([{ name: `${FILE}.txt`, mimeType: "text/plain", buffer: Buffer.from(FILE) }]);
  await input.fill(`About ${WORD}`);
  await input.press("Enter");
  await expect(panel.locator(".pc-message.user")).toContainText(WORD);
  await expect(panel.getByText("Thinking…")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Stop" })).toBeVisible();
  put({ id: messages[0]!.id, role: "assistant", text: `Here is the **${ANSWER}**:\n\n1. Pack the tent\n2. Book the train\n\n\`\`\`sh\necho ready\n\`\`\``, state: "done" });
  await expect(panel.locator(".pc-message.assistant strong")).toHaveText(ANSWER);
  await expect(panel.locator(".pc-file")).toHaveText(`${FILE}.txt`);
  await input.fill(`half typed ${WORD}`);
  await page.screenshot({ path: info.outputPath("3-chat.png") });
  clean(await kept(page));

  // Hidden: a mark stays, and nothing counts as a screen any more.
  await input.press("Escape");
  const question = page.getByRole("dialog", { name: "End this private chat?" });
  await page.screenshot({ path: info.outputPath("4-question.png") });
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();
  await question.getByRole("button", { name: "Hide" }).click();
  await expect(panel).toBeHidden();
  await page.waitForTimeout(1_300);
  const reads = count("read");
  await page.waitForTimeout(1_500);
  expect(count("read")).toBe(reads);
  await page.screenshot({ path: info.outputPath("4-hidden.png") });
  await page.locator(".pc-chip").click();
  await expect(panel).toContainText(ANSWER);
  await expect(input).toHaveValue(`half typed ${WORD}`);

  // One tap ends it, here at once and on the computer.
  await panel.getByRole("button", { name: "End now" }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.locator(".pc-chip")).toHaveCount(0);
  await expect.poll(() => count("end")).toBe(1);
  clean(await page.content()); clean(await kept(page));
});

test("a lost answer is sent again as the same message, and the Hook's words are not shown", async ({ page }) => {
  await start(page);
  const input = page.getByLabel("Private message");
  lose = true;
  await input.fill(WORD); await input.press("Enter");
  await expect(page.locator(".pc-status")).toHaveText("The computer did not answer. Try again.");
  await expect(input).toHaveValue(WORD);
  put({ id: messages[0]!.id, role: "assistant", text: "Yes", state: "done" });
  await expect(page.locator(".pc-send")).toHaveText("Send");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  const said = asked.filter((one) => one.route === "say");
  expect(said).toHaveLength(2);
  expect(said[1]!.body).toEqual(said[0]!.body);
  await expect(page.locator(".pc-message.user")).toHaveCount(1);
});

test("one that ended elsewhere says so and forgets its words", async ({ page }, info) => {
  await start(page);
  const input = page.getByLabel("Private message");
  await input.fill(WORD); await input.press("Enter");
  await expect(page.locator(".pc-message.user")).toContainText(WORD);
  over = true;
  await expect(page.getByText("This private chat has ended. Nothing of it was kept.")).toBeVisible({ timeout: 5_000 });
  clean(await page.content());
  await page.screenshot({ path: info.outputPath("5-ended.png") });
  await page.getByRole("button", { name: "Close" }).click();
  await expect(page.locator(".pc-layer")).toHaveCount(0);
});

test("leaving the page ends it, and the page comes back without it", async ({ page }) => {
  await start(page);
  await page.getByLabel("Private message").fill(WORD); await page.getByLabel("Private message").press("Enter");
  await expect(page.locator(".pc-message.user")).toContainText(WORD);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect.poll(() => count("end")).toBe(1);
  await expect(page.locator("#list-new")).toBeVisible();
  clean(await page.content()); clean(await kept(page));
});

test("an open chat without a message waits for news instead of asking on and on", async ({ page }) => {
  await start(page);
  await page.waitForTimeout(900);
  expect(count("read")).toBeGreaterThan(0);
  expect(count("read")).toBeLessThanOrEqual(2);
});

test("an app that cannot promise it says why, and starts none", async ({ page }) => {
  await page.locator("#list-new").click();
  await page.getByRole("checkbox", { name: /Private/ }).check();
  await expect(page.getByLabel("Private chat model")).toHaveValue("model-server/sample");
  await page.evaluate(() => { (window as any).phrenDesktop = { ...(window as any).phrenDesktop, privateChat: async () => false }; });
  await page.getByRole("button", { name: "Start private chat" }).click();
  await expect(page.locator(".launch-sheet").getByText("This app cannot promise that a crash writes nothing of the chat to disk")).toBeVisible();
  expect(count("start")).toBe(0);
});
