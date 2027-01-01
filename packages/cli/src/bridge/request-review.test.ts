import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { patchLines, type ReviewLook, type ReviewParts } from "./git-host-review.js";
import type { GitHost } from "./git-hosts.js";
import { placeNote, RequestReviews } from "./request-review.js";

const A = "a".repeat(40), B = "b".repeat(40);
const patch = "@@ -16,3 +16,4 @@ keep\n function keep(hour) {\n-  if (!hour) return\n+  if (hour === null) return\n+  save(hour)\n }";
const moved = "@@ -16,3 +16,3 @@ keep\n function keep(hour) {\n-  if (!hour) return\n+  if (hour === null) return\n }";
const place = { root: "/repo", host: { kind: "gitboy", name: "gitboy" } as GitHost, remote: "gitboy.test/team/app", number: 96 };
type Draft = { rev: number; body: string; notes: { id: string; path: string; side: "old" | "new"; line: number | null; text: string; from: { line: number; sha: string }; body: string; sent?: boolean }[] };
/** What the page sends back of a draft it was given. */
const typed = (draft: Draft, edit: (note: Draft["notes"][number]) => object = () => ({})) => draft.notes.map(({ id, path: file, side, text, from, body, ...rest }) => ({ id, path: file, side, text, from, body, ...edit({ id, path: file, side, text, from, body, ...rest }) }));

it("counts the lines of a patch on both sides, and nothing past its hunks", () => {
  expect(patchLines(`${patch}\n\\ No newline at end of file`)).toEqual([{ side: "new", line: 16, text: "function keep(hour) {", other: 16 }, { side: "old", line: 17, text: "  if (!hour) return" },
    { side: "new", line: 17, text: "  if (hour === null) return" }, { side: "new", line: 18, text: "  save(hour)" }, { side: "new", line: 19, text: "}", other: 18 }]);
});

describe("a review of a request", () => {
  let folder: string, host: ReviewLook, sent: ReviewParts[], ids: number;
  /** What the host does with what it is sent: keep so many parts, then answer or not. */
  let take: number, answers: boolean, readable: boolean;
  const reviews = () => new RequestReviews({
    file: path.join(folder, "reviews.json"),
    look: async () => { if (!readable) throw new Error("no answer"); return structuredClone(host); },
    send: async (_root, _host, _request, parts) => {
      sent.push(structuredClone(parts));
      let left = take;
      for (const note of parts.notes) { if (!left--) throw new Error("connection reset"); host.remarks.push({ id: `l${++ids}`, author: "me", own: true, at: "t", body: note.body, path: note.path, side: note.side, line: note.line }); }
      if (parts.body || (parts.verdict && parts.verdict !== "comment")) { if (!left--) throw new Error("connection reset"); host.said.push({ id: `r${++ids}`, body: parts.body ?? "", ...(parts.verdict && parts.verdict !== "comment" ? { verdict: parts.verdict } : {}), headSha: host.headSha }); }
      if (!answers) throw new Error("timed out");
    },
  });
  const note = (line: number, body: string) => ({ id: randomUUID(), path: "src/tides.ts", side: "new" as const, body, from: { line, sha: A }, text: patchLines(patch).find(row => row.side === "new" && row.line === line)?.text ?? "" });
  const write = async (on: RequestReviews, more: object = {}) => (await on.save(place, { headSha: A, account: "me", verdict: "changes", body: "", rev: 0, notes: [note(17, "A missing hour?"), note(18, "Add a test.")], ...more })).draft as Draft;
  const send = (on: RequestReviews, draft: Draft, headSha = A) => on.send(place, { rev: draft.rev, headSha }) as Promise<Record<string, any>>;

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), "phren-review-")); sent = []; ids = 100; take = 99; answers = true; readable = true;
    host = { number: 96, title: "Save the first tide", url: "https://gitboy.test/team/app/pulls/96", author: "mistfern", head: "fix/hour", base: "main", state: "open", headSha: A, account: "me", own: false, truncated: false,
      files: [{ path: "src/tides.ts", status: "M", additions: 2, deletions: 1, patch }], remarks: [{ id: "l1", author: "reedling", own: false, at: "t", body: "Good.", path: "src/tides.ts", side: "new", line: 17 }], said: [] };
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  it("keeps a draft over a restart, shows what others wrote, and sends nothing by itself", async () => {
    const draft = await write(reviews());
    const again = await reviews().open(place) as Record<string, any>;
    expect(again.draft).toEqual(draft);
    expect(again.remarks).toHaveLength(1);
    expect(await reviews().waiting(place.remote)).toEqual({ 96: 2 });
    expect(sent).toEqual([]);
  });

  it("sends all comments and the verdict as one review, then the draft is gone", async () => {
    const on = reviews(), answer = await send(on, await write(on));
    expect(answer).toMatchObject({ ok: true, draft: null, sent: { verdict: "changes", author: "mistfern", notes: [{ line: 17 }, { line: 18 }] } });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ verdict: "changes", notes: [{ line: 17, body: "A missing hour?" }, { line: 18 }] });
    expect(await on.waiting(place.remote)).toEqual({});
  });

  it("stopped halfway, sends only the rest, also after a restart", async () => {
    take = 1;
    const first = reviews(), stopped = await send(first, await write(first));
    expect(stopped).toMatchObject({ ok: false, reason: "partly", message: "connection reset" });
    expect(stopped.draft.notes.map((item: { sent?: boolean }) => item.sent === true)).toEqual([true, false]);
    take = 99;
    expect(await send(reviews(), stopped.draft)).toMatchObject({ ok: true });
    expect(sent[1].notes.map(item => item.body)).toEqual(["Add a test."]);
    expect(host.remarks.filter(item => item.own)).toHaveLength(2);
    expect(host.said).toHaveLength(1);
  });

  it("counts as sent what arrived when only the answer was lost", async () => {
    answers = false;
    const on = reviews();
    expect(await send(on, await write(on, { body: "Nearly there." }))).toMatchObject({ ok: true, draft: null });
    expect(host.said).toHaveLength(1);
  });

  it("says so when it cannot know what arrived, and reads before it sends again", async () => {
    const on = reviews(), draft = await write(on), inner = on as unknown as { out: (...args: unknown[]) => Promise<void> }, out = inner.out;
    inner.out = async (...args) => { await out(...args); readable = false; throw new Error("timed out"); };
    const lost = await send(on, draft);
    expect(lost).toMatchObject({ ok: false, reason: "unknown" });
    inner.out = out; readable = true;
    expect(await send(on, lost.draft)).toMatchObject({ ok: true });
    expect(sent).toHaveLength(1);
  });

  it("takes an older comment with the same words for the older one, not for this review's", async () => {
    host.remarks.push({ id: "l2", author: "me", own: true, at: "t", body: "Add a test.", path: "src/tides.ts", side: "new", line: 18 });
    const on = reviews(); await send(on, await write(on));
    expect(sent[0].notes).toHaveLength(2);
  });

  it("stops when the branch moved, keeps the comments, and finds their lines on the new commit", async () => {
    const on = reviews(), draft = await write(on);
    host.headSha = B; host.files = [{ ...host.files[0], patch: moved }];
    expect(await send(on, draft)).toMatchObject({ ok: false, reason: "moved", headSha: B, draft: { rev: draft.rev } });
    expect(sent).toEqual([]);
    const next = (await on.save(place, { headSha: B, account: "me", verdict: "changes", body: "See below.", rev: draft.rev, notes: typed(draft) })).draft as Draft;
    expect(next.notes.map(item => item.line)).toEqual([17, null]);
    expect(await send(on, next, B)).toMatchObject({ ok: true });
    expect(sent[0].notes).toHaveLength(1);
    expect(sent[0].body).toBe("See below.\n\n`src/tides.ts`, line 18 at aaaaaaa:\nAdd a test.");
  });

  it("lets a person only comment on their own request, and refuses a closed one", async () => {
    const on = reviews(), draft = await write(on);
    host.own = true;
    expect(await send(on, draft)).toMatchObject({ ok: false, reason: "own" });
    host.state = "merged";
    expect(await send(on, draft)).toMatchObject({ ok: false, reason: "merged", draft: { notes: [{}, {}] } });
    expect(sent).toEqual([]);
  });

  it("approves without a comment, and not a second time for the same commit", async () => {
    const on = reviews(), draft = await write(on, { verdict: "approve", notes: [] });
    expect(await send(on, draft)).toMatchObject({ ok: true });
    host.standing = "approve";
    expect(await send(on, await write(on, { verdict: "approve", notes: [] }))).toMatchObject({ ok: true });
    expect(sent).toHaveLength(1);
  });

  it("asks for a sentence where the host wants one", async () => {
    host.changesNeedWords = true;
    const on = reviews();
    expect(await send(on, await write(on))).toMatchObject({ ok: false, reason: "words" });
    expect(sent).toEqual([]);
  });

  it("does not let an old window overwrite or send a newer draft, and sends one press once", async () => {
    const on = reviews(), draft = await write(on);
    await expect(write(on)).rejects.toMatchObject({ status: 409 });
    await expect(send(on, { ...draft, rev: draft.rev + 1 })).rejects.toMatchObject({ status: 409 });
    const both = await Promise.allSettled([send(on, draft), send(on, draft)]);
    expect(both.map(item => item.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(sent).toHaveLength(1);
  });

  it("takes no comment on a file the request does not have", async () => {
    await expect(write(reviews(), { notes: [{ ...note(17, "x"), path: "other.ts" }] })).rejects.toMatchObject({ status: 409 });
    await expect(readFile(path.join(folder, "reviews.json"))).rejects.toThrow();
  });

  it("keeps a comment written while the branch moved or the host is silent, and sends it from its line on the new commit", async () => {
    host.headSha = B; host.files = [{ ...host.files[0], patch: patch.replace("@@ -16,3 +16,4 @@", "@@ -36,3 +36,4 @@") }];
    const on = reviews(), first = await on.save(place, { headSha: A, account: "me", verdict: "comment", body: "", rev: 0, notes: [note(18, "Add a test.")] }) as any;
    expect(first).toMatchObject({ ok: true, headSha: B, draft: { headSha: A, notes: [{ line: 18, body: "Add a test." }] } });
    readable = false;
    const second = await on.save(place, { headSha: A, account: "me", verdict: "comment", body: "", rev: 1, notes: [...typed(first.draft), note(17, "And this.")] }) as any;
    expect(second.draft.notes).toHaveLength(2);
    readable = true;
    expect(await send(on, second.draft)).toMatchObject({ ok: false, reason: "moved" });
    const next = await on.save(place, { headSha: B, account: "me", verdict: "comment", body: "", rev: 2, notes: typed(second.draft) }) as any;
    expect(next.draft.notes.map((item: { line: number }) => item.line)).toEqual([38, 37]);
    expect(await send(on, next.draft, B)).toMatchObject({ ok: true });
  });

  /** Send everything, and lose the answer and the reading after it. */
  async function lost(on: RequestReviews, draft: Draft): Promise<Draft> {
    const inner = on as unknown as { out: (...args: unknown[]) => Promise<void> }, out = inner.out;
    inner.out = async (...args) => { await out(...args); readable = false; throw new Error("timed out"); };
    const answer = await send(on, draft);
    expect(answer.reason).toBe("unknown");
    inner.out = out; readable = true;
    return answer.draft;
  }

  it.each([["gone", null], ["moved", 20]])("sends nothing twice when the answer was lost and then the branch moved: the line is %s", async (_word, line) => {
    const on = reviews(), draft = await lost(on, await write(on, { body: "Nearly there." }));
    host.headSha = B; host.files = [{ ...host.files[0], patch: moved }]; host.remarks.at(-1)!.line = line;
    const again = reviews(), next = (await again.save(place, { headSha: B, account: "me", verdict: "changes", body: "Nearly there.", rev: draft.rev, notes: typed(draft) })).draft as Draft;
    expect(next.notes.map(item => item.sent)).toEqual([true, true]);
    expect(await send(again, next, B)).toMatchObject({ ok: true, sent: { body: "Nearly there." } });
    expect(sent).toHaveLength(1);
  });

  it("does not send a comment or a text again because it was changed after a lost answer, and keeps the new words", async () => {
    const on = reviews(), draft = await lost(on, await write(on, { body: "Nearly there." }));
    const late = await on.save(place, { headSha: A, account: "me", verdict: "changes", body: "Nearly there, thanks.", rev: draft.rev, notes: typed(draft, item => item.body === "Add a test." ? { body: "Add two tests." } : {}) }) as any;
    expect(late).toMatchObject({ ok: false, reason: "sent", draft: { body: "", notes: [{ sent: true }, { sent: true, body: "Add a test." }], sending: { said: "Nearly there." } } });
    // The person decides to say the new words too.
    const more = (await on.save(place, { headSha: A, account: "me", verdict: "changes", body: "", rev: late.draft.rev, notes: [...typed(late.draft), note(18, "Add two tests.")] })).draft as Draft;
    expect(await send(on, more)).toMatchObject({ ok: true, sent: { body: "Nearly there." } });
    expect(sent.slice(1)).toMatchObject([{ notes: [{ body: "Add two tests." }] }]);
    expect(sent[1].body ?? sent[1].verdict).toBeUndefined();
  });

  it("does not let anything be changed while it is not known what arrived", async () => {
    const on = reviews(), draft = await lost(on, await write(on));
    readable = false;
    await expect(on.save(place, { headSha: A, account: "me", verdict: "changes", body: "More", rev: draft.rev, notes: typed(draft) })).rejects.toMatchObject({ status: 502 });
  });

  it("sends in no other name than the one it was written with, until the person takes it over", async () => {
    const on = reviews(), draft = await write(on, { verdict: "approve", notes: [note(17, "Good.")] });
    host.account = "other";
    expect(await send(on, draft)).toMatchObject({ ok: false, reason: "account", message: "You wrote this as @me, and this computer is signed in as @other now.", draft: { rev: draft.rev } });
    expect(sent).toEqual([]);
    await expect(on.save(place, { headSha: A, account: "third", verdict: "approve", body: "", rev: draft.rev, notes: typed(draft) })).resolves.toMatchObject({ ok: false, reason: "account" });
    const taken = (await on.save(place, { headSha: A, account: "other", verdict: "approve", body: "", rev: draft.rev, notes: typed(draft) })).draft as Draft;
    expect(await send(on, taken)).toMatchObject({ ok: true });
  });

  it("does not hand a half-sent review to another account", async () => {
    take = 1;
    const on = reviews(), { draft } = await send(on, await write(on));
    host.account = "other"; host.remarks.forEach(item => { item.own = false; });
    for (const account of ["me", "other"]) expect(await on.save(place, { headSha: A, account, verdict: "changes", body: "", rev: draft.rev, notes: typed(draft) })).toMatchObject({ ok: false, reason: "account" });
    expect(sent).toHaveLength(1);
  });

  it("looks the lines up again when the request points at another branch, and waits for a second press", async () => {
    const on = reviews(), draft = await write(on, { notes: [{ ...note(17, "Why?"), side: "old", text: "  if (!hour) return" }] });
    host.files = [{ ...host.files[0], patch: "@@ -10,3 +16,4 @@\n function keep(hour) {\n-  if (!hour) return\n+  if (hour === null) return\n+  save(hour)\n }\n@@ -17,1 +30,0 @@\n-old" }];
    const stopped = await send(on, draft);
    expect(stopped).toMatchObject({ ok: false, reason: "lines", draft: { notes: [{ line: 11 }] } });
    expect(sent).toEqual([]);
    expect(await send(on, stopped.draft)).toMatchObject({ ok: true });
    expect(sent[0].notes[0].line).toBe(11);
  });

  it("does not guess between lines that read the same", () => {
    const one = (text: string) => [{ path: "a.ts", status: "M" as const, additions: 1, deletions: 0, patch: text }], note = { path: "a.ts", side: "new" as const, line: 4, text: "}", near: ["  b()", "end"] as [string, string] };
    // It moved from 4 to 6, and another one stands at 4 now.
    expect(placeNote(note, one("@@ -1,6 +1,7 @@\n x\n y\n+  a()\n }\n   b()\n }\n end"))).toMatchObject({ line: 6 });
    expect(placeNote(note, one("@@ -1,5 +1,6 @@\n x\n y\n+  a()\n }\n   c()\n }"))).toMatchObject({ line: null });
    expect(placeNote(note, one("@@ -1,2 +1,3 @@\n x\n+y\n }"))).toMatchObject({ line: 3 });
  });

  it("does not ask for changes a second time on the next commit, and does approve that one anew", async () => {
    for (const [verdict, count] of [["changes", 1], ["approve", 2]] as const) {
      sent = []; host.headSha = A; host.said = [];
      const on = reviews(), draft = await lost(on, await write(on, { verdict, notes: [] }));
      host.headSha = B;
      const next = (await on.save(place, { headSha: B, account: "me", verdict, body: "", rev: draft.rev, notes: [] })).draft as Draft;
      expect(await send(on, next, B)).toMatchObject({ ok: true });
      expect(sent).toHaveLength(count);
    }
  });

  it("counts a draft of a text or a verdict alone as something that waits", async () => {
    const on = reviews(); await write(on, { verdict: "approve", notes: [] });
    expect(await on.waiting(place.remote)).toEqual({ 96: 1 });
  });
});
