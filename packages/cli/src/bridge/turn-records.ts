// What a pane's agent last said about its own turns, from its lifecycle hooks:
// when a prompt was submitted, when the turn stopped, what it stopped with and
// whether the harness still had background work in flight. Dispatch returns
// answer from this record first (dispatch-returns.ts `workerStates`): a
// worker is done only once a Stop arrived after its prompt, never because it
// has looked idle for a while.
//
// Claude, Codex, Copilot and phren-agent send SessionStart, UserPromptSubmit
// and Stop to the Hook (agent-hooks.ts), which records them here, one small
// file per pane beside its binding. OpenCode has no such hooks; phren's
// OpenCode plugin stamps its turns into the per-PID status file instead
// (`opencodeTurn`).
//
// The record is keyed by pane and holds the latest conversation there, with
// the dispatch id (PHREN_DISPATCH_ID) its SessionStart or first prompt named,
// so a dispatch placed on this computer is matched by id as well as by pane
// and conversation.
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { opencodeTurnStamps } from "./harness-status.js";
import { opencodeServiceStamps } from "./opencode-service.js";
import type { InputCategory } from "./input-classification.js";
import { briefId } from "./launch-brief.js";
import { atomicInPrivateDir, bridgeRoot, provider, serverName, sessionId, type Provider } from "./protocol.js";

/** Longest final reply kept from a Stop payload, in UTF-8 bytes (the receipt's limit). */
export const TURN_REPLY_LIMIT = 4000;
/** Longest closing part kept beside a cut reply, in UTF-8 bytes: where "I'll…" and "waiting on CI" live. */
export const TURN_CLOSING_LIMIT = 1000;
/** Most background tasks a record keeps from one Stop, running ones first. */
export const STOP_TASKS_LIMIT = 256;
// Room for a typical full task list beside the reply and cwd; a record still larger sheds tasks (`fitRecord`).
const MAX_RECORD_BYTES = 65_536;

// Not strict: a field a newer Hook adds (as `stop.cwd` was) is dropped on
// read here, never a reason to throw the pane's record away.
const stamp = z.object({ seq: z.number().int().min(0), at: z.string().datetime() });
const taskId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
const turnRecordSchema = z.object({
  terminal: z.string().min(1).max(200), source: provider, session: sessionId,
  /** Climbs with every recorded event, so prompt and stop are ordered without trusting the clock. */
  seq: z.number().int().min(0),
  /** The dispatch this conversation was launched for, as its hooks named it. */
  dispatch: briefId.optional(),
  startedAt: z.string().datetime().optional(),
  /** Recent cwd values observed by the terminal provider for this binding. */
  observedDirectories: z.array(z.string().max(4096)).max(8).optional(),
  prompt: stamp.optional(),
  /** Automatic input (a task notification, a teammate message, a harness
   * envelope) seen in this conversation. It is activity, never a new prompt:
   * the owner's `prompt` and its generation stay put. */
  notification: stamp.extend({ reason: z.string().max(80).optional() }).optional(),
  stop: stamp.extend({
    /** Background tasks (shells, subagents, monitors) the harness still ran when the turn stopped. */
    background: z.number().int().min(0).max(999).optional(),
    reply: z.string().max(TURN_REPLY_LIMIT).optional(), truncated: z.boolean().optional(),
    /** A cut reply's end (`closingUtf8`), which the cut dropped; read for a next step or a wait. */
    closing: z.string().max(TURN_CLOSING_LIMIT).optional(),
    /** The agent's working directory when the turn stopped: where its uncommitted work would be. */
    cwd: z.string().max(4096).optional(),
    /** Claude: the background tasks the Stop listed, by id (a sub-agent's is its agent id), still running
     * or finished. The child tree trusts it over its quiet-transcript guess (transcript-claude.ts).
     * `truncated`: the Stop listed more than STOP_TASKS_LIMIT; finished ones were dropped first. */
    tasks: z.object({ running: z.array(taskId).max(STOP_TASKS_LIMIT), finished: z.array(taskId).max(STOP_TASKS_LIMIT),
      truncated: z.boolean().optional(),
      /** Of `running`: the shells and command monitors, whose processes can be looked for (background-commands.ts). */
      commands: z.array(taskId).max(STOP_TASKS_LIMIT).optional(),
      /** Running teammates: Claude lists one until it is shut down, long after it finished, so the child tree alone counts them. */
      teammates: z.number().int().min(0).max(999).optional(),
      /** Running tasks that are neither agents nor commands (a socket monitor, an MCP task): nothing to check them by. */
      other: z.number().int().min(0).max(999).optional() }).refine(tasks => tasks.running.length + tasks.finished.length <= STOP_TASKS_LIMIT).optional(),
  }).optional(),
  at: z.string().datetime(),
});
export type TurnRecord = z.infer<typeof turnRecordSchema>;

export interface TurnEvent {
  event: string; terminal: string; source: Provider; session: string;
  /** SessionStart / UserPromptSubmit: the dispatch id the worker's hook named. */
  dispatch?: string;
  /** SessionStart only: how the session started, as the harness names it (Claude: startup, resume, clear, compact). */
  start?: string;
  /** UserPromptSubmit: whose input this is. Trusted turn writers omit this for owner input;
   * the callback endpoint explicitly classifies automatic and unresolved submissions. */
  input?: InputCategory;
  /** Deferred classification of an already recorded submission, preserving
   * its original order relative to Stops and intervening owner prompts. */
  resolvePrompt?: { seq: number; at: string; previous: number };
  /** Stop: this Stop belongs to background activity, not to a foreground turn that is still running. */
  notificationStop?: boolean;
  /** Stop only: the harness's count of in-flight background tasks, when it reports one. */
  background?: number;
  /** Stop only: the background tasks it listed, `{id, running, kind?}` each (hook-fast.ts `stopTaskKind`) (validated here). */
  backgroundTasks?: unknown;
  /** Stop only: the harness's last assistant message, when it reports one. */
  reply?: string;
  /** Stop only: the agent's working directory, as its hook payload names it. */
  cwd?: string;
  observedDirectory?: string;
  at?: number;
}

export const turnPath = (server: string, pane: string) =>
  path.join(bridgeRoot(), "turns", encodeURIComponent(serverName.parse(server)), encodeURIComponent(pane) + ".json");

/** `value` cut to at most `limit` UTF-8 bytes on a character boundary. */
export function truncateUtf8(value: string, limit = TURN_REPLY_LIMIT): { text: string; truncated: boolean } {
  const bytes = Buffer.from(value);
  if (bytes.length <= limit) return { text: value, truncated: false };
  let end = limit;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

/** The last at most `limit` UTF-8 bytes of `value` on a character boundary,
 * from the first line that starts inside them when there is one, so the
 * closing paragraph does not open mid-sentence. */
export function closingUtf8(value: string, limit = TURN_CLOSING_LIMIT): string {
  const bytes = Buffer.from(value);
  if (bytes.length <= limit) return value;
  let start = bytes.length - limit;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  const tail = bytes.subarray(start).toString("utf8"), line = tail.indexOf("\n");
  return line >= 0 && line < tail.length - 1 ? tail.slice(line + 1) : tail;
}

/** A Stop's background task list as ids still running and ids finished; undefined when it sent none.
 * Past STOP_TASKS_LIMIT, finished ids go before running ones and the list says it was cut. */
function stopTasks(value: unknown): NonNullable<NonNullable<TurnRecord["stop"]>["tasks"]> | undefined {
  if (!Array.isArray(value)) return undefined;
  const running: string[] = [], finished: string[] = [], commands: string[] = [];
  let typed = false, teammates = 0, other = 0;
  for (const task of value) {
    const { id, running: live, kind } = (task ?? {}) as { id?: unknown; running?: unknown; kind?: unknown };
    if (typeof id !== "string" || !taskId.safeParse(id).success || typeof live !== "boolean") continue;
    (live ? running : finished).push(id);
    if (typeof kind === "string") typed = true;
    if (!live) continue;
    if (kind === "command") commands.push(id);
    else if (kind === "teammate") teammates++;
    else if (kind === "other") other++;
  }
  const kinds = typed ? { commands: commands.slice(0, STOP_TASKS_LIMIT), ...(teammates ? { teammates } : {}), ...(other ? { other } : {}) } : {};
  if (running.length + finished.length <= STOP_TASKS_LIMIT) return { running, finished, ...kinds };
  const kept = running.slice(0, STOP_TASKS_LIMIT);
  return { running: kept, finished: finished.slice(0, STOP_TASKS_LIMIT - kept.length), truncated: true, ...kinds };
}

/** The record after one lifecycle event; undefined for events that say nothing about turns.
 * Another conversation or terminal in the pane starts a fresh record. */
export function nextTurn(previous: TurnRecord | undefined, event: TurnEvent): TurnRecord | undefined {
  if (!["SessionStart", "UserPromptSubmit", "Stop"].includes(event.event)) return undefined;
  const at = new Date(event.at ?? Date.now()).toISOString();
  const same = previous && previous.terminal === event.terminal && previous.source === event.source && previous.session === event.session;
  const record: TurnRecord = same ? structuredClone(previous) : { terminal: event.terminal, source: event.source, session: event.session, seq: 0, at };
  // Another deferred owner may have resolved since submission. Promote past
  // that earlier owner, but never replace an equal/newer owner. Recheck here
  // inside noteTurn's serialized write, after callback-side discovery awaits.
  if (event.resolvePrompt && (!same || !record.prompt || record.prompt.seq < event.resolvePrompt.previous
    || record.prompt.seq >= event.resolvePrompt.seq || event.resolvePrompt.seq > record.seq
    || event.resolvePrompt.seq <= event.resolvePrompt.previous)) return undefined;
  record.seq++; record.at = at;
  if (event.observedDirectory) {
    const directories = [event.observedDirectory,
      ...(record.observedDirectories ?? []).filter(directory => directory !== event.observedDirectory)].slice(0, 8);
    while (Buffer.byteLength(JSON.stringify(directories)) > 8192) directories.pop();
    record.observedDirectories = directories;
  }
  if (event.dispatch && briefId.safeParse(event.dispatch).success) record.dispatch ??= event.dispatch;
  if (event.event === "SessionStart") {
    record.startedAt ??= at;
    // A resumed or cleared conversation in the same terminal no longer runs the background agents its
    // last Stop counted; a compaction keeps them.
    if ((event.start === "resume" || event.start === "clear") && record.stop) { delete record.stop.background; delete record.stop.tasks; }
  }
  else if (event.event === "UserPromptSubmit") {
    // Only the owner moves the logical prompt generation. A notification or a
    // harness envelope is activity in the same turn; it may not replace the
    // owner's anchor, completion identity or preview turn.
    if (event.input === "owner" || event.input === undefined) record.prompt = event.resolvePrompt ? { seq: event.resolvePrompt.seq, at: event.resolvePrompt.at } : { seq: record.seq, at };
    else record.notification = { seq: record.seq, at, reason: `input:${event.input ?? "unresolved"}` };
    if (event.resolvePrompt && record.notification?.seq === event.resolvePrompt.seq) delete record.notification;
  }
  else if (event.notificationStop) {
    // A Stop tied to background notification traffic does not end the
    // foreground turn that is still running.
    record.notification = { seq: record.seq, at, reason: "stop:notification" };
  } else {
    const reply = event.reply?.trim() ? truncateUtf8(event.reply.trim()) : undefined;
    const tasks = stopTasks(event.backgroundTasks);
    record.stop = { seq: record.seq, at, ...(event.background !== undefined ? { background: Math.min(999, Math.max(0, Math.floor(event.background))) } : {}),
      ...(tasks ? { tasks } : {}),
      ...(reply ? { reply: reply.text, ...(reply.truncated ? { truncated: true, closing: closingUtf8(event.reply!.trim()) } : {}) } : {}),
      ...(event.cwd && path.isAbsolute(event.cwd) && event.cwd.length <= 4096 ? { cwd: event.cwd } : {}) };
  }
  return fitRecord(record);
}

/** `record` within MAX_RECORD_BYTES, which readRecord would otherwise throw away whole: its Stop's
 * finished tasks go first, then running ones, and the list says it was cut. */
function fitRecord(record: TurnRecord): TurnRecord {
  const tasks = record.stop?.tasks;
  while (tasks && Buffer.byteLength(JSON.stringify(record)) > MAX_RECORD_BYTES && (tasks.finished.length || tasks.running.length)) {
    const over = Buffer.byteLength(JSON.stringify(record)) - MAX_RECORD_BYTES, drop = Math.max(1, Math.ceil(over / 64));
    const list = tasks.finished.length ? tasks.finished : tasks.running;
    for (const id of list.splice(Math.max(0, list.length - drop))) {
      const at = tasks.commands?.indexOf(id) ?? -1;
      if (at >= 0) tasks.commands!.splice(at, 1);
    }
    tasks.truncated = true;
  }
  return record;
}

export type TurnPhase =
  | { phase: "unprompted" }
  | { phase: "working"; since: string }
  | { phase: "ended"; at: string; background?: number; reply?: string; truncated?: boolean; closing?: string };

/** Where the recorded conversation is: no prompt yet, a prompt with no Stop
 * after it, or a turn that stopped. A Stop with no recorded prompt (hooks
 * installed mid-conversation) still ended a turn. */
export function turnPhase(record: TurnRecord): TurnPhase {
  const { prompt, stop } = record;
  if (prompt && (!stop || stop.seq < prompt.seq)) return { phase: "working", since: prompt.at };
  if (!stop) return { phase: "unprompted" };
  return { phase: "ended", at: stop.at, ...(stop.background ? { background: stop.background } : {}),
    ...(stop.reply ? { reply: stop.reply, ...(stop.truncated ? { truncated: true, ...(stop.closing ? { closing: stop.closing } : {}) } : {}) } : {}) };
}

/** The background tasks of a Stop at `stoppedAt` still running: the Stop's
 * count less the tasks whose finish the transcript recorded after it
 * (`FinalTurn.finishedTasks`). No turn ran since that Stop, so every task
 * finishing after it is one the count included; a finish does not always
 * bring a new Stop (its notification can wait in an idle session's queue). */
export function backgroundLeft(count: number | undefined, stoppedAt: string, finishedTasks: readonly string[] = []): number {
  if (!count) return 0;
  const stopped = Date.parse(stoppedAt);
  return Math.max(0, count - finishedTasks.filter(at => Date.parse(at) >= stopped).length);
}

async function readRecord(file: string, cache?: Map<string, { stamp: string; record: TurnRecord | undefined }>): Promise<TurnRecord | undefined> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > MAX_RECORD_BYTES) return undefined;
    const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`, cached = cache?.get(file);
    if (cached?.stamp === stamp) return cached.record;
    const parsed = turnRecordSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    const record = parsed.success ? parsed.data : undefined;
    cache?.set(file, { stamp, record });
    return record;
  } catch { return undefined; }
}

let writes: Promise<unknown> = Promise.resolve();

/** Record one lifecycle event for `pane`. Writes run one at a time, so a Stop
 * and the next prompt arriving together keep their order. */
export function noteTurn(server: string, pane: string, event: TurnEvent): Promise<TurnRecord | undefined> {
  const run = writes.then(async () => {
    const file = turnPath(server, pane);
    const next = nextTurn(await readRecord(file), event);
    if (next) {
      await atomicInPrivateDir(file, turnRecordSchema.parse(next));
      if (event.event === "Stop") await rememberCompletedTurn(next).catch(() => undefined);
    }
    return next;
  });
  writes = run.catch(() => undefined);
  return run;
}

function completionPath(source: string, session: string): string {
  const key = createHash("sha256").update(JSON.stringify([source, session])).digest("hex");
  return path.join(bridgeRoot(), "turns", "completed", key + ".json");
}

export async function readCompletedTurn(source: string, session: string): Promise<TurnRecord | undefined> {
  return readRecord(completionPath(source, session));
}

let completionWrites: Promise<unknown> = Promise.resolve();

/** Keep the last completed turn through pane replacement and the next prompt. */
export function rememberCompletedTurn(record: TurnRecord): Promise<TurnRecord | undefined> {
  const stop = record.stop;
  if (!record.prompt || !stop || stop.seq <= record.prompt.seq) return Promise.resolve(undefined);
  const run = completionWrites.then(async () => {
    const previous = await readCompletedTurn(record.source, record.session);
    if (previous?.stop && (previous.stop.at > stop.at
      || (previous.stop.at === stop.at && previous.stop.seq >= stop.seq))) return previous;
    await atomicInPrivateDir(completionPath(record.source, record.session), record);
    return record;
  });
  completionWrites = run.catch(() => undefined);
  return run;
}

/** The recorded turns of `pane`'s latest conversation, if its hooks reported any. */
export function readTurn(server: string, pane: string): Promise<TurnRecord | undefined> {
  return readRecord(turnPath(server, pane));
}

export interface StopTasks { seq: number; at: string; running: string[]; finished: string[]; truncated?: boolean }
const STOP_TASKS_CACHE_MS = 2_000;
let stopTasksCache: { at: number; root: string; bySession: Promise<Map<string, StopTasks>> } | undefined;
/** Every pane's record, parsed, while its file is unchanged: the scan below runs every two seconds over
 * hundreds of records, nearly all of them closed panes'. */
const stopRecordCache = new Map<string, { stamp: string; record: TurnRecord | undefined }>();

/** The background tasks the latest Stop of conversation `session` listed, from whichever pane's record
 * holds it (the child tree knows the conversation, not its pane); undefined when no Stop listed any. */
export async function latestStopTasks(source: Provider, session: string): Promise<StopTasks | undefined> {
  const root = path.join(bridgeRoot(), "turns"), now = Date.now();
  if (!stopTasksCache || stopTasksCache.root !== root || now - stopTasksCache.at >= STOP_TASKS_CACHE_MS) {
    stopTasksCache = { at: now, root, bySession: (async () => {
      // The conversation's newest record decides, list or none: a resume in another pane (whose agents died
      // with the old process) outdates the list a closed pane's record still holds.
      // Panes are read in name order, and a record written in the same millisecond as another wins only when
      // its last event came after its own Stop (the pane that went on), so a tie never depends on directory order.
      const newest = new Map<string, TurnRecord>(), seen = new Set<string>();
      for (const server of (await readdir(root).catch(() => [] as string[])).sort()) {
        for (const name of (await readdir(path.join(root, server)).catch(() => [] as string[])).filter(name => name.endsWith(".json")).sort()) {
          seen.add(path.join(root, server, name));
          const record = await readRecord(path.join(root, server, name), stopRecordCache);
          if (!record) continue;
          const key = `${record.source}\0${record.session}`, previous = newest.get(key);
          const at = Date.parse(record.at), before = previous ? Date.parse(previous.at) : -Infinity;
          if (at > before || (at === before && record.stop?.seq !== record.seq && previous?.stop?.seq === previous?.seq)) newest.set(key, record);
        }
      }
      for (const file of stopRecordCache.keys()) if (!seen.has(file)) stopRecordCache.delete(file);
      const found = new Map<string, StopTasks>();
      for (const [key, record] of newest) if (record.stop?.tasks) found.set(key, { seq: record.stop.seq, at: record.stop.at, ...record.stop.tasks });
      return found;
    })() };
  }
  return (await stopTasksCache.bySession).get(`${source}\0${session}`);
}

/** OpenCode's turns for a pane running `pids`, from the stamps phren's OpenCode
 * plugin writes on session.status busy / session.idle; undefined for an older
 * plugin that writes none. `terminal` is the pane's, since the PIDs are. */
export async function opencodeTurn(pids: number[], terminal: string, session?: string): Promise<TurnRecord | undefined> {
  // 1.x: the plugin's stamps for the pane's process. 2.x: the service's own times for the conversation.
  const stamps = await opencodeTurnStamps(pids) ?? (session ? await opencodeServiceStamps(session) : undefined);
  if (!stamps) return undefined;
  const busy = stamps.busyAt ? Date.parse(stamps.busyAt) : NaN, idle = stamps.idleAt ? Date.parse(stamps.idleAt) : NaN;
  const idleAt = stamps.idleAt;
  let stopSeq: number | undefined;
  if (typeof idleAt === "string" && Number.isFinite(idle) && !(idle < busy)) {
    stopSeq = await opencodeStopSeq(stamps.session, idleAt);
    // An older stamp describes a turn already recorded: do not turn it into a working prompt.
    if (stopSeq === undefined) return undefined;
  }
  const parsed = turnRecordSchema.safeParse({ terminal, source: "opencode", session: stamps.session, seq: stopSeq ?? 2, at: stamps.at,
    ...(Number.isFinite(busy) ? { prompt: { seq: stopSeq !== undefined ? stopSeq - 1 : 1, at: stamps.busyAt } } : {}),
    // The plugin stamps idle after busy; an idle stamp older than the busy one belongs to an earlier turn.
    ...(stopSeq !== undefined ? { stop: { seq: stopSeq, at: idleAt } } : {}) });
  return parsed.success ? parsed.data : undefined;
}

const OPENCODE_SEQ_START = 2;
const opencodeSeqSchema = z.object({ session: sessionId, idleAt: z.string().datetime(), seq: z.number().int().min(OPENCODE_SEQ_START) });
type OpencodeSeq = z.infer<typeof opencodeSeqSchema>;

/** The advancing Stop sequence for OpenCode conversation `session`, keyed by
 * its latest idle stamp: a new idle stamp is a new turn, and the sequence is
 * persisted so a Hook restart keeps the same completion ids. */
const opencodeSeqPath = (session: string) => path.join(bridgeRoot(), "opencode-turns", encodeURIComponent(session) + ".json");

async function readOpencodeSeq(file: string): Promise<OpencodeSeq | undefined> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 1_024) return undefined;
    const parsed = opencodeSeqSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

let opencodeWrites: Promise<unknown> = Promise.resolve();

function opencodeStopSeq(session: string, idleAt: string): Promise<number | undefined> {
  const run = opencodeWrites.then(async () => {
    const file = opencodeSeqPath(session), previous = await readOpencodeSeq(file);
    if (previous?.session !== session) {
      await atomicInPrivateDir(file, { session, idleAt, seq: OPENCODE_SEQ_START });
      return OPENCODE_SEQ_START;
    }
    const previousAt = Date.parse(previous.idleAt), incomingAt = Date.parse(idleAt);
    if (incomingAt === previousAt) return previous.seq;
    // An overlapping read can enqueue an older stamp after a newer one: it is not a new turn.
    if (incomingAt < previousAt) return undefined;
    const seq = previous.seq + 2;
    await atomicInPrivateDir(file, { session, idleAt, seq });
    return seq;
  });
  opencodeWrites = run.catch(() => undefined);
  return run;
}
