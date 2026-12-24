import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentHooks } from "./agent-hooks.js";
import { clearAccountCaches } from "./claude-accounts.js";
import { paneIdentity, snapshot } from "./herdr.js";
import { PromptDeliveries } from "./prompt-deliveries.js";
import type { Json, Target } from "./protocol.js";
import { followQueuedDelivery } from "./server-pane-routes.js";
import { setTerminalProvider, type TerminalProvider } from "./terminal.js";

vi.mock("./herdr.js", async original => ({ ...await original<object>(), paneIdentity: vi.fn(), snapshot: vi.fn() }));

const target: Target = { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", source: "claude", session: "aaaaaaaa-1111-4111-8111-111111111111" };
const text = "Then run the tests";
let root: string, log: string, clock: number, status: string, deliveries: PromptDeliveries, hooks: AgentHooks, restore: () => void;
const append = (...rows: Json[]) => appendFile(log, rows.map(row => JSON.stringify({ timestamp: new Date(clock).toISOString(), sessionId: target.session, ...row })).join("\n") + "\n");
/** Follow the message until the pane has been idle past the acknowledgement window. */
async function followIdle() {
  followQueuedDelivery(hooks, target, "terminal-1", text, "queued-0001", 1);
  await new Promise(resolve => setTimeout(resolve, 20));
  clock += 31_000;
  await vi.waitFor(() => expect(deliveries.status("queued-0001", target).state).not.toBe("queued"));
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "phren-landed-"));
  log = path.join(root, "claude/projects/-repo", `${target.session}.jsonl`);
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(root, "claude")); clearAccountCaches();
  await mkdir(path.dirname(log), { recursive: true }); await writeFile(log, "");
  clock = Date.now(); status = "idle";
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.mocked(snapshot).mockImplementation(async () => ({ panes: [{ workspace_id: target.workspace, tab_id: target.tab, pane_id: target.pane, terminal_id: "terminal-1", agent: "claude", agent_status: status }] }));
  vi.mocked(paneIdentity).mockResolvedValue(target.session);
  restore = setTerminalProvider({ readScreen: async () => "" } as unknown as TerminalProvider);
  deliveries = new PromptDeliveries(path.join(root, "deliveries.json"));
  hooks = { deliveries, approval: () => undefined, terminalPrompt: () => undefined, servedQuestion: () => undefined } as unknown as AgentHooks;
  await deliveries.expect(target, text, 1, undefined, "queued-0001", "terminal-1");
  deliveries.queue("queued-0001", target);
  await deliveries.bindClaudeQueueRows(target, []); // its place in the transcript is read
});
afterEach(async () => { restore(); await deliveries.flush(); vi.restoreAllMocks(); vi.unstubAllEnvs(); clearAccountCaches(); await rm(root, { recursive: true, force: true }); });

it("reads the transcript before it calls a followed message failed", async () => {
  await append({ type: "queue-operation", operation: "enqueue", content: text }, { type: "queue-operation", operation: "dequeue" },
    { type: "user", promptId: "turn-two", message: { role: "user", content: text } });
  await followIdle();
  await vi.waitFor(() => expect(deliveries.status("queued-0001", target)).toMatchObject({ state: "delivered", landed: { line: expect.any(Number) } }), 5_000);
});

it("reads it also when the agent asks something in the turn that took the message", async () => {
  await append({ type: "user", promptId: "turn-two", message: { role: "user", content: text } });
  status = "blocked";
  await followIdle();
  await vi.waitFor(() => expect(deliveries.status("queued-0001", target)).toMatchObject({ state: "delivered", landed: { line: expect.any(Number) } }), 5_000);
});

it("still fails a followed message the transcript does not show, with its reason", async () => {
  await append({ type: "queue-operation", operation: "enqueue", content: text });
  await followIdle();
  expect(deliveries.status("queued-0001", target)).toMatchObject({ state: "failed", reason: "The full message cannot be verified in the input box; check the terminal." });
});
