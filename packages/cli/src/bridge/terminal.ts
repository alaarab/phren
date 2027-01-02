// What the Hook needs from the terminal multiplexer its agents run in: Herdr
// (terminal-herdr.ts) and tmux (terminal-tmux.ts), including both on one computer.
// Nothing Herdr- or tmux-specific may leak past a provider's own file.
//
// Identity (which conversation a pane runs) and agent status are not the
// provider's job. A multiplexer that knows them reports them as `hints`; one
// that does not leaves them out and the Hook falls back to lifecycle hooks
// and process logs.
import { existsSync } from "node:fs";
import { herdrPaneFromEnv, herdrSocketPath, validateTarget } from "./herdr.js";
import { BridgeError, objects, type Json, type Target } from "./protocol.js";
import { herdrTerminal } from "./terminal-herdr.js";
import { tmuxPaneFromEnv, tmuxSocketName, tmuxTerminal } from "./terminal-tmux.js";

/** The pane this process runs in, from the variables its multiplexer sets:
 * inside Herdr only Herdr's pane counts, elsewhere a tmux pane does. */
export async function terminalPaneFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<{ server: string; workspace: string; tab: string; pane: string } | undefined> {
  if (env.HERDR_ENV === "1") return env.HERDR_SOCKET_PATH ? herdrPaneFromEnv(env) : undefined;
  return tmuxPaneFromEnv(env);
}

// A provider can omit the new ids. Keep the baseline, create and any
// discovery together on this server, but let agents start concurrently.
const placements = new Map<string, Promise<void>>();

export async function withPaneCreation<T>(server: string, work: () => Promise<T>, waitMs = 15_000): Promise<T> {
  const previous = placements.get(server) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => turn);
  placements.set(server, tail);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([previous, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new BridgeError(409, "Timed out waiting to create a pane.")), waitMs);
    })]);
    return await work();
  } finally {
    clearTimeout(timer);
    release();
    void tail.then(() => { if (placements.get(server) === tail) placements.delete(server); });
  }
}

/** The pane `create` opened, in the Hook's ids. */
export interface CreatedPane { workspace: string; tab: string; pane: string }

/** A pane as the multiplexer lists it. `server` names the multiplexer instance
 * (a Herdr session, a tmux socket), `workspace` and `tab` its place in it
 * (a Herdr workspace and tab, a tmux session and window). */
export interface TerminalPane {
  server: string;
  workspace: string;
  tab: string;
  pane: string;
  /** The foreground process's directory, else the pane's own. */
  cwd?: string;
  title?: string;
  label?: string;
  /** What the multiplexer itself knows about the agent in the pane. Optional:
   * a provider without agent awareness returns none. */
  hints?: {
    /** Which agent runs there ("claude", "codex", …). */
    agent?: string;
    /** "working", "idle", "blocked", "waiting", "done" or "unknown". */
    status?: string;
    /** The conversation id the multiplexer reports for the agent. */
    session?: string;
  };
}

/** The processes a pane runs. */
export interface PaneProcesses {
  agent?: string;
  shellPid?: number;
  /** The pane's foreground process group, in the multiplexer's order. */
  foregroundPids: number[];
}

/** Only the foreground job verified during approval may be stopped. */
export interface PaneCloseGuard {
  target: Target;
  terminal: string;
  status: string;
  foreground: { pid: number; start: string }[];
  verifyTurn: () => Promise<boolean>;
}

/** One read of what a pane draws. */
export interface ScreenRead {
  /** "agent" reads through the pane's agent (refused while none runs there);
   * "pane" reads any pane, including one whose agent is still starting. */
  scope: "agent" | "pane";
  /** The visible screen, or the recent scrollback. */
  source: "visible" | "recent";
  lines: number;
  /** Plain text unless false. */
  stripAnsi?: boolean;
  /** "ansi" keeps the styles even where the multiplexer strips by default. */
  format?: "ansi";
  timeoutMs?: number;
}

/** A new pane: a tab in `workspace`, or a new workspace when it is absent.
 * `env` is added to the pane's shell environment, so an agent started there
 * inherits it (Herdr takes variables only here, at pane creation). */
export interface PanePlacement { workspace?: string; label?: string; cwd?: string; env?: Record<string, string> }

/** Starts an agent in an existing, empty pane. `env` is the same variables as
 * the pane's placement, for a provider that starts the agent in a fresh
 * process of its own (tmux respawns the pane). */
export interface AgentStart { name: string; kind: string; args: string[]; timeoutMs: number; env?: Record<string, string>;
  /** The folder this launch opened the pane in. tmux names its server's own folder for a pane whose shell is still starting. */
  cwd?: string;
  /** The env is the complete environment: run the harness through `env -i`, never an overlay. */
  envExact?: boolean;
  /** This launch created the pane, so a keyed Herdr launch may type into its fresh shell. */
  freshPane?: boolean }

/**
 * Key names are the Hook's vocabulary: "enter", "esc", "up", "down", "tab",
 * "space", "shift+tab", "alt+Up" and single characters. A provider maps them to its own.
 *
 * Every method rejects with a BridgeError when the multiplexer refuses or is
 * unreachable; the message is shown to the phone.
 */
export interface TerminalProvider {
  readonly kind: string;
  /** Resolves when `server` is running and answering. */
  ping(server: string): Promise<void>;
  /**
   * The server's panes in the Hook's snapshot shape, the one Herdr's
   * `session.snapshot` answers: `workspaces` (`workspace_id`, `label`), `tabs`
   * (`tab_id`, `workspace_id`, `label`, `agent_status`) and `panes`
   * (`pane_id`, `tab_id`, `workspace_id`, `terminal_id`, `cwd`,
   * `foreground_cwd`, `title`, `label`, `agent`, `agent_status`,
   * `agent_name`, `state_change_seq`, optional already-resolved `agent_pid`), plus `focused_workspace_id` /
   * `focused_tab_id` / `focused_pane_id`. `terminal_id` names the terminal
   * instance, so a pane reused by a new shell is a different terminal.
   */
  snapshot(server: string): Promise<Json>;
  listPanes(server: string): Promise<TerminalPane[]>;
  processes(server: string, pane: string, strict?: boolean): Promise<PaneProcesses>;
  readScreen(server: string, pane: string, read: ScreenRead): Promise<string>;
  sendKeys(server: string, pane: string, keys: string[]): Promise<void>;
  /** Types `text` and sends the submit key. A provider that queues pastes
   * runs beforePaste at the front of the queue. The harness confirms delivery. */
  prompt(server: string, pane: string, text: string, signal?: AbortSignal, submit?: "Tab" | "Enter", beforePaste?: () => Promise<void>): Promise<void>;
  /** Run an owner-selected command at an empty pane's shell prompt. */
  shellCommand?(server: string, pane: string, command: string): Promise<void>;
  /** Opens a pane, answering which one when the multiplexer says (Herdr's `root_pane`, tmux's `-P`); else the
   * caller finds it in the next `listPanes`, which another pane opened at the same time can confuse. */
  create(server: string, placement: PanePlacement): Promise<CreatedPane | void>;
  startAgent(server: string, pane: string, agent: AgentStart): Promise<void>;
  /** The variables a process started for `pane` outside it needs to be
   * recognized as running there (a Codex app-server whose hooks report the
   * pane). Absent where the multiplexer has none. */
  paneEnv?(server: string, place: { workspace: string; tab: string; pane: string }): Record<string, string> | undefined;
  /** Tells a multiplexer that watches its agents what one it cannot detect
   * (phren-agent in Herdr) is doing. Absent where the Hook keeps that itself (tmux). */
  reportAgent?(server: string, pane: string, agent: string, state: "idle" | "working" | "blocked"): Promise<void>;
  focusPane(server: string, pane: string): Promise<void>;
  /** An approval may supply the verified job and terminal to recheck before closing. */
  closePane(server: string, pane: string, guard?: PaneCloseGuard): Promise<void>;
  /** Sets the pane's own label (Herdr's pane label, a tmux pane option), shown by the Hook as the session's name. */
  renamePane(server: string, pane: string, label: string): Promise<void>;
  /** Focuses, renames or closes a whole tab (when `tab` is set) or workspace. */
  groupAction(server: string, operation: "focus" | "rename" | "close", group: { workspace?: string; tab?: string }, label?: string): Promise<void>;
}

/** Which multiplexer a Hook server name belongs to: "tmux" and "tmux-<socket>"
 * are tmux servers unless Herdr has a session of that name; every other name
 * is a Herdr server, exactly as before tmux support. */
export function terminalKind(server: string): "herdr" | "tmux" {
  if (!tmuxSocketName(server)) return "herdr";
  try { return existsSync(herdrSocketPath(server)) ? "herdr" : "tmux"; } catch { return "tmux"; }
}
/** The multiplexer's name as the phone shows it in messages. */
export function terminalName(server: string): string { return terminalKind(server) === "tmux" ? "tmux" : "Herdr"; }
/** Stable source identity for overview/pane replies; agent source remains its harness. */
export function terminalMux(server: string): { id: string; kind: "herdr" | "tmux"; session: string } {
  const kind = terminalKind(server);
  return { id: `${kind}:${server}`, kind, session: server };
}
const route = (server: string): TerminalProvider => terminalKind(server) === "tmux" ? tmuxTerminal : herdrTerminal;

const shellCommand = (command: string) => /^-?(bash|zsh|fish|sh|dash|ksh|nu)$/.test(command);

/** What a pane's shell holds: "running" a command in the foreground, "waiting" jobs (paused, or in the background), or nothing. */
export async function shellWork({ agent, shellPid, foregroundPids }: PaneProcesses): Promise<"running" | "waiting" | undefined> {
  if (agent || shellPid === undefined || !foregroundPids.length || foregroundPids.some(pid => pid !== shellPid)) return "running";
  const { processTable } = await import("./process-tree.js");
  const table = await processTable();
  // An exec'd program can have the login shell's PID. Check the executable too.
  const row = table.get(shellPid);
  // A loop of the shell's own commands has no process of its own, or only now and then: the shell itself computes.
  if (!shellCommand(row?.command ?? "") || row?.computing) return "running";
  for (const { parent } of table.values()) if (parent === shellPid) return "waiting";
  return undefined;
}

/** The shell is at its prompt; it may still hold jobs (`shellWork`). */
export async function idleShell(processes: PaneProcesses): Promise<boolean> { return await shellWork(processes) !== "running"; }

/** Stop the foreground job and the separately hosted Codex server before
 * the multiplexer loses the process list. Leave the login shell to the mux. */
async function stopPane(server: string, pane: string, guard?: PaneCloseGuard): Promise<number | undefined> {
  const { codexServers } = await import("./codex-servers.js");
  const { terminateTrees, processTable } = await import("./process-tree.js");
  const entry = codexServers.forPane(server, pane);
  const info = await route(server).processes(server, pane);
  const table = info.foregroundPids.length ? await processTable() : undefined;
  const roots = info.foregroundPids.flatMap(pid => {
    const row = table?.get(pid);
    if (!row || (pid === info.shellPid && shellCommand(row.command))) return [];
    return [{ pid, start: row.start }];
  });
  if (guard) {
    const { target, foreground } = guard;
    if (target.server !== server || target.pane !== pane || !roots.length || foreground.length !== info.foregroundPids.length
      || !info.foregroundPids.every(pid => foreground.some(job => job.pid === pid && job.start === table?.get(pid)?.start)))
      throw new BridgeError(409, "The foreground job changed.");
    const live = await validateTarget(target, false, true);
    if (live.terminal_id !== guard.terminal || live.agent_status !== guard.status || !await guard.verifyTurn()
      || entry !== codexServers.forPane(server, pane) || (entry && entry !== codexServers.forTarget(target)))
      throw new BridgeError(409, "The session changed.");
  }
  await Promise.all([terminateTrees(roots), entry && codexServers.stop(entry)]);
  return info.shellPid;
}

/** The provider for each server by its name: Herdr's or tmux's. */
export const routedTerminal: TerminalProvider = {
  kind: "routed",
  ping: server => route(server).ping(server),
  snapshot: server => route(server).snapshot(server),
  listPanes: server => route(server).listPanes(server),
  processes: (server, pane, strict) => route(server).processes(server, pane, strict),
  readScreen: (server, pane, read) => route(server).readScreen(server, pane, read),
  sendKeys: (server, pane, keys) => route(server).sendKeys(server, pane, keys),
  prompt: (server, pane, text, signal, submit, beforePaste) => route(server).prompt(server, pane, text, signal, submit, beforePaste),
  shellCommand: async (server, pane, command) => {
    const provider = route(server);
    if (!provider.shellCommand) throw new BridgeError(503, "This terminal cannot open an interactive account login.");
    await provider.shellCommand(server, pane, command);
  },
  create: (server, placement) => route(server).create(server, placement),
  startAgent: (server, pane, agent) => route(server).startAgent(server, pane, agent),
  paneEnv: (server, place) => route(server).paneEnv?.(server, place),
  reportAgent: async (server, pane, agent, state) => { await route(server).reportAgent?.(server, pane, agent, state); },
  focusPane: (server, pane) => route(server).focusPane(server, pane),
  async closePane(server, pane, guard) {
    const shell = await stopPane(server, pane, guard);
    if (guard) {
      const current = await route(server).snapshot(server);
      if (!Array.isArray(current.panes)) throw new BridgeError(409, "Could not verify the terminal.");
      const live = objects(current.panes).find(row => row.pane_id === pane);
      if (!live) return; // A directly exec'd agent took its pane with it.
      if (live.terminal_id !== guard.terminal || live.workspace_id !== guard.target.workspace || live.tab_id !== guard.target.tab || live.agent)
        throw new BridgeError(409, "The terminal changed.");
      const info = await route(server).processes(server, pane);
      if (!shell || info.shellPid !== shell || info.agent || info.foregroundPids.length !== 1 || info.foregroundPids[0] !== shell)
        throw new BridgeError(409, "The pane is no longer an idle shell.");
    }
    try { await route(server).closePane(server, pane); }
    catch (error) {
      // A directly exec'd agent can take the pane with it.
      if ((await route(server).listPanes(server)).some(row => row.pane === pane)) throw error;
    }
  },
  renamePane: (server, pane, label) => route(server).renamePane(server, pane, label),
  async groupAction(server, operation, group, label) {
    if (operation === "close") {
      const panes = (await route(server).listPanes(server)).filter(row =>
        (!group.workspace || row.workspace === group.workspace) && (!group.tab || row.tab === group.tab));
      await Promise.all(panes.map(row => stopPane(server, row.pane)));
    }
    return route(server).groupAction(server, operation, group, label);
  },
};

/** True when a start or prompt was refused because the agent is still
 * starting (a folder-trust or login screen holds it). Herdr says so with its
 * own error code; another provider with `code`. */
export function agentNotReady(error: unknown): boolean {
  return error instanceof BridgeError && (error.details?.code === "agent_not_ready" || error.details?.herdrCode === "agent_not_ready");
}

let current: TerminalProvider = routedTerminal;

/** The multiplexer the Hook drives: each call goes to its server's provider. */
export function terminalProvider(): TerminalProvider { return current; }

/** For tests: drive the Hook through `provider`; the returned function restores the previous one. */
export function setTerminalProvider(provider: TerminalProvider): () => void {
  const previous = current;
  current = provider;
  return () => { current = previous; };
}
