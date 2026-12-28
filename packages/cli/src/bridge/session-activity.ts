import { snapshotForeground } from "./pane-foreground.js";
import { briefLabel } from "./launch-brief.js";
import { dispatchedName } from "./session-names.js";
import { codexStartupStatus, idleClaude, observeIdleDialog, screenDialogState } from "./pane-status.js";
import { type Json, provider } from "./protocol.js";
import type { FinalTurn } from "./schedule-watch.js";
import { backgroundLeft, opencodeTurn, readTurn, turnPhase, type TurnRecord } from "./turn-records.js";

/**
 * What a live session's row says about itself beyond Herdr's own status and
 * title, from the pane's turn record (turn-records.ts) and the dispatch label
 * (launch-brief.ts):
 *
 * - A session whose turn ended while work it started still runs is still
 *   working: running sub-agents, teammates, workflow agents and fan-out jobs
 *   (its child tree, Claude and Codex alike), and for Claude the background
 *   shells and monitors started since the owner's last prompt that are not
 *   endless streams (`FinalTurn.awaited`, bounded by its Stop's count less the
 *   tasks finished since, for at most BACKGROUND_STALE_MS). A log tail, a
 *   watcher or a shell left over from an earlier exchange runs on without
 *   anyone waiting for it, so it does not count. Herdr reports such a session
 *   idle, so the phone listed it under IDLE with a moon badge. The tab keeps
 *   `agentStatus: "working"` and gains `backgroundTasks`, the count.
 * - A dispatched worker is named by its dispatch label. Claude and Codex title
 *   a session after its first prompt, which for a brief launch is
 *   "Read and follow the brief in <path>" (or "Brief d35c6189" once they
 *   shorten it), so those titles are never shown.
 */

/** The record, only when it belongs to this pane's terminal and conversation
 * (the guard dispatch returns use): a leftover record of an earlier terminal
 * or session in the same pane must not speak for this one. */
export function ownRecord(record: TurnRecord | undefined, pane: Json, source: unknown, session: string | undefined): TurnRecord | undefined {
  return record && session && record.terminal === pane.terminal_id && record.source === source && record.session === session ? record : undefined;
}

/** The pane's own turn record. OpenCode has no Stop hook to report background work or a dispatch id here. */
export async function paneRecord(server: string, pane: Json, session: string | undefined): Promise<TurnRecord | undefined> {
  if (!session || pane.agent === "opencode" || !provider.safeParse(pane.agent).success) return undefined;
  return ownRecord(await readTurn(server, String(pane.pane_id)).catch(() => undefined), pane, pane.agent, session);
}

/** OpenCode reports its turn per foreground process rather than through lifecycle hooks. */
export async function paneTurnRecord(server: string, pane: Json, session: string): Promise<TurnRecord | undefined> {
  if (pane.agent !== "opencode") return paneRecord(server, pane, session);
  if (typeof pane.terminal_id !== "string") return undefined;
  const { terminalProvider } = await import("./terminal.js");
  const pids = snapshotForeground(pane) ?? (await terminalProvider().processes(server, String(pane.pane_id))).foregroundPids;
  return ownRecord(await opencodeTurn(pids, pane.terminal_id, session), pane, "opencode", session);
}

/** How long after its Stop a background count may keep a row working. A task
 * whose finish the transcript never shows (a dev server left running, a
 * persistent monitor, a notification the tail no longer holds) would
 * otherwise keep it working forever. Matches dispatch returns' wait. */
export const BACKGROUND_STALE_MS = 2 * 60 * 60 * 1000;

/** Background tasks the recorded turn ended with that are still running:
 * the Stop's count less those `finishedTasks` (FinalTurn's) says finished
 * after it. Undefined once none are left or the Stop is BACKGROUND_STALE_MS old. */
export function recordedBackground(record: TurnRecord | undefined, finishedTasks?: readonly string[], now = Date.now()): number | undefined {
  if (!record) return undefined;
  const phase = turnPhase(record);
  if (phase.phase !== "ended" || !(now - Date.parse(phase.at) < BACKGROUND_STALE_MS)) return undefined;
  return backgroundLeft(phase.background, phase.at, finishedTasks) || undefined;
}

/** What may still be open in a pane whose turn record says it ended: Claude
 * starts a turn on its own when a background agent finishes. That turn's
 * UserPromptSubmit carries the notification, not the owner's prompt
 * (input-classification.ts), and it can open a dialog Herdr still reads as
 * working (plan approval, an MCP elicitation, a permission request the Hook
 * holds). Pasted text plus Enter would answer it. */
export interface PromptGuards {
  /** An approval the Hook holds, a terminal prompt or a question it serves for this pane. */
  held?: () => boolean;
  /** The visible screen. Working panes require positive evidence of closure. */
  screen?: () => Promise<string>;
}

/** Check the actual screen before input, independent of overview sampling.
 * Unreadable idle panes retain the terminal's own readiness. */
export async function idleClaudeDialog(server: string, pane: Json, read: () => Promise<string>): Promise<boolean> {
  if (!idleClaude(pane)) return false;
  const screen = await read().catch(() => undefined);
  return screen !== undefined && observeIdleDialog(server, pane, screen);
}

/**
 * Whether the agent in a pane takes a typed prompt now: Herdr reads it idle or
 * done, or it is a Claude session Herdr reads `working` whose own turn record
 * ended with background tasks still running (`recordedBackground`). That is
 * Claude's "Waiting for N background agents to finish": its turn is over and
 * pasted text plus Enter submits at once and starts a turn (seen live, Claude
 * Code 2.1.302), but Herdr keeps it `working` until the last background agent
 * ends. Waiting for idle there held a hand-off or a dispatch-return notice for
 * as long as a lead kept sub-agents running, over an hour. Another working
 * pane, or one blocked, waiting or unknown, does not take one, nor one with a
 * dialog open (`guards`). The record is read only for a working Claude pane,
 * through the same guard the session rows use (`paneRecord`), so a leftover
 * record of an earlier conversation never speaks for this one; once the prompt
 * is submitted its UserPromptSubmit makes the turn working again. Past
 * BACKGROUND_STALE_MS after the Stop the pane waits for idle again.
 */
export async function takesPrompt(server: string, pane: Json, session: string | undefined, guards: PromptGuards = {}, now = Date.now()): Promise<boolean> {
  const status = String(pane.agent_status);
  if (status === "idle" || status === "done") {
    // Only a full set of delivery guards is bound to the target pane.
    if (pane.agent !== "claude" || !guards.held || !guards.screen) return true;
    return !await idleClaudeDialog(server, pane, guards.screen) && !guards.held();
  }
  if (status !== "working" || pane.agent !== "claude") return false;
  if (!recordedBackground(await paneRecord(server, pane, session), [], now) || guards.held?.()) return false;
  if (!guards.screen) return true;
  const screen = await guards.screen().catch(() => undefined);
  return screen !== undefined && screenDialogState("claude", screen) === "gone";
}

/**
 * Whether a hand-off can be typed into the pane now: `takesPrompt`, or a Claude
 * session in the middle of a turn. Claude Code keeps text typed there in its own
 * message queue and takes it at its next step, so an order does not wait for a
 * lead whose turn, helpers or background work run for hours. Never into a pane
 * with something to answer: a held ask, a dialog or a screen that cannot be read
 * refuses, as does any status but `working`.
 */
export async function takesHandOff(server: string, pane: Json, session: string | undefined, guards: Required<PromptGuards>, now = Date.now()): Promise<boolean> {
  if (pane.agent !== "claude" || pane.agent_status !== "working") return takesPrompt(server, pane, session, guards, now);
  if (guards.held()) return false;
  const screen = await guards.screen().catch(() => undefined);
  return screen !== undefined && screenDialogState("claude", screen) === "gone" && !guards.held();
}

/** The Stop's count without its teammates, which Claude lists as running until
 * they are shut down: eighteen that had finished days before kept a lead at
 * "18 working in background". The child tree counts the ones that work. */
function stopCount(record: TurnRecord | undefined): number | undefined {
  const count = record?.stop?.background;
  return count === undefined ? undefined : Math.max(0, count - (record?.stop?.tasks?.teammates ?? 0));
}

/** The background shells and monitors a turn still awaits, from its transcript
 * final turn. A recorded ended turn bounds `FinalTurn.awaited` by the Stop's
 * count less the tasks that finished since, and by the 2-hour cap; a Stop that
 * named no count leaves the transcript's own awaited shells, and a Stop the
 * Hook never saw falls back to them too. Undefined once none is awaited. A log
 * tail, a watcher or a shell left from an earlier exchange is not awaited, so
 * it never holds a turn open. `commands`, when it was read, is how many of the
 * Stop's commands still have a process (background-commands.ts): one that died
 * without a closing line in the transcript is not awaited. */
export function awaitedShells(record: TurnRecord | undefined, final: FinalTurn | undefined, now = Date.now(), commands?: number): number | undefined {
  const phase = record ? turnPhase(record) : undefined;
  if (phase?.phase === "ended") {
    if (!(now - Date.parse(phase.at) < BACKGROUND_STALE_MS)) return undefined;
    const recorded = backgroundLeft(stopCount(record), phase.at, final?.finishedTasks);
    const shells = phase.background !== undefined ? recorded : final?.awaited ?? 0;
    const alive = commands === undefined ? Infinity : commands + (record?.stop?.tasks?.other ?? 0);
    return shells && final?.awaited ? Math.min(shells, final.awaited, alive) || undefined : undefined;
  }
  return final?.completed ? final.awaited || undefined : undefined;
}

/** The live work a finished turn still waits on: its awaited shells and
 * monitors plus the running children (sub-agents, teammates, workflows,
 * fan-out jobs) the caller counted. Leftover shells are awaited by neither, so
 * they do not hold a session or a dispatched worker open. */
export function liveWork(record: TurnRecord | undefined, final: FinalTurn | undefined, runningChildren = 0, now = Date.now(), commands?: number): number | undefined {
  const total = (awaitedShells(record, final, now, commands) ?? 0) + runningChildren;
  return total || undefined;
}

/** A missed Stop can leave both Herdr and the hook record working. Never
 * reuse the preceding turn's task_complete for a newly submitted prompt. */
function currentCompletion(record?: TurnRecord, final?: FinalTurn): boolean {
  return !!final?.completed && (final.screenOnly || !record?.prompt || (final.completedAt ?? 0) >= Date.parse(record.prompt.at));
}

export function codexQueueReady(screen: string): boolean {
  const status = codexStartupStatus(screen);
  return status === "working" || (status !== "blocked" && /tab to queue/i.test(screen.split("\n").slice(-4).join("\n")));
}

export function codexPromptReady(screen: string): boolean {
  return !codexQueueReady(screen) && codexStartupStatus(screen) === "idle";
}

export async function codexScreen(server: string, pane: Json): Promise<string> {
  const { terminalProvider } = await import("./terminal.js");
  return terminalProvider().readScreen(server, String(pane.pane_id), { scope: "pane", source: "visible", lines: 60, timeoutMs: 500 });
}

export async function recoverCodexEnd(record: TurnRecord | undefined, read: () => Promise<FinalTurn | undefined>,
  screen?: () => Promise<string>): Promise<FinalTurn | undefined> {
  const visible = await screen?.().catch(() => undefined);
  const status = visible && codexStartupStatus(visible);
  if (status === "working" || status === "blocked") return;
  const final = await read().catch(() => undefined);
  if (currentCompletion(record, final)) return final;
  // During launch the placeholder can briefly precede the first spinner.
  // A screen-only end has no trustworthy reply or Stop to auto-close on.
  const prompt = record?.prompt;
  if (prompt && Date.now() - Date.parse(prompt.at) > 15_000 && status === "idle"
    && /^› Ask Codex to do anything\s*$/m.test(visible ?? "")) {
    return { completed: true, screenOnly: true };
  }
}

/** The evidence every surface may have when it asks what a pane is doing. */
export interface EffectiveStatusInput {
  /** The terminal's own snapshot (`pane.agent_status`). */
  paneStatus?: unknown;
  /** The app-server reports an active turn on this exact pane and thread. */
  activeCodexTurn?: boolean;
  /** The pane's guarded turn record (turn-records.ts). */
  record?: TurnRecord;
  /** The transcript's final turn, when the caller already read it. */
  final?: FinalTurn;
  /** Children the turn still waits on: the running ones and those queued for a worker slot. */
  runningChildren?: number;
  /** The Stop's background commands that still have a process, when that was read. */
  commands?: number;
  /** Child discovery has not answered (still running, timed out or failed). */
  childrenPending?: boolean;
  /** A real held approval or question the Hook serves. */
  held?: boolean;
  /** A confirmed dialog in the pane. */
  dialog?: boolean;
  /** A conversation/terminal replacement or an agent exit: old state is void. */
  replaced?: boolean;
  now?: number;
}

/**
 * One answer to "what is this pane doing?", shared by the transcript/status
 * streams, the overview and tmux lifecycle status. It resolves the separate
 * definitions (terminal snapshot, hook order, transcript final turn,
 * background enrichment) once, in this order:
 *
 * 1. a conversation/terminal replacement or agent exit invalidates old state;
 * 2. a real held ask or confirmed dialog wins (`waiting` / `blocked`);
 * 3. an unanswered owner prompt is working, though the terminal says idle;
 * 4. a confirmed foreground end applies the bounded background rules;
 * 5. without usable turn evidence the terminal snapshot is the answer.
 *
 * A notification never advances the prompt, so it cannot make an unanswered
 * foreground turn look ended here.
 */
export function resolveEffectiveStatus(input: EffectiveStatusInput): string | undefined {
  const terminal = typeof input.paneStatus === "string" ? input.paneStatus : undefined;
  if (input.replaced) return terminal;
  if (input.held) return "waiting";
  if (input.dialog) return "blocked";
  // The terminal's own blocked/waiting report is real waiting, not an idle
  // snapshot: keep it even when the turn record has no dialog evidence.
  if (terminal === "blocked" || terminal === "waiting") return terminal;
  if (input.activeCodexTurn) return "working";
  const phase = input.record ? turnPhase(input.record) : undefined;
  if (input.record?.source === "codex" && phase?.phase !== "ended" && currentCompletion(input.record, input.final))
    return input.runningChildren ? "working" : "done";
  if (phase?.phase === "working") return "working";
  const background = liveWork(input.record, input.final, input.runningChildren ?? 0, input.now, input.commands);
  if (background) return "working";
  if (provisionalWork(input)) return "working";
  if (phase?.phase === "ended") {
    return input.record?.source === "codex" || terminal === "done" ? "done" : "idle";
  }
  return terminal;
}

/** The Stop's own running count, standing in for children until discovery answers. */
export function provisionalWork(input: EffectiveStatusInput): number | undefined {
  const phase = input.record ? turnPhase(input.record) : undefined;
  return input.childrenPending && phase?.phase === "ended" ? runningTasks(input.record, input.final, input.now, input.commands) || undefined : undefined;
}

/** Every background task the finished turn left running, awaited or not, less
 * the endless streams (a log tail, a dev server): the Stop's count less the
 * tasks finished since, else the transcript's own count, and nothing once the
 * Stop is BACKGROUND_STALE_MS old. A turn whose reply says it waits on such a
 * task is still working, and a pane running one is not closed. */
export function runningTasks(record: TurnRecord | undefined, final: FinalTurn | undefined, now = Date.now(), commands?: number): number {
  const phase = record ? turnPhase(record) : undefined, endless = final?.endless ?? 0;
  if (phase?.phase === "ended" && phase.background !== undefined) {
    if (!(now - Date.parse(phase.at) < BACKGROUND_STALE_MS)) return 0;
    const dead = commands === undefined ? 0 : Math.max(0, (record?.stop?.tasks?.commands?.length ?? 0) - commands);
    // A finish the transcript shows and a process that is gone are often the same task.
    const count = stopCount(record) ?? 0;
    return Math.max(0, Math.min(backgroundLeft(count, phase.at, final?.finishedTasks), count - dead) - endless);
  }
  if (phase?.phase === "ended" && !(now - Date.parse(phase.at) < BACKGROUND_STALE_MS)) return 0;
  return final?.completed ? Math.max(0, (final.background ?? 0) - endless) : 0;
}

/** The background shells and monitors a pane's ended Claude turn is waiting
 * on (`FinalTurn.awaited`), at most `recordedBackground`. Reads the transcript
 * (`readFinalTurn`, passed in: schedule-watch imports herdr, which imports
 * this) only when the Stop left background work; only Claude's Stop reports
 * a count. Sub-agents are not in it: the overview adds its running children.
 * An unreadable transcript counts nothing, since the Stop's count alone
 * cannot tell a build from a log tail. */
export async function liveBackground(record: TurnRecord | undefined, readFinal: (source: "claude", session: string) => Promise<FinalTurn | undefined>, now = Date.now()): Promise<number | undefined> {
  if (!record || record.source !== "claude" || !recordedBackground(record, [], now)) return undefined;
  const final = await readFinal("claude", record.session).catch(() => undefined);
  return awaitedShells(record, final, now);
}

/**
 * Marks a tab whose main turn ended but whose background work continues:
 * an idle or done tab becomes `working` with `backgroundTasks: count`. Called
 * again with a fuller count (the awaited shells plus the running children,
 * once the child tree is read), it keeps the larger. A tab that is working,
 * blocked or waiting on its own is left alone, so `backgroundTasks` never
 * sits on a tab with a live turn.
 */
export function markBackground(tab: Json, count: number | undefined): void {
  if (!count || count < 1) return;
  if (tab.agentStatus === "idle" || tab.agentStatus === "done") { tab.agentStatus = "working"; tab.backgroundTasks = count; }
  else if (typeof tab.backgroundTasks === "number") tab.backgroundTasks = Math.max(tab.backgroundTasks, count);
}

/** A finished turn's identity on a session row: its conversation and Stop
 * sequence, with when it stopped. The id is opaque to clients. */
export interface TurnCompletion { id: string; at: string; entry?: string }

/** The latest finished turn of the conversation a record holds: absent while
 * a prompt is still unanswered, and for a Stop with no prompt before it (hooks
 * installed mid-conversation). */
export function turnCompletion(record: TurnRecord | undefined): TurnCompletion | undefined {
  const prompt = record?.prompt, stop = record?.stop;
  if (!record || !prompt || !stop || stop.seq <= prompt.seq) return undefined;
  return { id: `${record.session}:${stop.seq}`, at: stop.at };
}

/** How much of a turn's last reply a session row carries. */
export const REPLY_EXCERPT_CHARS = 240;

/**
 * The ended turn's reply as one short line for `lastReply`, with Markdown
 * emphasis, headings and code fences dropped and whitespace collapsed.
 */
export function replyExcerpt(reply: string | undefined): string | undefined {
  if (!reply) return undefined;
  const line = reply
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/(^|\n)\s*(#{1,6}|>|[-*+]|\d+\.)\s+/g, "$1")
    .replace(/(\*\*|__|\*|`)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!line) return undefined;
  return line.length > REPLY_EXCERPT_CHARS ? `${line.slice(0, REPLY_EXCERPT_CHARS - 1).trimEnd()}…` : line;
}

/** A tab or workspace label worth showing as a name: not empty, not Herdr's bare numbering, not an id. */
export function meaningfulLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && !/^\d+$/.test(text) && !/^\S*:\S*$/.test(text) && !/^[A-Za-z]{1,2}[_-]?\d+[A-Za-z]?$/.test(text) ? text : undefined;
}

/** Spinner and status glyphs a harness puts around its terminal title while it
 * works: Braille spinner frames (Codex), dingbat stars and checks (Claude's
 * ✳), bullets, circles and hourglasses. */
const GLYPHS_AROUND = /^[\u2800-\u28ff\u2700-\u27bf\u25a0-\u25ff\u23f0-\u23ff\u2022\u00b7\u2219\u22c5\u2605\u2606\s]+|[\s\u2800-\u28ff\u2700-\u27bf\u25a0-\u25ff\u23f0-\u23ff\u2022\u00b7\u2219\u22c5\u2605\u2606]+$/gu;

/** A terminal title without the spinner or status glyphs around it, nor the
 * separator they leave dangling (Codex's "⠸ | phren" before its thread has a
 * title); undefined when nothing else is left. */
export function plainTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(GLYPHS_AROUND, "").replace(/^\|\s+|\s+\|$/g, "").replace(GLYPHS_AROUND, "").trim();
  return text || undefined;
}

/** A harness title made from the brief launch's first prompt rather than the work: the prompt itself, the brief path, or "Brief <id>". */
export function isBriefTitle(title: string): boolean {
  return /^\s*read and follow the brief/i.test(title) || title.includes("/briefs/")
    || /^\s*brief\s+[0-9a-f]{8}[0-9a-f-]*\s*(…|\.\.\.)?\s*$/i.test(title);
}

/**
 * The name a session is shown under, first that applies:
 * 1. the agent pane's own label, when meaningful (a rename from the phone or
 *    from Herdr or tmux itself; a pane has none until someone sets one);
 * 2. the dispatch label its dispatcher gave it, also after the conversation was
 *    resumed in another terminal (there a later `/rename` in Claude wins);
 * 3. for a dispatch with no stored label (sent before labels were kept), the
 *    tab label, else the workspace label, when meaningful;
 * 4. the harness's own title, unless it is brief boilerplate, which is
 *    replaced by a meaningful tab or workspace label or dropped (the phone
 *    then falls back to the label).
 * Never leaves a row blank: when none applies and `fallbackLabel` (passed, even
 * if undefined) is the label the phone shows without a title and is blank, the raw harness title stands.
 */
export function sessionTitle(input: { dispatched: boolean; paneLabel?: unknown; dispatchLabel?: string; harnessTitle?: unknown; tabLabel?: unknown; workspaceLabel?: unknown; fallbackLabel?: unknown }): string | undefined {
  const renamed = meaningfulLabel(input.paneLabel);
  if (renamed) return renamed;
  if (input.dispatchLabel) return input.dispatchLabel;
  const named = meaningfulLabel(input.tabLabel) ?? meaningfulLabel(input.workspaceLabel);
  const title = plainTitle(input.harnessTitle);
  const chosen = input.dispatched ? named : !title ? undefined : isBriefTitle(title) ? named : title;
  const label = input.fallbackLabel;
  const blank = "fallbackLabel" in input && (typeof label !== "string" || !label.trim());
  return chosen ?? (blank ? title : undefined);
}

/** `sessionTitle` for a pane, given its own turn record (the guarded one from `paneRecord`). */
export async function recordTitle(record: TurnRecord | undefined, input: { paneLabel?: unknown; harnessTitle?: unknown; tabLabel?: unknown; workspaceLabel?: unknown; fallbackLabel?: unknown;
  /** Which conversation the pane shows: a dispatched worker resumed in another terminal has no dispatch in its record. */
  source?: unknown; session?: unknown }): Promise<string | undefined> {
  const dispatch = record?.dispatch, source = record?.source ?? input.source, session = record?.session ?? input.session;
  const label = dispatch ? await briefLabel(dispatch)
    : typeof source === "string" && typeof session === "string" ? await dispatchedName(source, session) : undefined;
  return sessionTitle({ ...input, dispatched: !!dispatch, dispatchLabel: label });
}
