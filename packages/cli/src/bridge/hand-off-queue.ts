import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readFile, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { atomicInPrivateDir, BridgeError, bridgeRoot, type Json, type Target, targetSchema, computerName } from "./protocol.js";
import { automaticHandOff, deliveryIdSchema } from "./prompt-once.js";
import { agentNotReady } from "./terminal.js";
import { unverifiedReason, type DeliveryStatus } from "./prompt-deliveries.js";
import { ciDigest, ciFailureSchema, type CiFailure } from "./ci-failure-contract.js";

export const queuedHandOffSchema = z.object({
  target: targetSchema, text: z.string().min(1).max(32768).refine(t => !/[\x00-\x08\x0b-\x1f\x7f]/.test(t)),
  mode: z.enum(["queue", "now"]).optional(), replaceQueued: z.boolean().optional(),
  senderId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  deliveryId: deliveryIdSchema, origin: targetSchema.optional(), originComputer: computerName.optional(),
}).strict();
const rowSchema = queuedHandOffSchema.extend({
  deliveryId: deliveryIdSchema.unwrap(), terminal: z.string().min(1).max(200),
  state: z.enum(["queued", "attempting", "delivered", "uncertain", "failed"]),
  createdAt: z.string().datetime(), updatedAt: z.string().datetime(), error: z.string().max(500).optional(),
  interruptedAt: z.string().datetime().optional(),
  notified: z.boolean().optional(),
  ciFailure: ciFailureSchema.optional(),
  ciContentHash: ciDigest.optional(),
});
type Row = z.infer<typeof rowSchema>;
export interface QueueOptions {
  interrupt?: (target: Target, terminal: string) => Promise<boolean>;
  validate: (target: Target) => Promise<Json>;
  send: (target: Target, text: string, deliveryId: string, typing: () => Promise<void>, sessionTerminal?: string) => Promise<Json>;
  forward?: (target: Target, text: string, deliveryId: string) => Promise<{ delivered: boolean } | undefined>;
  notify?: (target: Target, text: string, deliveryId: string, computer: string) => Promise<Json>;
  /** The conversation the target's pane shows now, and its terminal. */
  current?: (target: Target) => Promise<{ session: string; terminal: unknown } | undefined>;
  /** What became of the message typed under `deliveryId` (prompt-deliveries.ts): an agent whose
   * UserPromptSubmit comes after the send returned settles it there, later. */
  delivery?: (target: Target, deliveryId: string) => DeliveryStatus;
  /** Whether the words themselves are in the target's conversation since they were typed, asked before a sender
   * hears that a message went wrong. */
  arrived?: (target: Target, deliveryId: string, text: string) => Promise<boolean>;
  /** Verify uncertain Codex input against the recorded transcript position before closing. */
  confirmCodex?: (target: Target, deliveryId: string, terminal: string) => Promise<void>;
  /** Whether text typed into the target's pane is still waiting to be taken. Nothing more is typed
   * there until it is: a second paste would land in the same input line, after the first. */
  inFlight?: (target: Target) => boolean;
  /** Whether the message typed under `deliveryId` may still be taken: held, and not past the time a pane
   * that sends no hooks is given (prompt-deliveries.ts `held`). */
  held?: (target: Target, deliveryId: string) => boolean;
  /** Whether the target's agent takes a typed prompt now (session-activity.ts `takesPrompt`): idle or
   * done, or a Claude turn that ended while its background agents run on, which Herdr reads working.
   * With `midTurn` a working Claude counts too: it holds typed text in its own queue
   * (`takesHandOff`). Without this option, only an idle or done pane is typed into. */
  ready?: (target: Target, pane: Json, immediate: boolean, midTurn: boolean) => Promise<boolean>;
  /** The target's name as its owner knows it, for the notice of a hand-off that failed. */
  label?: (target: Target, pane: Json) => Promise<string | undefined>;
  now?: () => number;
  root?: string;
}
const DAY = 86_400_000;
/** A compacting agent takes a message minutes late: a sender hears "uncertain" only after this long. */
export const UNVERIFIED_NOTICE_MS = 3 * 60_000;
/** The state a sender is told: a typed message the Hook only could not check has not failed. */
const toldState = (row: Row): Row["state"] => row.state === "failed" && unverifiedReason(row.error) ? "uncertain" : row.state;
const MAX_QUEUED_CI_FAILURES = 32;
/** Settled rows (and notice tombstones) are kept this long, so a late retry of
 * an old delivery id still replays instead of typing again. */
export const HAND_OFF_RETENTION_MS = 7 * DAY;
/** A hand-off waits as long as its session lives: a gone session fails it at the
 * next look. This bound is for a session that stays open and never takes it; a
 * lead's turn, or its background work, can run for hours. Failing a row also
 * frees the pane's one delivery slot, so a stuck row cannot block later ones. */
export const HAND_OFF_QUEUE_TIMEOUT_MS = 12 * 60 * 60 * 1000;
/** A sender hears that its message still waits after this long, once: it stays queued, and arrives later. */
export const HAND_OFF_WAITING_NOTICE_MS = 10 * 60_000;
/** At most this many rows stay on disk; the oldest settled rows go first. */
export const HAND_OFF_MAX_ROWS = 512;
const settled = (row: Row) => row.state !== "queued" && row.state !== "attempting";
/** A row follows its pane's conversation, so it is found by pane. */
const samePane = (a: Target, b: Target) => ["server", "workspace", "tab", "pane", "source"].every(key => a[key as keyof Target] === b[key as keyof Target]);

function replaces(row: Row, older: Row): boolean {
  if (older.state !== "queued" || older.ciFailure || older.terminal !== row.terminal ||
      !samePane(row.target, older.target) || row.target.session !== older.target.session ||
      row.originComputer !== older.originComputer) return false;
  if (row.origin) return !!older.origin && samePane(row.origin, older.origin) && row.origin.session === older.origin.session;
  return !older.origin && !!row.senderId && row.senderId === older.senderId;
}

/** Whether the row may be typed while the agent works. Not a slash command (it opens a menu there), a
 * move's request (its reply is read from the turn it starts), a CI failure (its transport is
 * session-addressed) or a "now" message (which stops the turn instead). */
const midTurn = (row: Row) => row.mode !== "now" && !row.ciFailure && !row.text.trimStart().startsWith("/") && !row.deliveryId.startsWith("move-");

const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

/** What the sender reads about a hand-off that did not (or may not) have arrived: which session, which
 * message and why, since an id alone says nothing to whoever sent a dozen. One line. */
function notice(row: Row, label?: string): string {
  const first = oneLine(row.text.trimStart().split("\n", 1)[0], 120);
  return `Hand-off ${row.deliveryId}: ${row.interruptedAt ? "interrupted, then " : ""}${toldState(row)}. ${label ? `To ${label}` : "Message"}: "${first}"${row.error ? ` (${oneLine(row.error, 300)})` : ""}`;
}
/** What the sender reads about messages that still wait. */
function waitingNotice(rows: Row[], label?: string): string {
  const first = oneLine(rows[0].text.trimStart().split("\n", 1)[0], 120), others = rows.length - 1;
  return `Hand-off ${rows[0].deliveryId}: still waiting after ${HAND_OFF_WAITING_NOTICE_MS / 60_000} minutes. ${label ? `To ${label}` : "Message"}: "${first}"${
    others ? ` and ${others} more of yours` : ""}. The session has not been ready to take a message; the queue keeps the order and delivers at the next chance. Do not send it again.`;
}
const NOTICE_ID = /^handoff-notice-[a-f0-9]{40}$/;
/** An older Hook still announces deliveries. The word starts a turn in the sender's chat, so it is taken and dropped. */
const deliveredNotice = (id: string, text: string) => NOTICE_ID.test(id) && /^Hand-off [A-Za-z0-9_-]{8,64}: (?:interrupted, then )?delivered\.$/.test(text);

/** A durable outbox on the receiving Hook. Persist 'attempting' before input,
 * so a crash in the input/ack gap recovers as uncertain, never as a retry.
 * Tombstones are retained for HAND_OFF_RETENTION_MS, so a retried delivery id
 * replays instead of typing a second time; a queued or attempting row is never
 * pruned. The sweep runs on enqueue and at most daily from tick(). */
export class HandOffQueue {
  private pending: Promise<unknown> = Promise.resolve();
  private root: string;
  private now: () => number;
  /** The terminal each local sender of an unverified message had, until it is told. */
  private readonly senderTerminals = new Map<string, string>();
  private lastPrune = -Infinity;
  private ticking?: Promise<void>;
  constructor(private options: QueueOptions) { this.root = options.root ?? path.join(bridgeRoot(), "hand-offs"); this.now = options.now ?? Date.now; }
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const result = this.pending.then(run); this.pending = result.catch(() => {}); return result;
  }
  private file(id: string) { return path.join(this.root, `${deliveryIdSchema.unwrap().parse(id)}.json`); }
  private async save(row: Row) {
    row.updatedAt = new Date(this.now()).toISOString();
    const file = this.file(row.deliveryId);
    await atomicInPrivateDir(file, rowSchema.parse(row));
    // Ensure the renamed entry survives a host crash as well as a service restart.
    // Windows refuses fsync on a read-only handle (EPERM) and on directories.
    if (process.platform !== "win32") for (const target of [file, this.root]) {
      const handle = await open(target, "r"); try { await handle.sync(); } finally { await handle.close(); }
    }
  }
  /** Beside the record, never in it: an older Hook refuses a record with a field it does not know. */
  private labelFile(id: string) { return this.file(id).replace(/\.json$/, ".label"); }
  /** Beside the record for the same reason: its sender has been told that it still waits. */
  private waitingFile(id: string) { return this.file(id).replace(/\.json$/, ".waiting"); }
  private async noticeOf(row: Row): Promise<string> {
    return notice(row, oneLine(await readFile(this.labelFile(row.deliveryId), "utf8").catch(() => ""), 80) || undefined);
  }
  private async read(id: string): Promise<Row | undefined> {
    const file = this.file(id), info = await lstat(file).catch(error => {
      if (error.code === "ENOENT") return undefined; throw error;
    });
    if (!info) return undefined;
    if (!info.isFile() || info.isSymbolicLink() || info.size > 100_000) throw new BridgeError(409, "The hand-off record cannot be read safely.");
    const row = rowSchema.parse(JSON.parse(await readFile(file, "utf8")));
    if (row.state === "attempting") { row.state = "uncertain"; row.error = "The Hook restarted before delivery was confirmed."; await this.save(row); }
    await this.follow(row);
    return row;
  }
  /** An uncertain row takes the outcome its typed message came to: delivered once the agent's
   * UserPromptSubmit came, failed (with why) once the Hook knows the agent will not take it. A
   * failed row still turns delivered when the agent takes the message late. */
  private async follow(row: Row): Promise<void> {
    if ((row.state !== "uncertain" && row.state !== "failed") || !this.options.delivery) return;
    const known = this.options.delivery(row.target, row.deliveryId);
    if (known.state === "delivered") { row.state = "delivered"; delete row.error; await this.save(row); }
    else if (known.state === "failed" && row.state === "uncertain") {
      if (await this.reached(row)) return;
      row.state = "failed"; row.error = (known.reason ?? "The agent did not take the message.").slice(0, 500); await this.save(row);
    }
  }
  /** Settles a row whose words are in the conversation after all. */
  private async reached(row: Row): Promise<boolean> {
    if (!await this.options.arrived?.(row.target, row.deliveryId, row.text).catch(() => false)) return false;
    row.state = "delivered"; delete row.error; await this.save(row);
    return true;
  }
  /** Uncertain only while the agent may still take it: its typed message is held, not yet settled, and
   * in a pane whose hooks will settle it or typed only moments ago. Past that the sender hears "uncertain". */
  private stillHeld(row: Row): boolean {
    return row.state === "uncertain" && !!this.options.held?.(row.target, row.deliveryId);
  }
  private async rows(): Promise<Row[]> {
    const names = await readdir(this.root).catch(error => { if (error.code === "ENOENT") return []; throw error; });
    const rows: Row[] = [];
    for (const name of names.sort()) if (/^[A-Za-z0-9_-]{8,64}\.json$/.test(name)) {
      const row = await this.read(name.slice(0, -5)); if (row) rows.push(row);
    }
    return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.deliveryId.localeCompare(b.deliveryId));
  }
  /** Drops settled rows past retention, then the oldest settled rows over the
   * cap (those still owing their sender a notice last). Returns what is kept. */
  private async prune(rows: Row[]): Promise<Row[]> {
    this.lastPrune = this.now();
    const now = this.now(), drop = new Set<string>();
    for (const row of rows) if (settled(row) && now - Date.parse(row.updatedAt) > HAND_OFF_RETENTION_MS) drop.add(row.deliveryId);
    let excess = rows.length - drop.size - HAND_OFF_MAX_ROWS;
    if (excess > 0) {
      const owesNotice = (row: Row) => (row.origin && !row.notified ? 1 : 0);
      const candidates = rows.filter(row => settled(row) && !drop.has(row.deliveryId))
        .sort((a, b) => owesNotice(a) - owesNotice(b) || a.updatedAt.localeCompare(b.updatedAt) || a.deliveryId.localeCompare(b.deliveryId));
      for (const row of candidates) { if (excess-- <= 0) break; drop.add(row.deliveryId); }
    }
    for (const id of drop) for (const file of [this.labelFile(id), this.waitingFile(id), this.file(id)]) await unlink(file).catch(error => { if (error.code !== "ENOENT") throw error; });
    return drop.size ? rows.filter(row => !drop.has(row.deliveryId)) : rows;
  }
  private reply(row: Row): Json {
    const typed = this.stillHeld(row) && this.options.delivery?.(row.target, row.deliveryId).state === "queued";
    return { submitted: row.state === "delivered", ok: row.state === "delivered" || row.state === "queued", delivered: row.state === "delivered", queued: row.state === "queued",
      deliveryId: row.deliveryId, state: typed ? "typed" : row.interruptedAt && row.state === "queued" ? "interrupted" : toldState(row), target: row.target,
      ...(row.interruptedAt ? { interrupted: true, interruptedAt: row.interruptedAt } : {}),
      ...(toldState(row) === "uncertain" ? { deliveryUncertain: true } : {}), ...(row.error ? { error: row.error } : {}) };
  }
  /** `followPane`: a Hook's own notice is for the pane that asked, whichever conversation it shows by then. Anyone
   * else named a conversation, and a pane that shows another one refuses the message instead of handing it on. */
  enqueue(input: unknown, options: { followPane?: boolean } = {}): Promise<Json> {
    return this.serial(async () => {
      const data = queuedHandOffSchema.parse(input), id = data.deliveryId ?? randomUUID().replaceAll("-", "");
      const prior = await this.read(id);
      if (prior) {
        if (prior.ciFailure || !samePane(prior.target, data.target) || prior.text !== data.text) throw new BridgeError(409, "This message id was already used for a different message.");
        return { ...this.reply(prior), replayed: true };
      }
      if (deliveredNotice(id, data.text)) return { submitted: true, ok: true, delivered: true, queued: false, deliveryId: id, state: "delivered", target: data.target };
      return this.enqueueNew({ ...data, deliveryId: id }, undefined, options.followPane === true || NOTICE_ID.test(id));
    });
  }
  enqueueCiFailure(ciFailure: CiFailure, deliveryId: string, text: string, ciContentHash: string, target: Target, terminal: string): Promise<Json> {
    return this.serial(async () => {
      const prior = await this.read(deliveryId);
      if (prior) {
        if (prior.ciContentHash !== ciContentHash) throw new BridgeError(409, "This CI event id was already used for a different report.", { code: "ci-event-conflict" });
        return { deliveryId, state: prior.state, replayed: true };
      }
      if ((await this.rows()).filter(row => row.ciFailure && row.state === "queued").length >= MAX_QUEUED_CI_FAILURES) {
        throw new BridgeError(429, "The CI hand-off queue is full. Retry later.", { code: "ci-queue-full" });
      }
      const result = await this.enqueueNew({ target, text, deliveryId, ciFailure, ciContentHash }, terminal);
      return { deliveryId, state: result.state };
    });
  }
  ciFailures(target: Target): Promise<Json> {
    return this.serial(async () => ({
      failures: (await this.rows()).reverse()
        .filter(row => row.ciFailure && row.target.source === target.source && row.target.session === target.session)
        .slice(0, 20).map(row => ({ ...row.ciFailure, deliveryId: row.deliveryId, state: row.state, createdAt: row.createdAt })),
    }));
  }
  private async enqueueNew(data: Omit<Row, "terminal" | "createdAt" | "updatedAt" | "state">, sessionTerminal?: string, followPane = false): Promise<Json> {
    const row = { ...data } as Row;
    const pane = await this.validate(row, followPane).catch(error => {
      if (sessionTerminal && error instanceof BridgeError && [404, 409].includes(error.status)) {
        throw new BridgeError(404, "The registered CI origin is no longer live.", { code: "ci-session-not-found" });
      }
      throw error;
    });
    if (sessionTerminal && pane.terminal_id !== sessionTerminal) {
      throw new BridgeError(404, "The registered CI origin is no longer live.", { code: "ci-session-not-found" });
    }
    if (typeof pane.terminal_id !== "string") throw new BridgeError(409, "This agent has no terminal binding.");
    const at = new Date(this.now()).toISOString();
    Object.assign(row, { terminal: pane.terminal_id, state: "queued", createdAt: at, updatedAt: at });
    if (row.replaceQueued && !row.origin && !row.senderId) throw new BridgeError(409, "Cannot replace another sender's messages.");
    await this.save(row);
    if (row.origin) {
      const label = await this.options.label?.(row.target, pane).catch(() => undefined);
      if (label) await atomicInPrivateDir(this.labelFile(row.deliveryId), label).catch(() => undefined);
    }
    const older = (await this.prune(await this.rows())).filter(other => other.deliveryId !== row.deliveryId);
    if (row.replaceQueued) for (const other of older) {
      if (!replaces(row, other)) continue;
      other.state = "failed";
      other.error = "Replaced by a newer hand-off from the same sender.";
      other.notified = true; // The sender asked for it.
      await this.save(other);
    }
    const ahead = older.some(other => samePane(other.target, row.target) && other.state === "queued" &&
      (row.mode !== "now" || other.mode === "now"));
    if (!ahead) { await this.attempt(row, pane); await this.follow(row); }
    return this.reply(row);
  }
  /**
   * Runs `action` only while the message `id` for `target` has not been typed: its row is still queued,
   * or not made yet. Under the queue's lock, so a sweep cannot type it between the check and the action
   * (a move's "stop and hand off now" sends Escape this way: before the request is typed, never into the
   * hand-off it asked for). Otherwise answers the row's state. `action` gets the row (when made): the
   * terminal it was queued for, and the conversation it is for now (it follows one that replaced the first
   * in the same terminal).
   */
  whileQueued(id: string, target: Target, action: (row?: { terminal: string; session?: string }) => Promise<void>): Promise<{ ran: true } | { ran: false; state: Row["state"] }> {
    return this.serial(async () => {
      const row = await this.read(id);
      if (row && !samePane(row.target, target)) throw new BridgeError(404, "No hand-off with this id and target.");
      if (row && row.state !== "queued") return { ran: false as const, state: row.state };
      await action(row ? { terminal: row.terminal, ...(row.target.session ? { session: row.target.session } : {}) } : undefined);
      return { ran: true as const };
    });
  }
  /**
   * Takes back the message `id` for `target` while it is still queued, never typed: its row fails with
   * `reason`, and no sweep types it later (a move whose hand-off wait ended no longer wants its request in the
   * old agent). Answers the row's state after: `failed` once withdrawn, else what it already came to
   * (`delivered`: the agent took it), or undefined when there is no such row.
   */
  withdraw(id: string, target: Target | undefined, reason: string): Promise<Row["state"] | undefined> {
    return this.serial(async () => {
      const row = await this.read(id);
      // A restarted scheduler may have only the reservation's run ID.
      if (!row || (target ? !samePane(row.target, target) : !id.startsWith("schedule-"))) return undefined;
      if (row.state === "queued") { row.state = "failed"; row.error = reason.slice(0, 500); await this.save(row); }
      return row.state;
    });
  }
  status(id: string, target: Target): Promise<Json> {
    return this.serial(async () => { const row = await this.read(id); if (!row || !samePane(row.target, target)) throw new BridgeError(404, "No hand-off with this id and target."); return this.reply(row); });
  }
  /** Validates the row's target. When the pane's conversation was replaced
   * in the same terminal (a Codex thread change, a Claude /clear), the row
   * follows it: a queued message is for the pane, not for a conversation
   * that is no longer there. Saved by the caller's next state change. */
  private async validate(row: Row, followPane = true): Promise<Json> {
    try { return await this.options.validate(row.target); } catch (error) {
      if (!followPane || row.mode === "now" || row.replaceQueued || row.ciFailure || !(error instanceof BridgeError) || error.status !== 409 || !this.options.current) throw error;
      const now = await this.options.current(row.target).catch(() => undefined);
      if (!now || now.session === row.target.session || (row.terminal && now.terminal !== row.terminal)) throw error;
      row.target = { ...row.target, session: now.session };
      return await this.options.validate(row.target);
    }
  }
  private async attempt(row: Row, pane?: Json): Promise<void> {
    if (row.ciFailure && !row.ciContentHash) {
      row.state = "failed"; row.error = "This CI failure had no verified submission origin."; await this.save(row); return;
    }
    const initial = !!pane;
    const session = row.target.session;
    try { pane ??= await this.validate(row); if (row.target.session !== session) await this.save(row); } catch (error) {
      if (error instanceof BridgeError && [404, 409].includes(error.status)) { row.state = "failed"; row.error = error.message.slice(0, 500); await this.save(row); }
      return; // Offline is not gone and does not discard a queued message.
    }
    if (pane.terminal_id !== row.terminal) { row.state = "failed"; row.error = "The worker's terminal changed before delivery."; await this.save(row); return; }
    const ready = this.options.ready ? await this.options.ready(row.target, pane, row.mode === "now", midTurn(row)).catch(() => undefined)
      : ["idle", "done"].includes(String(pane.agent_status));
    if (!ready) {
      // Only the original request can stop a turn. A sweep or replay might see a different turn.
      if (initial && ready === false && row.mode === "now" && pane.agent_status === "working" && this.options.interrupt) {
        try {
          if (await this.options.interrupt(row.target, row.terminal)) row.interruptedAt = new Date(this.now()).toISOString();
        } catch (error) {
          row.state = "failed";
          row.error = (error instanceof Error ? error.message : "Interrupt failed.").slice(0, 500);
        }
        await this.save(row);
      }
      return;
    }
    // Herdr reads a pane idle for a few seconds after a prompt was submitted, while the agent runs its
    // hooks; typing the next message then left both in the input line (2026-10-17, five 5 s apart).
    if (this.options.inFlight?.(row.target)) {
      // Never combine two pastes. A new steer should report this obstruction
      // to its sender while the turn is still running. Preserve queued notices.
      if (initial && midTurn(row) && row.target.source === "codex" && pane.agent_status === "working" && !automaticHandOff(row.deliveryId)) {
        row.state = "failed";
        row.error = "An earlier send to this Codex pane is still unconfirmed. Check the conversation before sending more.";
        await this.save(row);
      }
      return;
    }
    let typed = false;
    try {
      const persistAttempt = async () => {
        row.state = "attempting"; await this.save(row); typed = true;
      };
      const delivery = [row.target, row.text, row.deliveryId, persistAttempt] as const;
      const result = row.ciFailure ? await this.options.send(...delivery, row.terminal) : await this.options.send(...delivery);
      // A transport acknowledgement cannot override a pending submission.
      const receipt = this.options.delivery?.(row.target, row.deliveryId);
      row.state = (!receipt || receipt.state === "delivered") && result.delivered === true && result.deliveryUncertain !== true && result.unsubmitted !== true ? "delivered" : "uncertain";
    } catch (error) {
      if (agentNotReady(error) || (error instanceof BridgeError && error.details?.code === "hand-off-busy")) row.state = "queued"; // Herdr guarantees no input was written.
      else if (error instanceof BridgeError && error.details?.promptNotSent === true && (row.ciFailure || [404, 409, 422].includes(error.status))) {
        row.state = [404, 409, 422].includes(error.status) ? "failed" : "queued";
      } else if (!typed) {
        if (!(error instanceof BridgeError) || ![404, 409, 422].includes(error.status)) return;
        row.state = "failed";
      } else row.state = "uncertain";
      row.error = (error instanceof Error ? error.message : "Delivery failed.").slice(0, 500);
    }
    if (row.state === "delivered") delete row.error;
    await this.save(row);
  }
  /** Coalesced: the Hook calls this every 5 s whether or not the last tick
   * finished, and queuing each behind the lock would hold every enqueue and
   * status behind a backlog that grows faster than a slow tick drains it. */
  tick(): Promise<void> {
    return this.ticking ??= this.sweep().finally(() => { this.ticking = undefined; });
  }
  private async sweep(): Promise<void> {
    const waiting: { rows: Row[]; text: string; id: string }[] = [];
    const remote = await this.serial(async () => {
      let rows = await this.rows();
      if (this.now() - this.lastPrune >= DAY) rows = await this.prune(rows);
      const attempted = new Set<string>(), remote: Row[] = [];
      // Preserve FIFO within each priority, including while waiting for Esc to take effect.
      rows.sort((a, b) => Number(b.mode === "now") - Number(a.mode === "now"));
      for (const row of rows) if (row.state === "queued") {
        // A row that waited too long to become deliverable fails back to its
        // sender (the notice loop below), and does not take the pane's one
        // attempt, so a stuck head row no longer blocks newer hand-offs to it.
        if (this.now() - Date.parse(row.createdAt) > HAND_OFF_QUEUE_TIMEOUT_MS) {
          row.state = "failed";
          row.error = `Not delivered: the worker did not take the hand-off within ${Math.round(HAND_OFF_QUEUE_TIMEOUT_MS / 3_600_000)} hours.`;
          await this.save(row);
          continue;
        }
        const key = JSON.stringify({ ...row.target, session: undefined });
        if (attempted.has(key)) continue;
        attempted.add(key); await this.attempt(row);
      }
      // A sender hears when a hand-off went wrong: not "uncertain" for a message the agent still holds, and not
      // "delivered", which would start a turn in its chat to say all is well (the status query answers that).
      for (const row of rows) if (row.origin && !row.notified && ["delivered", "failed", "uncertain"].includes(row.state)) {
        // The agent can take a message this sweep typed at any moment, which ends "held": read its outcome now.
        await this.follow(row);
        if (this.stillHeld(row)) continue;
        if (row.state === "failed" && unverifiedReason(row.error)) {
          if (this.now() - Date.parse(row.updatedAt) < UNVERIFIED_NOTICE_MS) {
            // The sender may start another conversation meanwhile: its terminal is what the notice follows.
            if (!row.originComputer && !this.senderTerminals.has(row.deliveryId)) {
              const terminal = (await this.options.validate(row.origin).catch(() => undefined))?.terminal_id;
              if (typeof terminal === "string") this.senderTerminals.set(row.deliveryId, terminal);
            }
            continue;
          }
          await this.reached(row);
        }
        if (row.state === "delivered") { row.notified = true; await this.save(row); continue; }
        const text = await this.noticeOf(row);
        if (row.originComputer) { remote.push(row); continue; }
        const forwarded = await this.options.forward?.(row.origin, text, this.noticeId(row)).catch(() => ({ delivered: false }));
        if (forwarded) {
          if (forwarded.delivered) { row.notified = true; await this.save(row); }
          continue;
        }
        // A notice is itself an idempotent queued hand-off, without an origin.
        if (!await this.queueNotice(this.noticeId(row), row.origin, text, this.senderTerminals.get(row.deliveryId))) continue;
        this.senderTerminals.delete(row.deliveryId);
        row.notified = true; await this.save(row);
      }
      waiting.push(...await this.tellWaiting(rows));
      return remote;
    });
    await Promise.all(waiting.map(async ({ rows, text, id }) => {
      const result = await this.options.notify?.(rows[0].origin!, text, id, rows[0].originComputer!).catch(() => undefined);
      if (result && (result.queued || result.delivered || result.deliveryUncertain)) await this.serial(() => this.markTold(rows));
    }));
    // Sent outside the lock: the sender's Hook may be holding its own lock
    // while it waits on this one, and two Hooks each waiting on the other
    // left both refusing every hand-off until a peer request timed out.
    await Promise.all(remote.map(async ({ deliveryId }) => {
      const row = await this.serial(async () => {
        const current = await this.read(deliveryId);
        if (current?.state !== "delivered") return current;
        current.notified = true; await this.save(current); return undefined; // Arrived while this notice waited.
      });
      if (!row) return;
      const result = await this.options.notify?.(row.origin!, await this.noticeOf(row), this.noticeId(row), row.originComputer!).catch(() => undefined);
      if (!result || (!result.queued && !result.delivered && !result.deliveryUncertain)) return;
      await this.serial(async () => {
        const current = await this.read(row.deliveryId);
        if (current && !current.notified) { current.notified = true; await this.save(current); }
      });
    }));
  }
  /** A notice is itself an idempotent queued hand-off, without an origin. False when the sender cannot be found now. */
  private async queueNotice(id: string, to: Target, text: string, terminal?: string): Promise<boolean> {
    if (await this.read(id)) return true;
    let origin = to, pane = await this.options.validate(origin).catch(() => undefined);
    if (!pane && terminal) {
      const now = await this.options.current?.(origin).catch(() => undefined);
      if (now?.terminal === terminal) { origin = { ...origin, session: now.session }; pane = await this.options.validate(origin).catch(() => undefined); }
    }
    if (!pane || typeof pane.terminal_id !== "string") return false;
    const at = new Date(this.now()).toISOString();
    await this.save({ deliveryId: id, target: origin, text, terminal: pane.terminal_id, state: "queued", createdAt: at, updatedAt: at });
    return true;
  }
  private async markTold(rows: Row[]): Promise<void> {
    for (const row of rows) await atomicInPrivateDir(this.waitingFile(row.deliveryId), "told").catch(() => undefined);
  }
  /** Tells each sender once that its messages to a pane still wait, in one notice for all it has waiting there: later
   * ones to the same pane stay silent while one it was told about is ahead. Returns what goes to another computer. */
  private async tellWaiting(rows: Row[]): Promise<{ rows: Row[]; text: string; id: string }[]> {
    const groups = new Map<string, Row[]>(), remote: { rows: Row[]; text: string; id: string }[] = [];
    for (const row of rows) if (row.state === "queued" && row.origin) {
      const key = JSON.stringify([row.originComputer, row.origin, { ...row.target, session: undefined }]);
      groups.set(key, [...groups.get(key) ?? [], row]);
    }
    for (const group of groups.values()) {
      group.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      if (this.now() - Date.parse(group[0].createdAt) < HAND_OFF_WAITING_NOTICE_MS) continue;
      const told = await Promise.all(group.map(row => lstat(this.waitingFile(row.deliveryId)).then(() => true, () => false)));
      if (told.some(Boolean)) { await this.markTold(group.filter((_, index) => !told[index])); continue; }
      const first = group[0], label = oneLine(await readFile(this.labelFile(first.deliveryId), "utf8").catch(() => ""), 80) || undefined;
      const text = waitingNotice(group, label), id = this.noticeId(first, "waiting");
      if (first.originComputer) { remote.push({ rows: group, text, id }); continue; }
      const forwarded = await this.options.forward?.(first.origin!, text, id).catch(() => ({ delivered: false }));
      if (forwarded ? forwarded.delivered : await this.queueNotice(id, first.origin!, text)) await this.markTold(group);
    }
    return remote;
  }
  private noticeId(row: Row, about?: "waiting") { return `handoff-notice-${createHash("sha256").update(about ? `${row.deliveryId}:${about}` : row.deliveryId).digest("hex").slice(0, 40)}`; }
  /** Hold enqueues and delivery while the Hook validates and closes a worker.
   * A new hand-off cannot be accepted between the pending check and closure. */
  whenNoPending(target: Target, close: () => Promise<Json>): Promise<Json> {
    return this.serial(async () => {
      for (const row of await this.rows()) {
        if (!samePane(row.target, target)) continue;
        if (row.state === "uncertain" && target.source === "codex" && target.session === row.target.session && this.options.confirmCodex) {
          await this.options.confirmCodex(target, row.deliveryId, row.terminal).catch(() => undefined);
          await this.follow(row);
        }
        if (["queued", "attempting", "uncertain"].includes(row.state)) return { ok: true, closed: false };
      }
      return close();
    });
  }
  hasPending(target: Target): Promise<boolean> { return this.serial(async () => (await this.rows()).some(row => samePane(row.target, target) && ["queued", "attempting", "uncertain"].includes(row.state))); }
}
