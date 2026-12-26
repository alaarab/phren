import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentHooks } from "./agent-hooks.js";
import { dispatchStatus } from "./dispatch.js";
import { workerStates } from "./dispatch-returns.js";
import { paneChatState, recentServers, rpc, snapshot, validateTarget } from "./herdr.js";
import { rowApprovable } from "./inbox-question.js";
import { OwnerInbox, type InboxItem } from "./owner-inbox.js";
import { ownerInboxSources } from "./owner-inbox-sources.js";
import { ownerInboxView } from "./owner-inbox-view.js";
import { peerRead } from "./peer-reads.js";
import { hookPeers } from "./peers.js";
import { objects, type Json, type Target } from "./protocol.js";
import { paneRoute, type PaneRouteContext } from "./server-pane-routes.js";
import * as transcripts from "./transcripts.js";

vi.mock("./herdr.js", async original => ({ ...await original<object>(), paneChatState: vi.fn(), recentServers: vi.fn(), snapshot: vi.fn(), rpc: vi.fn(), validateTarget: vi.fn() }));
vi.mock("./dispatch.js", async original => ({ ...await original<object>(), dispatchStatus: vi.fn() }));
vi.mock("./dispatch-returns.js", async original => ({ ...await original<object>(), workerStates: vi.fn() }));
vi.mock("./peers.js", async original => ({ ...await original<object>(), hookPeers: vi.fn() }));
vi.mock("./peer-reads.js", async original => ({ ...await original<object>(), peerRead: vi.fn() }));

const claude: Target = { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", source: "claude", session: "aaaaaaaa-1111-4111-8111-111111111111" };
const input = { questions: [{ question: "Which color?", header: "Color", options: [{ label: "Blue", description: "b".repeat(900) }, { label: "Green" }] }] };
const question = (toolUseId: string) => ({ toolUseId, questions: [{ question: "Which color?", header: "Color", options: [{ label: "Blue", description: "b".repeat(300) }, { label: "Green" }] }] });
const ask = (id: string, asked: object = input) => ({ type: "assistant", uuid: `row-${id}`, timestamp: "2026-01-01T00:00:00.000Z",
  message: { id: `msg-${id}`, role: "assistant", content: [{ type: "tool_use", id, name: "AskUserQuestion", input: asked }] } });
const answered = (id: string) => ({ type: "user", uuid: `result-${id}`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "Blue" }] } });

let root: string, hooks: AgentHooks, pane: Json, target: Target, codex: Parameters<typeof ownerInboxSources>[1], inbox: OwnerInbox;
const write = (...rows: object[]) => writeFile(path.join(root, "chat.jsonl"), rows.map(row => JSON.stringify(row) + "\n").join(""));
const compact = async () => objects((await ownerInboxView(inbox, { action: "list", actions: true }, false, true)).items);
const answer = (to: Target, toolUseId: string) => paneRoute({ agentHooks: hooks } as unknown as PaneRouteContext, new URL("http://localhost/v1/questions/answer"),
  { target: to, toolUseId, questions: [{ question: "Which color?", options: ["Blue", "Green"] }], answers: [{ optionIndexes: [1] }] }, {} as ServerResponse);
const use = (next: Target) => { target = next; pane = { ...pane, agent: next.source }; };
/** A question or permission request the Hook holds, with what it answered the agent. */
function hold(tool: string, asked: unknown): string[] {
  const sent: string[] = [];
  (hooks as unknown as { pending: Map<string, unknown> }).pending.set("bbbbbbbb-1111-4111-8111-111111111111", { target, tool, input: asked, toolUseId: "toolu_1", message: "", request: "Which color?",
    expiresAt: new Date(Date.now() + 50_000).toISOString(), response: { destroyed: false, end: (body: string) => { sent.push(body); } } });
  return sent;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "inbox-question-")); hooks = new AgentHooks(); target = claude; codex = undefined;
  pane = { pane_id: claude.pane, tab_id: claude.tab, workspace_id: claude.workspace, agent: "claude", agent_status: "blocked" };
  inbox = new OwnerInbox(() => ownerInboxSources(hooks, codex), path.join(root, "owner-inbox.json"));
  inbox.approvable = row => rowApprovable(hooks, row);
  vi.mocked(recentServers).mockResolvedValue([{ session: "default" }]);
  vi.mocked(snapshot).mockImplementation(async () => ({ panes: [pane] }));
  vi.mocked(paneChatState).mockImplementation(async () => ({ sessionId: target.session }));
  vi.mocked(validateTarget).mockResolvedValue({ cwd: "/", terminal_id: "term-1" });
  vi.mocked(rpc).mockResolvedValue({ read: { text: "" } });
  vi.mocked(dispatchStatus).mockResolvedValue([]);
  vi.mocked(hookPeers).mockResolvedValue([]);
  vi.spyOn(transcripts, "targetTranscriptPath").mockResolvedValue(path.join(root, "chat.jsonl"));
});
afterEach(async () => { hooks.close(); vi.restoreAllMocks(); vi.resetAllMocks(); await rm(root, { recursive: true, force: true }); });

it("puts a waiting question's choices on its row, from the conversation alone, for readers that ask", async () => {
  await write(ask("toolu_1"));
  const [row] = await compact();
  expect(row).toMatchObject({ kind: "blocked", title: "Which color?", target: claude, question: question("toolu_1") });
  expect(row).not.toHaveProperty("action");
  // An older phone reads the row it always read, and an older Hook the same file.
  expect(objects((await inbox.run({})).items)[0]).not.toHaveProperty("question");
  expect(objects((await ownerInboxView(inbox, { action: "list" }, false, true)).items)[0]).not.toHaveProperty("question");
  expect(await readFile(path.join(root, "owner-inbox.json"), "utf8")).not.toContain("Green");
  // The same words asked again are another question; an answered one leaves no choices.
  await write(ask("toolu_1"), answered("toolu_1"), ask("toolu_2"));
  expect((await compact())[0]).toMatchObject({ question: question("toolu_2") });
  await write(ask("toolu_1"), answered("toolu_1"), ask("toolu_2"), answered("toolu_2"));
  expect((await compact())[0]).not.toHaveProperty("question");
});

it("dismisses only the current transcript question even when no idle tick separates two asks", async () => {
  await write(ask("toolu_1"));
  const [first] = await inbox.tick();
  await inbox.close(first.id, first.updatedAt, "dismiss");
  expect(await inbox.tick()).toEqual([]);
  await write(ask("toolu_1"), answered("toolu_1"), ask("toolu_2"));
  const [next] = await inbox.tick();
  expect(next).toMatchObject({ state: "open", firstOpen: true, live: true });
  expect(next.id).not.toBe(first.id);
  expect(next).not.toHaveProperty("actionId");
  const [row] = await compact();
  expect(row).toMatchObject({ id: next.id, question: question("toolu_2") });
  expect(row).not.toHaveProperty("action");
});

it("keeps a dismissed wait through an unreadable transcript tick", async () => {
  await write(ask("toolu_1"));
  const [first] = await inbox.tick();
  await inbox.close(first.id, first.updatedAt, "dismiss");
  vi.mocked(transcripts.targetTranscriptPath).mockRejectedValueOnce(new Error("Read failed"));
  expect(await inbox.tick()).toEqual([]);
  expect(await inbox.tick()).toEqual([]);
  expect((await inbox.run({ includeResolved: true })).items).toMatchObject([{ id: first.id, live: true }]);
  await write(ask("toolu_1"), answered("toolu_1"), ask("toolu_2"));
  expect(await inbox.tick()).toMatchObject([{ firstOpen: true, state: "open" }]);
});

it("answers a question the Hook holds once, and never offers to allow it", async () => {
  const sent = hold("AskUserQuestion", input);
  const [row] = await compact();
  expect(row).toMatchObject({ title: "Which color?", question: question("toolu_1") });
  expect(row).not.toHaveProperty("action");
  await answer(target, "toolu_1");
  expect(sent.map(body => JSON.parse(body))).toMatchObject([{ hookSpecificOutput: { decision: { behavior: "allow", updatedInput: { ...input, answers: { "Which color?": "Green" } } } } }]);
  await expect(answer(target, "toolu_1")).rejects.toMatchObject({ status: 409 });
  expect(sent).toHaveLength(1);
  expect(vi.mocked(rpc).mock.calls.filter(([, method]) => method !== "agent.read" && method !== "pane.read")).toEqual([]);
});

it("keeps a permission request's own action and shows no question beside it", async () => {
  await write(ask("toolu_1"));
  hold("Bash", { command: "ls" });
  const [row] = await compact();
  expect(row).toMatchObject({ action: { kind: "approve" } });
  expect(row).not.toHaveProperty("question");
});

it("carries a served OpenCode question and refuses its answer for the next one", async () => {
  use({ ...claude, source: "opencode" });
  const served = (hooks as unknown as { servedQuestions: Map<string, unknown> }).servedQuestions;
  served.set("que_2", { target, key: "k", server: "default", pane: target.pane, question: { id: "que_2" }, questions: input.questions, at: Date.now() });
  const replyQuestion = vi.fn(async () => {});
  vi.spyOn(hooks as unknown as { servedClient(): unknown }, "servedClient").mockReturnValue({ replyQuestion });
  expect((await compact())[0]).toMatchObject({ question: question("que_2") });
  await expect(answer(target, "que_1")).rejects.toMatchObject({ status: 409 });
  expect(replyQuestion).not.toHaveBeenCalled();
  await answer(target, "que_2");
  expect(replyQuestion).toHaveBeenCalledExactlyOnceWith("que_2", [["Green"]]);
  await expect(answer(target, "que_2")).rejects.toMatchObject({ status: 409 });
});

it("carries a Codex question, also one answered with text", async () => {
  use({ ...claude, source: "codex" });
  codex = { availableFor: () => true, pending: async () => [{ toolUseId: "request:9", isAsync: true, submitted: false, questions: [{ question: "Which name?", options: [], kind: "text" }] }] };
  expect((await compact())[0]).toMatchObject({ title: "Which name?", question: { toolUseId: "request:9", questions: [{ question: "Which name?", kind: "text", options: [] }] } });
});

it("keeps the choices on a dispatched worker's row, and prefers the Hook that can answer", async () => {
  await write(ask("toolu_1"));
  const at = new Date().toISOString();
  vi.mocked(dispatchStatus).mockResolvedValue([{ id: "cccccccc-1111-4111-8111-111111111111", computer: "local", target, project: "sample", label: "worker", createdAt: at, returned: { state: "blocked", at } }] as never);
  vi.mocked(workerStates).mockResolvedValue({ workers: [{ state: "blocked" }] } as never);
  expect(await compact()).toMatchObject([{ project: "sample", title: "Which color?", question: question("toolu_1") }]);

  // This Hook only mirrors the wait of a worker on another computer.
  const mirror = new OwnerInbox(async () => [{ source: "dispatch:1:waiting", kind: "blocked", title: "worker needs input", computer: "Desk", target }], path.join(root, "mirror.json"));
  const own = { id: "dddddddd-1111-4111-8111-111111111111", kind: "blocked", state: "open", live: true, title: "Which color?", target, createdAt: at, updatedAt: at, question: question("toolu_1") };
  vi.mocked(hookPeers).mockResolvedValue([{ name: "Desk" }] as never);
  vi.mocked(peerRead).mockResolvedValue({ items: [own as unknown as InboxItem] } as never);
  expect((await ownerInboxView(mirror, { action: "list", actions: true }, false, true)).items).toMatchObject([{ id: own.id, inboxComputer: "Desk", question: question("toolu_1") }]);
});
