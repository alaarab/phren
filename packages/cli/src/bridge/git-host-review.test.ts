import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostInfo, type GitHost, type HostKind } from "./git-hosts.js";
import { patchLines } from "./git-host-review.js";
import { RequestReviews } from "./request-review.js";

const head = "a".repeat(40), base = "b".repeat(40);
const hunk = ["@@ -16,3 +16,4 @@ keep", " function keep(hour) {", "-  if (!hour) return", "+  if (hour === null) return", "+  save(hour)", " }"];
type Call = { method: string; route: string; body: any };

describe("a review on each host", () => {
  let folder: string, server: Server | undefined, calls: Call[];
  const saved = { ...process.env };
  beforeEach(async () => { folder = await mkdtemp(path.join(tmpdir(), "phren-host-review-")); calls = []; process.env.PHREN_BRIDGE_HOME = path.join(folder, "bridge"); process.env.GIT_CONFIG_GLOBAL = path.join(folder, "gitconfig"); });
  afterEach(async () => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve()); server = undefined;
    await rm(folder, { recursive: true, force: true });
  });

  /** A host with a memory: `answer` gets each call; undefined is a 404, a number that status. */
  async function onHost(kind: HostKind, domain: string, api: string, answer: (call: Call) => unknown) {
    server = createServer((req, res) => {
      let text = ""; req.on("data", chunk => { text += chunk; }).on("end", () => {
        const call = { method: req.method!, route: (req.url ?? "").replace(api, "").replace(/\?.*/, ""), body: text ? JSON.parse(text) : undefined };
        if (call.method !== "GET") calls.push(call);
        const given = answer(call), status = given === undefined ? 404 : typeof given === "number" ? given : 200;
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(typeof given === "object" ? given : { message: "no" }));
      });
    });
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    execFileSync("git", ["init", "-q", path.join(folder, "repo")]);
    execFileSync("git", ["config", "--file", process.env.GIT_CONFIG_GLOBAL!, `phren.${domain}.api`, `http://127.0.0.1:${(server.address() as AddressInfo).port}${api}`]);
    return place(kind, domain);
  }
  const place = (kind: HostKind, domain: string) => ({ root: path.join(folder, "repo"), remote: `${domain}/team/app`, number: 7,
    host: hostInfo(kind, { domain, webUrl: `https://${domain}/team/app`, remote: "origin", source: "remote" }) as GitHost });
  const note = (line: number, body: string, side: "old" | "new" = "new") => ({ id: randomUUID(), path: "src/tides.ts", side, body, from: { line, sha: head }, text: patchLines(hunk.join("\n")).find(row => row.side === side && row.line === line)!.text });
  /** Write two comments with a verdict, and press Send. */
  async function review(where: ReturnType<typeof place>, verdict: "comment" | "approve" | "changes", body = "", notes = [note(17, "A missing hour?"), note(16, "Name it keepHour.")]) {
    const reviews = new RequestReviews(), opened = await reviews.open(where) as any;
    const { draft } = await reviews.save(where, { headSha: opened.headSha, account: opened.account, verdict, body, notes, rev: 0 }) as any;
    return { opened, answer: await reviews.send(where, { rev: draft.rev, headSha: draft.headSha }, true) as any, again: async (rev: number) => await new RequestReviews().send(where, { rev, headSha: head }, true) as any };
  }

  describe("gitboy", () => {
    let threads: any[], reviews: any[], failAt: number;
    const start = () => {
      process.env.GITBOY_HOST = "gitboy.test"; process.env.GITBOY_TOKEN = "gbp_test"; threads = []; reviews = []; failAt = Infinity;
      const kinds: Record<string, string> = { "@": "hunk", "+": "added", "-": "removed", " ": "context" };
      return onHost("gitboy", "gitboy.test", "/api/v1", ({ method, route, body }) => {
        const at = "/repos/team/app/pulls/7";
        if (route === "/user") return { username: "me" };
        if (route === at) return { index: 7, title: "Save the first tide", state: "open", merged_at: null, head_branch: "fix/hour", base_branch: "main", head_sha: head, base_sha: base, author_username: "mistfern", html_url: "https://gitboy.test/team/app/pulls/7", reviews };
        if (route === `${at}/review-diff`) return { head_sha: head, base_sha: base, files: [{ path: "src/tides.ts", status: "M", binary: false, fingerprint: "f", lines: ["diff --git a/src/tides.ts b/src/tides.ts", "--- a/src/tides.ts", "+++ b/src/tides.ts"].map(text => ({ kind: "meta", text })).concat(hunk.map(text => ({ kind: kinds[text[0]], text }))) }] };
        if (method === "GET" && route === `${at}/discussions`) return { items: threads, next_cursor: null };
        const comments = /discussions\/(\w+)\/comments$/.exec(route);
        if (method === "GET" && comments) return { comments: [threads.find(item => item.id === comments[1]).comment], next_cursor: null };
        if (calls.length >= failAt) return 503;
        if (route === `${at}/discussions`) { const id = `d${threads.length + 1}`; threads.push({ id, path: body.path, side: body.side, line: body.line, outdated: false, comment_count: 1, comment: { id: `m${id}`, author_username: "me", body: body.body, created_at: "t" } }); return {}; }
        if (route === `${at}/reviews`) { reviews.push({ id: `v${reviews.length + 1}`, reviewer_username: "me", state: body.state, body: body.body, commit_sha: body.expected_head_sha, created_at: "t" }); return {}; }
        return undefined;
      });
    };

    it("sends each line, then the verdict, every one pinned to the commit that was read", async () => {
      const { opened, answer } = await review(await start(), "changes");
      expect(opened).toMatchObject({ title: "Save the first tide", account: "me", author: "mistfern", own: false, files: [{ path: "src/tides.ts", status: "M", additions: 2, deletions: 1, patch: hunk.join("\n") }] });
      expect(answer).toMatchObject({ ok: true });
      expect(calls.map(call => [call.route.split("/").at(-1), call.body])).toEqual([
        ["discussions", { expected_head_sha: head, expected_base_sha: base, path: "src/tides.ts", side: "new", line: 17, body: "A missing hour?" }],
        ["discussions", { expected_head_sha: head, expected_base_sha: base, path: "src/tides.ts", side: "new", line: 16, body: "Name it keepHour." }],
        ["reviews", { expected_head_sha: head, state: "changes_requested", body: "" }]]);
    });

    it("sends only what is missing after the host failed in the middle", async () => {
      const where = await start(); failAt = 2;
      const { answer, again } = await review(where, "changes");
      expect(answer).toMatchObject({ ok: false, reason: "partly", draft: { notes: [{ sent: true }, {}] } });
      failAt = Infinity; calls = [];
      expect(await again(answer.draft.rev)).toMatchObject({ ok: true });
      expect(calls.map(call => call.body.body)).toEqual(["Name it keepHour.", ""]);
    });
  });

  describe("GitLab", () => {
    let notes: any[], drafts: any[], approved: boolean, state: string, refuses = false;
    const start = () => {
      process.env.GITLAB_HOST = "gitlab.example"; process.env.GITLAB_TOKEN = "glpat-test"; notes = []; drafts = []; approved = false; state = "unreviewed"; refuses = false;
      const me = { id: 1, username: "me" }, at = "/projects/team%2Fapp/merge_requests/7";
      return onHost("gitlab", "gitlab.example", "/api/v4", ({ method, route, body }) => {
        if (route === "/user") return me;
        if (route === at) return { iid: 7, title: "Save the first tide", state: "opened", sha: head, source_branch: "fix/hour", target_branch: "main", author: { id: 2, username: "mistfern" }, web_url: "https://gitlab.example/team/app/-/merge_requests/7", diff_refs: { base_sha: base, start_sha: base, head_sha: head } };
        if (route === `${at}/diffs`) return [{ old_path: "src/tides.ts", new_path: "src/tides.ts", new_file: false, renamed_file: false, deleted_file: false, diff: `${hunk.join("\n")}\n` }];
        if (route === `${at}/discussions`) return [{ id: "x", notes }];
        if (route === `${at}/approvals`) return { approved_by: approved ? [{ user: me }] : [] };
        if (route === `${at}/reviewers`) return [{ user: me, state }];
        if (route === `${at}/draft_notes` && method === "GET") return drafts;
        if (route === `${at}/draft_notes`) { drafts.push({ id: drafts.length + 1, author_id: 1, note: body.note, position: body.position }); return {}; }
        if (route === `${at}/draft_notes/bulk_publish`) {
          for (const draft of drafts.splice(0)) notes.push({ id: notes.length + 1, author: me, system: false, body: draft.note, created_at: "t", position: draft.position });
          if (body.note) notes.push({ id: notes.length + 1, author: me, system: false, body: body.note, created_at: "t" });
          if (body.reviewer_state) state = refuses ? "reviewed" : body.reviewer_state;
          return {};
        }
        if (route === `${at}/approve`) { approved = true; return {}; }
        return undefined;
      });
    };

    it("writes drafts, publishes them together with the verdict, and names both lines of an unchanged one", async () => {
      const { answer } = await review(await start(), "changes", "Nearly there.");
      expect(answer).toMatchObject({ ok: true });
      expect(calls.map(call => call.route.split("/").at(-1))).toEqual(["draft_notes", "draft_notes", "bulk_publish"]);
      expect(calls[0].body.position).toEqual({ position_type: "text", base_sha: base, start_sha: base, head_sha: head, old_path: "src/tides.ts", new_path: "src/tides.ts", new_line: 17 });
      expect(calls[1].body.position).toMatchObject({ new_line: 16, old_line: 16 });
      expect(calls[2].body).toEqual({ note: "Nearly there.", reviewer_state: "requested_changes" });
    });

    it("approves by itself, for the commit that was read", async () => {
      expect((await review(await start(), "approve", "", [])).answer).toMatchObject({ ok: true });
      expect(calls.map(call => [call.route.split("/").at(-1), call.body])).toEqual([["approve", { sha: head }]]);
    });

    it("says why when GitLab takes the review and leaves out the request for changes", async () => {
      const where = await start(); refuses = true;
      expect((await review(where, "changes", "Nearly there.")).answer).toMatchObject({ ok: false, reason: "partly", message: expect.stringContaining("did not take your request for changes"), draft: { body: "" } });
    });

    it("does not send comments the person left unsent on GitLab itself", async () => {
      const where = await start(); drafts.push({ id: 90, note: "From the browser", position: null });
      const { answer } = await review(where, "comment");
      expect(answer).toMatchObject({ ok: false, reason: "partly", message: expect.stringContaining("have not sent yet") });
      expect(calls).toEqual([]);
      expect(notes).toEqual([]);
    });
  });

  it.skipIf(process.platform === "win32")("GitHub: takes the whole review in one call for the repository that was read", async () => {
    const bin = path.join(folder, "bin"), log = path.join(folder, "log"), sent = path.join(folder, "sent"), file = (name: string) => path.join(folder, name);
    await mkdir(bin); await mkdir(path.join(folder, "repo"));
    await writeFile(file("pull"), JSON.stringify({ number: 7, title: "Save the first tide", state: "open", merged_at: null, html_url: "https://github.com/team/app/pull/7", user: { login: "mistfern" }, head: { ref: "fix/hour", sha: head }, base: { ref: "main", sha: base }, changed_files: 1 }));
    await writeFile(file("files"), JSON.stringify({ path: "src/tides.ts", oldPath: null, status: "modified", additions: 2, deletions: 1, patch: hunk.join("\n") }));
    await writeFile(file("comments"), ""); await writeFile(file("reviews"), "");
    const line = (number: number, body: string) => JSON.stringify({ id: number, author: "me", at: "t", body, path: "src/tides.ts", side: "RIGHT", line: number });
    await writeFile(file("comments-after"), [line(17, "A missing hour?"), line(16, "Name it keepHour.")].join("\n"));
    await writeFile(file("reviews-after"), JSON.stringify({ id: 3, author: "me", body: "Nearly there.", state: "CHANGES_REQUESTED", sha: head }));
    await writeFile(path.join(bin, "gh"), `#!/bin/sh\ncd '${folder}'\nprintf '%s\\n' "$*" >> log\ncase "$*" in\n  *"-X POST"*) cat > sent; cp comments-after comments; cp reviews-after reviews; [ -e lost ] && { echo 'connection reset' >&2; exit 1; }; echo '{}';;\n  "api user"*) echo me;;\n  *pulls/7/files*) cat files;;\n  *pulls/7/comments*) cat comments;;\n  *pulls/7/reviews*) cat reviews;;\n  *pulls/7) cat pull;;\n  *) exit 1;;\nesac\n`);
    await chmod(path.join(bin, "gh"), 0o755);
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    await writeFile(file("lost"), ""); // the host takes it, and its answer never comes
    const { opened, answer } = await review(place("github", "github.com"), "changes", "Nearly there.");
    expect(opened).toMatchObject({ own: false, truncated: false, changesNeedWords: true, files: [{ patch: hunk.join("\n") }] });
    expect(answer).toMatchObject({ ok: true, draft: null });
    expect(JSON.parse(await readFile(sent, "utf8"))).toEqual({ commit_id: head, event: "REQUEST_CHANGES", body: "Nearly there.",
      comments: [{ path: "src/tides.ts", side: "RIGHT", line: 17, body: "A missing hour?" }, { path: "src/tides.ts", side: "RIGHT", line: 16, body: "Name it keepHour." }] });
    const posts = (await readFile(log, "utf8")).split("\n").filter(call => call.includes("-X POST"));
    expect(posts).toEqual(["api -X POST repos/team/app/pulls/7/reviews --input -"]);
  });
});
