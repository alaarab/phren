import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { providerFor, type GitHost } from "./git-hosts.js";
import { patchLines, type ReviewFile, type ReviewLook, type ReviewNote, type ReviewParts } from "./git-host-review.js";
import { readWithAccount, withWriteAccount } from "./git-selection.js";
import { HostApiError } from "./git-host-http.js";
import { cardLine, type OwnerPresses } from "./owner-press.js";
import type { OwnerCard } from "./owner-confirm.js";
import { atomicInPrivateDir, BridgeError, bridgeRoot, type Json } from "./protocol.js";

/**
 * Reviewing a request: comments on its lines are kept here as a draft, per
 * request, until a person sends them as one review. The draft outlives a
 * restart. Nothing is sent by itself, and nothing twice: before each sending
 * the request is read again, and what the host already has counts as sent, also
 * when its answer never arrived; while that is open, an edit reads first too.
 * A branch that moved, lines that read differently, or another account than
 * the one it was written with stop the sending. None of them drops a word.
 * The press itself is confirmed on the paired phone, and only what its card
 * said goes out (owner-press.ts).
 */
const MAX_DRAFTS = 100;
const MAX_NOTES = 200;

const noteSchema = z.object({
  id: z.string().uuid(), path: z.string().min(1).max(4096), side: z.enum(["old", "new"]),
  /** Null once the commit under review no longer has it. */
  line: z.number().int().positive().nullable(),
  /** The line as it read when it was commented on, and where that was. */
  text: z.string().max(2000), near: z.tuple([z.string().max(2000).nullable(), z.string().max(2000).nullable()]).optional(), from: z.object({ line: z.number().int().positive(), sha: z.string().max(64) }).strict(),
  /** The lines it could stand on, when more than one reads the same. Only the person picks one. */
  maybe: z.array(z.number().int().positive()).min(2).max(50).optional(),
  body: z.string().trim().min(1).max(10_000), sent: z.literal(true).optional(),
}).strict();
const draftSchema = z.object({
  /** `domain/owner/repo`, and the request's number in it. */
  remote: z.string().min(1).max(1024), number: z.number().int().positive(),
  /** The account it was written with. It goes out in no other name. */
  account: z.string().max(255),
  /** The commit the person looked at. */
  headSha: z.string().regex(/^[0-9a-f]{7,64}$/),
  verdict: z.enum(["comment", "approve", "changes"]), body: z.string().max(20_000),
  notes: z.array(noteSchema).max(MAX_NOTES),
  /** Set before the first thing goes out. `known`: what was there before or is accounted for, so that anything else of this
   * account is this review's. `said`: the text of it that arrived; `gave`: the verdict that did. */
  sending: z.object({ known: z.array(z.string().max(100)).max(6000), said: z.string().max(200_000).optional(),
    gave: z.object({ verdict: z.enum(["comment", "approve", "changes"]), headSha: z.string().max(64).optional() }).strict().optional() }).strict().optional(),
  rev: z.number().int().min(0), changedAt: z.string().datetime(),
}).strict();
export type ReviewDraft = z.infer<typeof draftSchema>;
const fileSchema = z.object({ version: z.literal(1), drafts: z.array(draftSchema).max(MAX_DRAFTS) }).strict();
const inputSchema = z.object({
  headSha: draftSchema.shape.headSha, account: draftSchema.shape.account, verdict: draftSchema.shape.verdict, body: draftSchema.shape.body,
  /** `text` and `from` say where a new comment was written; a saved one keeps its own. */
  notes: z.array(z.object({ id: z.string().uuid(), path: noteSchema.shape.path, side: noteSchema.shape.side, body: noteSchema.shape.body, text: noteSchema.shape.text, from: noteSchema.shape.from,
    /** The line the person picked of several, or null to send the comment without one. */
    at: z.number().int().positive().nullable().optional() }).strict()).max(MAX_NOTES),
  rev: z.number().int().min(0),
}).strict();

const same = (a: string, b: string) => a.replace(/\r\n/g, "\n").trim() === b.replace(/\r\n/g, "\n").trim();

type Note = ReviewDraft["notes"][number];
type Near = NonNullable<Note["near"]>;
const cut = (text: string | undefined) => text === undefined ? null : text.slice(0, 2000);

/**
 * Where a comment stands on the request as it is now: the line that reads the
 * same between the same neighbours, else the only one that reads the same. A
 * line that is gone is null, and so is one that could be several: never a
 * guess. `maybe` names those, for the person to pick from.
 */
export function placeNote(note: Pick<Note, "path" | "side" | "line" | "text" | "near">, files: readonly ReviewFile[]): { path: string; line: number | null; near?: Near; maybe?: number[] } {
  const file = files.find(item => item.path === note.path) ?? files.find(item => item.oldPath === note.path);
  if (!file?.patch) return { path: note.path, line: null };
  const all = patchLines(file.patch).map((line, at, rows) => ({ ...line, near: [cut(rows[at - 1]?.text), cut(rows[at + 1]?.text)] as Near }));
  const alike = all.filter(line => line.side === note.side && cut(line.text) === note.text);
  const between = alike.filter(line => note.near?.some(text => text !== null) && note.near.every((text, at) => text === null || line.near[at] === null || text === line.near[at]));
  const found = between.find(line => line.line === note.line) ?? (between.length === 1 ? between[0] : alike.length === 1 ? alike[0] : undefined);
  const several = found ? [] : (between.length > 1 ? between : alike).map(line => line.line).slice(0, 50);
  return { path: file.path, line: found?.line ?? null, ...(found ? { near: found.near } : {}), ...(several.length > 1 ? { maybe: several } : {}) };
}

/** The comment's own number, when that line still reads the same between the same neighbours. */
export function placeAt(note: Pick<Note, "path" | "side" | "line" | "text" | "near">, files: readonly ReviewFile[]): { path: string; line: number; near: Near } | undefined {
  const rows = patchLines(files.find(item => item.path === note.path)?.patch ?? ""), at = rows.findIndex(row => row.side === note.side && row.line === note.line && cut(row.text) === note.text);
  const near: Near = [cut(rows[at - 1]?.text), cut(rows[at + 1]?.text)];
  return at >= 0 && (!note.near || near.every((text, side) => text === note.near![side])) ? { path: note.path, line: note.line!, near } : undefined;
}

/** The review's own text, with the comments whose line is gone. */
export function reviewBody(draft: Pick<ReviewDraft, "body" | "notes">): string {
  return [draft.body.trim(), ...draft.notes.filter(note => note.line === null && !note.sent)
    .map(note => `\`${note.path.replace(/`/g, "")}\`, line ${note.from.line} at ${note.from.sha.slice(0, 7)}:\n${note.body.trim()}`)].filter(Boolean).join("\n\n");
}

/** What the host has of this draft already, by what this account added there since it began to go out. */
export function settle(draft: ReviewDraft, look: ReviewLook): ReviewDraft {
  if (!draft.sending || look.account !== draft.account) return draft;
  const known = new Set(draft.sending.known), next = structuredClone(draft), sending = next.sending!, moved = look.headSha !== draft.headSha;
  const free = look.remarks.filter(item => item.own && !known.has(item.id));
  // The surest first. A host may have moved or dropped the line since; on another commit the words of the comment are enough.
  const fits: ((item: ReviewLook["remarks"][number], note: Note) => boolean)[] = [
    (item, note) => item.path === note.path && item.line === note.line,
    (item, note) => item.path === note.path && item.line === null,
    ...(moved ? [(item: ReviewLook["remarks"][number], note: Note) => item.path === note.path, () => true] : [])];
  for (const fit of fits) for (const note of next.notes) {
    if (note.sent || note.line === null) continue;
    const at = free.findIndex(item => item.side === note.side && same(item.body, note.body) && fit(item, note));
    if (at >= 0) { known.add(free.splice(at, 1)[0].id); note.sent = true; }
  }
  const fresh = look.said.filter(item => !known.has(item.id)), gave = fresh.filter(item => item.verdict && item.verdict !== "comment").at(-1);
  if (gave) sending.gave = { verdict: gave.verdict!, ...(gave.headSha ? { headSha: gave.headSha } : {}) };
  const body = reviewBody(draft), said = body ? fresh.find(item => same(item.body, body)) : undefined;
  if (said) {
    known.add(said.id);
    sending.said = [sending.said, draft.body.trim()].filter(Boolean).join("\n\n"); next.body = "";
    for (const note of next.notes) if (note.line === null) note.sent = true;
  }
  sending.known = [...known].slice(-6000);
  return next;
}

/** What of a settled draft is left, or null when everything is there. */
export function remaining(draft: ReviewDraft, look: ReviewLook): ReviewParts | null {
  const others = new Map<string, number>(look.files.flatMap(file => file.patch ? patchLines(file.patch).filter(line => line.other).map((line): [string, number] => [`${file.path}\0${line.line}`, line.other!]) : []));
  const notes = draft.notes.filter(note => !note.sent && note.line !== null).map((note): ReviewNote => {
    const oldPath = look.files.find(file => file.path === note.path)?.oldPath, otherLine = note.side === "new" ? others.get(`${note.path}\0${note.line}`) : undefined;
    return { id: note.id, path: note.path, side: note.side, line: note.line!, body: note.body, ...(oldPath ? { oldPath } : {}), ...(otherLine ? { otherLine } : {}) };
  });
  const body = reviewBody(draft), gave = draft.sending?.gave;
  // A verdict that came with this review, or that stands for this commit, is not given again. An approval is for one commit only.
  const given = draft.verdict === "comment" || look.standing === draft.verdict
    || (gave?.verdict === draft.verdict && (draft.verdict === "changes" || !gave.headSha || gave.headSha === draft.headSha));
  const verdict = given && (draft.sending || draft.verdict !== "comment") ? undefined : draft.verdict;
  if (!notes.length && !body && (!verdict || verdict === "comment")) return null;
  return { notes, ...(body ? { body } : {}), ...(verdict ? { verdict } : {}) };
}

export interface RequestReviewOptions {
  /** Asks the paired phone. Without it only a request the phone signed is sent. */
  press?: OwnerPresses;
  file?: string; now?: () => number;
  look?: (root: string, host: GitHost, request: { number: number; repository: string }) => Promise<ReviewLook>;
  send?: (root: string, host: GitHost, request: { number: number; repository: string }, parts: ReviewParts, look: ReviewLook) => Promise<void>;
}
export interface ReviewPlace { root: string; host: GitHost; remote: string; number: number }

const provided = (host: GitHost) => {
  const provider = providerFor(host);
  if (!provider?.review) throw new BridgeError(409, `Phren cannot review requests on ${provider?.name ?? "this host"} yet.`);
  return provider.review;
};

export class RequestReviews {
  private readonly file: string;
  private readonly now: () => number;
  private readonly look: NonNullable<RequestReviewOptions["look"]>;
  private readonly out: NonNullable<RequestReviewOptions["send"]>;
  private loaded?: Promise<ReviewDraft[]>;
  private writing: Promise<unknown> = Promise.resolve();
  private readonly busy = new Set<string>();
  private readonly press?: OwnerPresses;

  constructor(options: RequestReviewOptions = {}) {
    this.file = options.file ?? path.join(bridgeRoot(), "request-reviews.json");
    this.now = options.now ?? Date.now;
    this.press = options.press;
    this.look = options.look ?? (async (root, host, request) => {
      const { value, account } = await readWithAccount(root, host, () => provided(host).look(root, request, host), () => true);
      return { ...value, ...(account ? { ref: account.id } : {}) };
    });
    this.out = options.send ?? ((root, host, request, parts, look) => withWriteAccount(root, host, look.ref, () => provided(host).send(root, request, parts, look, host)));
  }

  private load(): Promise<ReviewDraft[]> {
    return this.loaded ??= readFile(this.file, "utf8").then(text => fileSchema.parse(JSON.parse(text)).drafts, error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }).catch(error => { this.loaded = undefined; throw new BridgeError(500, `The saved reviews cannot be read: ${error instanceof Error ? error.message.slice(0, 200) : "unreadable"}`); });
  }

  private async find(place: Pick<ReviewPlace, "remote" | "number">): Promise<ReviewDraft | undefined> {
    return (await this.load()).find(item => item.remote === place.remote && item.number === place.number);
  }

  /** One change at a time, on disk before it counts. `change` gets the saved draft and returns the next one; undefined removes it. */
  private update(place: Pick<ReviewPlace, "remote" | "number">, change: (draft: ReviewDraft | undefined) => ReviewDraft | undefined): Promise<ReviewDraft | undefined> {
    const run = this.writing.then(async () => {
      const all = await this.load(), here = (item: ReviewDraft) => item.remote === place.remote && item.number === place.number;
      const before = all.find(here), changed = change(before && structuredClone(before));
      const next = changed && { ...changed, rev: (before?.rev ?? 0) + 1, changedAt: new Date(this.now()).toISOString() };
      const rest = all.filter(item => !here(item));
      // Somebody's words are never dropped to make room.
      if (next && !before && rest.length >= MAX_DRAFTS) throw new BridgeError(409, `${MAX_DRAFTS} reviews wait here already. Send or delete one first.`);
      const kept = next ? [...rest, next] : rest;
      await atomicInPrivateDir(this.file, fileSchema.parse({ version: 1, drafts: kept }), 0o600);
      this.loaded = Promise.resolve(kept);
      return next;
    });
    this.writing = run.catch(() => undefined);
    return run;
  }

  /** How many comments wait per request of a repository, for its list; a draft without any is one thing that waits. */
  async waiting(remote: string): Promise<Record<string, number>> {
    return Object.fromEntries((await this.load()).filter(item => item.remote === remote).map(item => [item.number, item.notes.filter(note => !note.sent).length || 1]));
  }

  private async read(place: ReviewPlace): Promise<ReviewLook> {
    return this.look(place.root, place.host, { number: place.number, repository: place.remote }).catch(error => {
      if (error instanceof BridgeError) throw error;
      throw new BridgeError(502, `The host did not answer: ${error instanceof Error ? error.message.slice(0, 300) : "no answer"}`);
    });
  }

  /** The request with its files, what was said on it, and the draft that waits here. */
  async open(place: ReviewPlace): Promise<Json> {
    const look = await this.read(place), draft = await this.find(place);
    let now = draft && settle(draft, look);
    // What is found to have arrived is written down, so that the screen and the saved draft are one.
    if (now && JSON.stringify(now) !== JSON.stringify(draft) && !this.busy.has(key(place))) {
      const found = now;
      now = await this.update(place, old => old?.rev === draft!.rev ? found : old);
    }
    const waiting = this.press?.waiting(pressKey(place));
    return { ok: true, ...view(look), draft: now ?? null, phone: this.press ? await this.press.phones() > 0 : false, ...(waiting ? { confirm: waiting.card } : {}) };
  }

  private changed(): BridgeError { return new BridgeError(409, "This review was changed in another window. Load it again.", { code: "review-changed" }); }
  private free(place: ReviewPlace): void {
    if (this.busy.has(key(place))) throw new BridgeError(409, "This review is being sent.", { code: "review-busy" });
  }

  /**
   * Keep what the person wrote, on the commit they wrote it on. `rev` is the
   * draft they wrote it on; another window's newer one is not overwritten.
   * `headSha` or `account` other than the draft's is the person's own step to
   * the new commit, or to the account that is signed in now.
   */
  async save(place: ReviewPlace, data: unknown): Promise<Json> {
    const input = inputSchema.parse(data), before = await this.find(place);
    this.free(place);
    if ((before?.rev ?? 0) !== input.rev) throw this.changed();
    const step = !!before && before.headSha !== input.headSha, taken = !!before && before.account !== input.account;
    // While it is open what arrived, the host is asked before anything is changed. Else its answer helps, and nothing waits for it.
    const must = step || taken || !!before?.sending, look = must ? await this.read(place)
      : input.notes.some(note => !before?.notes.some(old => old.id === note.id)) ? await this.read(place).catch(() => undefined) : undefined;
    if (step && look!.headSha !== input.headSha) return { ok: false, reason: "moved", headSha: look!.headSha, message: "The branch changed again. Look at the new commit first." };
    if (before?.sending && (taken || look!.account !== before.account)) return { ok: false, reason: "account", message: `A part of this review may have gone out as @${before.account}. Sign in as @${before.account} to change or send the rest.` };
    if (taken && look!.account !== input.account) return { ok: false, reason: "account", message: `This computer is signed in as @${look!.account}.` };
    const settled = before && look ? settle(before, look) : before;
    const put = async (next: (old: ReviewDraft | undefined) => ReviewDraft | undefined) => {
      const kept = await this.update(place, old => {
        this.free(place);
        if ((old?.rev ?? 0) !== input.rev) throw this.changed();
        return next(old);
      });
      // What the phone was asked about is no longer what would go out.
      this.press?.withdraw(pressKey(place), "changed");
      return kept;
    };
    // Changed here after it had arrived: what is out stays as it is, and the new words are not sent on as if nothing were.
    const late = before && settled && (settled.body !== before.body && !!input.body.trim() && !same(input.body, before.body)
      || settled.notes.some((note, at) => note.sent && !before.notes[at].sent && input.notes.some(item => item.id === note.id && !same(item.body, note.body))));
    if (late) return { ok: false, reason: "sent", draft: await put(() => settled), message: "What you changed had arrived already, in its first words. Your new words are kept beside it: send them too, or delete them." };
    const draft = await put(() => {
      const notes = input.notes.map((note): Note => {
        const known = settled?.notes.find(item => item.id === note.id);
        // What went out already stays as it was sent.
        if (known?.sent) return known;
        if (known) {
          const { maybe, ...rest } = known;
          if (step) return { ...rest, body: note.body, ...placeNote(rest, look!.files) };
          // Picked by hand, of the lines it could be. Anything else leaves it waiting.
          if (maybe && note.at === null) return { ...rest, body: note.body };
          if (maybe && typeof note.at === "number" && maybe.includes(note.at)) return { ...rest, body: note.body, line: note.at, near: undefined };
          return { ...known, body: note.body };
        }
        const fresh = { id: note.id, path: note.path, side: note.side, line: note.from.line, text: note.text, from: note.from, body: note.body };
        if (look?.headSha !== input.headSha) return fresh;
        if (!look.files.some(file => file.path === note.path || file.oldPath === note.path)) throw new BridgeError(409, "This file is not part of the request.");
        // Written on this commit, its number is right as long as the line reads the same there.
        const exact = note.from.sha === look.headSha ? placeAt(fresh, look.files) : undefined;
        return { ...fresh, ...(exact ?? placeNote(fresh, look.files)) };
      });
      for (const note of settled?.notes ?? []) if (note.sent && !notes.some(item => item.id === note.id)) notes.push(note);
      const body = settled && before && settled.body !== before.body ? settled.body : input.body;
      if (!notes.length && !body.trim() && input.verdict === "comment" && !settled?.sending) return undefined;
      return { remote: place.remote, number: place.number, account: input.account, headSha: input.headSha, verdict: input.verdict, body, notes, ...(settled?.sending ? { sending: settled.sending } : {}), rev: 0, changedAt: "" };
    });
    // Where the request stands now, when it was read: the screen may be behind.
    return { ok: true, draft: draft ?? null, ...(look ? { headSha: look.headSha, account: look.account } : {}) };
  }

  async discard(place: ReviewPlace): Promise<Json> {
    this.free(place);
    await this.update(place, () => { this.free(place); return undefined; });
    this.press?.withdraw(pressKey(place), "changed");
    return { ok: true, draft: null };
  }

  /** The person takes the card off their phone again. */
  cancel(place: ReviewPlace): Json { return { ok: true, cancelled: this.press?.withdraw(pressKey(place), "cancelled") ?? false }; }

  /**
   * The person's press. `rev` and `headSha` are what stood on their screen,
   * `press` is this one press, for asking again while the phone is asked, and
   * `resume` joins one that is under way.
   * `signed`: the phone sent this itself, and its signature is the yes.
   */
  async send(place: ReviewPlace, data: unknown, signed = false): Promise<Json> {
    const { press, resume, ...asked } = z.object({ rev: z.number().int().min(1), headSha: draftSchema.shape.headSha, press: z.string().uuid().optional(), resume: z.literal(true).optional() }).strict().parse(data);
    if (signed) return this.alone(place, async () => { const ready = await this.prepare(place, asked); return "answer" in ready ? ready.answer : this.deliver(place, ready); });
    if (!this.press) throw new BridgeError(409, "This computer cannot ask your phone, so nothing is sent from here.");
    const version = `${asked.rev} ${asked.headSha}`, id = press ?? randomUUID();
    // A page opened again goes on waiting. It never presses for the person.
    if (resume) return await this.press.join(pressKey(place), version, id) ?? { ok: false, reason: "over" };
    return this.press.press(pressKey(place), version, id, "POST /v1/projects/:project/git/review", async confirm => {
      const first = await this.alone(place, () => this.prepare(place, asked));
      if ("answer" in first) return first.answer;
      await confirm(reviewCard(place, first));
      // The yes counts for what the card said. The request is read again, and anything else stops here.
      return this.alone(place, async () => {
        const now = await this.prepare(place, asked);
        if ("answer" in now) return now.answer;
        if (stamp(now) !== stamp(first)) return { ok: false, reason: "changed", draft: now.draft, message: "The request changed while your phone was asked, so nothing was sent. Look again, then send." };
        return this.deliver(place, now);
      });
    });
  }

  private async alone<T>(place: ReviewPlace, work: () => Promise<T>): Promise<T> {
    this.free(place);
    const id = key(place);
    this.busy.add(id);
    try { return await work(); } finally { this.busy.delete(id); }
  }

  /** Everything that is checked before something goes out, and what would. */
  private async prepare(place: ReviewPlace, asked: { rev: number; headSha: string }): Promise<Ready | { answer: Json }> {
    let draft = await this.find(place);
    if (!draft || draft.rev !== asked.rev || draft.headSha !== asked.headSha) throw this.changed();
    const look = await this.read(place);
    if (look.state !== "open") return { answer: { ok: false, reason: look.state, message: `This request is ${look.state}. Your comments are kept here.`, draft } };
    if (look.account !== draft.account) return { answer: { ok: false, reason: "account", message: `You wrote this as @${draft.account}, and this computer is signed in as @${look.account} now.`, draft } };
    if (look.headSha !== draft.headSha) return { answer: { ok: false, reason: "moved", headSha: look.headSha, message: "The branch changed before you sent your review.", draft } };
    if (look.own && draft.verdict !== "comment") return { answer: { ok: false, reason: "own", message: "This request is yours, so somebody else has to approve it.", draft } };
    draft = settle(draft, look);
    // The same commit against another branch shows other lines under the same numbers.
    const placed = draft.notes.map((note): Note => note.sent || note.line === null ? note : { ...note, ...(placeAt(note, look.files) ?? placeNote(note, look.files)) });
    if (placed.some((note, at) => note.line !== draft!.notes[at].line || note.path !== draft!.notes[at].path)) {
      const notes = placed, kept = draft;
      return { answer: { ok: false, reason: "lines", draft: await this.update(place, () => ({ ...kept, notes })), message: "The request changed under your comments, so their lines were looked up again. Check where they stand, then send." } };
    }
    const unplaced = draft.notes.filter(note => !note.sent && note.maybe).length;
    if (unplaced) return { answer: { ok: false, reason: "place", draft, message: `${unplaced === 1 ? "One comment fits" : `${unplaced} comments fit`} more than one line. Pick the line first.` } };
    const parts = remaining(draft, look);
    if (!parts) return { answer: await this.done(place, draft, look) };
    if (parts.verdict === "changes" && look.changesNeedWords && !parts.body) return { answer: { ok: false, reason: "words", message: `${place.host.name} wants a sentence with it: say what should change.`, draft } };
    return { draft, look, parts };
  }

  private async deliver(place: ReviewPlace, { draft: from, look, parts }: Ready): Promise<Json> {
    let draft = from;
    const ready = { ...draft, sending: draft.sending ?? { known: [...look.remarks, ...look.said].map(item => item.id).slice(-5000) } };
    draft = (await this.update(place, () => ready))!;
    let failure: unknown;
    await this.out(place.root, place.host, { number: place.number, repository: place.remote }, parts, look).catch(error => { failure = error; });
    // The host's own word on what arrived, whether it answered or not.
    const after = await this.read(place).catch(() => undefined);
    if (!after) return { ok: false, reason: "unknown", draft, message: "The host stopped answering, so it is not known what arrived. Sending again reads the request first and sends only what is missing." };
    const settled = settle(draft, after), left = remaining(settled, after);
    if (!left) return this.done(place, settled, after);
    draft = (await this.update(place, () => settled))!;
    const message = failure instanceof HostApiError || failure instanceof Error ? failure.message.slice(0, 500)
      : left.verdict === "changes" && !left.notes.length && !left.body ? `${place.host.name} did not take your request for changes. This account may not be allowed to ask for them here.` : "The host took only a part of it.";
    return { ok: false, reason: "partly", draft, message };
  }

  private async done(place: ReviewPlace, draft: ReviewDraft, look: ReviewLook): Promise<Json> {
    await this.update(place, () => undefined);
    return { ok: true, sent: { verdict: draft.verdict, headSha: draft.headSha, author: look.author, body: [draft.sending?.said, draft.body.trim()].filter(Boolean).join("\n\n"), notes: draft.notes.map(({ path: file, line, body }) => ({ path: file, line, body })) }, ...view(look), draft: null, phone: true };
  }
}

interface Ready { draft: ReviewDraft; look: ReviewLook; parts: ReviewParts }
/** What a yes is for, down to the letter: the request, its commit and its branch, the account, and every part that goes out. */
const stamp = ({ draft, look, parts }: Ready) => JSON.stringify([draft.rev, look.headSha, look.base, look.account, look.ref, look.number, parts]);

/** What the phone shows, written from the parts that go out. */
export function reviewCard(place: Pick<ReviewPlace, "host" | "remote" | "number">, { look, parts }: Ready): OwnerCard {
  const gitlab = place.host.kind === "gitlab", ref = `${gitlab ? "!" : "#"}${place.number}`, [domain, ...repository] = place.remote.split("/"), count = parts.notes.length;
  const verb = parts.verdict === "approve" ? "Approve" : parts.verdict === "changes" ? "Ask for changes on" : "Comment on";
  const words = [...(parts.body ? [cardLine(parts.body, 160)] : []), ...parts.notes.map(note => `${cardLine(note.path.split("/").at(-1)!, 40)}:${note.line} ${cardLine(note.body, 100)}`)], shown = words.slice(0, 3);
  return { title: cardLine(`${verb} ${ref} in ${repository.join("/")} as @${look.account}${count ? `, ${count} comment${count === 1 ? "" : "s"}` : ""}`, 200),
    detail: [cardLine(look.title, 120), `${cardLine(domain, 100)} · ${look.headSha.slice(0, 7)}`, ...shown, ...(words.length > shown.length ? [`and ${words.length - shown.length} more`] : [])].join("\n") };
}

const pressKey = (place: Pick<ReviewPlace, "remote" | "number">) => `review ${place.remote}#${place.number}`;
const key = (place: Pick<ReviewPlace, "remote" | "number">) => createHash("sha256").update(`${place.remote}\0${place.number}`).digest("hex");
/** What a screen shows of a look: the provider's own anchors and the account's earlier words stay here. */
const view = ({ anchor: _anchor, said: _said, ref: _ref, ...rest }: ReviewLook) => rest;
