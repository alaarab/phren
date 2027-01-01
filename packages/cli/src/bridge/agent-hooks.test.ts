import { readFileSync } from "node:fs";
import { availablePaneEvidence, effectivePaneEvidence } from "./session-evidence.js";
import { resolveEffectiveStatus } from "./session-activity.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { AgentHooks, watchHangUp } from "./agent-hooks.js";
import { rpc, validateTarget } from "./herdr.js";
import type { Target } from "./protocol.js";

vi.mock("./herdr.js", async importOriginal => ({
  ...await importOriginal<typeof import("./herdr.js")>(), rpc: vi.fn(), validateTarget: vi.fn(),
}));

const target: Target = { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1",
  source: "codex", session: "aaaaaaaa-1111-4111-8111-111111111111" };

describe("remembered terminal permissions", () => {
  let hooks: AgentHooks;
  const pane = { pane_id: target.pane, tab_id: target.tab, workspace_id: target.workspace, agent: target.source, agent_status: "working" };
  beforeEach(() => {
    hooks = new AgentHooks();
    vi.mocked(rpc).mockReset().mockResolvedValue({ read: { text: "Working" } });
    (hooks as unknown as { rememberTerminalPrompt(target: Target, body: unknown): void })
      .rememberTerminalPrompt(target, { tool: "Bash", input: { command: "ls src" } });
  });
  afterEach(() => { hooks.close(); vi.useRealTimers(); });

  it.each(["$ ls src-old", "$ LS src", "No command shown", "$ ls src\n$ pwd"])("shows another dialog alone when its command is uncertain: %s", async line => {
    await hooks.syncTerminalDialog(target, true, "working");
    const id = hooks.promptId(target, { prompt: hooks.terminalPrompt(target) });
    expect(id).toBeDefined();
    const title = "Would you like to run this command?\n" + line;
    vi.mocked(rpc).mockResolvedValue({ read: { text: title + "\n› 1. Yes\n  2. No" } });
    await hooks.syncTerminalDialog(target, false, "working");
    await hooks.syncTerminalDialog(target, true, "blocked");
    expect(hooks.terminalPrompt(target)).toMatchObject({ toolName: "Question", message: title, choice: { title } });
    await expect(hooks.requirePrompt(target, id)).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a key when the dialog changed before discovery", async () => {
    vi.mocked(rpc).mockResolvedValue({ read: { text: "Run this command?\n$ pwd\n› 1. Yes\n  2. No" } });
    await expect(hooks.dialogAnswerKeys(target, ["y"])).rejects.toMatchObject({ status: 409 });
  });

  it("joins a matching command to its own choices", async () => {
    vi.mocked(rpc).mockResolvedValue({ read: { text: "Run this command?\n$ ls src\n› 1. Yes\n  2. No" } });
    await hooks.syncTerminalDialog(target, true, "waiting");
    expect(hooks.terminalPrompt(target)).toMatchObject({ toolName: "Bash", choice: { title: "Run this command?\n$ ls src" } });
  });

  it.each([true, false])("does not count working evidence as waiting (live turn %s)", async live => {
    const record = live ? { terminal: "term", source: target.source, session: target.session, seq: 1,
      prompt: { seq: 1, at: new Date().toISOString() } } : null;
    await effectivePaneEvidence(target.server, pane, target.session, hooks, undefined, record);
    await hooks.syncTerminalDialog(target, false, "working");
    expect(hooks.terminalPrompt(target)?.toolName).toBe("Bash");
  });

  it.each([false, true])("expires unseen requests before a direct read or late blocked sweep (sweep %s)", async sweep => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 30_001);
    if (sweep) await hooks.syncTerminalDialog(target, true, "blocked");
    expect(hooks.terminalPrompt(target)).toBeUndefined();
  });
});

describe("verified terminal menu navigation", () => {
  let hooks: AgentHooks, highlight: number | undefined, ignored: number, loseHighlight: boolean;
  let title: string, labels: string[], shortcuts: boolean;
  const sent = () => vi.mocked(rpc).mock.calls.filter(call => call[1] === "agent.send_keys").map(call => call[2]?.keys);

  beforeEach(() => {
    hooks = new AgentHooks(); highlight = 0; ignored = 0; loseHighlight = false; shortcuts = false;
    title = "Choose permissions"; labels = ["Read only", "Ask for approval", "Full access"];
    vi.mocked(validateTarget).mockReset().mockResolvedValue({});
    vi.mocked(rpc).mockReset().mockImplementation(async (_server, method, params) => {
      if (method === "agent.read") return { read: { text: title + "\n" + labels.map((label, index) =>
        `${index === highlight ? "›" : " "} ${index + 1}. ${label}${shortcuts ? ` (${index + 1})` : ""}`).join("\n") } };
      if (method === "agent.send_keys") {
        if (ignored > 0) ignored--;
        else for (const key of params?.keys as string[]) {
          if (highlight !== undefined) highlight = Math.max(0, Math.min(2, highlight + (key === "down" ? 1 : -1)));
        }
        if (loseHighlight) highlight = undefined;
        return { ok: true };
      }
      throw new Error(`Unexpected RPC ${method}`);
    });
  });

  it.each([
    { from: 0, to: "3", arrows: [["down", "down"]] },
    { from: 2, to: "3", arrows: [] },
    { from: 2, to: "1", arrows: [["up", "up"]] },
  ])("moves from $from to option $to and only then permits Enter", async ({ from, to, arrows }) => {
    highlight = from;
    await hooks.syncTerminalDialog(target, true);
    expect(await hooks.dialogAnswerKeys(target, [to])).toEqual(["Enter"]);
    expect(highlight).toBe(Number(to) - 1);
    expect(sent()).toEqual(arrows);
    expect(vi.mocked(rpc).mock.calls.at(-1)?.[1]).toBe("agent.read");
  });

  it("calculates movement from the fresh cursor and retries a missed move once", async () => {
    await hooks.syncTerminalDialog(target, true);
    highlight = 1; ignored = 1;
    expect(await hooks.dialogAnswerKeys(target, ["3"])).toEqual(["Enter"]);
    expect(sent()).toEqual([["down"], ["down"]]);
    expect(highlight).toBe(2);
  });

  it.each(["stuck", "lost", "changed", "missing"])("refuses Enter for a %s selection", async mode => {
    await hooks.syncTerminalDialog(target, true);
    ignored = mode === "stuck" ? 2 : 0;
    loseHighlight = mode === "lost";
    if (mode === "changed") labels[2] = "A different option";
    if (mode === "missing") highlight = undefined;
    await expect(hooks.dialogAnswerKeys(target, ["3"])).rejects.toThrow("Open terminal");
    expect(sent()).toEqual(mode === "stuck" ? [["down", "down"], ["down", "down"]]
      : mode === "lost" ? [["down", "down"]] : []);
    expect(hooks.terminalPrompt(target)?.choice).toBeDefined();
  });

  it("publishes no choice without a readable cursor", async () => {
    highlight = undefined;
    await hooks.syncTerminalDialog(target, true);
    expect(hooks.terminalPrompt(target)).toBeUndefined();
    expect(sent()).toEqual([]);
  });

  it("refuses cursor movement when the pane has changed sessions", async () => {
    await hooks.syncTerminalDialog(target, true);
    vi.mocked(validateTarget).mockRejectedValue(new Error("Session changed"));
    await expect(hooks.dialogAnswerKeys(target, ["3"])).rejects.toThrow("Session changed");
    expect(sent()).toEqual([]);
  });

  it("refuses confirmation when the pane changes sessions during cursor movement", async () => {
    await hooks.syncTerminalDialog(target, true);
    vi.mocked(validateTarget).mockResolvedValueOnce({}).mockRejectedValue(new Error("Session changed"));
    await expect(hooks.dialogAnswerKeys(target, ["3"])).rejects.toThrow("Session changed");
    expect(sent()).toEqual([["down", "down"]]);
    expect(validateTarget).toHaveBeenLastCalledWith(target, false, true);
  });

  it("revalidates a shortcut confirmation after waiting for the permissions menu", async () => {
    title = "Enable full access?"; shortcuts = true;
    hooks.menuOpened(target, "/permissions");
    vi.mocked(validateTarget).mockRejectedValue(new Error("Session changed"));
    await expect(hooks.walkMenuConfirmation(target)).rejects.toThrow("Session changed");
    expect(sent()).toEqual([]);
  });

  it("keeps explicit digit shortcuts and their Enter unchanged", async () => {
    shortcuts = true; highlight = undefined;
    await hooks.syncTerminalDialog(target, true);
    expect(await hooks.dialogAnswerKeys(target, ["3"])).toEqual(["3", "Enter"]);
    expect(sent()).toEqual([]);
  });

  it("refuses unknown or batched option identifiers in a keyless menu", async () => {
    await hooks.syncTerminalDialog(target, true);
    await expect(hooks.dialogAnswerKeys(target, ["9"])).rejects.toThrow("Open terminal");
    await expect(hooks.dialogAnswerKeys(target, ["1", "3"])).rejects.toThrow("one terminal option");
    expect(sent()).toEqual([]);
  });
});

describe("terminal dialogs reach a phone with phren closed", () => {
  const dialog = "Would you like to run the following command?\n\n  $ rm -rf build\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)";
  let hooks: AgentHooks, notify: ReturnType<typeof vi.fn>, screen: string;
  const pane = { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "codex", agent_status: "blocked" };
  const resolve = async () => target;
  const keys = () => vi.mocked(rpc).mock.calls.filter(call => call[1] === "agent.send_keys").map(call => call[2]?.keys);

  beforeEach(() => {
    hooks = new AgentHooks(); screen = dialog;
    notify = vi.fn(async () => true);
    (hooks as unknown as { push: unknown }).push = { available: true, notify, status: { configured: true } };
    vi.mocked(validateTarget).mockReset().mockResolvedValue({});
    vi.mocked(rpc).mockReset().mockImplementation(async (_server, method) => {
      if (method === "agent.read") return { read: { text: screen } };
      if (method === "agent.send_keys") return { ok: true };
      throw new Error(`Unexpected RPC ${method}`);
    });
  });

  it("pushes a waiting pane's dialog once, and Approve from the notification types its yes row", async () => {
    await hooks.observeWaitingPanes("default", [pane], resolve);
    await hooks.observeWaitingPanes("default", [pane], resolve);
    expect(notify).toHaveBeenCalledTimes(1);
    const sentPush = notify.mock.calls[0][0] as { binding: string; provider: string; title: string; message: string };
    expect(sentPush.provider).toBe("codex");
    // The alert names the request itself, not a generic "needs approval".
    // The recorded Codex dialog is a command approval, not a question.
    expect(sentPush).toMatchObject({ question: false, request: "Run: rm -rf build", requestKind: "command" });
    expect((sentPush as { computer?: string }).computer).toBeTruthy();
    await hooks.answerPush(sentPush.binding, "approve");
    expect(keys()).toEqual([["y"]]);
    await expect(hooks.answerPush(sentPush.binding, "approve")).rejects.toThrow(/no longer pending/);
  });

  it("Deny types the dialog's no row", async () => {
    await hooks.observeWaitingPanes("default", [pane], resolve);
    await hooks.answerPush((notify.mock.calls[0][0] as { binding: string }).binding, "deny");
    expect(keys()).toEqual([["esc"]]);
  });

  it("reads the screen before typing, so an answer never lands on a different command's dialog", async () => {
    await hooks.observeWaitingPanes("default", [pane], resolve);
    const binding = (notify.mock.calls[0][0] as { binding: string }).binding;
    // Answered in the terminal and replaced by the same question for another
    // command before the next activity tick refreshed the cached prompt.
    screen = dialog.replace("rm -rf build", "rm -rf ~");
    await expect(hooks.answerPush(binding, "approve")).rejects.toThrow(/has changed/);
    expect(keys()).toEqual([]);
  });

  it("drops the push when the pane stops waiting", async () => {
    await hooks.observeWaitingPanes("default", [pane], resolve);
    const binding = (notify.mock.calls[0][0] as { binding: string }).binding;
    await hooks.observeWaitingPanes("default", [{ ...pane, agent_status: "working" }], resolve);
    await expect(hooks.answerPush(binding, "approve")).rejects.toThrow(/no longer pending/);
    expect(keys()).toEqual([]);
  });

  it("sends nothing while no phone is registered for push", async () => {
    (hooks as unknown as { push: unknown }).push = { available: false, notify, status: { configured: false } };
    await hooks.observeWaitingPanes("default", [pane], resolve);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("a permission left in the terminal after its hook let go", () => {
  const claude: Target = { ...target, source: "claude" };
  const screen = " Tool use\n\n   phren - Add Task Tool: (MCP)\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend";
  const pane = { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "claude", agent_status: "blocked" };
  let hooks: AgentHooks;

  beforeEach(() => {
    hooks = new AgentHooks();
    (hooks as unknown as { push: unknown }).push = { available: false, notify: vi.fn(), status: { configured: false } };
    vi.mocked(validateTarget).mockReset().mockResolvedValue({});
    vi.mocked(rpc).mockReset().mockImplementation(async (_server, method) => {
      if (method === "agent.read") return { read: { text: screen } };
      throw new Error(`Unexpected RPC ${method}`);
    });
    (hooks as unknown as { rememberTerminalPrompt(target: Target, body: unknown): void })
      .rememberTerminalPrompt(claude, { tool: "mcp__phren__add_task", input: { project: "global", item: ["Check"] } });
  });

  it("keeps the request's details, answers with the pane's rows and marks the tab as needing permission", async () => {
    expect(hooks.pendingPanes("default", { panes: [pane] }).has("w1:p1")).toBe(false);
    await hooks.observeWaitingPanes("default", [pane], async () => claude);
    const prompt = hooks.terminalPrompt(claude);
    expect(prompt?.toolName).toBe("mcp__phren__add_task");
    expect(prompt?.choice).toMatchObject({ title: "Do you want to proceed?", options: [{ label: "Yes", key: "1" }, { label: "No", key: "2" }, { key: "Escape" }] });
    // Claude takes the digit alone; an Enter could approve the next ask.
    expect(await hooks.dialogAnswerKeys(claude, ["1"])).toEqual(["1"]);
    expect(hooks.pendingPanes("default", { panes: [pane] }).has("w1:p1")).toBe(true);
    expect(hooks.pendingPanes("default", { panes: [{ ...pane, agent_status: "working" }] }).size).toBe(0);
  });
});

// A PreToolUse snapshot is dropped when the callback gave up while it was
// taken. `req.destroyed` read every normal callback (body read to its end) as
// a hang-up, so on Linux no Write was ever captured.
describe("a tool callback that hung up", () => {
  it("is told apart from one still waiting for its answer", async () => {
    const seen: Record<string, boolean> = {};
    const server = createServer(async (req, res) => {
      for await (const _ of req) { /* read the body to its end, as /hook does */ }
      const hungUp = watchHangUp(res);
      await new Promise(resolve => setTimeout(resolve, 300));
      seen[req.url!] = hungUp();
      res.end("{}");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      expect(await (await fetch(`${url}/answered`, { method: "POST", body: "{}" })).text()).toBe("{}");
      await expect(fetch(`${url}/gave-up`, { method: "POST", body: "{}", signal: AbortSignal.timeout(100) })).rejects.toThrow();
      await vi.waitFor(() => expect(seen["/gave-up"]).toBeDefined(), { timeout: 2000 });
      expect(seen).toEqual({ "/answered": false, "/gave-up": true });
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  });
});

describe("Claude's current screen at the status evidence boundary", () => {
  const claude: Target = { ...target, source: "claude" };
  const pane = { pane_id: target.pane, workspace_id: target.workspace, tab_id: target.tab, agent: "claude", agent_status: "working" };
  const real = "Bash command\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n\nEsc to cancel · Tab to amend";
  let hooks: AgentHooks, screen: string, now: number;
  const status = () => resolveEffectiveStatus(availablePaneEvidence(target.server, pane, target.session, undefined, hooks));
  beforeEach(() => {
    hooks = new AgentHooks(); screen = real; now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.mocked(rpc).mockReset().mockImplementation(async (_server, method) => {
      if (method === "agent.read") return { read: { text: screen } };
      throw new Error(`Unexpected RPC ${method}`);
    });
  });
  afterEach(() => { hooks.close(); vi.useRealTimers(); vi.restoreAllMocks(); });
  it.each([
    "Here is the plan:\n1. Read the tests\n2. Fix the bug",
    "│ Here is the plan: │\n│ 1. Read the tests │\n│ 2. Fix the bug │",
    "❯ Here is my plan:\n1. Read the tests\n2. Fix the bug",
    real + "\n❯ Continue\nWorking…",
    "```text\n" + real + "\n```",
    "Esc to cancel\n\nPlan?\n❯ 1. Read tests\n2. Fix bug",
    "Teach auto mode about your environment?",
    "Plan?\n❯ 1. Read tests\n  2. Fix bug\nEsc to cancel",
  ])("does not publish a question or block on ordinary/stale output: %s", async value => {
    screen = value;
    for (let read = 0; read < 2; read++, now += 3_000) {
      await hooks.syncTerminalDialog(claude, true);
      expect(hooks.terminalPrompt(claude)).toBeUndefined();
      expect(status()).toBe("working");
    }
  });
  it("confirms in 300ms, and clears on the first confirmed negative read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const reading = hooks.syncTerminalDialog(claude, true);
    await vi.advanceTimersByTimeAsync(299);
    expect(status()).toBe("working");
    expect(hooks.terminalPrompt(claude)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await reading;
    expect(status()).toBe("blocked");
    expect(vi.mocked(rpc).mock.calls.filter(call => call[1] === "agent.read")).toHaveLength(2);
    expect(hooks.terminalPrompt(claude)?.choice).toMatchObject({ title: "Do you want to proceed?" });
    screen = readFileSync(new URL("./fixtures/claude/2.1.284/permission-mode-accept-edits-herdr.ansi", import.meta.url), "utf8"); now += 350;
    await hooks.syncTerminalDialog(claude, true);
    expect(hooks.terminalPrompt(claude)).toBeUndefined();
    expect(status()).toBe("working");
  });
  it("does not resurrect a question from a screen read completed after clearing", async () => {
    let finish!: (value: unknown) => void;
    vi.mocked(rpc).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const read = hooks.syncTerminalDialog(claude, true);
    await vi.waitFor(() => expect(finish).toBeDefined());
    const concurrent = hooks.syncTerminalDialog(claude, true);
    hooks.clearTerminalPrompt(claude);
    finish({ read: { text: real } });
    await Promise.all([read, concurrent]);
    expect(hooks.terminalPrompt(claude)).toBeUndefined();
    expect(status()).toBe("working");
    expect(vi.mocked(rpc)).toHaveBeenCalledTimes(1);
  });
});
