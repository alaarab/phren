import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, truncate } from "node:fs/promises";
import { codexHome } from "../home-paths.js";
import path from "node:path";
import { atomic, bridgeRoot, object, objects, sessionId, type Json } from "./protocol.js";

/** Codex 0.155 keeps a thread's history in `thread_history_1.sqlite` and no
 * longer writes the rollout file its `state_5.sqlite` still names. The Hook
 * materializes such a thread into a rollout-shaped JSONL of its own, append
 * only, so every reader of Codex transcripts keeps working unchanged. */
const BATCH_BYTES = 524_288;
const OUTPUT_TAIL = 4_000;
const STALLED_AFTER_MS = 10 * 60 * 1_000;

interface Emitted { version?: 2; upgrading?: boolean; forwardDone?: boolean; updateTarget?: number; updateAt?: number; updateOrdinal?: number; updateItem?: string; deferred?: Record<string, string>; lastOrdinal: number; maxUpdated: number; count: number; turnSignature?: string; bytes?: number; bytesFor?: string; projection?: string; scanOrdinal?: number; scanItem?: string; done: Record<string, "call" | "queued" | "done"> }

/** Which state `bytes` was counted for: an older Hook keeps the field but does not count, so its state's never matches. */
const progressMark = (state: Emitted) => JSON.stringify([state.scanOrdinal, state.scanItem, state.maxUpdated, state.updateAt, state.updateOrdinal, state.updateItem, Object.keys(state.done).length]);

function checkpointBytes(state: Emitted): number | undefined {
  return state.version === 2 && typeof state.bytes === "number" && Number.isSafeInteger(state.bytes)
    && state.bytes > 0 && state.bytesFor === progressMark(state) ? state.bytes : undefined;
}

export function materializedRoot(): string { return path.join(bridgeRoot(), "codex-threads"); }
export function materializedPath(session: string): string { return path.join(materializedRoot(), `${session}.jsonl`); }

type Db = { exec(sql: string): void; prepare(sql: string): { iterate?(...args: unknown[]): Iterable<unknown>; all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown }; close(): void };
const historyFile = (): string => path.join(codexHome(), "thread_history_1.sqlite");

async function openReadOnly(file: string): Promise<Db | undefined> {
  try {
    const sqlite = await import("node:sqlite");
    return new sqlite.DatabaseSync(file, { readOnly: true }) as unknown as Db;
  } catch { return undefined; }
}

interface OpenConnection { identity: string | undefined; db: Db | undefined }

// Windows reports no usable inode and opens without FILE_SHARE_DELETE, so the file cannot be replaced while cached.
function fileIdentity(file: string): string | undefined {
  try {
    const info = statSync(file);
    return info.ino === 0 ? undefined : `${info.dev}:${info.ino}`;
  } catch { return undefined; }
}

/** The read-only Codex stores one request shares across every thread it
 * discovers or materializes. Opening the same SQLite file per thread is a real
 * per-item cost, especially on Windows. A replaced or rotated file is
 * detected once per get() and reopened rather than read through the old handle. */
class ReadOnlyConnections {
  private readonly connections = new Map<string, OpenConnection>();
  private readonly opening = new Map<string, Promise<OpenConnection>>();

  async get(file: string): Promise<Db | undefined> {
    const identity = fileIdentity(file);
    const cached = this.connections.get(file);
    if (cached && (identity === undefined || cached.identity === identity)) return cached.db;
    if (cached) {
      cached.db?.close();
      this.connections.delete(file);
    }
    let opening = this.opening.get(file);
    if (!opening) {
      opening = openReadOnly(file).then(db => ({ identity, db }));
      this.opening.set(file, opening);
    }
    const opened = await opening;
    this.opening.delete(file);
    const current = this.connections.get(file);
    if (current && (identity === undefined || current.identity === identity)) return current.db;
    current?.db?.close();
    this.connections.set(file, opened);
    return opened.db;
  }

  async close(): Promise<void> {
    const opening = [...this.opening.values()];
    this.opening.clear();
    for (const { db } of this.connections.values()) db?.close();
    this.connections.clear();
    for (const { db } of await Promise.all(opening)) db?.close();
  }
}

async function sessionsFrom(history: Db | undefined, limit: number, after: string): Promise<string[]> {
  if (!history) return [];
  try {
    return objects(history.prepare(`select distinct thread_id from thread_items
      where thread_id > ? order by thread_id limit ?`).all(after, limit))
      .map(row => String(row.thread_id));
  } catch { return []; }
}

/** Codex 0.155 threads the SQLite store knows, by stable thread identity. Search
 * uses this to discover threads that have no rollout file to glob. */
export async function codexThreadSessions(limit = 5_000, after = ""): Promise<string[]> {
  const connections = new ReadOnlyConnections();
  try { return await sessionsFrom(await connections.get(historyFile()), limit, after); }
  finally { await connections.close(); }
}

async function turnSettledFrom(history: Db | undefined, session: string, turn: string | null): Promise<boolean | undefined> {
  if (!history || !turn) return undefined;
  try {
    const row = object(history.prepare("select status from thread_turns where thread_id = ? and turn_id = ?").get(session, turn));
    return typeof row.status === "string" ? row.status !== "inProgress" : undefined;
  } catch { return undefined; }
}

/** The materialized row retains its original turn, independently of whichever
 * turn happens to be active when search catches up. */
export async function codexTurnSettled(session: string, turn: string | null): Promise<boolean | undefined> {
  const connections = new ReadOnlyConnections();
  try { return await turnSettledFrom(await connections.get(historyFile()), session, turn); }
  finally { await connections.close(); }
}

/** One request's view of Codex's SQLite stores. Reusing the connections is what
 * keeps discovery of hundreds of threads from paying an open/close per item. */
export interface CodexThreadStore {
  sessions(limit?: number, after?: string): Promise<string[]>;
  turnSettled(session: string, turn: string | null): Promise<boolean | undefined>;
  materialize(session: string, deadline?: number, maxItems?: number): Promise<string | undefined>;
  close(): Promise<void>;
}

export function openCodexThreadStore(): CodexThreadStore {
  const connections = new ReadOnlyConnections();
  return {
    sessions: async (limit = 5_000, after = "") => sessionsFrom(await connections.get(historyFile()), limit, after),
    turnSettled: async (session, turn) => turnSettledFrom(await connections.get(historyFile()), session, turn),
    materialize: (session, deadline = Infinity, maxItems = Infinity) => runMaterialization(session, deadline, maxItems, connections),
    close: () => connections.close(),
  };
}

type Cursor = Pick<Emitted, "count" | "lastOrdinal" | "maxUpdated" | "turnSignature">;
interface CachedProjection { database: string; files: string; cursor: Cursor }
const projections = new Map<string, CachedProjection>();

// Include WAL writes and file replacement. A connection's PRAGMA data_version
// cannot be compared with the next stream tick's newly opened connection.
function stamp(file: string, acrossRename = false): string {
  const info = statSync(file, { bigint: true, throwIfNoEntry: false });
  return info ? [info.dev, info.ino, info.size, info.mtimeNs, acrossRename ? "" : info.ctimeNs].join(":") : "-";
}

function databaseStamp(): string {
  const file = historyFile();
  return [file, stamp(file), stamp(file + "-wal")].join("|");
}

function projectionStamp(file: string): string {
  return stamp(file) + "|" + stamp(file + ".state.json");
}

function remember(file: string, database: string, { count, lastOrdinal, maxUpdated, turnSignature }: Cursor): void {
  projections.delete(file);
  projections.set(file, { database, files: projectionStamp(file), cursor: { count, lastOrdinal, maxUpdated, turnSignature } });
  if (projections.size > 256) projections.delete(projections.keys().next().value!);
}

function summaryFor(history: Db, session: string): Json {
  return object(history.prepare("select count(*) as n, max(rollout_ordinal) as last, max(updated_at_ordinal) as updated from thread_items where thread_id = ?").get(session));
}

function current(cursor: Cursor, summary: Json): boolean {
  return cursor.count === Number(summary.n) && cursor.lastOrdinal === Number(summary.last) && cursor.maxUpdated === Number(summary.updated);
}

async function readState(file: string): Promise<Emitted> {
  try { return { ...emptyState(), ...object(JSON.parse(await readFile(file, "utf8"))) }; }
  catch { return emptyState(); }
}

function emptyState(): Emitted {
  return { lastOrdinal: -1, maxUpdated: -1, count: 0, done: {} };
}

/** A working pane whose projection cursor stopped at an unfinished turn can
 * keep accepting input even though none of it will be readable again. */
export async function threadHealth(session: string, agentStatus: unknown): Promise<{ stalled: boolean; since?: string }> {
  if (!sessionId.safeParse(session).success || !["working", "blocked", "waiting"].includes(String(agentStatus))) return { stalled: false };
  const file = materializedPath(session), stateFile = file + ".state.json";
  const info = await stat(stateFile).catch(() => undefined);
  if (!info || Date.now() - info.mtimeMs < STALLED_AFTER_MS) return { stalled: false };
  const history = await openReadOnly(historyFile());
  if (!history) return { stalled: false };
  try {
    const cached = projections.get(file);
    const files = projectionStamp(file);
    // The store may have advanced just before the materializer catches up.
    if (!cached || cached.files !== files || cached.database !== databaseStamp()) {
      const cursor = cached && cached.files === files ? cached.cursor : await readState(stateFile);
      if (!current(cursor, summaryFor(history, session))) return { stalled: false };
    }
    const turn = object(history.prepare("select status, rollout_end_ordinal from thread_turns where thread_id = ? order by rollout_ordinal desc limit 1").get(session));
    if (turn.status !== "inProgress" || turn.rollout_end_ordinal !== null) return { stalled: false };
    return { stalled: true, since: new Date(info.mtimeMs).toISOString() };
  } catch { return { stalled: false }; } finally { history.close(); }
}

const materializations = new Map<string, { work: Promise<string | undefined>; bounded: boolean }>();

/** The thread store accumulates agent-message deltas in place. Only text
 * from the newest unfinished message is public; reasoning is never read out. */
function pendingMessage(history: Db, session: string): { id: string; turnStartedAt: string; text: string } | undefined {
  const turn = object(history.prepare("select turn_id, status, started_at from thread_turns where thread_id = ? order by rollout_ordinal desc limit 1").get(session));
  if (turn.status !== "inProgress") return undefined;
  // Queued steering can be appended while the current reply is still growing.
  // It does not finish that reply or make its partial text safe to persist.
  const row = object(history.prepare(`select item_json from thread_items where thread_id = ? and turn_id = ?
    and not (item_type = 'userMessage' and case when json_valid(item_json)
      then coalesce(json_extract(item_json, '$.status'), '') else '' end = 'queued')
    order by rollout_ordinal desc limit 1`).get(session, turn.turn_id));
  let item: Json;
  try { item = object(JSON.parse(String(row.item_json))); } catch { return undefined; }
  if (item.type !== "agentMessage" || finished(item) || item.delivery === "async") return undefined;
  const started = Number(turn.started_at);
  if (!Number.isFinite(started) || started <= 0) return undefined;
  return { id: String(item.id), turnStartedAt: new Date(started > 1e12 ? started : started * 1000).toISOString(),
    text: typeof item.text === "string" ? item.text.slice(0, 32_768) : "" };
}

export async function codexThreadPreview(session: string): Promise<{ turnStartedAt: string; text: string } | undefined> {
  if (!sessionId.safeParse(session).success) return undefined;
  const history = await openReadOnly(path.join(codexHome(), "thread_history_1.sqlite"));
  if (!history) return undefined;
  try {
    const pending = pendingMessage(history, session);
    return pending?.text ? { turnStartedAt: pending.turnStartedAt, text: pending.text } : undefined;
  } catch { return undefined; } finally { history.close(); }
}

async function runMaterialization(session: string, deadline: number, maxItems: number, shared?: ReadOnlyConnections): Promise<string | undefined> {
  if (!sessionId.safeParse(session).success) return undefined;
  const key = materializedPath(session);
  const pending = materializations.get(key);
  const bounded = deadline !== Infinity || maxItems !== Infinity;
  if (pending) {
    if (bounded || !pending.bounded) return pending.work;
    // An interactive opening racing a bounded search needs the finished file.
    await pending.work;
    return runMaterialization(session, deadline, maxItems, shared);
  }
  const connections = shared ?? new ReadOnlyConnections();
  const work = materializeThread(session, deadline, maxItems, connections)
    .finally(() => shared ? undefined : connections.close());
  materializations.set(key, { work, bounded });
  try { return await work; } finally { materializations.delete(key); }
}

/** Bring the materialized file up to date with the store. Returns the file
 * when the thread exists there, undefined otherwise. Safe to call often:
 * an unchanged store needs only file stamps. */
export async function materializeCodexThread(session: string, deadline = Infinity, maxItems = Infinity): Promise<string | undefined> {
  return runMaterialization(session, deadline, maxItems);
}

// A shared search store may serve concurrent requests. Each projection
// needs its own read transaction, including across awaited batch writes.
const snapshots = new WeakSet<Db>();

async function materializeThread(session: string, deadline: number, maxItems: number, connections: ReadOnlyConnections): Promise<string | undefined> {
  if (!sessionId.safeParse(session).success) return undefined;
  const file = materializedPath(session), stateFile = file + ".state.json";
  let snapshot: Db | undefined, separate: Db | undefined;
  try {
    const database = databaseStamp();
    const cached = projections.get(file);
    const cursor = cached && cached.files === projectionStamp(file) ? cached.cursor : undefined;
    if (cursor && cached?.database === database) return file;
    const shared = await connections.get(historyFile());
    if (!shared) return undefined;
    if (snapshots.has(shared)) {
      separate = await openReadOnly(historyFile());
      if (!separate) return undefined;
    }
    const history = separate ?? shared;
    history.exec("BEGIN");
    snapshot = history;
    snapshots.add(history);
    const summary = summaryFor(history, session);
    if (!Number(summary.n)) return undefined;
    let turn: Json = {};
    try { turn = object(history.prepare("select turn_id, status from thread_turns where thread_id = ? order by rollout_ordinal desc limit 1").get(session)); } catch { /* legacy store without turn metadata */ }
    const turnSignature = JSON.stringify(turn);
    if (cursor && current(cursor, summary) && cursor.turnSignature === turnSignature) {
      remember(file, database, cursor);
      return file;
    }
    projections.delete(file);
    await mkdir(materializedRoot(), { recursive: true, mode: 0o700 });
    let state = await readState(stateFile);
    const liveSize = await stat(file).then(info => info.size, () => -1);
    // Never append to an uncheckpointed live file. Cold opens and upgrades
    // share a private, resumable build until the entire projection is ready.
    const liveBytes = checkpointBytes(state);
    let building = liveBytes === undefined || liveSize < liveBytes || !!state.upgrading;
    if (building) {
      if (state.count && !state.upgrading) await atomic(stateFile, JSON.stringify({ ...state, upgrading: true }));
      const temporary = file + ".building";
      state = await readState(temporary + ".state.json");
      const bytes = checkpointBytes(state);
      const size = await stat(temporary).then(info => info.size, () => -1);
      // A rename changes ctime. Check the file identity, size and mtime
      // recorded before publication to finish a crash between the renames.
      if (bytes !== undefined && size < 0 && state.forwardDone && state.updateTarget === undefined
          && liveSize === bytes && state.projection === stamp(file, true)) {
        await rename(temporary + ".state.json", stateFile);
        building = false;
      } else if (bytes === undefined || size < bytes) {
        state = emptyState();
        await rm(temporary + ".state.json", { force: true });
        await rm(temporary, { force: true });
      } else if (size > bytes) await truncate(temporary, bytes);
    } else if (liveBytes !== undefined && liveSize > liveBytes) {
      await truncate(file, liveBytes);
    }
    const outputFile = building ? file + ".building" : file;
    const progressFile = outputFile + ".state.json";
    state.version = 2;
    const fresh = state.count === 0 && state.scanOrdinal === undefined && !state.bytes;
    if (Number(summary.last) > (state.scanOrdinal ?? -1)) state.forwardDone = false;
    if (!building && !Object.keys(state.deferred ?? {}).length && state.forwardDone && state.updateTarget === undefined
        && current(state, summary) && state.turnSignature === turnSignature) {
      remember(file, database, state);
      return file;
    }
    let pending: ReturnType<typeof pendingMessage>;
    try { pending = pendingMessage(history, session); } catch { /* legacy store without item turn identities */ }
    state.deferred ??= {};
    const columns = new Set(objects(history.prepare("PRAGMA table_info(thread_items)").all()).map(row => String(row.name)));
    const stamps = new Map<string, number>();
    let buffered = 0, written = 0;
    const lines: string[] = [];
    const push = (line: string) => {
      buffered += Buffer.byteLength(line) + 1;
      lines.push(line);
    };
    const checkpoint = async () => {
      state.bytes = (await stat(outputFile)).size;
      state.bytesFor = progressMark(state);
      await atomic(progressFile, JSON.stringify(state));
      written = 0;
    };
    const flush = async () => {
      if (!lines.length) return;
      const handle = await open(outputFile, "a", 0o600);
      try { await handle.appendFile(lines.join("\n") + "\n"); } finally { await handle.close(); }
      written += buffered;
      buffered = 0;
      lines.length = 0;
      // Keep the emission map out of the per-page write path.
      if (written >= Math.max(8_388_608, state.bytes ?? 0)) await checkpoint();
    };
    if (fresh) {
      // The forward pass already visits all historical items. Only changes
      // beyond this watermark need a separate update pass on later calls.
      state.maxUpdated = Number(summary.updated);
      const meta = await threadMeta(session, connections);
      push(JSON.stringify({ type: "session_meta", payload: { id: session, ...(meta.cwd ? { cwd: meta.cwd } : {}),
        source: meta.spawn ? { subagent: { thread_spawn: meta.spawn } } : "codex-thread-store" } }));
      if (meta.model) push(JSON.stringify({ type: "turn_context", payload: { model: meta.model } }));
    }
    const emit = (row: Json): void => {
      if (typeof row.turn_id === "string" && !stamps.has(String(row.turn_id))) {
        let turn: Json = {};
        try { turn = object(history.prepare("select started_at from thread_turns where thread_id = ? and turn_id = ?").get(session, row.turn_id)); } catch { /* unavailable in legacy stores */ }
        if (stamps.size >= 128) stamps.clear();
        stamps.set(String(row.turn_id), epochMs(turn.started_at) ?? 0);
      }
      let item: Json; try { item = object(JSON.parse(String(row.item_json))); } catch { return; }
      const id = String(item.id ?? `ordinal-${row.rollout_ordinal}`), emitted = state.done[id];
      if (item.type === "agentMessage" && id === pending?.id) { state.deferred![id] = String(row.item_id); return; }
      delete state.deferred![id];
      const calls = callRows(item), output = outputRow(item);
      // Preserve only queue state actually recorded by the harness. The
      // append-only transcript pairs the queued user row with a content-free
      // consumption marker when that same item leaves the queue.
      if (emitted === "queued" && item.type === "userMessage" && item.status !== "queued") {
        push(JSON.stringify({ type: "phren_queue_consumed", key: queueKey(session, id), phrenTurnId: row.turn_id }));
        state.done[id] = "done";
        return;
      }
      if (!emitted) {
        if (calls) { for (const call of calls) push(JSON.stringify(call)); state.done[id] = "call"; }
        else if (subAgentRow(item)) {
          // A child Codex agent (spawn, interaction, completion) rides along
          // as the event the rollout carried before 0.155, so the child
          // agent tree keeps finding native subagents.
          push(JSON.stringify(subAgentRow(item)));
          state.done[id] = "done"; return;
        }
        else if (messageRow(item)) {
          const at = rowTime(row, item, stamps);
          const message = { ...messageRow(item)!, phrenTurnId: row.turn_id, ...(at ? { timestamp: at } : {}) };
          const queued = item.type === "userMessage" && item.status === "queued";
          push(JSON.stringify(queued ? { ...message, phrenQueued: true, phrenQueueKey: queueKey(session, id) } : message));
          // A question the agent asked (delivered async) rides along as the
          // same event the rollout would carry, so the pending scan sees it.
          const asked = questionEvent(item);
          if (asked) push(JSON.stringify(asked));
          state.done[id] = queued ? "queued" : "done"; return;
        }
        else if (isQueuedQuestionItem(item)) {
          // The queued follow-up question reads in the transcript as the
          // asking sentence; the Hook answers it from the store, not by
          // quoting a reply, so no async event rides along here.
          const title = questionTitle(objects(item.questions));
          if (title) push(JSON.stringify({ type: "response_item", phrenTurnId: row.turn_id, timestamp: rowTime(row, item, stamps), payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: title }] } }));
          state.done[id] = "done"; return;
        }
        else return;
      }
      if (state.done[id] === "call" && output) { push(JSON.stringify(output)); state.done[id] = "done"; }
    };
    let processed = 0;
    // Skipped streaming replies are retried independently of forward progress,
    // including completion signalled only in thread_turns (no item update).
    for (const [id, item] of Object.entries(state.deferred)) {
      if (processed >= Math.min(16, maxItems) || Date.now() >= deadline) break;
      processed++;
      const row = itemById(history, session, columns, item);
      if (row) emit(row); else delete state.deferred[id];
      if (buffered >= BATCH_BYTES) await flush();
    }
    // Freeze each update pass at its own high watermark. Ongoing writes start
    // another pass afterward. Only revisit items the forward pass already
    // covered, so new messages cannot jump ahead of an unfinished scan.
    if (state.updateTarget === undefined && Number(summary.updated) > state.maxUpdated) state.updateTarget = Number(summary.updated);
    const updateLimit = maxItems === Infinity ? Infinity : Math.min(maxItems, processed + 32);
    while (state.updateTarget !== undefined && processed < updateLimit && Date.now() < deadline) {
      const rows = itemRows(history, session, columns, state, true);
      if (!rows.length) {
        state.maxUpdated = state.updateTarget;
        delete state.updateTarget; delete state.updateAt; delete state.updateOrdinal; delete state.updateItem;
        break;
      }
      for (const row of rows) {
        if (processed >= updateLimit || Date.now() >= deadline) break;
        processed++;
        emit(row);
        state.updateAt = Number(row.updated_at_ordinal); state.updateOrdinal = Number(row.rollout_ordinal); state.updateItem = String(row.item_id);
        if (buffered >= BATCH_BYTES) await flush();
      }
    }
    while (processed < maxItems && Date.now() < deadline) {
      const rows = itemRows(history, session, columns, state, false);
      if (!rows.length) { state.forwardDone = true; state.count = Number(summary.n); state.lastOrdinal = Number(summary.last); break; }
      state.forwardDone = false;
      for (const row of rows) {
        if (processed >= maxItems || Date.now() >= deadline) break;
        processed++;
        emit(row);
        state.scanOrdinal = Number(row.rollout_ordinal); state.scanItem = String(row.item_id);
        if (buffered >= BATCH_BYTES) await flush();
      }
    }
    state.turnSignature = turnSignature;
    await flush();
    const complete = state.forwardDone && state.updateTarget === undefined;
    if (building && complete) state.projection = stamp(outputFile, true);
    await checkpoint();
    if (building) {
      if (!complete) return undefined;
      await rename(outputFile, file);
      await rename(progressFile, stateFile);
    }
    if (complete && current(state, summary) && Object.keys(state.deferred).every(id => id === pending?.id)) {
      remember(file, database, state);
    }
    return file;
  } catch { return undefined; }
  finally {
    if (snapshot) snapshots.delete(snapshot);
    try { snapshot?.exec("ROLLBACK"); } finally { separate?.close(); }
  }
}

/** The thread's items in order, with when each was created where the store records it (`created_at_ms`, absent
 * from some stores) and its turn. */
function itemProjection(columns: Set<string>): { fields: string; key: string } {
  const key = columns.has("item_id") ? "item_id" : "CAST(rollout_ordinal AS TEXT)";
  return { key, fields: `rollout_ordinal, ${key} AS item_id, item_type, item_json, updated_at_ordinal,
    ${columns.has("turn_id") ? "turn_id" : "NULL AS turn_id"}, ${columns.has("created_at_ms") ? "created_at_ms" : "NULL AS created_at_ms"}` };
}

function itemRows(history: Db, session: string, columns: Set<string>, state: Emitted, updates: boolean): Json[] {
  const { key, fields } = itemProjection(columns);
  const query = history.prepare(updates
    ? `SELECT ${fields} FROM thread_items WHERE thread_id = ? AND updated_at_ordinal > ? AND updated_at_ordinal <= ?
        AND (rollout_ordinal, ${key}) <= (?, ?)
        AND (updated_at_ordinal, rollout_ordinal, ${key}) > (?, ?, ?)
        ORDER BY updated_at_ordinal, rollout_ordinal, ${key} LIMIT 128`
    : `SELECT ${fields} FROM thread_items WHERE thread_id = ? AND (rollout_ordinal, ${key}) > (?, ?)
        ORDER BY rollout_ordinal, ${key} LIMIT 128`);
  const args = updates
    ? [session, state.maxUpdated, state.updateTarget, state.scanOrdinal ?? -1, state.scanItem ?? "", state.updateAt ?? -1, state.updateOrdinal ?? -1, state.updateItem ?? ""]
    : [session, state.scanOrdinal ?? -1, state.scanItem ?? ""];
  // One large item can span a batch. Release the SQLite cursor before
  // awaiting disk writes. Older node:sqlite has only the row-limited all().
  if (!query.iterate) return objects(query.all(...args));
  const rows: Json[] = [];
  let bytes = 0;
  for (const value of query.iterate(...args)) {
    const row = object(value);
    rows.push(row);
    bytes += Buffer.byteLength(String(row.item_json));
    if (bytes >= BATCH_BYTES) break;
  }
  return rows;
}

function itemById(history: Db, session: string, columns: Set<string>, item: string): Json | undefined {
  const { key, fields } = itemProjection(columns);
  const row = history.prepare(`SELECT ${fields} FROM thread_items WHERE thread_id = ? AND ${key} = ? LIMIT 1`).get(session, item);
  return row ? object(row) : undefined;
}

/** Seconds or milliseconds since the epoch, as milliseconds; undefined for anything else. */
function epochMs(value: unknown): number | undefined {
  const number = Number(value);
  if (value === null || value === undefined || !Number.isFinite(number) || number <= 0) return undefined;
  return number > 1e12 ? number : number * 1000;
}

/**
 * A materialized row's `timestamp`, as a rollout row carries one: when its item was created. The Hook settles a
 * phone message only from rows stamped after it was typed, so an older identical message (an earlier "yes") is
 * never taken for a new one. A user row the store keeps no creation time for has no stamp: its turn's start
 * would be older than a steer typed during the turn, which the scan would then drop; unstamped, its position
 * after the message's cursor decides, as before. An assistant row falls back to its turn's start.
 */
function rowTime(row: Json, item: Json, turns: Map<string, number>): string | undefined {
  const at = epochMs(row.created_at_ms) ?? (item.type === "userMessage" || row.turn_id === undefined ? undefined : turns.get(String(row.turn_id)));
  return at ? new Date(at).toISOString() : undefined;
}

/** Codex 0.155 stores a child agent's lifecycle as `subAgentActivity` items
 * with camelCase fields; the rollout shape the child tree parses is the
 * `SubAgentActivity` event with snake_case fields. */
function subAgentRow(item: Json): Json | undefined {
  if (item.type !== "subAgentActivity") return undefined;
  const kind = String(item.kind ?? ""), child = String(item.agentThreadId ?? item.agent_thread_id ?? "");
  if (!child) return undefined;
  return { type: "event_msg", payload: { type: "item_completed", item: {
    type: "SubAgentActivity", id: String(item.id ?? ""), kind,
    agent_thread_id: child, agent_path: String(item.agentPath ?? item.agent_path ?? ""),
  } } };
}

async function threadMeta(session: string, connections: ReadOnlyConnections): Promise<{ model?: string; cwd?: string; spawn?: Json }> {
  const db = await connections.get(path.join(codexHome(), "state_5.sqlite"));
  if (!db) return {};
  try {
    const row = object(db.prepare("select model, cwd from threads where id = ?").get(session));
    let spawn: Json | undefined;
    try {
      // Older stores have no `source` column; a child thread's names its parent there.
      const source = object(db.prepare("select source from threads where id = ?").get(session)).source;
      if (typeof source === "string" && source.startsWith("{")) {
        const parsed = object(object(JSON.parse(source)).subagent).thread_spawn;
        if (parsed && typeof parsed === "object" && Object.keys(parsed).length) spawn = parsed as Json;
      }
    } catch { /* no source column or plain text */ }
    return { ...(typeof row.model === "string" && row.model ? { model: row.model } : {}), ...(typeof row.cwd === "string" && row.cwd ? { cwd: row.cwd } : {}), ...(spawn ? { spawn } : {}) };
  } catch { return {}; }
}

function finished(item: Json): boolean { return ["completed", "failed", "declined", "error"].includes(String(item.status)) || item.exitCode !== undefined && item.exitCode !== null; }

function queueKey(session: string, id: string): string {
  return createHash("sha256").update(`${session}\0${id}`).digest("hex");
}

/** A message row, for the two message kinds. */
function messageRow(item: Json): Json | undefined {
  if (item.type === "userMessage") {
    const text = objects(item.content).filter(b => b.type === "text" && typeof b.text === "string").map(b => String(b.text)).join("\n");
    return text ? { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } } : undefined;
  }
  if (item.type === "agentMessage" && typeof item.text === "string" && item.text) {
    return { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: item.text }] } };
  }
  return undefined;
}

/** Codex 0.155 asks through an agent message with `questions` attached. */
function questionEvent(item: Json): Json | undefined {
  if (item.type !== "agentMessage" || item.delivery !== "async" || !Array.isArray(item.questions) || !item.questions.length) return undefined;
  return { type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id: String(item.id ?? ""),
    content: [{ type: "Text", text: String(item.text ?? "") }], delivery: "async", questions: objects(item.questions).slice(0, 8) } } };
}

/** Codex 0.155 records a queued follow-up question as its own thread item
 * (`question` or `requestUserInput`), not as a delivered async agent message.
 * It sits under the terminal's "Queued follow-up inputs" until alt+up opens
 * it, so the Hook reads its text and options straight from the store. */
const QUEUED_QUESTION_TYPES = new Set(["question", "requestUserInput"]);
function isQueuedQuestionItem(item: Json): boolean { return QUEUED_QUESTION_TYPES.has(String(item.type)); }
function questionAnswered(item: Json): boolean {
  if (item.answers !== undefined && item.answers !== null) return true;
  return ["answered", "completed", "resolved", "cancelled", "canceled", "error", "declined"].includes(String(item.status ?? ""));
}
function questionTitle(questions: Json[]): string {
  return questions.map(raw => {
    const q = object(raw);
    const text = [q.question, q.title].find(v => typeof v === "string" && v.trim());
    return typeof text === "string" ? text.trim() : "";
  }).filter(Boolean).join("\n\n").slice(0, 4_000);
}
function questionOptionLabels(questions: Json[]): string[] {
  const first = object(questions[0]);
  const raw = first.options;
  if (!Array.isArray(raw)) return [];
  return raw.map(option => {
    if (typeof option === "string") return option.trim();
    const label = object(option).label;
    return typeof label === "string" ? label.trim() : "";
  }).filter(Boolean).slice(0, 12);
}
/** The pending queued question as the pane's choice shape: the asking
 * sentence and one numbered option per choice (Codex answers with number
 * keys once alt+up has opened the queue). Undefined when nothing answerable
 * remains. */
export async function queuedQuestion(session: string): Promise<{ title: string; options: { label: string; key: string }[] } | undefined> {
  if (!sessionId.safeParse(session).success) return undefined;
  const db = await openReadOnly(path.join(codexHome(), "thread_history_1.sqlite"));
  if (!db) return undefined;
  try {
    const rows = objects(db.prepare(
      "select item_json from thread_items where thread_id = ? and item_type in ('question', 'requestUserInput') order by rollout_ordinal desc limit 32"
    ).all(session));
    for (const row of rows) {
      let item: Json;
      try { item = object(JSON.parse(String(row.item_json))); } catch { continue; }
      if (questionAnswered(item)) continue;
      const questions = objects(item.questions);
      const title = questionTitle(questions);
      if (!title) continue;
      const labels = questionOptionLabels(questions);
      return { title, options: labels.map((label, index) => ({ label, key: String(index + 1) })) };
    }
    return undefined;
  } catch { return undefined; } finally { db.close(); }
}

/** Codex 0.155 code mode stores a generic tool call whose input is JavaScript;
 * whichever key holds it, the Hook projects the source in the rollout reader. */
function codeModeInput(item: Json): unknown | undefined {
  for (const key of ["input", "code", "script"]) {
    const value = item[key];
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && ["code", "source", "script"].some(k => typeof object(value)[k] === "string")) return value;
  }
  return undefined;
}

/** The call row(s) an item starts with; tool inputs, not reasoning. */
function callRows(item: Json): Json[] | undefined {
  const id = String(item.id ?? "");
  switch (item.type) {
    case "commandExecution":
      return [{ type: "response_item", payload: { type: "function_call", name: "shell", call_id: id, arguments: JSON.stringify({ command: String(item.command ?? "").slice(0, 4000), ...(typeof item.cwd === "string" ? { workdir: item.cwd } : {}) }) } }];
    case "fileChange":
      return [{ type: "response_item", payload: { type: "function_call", name: "apply_patch", call_id: id, arguments: JSON.stringify({ files: objects(item.changes).slice(0, 50).map(c => ({ path: String(c.path ?? ""), kind: String(object(c.kind).type ?? c.kind ?? "") })) }) } }];
    case "mcpToolCall":
      return [{ type: "response_item", payload: { type: "function_call", name: `mcp__${String(item.server ?? "mcp")}__${String(item.tool ?? "tool")}`, call_id: id, arguments: JSON.stringify(object(item.arguments)) } }];
    case "webSearch":
      return [{ type: "response_item", payload: { type: "function_call", name: "web_search", call_id: id, arguments: JSON.stringify({ query: String(item.query ?? "").slice(0, 2000) }) } }];
    default: {
      const input = codeModeInput(item);
      if (input === undefined) return undefined;
      return [{ type: "response_item", payload: { type: "custom_tool_call", name: String(item.name ?? item.tool ?? "exec"), call_id: id, input } }];
    }
  }
}

/** The output row once the item finished. */
function outputRow(item: Json): Json | undefined {
  if (!finished(item)) return undefined;
  const id = String(item.id ?? "");
  switch (item.type) {
    case "commandExecution": {
      const text = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput.slice(-OUTPUT_TAIL) : "";
      const status = typeof item.exitCode === "number" ? `[exit ${item.exitCode}]` : `[${String(item.status)}]`;
      return { type: "response_item", payload: { type: "function_call_output", call_id: id, output: `${text}${text && !text.endsWith("\n") ? "\n" : ""}${status}` } };
    }
    case "fileChange": {
      const changes = objects(item.changes).slice(0, 50);
      const kind = (c: Json) => { const t = String(object(c.kind).type ?? c.kind ?? "update"); return t === "add" ? "A" : t === "delete" ? "D" : "M"; };
      const files = changes.map(c => ({ path: String(c.path ?? ""), status: kind(c), ...(typeof c.diff === "string" ? { patch: c.diff.slice(0, 200_000) } : {}) }));
      const output = changes.length ? `${changes.length} file(s) changed\n${files.map(f => f.path).join("\n")}` : "0 file(s) changed";
      return { type: "response_item", payload: { type: "function_call_output", call_id: id, output }, ...(files.length ? { phren_changes: { [id]: files } } : {}) };
    }
    case "mcpToolCall": {
      const parts = objects(object(item.result).content).filter(b => b.type === "text" && typeof b.text === "string").map(b => String(b.text));
      const output = parts.length ? parts.join("\n").slice(-OUTPUT_TAIL) : typeof item.error === "string" ? item.error.slice(0, 2000) : String(item.status);
      return { type: "response_item", payload: { type: "function_call_output", call_id: id, output } };
    }
    case "webSearch": {
      const results = objects(item.results).slice(0, 10).map(r => [r.title, r.snippet].filter(v => typeof v === "string" && v).join(": ")).join("\n");
      return { type: "response_item", payload: { type: "function_call_output", call_id: id, output: results || "searched" } };
    }
    default: {
      if (codeModeInput(item) === undefined) return undefined;
      const text = [item.aggregatedOutput, item.output, item.result].find(v => typeof v === "string" && v) as string | undefined;
      return { type: "response_item", payload: { type: "custom_tool_call_output", call_id: id, output: (text ?? String(item.status ?? "completed")).slice(-OUTPUT_TAIL) } };
    }
  }
}
