import { createHash } from "node:crypto";
import { readFileSync, statSync, type BigIntStats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { z } from "zod";
import { materializedPath } from "./codex-threads.js";
import { logger } from "../logger.js";
import { promptScope } from "./prompt-once.js";
import { normalizedPromptEntryId } from "./prompt-identity.js";
import { atomicInPrivateDir, BridgeError, object, objects, provider, sessionId, type Json, type Provider, type Target } from "./protocol.js";
import { claudePromptIdentity } from "./transcript-claude.js";
import { withTranscriptIndex } from "./transcript-index.js";
import { targetTranscriptPath, transcriptPath, unwrapPastedContent } from "./transcripts.js";

/** A delivery the agent's turn ended without: the reason the phone shows. */
export const TURN_ENDED_WITHOUT_IT = "The agent finished its turn without taking the message.";

/** Reasons that say only that the Hook could not check. The message may have arrived, so a sender hears
 * "uncertain" for them, never "failed". */
export const UNVERIFIED = {
  inputBox: "The full message cannot be verified in the input box; check the terminal.",
  notIdle: "The agent is not idle or done; observation stopped.",
  held: "The agent has a held approval, question or terminal prompt; observation stopped.",
  needsInput: "The agent needs input or its status is unknown; observation stopped.",
  terminal: "The terminal or conversation could not be verified; observation stopped.",
} as const;
const unverifiedReasons: ReadonlySet<string> = new Set(Object.values(UNVERIFIED));
export const unverifiedReason = (reason: string | undefined): boolean => reason !== undefined && unverifiedReasons.has(reason);
/** A turn is taken apart into at most this many messages typed into one input box. */
const JOINED_MAX_PARTS = 8;
const PROMPT_FLUSH_MS = 2_000;

export type DeliveryOutcome = "delivered" | "pending";
/** What a phone message is known to have become. `queued`: typed into the
 * pane and held by the agent until its turn ends. `failed` carries a reason
 * and may still turn `delivered` if the agent takes it late. */
export type DeliveryState = "queued" | "delivered" | "failed";
/** A transcript row carrying a message's words: its byte offset, and whether the agent fires UserPromptSubmit for it (a user row does; a mid-turn queue removal does not). */
/** A transcript row with a message's words: its byte offset, whether it is a user row, when it was stamped, and
 * the row's own id where the harness writes one (Claude's `uuid`). */
export interface TranscriptEntry { offset: number; hook: boolean; at?: number; uuid?: string; promptEntryId?: string; digest?: string;
  /** The row the conversation stream shows for this one, when that is another (a Codex rollout's user item). */
  shown?: number }
export type TrackedState = DeliveryState | "unknown";
/** The transcript row a delivered message landed as: the line the conversation stream numbers it by (`Entry.line`,
 * 0-based) and, for Claude, the row's `uuid`. A phone matches its pending send to that row, not to its text. */
export interface LandedRow { line: number; uuid?: string }
export interface DeliveryStatus { state: TrackedState; reason?: string; session?: string; landed?: LandedRow }

/** A message is kept this long, by its id, so a late status or a retry still
 * finds it: a busy Codex turn can run far past the old ten minutes. */
export const DELIVERY_RETENTION_MS = 24 * 3_600_000;
/** An agent that ended its turn after the message was typed and then stayed
 * idle this long without taking it has dropped it. */
export const DELIVERY_GIVE_UP_MS = 30_000;
const MAX_RECORDS = 512;
/** How often a message still held by a working agent is looked for in its transcript. */
const LANDED_CHECK_MS = 3_000;
/** The transcript scan starts this long before a message was typed (clock skew), so entries up to this far back may belong to an earlier message. */
const ENTRY_SLACK_MS = 5_000;
/** A transcript is read from its last this many bytes: older rows are out of sight. */
const TRANSCRIPT_TAIL_BYTES = 524_288;
/** A Claude transcript is also read from where each of the newest open messages was typed, this many bytes on: one
 * picture's row, or a busy turn's output, can push the rows that show it was taken out of the tail. */
const CLAUDE_SCAN_BYTES = 8_388_608;
const CLAUDE_SCAN_MESSAGES = 4;
/** Claude writes a submitted row after its hooks return; a message its hook settled claims only a row stamped within this long of that. */
const HOOK_ROW_MS = 30_000;
/** How long after a phone message settled its row's line is still looked for. */
const LOCATE_FOR_MS = 5 * 60_000;
/** Typed text holds its pane (nothing more is typed there) at most this long when the pane sends no
 * UserPromptSubmit or Stop to settle it: a message such an agent took or dropped never settles. */
export const IN_FLIGHT_MS = 45_000;

/** What the agent hands its UserPromptSubmit hook is the terminal's pasted
 * form of what Phren typed; compare the words, not the wrapping. Claude Code
 * also takes each attached picture's path line out of the text and puts an
 * "[Image #N]" label at the front, so neither side keeps picture paths or
 * labels. */
export function promptKey(text: string): string {
  return unwrapPastedContent(text).split("\n").filter(line => !PICTURE_PATH_LINE.test(line)).join("\n")
    .replace(/\[Image #\d+\]/g, " ").replace(/\s+/g, " ").trim();
}
const PICTURE_PATH_LINE = /^\s*\/.*\.(?:png|jpe?g|gif|webp)\s*$/i;
// A picture-only send has no words. Keep the exact input in its hash so two
// different files cannot claim each other's receipt or match a blank callback.
const exactHash = (text: string) => createHash("sha256").update(text).digest("hex");
export const promptHash = (text: string) => exactHash(promptKey(text) || text);
/** A submitted prompt is searched for held messages joined into it over at most this many of its lines. */
const JOINED_MAX_LINES = 64;
/** Of the open messages in a pane, at most this many are matched against a joined prompt's lines. */
const JOINED_MAX_OPEN = 32;
/** The line runs hashed for one joined prompt come to at most this many characters. */
const JOINED_MAX_CHARS = 1_048_576;

const recordSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(), hash: z.string().regex(/^[0-9a-f]{64}$/),
  server: z.string().min(1).max(200), pane: z.string().min(1).max(200), source: provider, session: z.string().max(200),
  // Empty session only before the first conversation binds to this terminal.
  startingScope: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  terminal: z.string().max(200).optional(), sessionBound: z.literal(true).optional(), state: z.enum(["typed", "queued", "delivered", "failed"]),
  reason: z.string().max(500).optional(), at: z.number(), settledAt: z.number().optional(), stoppedAt: z.number().optional(),
  /** The transcript entry (byte offset) that settled it, so no other message claims the same one. */
  entry: z.number().optional(),
  /** Whether that entry is a user row (one its agent's UserPromptSubmit fired for), not a mid-turn queue removal. */
  entryHook: z.boolean().optional(),
  /** From a joined prompt (`settleJoined`): "part", a message settled inside it, claims no row of its own (the turn's
   * row carries other words); "turn", the joined words themselves, no message of anyone's, claims that row. */
  joined: z.enum(["part", "turn"]).optional(),
  /** Claude/Codex: the transcript's size in bytes when the message was registered. Only a row at or past it is
   * the message's own: position, not the clock, orders rows, and a row without a timestamp too. */
  cursor: z.number().int().nonnegative().optional(),
}).strict();
/** In memory only: `hookClaim`, a UserPromptSubmit came for these words before any row was readable, so the
 * row (in the callback's conversation, now the record's) may settle it when it appears, even once failed; `seenRow`, a user row a working check saw in a pane that has sent no
 * callbacks, settled at the next check if no hook claimed it meanwhile; `awaitingRow`, a message its hook settled
 * before its row was written (Codex, or a Claude phone message), which claims that row when it appears (for
 * `HOOK_ROW_MS`); `entryLate`, that claim was a Claude phone message's, made only to name its row, which a later
 * identical message's hook does not wait on (`submitted`).
 * Kept in `<file>.landed.json` beside the records, not in them, so an older Hook still reads every record: the row
 * a phone message landed as (`landed`), as `entryLine` (0-based, as the conversation stream numbers rows),
 * `entryUuid` (Claude's row id) and `entryShown`, the offset of the row the stream shows for it when that is not
 * the claimed entry (a Codex rollout's user item, written beside the event that is the turn). */
type Record = z.infer<typeof recordSchema> & { messageDigest?: string; idleSince?: number; checkedAt?: number; hookClaim?: boolean; seenRow?: number; awaitingRow?: boolean;
  entryLate?: boolean; entryLine?: number; entryUuid?: string; entryShown?: number; entryDigest?: string; promptEntryId?: string;
  /** The Claude queue enqueue occurrence this phone message was typed as, and the queue rows that
   * took it: the byte offset of each. The transcript's own queue rows carry no phone id, so the
   * binding is what gives the enqueue, its removal and its submitted turn one identity. */
  queueOffset?: number; queueAt?: number; queueKey?: string; queueEnd?: "consumed" | "returned"; queueRemoveOffset?: number; queueUserOffset?: number; queueDequeueOffset?: number };
const promptClaimKey = (record: z.infer<typeof recordSchema>): string => record.id ? `phone:${record.id}`
  : JSON.stringify([record.source, record.server, record.pane, record.session, record.hash, record.at, record.settledAt, record.joined]);
const landedFile = (file: string) => `${file}.landed.json`;
const receiptStamp = (info: BigIntStats) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
interface ReceiptVersion { file: string; stamp: string }
const landedSchema = z.object({ line: z.number().int().nonnegative().optional(), uuid: z.string().min(1).max(100).optional(),
  shown: z.number().int().nonnegative().optional(), late: z.literal(true).optional(), promptEntryId: z.string().max(256).optional() }).strict();
const queueBindingsFile = (file: string) => `${file}.queue.json`;
const queueBindingSchema = z.object({ offset: z.number().int().nonnegative().optional(), at: z.number().optional(),
  key: z.string().regex(/^[0-9a-f]{64}$/).optional(), end: z.enum(["consumed", "returned"]).optional(),
  remove: z.number().int().nonnegative().optional(), user: z.number().int().nonnegative().optional(),
  dequeue: z.number().int().nonnegative().optional() }).strict();
/** One raw Claude transcript row and the byte offset it starts at: the queue rows a phone message's
 * identity is read from. */
export interface ClaudeQueueRow { offset: number; raw: Json }
interface Waiter { resolve?: (outcome: DeliveryOutcome) => void; timer?: ReturnType<typeof setTimeout>; late?: (outcome: DeliveryOutcome) => void }

/** One message per record, bound to the pane it was typed into (server, pane,
 * agent kind), not to the conversation: a Codex thread or a Claude /clear can
 * replace the conversation while the agent still holds the typed text, and
 * the conversation that submits it is the one it reached. Records hold a hash
 * of the words, never the text, and those with a phone id are written to
 * `file` so a Hook restart keeps their state. */
export class PromptDeliveries {
  private records: Record[] = [];
  private waiters = new Map<Record, Waiter>();
  private writing: Promise<void> = Promise.resolve();
  /** Panes (server, pane, agent) that sent a UserPromptSubmit or Stop since the Hook started. */
  private hookPanes = new Set<string>();
  /** Panes whose agent took messages before the Hook restarted. Apart from `hookPanes`: a hook missed during the restart still leaves the transcript to settle by. */
  private waitingPanes = new Set<string>();
  // A locally started Claude turn has no delivery record to claim its prompt id.
  private claudeTurns = new Map<string, { id: string; hash: string }>();
  private paneKey(target: Pick<Target, "server" | "pane" | "source">) { return [target.server, target.pane, target.source].join("|"); }
  /** How long each typed message's words are, in memory only: with its hash, enough to find it inside a turn. */
  private readonly lengths = new WeakMap<Record, number>();
  private static open(record: Record) { return record.state === "typed" || record.state === "queued"; }
  /** Open, or failed with its own hook's claim still waiting for its row (a late delivery). */
  private claimable(record: Record) {
    return record.queueEnd !== "returned" && (PromptDeliveries.open(record) || (record.state === "failed" && !!record.hookClaim && !this.expiredFailure(record)));
  }
  private expiredFailure(record: Record) {
    return record.state === "failed" && (record.settledAt ?? record.at) < (record.stoppedAt ?? -Infinity);
  }

  /** The queue bindings last read from each Claude conversation, and the transcript revision they describe. */
  private queueCache = new Map<string, { signature: string; size: number; mtimeMs: number; bindings: Map<number, string> }>();

  /** Messages whose `cursor` is still being read. */
  private cursors = new Map<Record, Promise<void>>();
  /** The size of a conversation's transcript: 0 before it has one, undefined when it cannot be read. */
  private size: (record: { source: Provider; session: string }) => Promise<number | undefined>;

  /** The line (0-based) of the row at a byte offset in a conversation's transcript, when one still starts there
   * (and carries `uuid`, when given). */
  private lineOf: typeof transcriptLine;
  private receiptVersions = new WeakMap<Record, ReceiptVersion>();

  constructor(private file?: string, private now: () => number = Date.now,
    private landed: (record: { source: Provider; session: string; hash: string; at: number }) => Promise<TranscriptEntry[]> = transcriptEntries,
    size?: (record: { source: Provider; session: string }) => Promise<number | undefined>,
    lineOf?: (record: { source: Provider; session: string }, offset: number, uuid?: string) => Promise<number | undefined>) {
    // Custom Claude readers without a size report offsets relative to the start of their supplied rows.
    this.size = size ?? (landed === transcriptEntries ? transcriptSize : async record => record.source === "claude" ? 0 : undefined);
    this.lineOf = lineOf ?? (landed === transcriptEntries ? transcriptLine : async () => undefined);
    if (!file) return;
    try {
      const saved = object(JSON.parse(readFileSync(file, "utf8"))), claims = object(saved.promptClaims), digests = object(saved.rowDigests);
      const messages = object(saved.messageDigests);
      for (const row of objects(saved.records)) {
        const parsed = recordSchema.safeParse(row);
        if (!parsed.success || (!parsed.data.session && !parsed.data.startingScope)) continue;
        // A message the Hook was typing when it stopped is in the pane or
        // nowhere: wait for the agent, and give up as for any other.
        const record: Record = { ...parsed.data, state: parsed.data.state === "typed" ? "queued" : parsed.data.state };
        if (record.state === "delivered") record.promptEntryId = normalizedPromptEntryId(claims[promptClaimKey(record)]);
        const message = record.id && messages[record.id];
        if (typeof message === "string" && /^[0-9a-f]{64}$/.test(message)) record.messageDigest = message;
        const digest = record.id && digests[record.id];
        if (typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest)) record.entryDigest = digest;
        if (record.id && record.promptEntryId && record.entry === undefined) record.awaitingRow = true;
        this.records.push(record);
      }
      // A Claude terminal that took an earlier message sends hooks, so what it still holds after a Hook restart is
      // waiting for its turn, not lost.
      for (const held of this.records) if (held.source === "claude" && held.terminal && PromptDeliveries.open(held)
        && this.records.some(record => record.state === "delivered" && record.terminal === held.terminal && this.samePane(record, held))) this.waitingPanes.add(this.paneKey(held));
    } catch { /* No file yet, or an unreadable one: start empty. */ }
    try {
      for (const [id, row] of Object.entries(object(JSON.parse(readFileSync(landedFile(file), "utf8"))))) {
        const parsed = landedSchema.safeParse(row), record = this.byId(id);
        if (!parsed.success || !record) continue;
        if (parsed.data.promptEntryId && !record.promptEntryId && record.state === "delivered") {
          record.promptEntryId = parsed.data.promptEntryId;
          if (record.entry === undefined) record.awaitingRow = true;
        }
        if (record.entry === undefined) continue;
        if (parsed.data.line !== undefined) record.entryLine = parsed.data.line;
        if (parsed.data.uuid) record.entryUuid = parsed.data.uuid;
        if (parsed.data.shown !== undefined) record.entryShown = parsed.data.shown;
        if (parsed.data.late) record.entryLate = true;
      }
    } catch { /* None yet: rows found before this version, or none. */ }
    try {
      // The queue occurrence each phone message was bound to, apart from the records an older Hook
      // reads strictly. Keyed by phone id, so a record it no longer keeps is simply not found.
      for (const [id, row] of Object.entries(object(JSON.parse(readFileSync(queueBindingsFile(file), "utf8"))))) {
        const parsed = queueBindingSchema.safeParse(row), record = this.byId(id);
        if (!parsed.success || !record) continue;
        if (parsed.data.offset !== undefined) record.queueOffset = parsed.data.offset;
        if (parsed.data.at !== undefined) record.queueAt = parsed.data.at;
        if (parsed.data.key !== undefined) record.queueKey = parsed.data.key;
        if (parsed.data.end !== undefined) record.queueEnd = parsed.data.end;
        if (parsed.data.remove !== undefined) record.queueRemoveOffset = parsed.data.remove;
        if (parsed.data.user !== undefined) record.queueUserOffset = parsed.data.user;
        if (parsed.data.dequeue !== undefined) record.queueDequeueOffset = parsed.data.dequeue;
      }
    } catch { /* None yet: no message of this Hook's has been bound to a queue row. */ }
    this.prune();
  }

  private samePane(record: Record, target: Pick<Target, "server" | "pane" | "source">) {
    return record.server === target.server && record.pane === target.pane && record.source === target.source;
  }
  private sameDestination(record: Record, target: Pick<Target, "server" | "pane" | "source"> & { session?: string }) {
    return this.samePane(record, target) && (!record.sessionBound || target.session === undefined || record.session === target.session);
  }
  private byId(id: string) { return this.records.find(record => record.id === id); }
  private prune() {
    const cutoff = this.now() - DELIVERY_RETENTION_MS;
    this.records = this.records.filter(record => record.at >= cutoff || this.waiters.has(record));
    while (this.records.length > MAX_RECORDS) this.records.shift();
    while (this.queueCache.size > 64) this.queueCache.delete(this.queueCache.keys().next().value!);
  }
  private save(reserving = false) {
    if (!this.file) return;
    // A record without a phone id is kept once it claimed a transcript row, so after a restart that row is not offered to another message.
    const kept = this.records.filter(record => record.id || record.entry !== undefined || record.joined === "turn" || record.promptEntryId);
    // Keep claims in the same snapshot under keys that survive filtering or reordering the records.
    const promptClaims: Json = {}, rowDigests: Json = {}, messageDigests: Json = Object.create(null);
    const rows = kept.map(({ messageDigest, idleSince: _, checkedAt: __, hookClaim: ___, seenRow: ____, awaitingRow: _____, entryLate: _a, entryLine: _b, entryUuid: _c, entryShown: _d, entryDigest, promptEntryId,
      queueOffset: _e, queueAt: _f, queueRemoveOffset: _g, queueUserOffset: _h, queueDequeueOffset: _i, queueKey: _j, queueEnd: _k, ...row }) => {
      if (row.id && messageDigest) messageDigests[row.id] = messageDigest;
      if (row.id && entryDigest) rowDigests[row.id] = entryDigest;
      if (!promptEntryId) return row;
      // Anonymous turns with identical words can settle in the same millisecond.
      while (!row.id && Object.hasOwn(promptClaims, promptClaimKey(row))) row.settledAt = (row.settledAt ?? row.at) + 1;
      promptClaims[promptClaimKey(row)] = promptEntryId;
      return row;
    });
    // The rows phone messages landed as, apart from the records an older Hook reads strictly.
    const landed: Json = {};
    for (const record of kept) if (record.id && (record.entryLine !== undefined || record.entryUuid || record.entryShown !== undefined || record.entryLate)) {
      landed[record.id] = { ...(record.entryLine !== undefined ? { line: record.entryLine } : {}), ...(record.entryUuid ? { uuid: record.entryUuid } : {}),
        ...(record.entryShown !== undefined ? { shown: record.entryShown } : {}), ...(record.entryLate ? { late: true } : {}) };
    }
    // The Claude queue occurrence each phone message was typed as, beside the records for the same reason.
    const queue: Json = {};
    for (const record of kept) if (record.id && (record.queueOffset !== undefined || record.queueRemoveOffset !== undefined)) {
      queue[record.id] = { ...(record.queueOffset !== undefined ? { offset: record.queueOffset } : {}), ...(record.queueAt !== undefined ? { at: record.queueAt } : {}),
        ...(record.queueKey !== undefined ? { key: record.queueKey } : {}), ...(record.queueEnd !== undefined ? { end: record.queueEnd } : {}),
        ...(record.queueRemoveOffset !== undefined ? { remove: record.queueRemoveOffset } : {}),
        ...(record.queueUserOffset !== undefined ? { user: record.queueUserOffset } : {}),
        ...(record.queueDequeueOffset !== undefined ? { dequeue: record.queueDequeueOffset } : {}) };
    }
    const file = this.file;
    this.writing = this.writing.then(async () => {
      // Publish a new reservation last, so an auxiliary stall cannot leave
      // an unsent receipt. Keep primary-first persistence for settled messages.
      const auxiliary = async () => {
        await atomicInPrivateDir(landedFile(file), landed);
        await atomicInPrivateDir(queueBindingsFile(file), queue);
      };
      if (reserving) await auxiliary();
      // A queued snapshot may outlive a cancelled reservation.
      const records = rows.filter((row, i) => row.state !== "typed" || this.records.includes(kept[i]));
      this.writingPrimary = true;
      try { await atomicInPrivateDir(file, { records, promptClaims, rowDigests, messageDigests }); }
      finally { this.writingPrimary = false; }
      if (!reserving) await auxiliary();
      this.unsaved = false;
    }).catch(error => {
      if (!this.unsaved) logger.warn("deliveries", `Message states could not be saved; a retry after a Hook restart may send one twice: ${error instanceof Error ? error.message : String(error)}`);
      this.unsaved = true;
    });
  }
  private writingPrimary = false;
  private unsaved = false;
  /** Settled writes, for tests and an orderly shutdown. */
  flush(): Promise<void> { return this.writing; }

  /** A stalled queue must not hold a prompt response indefinitely. */
  async flushForPrompt(deadline = performance.now() + PROMPT_FLUSH_MS): Promise<boolean> {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), remaining); });
    try { return await Promise.race([this.flush().then(() => !this.unsaved), timeout]); }
    finally { clearTimeout(timer); }
  }

  /** An ID must survive a restart before any transport accepts the prompt. */
  async requireReservation(refused: AbortController): Promise<void> {
    const deadline = performance.now() + PROMPT_FLUSH_MS;
    if (await this.flushForPrompt(deadline)) return;
    // The rename can still land before cancellation survives a restart.
    const uncertain = this.writingPrimary;
    refused.abort();
    if (uncertain) throw new BridgeError(503, "It is unknown whether the message was sent. Check the conversation before retrying.");
    // Abort queues removal. Give it only the time left in the same budget.
    await this.flushForPrompt(deadline);
    throw new BridgeError(503, "Could not save the message's delivery ID. Nothing was sent.", { promptNotSent: true });
  }

  /** Register a message about to be typed into `target`'s pane. Settles
   * "delivered" once a conversation in that pane submits the words, or
   * "pending" after `waitMs`; the record outlives the wait. A retry of a
   * failed id replaces its record. Aborting (the terminal refused before
   * writing) drops it. */
  expect(target: Target, text: string, waitMs: number, signal?: AbortSignal, id?: string, terminal?: string, sessionBound = false, startingScope?: string): Promise<DeliveryOutcome> {
    if ((!startingScope && !promptKey(text) && !(id && text.split("\n").some(line => PICTURE_PATH_LINE.test(line)))) || signal?.aborted) return Promise.resolve("pending");
    this.prune();
    if (id) this.records = this.records.filter(record => record.id !== id);
    const record: Record = { ...(id ? { id, messageDigest: exactHash(text) } : {}), hash: promptHash(text), server: target.server, pane: target.pane, source: target.source,
      session: target.session, ...(startingScope ? { startingScope } : {}), ...(sessionBound ? { sessionBound: true } : {}), ...(typeof terminal === "string" ? { terminal } : {}), state: "typed", at: this.now() };
    this.records.push(record);
    this.lengths.set(record, promptKey(text).length);
    this.save(!!id);
    // Started before the caller types the message (a stat, against typing, then the agent's own write), so
    // the row it makes lands past the cursor; a row stamped after registration counts too (`rowIsOwn`).
    if (record.session && (record.source === "codex" || record.source === "claude")) {
      // The cursor is this conversation's size before anything is typed. A queued row (an
      // enqueue, or a removal whose enqueue scrolled out of the tail) must start at or past
      // it to be this message's; an identical row already there is an earlier turn's.
      const session = record.session;
      this.cursors.set(record, this.size(record).then(size => { if (size !== undefined && record.session === session) { record.cursor = size; this.save(); } }, () => undefined)
        .finally(() => this.cursors.delete(record)));
    }
    return new Promise<DeliveryOutcome>(resolve => {
      const timer = setTimeout(() => this.release(record, "pending"), waitMs);
      timer.unref?.();
      this.waiters.set(record, { resolve, timer });
      signal?.addEventListener("abort", () => {
        this.release(record, "pending");
        if (record.state === "typed") { this.records = this.records.filter(entry => entry !== record); this.save(); }
      }, { once: true });
    });
  }
  private release(record: Record, outcome: DeliveryOutcome) {
    const waiter = this.waiters.get(record);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    waiter.resolve?.(outcome); waiter.resolve = undefined;
    if (outcome !== "pending") waiter.late?.(outcome);
    if (outcome !== "pending" || !waiter.late) this.waiters.delete(record);
  }

  private open(target: Target, text: string) {
    const hash = promptHash(text);
    return this.records.find(record => record.hash === hash && this.sameDestination(record, target) && (record.state === "typed" || record.state === "queued"));
  }
  /** A message Phren typed into `target`'s pane that no conversation there has submitted yet. */
  pending(target: Target, text: string, id?: string): boolean {
    if (!id) return !!this.open(target, text);
    const record = this.find(id, target);
    return !!record && PromptDeliveries.open(record) && record.session === target.session && record.hash === promptHash(text);
  }
  /** Whether `record` still holds its pane: open, and either young or in a pane whose hooks will settle it. */
  private inFlight(record: Record): boolean {
    const age = this.now() - record.at;
    return PromptDeliveries.open(record) && age <= DELIVERY_RETENTION_MS && (age < IN_FLIGHT_MS || this.hookPanes.has(this.paneKey(record)) || this.waitingPanes.has(this.paneKey(record)));
  }
  /** Whether any message typed into `target`'s pane is still waiting to be taken or refused.
   * A pre-typing guard can exclude only its own freshly registered reservation by id. */
  holding(target: Pick<Target, "server" | "pane" | "source">, exceptId?: string): boolean { return this.records.some(record => (exceptId === undefined || record.id !== exceptId) && this.samePane(record, target) && this.inFlight(record)); }
  /** Whether phone message `id` may still be taken: held by the agent, and in flight as `holding` counts it. */
  held(id: string, target: Pick<Target, "server" | "pane" | "source">): boolean { const record = this.find(id, target); return !!record && this.inFlight(record); }
  /** Wait again for a message `expect` reported pending, after a second Enter. */
  awaitLate(target: Target, text: string, waitMs = 2_500): Promise<DeliveryOutcome> {
    const record = this.open(target, text);
    if (!record) return Promise.resolve("pending");
    return new Promise<DeliveryOutcome>(resolve => {
      const waiter = this.waiters.get(record) ?? {};
      const timer = setTimeout(() => { waiter.late = undefined; if (!waiter.resolve) this.waiters.delete(record); resolve("pending"); }, waitMs);
      timer.unref?.();
      waiter.late = outcome => { clearTimeout(timer); waiter.late = undefined; resolve(outcome); };
      this.waiters.set(record, waiter);
    });
  }

  private find(id: string, target: Pick<Target, "server" | "pane" | "source">) {
    const record = this.byId(id);
    return record && this.sameDestination(record, target) && this.now() - record.at <= DELIVERY_RETENTION_MS ? record : undefined;
  }
  /** Before its first conversation exists, only the terminal can bind a message. */
  bindStarting(target: Target, terminal: unknown): void {
    if (typeof terminal !== "string") return;
    let changed = false;
    for (const record of this.records) {
      if (!record.session && record.terminal === terminal && this.samePane(record, target)) {
        record.session = target.session;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  /** An API acknowledgement can precede the first session callback. Keep
   * the original scope and any session the callback already supplied. */
  confirmStarting(id: string, target: Target): void {
    const record = this.find(id, target);
    if (record?.startingScope && PromptDeliveries.open(record)) { this.settle(record); this.save(); }
  }

  queue(id: string, target: Target): void {
    const record = this.find(id, target);
    if (record?.state === "typed") { record.state = "queued"; this.save(); }
  }
  /** Delivered without a hook: an app-server turn or a served OpenCode prompt. */
  delivered(id: string | undefined, target: Target, text: string, sessionBound = false): void {
    if (!id) return;
    this.records = this.records.filter(record => record.id !== id);
    this.records.push({ id, messageDigest: exactHash(text), hash: promptHash(text), server: target.server, pane: target.pane, source: target.source, session: target.session,
      ...(sessionBound ? { sessionBound: true } : {}),
      state: "delivered", at: this.now(), settledAt: this.now() });
    this.save();
  }
  /** The message did not reach the agent, and why. It stays matchable, so a
   * late submission still turns it delivered. */
  fail(id: string | undefined, target: Target, reason: string): void {
    const record = id ? this.find(id, target) : undefined;
    if (!record || record.state === "delivered") return;
    record.state = "failed"; record.reason = reason.slice(0, 500); record.settledAt = this.now(); this.save();
  }
  /** `fail`, unless the transcript shows the agent took the message after all. True when it did. */
  async failUnlessTaken(id: string | undefined, target: Target, reason: string, text?: string): Promise<boolean> {
    const record = id ? this.find(id, target) : undefined;
    // A transcript that cannot be read shows nothing: the message still fails with its reason.
    if (record && PromptDeliveries.open(record) && await this.taken(record, new Map()).catch(() => false)) { this.settle(record); this.save(); }
    if (id && text !== undefined && await this.reached(id, target, text)) return true;
    this.fail(id, target, reason);
    return record?.state === "delivered";
  }
  /** Whether a Claude turn written since `id` was typed is its words and other messages typed into this terminal: two
   * that met in the input box go out as one line ("…are done.approved"), which no hash of either matches. What else
   * the turn says must be those other messages exactly, so a quote of it never counts. With `whole`, a turn of just
   * these words counts too, whichever of several identical messages claimed it: they did arrive. */
  async reached(id: string, target: Target, text: string, whole = false): Promise<boolean> {
    const record = this.find(id, target), words = promptKey(text);
    if (!record || record.state === "delivered") return !!record;
    if (record.source !== "claude" || !words) return false;
    await this.cursors.get(record);
    // A message Claude gave back, unsent, is not in any later turn, whoever typed the same words there.
    await this.refreshClaudeQueue(record);
    const turns = await claudeTurnsSince(record).catch(() => [] as string[]);
    const others = this.records.filter(other => other !== record && this.samePane(other, record) && other.session === record.session
      && other.terminal === record.terminal && (other.state !== "delivered" || (other.settledAt ?? other.at) >= record.at));
    const carries = (turn: string) => {
      if (turn === words) return whole;
      for (let at = turn.indexOf(words), tries = 0; at >= 0 && tries < 8; at = turn.indexOf(words, at + 1), tries++) {
        if (this.madeOf(turn.slice(0, at), others) && this.madeOf(turn.slice(at + words.length), others)) return true;
      }
      return false;
    };
    if (!turns.some(carries) || this.find(id, target) !== record || record.queueEnd === "returned") return false;
    // Its own hook can have settled it while the transcript was read.
    if (PromptDeliveries.open(record) || record.state === "failed") { record.joined = "part"; this.settle(record); this.save(); }
    return true;
  }
  /** Whether `rest` is nothing but these messages, one after another, each at most once. After a Hook restart only
   * their hashes are left, which recognise a rest of one message. */
  private madeOf(rest: string, messages: Record[], depth = 0): boolean {
    const text = rest.trim();
    if (!text) return true;
    if (depth >= JOINED_MAX_PARTS) return false;
    return messages.some(message => {
      const length = this.lengths.get(message) ?? text.length;
      return length <= text.length && promptHash(text.slice(0, length)) === message.hash
        && this.madeOf(text.slice(length), messages.filter(other => other !== message), depth + 1);
    });
  }
  /** The pane's Codex server moved to another thread (/new, /resume):
   * input still pending on the old one stays there, out of the pane's view.
   * Fails loudly; a late UserPromptSubmit from the old thread still settles it. */
  threadChanged(previous: Target): void {
    let changed = false;
    for (const record of this.records) if ((record.state === "typed" || record.state === "queued") && this.samePane(record, previous) && record.session === previous.session) {
      record.state = "failed"; record.settledAt = this.now(); changed = true;
      record.reason = "The pane moved to another Codex conversation before the agent took the message.";
    }
    if (changed) this.save();
  }
  /** False when `id` names another message: other words or another pane. */
  sameMessage(id: string, target: Pick<Target, "server" | "pane" | "source">, text: string): boolean {
    const record = this.byId(id);
    if (!record) return true;
    if (!this.sameDestination(record, target)) return false;
    if (record.startingScope) return record.startingScope === promptScope(target, text);
    // Older records only have the normalized transcript hash.
    return record.messageDigest ? record.messageDigest === exactHash(text) : record.hash === promptHash(text);
  }
  /** What became of phone message `id` in `target`'s pane. `unknown` while the
   * Hook has not answered it, for another pane, or past retention. */
  status(id: string, target: Pick<Target, "server" | "pane" | "source">): DeliveryStatus {
    return this.deliveryStatus(id, target, new Map());
  }
  private deliveryStatus(id: string, target: Pick<Target, "server" | "pane" | "source">, stamps: Map<string, string>): DeliveryStatus {
    const record = this.find(id, target);
    if (!record || record.state === "typed") return { state: "unknown" };
    // A persisted line has no live proof. Check a cached one once per file in a pane snapshot.
    let verified = true;
    if (this.lineOf === transcriptLine && record.state === "delivered" && record.entry !== undefined) {
      const known = this.receiptVersions.get(record);
      if (known && !stamps.has(known.file)) {
        try { stamps.set(known.file, receiptStamp(statSync(known.file, { bigint: true }))); }
        catch { stamps.set(known.file, ""); }
      }
      if (!known || stamps.get(known.file) !== known.stamp) {
        verified = false;
        void this.locate(record, true).catch(() => undefined);
      }
    }
    // Once delivered and its row is known: the transcript row it landed as, to match a pending send by.
    const landed = verified && record.state === "delivered" && record.entryLine !== undefined
      ? { line: record.entryLine, ...(record.entryUuid ? { uuid: record.entryUuid } : {}) } : undefined;
    return { state: record.state, ...(record.reason && record.state === "failed" ? { reason: record.reason } : {}), ...(record.session ? { session: record.session } : {}), ...(landed ? { landed } : {}) };
  }
  /** Every known phone message in `target`'s pane, for its conversation's stream. */
  forPane(target: Pick<Target, "server" | "pane" | "source">): ({ deliveryId: string } & DeliveryStatus)[] {
    const stamps = new Map<string, string>();
    return this.records.filter(record => record.id && this.samePane(record, target)).map(record => ({ deliveryId: record.id!, ...this.deliveryStatus(record.id!, target, stamps) }))
      .filter(item => item.state !== "unknown");
  }

  /** The phone delivery each of a Claude conversation's queue rows belongs to, by byte offset: the
   * enqueue a message was typed as, the `remove`/`popAll` that took it back, the prompt turn that
   * delivered it, and the `dequeue` that handed it to the model. Reads the transcript tail, binds
   * any occurrence not bound yet, and keeps the binding in `<file>.queue.json`, so a reopened chat,
   * a reconnect snapshot or a Hook restart gives the same row the same phone id. */
  async claudeQueueBindings(target: Pick<Target, "server" | "pane" | "source" | "session">, file: string): Promise<Map<number, string> | undefined> {
    if (target.source !== "claude") return undefined;
    const signature = () => this.records.filter(record => record.id && this.samePane(record, target) && record.session === target.session)
      .map(record => `${record.id}:${record.queueKey ?? ""}:${record.queueEnd ?? ""}:${record.cursor ?? ""}:${record.entry ?? ""}:${record.queueOffset ?? ""}:${record.queueRemoveOffset ?? ""}:${record.queueUserOffset ?? ""}:${record.queueDequeueOffset ?? ""}`).join(",");
    if (!signature()) return undefined;
    let info;
    try { info = await stat(file); } catch { return undefined; }
    const key = `${this.paneKey(target)}\0${target.session}\0${file}`, before = signature();
    const cached = this.queueCache.get(key);
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs && cached.signature === before) return cached.bindings;
    const open = this.records.filter(record => this.samePane(record, target) && record.session === target.session && this.claimable(record));
    const bindings = new Map<number, string>();
    // Each stretch is replayed alone: across a gap, the head of Claude's queue is not known.
    for (const rows of await claudeQueueRows(file, open.map(record => record.cursor))) {
      for (const [offset, id] of await this.bindClaudeQueueRows(target, rows)) bindings.set(offset, id);
    }
    this.queueCache.set(key, { signature: signature(), size: info.size, mtimeMs: info.mtimeMs, bindings });
    return bindings;
  }

  /** Bind parsed Claude queue rows (with their byte offsets) to the phone messages tracked in
   * `target`, oldest occurrence first, per pane and conversation. A message binds at most one
   * enqueue, one removal, one submitted turn and one dequeue; a repeated identical enqueue takes
   * the next unbound message, never the same occurrence twice. Only rows after the cursor captured
   * before the send was typed can be its own, so an earlier identical turn keeps its own identity.
   * Only bindings are recorded here: an enqueue is still held, never taken, and a cancellation or
   * `popAll` is not a delivery. */
  async bindClaudeQueueRows(target: Pick<Target, "server" | "pane" | "source" | "session">, rows: ClaudeQueueRow[]): Promise<Map<number, string>> {
    const bindings = new Map<number, string>();
    const relevant = this.records.filter(record => record.id && this.samePane(record, target) && record.session === target.session);
    if (target.source !== "claude" || !relevant.length) return bindings;
    // A Claude cursor is this conversation's size when the message was registered. Wait for it
    // before deciding which occurrence is new: a row already in the transcript is an earlier turn's.
    await Promise.all(relevant.map(record => this.cursors.get(record)).filter((promise): promise is Promise<void> => !!promise));
    let changed = false;
    const ordered = [...rows].sort((a, b) => a.offset - b.offset);
    const byOffset = new Map(ordered.map(({ offset, raw }): [number, Json] => [offset, raw]));
    const queueKey = (content: string) => createHash("sha256").update(unwrapPastedContent(content)).digest("hex");
    const consumed = (row: Json) => row.operation === "remove" && (row.reason === "absorbed_mid_turn" || row.reason === "delivered_to_agent");
    const canReplace = (record: Record, offset: number) => (record.queueEnd !== "returned" && (record.queueRemoveOffset === undefined || record.queueEnd === "consumed"))
      || (record.entryHook === true && record.entry === offset);
    const eligible = (row: Json | undefined) => row === undefined || (row.isSidechain !== true && row.isMeta !== true
      && (typeof row.sessionId !== "string" || row.sessionId === target.session));
    const exclusive = (record: Record, offset: number) => !this.records.some(other => other !== record && other.hash === record.hash && this.samePane(other, target)
      && other.session === target.session && (other.queueUserOffset === offset || other.entry === offset));
    // Reconstruct every association already recorded, validating a row still at that offset and,
    // for the submitted turn, that it follows the enqueue. An append or restart must not lose it.
    for (const record of relevant) {
      if (record.queueOffset !== undefined) {
        const row = byOffset.get(record.queueOffset);
        const still = eligible(row) && (row === undefined || (row.type === "queue-operation" && row.operation === "enqueue"
          && typeof row.content === "string" && promptHash(row.content) === record.hash
          && (record.queueKey === undefined || queueKey(row.content) === record.queueKey)
          && (record.cursor === undefined || record.queueOffset >= record.cursor)));
        if (still) {
          bindings.set(record.queueOffset, record.id!);
          if (row && record.queueKey === undefined) { record.queueKey = queueKey(String(row.content)); changed = true; }
        } else { delete record.queueOffset; delete record.queueAt; delete record.queueKey; delete record.queueEnd; delete record.queueRemoveOffset; delete record.queueUserOffset; delete record.queueDequeueOffset; changed = true; }
      }
      if (record.queueRemoveOffset !== undefined) {
        const row = byOffset.get(record.queueRemoveOffset);
        const still = eligible(row) && (row === undefined || (row.type === "queue-operation" && (row.operation === "remove" || row.operation === "popAll")
          && typeof row.content === "string" && (record.queueKey === undefined || queueKey(row.content) === record.queueKey)
          && (record.cursor === undefined || record.queueRemoveOffset >= record.cursor)));
        if (still) {
          bindings.set(record.queueRemoveOffset, record.id!);
          if (row) {
            const end = consumed(row) ? "consumed" : "returned";
            if (record.queueEnd !== end) { record.queueEnd = end; changed = true; }
          }
        } else { delete record.queueRemoveOffset; if (record.queueDequeueOffset === undefined) delete record.queueEnd; changed = true; }
      }
      if (record.queueUserOffset !== undefined) {
        const row = byOffset.get(record.queueUserOffset);
        const text = row === undefined ? undefined : claudeUserText(row);
        const still = eligible(row) && canReplace(record, record.queueUserOffset) && exclusive(record, record.queueUserOffset)
          && (!record.entryHook || record.entry === undefined || record.entry === record.queueUserOffset)
          && (row === undefined || (text !== undefined && promptHash(text) === record.hash
          && record.queueOffset !== undefined && record.queueUserOffset > record.queueOffset));
        if (still) bindings.set(record.queueUserOffset, record.id!);
        else { delete record.queueUserOffset; changed = true; }
      }
      if (record.queueDequeueOffset !== undefined) {
        const row = byOffset.get(record.queueDequeueOffset);
        const still = eligible(row) && (row === undefined || (row.type === "queue-operation" && row.operation === "dequeue" && row.isSidechain !== true));
        if (still) bindings.set(record.queueDequeueOffset, record.id!);
        else { delete record.queueDequeueOffset; changed = true; }
      }
    }
    // Replay every occurrence, including unowned messages: an ordinary queue head must
    // consume its own dequeue rather than handing it to a later phone send.
    const pending: { offset: number; key: string }[] = [];
    for (const { offset, raw } of ordered) {
      if (raw.isSidechain === true || (typeof raw.sessionId === "string" && raw.sessionId !== target.session)) continue;
      if (raw.type === "queue-operation" && raw.isSidechain !== true) {
        // A content-free dequeue is the queue head handed to a turn. Its own line names the
        // occurrence even when a page does not also carry the prompt turn it delivered.
        if (raw.operation === "dequeue") {
          const head = pending.shift();
          const record = head && relevant.find(candidate => candidate.queueOffset === head.offset);
          if (record && record.queueDequeueOffset === undefined && !bindings.has(offset)) {
            record.queueDequeueOffset = offset; record.queueEnd = "consumed";
            bindings.set(offset, record.id!); changed = true;
          }
          continue;
        }
        if (typeof raw.content !== "string") continue;
        const hash = promptHash(raw.content), key = queueKey(raw.content);
        // Private harness entries still occupy the queue. Count them for FIFO without
        // ever binding their payload to a phone message.
        if (raw.operation === "enqueue") pending.push({ offset, key });
        const index = raw.operation === "remove" || raw.operation === "popAll" ? pending.findIndex(item => item.key === key) : -1;
        const occurrence = index < 0 ? undefined : pending.splice(index, 1)[0];
        const unwrapped = unwrapPastedContent(raw.content);
        if (raw.isMeta === true || !unwrapped.trim() || unwrapped.trimStart().startsWith("<")) continue;
        if (raw.operation === "enqueue") {
          if (bindings.has(offset)) continue;
          const at = Date.parse(String(raw.timestamp ?? "")), rowAt = Number.isFinite(at) ? at : undefined;
          const record = relevant.filter(candidate => candidate.id && !this.expiredFailure(candidate) && candidate.hash === hash && candidate.queueOffset === undefined
            && candidate.cursor !== undefined && offset >= candidate.cursor
            && (!candidate.entryHook || candidate.entry === undefined || candidate.entry > offset)
            && (rowAt === undefined || candidate.at <= rowAt + ENTRY_SLACK_MS)
            && (rowAt === undefined || rowAt >= candidate.at - ENTRY_SLACK_MS))
            .sort((a, b) => a.at - b.at)[0];
          if (!record) continue;
          record.queueOffset = offset; record.queueKey = key;
          if (rowAt !== undefined) record.queueAt = rowAt;
          if (record.state === "typed") record.state = "queued";
          bindings.set(offset, record.id!); changed = true;
          continue;
        }
        if (raw.operation === "remove" || raw.operation === "popAll") {
          if (bindings.has(offset)) continue;
          // Removal uses the exact unwrapped queue content, not the phone's normalized
          // words. A persisted key also identifies an enqueue outside the read tail.
          const record = relevant.filter(candidate => candidate.id && candidate.queueOffset !== undefined
            && candidate.cursor !== undefined && offset >= candidate.cursor
            && (occurrence ? candidate.queueOffset === occurrence.offset : candidate.queueKey === key)
            && candidate.queueDequeueOffset === undefined
            && candidate.queueOffset < offset && (candidate.queueRemoveOffset === undefined || candidate.queueRemoveOffset === offset))
            .sort((a, b) => a.queueOffset! - b.queueOffset!)[0];
          if (!record) continue;
          if (record.queueRemoveOffset === undefined) { record.queueRemoveOffset = offset; changed = true; }
          record.queueEnd = consumed(raw) ? "consumed" : "returned";
          bindings.set(offset, record.id!);
        }
        continue;
      }
      const text = claudeUserText(raw);
      if (text === undefined || bindings.has(offset)) continue;
      const hash = promptHash(text);
      const at = Date.parse(String(raw.timestamp ?? "")), rowAt = Number.isFinite(at) ? at : undefined;
      // A submitted turn replaces the enqueue only when it follows it, and never when another
      // message already landed as that row. The delivery's own landed reference wins.
      const record = relevant.filter(candidate => candidate.id && !this.expiredFailure(candidate) && candidate.hash === hash && candidate.queueOffset !== undefined
        && canReplace(candidate, offset) && candidate.queueUserOffset === undefined && (candidate.cursor === undefined || offset >= candidate.cursor)
        && offset > candidate.queueOffset
        && (!candidate.entryHook || candidate.entry === undefined || candidate.entry === offset)
        && (rowAt === undefined || rowAt >= candidate.at - ENTRY_SLACK_MS) && exclusive(candidate, offset))
        .sort((a, b) => (a.entry === offset ? 0 : 1) - (b.entry === offset ? 0 : 1) || a.queueOffset! - b.queueOffset!)[0];
      if (!record) continue;
      record.queueUserOffset = offset;
      bindings.set(offset, record.id!);
      changed = true;
    }
    if (changed) this.save();
    return bindings;
  }

  /** Conversation `target` just submitted `prompt`. Its own record wins, then
   * the oldest open one in the same pane: the agent kept the text across a
   * conversation change, and the conversation now in the pane is where it
   * went. A Claude callback shares the claim with the transcript read. */
  async submitted(target: Target, prompt: string, promptEntryId?: string): Promise<void> {
    const hash = promptHash(prompt);
    let queued = false;
    if (target.source === "claude" && promptEntryId) {
      const key = `${this.paneKey(target)}\0${target.session}`;
      const turn = this.claudeTurns.get(key);
      // Keep the running turn's words even across repeated callbacks for the queued input.
      if (turn?.id === promptEntryId) queued = turn.hash !== hash;
      else {
        this.claudeTurns.delete(key);
        this.claudeTurns.set(key, { id: promptEntryId, hash });
        if (this.claudeTurns.size > MAX_RECORDS) this.claudeTurns.delete(this.claudeTurns.keys().next().value!);
      }
    }
    await this.refreshClaudeQueue(target);
    const scope = { ...target, hash };
    this.hookPanes.add(this.paneKey(target));
    // A failed message stays matchable for a late take only until the pane's next Stop: a turn that ended
    // without it means a later identical prompt is a new one.
    // Identical callbacks arriving in reverse order can name each other's rows.
    const pick = () => {
      const matches = this.records.filter(record => record.hash === hash && this.sameDestination(record, target));
      const open = matches.filter(record => PromptDeliveries.open(record) && record.entry === undefined && record.queueEnd !== "returned");
      if (open.length) return open.find(entry => entry.session === target.session) ?? open[0];
      // A late take can settle a failure only while no newer send has superseded it.
      const last = matches.at(-1);
      return last?.state === "failed" && last.entry === undefined && last.queueEnd !== "returned" && !this.expiredFailure(last) ? last : undefined;
    };
    let record = pick();
    if (promptEntryId && (queued || this.claudeClaimed(scope, { promptEntryId }))) {
      // Claude runs the hook of a message typed mid-turn as it queues it, naming the turn still running: an id other
      // words claimed is that turn's, not a replay. The message is not taken yet; its row settles it.
      if (record?.session === target.session && !this.claudeClaimed(scope, { promptEntryId }, undefined, true)) record.hookClaim = true;
      return;
    }
    if (!record) {
      // A prompt that is one known message's own words (a late hook for a message already settled) is not a join.
      // Records from an earlier join never get a hook of their own, so they do not count.
      if (!this.records.some(other => other.hash === hash && this.sameDestination(other, target) && other.joined === undefined) && this.settleJoined(target, prompt, promptEntryId)) this.save();
      return;
    }
    let entry: TranscriptEntry | undefined;
    if (target.source === "claude") {
      let rows: TranscriptEntry[] | undefined;
      try { rows = (await this.landed({ source: target.source, session: target.session, hash, at: record.at })).filter(row => row.hook); } catch { rows = undefined; }
      const named = promptEntryId ? rows?.find(row => row.promptEntryId === promptEntryId) : undefined;
      record = pick();
      if (!record || (promptEntryId && this.claudeClaimed(scope, { promptEntryId }))) return;
      if (named && this.claudeClaimed(scope, named)) return;
      const free = named ?? rows?.filter(row => (!promptEntryId || !row.promptEntryId) && !this.claudeClaimed(scope, row)).sort((a, b) => a.offset - b.offset)[0];
      // With no matching row yet, an earlier row whose hook could still arrive makes a legacy match ambiguous.
      if (!free && this.records.some(other => other.hash === hash && this.samePane(other, target) && other.session === target.session
        && other.entry !== undefined && other.entryHook !== false && !other.entryLate && (!promptEntryId || !other.promptEntryId))) {
        if (!rows?.length) { record.hookClaim = true; record.session = target.session; }
        return;
      }
      // Claude can write the row after the callback returns; keep its identity for the later transcript read.
      record.promptEntryId = promptEntryId;
      if (!free && record.id) record.awaitingRow = true;
      entry = free;
    }
    this.settle(record, target.session);
    if (entry) this.claim(record, entry, true);
    this.save();
    if (target.source === "codex") {
      // Its row is its own from now on, so a later message with these words never takes it, even once the
      // row has left the scanned tail. Codex writes the row after its hooks return, and this callback is one
      // of them: not awaited (the agent waits on its answer), and claimed by the next ticks when the row appears.
      record.awaitingRow = true;
      void this.claimCodexRow(record).catch(() => undefined);
    }
  }
  /** Claude submits the messages it held while busy as one turn, joined by newlines, so no single message's
   * hash matches the prompt. Each open message in the pane whose words are a run of whole lines of it settles,
   * the longest run first at each line and the oldest of identical messages first, so "yes" never settles
   * inside "yes, but later". Only hashes of the line runs are compared, never stored. Only messages still held
   * (typed or queued) are matched: a failed one could take the lines of messages that are held, and a late
   * take of a failed message stays its own hook's to report. */
  private settleJoined(target: Target, prompt: string, promptEntryId?: string): boolean {
    const candidates = this.records.filter(record => this.sameDestination(record, target) && record.queueEnd !== "returned" && PromptDeliveries.open(record))
      .sort((a, b) => a.at - b.at).slice(0, JOINED_MAX_OPEN);
    if (!candidates.length) return false;
    const lines = unwrapPastedContent(prompt).split("\n").filter(line => !PICTURE_PATH_LINE.test(line));
    if (lines.length < 2 || lines.length > JOINED_MAX_LINES) return false;
    const matched: Record[] = [];
    let budget = JOINED_MAX_CHARS;
    for (let start = 0; start < lines.length;) {
      let next = start + 1;
      for (let end = lines.length; end > start; end--) {
        const run = lines.slice(start, end).join("\n");
        if ((budget -= run.length) < 0) break;
        if (!promptKey(run)) continue;
        const hash = promptHash(run), same = candidates.filter(record => record.hash === hash && !matched.includes(record));
        const record = same.find(entry => entry.session === target.session) ?? same[0];
        if (record) { matched.push(record); next = end; break; }
      }
      start = next;
    }
    if (!matched.length) return false;
    for (const record of matched) { record.joined = "part"; this.settle(record, target.session); }
    // The turn's row carries the joined words: a hook-settled record of them (no phone id) claims it as
    // `taken` lets any hook-settled message, so a later message with the same words cannot take it.
    this.records.push({ hash: promptHash(prompt), server: target.server, pane: target.pane, source: target.source, session: target.session,
      state: "delivered", at: this.now(), settledAt: this.now(), joined: "turn", promptEntryId });
    return true;
  }
  // A native prompt id survives a rewrite; an older row or claim can still match by byte offset.
  private claudeClaimed(target: Pick<Target, "server" | "pane" | "source" | "session"> & { hash: string }, row: { offset?: number; promptEntryId?: string }, except?: Record, sameWords = false): boolean {
    return this.records.some(other => other !== except && (!sameWords || other.hash === target.hash) && this.samePane(other, target) && other.session === target.session
      && (row.promptEntryId && other.promptEntryId ? row.promptEntryId === other.promptEntryId : target.hash === other.hash && row.offset !== undefined && row.offset === other.entry));
  }
  private static claudeHookRow(record: Record, row: TranscriptEntry): boolean {
    if (!row.hook) return false;
    if (record.promptEntryId && row.promptEntryId) return record.promptEntryId === row.promptEntryId;
    return row.at === undefined || (row.at >= record.at - ENTRY_SLACK_MS && row.at <= (record.settledAt ?? record.at) + HOOK_ROW_MS);
  }
  /** `record` takes transcript row `row` as its own: the entry no other message with these words may take, and,
   * for a phone message, the row its receipt names (`landed`), whose line is counted in the background. */
  private claim(record: Record, row: TranscriptEntry, hook = row.hook, late = false) {
    record.entry = row.offset; record.entryHook = hook; delete record.entryLine;
    this.receiptVersions.delete(record);
    record.entryDigest = row.digest;
    if (row.promptEntryId) record.promptEntryId = row.promptEntryId;
    if (late) record.entryLate = true; else delete record.entryLate;
    if (row.uuid) record.entryUuid = row.uuid; else delete record.entryUuid;
    if (row.shown !== undefined) record.entryShown = row.shown; else delete record.entryShown;
    if (record.id) void this.locate(record).catch(() => undefined);
  }
  /** Phone messages whose row's line is being counted. */
  private locating = new Set<Record>();
  /** Looks up the stream line of a claimed entry in the background and keeps it. */
  private async locate(record: Record, recheck = false): Promise<void> {
    const entry = record.entry, session = record.session, shown = record.entryShown, digest = record.entryDigest;
    if (entry === undefined || (!recheck && record.entryLine !== undefined) || this.locating.has(record)) return;
    this.locating.add(record);
    try {
      let version: ReceiptVersion | undefined;
      const line = await this.lineOf(record, record.entryShown ?? entry, record.entryUuid, value => { version = value; });
      // Claimed again, or moved to another conversation, while the transcript was read: that answer is not this row's.
      if (record.entry !== entry || record.session !== session || record.entryShown !== shown || record.entryDigest !== digest) return;
      if (version) this.receiptVersions.set(record, version);
      if (record.entryLine === line) return;
      record.entryLine = line; this.save();
    } finally { this.locating.delete(record); }
  }
  /** Marks `record` delivered, in `session` when given. */
  private settle(record: Record, session?: string) {
    record.state = "delivered"; record.settledAt = this.now(); delete record.reason; delete record.hookClaim; delete record.seenRow;
    // A cursor is a position in one conversation's transcript.
    if (session && session !== record.session) delete record.cursor;
    if (session) record.session = session;
    this.release(record, "delivered");
  }
  /** Settlement needs the same occurrence ownership as a transcript read, even if no
   * client has opened that conversation. Custom transcript readers supply their own bindings. */
  private async refreshClaudeQueue(target: Pick<Target, "server" | "pane" | "source" | "session">): Promise<void> {
    if (target.source !== "claude" || this.landed !== transcriptEntries) return;
    try { await this.claudeQueueBindings(target, await recordPath(target)); } catch { /* Transcript not readable yet. */ }
  }
  /** Whether the transcript shows the agent took `record`'s message, claiming the entry it settled with.
   * An entry settles one message: the table of records' `entry` offsets (per conversation) is the only
   * state, so neither this path nor the hook's can settle two messages with one turn. A user row is a
   * turn start whose UserPromptSubmit hook settles the message itself, so while the agent works only a
   * mid-turn queue removal (no hook fires for it) or the turn a queued message became (its hook fired when it
   * was queued) settles from the transcript; once the agent is idle
   * (`working` false) a user row settles too, for a hook that never came. Of several identical open
   * messages the oldest take the entries. `pass` carries the entries still unclaimed within one observe. */
  private async taken(record: Record, pass: Map<string, TranscriptEntry[]>, working = false): Promise<boolean> {
    if (!record.session) return false;
    if (record.source !== "claude") return this.takenCodex(record, working);
    if (!this.claimable(record)) return false;
    await this.cursors.get(record);
    await this.refreshClaudeQueue(record);
    if (record.queueEnd === "returned") return false;
    // Still in Claude's queue: only the rows that take it out can settle it.
    if (record.queueOffset !== undefined && record.queueRemoveOffset === undefined && record.queueUserOffset === undefined) return false;
    const same = (other: Record) => other.hash === record.hash && this.samePane(other, record) && other.session === record.session;
    const open = this.records.filter(other => same(other) && this.claimable(other)).sort((a, b) => a.at - b.at);
    if (open[0] !== record && record.queueOffset === undefined && record.queueRemoveOffset === undefined) return false;
    const key = [record.hash, record.server, record.pane, record.session, working].join("|");
    let free = pass.get(key);
    if (!free) {
      // A message the agent's hook settled before its row was written took that row without recording it: the
      // scan reaches back to it, and it claims (and keeps) the earliest unclaimed user row stamped after it was
      // typed and soon after its hook, oldest first, before any open message is offered a row.
      // One settled inside a joined prompt took that prompt's row, which carries other words: it has none to claim.
      const hooked = this.records.filter(other => same(other) && other.state === "delivered" && other.entry === undefined && other.joined !== "part")
        .sort((a, b) => (a.settledAt ?? a.at) - (b.settledAt ?? b.at));
      const from = Math.min(record.at, ...hooked.map(other => other.at));
      const found = (await this.landed({ ...record, at: from }).catch(() => [] as TranscriptEntry[])).sort((a, b) => a.offset - b.offset);
      let claimedRows = false;
      for (const other of hooked) {
        if (other.entry !== undefined) continue;
        const row = found.find(entry => PromptDeliveries.claudeHookRow(other, entry) && !this.claudeClaimed(record, entry, other));
        if (!row) continue;
        this.claim(other, row, true); claimedRows = true;
      }
      if (claimedRows) this.save();
      free = found;
    }
    // The record may have settled (its hook claimed a row) while the transcript was read.
    if (!this.claimable(record)) return false;
    // The pass shares rows, never the cursor or hook evidence of the first identical message.
    let sawUser = false;
    const index = free.findIndex(row => {
      if (this.claudeClaimed(record, row) || (row.at !== undefined && row.at < record.at - ENTRY_SLACK_MS)) return false;
      const owner = this.records.find(other => same(other)
        && (row.hook ? other.queueUserOffset === row.offset : other.queueRemoveOffset === row.offset));
      if (owner && owner !== record) return false;
      if (record.queueOffset !== undefined || record.queueRemoveOffset !== undefined) {
        return row.hook ? record.queueUserOffset === row.offset : record.queueRemoveOffset === row.offset;
      }
      if (!PromptDeliveries.rowIsOwn(record, row)) return false;
      if (!working || !row.hook || record.hookClaim) return true;
      // Without callbacks, only the first eligible user row seen on two checks settles it.
      if (sawUser || this.hookPanes.has(this.paneKey(record))) return false;
      sawUser = true;
      if (record.seenRow === row.offset) return true;
      record.seenRow = row.offset;
      return false;
    });
    const entry = index < 0 ? undefined : free.splice(index, 1)[0];
    pass.set(key, free);
    if (entry === undefined) return false;
    this.claim(record, entry);
    return true;
  }
  /** Whether a transcript row can be `record`'s own: written after it was registered. A row at or past
   * its cursor was; one before it only if stamped after registration (written while the cursor was read),
   * which a row without a timestamp never is. A materialized Codex 0.155 thread's copy is append-only, so a row
   * past the cursor was copied after registration, but not necessarily created after it: an older item the copy
   * had not reached yet lands there too. Its rows are stamped with when the item was created (codex-threads.ts),
   * and the scan drops any row stamped more than `ENTRY_SLACK_MS` before registration, which is what keeps an
   * earlier identical message from being taken for this one. */
  private static rowIsOwn(record: Record, row: TranscriptEntry): boolean {
    return (record.cursor !== undefined && row.offset >= record.cursor) || (row.at !== undefined && row.at >= record.at);
  }
  /** Rows of `record`'s words in its conversation, oldest first, and where the scan of them began: rows
   * before `start` are out of sight, so whether they exist cannot be told. */
  private async codexRows(record: Record): Promise<{ rows: TranscriptEntry[]; start?: number }> {
    await this.cursors.get(record);
    const rows = [...await this.landed(record).catch(() => [] as TranscriptEntry[])].sort((a, b) => a.offset - b.offset);
    // Read after the scan: a transcript that grew meanwhile puts `start` later than the scan's, never earlier.
    const size = await this.size(record).catch(() => undefined);
    return { rows, ...(size !== undefined ? { start: Math.max(0, size - TRANSCRIPT_TAIL_BYTES) } : {}) };
  }
  /** Rows with `record`'s words in its conversation claimed by other messages. */
  private codexClaimed(record: Record): Set<number> {
    return new Set(this.records.filter(other => other !== record && other.hash === record.hash && this.samePane(other, record)
      && other.session === record.session && other.entry !== undefined).map(other => other.entry!));
  }
  /** A Claude phone message its hook settled before its row was written takes the row once it appears: the first
   * unclaimed user row with its words stamped from when it was typed to `HOOK_ROW_MS` after its hook, the rule
   * `taken` applies to hook-settled messages. Only the receipt's `landed` depends on it. */
  private async claimClaudeRow(record: Record): Promise<void> {
    const session = record.session;
    const rows = (await this.landed(record).catch(() => [] as TranscriptEntry[])).filter(row => row.hook).sort((a, b) => a.offset - b.offset);
    // Another path (`taken` for an identical message) may have given it its row meanwhile.
    if (record.entry !== undefined) { delete record.awaitingRow; return; }
    if (!record.awaitingRow || record.session !== session) return;
    const row = rows.find(row => PromptDeliveries.claudeHookRow(record, row) && !this.claudeClaimed(record, row, record));
    if (!row) return;
    this.claim(record, row, true, true); delete record.awaitingRow;
    this.save();
  }
  /** A Codex message its hook settled takes the first free row written after it was registered. */
  private async claimCodexRow(record: Record): Promise<void> {
    const { rows, start } = await this.codexRows(record);
    if (!record.awaitingRow || record.entry !== undefined) return;
    // Rows written after it have left the scanned tail: its own may be one of them, so it takes none of those left.
    if (record.cursor !== undefined && start !== undefined && record.cursor < start) { delete record.awaitingRow; return; }
    const used = this.codexClaimed(record);
    const row = rows.find(row => !used.has(row.offset) && PromptDeliveries.rowIsOwn(record, row));
    if (!row) return;
    this.claim(record, row); delete record.awaitingRow;
    this.save();
  }
  /** Whether Codex took `record`'s message: a row written after it was registered (`rowIsOwn`) that no
   * other message with these words claimed. An earlier message its hook settled whose row was not yet
   * claimed holds the first such row of its own first, but only when everything written after it is still
   * in the scanned tail: otherwise its row may be gone, and the row that is left is this message's. */
  private async takenCodex(record: Record, working: boolean): Promise<boolean> {
    const { rows, start } = await this.codexRows(record);
    const used = this.codexClaimed(record);
    let claimed = false;
    for (const other of this.records.filter(other => other !== record && other.hash === record.hash && this.samePane(other, record) && other.session === record.session
      && other.awaitingRow && other.entry === undefined && other.at < record.at).sort((a, b) => a.at - b.at)) {
      if (other.cursor === undefined || start === undefined || other.cursor < start) continue;
      const row = rows.find(row => !used.has(row.offset) && PromptDeliveries.rowIsOwn(other, row));
      if (!row) continue;
      this.claim(other, row); delete other.awaitingRow; used.add(row.offset); claimed = true;
    }
    if (claimed) this.save();
    // While a turn is running, require both the pre-send position and a fresh timestamp.
    const entry = rows.find(row => !used.has(row.offset) && (working
      ? record.cursor !== undefined && row.offset >= record.cursor && row.at !== undefined && row.at >= record.at
      : PromptDeliveries.rowIsOwn(record, row)));
    // The record may have settled (its hook came) while the transcript was read.
    if (!entry || !this.claimable(record)) return false;
    this.claim(record, entry);
    return true;
  }
  /** A Codex turn can finish without UserPromptSubmit or Stop. A long
   * turn also pushes its input out of the transcript tail. At close only,
   * check the bounded window where this particular hand-off was typed. */
  async confirmCodexHandOff(target: Target, id: string, terminal: string): Promise<void> {
    const record = this.find(id, target);
    if (!record || record.source !== "codex" || record.session !== target.session || record.terminal !== terminal
      || !PromptDeliveries.open(record)) return;
    await this.cursors.get(record);
    if (record.cursor === undefined) return;
    const rows = await transcriptEntries(record, record.cursor);
    if (!PromptDeliveries.open(record) || record.session !== target.session) return;
    // An earlier identical message may own the match. Never borrow its row.
    if (this.records.some(other => other !== record && other.session === record.session && other.hash === record.hash
      && this.samePane(other, record) && other.at <= record.at && (other.awaitingRow || this.claimable(other)))) return;
    const used = this.codexClaimed(record);
    const match = rows.reverse().find(row => row.at !== undefined && row.at >= record.at && !used.has(row.offset));
    if (!match) return;
    this.claim(record, match);
    this.settle(record);
    this.save();
  }

  /** A turn in `target`'s pane ended: the agent now takes held input or never will. */
  stopped(target: Target, terminal?: unknown): void {
    // After a Hook restart the first callback we see may be Stop.
    this.bindStarting(target, terminal);
    const at = this.now();
    this.hookPanes.add(this.paneKey(target));
    let marked = false;
    for (const record of this.records) {
      // The next pane Stop ends a failed message's chance of a late take, even across a restart.
      if (record.state === "failed") {
        if (!this.samePane(record, target) || this.expiredFailure(record) || (record.settledAt ?? record.at) >= at) continue;
      } else if (!PromptDeliveries.open(record) || !this.sameDestination(record, target) || record.at >= at) continue;
      record.stoppedAt = at; marked = true;
    }
    // Persisted: after a restart an idle pane's message is still failed or settled by its Stop.
    if (marked) this.save();
  }

  /** Called on the Hook's activity tick with a server's panes. A message
   * still held fails loudly when its pane closed, its agent restarted, or the
   * agent ended a turn and stayed idle without taking it (unless its
   * transcript shows it after all). */
  async observe(server: string, panes: Json[]): Promise<void> {
    const now = this.now();
    let changed = false;
    const pass = new Map<string, TranscriptEntry[]>();
    for (const record of this.records) {
      if (record.server !== server) continue;
      // A message its hook settled claims its row once written (a Codex one before a later identical one is
      // checked; a Claude phone message for its receipt's `landed`).
      if (record.awaitingRow) {
        if (now - (record.settledAt ?? record.at) > HOOK_ROW_MS) delete record.awaitingRow;
        else if (record.checkedAt === undefined || now - record.checkedAt >= LANDED_CHECK_MS) { record.checkedAt = now; await (record.source === "claude" ? this.claimClaudeRow(record) : this.claimCodexRow(record)); }
        continue;
      }
      // A phone message's row whose line could not be counted yet (a Hook restart, a transcript being rewritten)
      // is counted again for a few minutes after it settled.
      if (record.id && record.state === "delivered" && record.entry !== undefined && record.entryLine === undefined
        && now - (record.settledAt ?? record.at) <= LOCATE_FOR_MS) {
        if (record.checkedAt === undefined || now - record.checkedAt >= LANDED_CHECK_MS) { record.checkedAt = now; void this.locate(record).catch(() => undefined); }
        continue;
      }
      // A failed message whose own hook came late, before its row: settled when the row appears.
      if (record.state === "failed" && this.claimable(record)) {
        if (record.source === "claude" && (record.checkedAt === undefined || now - record.checkedAt >= LANDED_CHECK_MS)) {
          record.checkedAt = now;
          if (await this.taken(record, pass, true)) { this.settle(record); changed = true; }
        }
        continue;
      }
      if (record.state !== "typed" && record.state !== "queued") continue;
      const pane = panes.find(entry => entry.pane_id === record.pane);
      if (!pane || (record.terminal && pane.terminal_id !== record.terminal) || (pane.agent && pane.agent !== record.source)) {
        if (await this.taken(record, pass)) { this.settle(record); changed = true; continue; }
        if (!PromptDeliveries.open(record)) continue;
        record.state = "failed"; record.settledAt = now; changed = true;
        record.reason = pane ? "The agent in this pane restarted before it took the message." : "The agent's pane closed before it took the message.";
        continue;
      }
      if (!["idle", "done"].includes(String(pane.agent_status))) {
        record.idleSince = undefined;
        // A running turn can take a steer without a submission hook. Check the transcript
        // while it is still within reach, so the next message can use the pane.
        if ((record.source === "claude" || record.source === "codex") && (record.checkedAt === undefined || now - record.checkedAt >= LANDED_CHECK_MS)) {
          record.checkedAt = now;
          if (await this.taken(record, pass, true)) { this.settle(record); changed = true; }
        }
        continue;
      }
      record.idleSince ??= now;
      if (record.stoppedAt === undefined || now - Math.max(record.idleSince, record.stoppedAt) < DELIVERY_GIVE_UP_MS) continue;
      if (await this.taken(record, pass)) { this.settle(record); changed = true; continue; }
      // An incomplete first-turn scan cannot prove non-delivery. Keep
      // the reservation until there is positive evidence or the pane closes.
      if (record.startingScope && record.cursor === undefined) {
        const size = record.session ? await this.size(record).catch(() => undefined) : undefined;
        if (size === undefined || size > CLAUDE_SCAN_BYTES) continue;
      }
      // Settled delivered by its hook while the transcript was read: never downgraded.
      if (!PromptDeliveries.open(record)) continue;
      record.state = "failed"; record.settledAt = now; changed = true;
      record.reason = TURN_ENDED_WITHOUT_IT;
    }
    if (changed) this.save();
  }
}

/** The byte offsets of the user rows with these words that reached the conversation's transcript
 * after the message was typed: the agent took it without its hook saying so
 * (a mid-turn steer). Reads at most the last 512 KiB. */
/** The byte offsets (in the file, `start` being the buffer's own offset) of the rows in `buffer`
 * whose user text has `record`'s words, newest first. One offset per row. */
export function matchingOffsets(buffer: Buffer, start: number, record: { hash: string; at: number }, receipt = false): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [], items: TranscriptEntry[] = [];
  // A Codex rollout writes each user turn twice, as a `user_message` event and a user `response_item`:
  // the event alone is the turn. Only a thread materialized from Codex 0.155's history has items without events.
  let events = false;
  const lines = buffer.toString("utf8").split("\n");
  let offset = start + buffer.length;
  // A materialized Codex thread writes input the agent holds in its queue as a `phrenQueued` row, and a content-free
  // `phren_queue_consumed` row with the same key once the agent takes it. The scan runs newest first, so a queued
  // row's marker, written after it, is seen before it: only a queued row whose marker came counts as taken.
  const consumed = new Set<string>();
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    offset -= Buffer.byteLength(line) + (index < lines.length - 1 ? 1 : 0);
    if (line.includes('"phren_queue_consumed"')) {
      try { const marker = object(JSON.parse(line)); if (marker.type === "phren_queue_consumed" && typeof marker.key === "string") consumed.add(marker.key); } catch { /* a cut line */ }
      continue;
    }
    // Only a row that can carry user text is parsed: the scan reads the whole tail now, not just its newest rows.
    // A tool result, whose pictures can run to megabytes, never does.
    if ((!line.includes('"user') || line.includes('"tool_use_id"')) && !line.includes("queue-operation")) continue;
    let row: Json;
    try { row = object(JSON.parse(line)); } catch { continue; }
    if (row.phrenQueued === true && row.type === "response_item" && !(typeof row.phrenQueueKey === "string" && consumed.has(row.phrenQueueKey))) continue;
    // Rows are not in time order: Claude writes a queued message's attachment rows, stamped when it was
    // typed, after the queue removal that took it. An older row is skipped, never the end of the scan,
    // or a message typed after an earlier queued one is never found (seen 2026-10-17: taken, reported failed).
    const payload = object(row.payload), item = row.type === "response_item" && payload.type === "message";
    if (row.type === "event_msg" && payload.type === "user_message") events = true;
    const stamp = Date.parse(String(row.timestamp ?? ""));
    if (Number.isFinite(stamp) && stamp < record.at - 5_000) continue;
    // One entry per row, even when its content repeats the words.
    if (!userTexts(row).some(text => promptHash(text) === record.hash)) continue;
    const promptEntryId = claudePromptIdentity(row, row);
    (item ? items : entries).push({ offset, hook: row.type === "user", ...(Number.isFinite(stamp) ? { at: stamp } : {}),
      ...(receipt ? { digest: createHash("sha256").update(line).digest("hex") } : {}),
      ...(typeof row.uuid === "string" && row.uuid && row.uuid.length <= 100 ? { uuid: row.uuid } : {}), ...(promptEntryId ? { promptEntryId } : {}) });
  }
  if (!events) return [...entries, ...items].sort((a, b) => b.offset - a.offset);
  // The event is the turn, but the conversation stream shows the user item Codex wrote just before it (the event is
  // not shown): each event names, as `shown`, the nearest earlier item with these words no later event took.
  const taken = new Set<number>();
  return entries.map(entry => {
    const item = items.filter(candidate => candidate.offset < entry.offset && !taken.has(candidate.offset)).sort((a, b) => b.offset - a.offset)[0];
    if (!item) return entry;
    taken.add(item.offset);
    return { ...entry, shown: item.offset, ...(item.digest ? { digest: item.digest } : {}) };
  });
}

/** The transcript of the pane's own account: after an account switch two Claude homes hold the same conversation. */
const recordPath = (record: { source: Provider; session: string; server?: string; pane?: string }) => record.server && record.pane
  ? targetTranscriptPath({ server: record.server, pane: record.pane, source: record.source, session: record.session }) : transcriptPath(record.source, record.session);

export async function transcriptSize(record: { source: Provider; session: string; server?: string; pane?: string }): Promise<number | undefined> {
  // A Codex 0.155 thread's copy is read as it stands: finding the transcript first appends what the thread store
  // holds now, which may already be this message, and a failed append must not read as an empty conversation.
  const copy = record.source === "codex" && sessionId.safeParse(record.session).success
    ? await stat(materializedPath(record.session)).catch(() => undefined) : undefined;
  if (copy) return copy.size;
  try {
    const file = await recordPath(record);
    // Its copy made just now holds both older messages and maybe this one: no position tells them apart,
    // so only a row stamped after registration (a user row with its creation time) can confirm it.
    return file === materializedPath(record.session) ? undefined : (await stat(file)).size;
  } catch (error) {
    // A conversation not written yet (a new Codex thread) has nothing before its first row.
    return error instanceof BridgeError && object(error.details).code === "transcript-unavailable" ? 0 : undefined;
  }
}

/** The 0-based line of the row starting at byte `offset`: the newlines before it, as the transcript index counts
 * rows (transcript-index.ts), so it is the `line` the conversation stream gives that row. */
export async function transcriptLine(record: { source: Provider; session: string; server?: string; pane?: string; hash?: string; entryDigest?: string },
  offset: number, uuid?: string, version?: (value: ReceiptVersion) => void): Promise<number | undefined> {
  const path = await recordPath(record);
  return withTranscriptIndex(path, async (file, index) => {
    if (version) version({ file: path, stamp: receiptStamp(await file.stat({ bigint: true })) });
    const line = await index.lineAtOffset(file, offset);
    if (line === undefined || (!uuid && !record.hash && !record.entryDigest)) return line;
    const limit = offset < index.size ? index.size : (await file.stat()).size;
    if (!uuid) {
      // Hash only the displayed row. Older claims have the prompt hash alone, so parse
      // those within the same window that originally found the row.
      const digest = createHash("sha256"), buffer = Buffer.alloc(65_536), parts: Buffer[] = [];
      for (let position = offset; position < limit;) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, limit - position), position);
        if (!bytesRead) return undefined;
        const chunk = buffer.subarray(0, bytesRead), end = chunk.indexOf(10);
        const bytes = end < 0 ? chunk : chunk.subarray(0, end);
        if (record.entryDigest) digest.update(bytes);
        else {
          if (position - offset + bytes.length > CLAUDE_SCAN_BYTES) return undefined;
          parts.push(Buffer.from(bytes));
        }
        if (end >= 0) break;
        position += bytesRead;
      }
      if (record.entryDigest) return digest.digest("hex") === record.entryDigest ? line : undefined;
      let row: Json;
      try { row = object(JSON.parse(Buffer.concat(parts).toString("utf8"))); } catch { return undefined; }
      return userTexts(row).some(text => promptHash(text) === record.hash) ? line : undefined;
    }
    // Claude writes the uuid after the message. Stop at this row's newline even if a later row matches.
    const needle = Buffer.from(`"uuid":"${uuid}"`), buffer = Buffer.alloc(65_536 + needle.length);
    let overlap = 0;
    for (let position = offset; position < limit;) {
      const { bytesRead } = await file.read(buffer, overlap, Math.min(65_536, limit - position), position);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, overlap + bytesRead), end = chunk.indexOf(10);
      if ((end < 0 ? chunk : chunk.subarray(0, end)).includes(needle)) return line;
      if (end >= 0) break;
      overlap = Math.min(chunk.length, needle.length - 1);
      chunk.copy(buffer, 0, chunk.length - overlap);
      position += bytesRead;
    }
    return undefined;
  });
}

/** The stretches of a transcript a scan reads, in file order: its tail, and `CLAUDE_SCAN_BYTES` from each of
 * the newest `CLAUDE_SCAN_MESSAGES` cursors, joined where they meet. Each holds whole rows only. */
async function transcriptStretches(file: FileHandle, cursors: (number | undefined)[]): Promise<{ start: number; buffer: Buffer }[]> {
  const size = (await file.stat()).size;
  if (!size) return [];
  const spans = [{ start: Math.max(0, size - TRANSCRIPT_TAIL_BYTES), end: size }];
  const newest = [...new Set(cursors)].filter((cursor): cursor is number => cursor !== undefined && cursor < size).sort((a, b) => b - a);
  for (const start of newest.slice(0, CLAUDE_SCAN_MESSAGES)) spans.push({ start, end: Math.min(size, start + CLAUDE_SCAN_BYTES) });
  const joined: typeof spans = [];
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    const last = joined.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end); else joined.push(span);
  }
  const stretches: { start: number; buffer: Buffer }[] = [];
  for (const { start, end } of joined) {
    // From the byte before, so a row starting exactly at `start` is told from a cut one.
    const from = Math.max(0, start - 1), buffer = Buffer.alloc(end - from);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, from);
    const first = start > 0 ? buffer.indexOf(10) + 1 : 0, last = end < size ? buffer.lastIndexOf(10) + 1 : bytesRead;
    if ((start === 0 || first > 0) && last > first) stretches.push({ start: from + first, buffer: buffer.subarray(first, last) });
  }
  return stretches;
}

/** The queue and user rows a phone message's identity can be read from, each with the byte offset it starts at, for
 * each stretch of a Claude transcript. Other rows, and tool results with their pictures, are skipped by their bytes. */
async function claudeQueueRows(file: string, cursors: (number | undefined)[]): Promise<ClaudeQueueRow[][]> {
  const handle = await open(file, "r");
  try {
    return (await transcriptStretches(handle, cursors)).map(({ start, buffer }) => {
      const rows: ClaudeQueueRow[] = [];
      for (let from = 0; from < buffer.length;) {
        const newline = buffer.indexOf(10, from), end = newline < 0 ? buffer.length : newline, line = buffer.subarray(from, end);
        if (line.includes('"queue-operation"') || (line.includes('"user"') && !line.includes('"tool_use_id"'))) {
          try { rows.push({ offset: start + from, raw: object(JSON.parse(line.toString("utf8"))) }); } catch { /* malformed or cut row */ }
        }
        from = end + 1;
      }
      return rows;
    });
  } finally { await handle.close(); }
}

/** The words of each user turn, or message taken mid-turn, a Claude conversation got since `record` was typed. */
async function claudeTurnsSince(record: { source: Provider; session: string; at: number; cursor?: number }): Promise<string[]> {
  const file = await open(await recordPath(record), "r");
  try {
    return (await transcriptStretches(file, [record.cursor])).flatMap(({ start, buffer }) => {
      const turns: string[] = [];
      let offset = start;
      for (const line of buffer.toString("utf8").split("\n")) {
        const at = offset;
        offset += Buffer.byteLength(line) + 1;
        if ((!line.includes('"user"') || line.includes('"tool_use_id"')) && !line.includes('"queue-operation"')) continue;
        let row: Json;
        try { row = object(JSON.parse(line)); } catch { continue; }
        const stamp = Date.parse(String(row.timestamp ?? ""));
        if (row.isSidechain === true || (stamp < record.at - ENTRY_SLACK_MS || !(stamp >= record.at || (record.cursor !== undefined && at >= record.cursor)))) continue;
        turns.push(...userTexts(row).map(promptKey));
      }
      return turns;
    });
  } finally { await file.close(); }
}

/** The words of a user turn: what a phone message submitted as that turn matches by. */
function claudeUserText(raw: Json): string | undefined {
  if (raw.type !== "user" || raw.isMeta === true || raw.isSidechain === true) return undefined;
  const content = object(raw.message).content;
  const text = typeof content === "string" ? content
    : objects(content).filter(block => block.type === "text" && typeof block.text === "string").map(block => String(block.text)).join("\n");
  return promptKey(text) ? text : undefined;
}

async function transcriptEntries(record: { source: Provider; session: string; hash: string; at: number; cursor?: number; startingScope?: string }, cursor?: number): Promise<TranscriptEntry[]> {
  const file = await open(await recordPath(record), "r");
  try {
    // A long first turn can push its prompt out of the tail before Stop
    // supplies a session. Read from the start too, but keep the timestamp
    // check: a scan offset is not proof that the row belongs to this send.
    if (record.source === "claude" || (record.startingScope && cursor === undefined)) {
      const from = record.cursor ?? (record.startingScope ? 0 : undefined);
      return (await transcriptStretches(file, [from])).flatMap(({ start, buffer }) => matchingOffsets(buffer, start, record, true));
    }
    const size = (await file.stat()).size, start = cursor ?? Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    if (start >= size) return [];
    const buffer = Buffer.alloc(Math.min(size - start, TRANSCRIPT_TAIL_BYTES));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    return matchingOffsets(buffer.subarray(0, bytesRead), start, record, true);
  } finally { await file.close(); }
}

/** A transcript row's user-typed text: Claude's user rows, Codex's
 * user_message events and user response items. */
export function userTexts(row: Json): string[] {
  const texts: string[] = [];
  const blocks = (content: unknown) => {
    if (typeof content === "string") texts.push(content);
    else for (const block of objects(content)) if (typeof block.text === "string") texts.push(block.text);
  };
  if (row.type === "user" && !row.isMeta) blocks(object(row.message).content);
  // Claude Code takes a message typed mid-turn out of its queue into the running turn:
  // `enqueue` when typed, then `remove` (not `dequeue`, which starts a turn of its own) with the same words.
  // A `remove` also drops input without the agent seeing it (reason "cleared_on_cancel"): only these reasons mean it was taken.
  if (row.type === "queue-operation" && row.operation === "remove" && typeof row.content === "string"
    && (row.reason === "absorbed_mid_turn" || row.reason === "delivered_to_agent")) texts.push(row.content);
  const payload = object(row.payload);
  if (payload.type === "user_message" && typeof payload.message === "string") texts.push(payload.message);
  if (payload.type === "message" && payload.role === "user") blocks(payload.content);
  return texts;
}
