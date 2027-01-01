// The chat pane keeps what the reader has open, typed and scrolled to while frames arrive.
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { chatRow, linkUi, openChat, overviewFrame, startHarness, type Harness } from "./helpers.js";

let h: Harness | undefined;
let unlinkUi: () => void;
test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => { unlinkUi(); });
test.afterEach(async () => { await h?.close(); h = undefined; });

type Entry = { line: number; raw: unknown };
const user = (line: number, text: string): Entry => ({ line, raw: { type: "user", uuid: `u${line}`, message: { role: "user", content: text } } });
const reply = (line: number, text: string): Entry => ({ line, raw: { type: "assistant", uuid: `a${line}`, message: { role: "assistant", content: [{ type: "text", text }] } } });
const call = (line: number, id: string, command: string): Entry => ({ line, raw: { type: "assistant", uuid: `a${line}`, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } } });
const result = (line: number, id: string, content: unknown): Entry => ({ line, raw: { type: "user", uuid: `r${line}`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } } });
const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "eA==" } };
const PARAGRAPH = "A line of the reply that is long enough to wrap in the column at least once, so the transcript is taller than the window. ".repeat(4);
const paragraphs = (from: number, count: number, name = "Reply") => Array.from({ length: count }, (_, i) => reply(from + i, `${name} ${i}. ${PARAGRAPH}`));

const append = (entries: Entry[]) => ({ type: "append", source: "claude", startLine: entries[0].line, totalLines: entries[entries.length - 1].line + 1, entries });
const push = (entries: Entry[]) => h!.hook.pushTranscript(undefined, append(entries));

async function start(page: Page, transcriptFrames: Entry[], text: string, options: object = {}) {
  h = await startHarness("chat-perf", { overviewFrames: [overviewFrame([chatRow("one", "First chat", "working"), chatRow("two", "Second chat", "idle")])], transcriptFrames, ...options });
  await openChat(page, h.url, "First chat", text);
}

/** Where the view stands: how far the bottom is, and where the row holding `text` starts below the view's top. */
const place = (page: Page, text?: string) => page.evaluate((wanted) => {
  const scroll = document.querySelector(".ct-scroll")!;
  const row = wanted ? [...scroll.querySelectorAll("[data-row-id]")].find((el) => el.textContent!.includes(wanted)) : null;
  return {
    fromBottom: Math.round(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight),
    top: row ? Math.round(row.getBoundingClientRect().top - scroll.getBoundingClientRect().top) : null,
  };
}, text);
/** Scroll the row holding `text` to the top of the view, as the reader. */
async function readFrom(page: Page, text: string) {
  await page.evaluate((wanted) => {
    const scroll = document.querySelector(".ct-scroll")!;
    const row = [...scroll.querySelectorAll("[data-row-id]")].find((el) => el.textContent!.includes(wanted))!;
    scroll.scrollTop += row.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
  }, text);
  await expect(page.locator(".ct-jump")).toBeVisible();
}

test("typing a prompt of several lines keeps the transcript at its latest message", async ({ page }) => {
  await start(page, [user(1, "Go"), ...paragraphs(2, 12)], "Reply 11.");
  await expect.poll(async () => (await place(page)).fromBottom).toBe(0);
  await page.locator(".pc-input").click();
  const oneLine = (await page.locator(".pc-input").boundingBox())!.height;
  for (let i = 0; i < 6; i++) {
    await page.keyboard.type("word");
    await page.keyboard.press("Shift+Enter");
    await page.waitForTimeout(50);
  }
  await page.keyboard.type("end", { delay: 40 });
  expect((await page.locator(".pc-input").boundingBox())!.height).toBeGreaterThan(oneLine + 60);
  expect((await place(page)).fromBottom).toBe(0);
  await expect(page.locator(".ct-jump")).toBeHidden();
  for (let i = 0; i < 20; i++) await page.keyboard.press("Shift+Enter");
  expect((await page.locator(".pc-input").boundingBox())!.height).toBe(180);
  await page.locator(".pc-input").fill("");
  expect((await page.locator(".pc-input").boundingBox())!.height).toBe(oneLine);
});

test("a call opened while it runs stays open when its result lands and when it joins a run", async ({ page }) => {
  await start(page, [user(1, "Go"), ...paragraphs(2, 12), call(20, "c1", "make first")], "Reply 11.");
  const open = page.locator(".ct-toolbox-body:not([hidden])");
  // The last row at the bottom of the view: the "Latest messages" pill must not take the click's release.
  await page.locator(".ct-toolrow").last().click();
  await expect(open).toHaveCount(1);
  await expect(page.locator(".ct-jump")).toBeVisible();
  push([result(21, "c1", "first output")]);
  await expect(open).toContainText("first output");
  await expect(page.locator(".ct-toolrow")).toBeFocused();
  push([call(22, "c2", "make second"), result(23, "c2", "second output")]);
  await expect(page.locator(".ct-run")).toHaveCount(1);
  await expect(open).toHaveCount(2); // the run, and the call that was open inside it
  await expect(open.last()).toContainText("first output");
  await expect(open.last()).not.toContainText("second output");
});

test("a reader scrolled up keeps their turn when a new prompt arrives, until they return to the bottom", async ({ page }) => {
  await start(page, [user(1, "First prompt"), ...paragraphs(2, 10, "Alpha"), user(20, "Second prompt"), ...paragraphs(21, 6, "Beta")], "Beta 5.");
  await readFrom(page, "Alpha 5.");
  const before = await place(page, "Alpha 5.");
  push([user(30, "Third prompt"), ...paragraphs(31, 3, "Gamma")]);
  await expect(page.locator(".ct-column")).toContainText("Gamma 2.");
  expect((await place(page, "Alpha 5.")).top).toBe(before.top);
  await page.locator(".ct-jump").click();
  push([reply(40, "Delta.")]);
  await expect(page.locator(".ct-column")).toContainText("Delta.");
  await expect(page.locator(".ct-column")).not.toContainText("Alpha 5.");
  await expect(page.locator(".ct-fold")).toContainText("previous messages");
});

test("a picture loading above the view does not move what is being read, and a rebuilt row does not fetch it again", async ({ page }) => {
  let blobs = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="240"><rect width="300" height="240" fill="gray"/></svg>`;
  await page.route("**/v1/transcripts/blob?**", async (route) => { blobs += 1; await held; await route.fulfill({ contentType: "image/svg+xml", body: svg }); });
  await start(page, [user(1, "Go"), ...paragraphs(2, 3, "Alpha"), call(5, "c1", "shot"), result(6, "c1", [image]), ...paragraphs(7, 12, "Beta")], "Beta 11.");
  await readFrom(page, "Beta 0.");
  await expect.poll(() => blobs).toBe(1);
  const before = await place(page, "Beta 0.");
  release();
  await expect(page.locator(".ct-image.loaded")).toHaveCount(1);
  await page.waitForTimeout(100);
  expect((await place(page, "Beta 0.")).top).toBe(before.top);

  const thumb = await page.locator(".ct-image").elementHandle();
  push([{ line: 30, raw: { type: "user", uuid: "r30", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "more" }] } } }]);
  push([reply(31, "Settled.")]);
  await expect(page.locator(".ct-column")).toContainText("Settled.");
  expect(await thumb!.evaluate((el) => el.isConnected)).toBe(true);
  expect(blobs).toBe(1);
});

test("a reconnect resumes after the last line, keeping the older pages and the reader's place", async ({ page }) => {
  const all = [user(0, "Go"), ...paragraphs(1, 39)];
  const sockets: { url: string; ws: WebSocketRoute }[] = [];
  // The Hook's cursor contract (server-stream.ts): with `afterLine` only later rows, without a reset; else its newest page.
  await page.routeWebSocket("**/v1/transcripts?**", (ws) => {
    sockets.push({ url: ws.url(), ws });
    const after = new URL(ws.url()).searchParams.get("afterLine");
    const entries = after === null ? all.slice(-10) : all.filter((entry) => entry.line > Number(after));
    ws.send(JSON.stringify({ type: "backlog", source: "claude", session: "one", entries, totalLines: all.length, startLine: after === null ? all.length - 10 : Number(after) + 1, hasMore: true, reset: after === null }));
  });
  await start(page, all, "Reply 38.", { routes: {
    "GET /v1/transcripts/history": () => ({ json: { type: "older", source: "claude", session: "one", entries: all.slice(0, 30), totalLines: all.length, startLine: 0, hasMore: false } }),
  } });
  await page.locator(".ct-scroll").evaluate((el) => { el.scrollTop = 0; });
  await expect(page.locator(".ct-column")).toContainText("Reply 5.");
  await readFrom(page, "Reply 5.");
  const before = await place(page, "Reply 5.");
  all.push(reply(40, "Written while away."));
  await sockets[0].ws.close();
  await expect(page.locator(".ct-column")).toContainText("Written while away.");
  expect(sockets).toHaveLength(2);
  expect(new URL(sockets[0].url).searchParams.get("afterLine")).toBeNull();
  expect(new URL(sockets[1].url).searchParams.get("afterLine")).toBe("39");
  expect((await place(page, "Reply 5.")).top).toBe(before.top);
});

test("a repeated or barely changed status frame leaves the pane's elements alone", async ({ page }) => {
  let status: WebSocketRoute | undefined;
  const frame = { type: "agentStatus", status: "working", contextPercent: 40, pendingApproval: null };
  await page.routeWebSocket("**/v1/status?**", (ws) => { status = ws; ws.send(JSON.stringify(frame)); });
  await start(page, [
    user(1, "Go"), { line: 2, raw: { type: "assistant", uuid: "a2", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "npm run watch", description: "Watch the build", run_in_background: true } }] } } },
    result(3, "c1", "Command running in background with ID: b1"), reply(4, "Watching."),
  ], "Watching.");
  await expect(page.locator(".chat-context-ring svg")).toHaveCount(1);
  await page.locator(".pc-bg-head").click();
  const time = await page.locator(".pc-bg-state").innerText();
  await page.evaluate(() => {
    const w = window as unknown as { changed: string[] };
    w.changed = [];
    new MutationObserver((records) => { for (const r of records) for (const n of [...r.addedNodes, ...r.removedNodes]) if (n.nodeType === 1) w.changed.push((n as Element).getAttribute("class") || n.nodeName); })
      .observe(document.querySelector(".chat-pane")!, { childList: true, subtree: true });
  });
  for (let i = 0; i < 3; i++) status!.send(JSON.stringify(frame));
  status!.send(JSON.stringify({ ...frame, branch: "topic" }));
  // The running job's time still moves.
  await expect(page.locator(".pc-bg-state")).not.toHaveText(time);
  expect(await page.evaluate(() => (window as unknown as { changed: string[] }).changed)).toEqual([]);
  status!.send(JSON.stringify({ ...frame, contextPercent: 41, status: "idle" }));
  await expect(page.locator(".chat-context-ring")).toHaveAttribute("title", "41% of context used");
  await expect(page.locator(".pc-primary")).toHaveAttribute("title", "Send");
});

test("the workers list keeps its confirm and rows while the same tree is polled", async ({ page }) => {
  let status: WebSocketRoute | undefined;
  await page.routeWebSocket("**/v1/status?**", (ws) => { status = ws; ws.send(JSON.stringify({ type: "agentStatus", status: "working" })); });
  const agents = [
    { id: "run", provider: "claude", path: "/w/run", state: "running", startedAt: new Date(Date.now() - 5000).toISOString(), fanout: { resumable: true }, children: [] },
    { id: "fin", provider: "claude", path: "/w/fin", state: "completed", startedAt: "2026-10-01T00:00:00Z", finishedAt: "2026-10-01T00:01:00Z", fanout: { resumable: true }, children: [] },
  ];
  let polls = 0;
  await start(page, [user(1, "Go"), reply(2, "Working.")], "Working.", { routes: { "GET /v1/subagents": () => { polls += 1; return { json: { agents } }; } } });
  await page.locator('.pc-icon[title="Workers"]').click();
  await page.getByRole("button", { name: "Clear finished" }).click();
  await expect(page.locator(".chat-work-row")).toHaveCount(2);
  const row = await page.locator(".chat-work-row").first().elementHandle();
  const running = page.locator(".chat-work-state.running");
  const time = await running.innerText();
  const seen = polls;
  await expect.poll(() => { status!.send(JSON.stringify({ type: "agentStatus", status: "working" })); return polls; }, { timeout: 15_000, intervals: [1000] }).toBeGreaterThan(seen + 1);
  await expect(running).not.toHaveText(time);
  await expect(page.locator(".chat-work-confirm")).toBeVisible();
  expect(await row!.evaluate((el) => el.isConnected)).toBe(true);
  // Once answered, a tree that did change is drawn.
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  agents.pop();
  await expect.poll(async () => { status!.send(JSON.stringify({ type: "agentStatus", status: "working" })); return page.locator(".chat-work-row").count(); }, { timeout: 15_000, intervals: [1000] }).toBe(1);
});

test("leaving a chat scrolled up and coming back keeps the reader's place", async ({ page }) => {
  await start(page, [user(1, "Go"), ...paragraphs(2, 12)], "Reply 11.");
  await readFrom(page, "Reply 5.");
  const before = await place(page, "Reply 5.");
  await page.locator('.section-pill[data-section="home"]').click();
  await expect(page.locator(".ct-scroll")).toBeHidden();
  push([reply(30, "Written meanwhile.")]);
  await page.waitForTimeout(200);
  await page.locator('.section-pill[data-section="agents"]').click();
  await expect(page.locator(".ct-column")).toContainText("Written meanwhile.");
  await expect.poll(async () => (await place(page, "Reply 5.")).top).toBe(before.top);
});

test("Clear finished resets even when a different worker replaces the finished one", async ({ page }) => {
  let status: WebSocketRoute | undefined;
  const frame = JSON.stringify({ type: "agentStatus", status: "working" });
  await page.routeWebSocket("**/v1/status?**", (ws) => { status = ws; ws.send(frame); });
  const agent = { id: "first", provider: "claude", path: "/w/first", state: "completed", fanout: { resumable: true }, children: [] };
  await start(page, [user(1, "Go"), reply(2, "Working.")], "Working.", {
    routes: { "GET /v1/subagents": () => ({ json: { agents: [agent] } }) },
  });
  await page.locator('.pc-icon[title="Workers"]').click();
  await page.getByRole("button", { name: "Clear finished" }).click();
  await expect(page.locator(".chat-work-confirm")).toBeVisible();
  agent.id = "second";
  await expect.poll(async () => {
    status!.send(frame);
    return page.locator(".chat-work-confirm").count();
  }, { timeout: 15_000, intervals: [1000] }).toBe(0);
  await expect(page.getByRole("button", { name: "Clear finished" })).toBeVisible();
});

test("Latest returns from beyond the history limit, follows replies and exports every page", async ({ page, context }) => {
  test.setTimeout(90_000);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const all = Array.from({ length: 5000 }, (_, i) => i % 2 ? reply(i + 1, `Answer ${i + 1}.`) : user(i + 1, `Question ${i + 1}.`));
  const sockets: string[] = [];
  page.on("websocket", socket => { if (socket.url().includes("/v1/transcripts?")) sockets.push(socket.url()); });
  await page.routeWebSocket("**/v1/status?**", socket => {
    socket.send(JSON.stringify({ agentStatus: { status: "idle" } }));
  });
  await start(page, all, "Answer 5000.", { transcriptPageSize: 2000 });
  const column = page.locator(".ct-column");
  await page.locator(".ct-fold").click();
  const scroll = page.locator(".ct-scroll");
  for (const first of [1001, 1]) {
    // Let the scroll handler leave the top edge before reaching it again.
    await scroll.evaluate(el => { el.scrollTop = 100; el.dispatchEvent(new Event("scroll")); });
    await scroll.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
    await expect(column).toContainText(`Question ${first}.`, { timeout: 20_000 });
  }
  await expect(column).not.toContainText("Answer 5000.");
  const copy = async (count: number) => {
    await page.locator(".chat-more").click();
    await page.getByRole("menuitem", { name: "Copy as Markdown" }).click();
    await expect(page.locator(".pt-toast", { hasText: new RegExp(`Copied ${count} messages`) })).toBeVisible({ timeout: 15_000 });
    const markdown = await page.evaluate(() => navigator.clipboard.readText());
    expect(markdown).toContain("Question 1.");
    expect(markdown).toContain("Answer 5000.");
    expect(markdown).not.toContain("Earlier messages not included");
    return markdown;
  };
  await copy(5000);
  await expect(column).not.toContainText("Answer 5000.");
  await page.locator(".ct-jump").click();
  await expect(column).toContainText("Answer 5000.", { timeout: 15_000 });
  expect(sockets).toHaveLength(2);
  expect(new URL(sockets[1]).searchParams.has("afterLine")).toBe(false);
  await page.locator(".pc-input").fill("One more question");
  await page.locator(".pc-input").press("Enter");
  await expect.poll(() => h!.hook.calls.some(c => c.path === "/v1/prompt")).toBe(true);
  const added = [user(5001, "One more question"), reply(5002, "One more answer")];
  all.push(...added);
  push(added);
  await expect(column).toContainText("One more answer");
  await expect(page.locator(".ct-jump")).toBeHidden();
  expect(await copy(5002)).toContain("One more answer");
});

test("the background list holds what still runs, and nothing once it has finished", async ({ page }) => {
  const job = (line: number, id: string, description: string): Entry => ({ line, raw: { type: "assistant", uuid: `j${line}`, timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "sleep 90", description, run_in_background: true } }] } } });
  const ended = (line: number, id: string): Entry => ({ line, raw: { type: "user", uuid: `n${line}`, phrenBackground: true, message: { role: "user",
    content: `<task-notification>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n<summary>Done</summary>\n</task-notification>` } } });
  let socket: WebSocketRoute | undefined;
  const entries = [user(1, "Go"), job(2, "c1", "First build"), result(3, "c1", "Command running in background with ID: b1"),
    job(4, "c2", "Second build"), result(5, "c2", "Command running in background with ID: b2"), ended(6, "c1"), reply(7, "One of them is done.")];
  await page.routeWebSocket("**/v1/transcripts?**", (ws) => { socket = ws;
    ws.send(JSON.stringify({ type: "backlog", source: "claude", session: "one", entries, totalLines: 7, startLine: 0, hasMore: false, reset: true })); });
  await start(page, entries, "One of them is done.");
  const list = page.locator(".pc-background");
  await expect(list.locator(".pc-bg-count")).toHaveText("1 running");
  await list.locator(".pc-bg-head").click();
  await expect(list.locator(".pc-bg-label")).toHaveText(["Second build"]);
  socket!.send(JSON.stringify({ type: "append", source: "claude", session: "one", entries: [ended(8, "c2")], totalLines: 8 }));
  await expect(list).toBeHidden();
});

test("a short last turn does not leave the view half empty while earlier ones are folded", async ({ page }) => {
  const entries: Entry[] = [];
  for (let turn = 0; turn < 30; turn += 1) entries.push(user(turn * 2 + 1, `Question ${turn}`), reply(turn * 2 + 2, `Answer ${turn}.`));
  await start(page, entries, "Answer 29.");
  await expect.poll(() => page.evaluate(() => document.querySelector<HTMLElement>(".ct-column")!.offsetHeight >= document.querySelector(".ct-scroll")!.clientHeight)).toBe(true);
  await expect(page.locator(".ct-fold")).toBeVisible(); // filled, not everything drawn
});
