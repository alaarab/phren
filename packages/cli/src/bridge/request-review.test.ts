import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { patchLines, type ReviewLook, type ReviewParts } from "./git-host-review.js";
import type { GitHost } from "./git-hosts.js";
import { RequestReviews } from "./request-review.js";

const A = "a".repeat(40), B = "b".repeat(40);
const patch = "@@ -16,3 +16,4 @@ keep\n function keep(hour) {\n-  if (!hour) return\n+  if (hour === null) return\n+  save(hour)\n }";
const moved = "@@ -16,3 +16,3 @@ keep\n function keep(hour) {\n-  if (!hour) return\n+  if (hour === null) return\n }";
const place = { root: "/repo", host: { kind: "gitboy", name: "gitboy" } as GitHost, remote: "gitboy.test/team/app", number: 96 };
type Draft = { rev: number; notes: { id: string; line: number | null; sent?: boolean }[] };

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
  const note = (line: number, body: string) => ({ id: randomUUID(), path: "src/tides.ts", side: "new" as const, line, body });
  const write = async (on: RequestReviews, more: object = {}) => (await on.save(place, { headSha: A, verdict: "changes", body: "", rev: 0, notes: [note(17, "A missing hour?"), note(18, "Add a test.")], ...more })).draft as Draft;
  const send = (on: RequestReviews, draft: Draft, headSha = A) => on.send(place, { rev: draft.rev, headSha }) as Promise<Record<string, any>>;

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), "phren-review-")); sent = []; ids = 100; take = 99; answers = true; readable = true;
    host = { number: 96, title: "Save the first tide", url: "https://gitboy.test/team/app/pulls/96", author: "mistfern", head: "fix/hour", base: "main", state: "open", headSha: A, own: false, truncated: false,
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
    const next = (await on.save(place, { headSha: B, verdict: "changes", body: "See below.", rev: draft.rev, notes: [{ ...note(17, "A missing hour?"), id: draft.notes[0].id }, { ...note(18, "Add a test."), id: draft.notes[1].id }] })).draft as Draft;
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

  it("takes no comment on a line the request does not show", async () => {
    await expect(write(reviews(), { notes: [note(400, "x")] })).rejects.toMatchObject({ status: 409 });
    await expect(readFile(path.join(folder, "reviews.json"))).rejects.toThrow();
  });
});
