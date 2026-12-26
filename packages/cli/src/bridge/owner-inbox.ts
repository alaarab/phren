import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { parseForgeUrl } from "../forge/links.js";
import { atomicInPrivateDir, BridgeError, bridgeRoot, type Json, type Target, targetSchema, startingTargetSchema, computerName } from "./protocol.js";
import { actedSchema, actionWire, approveAction, deceptive, inboxActionSchema, recommendationSchema, replyState, replyText, type InboxActed, type InboxActionDeps, type RowAction } from "./owner-inbox-actions.js";
import type { InboxQuestion } from "./inbox-question.js";
import { tryFileLock } from "../governance/locks.js";
const title = z.string().trim().min(1).max(500).refine(s => !/[\x00-\x1f\x7f]/.test(s));
/** A paste-able shell command for the owner; phren runs it only on their signed tap (owner-inbox-actions.ts). \n and \t
 * survive a terminal paste, other control characters do not, and twenty
 * lines is the most one paste should carry. */
const command = z.string().min(1).max(4000).refine(s => !/[\x00-\x08\x0b-\x1f\x7f]/.test(s)).refine(s => s.split("\n").length <= 20);
const prRef = z.string().max(1000).refine(s => parseForgeUrl(s)?.kind === "pull");
const dedupeKey = z.string().min(1).max(200).regex(/^[A-Za-z0-9:_./#@-]+$/);
/** The issues layer's repo reference: lowercase dotted labels, then an owner and
 * a name, each a plain path segment (never "." or ".."). */
const repoDomain = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const repoSegment = /^[A-Za-z0-9._-]+$/;
/** A forge issue link, `domain/owner/name#N` (for example
 * `github.com/alaarab/phren#42`), at most 300 characters. The number is a safe
 * integer, so a link always names one issue. */
export function parseIssueLink(text: string): { repo: string; number: number } | undefined {
  if (text.length > 300) return undefined;
  const match = /^(.+)#([1-9][0-9]*)$/.exec(text);
  if (!match) return undefined;
  const repo = match[1], number = Number(match[2]);
  if (!Number.isSafeInteger(number)) return undefined;
  const parts = repo.split("/");
  if (parts.length !== 3) return undefined;
  const [domain, owner, name] = parts;
  if (!repoDomain.test(domain)) return undefined;
  if (![owner, name].every(part => repoSegment.test(part) && part !== "." && part !== "..")) return undefined;
  return { repo, number };
}
const issueRef = z.string().max(300).refine(s => parseIssueLink(s) !== undefined,
  "Use domain/owner/name#N, for example github.com/alaarab/phren#42.");
export const inboxTargetSchema = z.union([targetSchema, startingTargetSchema]);
const itemSchema = z.object({
  id: z.string().uuid(), kind: z.enum(["manual", "needs-you", "blocked"]), title,
  createdAt: z.string().datetime(), updatedAt: z.string().datetime(), state: z.enum(["open", "resolved"]),
  resolvedAt: z.string().datetime().optional(), resolution: z.string().max(2000).optional(),
  project: z.string().max(200).optional(), computer: z.string().max(253).optional(),
  target: inboxTargetSchema.optional(), dispatch: z.string().uuid().optional(), actionId: z.string().max(200).optional(),
  source: z.string().max(500).optional(), live: z.boolean().optional(),
  // Manual extras: what the owner should run, and the pull request it
  // links. An issue link never gets a key of its own: it rides in the title, so
  // a Hook from before it existed still reads every stored row (see
  // `inboxIssueTitle`).
  command: command.optional(), pr: prRef.optional(), key: dedupeKey.optional(),
}).strict();
export type InboxItem = z.infer<typeof itemSchema>;
/** Rows a previous build wrote, read once and migrated: its inline reopen
 * marker, and an `issue` key that must become part of the title. */
const legacyMarkedItemSchema = itemSchema.extend({ reopened: z.boolean().optional(), issue: issueRef.optional() }).strip();
const MAX_ITEMS = 10_000;
const ROW_BYTES = 4 * 1024 * 1024, META_BYTES = 2 * 1024 * 1024;
/** What the Hook knows about a manual row beyond the row itself: whether work
 * is stopped on it, and when an add last repeated it unchanged. Kept beside the
 * rows, never in them, so a Hook from before the rules still reads every row. */
const metaSchema = z.record(z.string().uuid(), z.object({ blocks: z.literal(true).optional(), seenAt: z.string().datetime().optional(),
  // The suggested action and what the last tap on it did (owner-inbox-actions.ts).
  recommendation: recommendationSchema.optional(), action: inboxActionSchema.optional(), acted: actedSchema.optional() }));
type InboxMeta = z.infer<typeof metaSchema>;
/** An open manual row nothing is stopped on closes itself after this long with
 * no change and no repeated add. A row that blocks work never expires. */
export const INBOX_EXPIRE_MS = 14 * 24 * 60 * 60 * 1000;
/** How long a resolved automatic row stays in the list's history (`includeResolved`). */
const AUTOMATIC_HISTORY_MS = 14 * 24 * 60 * 60 * 1000;
export const INBOX_EXPIRED = "expired: nothing happened in 14 days";
const reopenedSchema = z.array(z.string().uuid()).max(MAX_ITEMS);
/** The internal tick snapshot: the public open row plus whether this is the
 * row's first open, which a reword or a same-id reopen must not reset. */
export type InboxTickItem = InboxItem & { firstOpen: boolean; blocks?: boolean };
export const ownerInboxSchema = z.object({
  action: z.enum(["add", "list", "resolve"]).default("list"),
  title: title.optional(), project: z.string().max(200).optional(),
  id: z.string().uuid().optional(), resolution: z.string().max(2000).optional(),
  ifUpdatedAt: z.string().datetime().optional(),
  includeResolved: z.boolean().optional(), computer: computerName.optional(),
  command: command.optional(), pr: prRef.optional(), issue: issueRef.optional(), key: dedupeKey.optional(),
  /** Work is stopped until the owner acts: the row counts on the phone's badge,
   * alerts and never expires. Omitted on a repeated add, it keeps what is stored. */
  blocks: z.boolean().optional(),
  /** One sentence of advice and the button that carries it out. Omitted on a repeated add, they keep what is stored. */
  recommendation: recommendationSchema.optional(), suggest: inboxActionSchema.optional(),
  /** The reader asks for the action on each row. Set from the route's `actions=1`. */
  actions: z.boolean().optional(),
  /** The reader asks for `blocks` on each row. Set from the route's `rules=1`,
   * never by a client body in this build. */
  rules: z.boolean().optional(),
  /** The reader asks for the structured `issue` field. Without it, the row is
   * sent as stored: the link stays in the title, where every older strict Hook
   * and phone schema accepts it. Set from the route's `issues=1`, never by a
   * client body in this build. */
  issues: z.boolean().optional(),
}).strict();
/** How long the store remembers what a tap did, so the same tap never acts twice. */
const TAP_HISTORY_MS = 24 * 60 * 60 * 1000;
export interface InboxSource { source: string; kind: "needs-you" | "blocked"; title: string; project?: string; computer?: string; target?: z.infer<typeof inboxTargetSchema>; dispatch?: string; actionId?: string; question?: InboxQuestion }
export interface InboxSnapshot { sources: InboxSource[]; unavailableDispatches?: string[]; unavailableQuestions?: Target[] }

/** The advice on a manual row. A row whose sender left something out says so here, where every app shows it. */
function incompleteAdvice(advice: string | undefined, button: boolean): string {
  if (advice) return button ? advice : `Incomplete, no button was given: ${advice}`.slice(0, 200);
  return `Incomplete: the sender gave no recommendation${button ? "" : " and no button"}. Read it and decide.`;
}

/** Use a separate shell for multiline commands so `&&` cannot suppress their errexit. */
export function pasteCommand(item: { id: string; command: string; updatedAt: string }, inboxComputer?: string): string {
  const resolve = `phren owner-inbox resolve ${item.id} --resolution done --if-updated-at ${item.updatedAt}${inboxComputer && inboxComputer !== "local" ? ` --computer ${inboxComputer}` : ""}`;
  const run = item.command.includes("\n") ? `sh -ec '${item.command.replaceAll("'", "'\\''")}'` : item.command;
  return `${run} && ${resolve}`;
}

/** `paste` is computed on the way out, never stored. */
const withPaste = (row: InboxItem): Json => row.command
  ? { ...row, paste: pasteCommand({ id: row.id, command: row.command, updatedAt: row.updatedAt }) }
  : row;

/** How a reader without the structured `issue` field learns the link. */
export function issueSuffix(issue: string): string { return ` (issue: ${issue})`; }

/** A stored title split into its plain text and the issue link it carries. */
export function issueInTitle(title: string): { title: string; issue?: string } {
  const match = / \(issue: ([^()\s]+)\)$/.exec(title);
  return match && parseIssueLink(match[1]) ? { title: title.slice(0, match.index), issue: match[1] } : { title };
}

const ELLIPSIS = "…";
/** The item title bound: `itemSchema`'s `title.max` and the phone contract. */
export const INBOX_TITLE_LIMIT = 500;
/** How long a plain title may be beside this link. */
export function titleBudget(issue: string): number { return INBOX_TITLE_LIMIT - issueSuffix(issue).length; }

/** The stored title: the plain title plus its link, exactly. Never trimmed,
 * because two different titles would then store identically and a re-add would
 * not advance `updatedAt` (which a stale close and a reopen rely on). A caller
 * adding a link checks `titleBudget` first and refuses a title that does not
 * fit; idempotent, so a title already carrying the link is not decorated twice. */
export function inboxIssueTitle(item: { title: string; issue?: string }): string {
  const parsed = issueInTitle(item.title);
  const link = item.issue ?? parsed.issue;
  if (!link) return item.title;
  return `${parsed.issue ? parsed.title : item.title}${issueSuffix(link)}`;
}

/** The APNs alert body, which `push.ts` cuts at 500 UTF-8 bytes: trim by bytes
 * with the link's own bytes reserved, so a long title never loses the link.
 * This trims a notification only, never a stored row. */
export function pushIssueTitle(item: { title: string; issue?: string }): string {
  const composed = inboxIssueTitle(item);
  const parsed = issueInTitle(composed);
  if (!parsed.issue) return composed;
  const suffix = issueSuffix(parsed.issue), bytes = (text: string) => Buffer.byteLength(text, "utf8");
  const budget = 500 - bytes(suffix);
  if (bytes(parsed.title) <= budget) return composed;
  let end = parsed.title.length;
  while (end > 0 && bytes(parsed.title.slice(0, end)) + bytes(ELLIPSIS) > budget) end--;
  // Never cut a surrogate pair in half: a lone one becomes U+FFFD on the wire.
  if (end > 0 && /[\uD800-\uDBFF]/.test(parsed.title[end - 1])) end--;
  if (end === 0) return suffix.trimStart();
  return `${parsed.title.slice(0, end).trimEnd()}${ELLIPSIS}${suffix}`;
}

/**
 * One inbox row as a reader receives it. The stored row carries the link only
 * in its title, which every older strict Hook and phone schema accepts. A
 * reader that asks for it (`issues`) gets the link as a field and the plain
 * title instead; everyone else gets the row as stored.
 */
export function inboxWire(item: Json, issues = false): Json {
  const { issue, ...rest } = item;
  if (typeof item.title !== "string") return issues ? { ...item } : { ...rest };
  const parsed = issueInTitle(item.title);
  const link = typeof issue === "string" ? issue : parsed.issue;
  if (issues) return { ...rest, ...(link ? { issue: link } : {}), title: link ? parsed.title : item.title };
  // A stored title already carries its own link. Only a legacy row's separate
  // `issue` key is folded in, and only when it fits: never trim a title.
  const title = parsed.issue || !link || parsed.title.length > titleBudget(link) ? item.title : inboxIssueTitle({ title: parsed.title, issue: link });
  return { ...rest, title };
}

// Prompt prose, counters and timestamps are observations, not identities.
function sourceKey(row: Pick<InboxItem, "target" | "actionId" | "source" | "computer" | "dispatch">): string | undefined {
  const t = row.target;
  const question = row.source?.match(/:question:[a-f0-9]{64}$/)?.[0];
  return t ? JSON.stringify([row.computer ?? "local", t.server, t.workspace, t.tab, t.pane, t.source,
    "session" in t ? t.session : t.startingToken, row.actionId ?? question ?? "waiting"])
    : row.dispatch ? `dispatch:${row.dispatch}:${row.actionId ?? "waiting"}`
    : row.source?.startsWith("schedule-approval:") ? JSON.stringify([row.source, row.actionId]) : row.source;
}

/** Reconcile automatic work against current sources; manual work is owner-owned.
 * The first reconciliation also migrates old stale/duplicate automatic rows. */
export class OwnerInbox {
  readonly instance = randomUUID();
  private pending: Promise<unknown> = Promise.resolve();
  /** `done` reports the open manual items whose linked action happened (item
   * id → resolution), so a list can resolve them without the owner. */
  constructor(private readonly sources: () => Promise<InboxSource[] | InboxSnapshot> = async () => [],
    private readonly file = path.join(bridgeRoot(), "owner-inbox.json"),
    private readonly done?: (items: InboxItem[]) => Promise<Map<string, string>>) {}
  /** Set by the Hook: the computer a `run` action names, and whether an automatic row's approval still waits. */
  computer?: Json;
  approvable?: (row: InboxItem) => boolean;
  delivery?: InboxActionDeps["delivery"];
  replySettled?: (id: string, acted: InboxActed) => void;
  /** What each open row's agent asks, as of the last reconciliation. Never stored: only the live pane can be answered,
   * and a Hook from before this field reads the same file. */
  private asked = new Map<string, InboxQuestion>();
  private get reopenedFile(): string { return `${this.file}.reopened`; }
  private get metaFile(): string { return `${this.file}.meta`; }
  private get journalFile(): string { return `${this.file}.pending`; }

  /** The row rename commits a paired write. Replay its sidecar before any
   * reader sees those rows, or discard the journal if the rename never ran. */
  private async recover(): Promise<void> {
    const info = await lstat(this.journalFile).catch(error => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) return;
    const unsafe = new BridgeError(409, "The owner inbox update cannot be recovered safely.");
    if (!info.isFile() || info.size > META_BYTES + 128) throw unsafe;
    const pending = z.object({ digest: z.string().length(64), meta: metaSchema }).parse(JSON.parse(await readFile(this.journalFile, "utf8")));
    const rows = await lstat(this.file).catch(error => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (rows && (!rows.isFile() || rows.size > ROW_BYTES)) throw unsafe;
    if (rows && createHash("sha256").update(await readFile(this.file)).digest("hex") === pending.digest) {
      const text = JSON.stringify(pending.meta);
      if (Buffer.byteLength(text) > META_BYTES) throw unsafe;
      await atomicInPrivateDir(this.metaFile, text);
    }
    await unlink(this.journalFile);
  }

  /** Only a missing sidecar means no buttons or blocking rows. */
  private async readMeta(): Promise<InboxMeta> {
    try {
      const info = await lstat(this.metaFile).catch(error => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!info) return {};
      if (info.isFile() && info.size <= META_BYTES) return metaSchema.parse(JSON.parse(await readFile(this.metaFile, "utf8")));
    } catch { /* An unsafe file and a failed read both stop the mutation. */ }
    throw new BridgeError(409, "The owner inbox metadata cannot be read safely.");
  }

  /** A tap a stopped Hook left running was cut off with it. */
  private settledTap(acted: InboxActed | undefined): InboxActed | undefined {
    return acted?.state === "running" && !acted.deliveryId && acted.pid !== process.pid
      ? { ...acted, state: "failed", result: "Phren restarted while this ran. Check what it did before trying again." } : acted;
  }

  /** A reply outlives a Hook process. Check its original pane, even if the
   * conversation has moved, on each sweep and before accepting another tap. */
  private async refreshReplies(rows: InboxItem[], meta: InboxMeta, only?: InboxItem): Promise<void> {
    const settled = new Map<string, InboxActed>();
    let changed = false;
    for (const row of only ? [only] : rows) {
      const entry = meta[row.id], acted = entry?.acted;
      if (row.state !== "open" || !acted?.deliveryId || acted.state === "done" || entry.action?.kind !== "reply") continue;
      if (acted.ifUpdatedAt !== row.updatedAt) {
        delete entry.acted;
        changed = true;
        continue;
      }
      if (!this.delivery) continue;
      const sent = acted.target && this.delivery(acted.deliveryId, acted.target, replyText(row, entry.action.text));
      const state = replyState(sent);
      if (acted.state === "failed" && state !== "done") continue;
      const abandoned = !sent && acted.reservedBy && acted.reservedBy !== this.instance;
      if (!abandoned && state === "running" && Date.now() - Date.parse(acted.startedAt) < TAP_HISTORY_MS) continue;
      // The tracker forgets deliveries after a day. Never infer success from a missing receipt.
      if (state === "done") {
        entry.acted = { tap: acted.tap, startedAt: acted.startedAt, state: "done" };
        this.settle(row, "done from the phone");
      } else {
        // A failed message may still be submitted in the terminal.
        entry.acted = { ...acted, state: "failed", result: state === "failed" ? "The answer did not reach the agent. Try again."
          : "The answer could not be confirmed. Check the conversation." };
        delete entry.acted.reservedBy;
        delete entry.acted.pid;
      }
      settled.set(row.id, entry.acted);
      changed = true;
    }
    if (!changed) return;
    await this.save(rows, meta);
    for (const [id, acted] of settled) this.replySettled?.(id, acted);
  }
  private actionOf(row: InboxItem, meta: InboxMeta): RowAction | undefined {
    if (row.kind === "manual") {
      const action = meta[row.id]?.action;
      return action?.kind === "run" && (!row.command || deceptive(row.command)) ? undefined : action;
    }
    if (!row.actionId || !this.approvable?.(row)) return undefined;
    return approveAction(row.source?.startsWith("schedule-approval:") ? "Approve" : "Allow", row.title);
  }
  /** What a reader that asked for actions gets beside the row. */
  private actionFields(row: InboxItem, meta: InboxMeta): Json {
    const action = this.actionOf(row, meta), acted = this.settledTap(meta[row.id]?.acted);
    const recommendation = row.kind === "manual" ? incompleteAdvice(meta[row.id]?.recommendation, action !== undefined)
      : action?.kind === "approve" ? "The agent waits for this permission. Allow it to go on." : undefined;
    const question = this.asked.get(row.id);
    return { ...(recommendation ? { recommendation } : {}), ...(question ? { question } : {}), ...(action ? { action: actionWire(row, action, this.computer) } : {}),
      category: /^(housekeeping|store-sync|store-sync-auth):/.test(row.source ?? "") ? "machine" : "owner",
      blocking: row.kind !== "manual" || meta[row.id]?.blocks ? 1 : 0,
      ...(acted ? { actionState: acted.state, actionStartedAt: acted.startedAt, ...(acted.result ? { actionResult: acted.result } : {}) } : {}) };
  }

  /** Preflight both serialized files under the lock. Under pressure retire the oldest
   * history first, never an open row, a live dismissal or a recent tap receipt. */
  private async save(rows: InboxItem[], meta?: InboxMeta, options: { metaOnly?: boolean; reopens?: string[]; completion?: InboxActed } = {}): Promise<void> {
    const since = Date.now() - TAP_HISTORY_MS;
    let rowText = options.metaOnly ? undefined : JSON.stringify(rows);
    let size = rowText ? Buffer.byteLength(rowText) : 0;
    if (size > ROW_BYTES || rows.length > MAX_ITEMS) meta ??= await this.readMeta();
    const kept: InboxMeta = {};
    if (meta) for (const row of rows) {
      const entry = meta[row.id];
      if (entry && Object.keys(entry).length && (row.state === "open" || Date.parse(row.resolvedAt ?? row.updatedAt) > since)) kept[row.id] = entry;
    }
    let metaText = meta ? JSON.stringify(kept) : undefined;
    let metaSize = metaText ? Buffer.byteLength(metaText) : 0;
    const removed = new Set<InboxItem>();
    const full = () => size > ROW_BYTES || metaSize > META_BYTES || rows.length - removed.size > MAX_ITEMS;
    if (full()) {
      const history = rows.filter(row => row.kind !== "manual" && row.state === "resolved" && !row.live && !kept[row.id]?.acted)
        .sort((a, b) => (a.resolvedAt ?? a.updatedAt).localeCompare(b.resolvedAt ?? b.updatedAt));
      for (const row of history) {
        if (!full()) break;
        if (size <= ROW_BYTES && rows.length - removed.size <= MAX_ITEMS && !kept[row.id]) continue;
        removed.add(row);
        size -= Buffer.byteLength(JSON.stringify(row)) + 1;
        if (kept[row.id]) {
          metaSize -= Buffer.byteLength(JSON.stringify({ [row.id]: kept[row.id] })) - 1;
          delete kept[row.id];
        }
      }
      // The receipt matters more than its output. Shrink only this completion,
      // keeping the tail (exit status or timeout) when there is room for it.
      const receipt = options.completion;
      if (metaSize > META_BYTES && receipt?.result) {
        const before = Buffer.byteLength(JSON.stringify(receipt));
        for (let length = Math.floor(receipt.result.length / 2); length > 0; length = Math.floor(length / 2)) {
          receipt.result = receipt.result.slice(-length);
          if (metaSize - before + Buffer.byteLength(JSON.stringify(receipt)) <= META_BYTES) break;
        }
        if (metaSize - before + Buffer.byteLength(JSON.stringify(receipt)) > META_BYTES) delete receipt.result;
        metaSize += Buffer.byteLength(JSON.stringify(receipt)) - before;
      }
      if (full()) throw new BridgeError(409, "The owner inbox is full. Shorten an existing item and try again.");
      rows.splice(0, rows.length, ...rows.filter(row => !removed.has(row)));
      rowText = JSON.stringify(rows);
      metaText = JSON.stringify(kept);
      if (Buffer.byteLength(rowText) > ROW_BYTES || Buffer.byteLength(metaText) > META_BYTES) throw new BridgeError(409, "The owner inbox is full.");
    }
    if (options.reopens?.length) await this.recordReopens(options.reopens, rows);
    if (rowText && metaText) {
      const digest = createHash("sha256").update(rowText).digest("hex");
      await atomicInPrivateDir(this.journalFile, { digest, meta: kept });
    }
    if (rowText) await atomicInPrivateDir(this.file, rowText);
    if (metaText) await atomicInPrivateDir(this.metaFile, metaText);
    if (rowText && metaText) await unlink(this.journalFile);
  }

  private async readReopened(): Promise<Set<string>> {
    const info = await lstat(this.reopenedFile).catch(error => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) return new Set();
    if (!info.isFile() || info.size > 512 * 1024) throw new BridgeError(409, "The owner inbox reopen markers cannot be read safely.");
    return new Set(reopenedSchema.parse(JSON.parse(await readFile(this.reopenedFile, "utf8"))));
  }

  private async recordReopens(ids: string[], rows: InboxItem[]): Promise<void> {
    const reopened = await this.readReopened();
    for (const id of ids) reopened.add(id);
    // The sidecar is bounded by the Inbox's retained IDs.
    const retained = [...new Set(rows.map(row => row.id))].filter(id => reopened.has(id));
    await atomicInPrivateDir(this.reopenedFile, retained);
  }

  /** Called under the Inbox lock, including while migrating a previous build's
   * inline reopen marker or `issue` key. */
  private async read(): Promise<InboxItem[]> {
    const info = await lstat(this.file).catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
    if (!info) return [];
    if (!info.isFile() || info.isSymbolicLink() || info.size > ROW_BYTES) throw new BridgeError(409, "The owner inbox cannot be read safely.");
    const stored = z.array(legacyMarkedItemSchema).max(MAX_ITEMS).parse(JSON.parse(await readFile(this.file, "utf8")));
    if (!stored.some(row => row.reopened !== undefined || row.issue !== undefined)) return stored;
    // A previous build kept the issue link in a key of its own; fold it into
    // the title so this Hook's store is one an older Hook reads too. A title
    // with no room for the link keeps its text and loses the link, never a
    // trimmed title that could collide with another row.
    const rows = stored.map(({ reopened: _, issue, ...row }) => issue && row.title.length <= titleBudget(issue)
      ? { ...row, title: inboxIssueTitle({ title: row.title, issue }) } : row);
    const reopened = stored.filter(row => row.reopened === true).map(row => row.id);
    await this.save(rows, undefined, { reopens: reopened });
    return rows;
  }

  private withStoreLock<T>(action: () => Promise<T>): Promise<T> {
    const run = this.pending.then(async () => {
      // Wait asynchronously: another instance in this process must be able to
      // finish its write while we contend, just like another CLI process.
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const deadline = Date.now() + 30_000;
      let release = tryFileLock(this.file);
      while (!release) {
        if (Date.now() >= deadline) throw new BridgeError(503, "The owner inbox is busy; retry the operation.");
        await new Promise(resolve => setTimeout(resolve, 20));
        release = tryFileLock(this.file);
      }
      try { await this.recover(); return await action(); }
      finally { release(); }
    });
    this.pending = run.catch(() => {});
    return run;
  }

  run(input: unknown): Promise<Json> {
    return this.withStoreLock(async () => {
      const data = ownerInboxSchema.parse(input);
      const rows = await this.read(), now = Date.now(), at = new Date(now).toISOString();
      // Edits in the same millisecond still need distinct paste revisions.
      const nextUpdate = (row: InboxItem) => new Date(Math.max(now, Date.parse(row.updatedAt) + 1)).toISOString();
      let changed = false;
      const meta = await this.readMeta();
      let metaChanged = false;
      // The rules ride beside the row on the way out, only for a reader that asked.
      const wire = (row: InboxItem): Json => inboxWire(
        { ...(row.kind === "manual" ? withPaste(row) : row), ...(data.rules && row.kind === "manual" && meta[row.id]?.blocks ? { blocks: true } : {}),
          ...(data.actions ? this.actionFields(row, meta) : {}) }, data.issues);
      // Manual adds/resolves must work even when source discovery is offline.
      if (data.action === "list") {
        await this.refreshReplies(rows, meta);
        const sending = (row: InboxItem) => meta[row.id]?.acted?.state === "running" && !!meta[row.id]?.acted?.deliveryId;
        const observed = await this.sources();
        const { sources, unavailableDispatches = [], unavailableQuestions = [] } = Array.isArray(observed) ? { sources: observed } : observed;
        const questions = new Map(sources.flatMap(source => source.question ? [[sourceKey(source)!, source.question] as const] : []));
        const active = new Map(sources.map(({ question: _, ...source }) => [sourceKey(source)!, source]));
        // An unreadable transcript does not end a wait. Preserve just the identity and title, never stale choices.
        if (unavailableQuestions.length) {
          const unknown = new Set(unavailableQuestions.map(target => sourceKey({ target })));
          for (const row of rows) {
            if (!row.live || !row.target || !row.source?.includes(":question:")) continue;
            const key = sourceKey({ target: row.target, computer: row.computer })!;
            const fallback = active.get(key);
            if (!fallback || !unknown.has(key)) continue;
            active.delete(key);
            active.set(sourceKey(row)!, { ...fallback, source: row.source, title: row.title });
          }
        }
        const retained = new Set<string>();
        const resolve = (row: InboxItem, reason: string) => {
          row.state = "resolved"; row.live = false; row.resolvedAt = at; row.updatedAt = at; row.resolution = reason; changed = true;
        };
        for (const row of rows) {
          if (row.kind === "manual") continue;
          // Retired history cannot suppress a later wait on the same pane.
          // An owner dismissal remains live until its current wait ends.
          if (row.state === "resolved" && !row.live) continue;
          const key = sourceKey(row), source = key ? active.get(key) : undefined;
          const unavailable = !!row.dispatch && unavailableDispatches.includes(row.dispatch);
          // An owner-closed live row still suppresses its wait while the
          // dispatch cannot be read: forgetting it here would let the next
          // successful tick create a second row for the same wait.
          const live = unavailable && row.state === "resolved" ? row.live : !!source && !retained.has(key!);
          if (row.live !== live) { row.live = live; row.updatedAt = at; changed = true; }
          if (!source) {
            if (row.state === "open" && !unavailable) resolve(row, "stale: source gone");
            continue;
          }
          if (retained.has(key!)) {
            if (row.state === "open") resolve(row, "duplicate: source");
            continue;
          }
          retained.add(key!);
          if (row.state === "open" && JSON.stringify({ ...row, ...source }) !== JSON.stringify(row)) {
            Object.assign(row, source, { updatedAt: at }); changed = true;
          }
        }
        for (const [key, source] of active) {
          if (retained.has(key)) continue;
          rows.push(itemSchema.parse({ ...source, id: randomUUID(), state: "open", live: true, createdAt: at, updatedAt: at })); changed = true;
        }
        this.asked = new Map(rows.flatMap(row => {
          const question = row.kind !== "manual" && row.state === "open" ? questions.get(sourceKey(row) ?? "") : undefined;
          return question ? [[row.id, question] as const] : [];
        }));
        // Once the automatic rows are settled, ask whether each open manual
        // item's linked action happened; a failing probe never blocks a read.
        if (this.done) {
          const manual = rows.filter(row => row.kind === "manual" && row.state === "open" && !sending(row));
          if (manual.length) {
            const resolutions = await this.done(manual).catch(() => undefined);
            for (const [id, resolution] of resolutions ?? []) {
              const row = rows.find(candidate => candidate.id === id);
              if (row?.kind === "manual" && row.state === "open") {
                row.state = "resolved"; row.resolvedAt = at; row.updatedAt = nextUpdate(row); row.resolution = resolution; changed = true;
              }
            }
          }
        }
        // A row nothing is stopped on, unchanged and not repeated for two
        // weeks, is no longer waiting on anyone: close it. History keeps it.
        for (const row of rows) {
          if (row.kind !== "manual" || row.state !== "open" || meta[row.id]?.blocks || sending(row)) continue;
          const last = Math.max(Date.parse(row.updatedAt), Date.parse(meta[row.id]?.seenAt ?? row.updatedAt),
            Date.parse(meta[row.id]?.acted?.startedAt ?? row.updatedAt));
          if (now - last < INBOX_EXPIRE_MS) continue;
          row.state = "resolved"; row.resolvedAt = at; row.updatedAt = nextUpdate(row); row.resolution = INBOX_EXPIRED; changed = true;
        }
        // Automatic rows (a blocked pane, a worker that needs you) are never reopened, and once not live they
        // suppress nothing. Kept forever they reached 1,384 rows / 930 KB on the Mini in two months, parsed on
        // every read, on the way to MAX_ITEMS ("The owner inbox is full."). Two weeks of them stay as history.
        const settled = rows.filter(row => !(row.kind !== "manual" && row.state === "resolved" && !row.live
          && now - Date.parse(row.resolvedAt ?? row.updatedAt) > AUTOMATIC_HISTORY_MS));
        if (settled.length !== rows.length) { rows.splice(0, rows.length, ...settled); changed = true; }
      }
      if (data.action === "add") {
        if (data.suggest?.kind === "run" && data.command && deceptive(data.command)) throw new BridgeError(400, "The command has invisible or direction-changing characters. Write it without them.");
        if (!data.title) throw new BridgeError(400, "Name the owner inbox item.");
        // The schema guarantees a pr parses as a pull request; store its normalized url.
        const pr = data.pr ? parseForgeUrl(data.pr) : undefined;
        // The issue link rides in the title, which an older Hook reads as text.
        const nextTitle = data.issue ? inboxIssueTitle({ title: data.title, issue: data.issue }) : data.title;
        // Never trim to fit the link: two different titles would store
        // identically, so a re-add would not advance the revision.
        if (data.issue && nextTitle.length > INBOX_TITLE_LIMIT) {
          throw new BridgeError(400, `Title too long with an issue link: shorten it to ${titleBudget(data.issue)} characters.`);
        }
        // Unset fields are left out, not stored as undefined.
        const fields = { project: data.project, command: data.command, pr: pr?.url, key: data.key };
        const next = { title: nextTitle, ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) } as Pick<InboxItem, "title" | "project" | "command" | "pr" | "key">;
        const differs = (row: InboxItem) => row.title !== next.title || row.project !== next.project || row.command !== next.command
          || row.pr !== next.pr || row.key !== next.key || (data.blocks !== undefined && data.blocks !== (meta[row.id]?.blocks === true))
          || (data.recommendation !== undefined && data.recommendation !== meta[row.id]?.recommendation)
          || (data.suggest !== undefined && JSON.stringify(data.suggest) !== JSON.stringify(meta[row.id]?.action));
        const apply = (row: InboxItem): void => {
          row.title = next.title; row.updatedAt = nextUpdate(row);
          for (const name of ["project", "command", "pr", "key"] as const) {
            if (next[name] === undefined) delete row[name]; else row[name] = next[name];
          }
          mark(row);
        };
        // An explicit `blocks` is stored; a changed row starts its two weeks again.
        const mark = (row: InboxItem): void => {
          const entry = { ...meta[row.id] };
          if (data.blocks === true) entry.blocks = true; else if (data.blocks === false) delete entry.blocks;
          if (data.recommendation !== undefined) entry.recommendation = data.recommendation;
          if (data.suggest !== undefined) entry.action = data.suggest;
          // A changed row is a new question: what a tap did to the old one says nothing here.
          delete entry.acted;
          delete entry.seenAt;
          meta[row.id] = entry; metaChanged = true;
        };
        // The normalized PR, the key and the issue each identify an open item:
        // an explicit key first, then the implicit `pr:` and `issue:` keys.
        const identity = (row: { key?: string; pr?: string; title: string }) =>
          row.key ?? (row.pr ? `pr:${row.pr}` : undefined) ?? (issueInTitle(row.title).issue ? `issue:${issueInTitle(row.title).issue}` : undefined);
        const effective = identity(next);
        const prior = data.id ? rows.find(row => row.id === data.id) : undefined;
        if (prior && prior.kind !== "manual") throw new BridgeError(409, "This inbox id names another item.");
        if (prior?.state === "resolved" && !differs(prior)) return { ok: true, item: wire(prior) };
        const matches = rows.filter(row => row.kind === "manual" && row.state === "open" && (
          (next.pr && row.pr === next.pr) || (effective && identity(row) === effective)));
        if (matches.length > 1 || (prior && matches.length && matches[0] !== prior)) {
          throw new BridgeError(409, "These inbox identifiers name different items.");
        }
        if (prior && prior.state === "resolved") {
          // Persist push suppression first so a failed write leaves the
          // row closed, and a completed reopen survives a Hook restart.
          apply(prior); prior.state = "open"; delete prior.resolvedAt; delete prior.resolution;
          await this.save(rows, meta, { reopens: [prior.id] });
          return { ok: true, item: wire(prior), reopened: true };
        }
        const target = prior ?? matches[0];
        if (target) {
          if (differs(target)) {
            apply(target);
            await this.save(rows, meta);
            return { ok: true, item: wire(target), updated: true };
          }
          // The same ask again: still wanted, so its two weeks start over.
          if (target.state === "open") {
            meta[target.id] = { ...meta[target.id], seenAt: at };
            await this.save(rows, meta, { metaOnly: true });
          }
          return { ok: true, item: wire(target) };
        }
        const item = itemSchema.parse({ id: data.id ?? randomUUID(), kind: "manual", ...next, state: "open", createdAt: at, updatedAt: at });
        rows.push(item);
        if (data.blocks === true || data.recommendation || data.suggest) {
          meta[item.id] = { ...(data.blocks === true ? { blocks: true as const } : {}), ...(data.recommendation ? { recommendation: data.recommendation } : {}), ...(data.suggest ? { action: data.suggest } : {}) };
          metaChanged = true;
        }
        await this.save(rows, metaChanged ? meta : undefined);
        return { ok: true, item: wire(item) };
      }
      if (data.action === "resolve") {
        const item = rows.find(row => row.id === data.id);
        if (!item) throw new BridgeError(404, "No owner inbox item with that id.");
        if (data.ifUpdatedAt !== undefined && item.updatedAt !== data.ifUpdatedAt) throw new BridgeError(409, "This inbox item changed. Refresh it and try again.");
        if (item.state !== "resolved") { item.state = "resolved"; item.resolvedAt = at; item.updatedAt = nextUpdate(item); item.resolution = data.resolution; changed = true; }
        if (changed) await this.save(rows);
        return { ok: true, item: inboxWire(item, data.issues) };
      }
      if (changed) await this.save(rows);
      const visible = rows.filter(row => data.includeResolved || (row.state === "open" && (row.kind === "manual" || row.live === true))).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return { ok: true, items: visible.map(wire) };
    });
  }
  /** A signed phone decision on one row, guarded by the exact revision the
   * phone read. Resolve means handled; dismiss removes the row from this
   * Hook's shared list. Both are final in v1. Check and write under the same
   * lock an ordinary read takes, so a concurrent tick cannot resurrect it. */
  async close(id: string, ifUpdatedAt: string, decision: "resolve" | "dismiss"): Promise<InboxItem> {
    return this.withStoreLock(async () => {
      const rows = await this.read(), now = Date.now();
      // Legacy adds kept an owner-supplied UUID as written; a phone sends the
      // lowercase form it decodes. Two rows differing only by case are
      // ambiguous, so neither is closed.
      const wanted = id.toLowerCase();
      const matches = rows.filter(row => row.id.toLowerCase() === wanted);
      if (!matches.length) throw new BridgeError(404, "No owner inbox item with that id.");
      if (matches.length > 1) throw new BridgeError(409, "More than one owner inbox item has that id. Fix the stored rows before retrying.");
      const item = matches[0];
      if (item.state !== "open") throw new BridgeError(409, "This inbox item was already handled.");
      if (item.updatedAt !== ifUpdatedAt) throw new BridgeError(409, "This inbox item changed. Refresh it and try again.");
      // Edits in the same millisecond still need distinct paste revisions.
      const at = new Date(Math.max(now, Date.parse(item.updatedAt) + 1)).toISOString();
      item.state = "resolved"; item.updatedAt = at; item.resolvedAt = at;
      item.resolution = decision === "resolve" ? "done" : "dismissed";
      // A closed automatic row keeps suppressing its current wait until a
      // reconciliation sees that wait end; a manual row has no live wait.
      if (item.kind !== "manual") item.live = true;
      await this.save(rows);
      return item;
    });
  }

  private find(rows: InboxItem[], id: string): InboxItem {
    const matches = rows.filter(row => row.id.toLowerCase() === id.toLowerCase());
    if (!matches.length) throw new BridgeError(404, "No owner inbox item with that id.");
    if (matches.length > 1) throw new BridgeError(409, "More than one owner inbox item has that id. Fix the stored rows before retrying.");
    return matches[0];
  }
  private settle(row: InboxItem, resolution: string): void {
    const at = new Date(Math.max(Date.now(), Date.parse(row.updatedAt) + 1)).toISOString();
    row.state = "resolved"; row.updatedAt = at; row.resolvedAt = at; row.resolution = resolution;
    if (row.kind !== "manual") row.live = true;
  }

  /** The row a tap is about, exactly as the phone showed it, and what an earlier tap did to it. */
  async claim(id: string, ifUpdatedAt: string, tap: string): Promise<{ row: InboxItem; action?: RowAction; acted?: InboxActed }> {
    return this.withStoreLock(async () => {
      const rows = await this.read(), row = this.find(rows, id), meta = await this.readMeta();
      await this.refreshReplies(rows, meta, row);
      const acted = this.settledTap(meta[row.id]?.acted);
      if (acted?.tap !== tap) {
        if (row.state !== "open") throw new BridgeError(409, "This inbox item was already handled.");
        if (row.updatedAt !== ifUpdatedAt) throw new BridgeError(409, "This inbox item changed. Refresh it and try again.");
      }
      return { row, action: this.actionOf(row, meta), acted };
    });
  }
  /** A command finishes against its running tap. Other writes replace only the tap seen at claim time. */
  async acted(id: string, acted: InboxActed, ifUpdatedAt: string, expectedTap: string | undefined): Promise<boolean> {
    return this.withStoreLock(async () => {
      const rows = await this.read(), meta = await this.readMeta(), row = this.find(rows, id);
      if (acted.reservedBy && meta[row.id]?.acted?.state === "failed") await this.refreshReplies(rows, meta, row);
      const previous = meta[row.id]?.acted;
      if (previous?.tap !== expectedTap) return false;
      if (acted.tap === expectedTap && acted.state === "running" && previous?.state !== "running") return false;
      if (row.state !== "open" || row.updatedAt !== ifUpdatedAt) {
        // A close and reopen can leave the old command's running marker behind.
        if (previous?.state === "running" && previous.tap === acted.tap) {
          delete meta[row.id].acted;
          await this.save(rows, meta, { metaOnly: true });
        }
        return false;
      }
      if (acted.state === "failed" && previous?.deliveryId && previous.tap === acted.tap) {
        acted.deliveryId = previous.deliveryId;
        acted.target = previous.target;
        acted.ifUpdatedAt = previous.ifUpdatedAt;
      }
      meta[row.id] = { ...meta[row.id], acted };
      if (acted.state === "done") this.settle(row, "done from the phone");
      await this.save(rows, meta, { metaOnly: acted.state !== "done", completion: acted });
      return true;
    });
  }
  /** Takes a row off the list that nothing waits for any more. */
  async withdraw(id: string, resolution: string, ifUpdatedAt?: string): Promise<void> {
    return this.withStoreLock(async () => {
      const rows = await this.read(), row = this.find(rows, id);
      if (ifUpdatedAt !== undefined && row.updatedAt !== ifUpdatedAt) return;
      if (row.state === "open") { this.settle(row, resolution); await this.save(rows); }
    });
  }
  /** Puts back a row the owner closed by mistake, as it was. */
  async reopen(id: string, ifUpdatedAt: string): Promise<InboxItem> {
    return this.withStoreLock(async () => {
      const rows = await this.read(), row = this.find(rows, id);
      if (row.state === "open") throw new BridgeError(409, "This inbox item is already open.");
      if (row.updatedAt !== ifUpdatedAt) throw new BridgeError(409, "This inbox item changed. Refresh it and try again.");
      if (row.kind !== "manual" && !row.live) throw new BridgeError(409, "Nothing waits for this any more.");
      row.state = "open"; row.updatedAt = new Date(Math.max(Date.now(), Date.parse(row.updatedAt) + 1)).toISOString();
      delete row.resolvedAt; delete row.resolution;
      await this.save(rows, undefined, { reopens: [row.id] });
      return row;
    });
  }

  /** Check durable visibility immediately before a send, without reconciling
   * sources or holding the store lock during provider I/O. */
  isOpenForPush(id: string): Promise<boolean> {
    return this.withStoreLock(async () => {
      const row = (await this.read()).find(item => item.id === id);
      return !!row && row.state === "open" && (row.kind === "manual" || row.live === true)
        && !(await this.readReopened()).has(id);
    });
  }

  /** Reconcile and return the open snapshot a push sweep may alert about.
   * `firstOpen` is carried separately from the public list so a reword or a
   * same-id reopen can never look like a first creation. */
  async tick(): Promise<InboxTickItem[]> {
    const result = await this.run({ action: "list", rules: true });
    const items = Array.isArray(result.items) ? result.items as (InboxItem & { blocks?: boolean })[] : [];
    const reopened = await this.readReopened();
    return items.map(item => ({ ...item, firstOpen: !reopened.has(item.id) }));
  }
}
