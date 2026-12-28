import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserEnv } from "./browser-env.js";
// Herdr as the Hook's terminal provider: each method is one call on Herdr's
// socket API. It calls herdr.ts's exported `rpc`, the seam the bridge tests
// fake, so a test that records Herdr requests sees exactly what it did before
// the provider existed.
import { pasteShown } from "./claude-composer.js";
import { herdrSocketPath, rpc, snapshot } from "./herdr.js";
import { BridgeError, object, objects, type Json } from "./protocol.js";
import type { AgentStart, PaneProcesses, TerminalPane, TerminalProvider } from "./terminal.js";
import { agentFromCommand, codexAttach, explicitAgentCommand } from "./terminal-tmux.js";

const text = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;

/** Who reports phren-agent's lifecycle to Herdr, which does not detect it itself. */
export const PHREN_REPORT_SOURCE = "phren-hook";

/** A word for a POSIX shell, quoted only when it needs it. */
export function shellWord(word: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** What the Hook types into a Herdr pane's shell to start phren-agent:
 * the agent, then Herdr's report of it released once it exits. */
export function phrenCommandLine(args: string[]): string {
  return [["phren", ...args].map(shellWord).join(" "),
    `herdr pane release-agent "$HERDR_PANE_ID" --source ${PHREN_REPORT_SOURCE} --agent phren >/dev/null 2>&1`].join("; ");
}

/** Herdr's `agent.prompt` and `agent.send_keys` take only agents it started
 * and still holds as active. A worker launched with its brief as the
 * harness's first prompt goes straight to work and can stay `launch_pending`
 * there, and an agent restarted in its pane (or alive across a Herdr restart)
 * is detected but never named again; Herdr refuses all of them with
 * `agent_not_ready` for good. Such a pane is typed into instead, the way the
 * terminal view types, when its foreground program is the harness Herdr
 * detects there (phren-agent counts by report alone, as Herdr cannot detect
 * it). For a prompt Herdr must also read the agent at rest or at work, so
 * text never lands in a starting harness or answers a dialog it draws. */
async function typableAgent(server: string, pane: string, forPrompt: boolean, expected?: string): Promise<boolean> {
  const info = object((await rpc(server, "pane.get", { pane_id: pane }).catch((): Json => ({}))).pane);
  if (expected && info.agent !== expected) return false;
  if (info.agent === "phren") return true;
  if (typeof info.agent !== "string" || !info.agent) return false;
  if (forPrompt && !["idle", "working", "done"].includes(String(info.agent_status))) return false;
  const processes = object((await rpc(server, "pane.process_info", { pane_id: pane }).catch((): Json => ({}))).process_info);
  return foregroundIsAgent(processes, info.agent);
}

/**
 * Whether a pane's foreground program is `agent`, and so safe for the Hook to
 * type into. The foreground process group must be a real pid and not the pane's
 * shell (so text never runs as a shell command or lands in a bare prompt), and
 * a foreground process must resolve to that same agent. Herdr 0.9.3 on Linux
 * omits `cmdline` for a process started as a bare command (e.g. "claude"),
 * returning only name and pid; we then match on the process name. Any other
 * program (name resolves to no agent, or to a different one) is refused.
 */
export function foregroundIsAgent(processInfo: Json, agent: string): boolean {
  const group = processInfo.foreground_process_group_id;
  if (!Number.isSafeInteger(group) || group === processInfo.shell_pid) return false;
  return objects(processInfo.foreground_processes).some(p => {
    const command = text(p.cmdline) ?? text(p.name);
    return command !== undefined && agentFromCommand(command) === agent;
  });
}

/** The refusal `typableAgent` answers: an agent Herdr does not hold as named. */
function unnamedAgent(error: unknown): boolean {
  return error instanceof BridgeError && error.details?.herdrCode === "agent_not_ready" && /not an active named agent/.test(error.message);
}

/** Herdr's `agent.start` knows a fixed list of harnesses and phren-agent is
 * not on it. The Hook types `phren agent ...` at the pane's login shell
 * instead, waits for it to be the foreground program, then reports it to
 * Herdr as agent "phren" under the launch name, so the pane reads as an agent
 * like the others. Its own lifecycle hooks keep the status (agent-hooks.ts). */
async function startPhren(server: string, pane: string, { name, args, timeoutMs }: AgentStart): Promise<void> {
  const before = object((await rpc(server, "pane.process_info", { pane_id: pane })).process_info);
  // Same refusal as Herdr's own start, so the caller waits for the shell.
  if (!Number.isSafeInteger(before.shell_pid) || before.foreground_process_group_id !== before.shell_pid) throw new BridgeError(409, `Herdr: agent target pane ${pane} is not an available shell`, { herdrCode: "agent_pane_busy" });
  await rpc(server, "pane.send_text", { pane_id: pane, text: phrenCommandLine(args) });
  await rpc(server, "pane.send_keys", { pane_id: pane, keys: ["Enter"] });
  const deadline = Date.now() + Math.min(timeoutMs, 30_000);
  for (;;) {
    const info = object((await rpc(server, "pane.process_info", { pane_id: pane })).process_info);
    if (objects(info.foreground_processes).some(p => typeof p.cmdline === "string" && agentFromCommand(p.cmdline) === "phren")) break;
    if (Date.now() >= deadline) throw new BridgeError(504, "phren agent did not start in the Herdr pane. Check that phren and @phren/agent are installed on the login shell's PATH.");
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  await rpc(server, "pane.report_agent", { pane_id: pane, source: PHREN_REPORT_SOURCE, agent: "phren", state: "idle" });
  await rpc(server, "agent.rename", { target: pane, name }).catch(() => undefined);
}

/** Herdr starts a shell before it knows the agent. Keep the retry loop and
 * launch arguments out of its line editor, scrollback and history. */
async function startAttach(command: string, send: (line: string) => Promise<void>): Promise<void> {
  const file = join(tmpdir(), `phren-attach-${randomUUID()}`);
  const script = `rm -f "$0"
printf '\\033[2J\\033[H'
${command}
`;
  await writeFile(file, script, { flag: "wx", mode: 0o600 });
  const cleanup = () => unlink(file).catch(() => undefined);
  try {
    await send(`exec /bin/sh ${shellWord(file)}`);
    // A closed pane may never have read the script.
    setTimeout(cleanup, 60_000).unref();
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** The exact command Herdr types for a keyed launch. */
export function herdrExplicitCommand(agent: AgentStart): string {
  return explicitAgentCommand(agent.kind, agent.args, agent.env ?? {});
}

/** sh, bash or zsh only: the keyed wrapper is a POSIX shell command line. */
export function shellFromProcessInfo(info: Json): string | undefined {
  const shellPid = info.shell_pid;
  const processes = objects(info.foreground_processes);
  const shell = processes.find(p => p.pid === shellPid) ?? processes[0];
  const command = typeof shell?.cmdline === "string" ? shell.cmdline.trim().split(/\s+/)[0] : "";
  const name = command.split("/").pop()?.replace(/^-/, "");
  return name && ["sh", "bash", "zsh"].includes(name) ? name : undefined;
}

/** Keyed launches: type our explicit `env -i` command at the pane's fresh shell. */
async function startExplicit(server: string, pane: string, { kind, args, timeoutMs, env, freshPane }: AgentStart): Promise<void> {
  if (!freshPane) throw new BridgeError(409, "A keyed Herdr launch needs a pane this launch just created; refusing to type into a reused pane.");
  const readyBy = Date.now() + Math.min(timeoutMs, 15_000);
  let stable = "", stableSince = 0;
  for (;;) {
    const info = object((await rpc(server, "pane.process_info", { pane_id: pane })).process_info);
    const shellPid = info.shell_pid;
    const processes = objects(info.foreground_processes);
    const pids = processes.map(p => p.pid);
    const foreground = Number.isSafeInteger(shellPid) && info.foreground_process_group_id === shellPid;
    const shell = shellFromProcessInfo(info);
    if (foreground && !shell) throw new BridgeError(409, "Herdr: keyed launches support only sh, bash and zsh pane shells; this shell is not supported.");
    const idle = foreground && !!shell && pids.length > 0 && pids.every(pid => pid === shellPid);
    if (idle) {
      const key = JSON.stringify([shellPid, pids]);
      if (key !== stable) { stable = key; stableSince = Date.now(); }
      if (Date.now() - stableSince >= 300) break;
    } else { stable = ""; stableSince = 0; }
    if (Date.now() >= readyBy) throw new BridgeError(409, `Herdr: agent target pane ${pane} did not reach an idle shell prompt.`, { herdrCode: "agent_pane_busy" });
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await rpc(server, "pane.send_keys", { pane_id: pane, keys: ["ctrl+u"] });
  await new Promise(resolve => setTimeout(resolve, 50));
  const send = async (line: string) => {
    await rpc(server, "pane.send_text", { pane_id: pane, text: line });
    await rpc(server, "pane.send_keys", { pane_id: pane, keys: ["Enter"] });
  };
  const command = herdrExplicitCommand({ name: "", kind, args, timeoutMs, env, freshPane });
  if (codexAttach(kind, args)) await startAttach(command, send);
  else await send(command);
  const deadline = Date.now() + Math.min(timeoutMs, 30_000);
  for (;;) {
    const info = object((await rpc(server, "pane.process_info", { pane_id: pane })).process_info);
    if (objects(info.foreground_processes).some(p => typeof p.cmdline === "string" && agentFromCommand(p.cmdline) === kind)) return;
    if (Date.now() >= deadline) throw new BridgeError(504, `${kind} did not start in the Herdr pane. Check that it is installed and on the login shell's PATH.`);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

/** A Herdr snapshot's panes in the provider's shape; Herdr's agent report becomes hints. */
export function herdrPanes(server: string, s: Json): TerminalPane[] {
  return objects(s.panes).filter(p => typeof p.pane_id === "string" && typeof p.tab_id === "string" && typeof p.workspace_id === "string").map(p => {
    const reported = object(p.agent_session);
    const session = reported.kind === "id" && reported.agent === p.agent ? text(reported.value) : undefined;
    const hints = { agent: text(p.agent), status: text(p.agent_status), session };
    return { server, workspace: String(p.workspace_id), tab: String(p.tab_id), pane: String(p.pane_id),
      cwd: text(p.foreground_cwd) ?? text(p.cwd), title: text(p.title) ?? text(p.terminal_title_stripped), label: text(p.label),
      ...(hints.agent || hints.status || hints.session ? { hints } : {}) };
  });
}

export const herdrTerminal: TerminalProvider = {
  kind: "herdr",
  async ping(server) { await rpc(server, "ping"); },
  async snapshot(server) { return object((await rpc(server, "session.snapshot")).snapshot); },
  async listPanes(server) { return herdrPanes(server, await snapshot(server)); },
  async processes(server, pane, strict = false): Promise<PaneProcesses> {
    const info = object((await rpc(server, "pane.process_info", { pane_id: pane })).process_info);
    if (strict && (!Array.isArray(info.foreground_processes) || !info.foreground_processes.length ||
      objects(info.foreground_processes).some(p => !Number.isSafeInteger(p.pid))))
      throw new BridgeError(503, "Could not check the foreground processes.");
    const agent = objects(info.foreground_processes).map(p => agentFromCommand(text(p.cmdline) ?? "")).find(Boolean);
    return { ...(agent ? { agent } : {}), ...(Number.isSafeInteger(info.shell_pid) ? { shellPid: Number(info.shell_pid) } : {}),
      foregroundPids: objects(info.foreground_processes).map(p => p.pid).filter((p): p is number => Number.isSafeInteger(p)) };
  },
  async readScreen(server, pane, read) {
    const params = { ...(read.scope === "agent" ? { target: pane } : { pane_id: pane }),
      source: read.source, lines: read.lines, strip_ansi: read.stripAnsi ?? true,
      // Herdr 0.9 answers plain text whatever `strip_ansi` says; "ansi" keeps the styles.
      ...(read.format ? { format: read.format } : {}) };
    // `pane.read` and `agent.read` both answer with a `read` object carrying the text.
    const result = await rpc(server, read.scope === "agent" ? "agent.read" : "pane.read", params, undefined, read.timeoutMs);
    const answer = object(result.read ?? result);
    return typeof answer.text === "string" ? answer.text : "";
  },
  async sendKeys(server, pane, keys) {
    try { await rpc(server, "agent.send_keys", { target: pane, keys }); } catch (error) {
      if (!unnamedAgent(error) || !await typableAgent(server, pane, false)) throw error;
      await rpc(server, "pane.send_keys", { pane_id: pane, keys });
    }
  },
  async shellCommand(server, pane, command) {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const info = object((await rpc(server, "pane.process_info", { pane_id: pane })).process_info);
      if (Number.isSafeInteger(info.shell_pid) && info.foreground_process_group_id === info.shell_pid) break;
      if (Date.now() >= deadline) throw new BridgeError(409, "The new pane did not become ready at its shell prompt.");
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    // An empty shell is not a named agent: agent.prompt cannot address it.
    await rpc(server, "pane.send_text", { pane_id: pane, text: command });
    await rpc(server, "pane.send_keys", { pane_id: pane, keys: ["Enter"] });
  },
  async prompt(server, pane, text, signal, submit) {
    // Once the paste succeeded, even an explicit refusal of the key cannot
    // mean that nothing was written. Never invite another paste on retry.
    const finishPaste = async (key: string) => {
      try { await rpc(server, "pane.send_keys", { pane_id: pane, keys: [key] }, signal); }
      catch { throw new Error("Hand-off pasted but submission could not be confirmed."); }
    };
    if (submit) {
      if (!await typableAgent(server, pane, true, submit === "Tab" ? "codex" : "claude")) {
        throw new BridgeError(409, "Waiting for the foreground agent.", { code: "agent_not_ready" });
      }
      // agent.prompt always uses Enter. Give Claude time to process the
      // bracketed paste before submitting, and queue mid-turn Codex with Tab.
      await rpc(server, "pane.send_text", { pane_id: pane, text: `\x1b[200~${text}\x1b[201~` }, signal);
      const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
      await pause(submit === "Enter" ? 350 : 150);
      if (submit === "Enter") await pasteShown(() => herdrTerminal.readScreen(server, pane, { scope: "pane", source: "visible", lines: 40, format: "ansi", timeoutMs: 1_000 }), text, pause);
      return finishPaste(submit);
    }
    try {
      if (signal) await rpc(server, "agent.prompt", { target: pane, text }, signal);
      else await rpc(server, "agent.prompt", { target: pane, text });
    } catch (error) {
      if (!unnamedAgent(error) || !await typableAgent(server, pane, true)) throw error;
      // One bracketed paste keeps the newlines in the agent's composer; Enter submits it.
      // The route's delivery record (by deliveryId) is already armed: the agent's
      // UserPromptSubmit settles it, as for a prompt Herdr typed.
      await rpc(server, "pane.send_text", { pane_id: pane, text: `\x1b[200~${text}\x1b[201~` }, signal);
      await new Promise(resolve => setTimeout(resolve, 150));
      await finishPaste("Enter");
    }
  },
  async create(server, { workspace, label, cwd, env }) {
    const created = await rpc(server, workspace ? "tab.create" : "workspace.create", { workspace_id: workspace, label, cwd, focus: false, env: env ?? {} });
    // Both answers name the new tab's first pane.
    const root = object(object(created).root_pane);
    if (typeof root.pane_id === "string" && typeof root.tab_id === "string" && typeof root.workspace_id === "string") {
      return { workspace: root.workspace_id, tab: root.tab_id, pane: root.pane_id };
    }
  },
  // `agent.start` takes no environment; the pane's shell got it at `create`.
  async startAgent(server, pane, agent) {
    const { name, kind, args, timeoutMs } = agent;
    if (kind === "phren") { await startPhren(server, pane, agent); return; }
    if (agent.envExact) { await startExplicit(server, pane, agent); return; }
    const attach = codexAttach(kind, args);
    if (attach) {
      if (attach.some(arg => /[\x00-\x1f\x7f]/.test(arg))) throw new BridgeError(400, "Invalid Codex attach argument.");
      await startAttach(`exec ${attach.map(shellWord).join(" ")}`, line => herdrTerminal.shellCommand!(server, pane, line));
      const deadline = Date.now() + Math.min(timeoutMs, 5000);
      while (Date.now() < deadline) {
        const info = object((await rpc(server, "pane.process_info", { pane_id: pane })).process_info);
        if (objects(info.foreground_processes).some(p => typeof p.cmdline === "string" && agentFromCommand(p.cmdline) === kind)) break;
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      await rpc(server, "agent.rename", { target: pane, name }).catch(() => undefined);
      return;
    }
    // Herdr waits up to `timeout_ms` for the agent to become ready; the socket waits a little longer.
    await rpc(server, "agent.start", { name, kind, pane_id: pane, timeout_ms: timeoutMs, ...(args.length ? { args } : {}) }, undefined, timeoutMs + 5_000);
  },
  // What Herdr sets in its own panes (herdrPaneFromEnv reads them back).
  paneEnv(server, { workspace, tab, pane }) {
    return { ...browserEnv(pane), HERDR_ENV: "1", HERDR_SOCKET_PATH: herdrSocketPath(server), HERDR_WORKSPACE_ID: workspace, HERDR_TAB_ID: tab, HERDR_PANE_ID: pane };
  },
  async reportAgent(server, pane, agent, state) {
    await rpc(server, "pane.report_agent", { pane_id: pane, source: PHREN_REPORT_SOURCE, agent, state });
  },
  async focusPane(server, pane) { await rpc(server, "pane.focus", { pane_id: pane }); },
  async closePane(server, pane) { await rpc(server, "pane.close", { pane_id: pane }); },
  async renamePane(server, pane, label) { await rpc(server, "pane.rename", { pane_id: pane, label }); },
  async groupAction(server, operation, { workspace, tab }, label) {
    await rpc(server, `${tab ? "tab" : "workspace"}.${operation}`, { ...(tab ? { tab_id: tab } : { workspace_id: workspace }), ...(label ? { label } : {}) });
  },
};
