import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { providerFor, type GitHost } from "./git-hosts.js";
import { patchLines, type ReviewFile, type ReviewLook, type ReviewNote, type ReviewParts } from "./git-host-review.js";
import { HostApiError } from "./git-host-http.js";
import { atomicInPrivateDir, BridgeError, bridgeRoot, type Json } from "./protocol.js";

/**
 * Reviewing a request: comments on its lines are kept here as a draft, per
 * request, until a person sends them as one review. The draft outlives a
 * restart. Nothing is sent by itself, and nothing twice: before each sending
 * the request is read again, and what the host already has counts as sent, also
 * when its answer never arrived. A branch that moved stops the sending.
 */
const MAX_DRAFTS = 100;
const MAX_NOTES = 200;

const noteSchema = z.object({
  id: z.string().uuid(), path: z.string().min(1).max(4096), side: z.enum(["old", "new"]),
  /** Null once the commit under review no longer has it. */
  line: z.number().int().positive().nullable(),
  /** The line as it read when it was commented on, and where that was. */
  text: z.string().max(2000), from: z.object({ line: z.number().int().positive(), sha: z.string().max(64) }).strict(),
  body: z.string().trim().min(1).max(10_000), sent: z.literal(true).optional(),
}).strict();
const draftSchema = z.object({
  /** `domain/owner/repo`, and the request's number in it. */
  remote: z.string().min(1).max(1024), number: z.number().int().positive(),
  /** The commit the person looked at. */
  headSha: z.string().regex(/^[0-9a-f]{7,64}$/),
  verdict: z.enum(["comment", "approve", "changes"]), body: z.string().max(20_000),
  notes: z.array(noteSchema).max(MAX_NOTES),
  /** Set before the first thing goes out: what was there before, so that what appears later is known as this review's. */
  sending: z.object({ known: z.array(z.string().max(100)).max(5000), bodySent: z.literal(true).optional() }).strict().optional(),
  rev: z.number().int().min(0), changedAt: z.string().datetime(),
}).strict();
export type ReviewDraft = z.infer<typeof draftSchema>;
const fileSchema = z.object({ version: z.literal(1), drafts: z.array(draftSchema).max(MAX_DRAFTS) }).strict();
const inputSchema = z.object({
  headSha: draftSchema.shape.headSha, verdict: draftSchema.shape.verdict, body: draftSchema.shape.body,
  notes: z.array(z.object({ id: z.string().uuid(), path: noteSchema.shape.path, side: noteSchema.shape.side, line: noteSchema.shape.line, body: noteSchema.shape.body }).strict()).max(MAX_NOTES),
  rev: z.number().int().min(0),
}).strict();

const same = (a: string, b: string) => a.replace(/\r\n/g, "\n").trim() === b.replace(/\r\n/g, "\n").trim();

/** Where a comment stands on another commit: the same line, or the one line of its file that reads the same. */
export function placeNote(note: Pick<ReviewDraft["notes"][number], "path" | "side" | "line" | "text">, files: readonly ReviewFile[]): { path: string; line: number | null } {
  const file = files.find(item => item.path === note.path) ?? files.find(item => item.oldPath === note.path);
  if (!file?.patch) return { path: note.path, line: null };
  const lines = patchLines(file.patch).filter(line => line.side === note.side && line.text.slice(0, 2000) === note.text);
  const here = lines.find(line => line.line === note.line) ?? (lines.length === 1 ? lines[0] : undefined);
  return { path: file.path, line: here?.line ?? null };
}

/** The review's own text, with the comments whose line is gone. */
export function reviewBody(draft: Pick<ReviewDraft, "body" | "notes">): string {
  return [draft.body.trim(), ...draft.notes.filter(note => note.line === null && !note.sent)
    .map(note => `\`${note.path.replace(/`/g, "")}\`, line ${note.from.line} at ${note.from.sha.slice(0, 7)}:\n${note.body.trim()}`)].filter(Boolean).join("\n\n");
}

/** Its own words go once; a comment that lost its line after that still has to. */
const textLeft = (draft: ReviewDraft): string => reviewBody(draft.sending?.bodySent ? { ...draft, body: "" } : draft);

/** What the host has of this draft already, by what appeared there since it began to go out. */
export function settle(draft: ReviewDraft, look: ReviewLook): ReviewDraft {
  if (!draft.sending) return draft;
  const known = new Set(draft.sending.known), free = look.remarks.filter(item => item.own && !known.has(item.id));
  const next = structuredClone(draft);
  for (const note of next.notes) {
    if (note.sent || note.line === null) continue;
    // A host may have moved the line since; the text and the file say enough then.
    const at = free.findIndex(item => item.path === note.path && item.side === note.side && (item.line === note.line || item.line === null) && same(item.body, note.body));
    if (at >= 0) { free.splice(at, 1); note.sent = true; }
  }
  const body = textLeft(draft);
  if (body && look.said.some(item => !known.has(item.id) && same(item.body, body))) {
    next.sending!.bodySent = true;
    for (const note of next.notes) if (note.line === null) note.sent = true;
  }
  return next;
}

/** What is left, or null when everything is there. */
export function remaining(draft: ReviewDraft, look: ReviewLook): ReviewParts | null {
  const others = new Map<string, number>(look.files.flatMap(file => file.patch ? patchLines(file.patch).filter(line => line.other).map((line): [string, number] => [`${file.path}\0${line.line}`, line.other!]) : []));
  const notes = draft.notes.filter(note => !note.sent && note.line !== null).map((note): ReviewNote => {
    const oldPath = look.files.find(file => file.path === note.path)?.oldPath, otherLine = note.side === "new" ? others.get(`${note.path}\0${note.line}`) : undefined;
    return { id: note.id, path: note.path, side: note.side, line: note.line!, body: note.body, ...(oldPath ? { oldPath } : {}), ...(otherLine ? { otherLine } : {}) };
  });
  const body = textLeft(draft);
  const known = new Set(draft.sending?.known ?? []);
  // A verdict that came with a review of ours, or that stands for this commit, is not given again.
  const given = draft.verdict === "comment" || look.standing === draft.verdict
    || look.said.some(item => !known.has(item.id) && item.verdict === draft.verdict && (!item.headSha || item.headSha === draft.headSha));
  const verdict = given && (draft.sending || draft.verdict !== "comment") ? undefined : draft.verdict;
  if (!notes.length && !body && (!verdict || verdict === "comment")) return null;
  return { notes, ...(body ? { body } : {}), ...(verdict ? { verdict } : {}) };
}

export interface RequestReviewOptions {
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

  constructor(options: RequestReviewOptions = {}) {
    this.file = options.file ?? path.join(bridgeRoot(), "request-reviews.json");
    this.now = options.now ?? Date.now;
    this.look = options.look ?? ((root, host, request) => provided(host).look(root, request, host));
    this.out = options.send ?? ((root, host, request, parts, look) => provided(host).send(root, request, parts, look, host));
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

  /** How many comments wait per request of a repository, for its list. */
  async waiting(remote: string): Promise<Record<string, number>> {
    return Object.fromEntries((await this.load()).filter(item => item.remote === remote).map(item => [item.number, item.notes.filter(note => !note.sent).length]));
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
    return { ok: true, ...view(look), draft: draft ? settle(draft, look) : null };
  }

  /** Keep what the person wrote. `rev` is the draft they wrote it on; another window's newer one is not overwritten. */
  async save(place: ReviewPlace, data: unknown): Promise<Json> {
    const input = inputSchema.parse(data), before = await this.find(place);
    if (this.busy.has(key(place))) throw new BridgeError(409, "This review is being sent.", { code: "review-busy" });
    // A new comment, or another commit, is placed on the request as it is now.
    const look = !before || before.headSha !== input.headSha || input.notes.some(note => !before.notes.some(old => old.id === note.id)) ? await this.read(place) : undefined;
    if (look && look.headSha !== input.headSha) return { ok: false, reason: "moved", headSha: look.headSha, message: "The branch changed. Look at the new commit first." };
    const draft = await this.update(place, old => {
      if ((old?.rev ?? 0) !== input.rev) throw new BridgeError(409, "This review was changed in another window. Load it again.", { code: "review-changed" });
      const notes = input.notes.map((note): ReviewDraft["notes"][number] => {
        const known = old?.notes.find(item => item.id === note.id);
        // What went out already stays as it was sent.
        if (known?.sent) return known;
        if (known) return { ...known, body: note.body, ...(look ? placeNote(known, look.files) : {}) };
        const file = look!.files.find(item => item.path === note.path), line = file?.patch && patchLines(file.patch).find(item => item.side === note.side && item.line === note.line);
        if (!line) throw new BridgeError(409, "This line is not part of the request.");
        return { id: note.id, path: note.path, side: note.side, line: line.line, text: line.text.slice(0, 2000), from: { line: line.line, sha: look!.headSha }, body: note.body };
      });
      for (const note of old?.notes ?? []) if (note.sent && !notes.some(item => item.id === note.id)) notes.push(note);
      if (!notes.length && !input.body.trim() && input.verdict === "comment") return undefined;
      return { remote: place.remote, number: place.number, headSha: input.headSha, verdict: input.verdict, body: input.body, notes, ...(old?.sending ? { sending: { known: old.sending.known, ...(old.sending.bodySent && old.body === input.body ? { bodySent: true as const } : {}) } } : {}), rev: 0, changedAt: "" };
    });
    return { ok: true, draft: draft ?? null };
  }

  async discard(place: Pick<ReviewPlace, "remote" | "number">): Promise<Json> {
    if (this.busy.has(key(place))) throw new BridgeError(409, "This review is being sent.", { code: "review-busy" });
    await this.update(place, () => undefined);
    return { ok: true, draft: null };
  }

  /** The person's press. `rev` and `headSha` are what stood on their screen. */
  async send(place: ReviewPlace, data: unknown): Promise<Json> {
    const asked = z.object({ rev: z.number().int().min(1), headSha: draftSchema.shape.headSha }).strict().parse(data), id = key(place);
    if (this.busy.has(id)) throw new BridgeError(409, "This review is being sent.", { code: "review-busy" });
    this.busy.add(id);
    try {
      let draft = await this.find(place);
      if (!draft || draft.rev !== asked.rev || draft.headSha !== asked.headSha) throw new BridgeError(409, "This review was changed in another window. Load it again.", { code: "review-changed" });
      const look = await this.read(place);
      if (look.state !== "open") return { ok: false, reason: look.state, message: `This request is ${look.state}. Your comments are kept here.`, draft };
      if (look.headSha !== draft.headSha) return { ok: false, reason: "moved", headSha: look.headSha, message: "The branch changed before you sent your review.", draft };
      if (look.own && draft.verdict !== "comment") return { ok: false, reason: "own", message: "This request is yours, so somebody else has to approve it.", draft };
      draft = settle(draft, look);
      const parts = remaining(draft, look);
      if (!parts) return this.done(place, draft, look);
      if (parts.verdict === "changes" && look.changesNeedWords && !parts.body) return { ok: false, reason: "words", message: `${place.host.name} wants a sentence with it: say what should change.`, draft };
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
      const message = failure instanceof HostApiError || failure instanceof Error ? failure.message.slice(0, 500) : "The host took only a part of it.";
      return { ok: false, reason: "partly", draft, message };
    } finally { this.busy.delete(id); }
  }

  private async done(place: ReviewPlace, draft: ReviewDraft, look: ReviewLook): Promise<Json> {
    await this.update(place, () => undefined);
    return { ok: true, sent: { verdict: draft.verdict, headSha: draft.headSha, author: look.author, body: draft.body.trim(), notes: draft.notes.map(({ path: file, line, body }) => ({ path: file, line, body })) }, ...view(look), draft: null };
  }
}

const key = (place: Pick<ReviewPlace, "remote" | "number">) => createHash("sha256").update(`${place.remote}\0${place.number}`).digest("hex");
/** What a screen shows of a look: the provider's own anchors and the account's earlier words stay here. */
const view = ({ anchor: _anchor, said: _said, ...rest }: ReviewLook) => rest;
