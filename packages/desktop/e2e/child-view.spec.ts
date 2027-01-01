import { expect, test, type Page } from "@playwright/test";
import { chatRow, linkUi, openChat, overviewFrame, startHarness, type Harness } from "./helpers.js";

let harness: Harness | undefined;
let unlink: () => void;
test.beforeAll(() => { unlink = linkUi(); });
test.afterAll(() => unlink());
test.afterEach(async () => { await harness?.close(); harness = undefined; });

const said = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }] } });
const asked = (uuid: string, text: string) => ({ type: "user", uuid, message: { role: "user", content: text } });
const call = (uuid: string, id: string, name: string, input: object) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const result = (uuid: string, id: string, content: string) => ({ type: "user", uuid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } });
const page1 = (rows: object[]) => ({ type: "backlog", source: "claude", session: "child-1", reset: true, hasMore: false, startLine: 0, totalLines: rows.length, entries: rows.map((raw, line) => ({ line, raw })) });
const reader = { id: "child-1", provider: "claude", path: "Read the login/session code", callId: "call-1", state: "running", startedAt: new Date(Date.now() - 65_000).toISOString(), model: "opus", children: [] };

async function open(page: Page, agents: object[], rows: object[] | null, extra = {}) {
  harness = await startHarness("child-view", {
    overviewFrames: [overviewFrame([chatRow("lead", "Fix the login", "working")])],
    transcriptFrames: [
      { raw: asked("u1", "Fix the login flow") },
      { raw: call("a1", "call-1", "Agent", { description: "Read the login/session code", prompt: "Read it" }) },
      { raw: said("a2", "An agent reads the code first.") },
    ],
    routes: {
      "GET /v1/subagents": () => ({ json: { agents } }),
      "GET /v1/subagents/transcript": () => rows ? { json: page1(rows) } : { status: 404, json: { error: "This child agent does not belong to the selected conversation." } },
      ...extra,
    },
  });
  await openChat(page, harness.url, "Fix the login", "An agent reads the code first.");
  return page.locator(".chat-child");
}
const fromList = async (page: Page, kind: "Agents" | "Workers") => {
  await page.locator(`.pc-icon[title="${kind}"]`).click();
  await page.locator(".chat-work-top").first().click();
};

test("a subagent's conversation reads like a chat, with its name, its state and the way back", async ({ page }) => {
  const agent = { ...reader };
  const view = await open(page, [agent], [asked("c1", "Read the session code and report."), call("c2", "t1", "Bash", { command: "cat src/session.ts" }), result("c3", "t1", "export const token = 1;"), said("c4", "The **token** is dropped too early.")]);
  await page.locator(".pc-input").fill("A draft for the lead");
  await fromList(page, "Agents");
  await expect(view.locator(".chat-child-title")).toHaveText("Read the login/session code");
  await expect(view.locator(".chat-child-sub")).toHaveText("Subagent · Claude · opus");
  await expect(view.locator(".chat-work-state")).toHaveText(/^running · 1m/);
  await expect(view.locator(".ct-user-bubble")).toContainText("Read the session code and report.");
  await expect(view.locator("strong")).toHaveText("token");
  await expect(view.getByText("export const token = 1;")).toBeHidden(); // the call is folded, as in any chat
  await expect(page.locator(".pc-input")).toBeHidden();
  await expect(page.locator(".chat-popover")).toHaveCount(0);

  // It goes on: the new lines arrive by themselves, and so does its end.
  harness!.hook.pushTranscript("child-1", { type: "append", source: "claude", totalLines: 5, entries: [{ line: 4, raw: said("c5", "The guard has to wait.") }] });
  await expect(view).toContainText("The guard has to wait.");
  // Its report is a tool call in the transcript; here it is the reply it is.
  harness!.hook.pushTranscript("child-1", { type: "append", source: "claude", totalLines: 7, entries: [
    { line: 5, raw: call("c6", "t9", "SubagentHandback", { message: "**Verdict:** wait for the guard." }) }, { line: 6, raw: result("c7", "t9", "Report delivered to your caller.") }] });
  await expect(view.locator("strong").last()).toHaveText("Verdict:");
  await expect(view).not.toContainText("andback");
  await expect(view).not.toContainText("delivered to your caller");
  Object.assign(agent, { state: "completed", finishedAt: new Date().toISOString() });
  await expect(view.locator(".chat-work-state")).toHaveText(/^completed/, { timeout: 10_000 });

  await page.keyboard.press("Escape");
  await expect(view).toHaveCount(0);
  await expect(page.locator(".pc-input")).toHaveValue("A draft for the lead");
  await expect(page.locator(".ct-column")).toContainText("An agent reads the code first.");
});

test("Open on an agent's card opens that agent, and Back leads to the chat", async ({ page }) => {
  const other = { ...reader, id: "child-0", callId: "call-0", path: "Another one" };
  const view = await open(page, [other, reader], [said("c1", "Found it.")]);
  await page.locator(".ct-agent-card").getByRole("button", { name: "Open" }).click();
  await expect(view.locator(".chat-child-title")).toHaveText("Read the login/session code");
  await expect(view).toContainText("Found it.");
  await view.getByRole("button", { name: "Back" }).click();
  await expect(view).toHaveCount(0);
  await expect(page.locator(".pc-input")).toBeVisible();
});

test("a worker that can take more is written to under its conversation; a plain subagent has no box", async ({ page }) => {
  const worker = { ...reader, callId: "fanout:1", path: "/w/fix-login", state: "completed", fanout: { resumable: true } };
  const sent: unknown[] = [];
  const view = await open(page, [worker], [said("c1", "Done.")], {
    "GET /v1/subagents/messages": () => ({ json: { messages: sent.map(text => ({ text, status: "queued" })) } }),
    "POST /v1/subagents/resume": (_req: unknown, body: unknown) => { sent.push((body as { text: string }).text); return { json: { message: { status: "queued" } } }; },
  });
  await fromList(page, "Workers");
  await expect(view.locator(".chat-child-title")).toHaveText("fix-login");
  await view.locator(".chat-work-input").fill("Also the logout");
  await view.locator(".chat-work-input").press("Enter");
  await expect(view.locator(".chat-work-message")).toContainText("Also the logout");
  await view.getByRole("button", { name: "Back" }).click();

  worker.fanout = undefined as never;
  worker.callId = "call-1";
  await page.locator(".ct-agent-card").getByRole("button", { name: "Open" }).click();
  await expect(view).toContainText("Done.");
  await expect(view.locator(".chat-work-input")).toHaveCount(0);
});

test("a conversation that is gone says so, and one on another computer says where", async ({ page }) => {
  const agent: Record<string, unknown> = { ...reader };
  const view = await open(page, [agent], null);
  await fromList(page, "Agents");
  await expect(view.getByRole("status")).toHaveText("This conversation is no longer on the computer.");
  await view.getByRole("button", { name: "Back" }).click();
  agent.computer = { id: "x", name: "studio" };
  await fromList(page, "Workers");
  await expect(view.getByRole("status")).toContainText("It runs on studio.");
});
