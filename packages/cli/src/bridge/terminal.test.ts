import { readFile, unlink } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentHooks } from "./agent-hooks.js";
import { rpc, validateTarget } from "./herdr.js";
import { readPaneText } from "./pane-text.js";
import type { Target } from "./protocol.js";
import { routedTerminal, setTerminalProvider, terminalProvider, type ScreenRead, type TerminalProvider } from "./terminal.js";
import { herdrPanes, herdrTerminal, phrenCommandLine } from "./terminal-herdr.js";
import { BridgeError } from "./protocol.js";
import * as processes from "./process-tree.js";

vi.mock("./herdr.js", async importOriginal => ({
  ...await importOriginal<typeof import("./herdr.js")>(), rpc: vi.fn(), validateTarget: vi.fn(),
}));

const target: Target = { server: "work", workspace: "w1", tab: "w1:t1", pane: "%3",
  source: "codex", session: "aaaaaaaa-1111-4111-8111-111111111111" };

/** A multiplexer that knows nothing about agents: a screen and a key log. */
function fakeTerminal(screen: () => string): TerminalProvider & { keys: string[][]; reads: ScreenRead[] } {
  const keys: string[][] = [], reads: ScreenRead[] = [];
  const refuse = async () => { throw new Error("not used"); };
  return { kind: "fake", keys, reads, ping: async () => {}, snapshot: async () => ({}), listPanes: async () => [],
    processes: async () => ({ foregroundPids: [] }),
    readScreen: async (_server, _pane, read) => { reads.push(read); return screen(); },
    sendKeys: async (_server, _pane, sent) => { keys.push(sent); },
    prompt: refuse, create: refuse, startAgent: refuse, focusPane: refuse, renamePane: refuse, groupAction: refuse };
}

describe("the Hook through a terminal provider", () => {
  let restore: () => void;
  beforeEach(() => { vi.mocked(rpc).mockReset().mockRejectedValue(new Error("Herdr must not be called")); vi.mocked(validateTarget).mockReset().mockResolvedValue({}); });
  afterEach(() => restore?.());

  it("walks a terminal menu with reads and keys from the provider, never Herdr", async () => {
    let highlight = 0;
    const labels = ["Read only", "Ask for approval", "Full access"];
    const fake = fakeTerminal(() => "Choose permissions\n" + labels.map((label, index) => `${index === highlight ? "›" : " "} ${index + 1}. ${label}`).join("\n"));
    fake.sendKeys = async (_server, _pane, sent) => { fake.keys.push(sent); for (const key of sent) highlight += key === "down" ? 1 : -1; };
    restore = setTerminalProvider(fake);
    expect(terminalProvider()).toBe(fake);
    const hooks = new AgentHooks();
    await hooks.syncTerminalDialog(target, true);
    expect(await hooks.dialogAnswerKeys(target, ["3"])).toEqual(["Enter"]);
    expect(fake.keys).toEqual([["down", "down"]]);
    expect(fake.reads.every(read => read.scope === "agent" && read.source === "visible")).toBe(true);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("reads optional pane text as empty when the provider fails, and passes the read through", async () => {
    const fake = fakeTerminal(() => { throw new Error("gone"); });
    restore = setTerminalProvider(fake);
    expect(await readPaneText("work", "%3", { scope: "pane", source: "recent", lines: 40, format: "ansi", what: "Test read" })).toBe("");
    expect(fake.reads).toEqual([{ scope: "pane", source: "recent", lines: 40, format: "ansi" }]);
    restore();
    expect(terminalProvider()).toBe(routedTerminal);
  });
});

describe("a session-bound housekeeping close", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["new process", "reused pid", "new session", "new prompt", "new terminal", "new job after stop", "same shell"])("checks the foreground and terminal: %s", async change => {
    const guard = { target, terminal: "term", status: "idle", foreground: [{ pid: 42, start: "before" }], verifyTurn: async () => change !== "new prompt" };
    const stop = vi.spyOn(processes, "terminateTrees").mockResolvedValue(undefined);
    const pid = change === "new process" ? 43 : 42;
    vi.spyOn(processes, "processTable").mockResolvedValue(new Map([[pid, { parent: 10, command: "codex", start: change === "reused pid" ? "after" : "before" }]]));
    vi.mocked(validateTarget).mockResolvedValue({ terminal_id: "term", agent_status: "idle" });
    if (change === "new session") vi.mocked(validateTarget).mockRejectedValueOnce(new BridgeError(409, "Session changed."));
    vi.spyOn(herdrTerminal, "processes").mockImplementation(async () => ({
      shellPid: 10, foregroundPids: stop.mock.calls.length ? [change === "new job after stop" ? 44 : 10] : [pid],
    }));
    vi.spyOn(herdrTerminal, "snapshot").mockResolvedValue({ panes: [{ pane_id: target.pane, workspace_id: target.workspace,
      tab_id: target.tab, terminal_id: change === "new terminal" ? "other" : "term" }] });
    const close = vi.spyOn(herdrTerminal, "closePane").mockResolvedValue(undefined);
    const result = routedTerminal.closePane(target.server, target.pane, guard);
    if (change === "same shell") await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toMatchObject({ status: 409 });
    expect(stop).toHaveBeenCalledTimes(["new process", "reused pid", "new session", "new prompt"].includes(change) ? 0 : 1);
    expect(close).toHaveBeenCalledTimes(change === "same shell" ? 1 : 0);
  });
});

describe("the Herdr provider", () => {
  beforeEach(() => { vi.mocked(rpc).mockReset().mockResolvedValue({}); });

  it("rejects a partially readable foreground group for housekeeping", async () => {
    vi.mocked(rpc).mockResolvedValue({ process_info: { shell_pid: 10, foreground_processes: [{ pid: 12 }, { pid: "x" }] } });
    await expect(herdrTerminal.processes("s", "p", true)).rejects.toThrow(/foreground/);
  });

  it("sends exactly the Herdr requests the Hook sent before the provider existed", async () => {
    vi.mocked(rpc).mockImplementation(async (_server, method) => method === "agent.read" ? { read: { text: "screen" } }
      : method === "pane.process_info" ? { process_info: { shell_pid: 10, foreground_processes: [{ pid: 12 }, { pid: "x" }, { pid: 11 }] } }
      : method === "tab.create" ? { type: "tab_created", tab: { tab_id: "w:t2", workspace_id: "w" }, root_pane: { pane_id: "w:p3", tab_id: "w:t2", workspace_id: "w" } }
      : method === "workspace.create" ? { type: "workspace_created", workspace: { workspace_id: "w4" }, root_pane: { pane_id: "w4:p1", tab_id: "w4:t1", workspace_id: "w4" } } : {});
    const signal = new AbortController().signal;
    expect(await herdrTerminal.readScreen("s", "p", { scope: "agent", source: "visible", lines: 40, timeoutMs: 2_000 })).toBe("screen");
    await herdrTerminal.readScreen("s", "p", { scope: "pane", source: "recent", lines: 40, stripAnsi: false, format: "ansi" });
    await herdrTerminal.sendKeys("s", "p", ["esc"]);
    await herdrTerminal.prompt("s", "p", "hi");
    await herdrTerminal.prompt("s", "p", "hi", signal);
    expect(await herdrTerminal.processes("s", "p")).toEqual({ shellPid: 10, foregroundPids: [12, 11] });
    // The new tab's (or workspace's) first pane, as Herdr names it.
    expect(await herdrTerminal.create("s", { workspace: "w", label: "L", cwd: "/tmp" })).toEqual({ workspace: "w", tab: "w:t2", pane: "w:p3" });
    expect(await herdrTerminal.create("s", { label: "L", cwd: "/tmp", env: { PHREN_DISPATCH_ID: "dispatch-1" } })).toEqual({ workspace: "w4", tab: "w4:t1", pane: "w4:p1" });
    await herdrTerminal.startAgent("s", "p", { name: "n", kind: "claude", args: [], timeoutMs: 1_000 });
    await herdrTerminal.focusPane("s", "p");
    await herdrTerminal.renamePane("s", "p", "Named");
    await herdrTerminal.groupAction("s", "rename", { workspace: "w", tab: "t" }, "New");
    await herdrTerminal.groupAction("s", "close", { workspace: "w" });
    await herdrTerminal.ping("s");
    await herdrTerminal.snapshot("s");
    expect(vi.mocked(rpc).mock.calls).toStrictEqual([
      ["s", "agent.read", { target: "p", source: "visible", lines: 40, strip_ansi: true }, undefined, 2_000],
      ["s", "pane.read", { pane_id: "p", source: "recent", lines: 40, strip_ansi: false, format: "ansi" }, undefined, undefined],
      ["s", "agent.send_keys", { target: "p", keys: ["esc"] }],
      ["s", "agent.prompt", { target: "p", text: "hi" }],
      ["s", "agent.prompt", { target: "p", text: "hi" }, signal],
      ["s", "pane.process_info", { pane_id: "p" }],
      ["s", "tab.create", { workspace_id: "w", label: "L", cwd: "/tmp", focus: false, env: {} }],
      ["s", "workspace.create", { workspace_id: undefined, label: "L", cwd: "/tmp", focus: false, env: { PHREN_DISPATCH_ID: "dispatch-1" } }],
      ["s", "agent.start", { name: "n", kind: "claude", pane_id: "p", timeout_ms: 1_000 }, undefined, 6_000],
      ["s", "pane.focus", { pane_id: "p" }],
      ["s", "pane.rename", { pane_id: "p", label: "Named" }],
      ["s", "tab.rename", { tab_id: "t", label: "New" }],
      ["s", "workspace.close", { workspace_id: "w" }],
      ["s", "ping"],
      ["s", "session.snapshot"],
    ]);
  });

  it("runs remote Codex under a single retry loop in the Herdr pane", async () => {
    vi.mocked(rpc).mockImplementation(async () => ({ process_info: { shell_pid: 10, foreground_process_group_id: 10,
      foreground_processes: [{ pid: 20, cmdline: "codex resume thread --remote unix:///tmp/app.sock" }] } }));
    await herdrTerminal.startAgent("s", "p", { name: "worker", kind: "codex", args: ["resume", "thread", "--remote", "unix:///tmp/app.sock"], timeoutMs: 1000 });
    const writes = vi.mocked(rpc).mock.calls.filter(call => call[1] === "pane.send_text");
    expect(writes).toHaveLength(1);
    const line = String(writes[0][2]?.text);
    expect(line).toMatch(/^exec \/bin\/sh .*phren-attach-[\da-f-]+'?$/);
    expect(line).not.toMatch(/socket=|codex resume|thread|app\.sock/);
    const file = line.slice("exec /bin/sh ".length).replace(/^'|'$/g, "");
    try {
      const script = await readFile(file, "utf8");
      expect(script).toContain('rm -f "$0"');
      expect(script).toContain("Retrying attachment");
      expect(script).toContain("codex resume thread --remote unix:///tmp/app.sock");
    } finally { await unlink(file); }
  });

  it("types phren agent at the pane's shell, waits for it, then reports and names it", async () => {
    let polls = 0;
    vi.mocked(rpc).mockImplementation(async (_server, method) => {
      if (method !== "pane.process_info") return {};
      // The shell holds the foreground before the command and for one poll after it.
      const agent = polls++ >= 2;
      return { process_info: { shell_pid: 10, foreground_process_group_id: agent ? 20 : 10,
        foreground_processes: [agent ? { pid: 20, cmdline: "node /opt/homebrew/bin/phren agent -i --model it's" } : { pid: 10, cmdline: "-zsh" }] } };
    });
    await herdrTerminal.startAgent("s", "w1:p1", { name: "worker", kind: "phren", args: ["agent", "-i", "--model", "it's"], timeoutMs: 5_000 });
    const calls = vi.mocked(rpc).mock.calls.filter(call => call[1] !== "pane.process_info");
    expect(calls).toStrictEqual([
      ["s", "pane.send_text", { pane_id: "w1:p1", text: `phren agent -i --model 'it'\\''s'; herdr pane release-agent "$HERDR_PANE_ID" --source phren-hook --agent phren >/dev/null 2>&1` }],
      ["s", "pane.send_keys", { pane_id: "w1:p1", keys: ["Enter"] }],
      ["s", "pane.report_agent", { pane_id: "w1:p1", source: "phren-hook", agent: "phren", state: "idle" }],
      ["s", "agent.rename", { target: "w1:p1", name: "worker" }],
    ]);
    expect(vi.mocked(rpc).mock.calls.some(call => call[1] === "agent.start")).toBe(false);
  });

  it("refuses a busy pane for phren agent the way Herdr does, so the launch waits for the shell", async () => {
    vi.mocked(rpc).mockImplementation(async () => ({ process_info: { shell_pid: 10, foreground_process_group_id: 30, foreground_processes: [{ pid: 30, cmdline: "zsh -l" }] } }));
    const refused = await herdrTerminal.startAgent("s", "p", { name: "n", kind: "phren", args: ["agent", "-i"], timeoutMs: 5_000 }).catch(error => error);
    expect(refused).toBeInstanceOf(BridgeError);
    expect(refused.details).toEqual({ herdrCode: "agent_pane_busy" });
    expect(vi.mocked(rpc).mock.calls.map(call => call[1])).toEqual(["pane.process_info"]);
  });

  it("quotes only the words that need it", () => {
    expect(phrenCommandLine(["agent", "-i", "--model", "openrouter/deepseek/v4:free"])).toMatch(/^phren agent -i --model openrouter\/deepseek\/v4:free; /);
    expect(phrenCommandLine(["agent", "--model", "a b; rm -rf ~"])).toMatch(/^phren agent --model 'a b; rm -rf ~'; /);
  });

  it("prompts and sends keys to a reported phren pane through the pane, never another agent", async () => {
    const unnamed = new BridgeError(409, "Herdr: agent p is not an active named agent", { herdrCode: "agent_not_ready" });
    let agent = "phren";
    vi.mocked(rpc).mockImplementation(async (_server, method) => {
      if (method === "agent.prompt" || method === "agent.send_keys") throw unnamed;
      return method === "pane.get" ? { pane: { pane_id: "p", agent } } : {};
    });
    await herdrTerminal.prompt("s", "p", "line one\nline two");
    await herdrTerminal.sendKeys("s", "p", ["esc"]);
    expect(vi.mocked(rpc).mock.calls.filter(call => call[1].startsWith("pane.send"))).toStrictEqual([
      ["s", "pane.send_text", { pane_id: "p", text: "\x1b[200~line one\nline two\x1b[201~" }, undefined],
      ["s", "pane.send_keys", { pane_id: "p", keys: ["Enter"] }, undefined],
      ["s", "pane.send_keys", { pane_id: "p", keys: ["esc"] }],
    ]);
    // Any other pane keeps Herdr's refusal unless its harness is in the foreground.
    agent = "claude";
    await expect(herdrTerminal.prompt("s", "p", "hi")).rejects.toBe(unnamed);
  });

  it("types into a pane Herdr refuses by name when the detected harness is its foreground program", async () => {
    const unnamed = new BridgeError(409, "Herdr: agent w1:p2 is not an active named agent", { herdrCode: "agent_not_ready" });
    let status = "working", foreground = "/usr/local/bin/claude --permission-mode auto", shellInFront = false;
    vi.mocked(rpc).mockImplementation(async (_server, method) => {
      if (method === "agent.prompt") throw unnamed;
      if (method === "pane.get") return { pane: { pane_id: "w1:p2", agent: "claude", agent_status: status } };
      if (method === "pane.process_info") return { process_info: { pane_id: "w1:p2", shell_pid: 100,
        foreground_process_group_id: shellInFront ? 100 : 200, foreground_processes: [{ pid: 200, cmdline: foreground }] } };
      return {};
    });
    const typed = () => vi.mocked(rpc).mock.calls.filter(call => call[1].startsWith("pane.send"));
    await herdrTerminal.prompt("s", "w1:p2", "Sample follow-up");
    expect(typed()).toStrictEqual([
      ["s", "pane.send_text", { pane_id: "w1:p2", text: "\x1b[200~Sample follow-up\x1b[201~" }, undefined],
      ["s", "pane.send_keys", { pane_id: "w1:p2", keys: ["Enter"] }, undefined],
    ]);
    vi.mocked(rpc).mockClear();
    // Never into a starting harness, a dialog it draws, a shell, or another program.
    for (const [nextStatus, nextForeground, nextShell] of [["unknown", foreground, false], ["blocked", foreground, false],
      ["idle", foreground, true], ["idle", "/usr/local/bin/codex", false], ["idle", "vim notes.txt", false]] as const) {
      status = nextStatus; foreground = nextForeground; shellInFront = nextShell;
      await expect(herdrTerminal.prompt("s", "w1:p2", "Sample follow-up")).rejects.toBe(unnamed);
    }
    expect(typed()).toStrictEqual([]);
  });

  it("lists panes with Herdr's agent report as hints, and none for a plain shell", () => {
    const s = { panes: [
      { pane_id: "p1", tab_id: "t1", workspace_id: "w1", agent: "claude", agent_status: "idle", foreground_cwd: "/repo", cwd: "/", terminal_title_stripped: "Claude",
        agent_session: { kind: "id", agent: "claude", value: "aaaaaaaa-1111-4111-8111-111111111111" } },
      // A report naming another agent is not this pane's conversation.
      { pane_id: "p2", tab_id: "t1", workspace_id: "w1", agent: "codex", agent_session: { kind: "id", agent: "claude", value: "x" } },
      { pane_id: "p3", tab_id: "t1", workspace_id: "w1", cwd: "/home", label: "shell" },
      { pane_id: 4, tab_id: "t1", workspace_id: "w1" },
    ] };
    expect(herdrPanes("default", s)).toEqual([
      { server: "default", workspace: "w1", tab: "t1", pane: "p1", cwd: "/repo", title: "Claude", label: undefined,
        hints: { agent: "claude", status: "idle", session: "aaaaaaaa-1111-4111-8111-111111111111" } },
      { server: "default", workspace: "w1", tab: "t1", pane: "p2", cwd: undefined, title: undefined, label: undefined,
        hints: { agent: "codex", status: undefined, session: undefined } },
      { server: "default", workspace: "w1", tab: "t1", pane: "p3", cwd: "/home", title: undefined, label: "shell" },
    ]);
  });
});

it.each([["codex", "Tab"], ["claude", "Enter"]] as const)("submits one bracketed paste to foreground %s", async (agent, key) => {
  vi.mocked(rpc).mockReset().mockImplementation(async (_, method) => {
    if (method === "pane.get") return { pane: { agent, agent_status: "working" } };
    if (method === "pane.process_info") return { process_info: { shell_pid: 1, foreground_process_group_id: 2, foreground_processes: [{ cmdline: agent }] } };
    return {};
  });
  await herdrTerminal.prompt("s", "p", "review", undefined, key);
  expect(vi.mocked(rpc).mock.calls.filter(call => call[1].startsWith("pane.send"))).toEqual([
    ["s", "pane.send_text", { pane_id: "p", text: "\x1b[200~review\x1b[201~" }, undefined],
    ["s", "pane.send_keys", { pane_id: "p", keys: [key] }, undefined],
  ]);
});

it("keeps the paste uncertain when the foreground fallback loses Enter", async () => {
  vi.mocked(rpc).mockImplementation(async (_server, method) => {
    if (method === "agent.prompt") throw new BridgeError(409, "Herdr: agent p is not an active named agent", { herdrCode: "agent_not_ready" });
    if (method === "pane.send_keys") throw new BridgeError(409, "gone", { herdrCode: "pane_not_found" });
    return method === "pane.get" ? { pane: { pane_id: "p", agent: "phren" } } : {};
  });
  await expect(herdrTerminal.prompt("s", "p", "go")).rejects.toThrow(/pasted but submission could not be confirmed/);
  expect(vi.mocked(rpc).mock.calls.filter(call => call[1] === "pane.send_text")).toHaveLength(1);
});
