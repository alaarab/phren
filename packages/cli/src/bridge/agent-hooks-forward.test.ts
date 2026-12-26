import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

// The hold is read once at import; keep it short so a test can outlive it.
vi.hoisted(() => { process.env.PHREN_APPROVAL_HOLD_MS = "300"; });

import { AgentHooks, agentHook } from "./agent-hooks.js";
import { listGrants } from "./grants.js";
import { localSocket } from "./agent-hook-stores.js";
import { rpc, snapshot, validateTarget } from "./herdr.js";
import type { ApprovalPushService } from "./push.js";
import type { Target } from "./protocol.js";
import { activateModules, moduleSnapshot } from "../modules/runtime.js";
import { terminalPaneFromEnv } from "./terminal.js";

vi.mock("./herdr.js", async importOriginal => ({
  ...await importOriginal<typeof import("./herdr.js")>(), rpc: vi.fn(), snapshot: vi.fn(), validateTarget: vi.fn(),
}));

vi.mock("../modules/runtime.js", async importOriginal => ({
  ...await importOriginal<typeof import("../modules/runtime.js")>(), activateModules: vi.fn(),
}));
vi.mock("./terminal.js", async importOriginal => ({
  ...await importOriginal<typeof import("./terminal.js")>(), terminalPaneFromEnv: vi.fn(),
}));

const target: Target = { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1",
  source: "claude", session: "aaaaaaaa-1111-4111-8111-111111111111" };
const pane = { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "claude", agent_status: "blocked", terminal_id: "term-1" };
const dialog = " Bash command\n\n   rm -rf build\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend";
const lease = { server: target.server, pane: target.pane, source: target.source };

/** Claude's hook subprocess: posts the ask and waits for the Hook's answer. */
function ask(input: unknown = { command: "rm -rf build" }, toolUseId?: string, tool = "Bash"): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: localSocket(), path: "/hook", method: "POST" }, res => {
      let body = ""; res.on("data", chunk => { body += chunk; }); res.on("end", () => resolve(body));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ event: "PermissionRequest", target, tool, input, toolUseId }));
  });
}

/** A later callback from the same conversation. */
function event(body: Record<string, unknown>): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: localSocket(), path: "/hook", method: "POST" }, res => {
      let text = ""; res.on("data", chunk => { text += chunk; }); res.on("end", () => resolve(text));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ target, ...body }));
  });
}

describe.skipIf(process.platform === "win32")("a dispatched worker's approval, forwarded to the dispatching Hook", () => {
  let bridge: string, previous: string | undefined, hooks: AgentHooks;
  const notify = vi.fn(async (_value: { binding: string; provider: string; computer?: string; request?: string; project?: string }) => true);
  let screen = dialog;
  const keys = () => vi.mocked(rpc).mock.calls.filter(call => call[1] === "agent.send_keys").map(call => call[2]?.keys);

  beforeEach(async () => {
    notify.mockClear(); screen = dialog;
    bridge = await mkdtemp(path.join(tmpdir(), "phren-forward-"));
    previous = process.env.PHREN_BRIDGE_HOME; process.env.PHREN_BRIDGE_HOME = bridge;
    vi.mocked(snapshot).mockReset().mockResolvedValue({ panes: [pane] });
    vi.mocked(validateTarget).mockReset().mockResolvedValue({});
    vi.mocked(rpc).mockReset().mockImplementation(async (_server, method) => {
      if (method === "pane.process_info") return { process_info: { foreground_processes: [{ pid: process.pid }] } };
      if (method === "agent.read") return { read: { text: screen } };
      if (method === "agent.send_keys") return { ok: true };
      throw new Error(`Unexpected RPC ${method}`);
    });
    // No phone here: only the dispatch lease can make the Hook hold a request.
    hooks = new AgentHooks({ available: false, start: async () => {}, status: { configured: false }, notify } as unknown as ApprovalPushService);
    await hooks.start();
  });
  afterEach(async () => {
    hooks.close();
    vi.restoreAllMocks();
    if (previous === undefined) delete process.env.PHREN_BRIDGE_HOME; else process.env.PHREN_BRIDGE_HOME = previous;
    await rm(bridge, { recursive: true, force: true });
  });

  it("leaves another conversation in a leased worker's old pane alone", async () => {
    hooks.leaseDispatch([{ ...lease, session: "99999999-1111-4111-8111-111111111111" }]);
    expect(await ask()).toBe("{}");
    expect(hooks.workerApproval(target)?.expiresAt).toBeUndefined();
  });

  it("holds a leased pane's ask with no phone and no push, and offers it without its message", async () => {
    hooks.leaseDispatch([lease]);
    const answer = ask();
    await vi.waitFor(() => expect(hooks.workerApproval(target)).toBeDefined());
    const card = hooks.workerApproval(target)!;
    expect(card).toMatchObject({ tool: "Bash", request: "Run: rm -rf build", requestKind: "command", expiresAt: expect.any(String) });
    expect(card).not.toHaveProperty("message");
    expect(card).not.toHaveProperty("details");
    expect(card).not.toHaveProperty("pushed");
    await hooks.answer(target, card.actionId, "approve");
    expect(JSON.parse(await answer)).toMatchObject({ hookSpecificOutput: { decision: { behavior: "allow" } } });
    expect(hooks.workerApproval(target)).toBeUndefined();
  });

  it.each([false, true])("clears only the completed terminal ask with tool IDs available: %s", async withId => {
    hooks.leaseDispatch([lease]);
    const input = { command: "rm -rf build", description: "Clean build" };
    const answer = ask(input, withId ? "tool-held" : undefined);
    await vi.waitFor(() => expect(hooks.approval(target)).toBeDefined());
    await event({ event: "PostToolUse", tool: "Bash", input: { command: "ls" }, toolUseId: "tool-other" });
    expect(hooks.approval(target)).toBeDefined();
    if (withId) {
      // Identical inputs do not make a different call the held one.
      await event({ event: "PostToolUse", tool: "Bash", input, toolUseId: "tool-other" });
      expect(hooks.approval(target)).toBeDefined();
    }
    await event({ event: "PostToolUse", tool: "Bash", input: { description: "Clean build", command: "rm -rf build" },
      toolUseId: withId ? "tool-held" : undefined });
    expect(await answer).toBe("{}");
    expect(hooks.approval(target)).toBeUndefined();
    expect(hooks.workerApproval(target)).toBeUndefined();
    expect(hooks.terminalPrompt(target)).toBeUndefined();
  });

  it("forwards terminal completion and clears its held approval with git disabled", async () => {
    hooks.close();
    const modules = { ...moduleSnapshot(bridge), has: (name: string) => name === "hook" };
    hooks = new AgentHooks({ available: false, start: async () => {}, status: { configured: false }, notify } as unknown as ApprovalPushService, modules);
    await hooks.start();
    hooks.leaseDispatch([lease]);
    const answer = ask(undefined, "tool-held");
    await vi.waitFor(() => expect(hooks.approval(target)).toBeDefined());
    vi.mocked(activateModules).mockReturnValue(modules);
    vi.mocked(terminalPaneFromEnv).mockResolvedValue(target);
    vi.spyOn(process.stdin, Symbol.asyncIterator).mockImplementation(async function* () {
      yield Buffer.from(JSON.stringify({ hook_event_name: "PostToolUse", session_id: target.session,
        tool_name: "Bash", tool_input: { command: "rm -rf build" }, tool_use_id: "tool-held" }));
    });
    const capture = vi.spyOn(hooks.changes, "after");
    await agentHook("claude", () => 0);
    expect(hooks.approval(target)).toBeUndefined();
    expect(await answer).toBe("{}");
    expect(capture).not.toHaveBeenCalled();
  });

  it("forgets a released ask once the turn ends, though the dialog read never ran", async () => {
    hooks.leaseDispatch([lease]);
    expect(await ask()).toBe("{}");
    expect(hooks.terminalPrompt(target)).toMatchObject({ toolName: "Bash" });
    await event({ event: "Stop" });
    expect(hooks.terminalPrompt(target)).toBeUndefined();
  });

  it("hands an unleased pane's ask straight to its terminal", async () => {
    expect(await ask()).toBe("{}");
    expect(hooks.workerApproval(target)).toBeUndefined();
  });

  it("keeps a leased ask held when its push fails", async () => {
    hooks.close();
    hooks = new AgentHooks({ available: true, start: async () => {}, status: { configured: true }, notify: async () => false } as unknown as ApprovalPushService);
    await hooks.start();
    hooks.leaseDispatch([lease]);
    const answer = ask();
    await new Promise(resolve => setTimeout(resolve, 100));
    const card = hooks.workerApproval(target)!;
    expect(card).toBeDefined();
    expect(card).not.toHaveProperty("pushed");
    await hooks.answer(target, card.actionId, "deny");
    expect(JSON.parse(await answer)).toMatchObject({ hookSpecificOutput: { decision: { behavior: "deny" } } });
  });

  it("offers a dialog never held under a dialog- id that answers with the pane's keys", async () => {
    // Unleased, the ask goes straight to the terminal; the lease comes after.
    expect(await ask()).toBe("{}");
    hooks.leaseDispatch([lease]);
    await vi.waitFor(async () => {
      await hooks.observeWaitingPanes("default", [pane], async () => target);
      expect(hooks.workerApproval(target)).toBeDefined();
    });
    const card = hooks.workerApproval(target)!;
    expect(card.actionId).toMatch(/^dialog-[0-9a-f-]{36}$/);
    expect(card).toMatchObject({ terminal: true, tool: "Bash" });
    // The same dialog keeps its id.
    expect(hooks.workerApproval(target)!.actionId).toBe(card.actionId);
    await expect(hooks.answer({ ...target, session: "bbbbbbbb-1111-4111-8111-111111111111" }, card.actionId, "approve")).rejects.toThrow(/no longer pending/);
    await expect(hooks.answer(target, card.actionId, "approve", { command: "x" })).rejects.toThrow(/not valid/);
    await expect(hooks.answer(target, card.actionId, "allow-everywhere")).rejects.toThrow(/not valid/);
    expect(keys()).toEqual([]);
    await hooks.answer(target, card.actionId, "approve");
    expect(keys()).toEqual([["1"]]);
    await expect(hooks.answer(target, card.actionId, "approve")).rejects.toThrow(/no longer pending|changed/);
  });

  it("keeps a held ask's id answerable after its hold ends with the dialog still on screen", async () => {
    hooks.leaseDispatch([lease]);
    const answer = ask();
    await vi.waitFor(() => expect(hooks.workerApproval(target)).toBeDefined());
    // The dispatcher read this id while the ask was held.
    const { actionId } = hooks.workerApproval(target)!;
    expect(actionId).not.toMatch(/^dialog-/);
    expect(await answer).toBe("{}");
    // Answered before any tick has read the pane, then again after one: the same id.
    expect(hooks.workerApproval(target)?.actionId ?? actionId).toBe(actionId);
    await hooks.observeWaitingPanes("default", [pane], async () => target);
    expect(hooks.workerApproval(target)).toMatchObject({ actionId, terminal: true });
    await hooks.answer(target, actionId, "approve");
    expect(keys()).toEqual([["1"]]);
    await expect(hooks.answer(target, actionId, "approve")).rejects.toMatchObject({ status: 409 });
  });

  it("answers a released hold straight away, before the Hook's tick reads the pane", async () => {
    hooks.leaseDispatch([lease]);
    const answer = ask();
    await vi.waitFor(() => expect(hooks.workerApproval(target)).toBeDefined());
    const { actionId } = hooks.workerApproval(target)!;
    await answer;
    await hooks.answer(target, actionId, "deny");
    expect(keys()).toEqual([["2"]]);
  });

  it("keeps a dialog answerable past the push window while its pane still shows it", async () => {
    hooks.leaseDispatch([lease]);
    await ask();
    await vi.waitFor(async () => {
      await hooks.observeWaitingPanes("default", [pane], async () => target);
      expect(hooks.workerApproval(target)).toBeDefined();
    });
    const { actionId } = hooks.workerApproval(target)!;
    const start = Date.now(), clock = vi.spyOn(Date, "now");
    try {
      // Hook ticks keep finding the pane waiting, minutes apart.
      for (const minutes of [6, 12, 18]) {
        clock.mockReturnValue(start + minutes * 60_000);
        await hooks.observeWaitingPanes("default", [pane], async () => target);
      }
      expect(hooks.workerApproval(target)!.actionId).toBe(actionId);
      await hooks.answer(target, actionId, "approve");
    } finally { clock.mockRestore(); }
    expect(keys()).toEqual([["1"]]);
  });

  it("answers a dialog once: a concurrent second answer gets a 409 and types no keys", async () => {
    hooks.leaseDispatch([lease]);
    await ask();
    await vi.waitFor(async () => {
      await hooks.observeWaitingPanes("default", [pane], async () => target);
      expect(hooks.workerApproval(target)).toBeDefined();
    });
    const { actionId } = hooks.workerApproval(target)!;
    const results = await Promise.allSettled([hooks.answer(target, actionId, "approve"), hooks.answer(target, actionId, "approve")]);
    expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((results.find(result => result.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    expect(keys()).toEqual([["1"]]);
  });

  it("tells two dialogs with the same title and different commands apart", async () => {
    hooks.leaseDispatch([lease]);
    await ask();
    await vi.waitFor(async () => {
      await hooks.observeWaitingPanes("default", [pane], async () => target);
      expect(hooks.workerApproval(target)).toBeDefined();
    });
    // The pane's generic title is shared; the command Claude draws above the question is not.
    const first = hooks.workerApproval(target)!.actionId;
    expect(hooks.workerApproval(target)!.actionId).toBe(first);
    screen = dialog.replace("rm -rf build", "rm -rf src");
    // Answered before any tick has seen the new dialog: the screen is read again first.
    await expect(hooks.answer(target, first, "approve")).rejects.toMatchObject({ status: 409 });
    expect(keys()).toEqual([]);
    await hooks.observeWaitingPanes("default", [pane], async () => target);
    const second = hooks.workerApproval(target)!.actionId;
    expect(second).not.toBe(first);
    await hooks.answer(target, second, "approve");
    expect(keys()).toEqual([["1"]]);
  });

  it("saves no standing grant for a call denied first, and asks again when the grant cannot be saved", async () => {
    hooks.leaseDispatch([lease]);
    const input = { action: "dispatch", computer: "anywhere", project: "phren", harness: "claude", prompt: "Check", label: "Check" };
    const held = async () => { await vi.waitFor(() => expect(hooks.workerApproval(target)).toBeDefined()); return hooks.workerApproval(target)!.actionId; };
    let answer = ask(input, undefined, "mcp__phren__phren_admin"), id = await held();
    const results = await Promise.allSettled([hooks.answer(target, id, "deny"), hooks.answer(target, id, "allow-everywhere")]);
    expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(JSON.parse(await answer)).toMatchObject({ hookSpecificOutput: { decision: { behavior: "deny" } } });
    expect(await listGrants(bridge)).toEqual([]);

    // The other way round: the grant is being written, so a denial comes too late.
    answer = ask(input, undefined, "mcp__phren__phren_admin"); id = await held();
    const late = await Promise.allSettled([hooks.answer(target, id, "allow-everywhere"), hooks.answer(target, id, "deny")]);
    expect(late.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(JSON.parse(await answer)).toMatchObject({ hookSpecificOutput: { decision: { behavior: "allow" } } });
    expect(await listGrants(bridge)).toHaveLength(1);

    await writeFile(path.join(bridge, "conductor.yaml"), "grants: [", { mode: 0o600 });
    answer = ask(input, undefined, "mcp__phren__phren_admin"); id = await held();
    await expect(hooks.answer(target, id, "allow-everywhere")).rejects.toThrow();
    expect(hooks.workerApproval(target)!.actionId).toBe(id);
    await hooks.answer(target, id, "approve");
    expect(JSON.parse(await answer)).toMatchObject({ hookSpecificOutput: { decision: { behavior: "allow" } } });
  });

  it("forgets a forwarded dialog when it disappears and its pane reports working", async () => {
    hooks.leaseDispatch([lease]);
    await ask();
    await vi.waitFor(async () => {
      await hooks.observeWaitingPanes("default", [pane], async () => target);
      expect(hooks.workerApproval(target)).toBeDefined();
    });
    const { actionId } = hooks.workerApproval(target)!;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 4_000);
    try {
      vi.mocked(rpc).mockImplementationOnce(async () => ({ read: { text: "✻ Working (esc to interrupt)\n❯ " } }));
      await hooks.observeWaitingPanes("default", [{ ...pane, agent_status: "working" }], async () => target);
      await expect(hooks.answer(target, actionId, "approve")).rejects.toThrow(/no longer pending/);
    } finally { clock.mockRestore(); }
  });

  it("pushes a forwarded request once and answers it through the callback", async () => {
    const pushing = { available: true, start: async () => {}, status: { configured: true }, notify } as unknown as ApprovalPushService;
    const dispatching = new AgentHooks(pushing);
    const answered = vi.fn(async (_decision: "approve" | "deny") => {});
    dispatching.pushForwarded({ provider: "claude", computer: "Devbox", project: "phren", request: "Run: rm -rf build", requestKind: "command" }, answered);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    const sent = notify.mock.calls[0][0];
    expect(sent).toMatchObject({ provider: "claude", computer: "Devbox", project: "phren", request: "Run: rm -rf build" });
    expect(dispatching.pushTarget(sent.binding)).toBeUndefined();
    await dispatching.answerPush(sent.binding, "deny");
    expect(answered).toHaveBeenCalledWith("deny");
    await expect(dispatching.answerPush(sent.binding, "approve")).rejects.toThrow(/no longer pending/);
    dispatching.close();
  });

  it("does not push a forwarded request when this Hook has no push", async () => {
    hooks.pushForwarded({ provider: "claude", computer: "Devbox", request: "x" }, async () => {});
    expect(notify).not.toHaveBeenCalled();
  });
});
