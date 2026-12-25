// Agent status for panes whose terminal does not report one (tmux). Herdr
// watches its agents and says "working", "idle" or "blocked"; tmux knows only
// processes. Claude, Codex and phren-agent tell the Hook themselves through
// their lifecycle hooks (agent-hooks.ts), so the last event a pane's agent
// sent is its status: a submitted prompt or a tool call means working, a
// finished turn or a fresh session idle, a permission request blocked. The
// event is also kept in the pane's binding file, so a restarted Hook does not
// forget a pane's status. OpenCode and Copilot say it elsewhere
// (harness-status.ts); the snapshot notes what they say here, so every change
// gets a sequence number too.
//
// A harness that draws a permission dialog in its terminal with no hook
// behind it (Codex, OpenCode, Copilot, Claude's auto-mode fallback) still
// looks "working" to all of that. While a pane is working or blocked its screen is read,
// at most once per DIALOG_READ_MS, and a dialog there makes the pane blocked
// until the dialog is gone.
//
// Codex holds its SessionStart hook until the first turn, so a Codex that has
// just opened has sent nothing yet and would stay "unknown", which refuses
// the phone's first message. Until its first event its screen says instead:
// a menu (folder trust, hooks to review) is blocked, its composer idle.
import { readFile } from "node:fs/promises";
import { stripTerminal } from "../terminal-text.js";
import { bindingPath } from "./agent-hook-stores.js";
import { claudeHoldsText } from "./claude-composer.js";
import { withoutClaudeHelpers } from "./claude-footer-mode.js";
import { claudeQuestionDialog } from "./claude-question-dialog.js";
import { confirmDialogRead, dialogHasClosed, DIALOG_READ_MS } from "./dialog-observation.js";
import { type Json, object } from "./protocol.js";
import { claudePermissionDialog, opencodePermissionDialog, visibleTerminalChoice } from "./terminal-choice.js";

const EVENT_STATUS: Record<string, string> = {
  SessionStart: "idle", UserPromptSubmit: "working", PreToolUse: "working", PostToolUse: "working",
  PreCompact: "working", Stop: "idle", PermissionRequest: "blocked",
};

/** The status a lifecycle event leaves the agent in; undefined for events that say nothing about it. */
export function eventStatus(event: unknown): string | undefined {
  return typeof event === "string" && Object.hasOwn(EVENT_STATUS, event) ? EVENT_STATUS[event] : undefined;
}

/** Statuses a binding may persist as the turn's effective lifecycle state. */
const PERSISTED_STATUSES = new Set(["idle", "working", "blocked", "waiting", "done"]);

interface Entry { terminal: string; status: string; seq: number; at: number }
const entries = new Map<string, Entry>();
/** Climbs with every change, like Herdr's state_change_seq, so the phone can order "just finished" first. */
let sequence = 0;
const key = (server: string, pane: string) => `${server}\0${pane}`;

/** Records the status of the agent in `pane`, which runs in terminal instance
 * `terminal`, and answers it with its sequence number. */
export function notePaneStatus(server: string, pane: string, terminal: string, status: string, at = Date.now()): { status: string; seq: number } {
  const id = key(server, pane), current = entries.get(id);
  const dialog = dialogs.get(id);
  if (dialog && (dialog.terminal !== terminal || dialog.idle !== (status === "idle" || status === "done"))) dialogs.delete(id);
  if (current && current.terminal === terminal && current.status === status) { current.at = at; return { status, seq: current.seq }; }
  entries.delete(id);
  while (entries.size >= 512) entries.delete(entries.keys().next().value!);
  const entry = { terminal, status, seq: ++sequence, at };
  entries.set(id, entry);
  return { status, seq: entry.seq };
}

/** A blocked pane whose dialog is gone was answered in the terminal: the
 * agent went back to work. Only after `minimumMs`, so a request whose
 * dialog is still being drawn is not settled early. */
export function settleBlockedPane(server: string, pane: string, minimumMs = 3_000): void {
  const id = key(server, pane), current = entries.get(id), dialog = dialogs.get(id);
  if (current?.status === "blocked" && Date.now() - current.at >= minimumMs) notePaneStatus(server, pane, current.terminal, "working");
  if (dialog && (minimumMs === 0 || (dialog.shown && Date.now() - dialog.shown.at >= minimumMs))) {
    // The screen can show the answered dialog a moment longer: the next read
    // waits a whole window.
    dialog.generation = {};
    dialog.shown = undefined; dialog.cleared = ++sequence; dialog.readAt = Date.now();
  }
}

/** The pane's last known status while `terminal` still runs there: from
 * memory, else from the binding file the last lifecycle event wrote. */
export async function paneStatus(server: string, pane: string, terminal: string): Promise<{ status: string; seq: number } | undefined> {
  const current = entries.get(key(server, pane));
  if (current && current.terminal === terminal) return { status: current.status, seq: current.seq };
  if (current) return undefined;
  try {
    const value = object(JSON.parse(await readFile(bindingPath(server, pane), "utf8")));
    // Prefer the effective status the callback wrote over the bare event map:
    // a notification-associated Stop leaves the foreground turn working.
    const status = typeof value.status === "string" && PERSISTED_STATUSES.has(value.status) ? value.status : eventStatus(value.event);
    if (value.terminal !== terminal || !status) return undefined;
    const at = Date.parse(String(value.at));
    return notePaneStatus(server, pane, terminal, status, Number.isFinite(at) ? at : Date.now());
  } catch { return undefined; }
}

/** Claude's optional "Teach auto mode about your environment?" dialog. */
export function claudeTeachAutoModeDialog(screen: string): boolean {
  return /^Teach auto mode about your environment\?$/i.test(claudePermissionDialog(screen)?.title ?? "");
}

/** Claude replaces the composer with a setup or navigation panel. Require a
 * complete row of key hints and visible content above it, never a fragment
 * of a reply, an open code fence or the tail of a redraw. */
function claudePanel(text: string): boolean {
  const lines = withoutClaudeHelpers(text).map(line => line.trim()).filter(Boolean);
  const hints = lines.pop()?.split(/\s*·\s*/);
  if (!hints?.some(hint => /^(?:Enter to (?:confirm|continue)|Esc to (?:cancel|close|exit))$/i.test(hint))) return false;
  if (!hints.every(hint => /^(?:Enter|Esc|Tab|Space|Shift\+Tab|Ctrl\+[a-z]|[↑↓←→/]+) to [a-z]+(?: [a-z]+){0,4}$/i.test(hint))) return false;
  if (!lines.some(line => /[\p{L}\p{N}]/u.test(line)) || claudeHoldsText(text, "") !== undefined) return false;
  if (lines.filter(line => /^(?:⏺\s*)?(?:```|~~~)/.test(line)).length % 2) return false;
  if (/^(?:⏺\s|❯$)/.test(lines.at(-1)!)) return false;
  // A numbered list with only the permission footer belongs to the stricter
  // permission reader, which also checks the question and selection.
  if (hints.length === 1 && /^Esc to cancel$/i.test(hints[0]) && lines.some(line => /^❯?\s*\d+[.)]/.test(line))) return false;
  return !lines.some(line => /esc to interrupt|^[✻✽✶✳✢·]\s+.*…|^❯\s*Message @/i.test(line));
}

/** Whether `screen` (a pane's visible lines, with or without colors) shows a
 * dialog waiting for `agent`'s owner. Stricter than the readers that answer
 * a dialog, because it runs while the agent is still writing: Claude's and
 * phren-agent's numbered rows count only with their "Esc to cancel" footer,
 * OpenCode's only as its own permission prompt. */
export function screenDialog(agent: string, screen: string): boolean {
  const text = stripTerminal(screen);
  if (agent === "opencode") return !!opencodePermissionDialog(screen);
  if (agent === "codex" || agent === "copilot") return !!visibleTerminalChoice(text);
  if (agent === "claude" && (claudeQuestionDialog(text) || claudePanel(text))) return true;
  return !!claudePermissionDialog(text);
}

/** Failure to parse a resize/redraw is not evidence that a dialog was answered.
 * Only a newer composer or the harness's working hint proves disappearance. */
export function screenDialogState(agent: string, screen: string): "shown" | "gone" | "unknown" {
  if (screenDialog(agent, screen)) return "shown";
  return dialogHasClosed(screen) ? "gone" : "unknown";
}

interface Dialog { terminal: string; idle: boolean; generation?: object; readAt: number; reading?: Promise<void>; shown?: { at: number; seq: number }; cleared?: number }
const dialogs = new Map<string, Dialog>();

function dialogEntry(id: string, terminal: string, idle: boolean): Dialog {
  let entry = dialogs.get(id);
  if (!entry || entry.terminal !== terminal || entry.idle !== idle) {
    entry = { terminal, idle, readAt: -Infinity };
    dialogs.delete(id);
    while (dialogs.size >= 512) dialogs.delete(dialogs.keys().next().value!);
    dialogs.set(id, entry);
  }
  return entry;
}

export function idleClaude(pane: Json): boolean {
  return pane.agent === "claude" && (pane.agent_status === "idle" || pane.agent_status === "done");
}

/** Only the overview supplies a background reader. Other status readers use
 * the latest observation, including a newer one made just before typing. */
export function idleDialog(server: string, pane: Json, read?: () => Promise<string | undefined>): boolean {
  if (!idleClaude(pane)) return false;
  const id = key(server, String(pane.pane_id));
  const terminal = String(pane.terminal_id);
  if (!read) {
    const cached = dialogs.get(id);
    return !!cached?.idle && cached.terminal === terminal && !!cached.shown;
  }
  const entry = dialogEntry(id, terminal, true);
  if (Date.now() - entry.readAt >= 30_000) {
    entry.readAt = Date.now();
    const generation = {};
    entry.generation = generation;
    void read().then(screen => {
      if (screen !== undefined && dialogs.get(id) === entry && generation === entry.generation)
        observeIdleDialog(server, pane, screen);
    }).catch(() => {});
  }
  return !!entry.shown;
}

/** A delivery check always reads afresh and supersedes an older overview read. */
export function observeIdleDialog(server: string, pane: Json, screen: string): boolean {
  const entry = dialogEntry(key(server, String(pane.pane_id)), String(pane.terminal_id), true);
  const state = screenDialogState("claude", screen);
  if (state !== "unknown") {
    entry.generation = {};
    entry.readAt = Date.now();
    if (state === "shown") entry.shown ??= { at: entry.readAt, seq: ++sequence };
    else entry.shown = undefined;
  }
  return state === "shown";
}

/** The status of a pane after a look at its screen: blocked while its agent
 * shows a dialog there (`screenDialog`), working after a confirmed dialog disappears.
 * `read` answers the pane's visible lines for working or blocked panes, at most
 * once per DIALOG_READ_MS per pane. */
export async function dialogStatus(server: string, pane: string, terminal: string, agent: string,
  base: { status: string; seq: number } | undefined, read: () => Promise<string>): Promise<{ status: string; seq: number } | undefined> {
  const id = key(server, pane);
  if (base?.status !== "working" && base?.status !== "blocked") {
    if (!dialogs.get(id)?.idle) dialogs.delete(id);
    return base;
  }
  const entry = dialogEntry(id, terminal, false);
  const now = Date.now();
  if (!entry.reading && now - entry.readAt >= DIALOG_READ_MS) {
    entry.readAt = now;
    const observed = entry;
    const generation = observed.generation;
    const current = () => dialogs.get(id) === observed && observed.generation === generation;
    const work = async () => {
      let state = await read().then(screen => screenDialogState(agent, screen), () => "unknown" as const);
      if (state === "shown" && !observed.shown && base?.status !== "blocked") {
        const confirmation = await confirmDialogRead(read, current);
        state = confirmation === undefined ? "unknown" : screenDialogState(agent, confirmation);
      }
      if (!current()) return;
      if (state === "shown" && !observed.shown) observed.shown = { at: now, seq: ++sequence };
      if (state === "gone" && observed.shown) {
        if (base?.status === "blocked") {
          settleBlockedPane(server, pane, 0);
          base = await paneStatus(server, pane, terminal) ?? base;
        }
        observed.shown = undefined; observed.cleared = ++sequence;
      }
    };
    observed.reading = work();
  }
  if (entry.reading) {
    const work = entry.reading;
    try { await work; } finally { if (entry.reading === work) entry.reading = undefined; }
  }
  if (dialogs.get(id) !== entry) return await paneStatus(server, pane, terminal) ?? base;
  if (entry.shown) return { status: "blocked", seq: entry.shown.seq };
  return { status: base.status, seq: Math.max(base.seq, entry.cleared ?? 0) };
}

/** A Codex that has not sent its first lifecycle event, read from its
 * screen: blocked on a startup menu (folder trust, hooks to review), working
 * while it shows its interrupt hint (a turn whose hooks did not run), idle
 * once its composer and footer are drawn, else undefined (still starting). */
export function codexStartupStatus(screen: string): "blocked" | "working" | "idle" | undefined {
  const text = stripTerminal(screen);
  if (visibleTerminalChoice(text)) return "blocked";
  if (/\besc to interrupt\b/i.test(text)) return "working";
  const lines = text.split(/\r?\n/).map(line => line.trimEnd()).filter(line => line.trim());
  let composer = lines.length - 1;
  while (composer >= 0 && !/^\u203a(?:\s|$)/.test(lines[composer])) composer -= 1;
  // The composer sits above a footer or two: "? for shortcuts" (0.158), or
  // just the model line (0.155). A "\u203a" row higher up is an earlier prompt.
  return composer >= 0 && composer >= lines.length - 3 && lines.length - composer > 1 ? "idle" : undefined;
}

interface Startup { terminal: string; readAt: number; status?: { status: string; seq: number } }
const startups = new Map<string, Startup>();

/** The status of a hooked agent in `pane` that has sent no lifecycle event
 * yet: Codex's screen read (`codexStartupStatus`) at most once per
 * DIALOG_READ_MS, else undefined. Its first event takes over for good. */
export async function startupStatus(server: string, pane: string, terminal: string, agent: string,
  read: () => Promise<string>): Promise<{ status: string; seq: number } | undefined> {
  if (agent !== "codex") return undefined;
  const id = key(server, pane);
  let entry = startups.get(id);
  if (!entry || entry.terminal !== terminal) {
    entry = { terminal, readAt: 0 };
    startups.delete(id);
    while (startups.size >= 512) startups.delete(startups.keys().next().value!);
    startups.set(id, entry);
  }
  const now = Date.now();
  if (now - entry.readAt >= DIALOG_READ_MS) {
    entry.readAt = now;
    // A failed read says nothing: the pane keeps what it had.
    const seen = await read().then(codexStartupStatus, () => entry!.status?.status);
    if (seen !== entry.status?.status) entry.status = seen ? { status: seen, seq: ++sequence } : undefined;
  }
  return entry.status;
}

/** For tests. */
export function resetPaneStatus(): void { entries.clear(); dialogs.clear(); startups.clear(); }
