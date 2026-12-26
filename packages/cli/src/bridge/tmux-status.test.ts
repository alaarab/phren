// Status on tmux beyond Claude's and Codex's lifecycle events: OpenCode's
// plugin record, Copilot's session log, phren-agent's events, and terminal
// dialogs without a hook behind them. Plus the tmux follow-ups around them:
// socket discovery, the pane a process runs in, health and the canary's server.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { copilotProcessStatus, copilotStatusFromEvents, opencodeProcessStatus, opencodeTurnStamps } from "./harness-status.js";
import { opencodeTurn, turnPhase } from "./turn-records.js";
import { codexStartupStatus, dialogStatus, notePaneStatus, paneStatus, resetPaneStatus, screenDialog, settleBlockedPane, startupStatus } from "./pane-status.js";
import { resetTmuxBinary, setTmuxDeps, tmuxHealth, tmuxServers, tmuxServersStrict, tmuxSnapshot, tmuxSocketsIn } from "./terminal-tmux.js";
import { BridgeError } from "./protocol.js";
import { terminalPaneFromEnv } from "./terminal.js";
import { canaryServer } from "./canary.js";
import { describeTerminal, terminalHealth } from "./health.js";
import { resetSharedHerdrState } from "./herdr.js";

const CLAUDE_DIALOG = " Bash command\n\n   rm -rf build\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend";
const CODEX_HOOKS_MENU = "  Hooks need review\n  3 hooks are new or changed.\n  Hooks can run outside the sandbox after you trust them.\n\n\u203a 1. Review hooks\n  2. Trust all and continue\n  3. Continue without trusting (hooks won't run)\n\n  enter confirm \u00b7 esc skip";
const CODEX_TRUST_MENU = "  Folder access\n  /tmp/repro\n  Trust this folder? Codex can read, edit, and run files here.\n\n\u203a 1. Trust and continue\n  2. Back to Agent Command Center\n\n  enter continue \u00b7 esc back";
const CODEX_COMPOSER = "  >_ OpenAI Codex (v0.158.0)\n     ~/Projects/phren\n\n\u26a0 Heads up, you have less than 25% of your weekly limit left.\n\n\u203a Ask Codex to do anything\n  GPT-6-Astra xhigh \u00b7 ~/Projects/phren\n  \u2190 for agents \u00b7 ? for shortcuts";
const CODEX_DIALOG = "Would you like to run the following command?\n\n  $ rm -rf build\n\n› 1. Yes, proceed (y)\n  2. Yes, and don't ask again for this command (p)\n  3. No, and tell Codex what to do differently (esc)\n\n  Press enter to confirm or esc to cancel";
const OPENCODE_DIALOG = [
  "  ┃  △ Permission required",
  "  ┃    ← Access external directory ~/apps",
  "  ┃",
  "  ┃   \x1b[48;2;245;167;66mAllow once\x1b[0m\x1b[48;2;30;30;30m   Allow always   \x1b[48;2;30;30;30mReject\x1b[0m",
].join("\n");
const row = (values: Record<string, string>) => ["session_id", "session_name", "session_attached", "session_activity", "window_id", "window_name",
  "window_active", "pane_id", "pane_pid", "pane_tty", "pane_active", "pane_current_path", "pane_current_command", "@phren_agent", "pane_title", "@phren_label"]
  .map(field => values[field] ?? "").join("\t");
const pane = (id: string, tty: string, command: string, title = "") => row({ session_id: "$1", session_name: "work", session_attached: "1", session_activity: "1",
  window_id: `@${id}`, window_name: command, window_active: "1", pane_id: `%${id}`, pane_pid: `${id}00`, pane_tty: `/dev/${tty}`, pane_active: "1",
  pane_current_path: "/repo", pane_current_command: command, pane_title: title });

function fakeTmux(options: { panes?: string; ps?: string; screens?: Record<string, string>; sockets?: string[]; answering?: string[]; sessionPaths?: Record<string, string[]> } = {}) {
  const calls: { socket: string; args: string[] }[] = [];
  const restore = setTmuxDeps({
    binary: () => "/usr/bin/tmux",
    version: async () => "tmux 3.4\n",
    processes: async () => options.ps ?? "",
    sockets: async () => options.sockets ?? [],
    sleep: async () => {},
    run: async (socket, args) => {
      calls.push({ socket, args });
      if (args[0] === "list-sessions") {
        if (options.answering && !options.answering.includes(socket)) {
          const { BridgeError } = await import("./protocol.js");
          throw new BridgeError(503, "tmux is not running on this computer.", { code: "not_running" });
        }
        return options.sessionPaths?.[socket] ? `${options.sessionPaths[socket].join("\n")}\n` : "$1\n";
      }
      if (args[0] === "list-panes") return options.panes ?? "";
      if (args[0] === "capture-pane") return options.screens?.[args[args.indexOf("-t") + 1]] ?? "";
      if (args[0] === "display-message") return "$1\t@2\n";
      return "";
    },
  });
  return { calls, restore };
}

let restore: (() => void) | undefined;
let home: string;
beforeEach(async () => { home = await mkdtemp(path.join(tmpdir(), "phren-tmux-status-")); });
afterEach(async () => {
  restore?.(); restore = undefined; resetPaneStatus(); resetSharedHerdrState(); resetTmuxBinary();
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

describe("dialogs on a working pane's screen", () => {
  it("recognises each harness's own dialog, and not a numbered list in its output", () => {
    expect(screenDialog("claude", CLAUDE_DIALOG)).toBe(true);
    expect(screenDialog("claude", "Here is the plan:\n1. Read the tests\n2. Fix the bug\n")).toBe(false);
    expect(screenDialog("codex", CODEX_DIALOG)).toBe(true);
    expect(screenDialog("codex", "• Working (5s • esc to interrupt)\n\n› Ask Codex to do anything")).toBe(false);
    expect(screenDialog("opencode", OPENCODE_DIALOG)).toBe(true);
    expect(screenDialog("opencode", "1. one\n2. two\nEsc to cancel")).toBe(false);
    expect(screenDialog("phren", CLAUDE_DIALOG)).toBe(true);
  });

  it.each(["default", "accept-edits", "plan", "auto", "bypass"])("clears a confirmed blocked pane at the %s permission-mode footer", async mode => {
    let now = 6_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let screen = CLAUDE_DIALOG;
    const read = async () => screen;
    const base = notePaneStatus("tmux", "p-footer", "terminal-footer", "blocked");
    const blocked = await dialogStatus("tmux", "p-footer", "terminal-footer", "claude", base, read);
    expect(blocked).toMatchObject({ status: "blocked" });
    const file = mode === "bypass" ? "accept-edits" : mode;
    screen = readFileSync(new URL(`./fixtures/claude/2.1.284/permission-mode-${file}-herdr.ansi`, import.meta.url), "utf8");
    // Bypass uses Claude's supported footer string; the other modes are captured screens.
    if (mode === "bypass") screen = screen.replace("accept edits on", "bypass permissions on");
    now += 350;
    const cleared = await dialogStatus("tmux", "p-footer", "terminal-footer", "claude", base, read);
    expect(cleared).toMatchObject({ status: "working" });
    expect(cleared!.seq).toBeGreaterThan(blocked!.seq);
    expect(await paneStatus("tmux", "p-footer", "terminal-footer")).toMatchObject({ status: "working" });
  });

  it("marks a working pane blocked while its dialog shows, reading at most once per window", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let screen = CLAUDE_DIALOG;
    const read = vi.fn(async () => screen);
    const base = notePaneStatus("tmux", "p1", "p1:1", "working");
    const first = await dialogStatus("tmux", "p1", "p1:1", "claude", base, read);
    expect(first).toMatchObject({ status: "blocked" });
    expect(first!.seq).toBeGreaterThan(base.seq);
    // Within the window the screen is not read again.
    now += 100;
    screen = "❯ ";
    expect(await dialogStatus("tmux", "p1", "p1:1", "claude", base, read)).toMatchObject({ status: "blocked" });
    expect(read).toHaveBeenCalledTimes(2);
    // The dialog went away: working again, with a newer sequence.
    now += 3_000;
    const after = await dialogStatus("tmux", "p1", "p1:1", "claude", base, read);
    expect(after).toMatchObject({ status: "working" });
    expect(after!.seq).toBeGreaterThan(first!.seq);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("settles a lifecycle-blocked pane only after observing its dialog disappear, preserving failed reads", async () => {
    let now = 4_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let screen = "Still drawing";
    const read = vi.fn(async () => screen);
    const base = notePaneStatus("tmux", "p6", "p6:1", "blocked");
    const status = () => dialogStatus("tmux", "p6", "p6:1", "claude", base, read);
    // A lifecycle request alone is not evidence that its dialog has gone.
    expect(await status()).toEqual(base);
    now += 3_000; screen = CLAUDE_DIALOG;
    const blocked = await status();
    expect(blocked).toMatchObject({ status: "blocked" });
    now += 100; screen = "✻ Working (esc to interrupt)\n❯ ";
    expect(await status()).toEqual(blocked);
    now += 2_000;
    read.mockRejectedValueOnce(new Error("terminal unavailable"));
    expect(await status()).toEqual(blocked);
    now += 3_000; screen = "✻ Working (esc to interrupt)\n❯ ";
    const settled = await status();
    expect(settled).toMatchObject({ status: "working" });
    expect(settled!.seq).toBeGreaterThan(blocked!.seq);
    expect(await paneStatus("tmux", "p6", "p6:1")).toMatchObject({ status: "working" });
  });

  it("never reads an idle pane, and clears when the phone answers", async () => {
    let now = 2_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const read = vi.fn(async () => CODEX_DIALOG);
    const idle = notePaneStatus("tmux", "p2", "p2:1", "idle");
    expect(await dialogStatus("tmux", "p2", "p2:1", "codex", idle, read)).toEqual(idle);
    expect(await dialogStatus("tmux", "p2", "p2:1", "codex", undefined, read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    const working = notePaneStatus("tmux", "p2", "p2:1", "working");
    expect(await dialogStatus("tmux", "p2", "p2:1", "codex", working, read)).toMatchObject({ status: "blocked" });
    // Answered from the phone: settled at once, and not read again for a window.
    settleBlockedPane("tmux", "p2", 0);
    now += 100;
    expect(await dialogStatus("tmux", "p2", "p2:1", "codex", working, read)).toMatchObject({ status: "working" });
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe("a fresh Codex before its first lifecycle event", () => {
  // Codex runs SessionStart only with its first turn, so until then its screen is all there is.
  it("reads a startup menu as blocked, a turn as working, its composer as idle, anything else as still starting", () => {
    expect(codexStartupStatus(CODEX_HOOKS_MENU)).toBe("blocked");
    expect(codexStartupStatus(CODEX_TRUST_MENU)).toBe("blocked");
    expect(codexStartupStatus(CODEX_COMPOSER)).toBe("idle");
    expect(codexStartupStatus(`\x1b[1m\u203a\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m\n  \x1b[1m?\x1b[0m for shortcuts`)).toBe("idle");
    expect(codexStartupStatus(CODEX_COMPOSER.replace("\u203a Ask Codex", "\u2022 Working (3s \u2022 esc to interrupt)\n\n\u203a Ask Codex"))).toBe("working");
    expect(codexStartupStatus("  >_ OpenAI Codex (v0.158.0)\n")).toBeUndefined();
    expect(codexStartupStatus("\u203a Ask Codex to do anything\n")).toBeUndefined();
    // Codex 0.155 draws only its model line under the composer.
    expect(codexStartupStatus("\u203a Ok\n\u2022 Sounds good.\n  done 11:24 AM\n\u203a Ask Codex to do anything\n  gpt-6-luna medium \u00b7 ~ \u00b7 Respond to greeting")).toBe("idle");
    // An earlier prompt row with output below it is not the composer.
    expect(codexStartupStatus("\u203a Ok\n\u2022 One\n\u2022 Two\n\u2022 Three\n\u2022 Four")).toBeUndefined();
  });

  it("reads the screen at most once per window, only for Codex, and keeps its reading when a read fails", async () => {
    let now = 3_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let screen = CODEX_HOOKS_MENU;
    const read = vi.fn(async () => screen);
    expect(await startupStatus("tmux", "p5", "p5:1", "claude", read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    const blocked = await startupStatus("tmux", "p5", "p5:1", "codex", read);
    expect(blocked).toMatchObject({ status: "blocked" });
    screen = CODEX_COMPOSER;
    expect(await startupStatus("tmux", "p5", "p5:1", "codex", read)).toEqual(blocked);
    now += 3_000;
    const idle = await startupStatus("tmux", "p5", "p5:1", "codex", read);
    expect(idle).toMatchObject({ status: "idle" });
    expect(idle!.seq).toBeGreaterThan(blocked!.seq);
    now += 3_000;
    read.mockRejectedValueOnce(new Error("gone"));
    expect(await startupStatus("tmux", "p5", "p5:1", "codex", read)).toEqual(idle);
    // Another terminal in the pane starts over.
    now += 3_000;
    screen = "";
    expect(await startupStatus("tmux", "p5", "p5:2", "codex", read)).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(4);
  });
});

describe("OpenCode's status from phren's plugin", () => {
  it("records working, blocked and idle by PID from OpenCode's events", async () => {
    vi.stubEnv("PHREN_PATH", home);
    vi.stubEnv("PHREN_FANOUT_JOB", "");
    const url = new URL("../../plugins/opencode/phren-transcript.js", import.meta.url);
    const { PhrenTranscriptPlugin } = await import(url.href) as { PhrenTranscriptPlugin: () => Promise<Record<string, (input: unknown, output?: unknown) => Promise<void>>> };
    const handlers = await PhrenTranscriptPlugin();
    const file = path.join(home, ".runtime", "sessions", `opencode-status-${process.pid}.json`);
    const status = async () => JSON.parse(await readFile(file, "utf8")).status as string;
    const event = (type: string, properties: Record<string, unknown>) => handlers.event({ event: { type, properties } });

    await handlers["chat.message"]({ sessionID: "ses_main1" }, { message: { id: "msg_1", role: "user" }, parts: [] });
    expect(await status()).toBe("working");
    await event("permission.updated", { id: "per_1", sessionID: "ses_main1", type: "bash" });
    expect(await status()).toBe("blocked");
    // Still busy while the ask waits: blocked holds.
    await event("session.status", { sessionID: "ses_main1", status: { type: "busy" } });
    expect(await status()).toBe("blocked");
    await event("permission.replied", { sessionID: "ses_main1", permissionID: "per_1", response: "once" });
    expect(await status()).toBe("working");
    // A subagent going idle is not the pane going idle.
    await event("session.created", { info: { id: "ses_child2", parentID: "ses_main1" } });
    await event("session.idle", { sessionID: "ses_child2" });
    expect(await status()).toBe("working");
    await event("session.idle", { sessionID: "ses_main1" });
    expect(await status()).toBe("idle");
    expect(await opencodeProcessStatus([process.pid], home)).toBe("idle");
    // The same transitions stamp the turn dispatch returns read: busy, then idle after it.
    const stamps = await opencodeTurnStamps([process.pid], home);
    expect(stamps).toMatchObject({ session: "ses_main1", busyAt: expect.any(String), idleAt: expect.any(String) });
    expect(Date.parse(stamps!.idleAt!)).toBeGreaterThanOrEqual(Date.parse(stamps!.busyAt!));
    await handlers["chat.message"]({ sessionID: "ses_main1" }, { message: { id: "msg_2", role: "user" }, parts: [] });
    const next = await opencodeTurnStamps([process.pid], home);
    expect(next!.idleAt).toBeUndefined();
    expect(Date.parse(next!.busyAt!)).toBeGreaterThanOrEqual(Date.parse(stamps!.idleAt!));
  });

  it("turns the plugin's stamps into a turn record, and an older plugin's record into none", async () => {
    const folder = path.join(home, ".runtime", "sessions");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "opencode-status-21.json"), JSON.stringify({ status: "idle", session: "ses_abc", at: "2026-09-01T00:00:02Z",
      busyAt: "2026-09-01T00:00:01Z", idleAt: "2026-09-01T00:00:02Z" }));
    await writeFile(path.join(folder, "opencode-status-22.json"), JSON.stringify({ status: "idle", session: "ses_abc", at: "2026-09-01T00:00:03Z" }));
    await writeFile(path.join(folder, "opencode-status-23.json"), JSON.stringify({ status: "working", session: "ses_abc", at: "2026-09-01T00:00:04Z",
      busyAt: "2026-09-01T00:00:04Z" }));
    vi.stubEnv("PHREN_PATH", home);
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(home, "bridge"));
    expect(turnPhase((await opencodeTurn([21, 22], "term-o"))!)).toEqual({ phase: "ended", at: "2026-09-01T00:00:02Z" });
    expect(turnPhase((await opencodeTurn([21, 23], "term-o"))!)).toEqual({ phase: "working", since: "2026-09-01T00:00:04Z" });
    expect(await opencodeTurn([22], "term-o")).toBeUndefined();
  });

  it("advances a conversation's Stop sequence across turns and suppresses an older observation", async () => {
    const folder = path.join(home, ".runtime", "sessions");
    await mkdir(folder, { recursive: true });
    vi.stubEnv("PHREN_PATH", home);
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(home, "bridge"));
    const file = path.join(folder, "opencode-status-31.json");
    const stamp = (busyAt: string, idleAt: string) =>
      writeFile(file, JSON.stringify({ status: "idle", session: "ses_turn", at: idleAt, busyAt, idleAt }));
    await stamp("2026-09-01T00:00:01Z", "2026-09-01T00:00:02Z");
    expect((await opencodeTurn([31], "term-o"))!.stop!.seq).toBe(2);
    // The same idle stamp is the same finished turn, not a new one.
    expect((await opencodeTurn([31], "term-o"))!.stop!.seq).toBe(2);
    await stamp("2026-09-01T00:00:03Z", "2026-09-01T00:00:04Z");
    expect((await opencodeTurn([31], "term-o"))!.stop!.seq).toBe(4);
    // An older stamp arriving after the newer one is the same finished turn, not another.
    await stamp("2026-09-01T00:00:01Z", "2026-09-01T00:00:02Z");
    expect(await opencodeTurn([31], "term-o")).toBeUndefined();
    // The newer stamp still names the same completion.
    await stamp("2026-09-01T00:00:03Z", "2026-09-01T00:00:04Z");
    expect((await opencodeTurn([31], "term-o"))!.stop!.seq).toBe(4);
  });

  it("takes the newest record among a pane's processes", async () => {
    const folder = path.join(home, ".runtime", "sessions");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "opencode-status-11.json"), JSON.stringify({ status: "idle", at: "2026-09-01T00:00:00Z" }));
    await writeFile(path.join(folder, "opencode-status-12.json"), JSON.stringify({ status: "working", at: "2026-09-02T00:00:00Z" }));
    await writeFile(path.join(folder, "opencode-status-13.json"), JSON.stringify({ status: "exploded", at: "2026-09-03T00:00:00Z" }));
    expect(await opencodeProcessStatus([11, 12, 13], home)).toBe("working");
    expect(await opencodeProcessStatus([11], home)).toBe("idle");
    expect(await opencodeProcessStatus([99], home)).toBeUndefined();
  });
});

describe("Copilot's status from its session log", () => {
  const fixture = readFileSync(new URL("./fixtures/copilot/1.0.87/events.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean);
  const upTo = (type: string, nth = 1) => {
    let seen = 0;
    const index = fixture.findIndex(line => JSON.parse(line).type === type && ++seen === nth);
    return fixture.slice(0, index + 1);
  };

  it("follows a prompt through its model calls, a permission and the final answer", () => {
    expect(copilotStatusFromEvents(fixture.slice(0, 1))).toBe("idle");
    expect(copilotStatusFromEvents(upTo("user.message", 2))).toBe("working");
    // A turn that ends without the final answer is one model call of several.
    expect(copilotStatusFromEvents(upTo("assistant.turn_end", 2))).toBe("working");
    expect(copilotStatusFromEvents(upTo("permission.requested"))).toBe("blocked");
    expect(copilotStatusFromEvents(upTo("permission.completed"))).toBe("working");
    expect(copilotStatusFromEvents(fixture)).toBe("idle");
    expect(copilotStatusFromEvents([...upTo("user.message", 2), JSON.stringify({ type: "abort", data: {} })])).toBe("idle");
    expect(copilotStatusFromEvents(["not json", ""])).toBeUndefined();
  });

  it("reads the log of the conversation the process shows", async () => {
    const session = "00000000-0000-4000-8000-000000000187";
    await mkdir(path.join(home, "logs"), { recursive: true });
    await writeFile(path.join(home, "logs", "process-1-4242.log"), `2026-09-22T19:00:00.000Z [INFO] Registering foreground session: ${session}\n`);
    await mkdir(path.join(home, "session-state", session), { recursive: true });
    const log = path.join(home, "session-state", session, "events.jsonl");
    await writeFile(log, upTo("permission.requested").join("\n") + "\n");
    expect(await copilotProcessStatus([4242], home)).toBe("blocked");
    await writeFile(log, fixture.join("\n") + "\n");
    expect(await copilotProcessStatus([4242], home)).toBe("idle");
    expect(await copilotProcessStatus([1], home)).toBeUndefined();
  });
});

describe("the tmux snapshot's status for every harness", () => {
  const PANES = [pane("1", "ttys001", "opencode"), pane("2", "ttys002", "node"), pane("3", "ttys003", "codex"), pane("4", "ttys004", "node")].join("\n");
  const PS = [
    "  110   110   110 ttys001  opencode",
    "  210   210   210 ttys002  node /usr/lib/node_modules/@github/copilot/index.js",
    "  310   310   310 ttys003  codex",
    "  410   410   410 ttys004  node /usr/local/bin/phren-agent",
  ].join("\n");

  it("OpenCode from its plugin, Copilot and phren-agent idle without records, Codex blocked by its dialog", async () => {
    vi.stubEnv("PHREN_PATH", home);
    vi.stubEnv("COPILOT_HOME", path.join(home, "copilot"));
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(home, "bridge"));
    const folder = path.join(home, ".runtime", "sessions");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "opencode-status-110.json"), JSON.stringify({ status: "working", at: new Date().toISOString() }));
    notePaneStatus("tmux", "p3", "p3:300", "working");
    const fake = fakeTmux({ panes: PANES, ps: PS, screens: { "%3": CODEX_DIALOG } });
    restore = fake.restore;
    const s = await tmuxSnapshot("tmux");
    const statuses = Object.fromEntries((s.panes as { pane_id: string; agent?: string; agent_status?: string }[]).map(p => [p.pane_id, [p.agent, p.agent_status]]));
    expect(statuses).toEqual({ p1: ["opencode", "working"], p2: ["copilot", "idle"], p3: ["codex", "blocked"], p4: ["phren", "idle"] });
    // Only the working panes' screens were read.
    expect(fake.calls.filter(call => call.args[0] === "capture-pane").map(call => call.args[call.args.indexOf("-t") + 1]).sort()).toEqual(["%1", "%3", "%3"]);
    // phren-agent reports turns through its lifecycle events.
    notePaneStatus("tmux", "p4", "p4:400", "working");
    expect(((await tmuxSnapshot("tmux")).panes as { agent_status?: string }[])[3].agent_status).toBe("working");
  });

  it("Codex with no lifecycle event yet from its screen, and its title without the spinner", async () => {
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(home, "bridge"));
    const fake = fakeTmux({ panes: pane("3", "ttys003", "codex", "\u2838 Fix the tests"), ps: "  310   310   310 ttys003  codex", screens: { "%3": CODEX_COMPOSER } });
    restore = fake.restore;
    expect((await tmuxSnapshot("tmux")).panes).toEqual([expect.objectContaining({ agent: "codex", agent_status: "idle", title: "Fix the tests" })]);
  });
});

describe("tmux sockets, the pane a process runs in, health and the canary", () => {
  it("lists every socket that answers, not only default and phren", async () => {
    ({ restore } = fakeTmux({ sockets: ["default", "work", "phren", "stale"], answering: ["default", "work"] }));
    expect((await tmuxServers()).map(server => server.session)).toEqual(["tmux", "tmux-work", "tmux-phren"]);
  });

  it("strict discovery skips a stopped server but fails on a timeout", async () => {
    let slow = "timeout";
    const undo = setTmuxDeps({
      binary: () => "/usr/bin/tmux",
      sockets: async () => ["default", "work", "slow"],
      run: async (socket, args) => {
        if (args[0] !== "list-sessions") return "";
        if (socket === "work" || socket === "phren") throw new BridgeError(503, "tmux is not running on this computer.", { code: "not_running" });
        if (socket === "slow" && slow === "timeout") throw new BridgeError(504, "tmux did not answer. Refresh before trying again.");
        if (socket === "slow") throw new BridgeError(503, "tmux is not running on this computer.", { code: "not_running" });
        return "/home/me/repo\n";
      },
    });
    try {
      await expect(tmuxServersStrict()).rejects.toThrow("did not answer");
      slow = "stopped";
      expect((await tmuxServersStrict()).map(server => server.session)).toEqual(["tmux"]);
    } finally { undo(); }
  });

  // tmux and a shebang script need a Unix-like host.
  it.skipIf(process.platform === "win32")("strict discovery propagates a permission failure instead of calling the server stopped", async () => {
    const bin = await mkdtemp(path.join(tmpdir(), "phren-tmux-permission-"));
    const tmux = path.join(bin, "tmux");
    await writeFile(tmux, "#!/bin/sh\necho 'error connecting to /tmp/tmux-501/default (Permission denied)' >&2\nexit 1\n");
    await chmod(tmux, 0o755);
    const undo = setTmuxDeps({ binary: () => tmux, sockets: async () => ["default"] });
    try {
      vi.stubEnv("PHREN_TMUX", "on");
      vi.stubEnv("PATH", bin);
      resetTmuxBinary();
      // The default runner translates tmux's stderr itself; a permission
      // problem must not become the not_running code that discovery skips.
      await expect(tmuxServersStrict()).rejects.toThrow(/Permission denied/);
    } finally { undo(); await rm(bin, { recursive: true, force: true }); }
  });

  it("strict discovery checks every candidate, including one past the display cap", async () => {
    const sockets = Array.from({ length: 20 }, (_, index) => `w${index}`);
    const undo = setTmuxDeps({
      binary: () => "/usr/bin/tmux",
      sockets: async () => sockets,
      run: async (socket, args) => {
        if (args[0] !== "list-sessions") return "";
        if (socket === "phren") throw new BridgeError(503, "tmux is not running on this computer.", { code: "not_running" });
        return "/home/me/repo\n";
      },
    });
    try {
      expect((await tmuxServersStrict()).map(server => server.session)).toEqual(["tmux", ...sockets.map(socket => `tmux-${socket}`)]);
    } finally { undo(); }
  });

  it("never lists a test's private server, by its socket's name or its sessions in a test's temp folder", async () => {
    const leaked = path.join(tmpdir(), "phren-deps-test-2026-10-04", "phren-tmux-it-Qc4LM8");
    ({ restore } = fakeTmux({
      sockets: ["phren-test-273881", "phren-scroll-test-3337436", "sugg-test", "leftover", "scratch", "work"],
      sessionPaths: { leftover: [leaked, path.join("/tmp", "phren-tmux-scroll-x1")], scratch: [leaked, "/home/me/repo"], work: ["/home/me/work"] },
    }));
    expect((await tmuxServers()).map(server => server.session)).toEqual(["tmux", "tmux-scratch", "tmux-work", "tmux-phren"]);
    expect((await tmuxServersStrict()).map(server => server.session)).toEqual(expect.arrayContaining([
      "tmux-phren-test-273881", "tmux-phren-scroll-test-3337436", "tmux-sugg-test", "tmux-leftover",
    ]));
  });

  // tmux runs on Unix only, and Windows refuses a Unix socket at a file path.
  it.skipIf(process.platform === "win32")("finds this user's sockets in a tmux folder", async () => {
    const folder = path.join(home, "tmux-sockets");
    await mkdir(folder);
    const server = createServer();
    await new Promise<void>(resolve => server.listen(path.join(folder, "work"), resolve));
    try {
      await writeFile(path.join(folder, "not-a-socket"), "");
      expect(await tmuxSocketsIn(folder)).toEqual(["work"]);
      expect(await tmuxSocketsIn(path.join(home, "missing"))).toEqual([]);
    } finally { await new Promise(resolve => server.close(resolve)); }
  });

  it("names the pane from Herdr's variables inside Herdr, else from tmux's", async () => {
    const fake = fakeTmux(); restore = fake.restore;
    vi.stubEnv("PHREN_HERDR_HOME", home);
    expect(await terminalPaneFromEnv({ HERDR_ENV: "1", HERDR_SOCKET_PATH: path.join(home, "herdr.sock"), HERDR_WORKSPACE_ID: "w1", HERDR_TAB_ID: "t1", HERDR_PANE_ID: "p1",
      TMUX: "/tmp/tmux-501/default,1,0", TMUX_PANE: "%7" })).toEqual({ server: "default", workspace: "w1", tab: "t1", pane: "p1" });
    expect(await terminalPaneFromEnv({ TMUX: "/tmp/tmux-501/default,1,0", TMUX_PANE: "%7" })).toEqual({ server: "tmux", workspace: "s1", tab: "w2", pane: "p7" });
    expect(await terminalPaneFromEnv({})).toBeUndefined();
  });

  it("reports tmux's version, the owner's servers and the hidden server", async () => {
    vi.stubEnv("PHREN_TMUX", "");
    vi.stubEnv("PHREN_HERDR_HOME", home);
    ({ restore } = fakeTmux({ sockets: ["default"], answering: ["default"] }));
    expect(await tmuxHealth()).toEqual({ state: "ok", version: "3.4", launches: true, servers: ["tmux"], hidden: { running: false } });
    const terminal = await terminalHealth();
    expect(terminal).toMatchObject({ provider: "tmux", servers: [{ name: "tmux", provider: "tmux" }, { name: "tmux-phren", provider: "tmux" }] });
    expect(describeTerminal(terminal)).toBe("tmux (tmux, tmux-phren); tmux 3.4, hidden server not started");
    vi.stubEnv("PHREN_TMUX", "off");
    expect(await tmuxHealth()).toEqual({ state: "off" });
    restore(); restore = setTmuxDeps({ binary: () => undefined });
    vi.stubEnv("PHREN_TMUX", "");
    expect(await tmuxHealth()).toEqual({ state: "missing" });
    expect(describeTerminal(await terminalHealth())).toBe("none: Herdr is not running; tmux not installed");
  });

  it("starts the canary's conductor in tmux's hidden server on a computer without Herdr", async () => {
    vi.stubEnv("PHREN_HERDR_HOME", home);
    ({ restore } = fakeTmux({ answering: ["default"] }));
    expect(await canaryServer()).toBe("tmux-phren");
    restore(); restore = setTmuxDeps({ binary: () => undefined });
    expect(await canaryServer()).toBeUndefined();
  });
});
