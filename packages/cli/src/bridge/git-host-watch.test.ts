import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostInfo, providerFor, type GitHost } from "./git-hosts.js";
import type { HostKind } from "./git-hosts.js";
import type { WatchSeen } from "./git-host-watch.js";

const head = "1".repeat(40);

describe("what Watch reads from each host", () => {
  let folder: string, server: Server | undefined, seen: string[];
  const saved = { ...process.env };
  beforeEach(async () => { folder = await mkdtemp(path.join(tmpdir(), "phren-host-watch-")); seen = []; process.env.PHREN_BRIDGE_HOME = path.join(folder, "bridge"); process.env.GIT_CONFIG_GLOBAL = path.join(folder, "gitconfig"); });
  afterEach(async () => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve()); server = undefined;
    await rm(folder, { recursive: true, force: true });
  });

  async function onHost(kind: HostKind, domain: string, api: string, answers: Record<string, unknown>) {
    server = createServer((req, res) => {
      const route = (req.url ?? "").replace(api, ""); seen.push(route);
      res.writeHead(route in answers ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(answers[route] ?? { message: "Not Found" }));
    });
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    execFileSync("git", ["init", "-q", path.join(folder, "repo")]);
    execFileSync("git", ["config", "--file", process.env.GIT_CONFIG_GLOBAL!, `phren.${domain}.api`, `http://127.0.0.1:${(server.address() as AddressInfo).port}${api}`]);
    const host = hostInfo(kind, { domain, webUrl: `https://${domain}/team/app`, remote: "origin", source: "remote" }) as GitHost;
    return (known?: string, already?: WatchSeen) => providerFor(host)!.watch!(path.join(folder, "repo"), { number: 7, repository: `${domain}/team/app`, ...(known ? { known } : {}), ...(already ? { seen: already } : {}) }, host);
  }

  describe("gitboy", () => {
    // As a real gitboy answers, its fields left out that nobody reads here. A review and a comment on a line
    // leave `updated_at` as it was; collaborators carry `access_mode`, and only administrators get the list.
    const own = { id: "r0", owner_username: "team", name: "app", visibility: "private" };
    const pull = { index: 7, state: "open", head_branch: "fix", base_branch: "main", head_sha: head, updated_at: "u2", status: "conflict", author_username: "sam", head_repository: own,
      html_url: "https://gitboy.test/team/app/pulls/7",
      reviews: [{ id: "1", reviewer_username: "kim", state: "approved", body: "", imported_source: null, created_at: "t1" }, { id: "2", reviewer_username: "kim", state: "changes_requested", body: "", imported_source: null, created_at: "t2" }],
      comments: [{ id: "3", author_username: "lee", created_at: "t3", kind: "comment", event_meta: {}, agent_token_id: null }, { id: "4", author_username: "sam", created_at: "t4", kind: "comment", event_meta: {}, agent_token_id: null },
        { id: "5", author_username: "sam", created_at: "t5", kind: "event", event_meta: { action: "base_changed" }, agent_token_id: null }, { id: "6", author_username: "sam", created_at: "t6", kind: "comment", event_meta: {}, agent_token_id: "k1" }] };
    const line = (id: string, author: string, at: string) => ({ id, discussion_id: "d1", author_username: author, body: "words", created_at: at });
    const thread = (count: number) => ({ items: [{ id: "d1", path: "a.ts", line: 3, author_username: "kim", created_at: "t7", updated_at: "t7", resolved_at: null, comment_count: count }], next_cursor: null });
    const page = "/repos/team/app/pulls/7/discussions?limit=50", comments = "/repos/team/app/pulls/7/discussions/d1/comments?limit=50";
    const answers = (access: string): Record<string, unknown> => ({ "/repos/team/app/pulls/7": pull, "/repos/team/app": { visibility: "private", owner_username: "team", access_mode: access }, "/user": { username: "sam" },
      "/repos/team/app/collaborators": [{ account_id: "a1", username: "kim", display_name: "Kim", is_restricted: false, access_mode: "write" }, { account_id: "a2", username: "lee", display_name: "Lee", is_restricted: false, access_mode: "read" }],
      [page]: thread(2), [comments]: { comments: [line("71", "kim", "t7"), line("72", "lee", "t8")], next_cursor: null },
      [`/repos/team/app/pipelines?branch=fix&sha=${head}&limit=20`]: [{ iid: 5, sha: head }],
      "/repos/team/app/pipelines/5": { status: "failed", jobs: [{ id: "a", name: "Date tests", status: "failed" }, { id: "b", name: "Build", status: "running" }] } });
    const start = (given: Record<string, unknown>) => { process.env.GITBOY_HOST = "gitboy.test"; process.env.GITBOY_TOKEN = "gbp_test"; return onHost("gitboy", "gitboy.test", "/api/v1", given); };
    const trusted = (look: { news?: { id: string; trusted: boolean }[] }) => look.news!.filter(item => item.trusted).map(item => item.id);

    it("reads checks, conflict and people's words, on lines too; approvals, events and an agent's own token say nothing", async () => {
      const look = await start(answers("admin"));
      expect(await look(undefined, { at: "", ids: [] })).toEqual({ state: "open", url: pull.html_url, base: "main", headSha: head, updated: "u2", checks: "failing", failed: ["Date tests"], running: true, fork: false, conflict: true, news: [
        { id: "r2", kind: "review", author: "kim", at: "t2", own: false, trusted: true, changes: true },
        { id: "c3", kind: "comment", author: "lee", at: "t3", own: false, trusted: false },
        { id: "c4", kind: "comment", author: "sam", at: "t4", own: true, trusted: true },
        { id: "c6", kind: "comment", author: "sam", at: "t6", own: true, trusted: false },
        { id: "l71", kind: "comment", author: "kim", at: "t7", own: false, trusted: true }, { id: "l72", kind: "comment", author: "lee", at: "t8", own: false, trusted: false }] });
    });

    it("sees a review and an answer on a line though the request's own time stands still, and asks for no rights without news", async () => {
      const given = answers("admin"), look = await start(given), all = { at: "t8", ids: ["l72"] };
      await look("u2", all);
      seen = [];
      expect(trusted(await look("u2", all))).toEqual([]);
      expect(seen.filter(route => /collaborators|\/comments/.test(route))).toEqual([]);
      given[page] = thread(3); given[comments] = { comments: [line("71", "kim", "t7"), line("72", "lee", "t8"), line("73", "kim", "t9")], next_cursor: null };
      expect(trusted(await look("u2", all))).toEqual(["l73"]);
      given["/repos/team/app/pulls/7"] = { ...pull, reviews: [...pull.reviews, { id: "8", reviewer_username: "kim", state: "changes_requested", body: "", created_at: "t91" }] };
      expect(trusted(await look("u2", { at: "t9", ids: ["l73"] }))).toEqual(["r8"]);
    });

    it("trusts nobody it cannot check: without the list only the owner and the account that asks, when it may write", async () => {
      const given = answers("write"); delete given["/repos/team/app/collaborators"];
      const look = await start(given);
      expect(trusted(await look(undefined, { at: "", ids: [] }))).toEqual(["c4"]);
      given["/repos/team/app"] = { visibility: "public", owner_username: "kim", access_mode: "read" };
      expect(trusted(await look(undefined, { at: "", ids: [] }))).toEqual(["r2", "l71"]);
    });

    it.each([["another repository", { ...own, owner_username: "guest" }], ["one it does not name", null]])("calls a branch from %s a fork", async (_name, head_repository) => {
      const look = await start({ ...answers("admin"), "/repos/team/app/pulls/7": { ...pull, head_repository } });
      expect(await look()).toMatchObject({ fork: true });
    });
  });

  it("GitLab: takes its words for a requested change, checks who may push, and ignores a pipeline of the commit before", async () => {
    process.env.GITLAB_HOST = "gitlab.example"; process.env.GITLAB_TOKEN = "glpat-test";
    const mr = { iid: 7, sha: head, source_branch: "fix", target_branch: "main", source_project_id: 1, target_project_id: 1, state: "opened", updated_at: "u2", web_url: "https://gitlab.example/team/app/-/merge_requests/7", detailed_merge_status: "ci_must_pass" };
    const base = "/projects/team%2Fapp";
    const answers: Record<string, unknown> = { [`${base}/merge_requests/7`]: { ...mr, head_pipeline: { id: 9, sha: head, status: "failed" } }, "/user": { username: "sam" },
      [`${base}/pipelines/9/jobs?per_page=100&include_retried=false`]: [{ name: "unit", status: "failed" }, { name: "flaky", status: "failed", allow_failure: true }],
      [`${base}/merge_requests/7/notes?sort=desc&order_by=created_at&per_page=100&page=1`]: [
        { id: 1, system: true, body: "requested changes", author: { id: 11, username: "kim" }, created_at: "t1" }, { id: 2, system: true, body: "added 1 commit", author: { id: 12, username: "sam" }, created_at: "t2" },
        { id: 3, system: false, body: "words", author: { id: 13, username: "guest" }, created_at: "t3" }],
      [`${base}/members/all/11`]: { access_level: 30 }, [`${base}/members/all/13`]: { access_level: 10 } };
    const look = await onHost("gitlab", "gitlab.example", "/api/v4", answers);
    expect(await look(undefined, { at: "", ids: [] })).toEqual({ state: "open", url: mr.web_url, base: "main", headSha: head, updated: "u2", checks: "failing", failed: ["unit"], running: false, fork: false, conflict: false, news: [
      { id: "n1", kind: "review", author: "kim", at: "t1", own: false, trusted: true, changes: true }, { id: "n3", kind: "comment", author: "guest", at: "t3", own: false, trusted: false }] });
    answers[`${base}/merge_requests/7`] = { ...mr, head_pipeline: { id: 9, sha: "0".repeat(40), status: "failed" } };
    expect(await look("u2")).toMatchObject({ checks: "pending", failed: [] });
    answers[`${base}/merge_requests/7`] = { ...mr, source_project_id: 2 };
    expect(await look("u2")).toMatchObject({ fork: true });
  });

  it.skipIf(process.platform === "win32")("GitHub: names the repository, never asks for the words themselves, and trusts no bot or passer-by", async () => {
    const bin = path.join(folder, "bin"), log = path.join(folder, "gh.log");
    await mkdir(bin);
    const view = { number: 7, url: "https://github.com/team/app/pull/7", state: "OPEN", headRefOid: head, baseRefName: "main", isCrossRepository: false, mergeStateStatus: "DIRTY", updatedAt: "u2",
      statusCheckRollup: [{ name: "Date tests", status: "COMPLETED", conclusion: "FAILURE" }, { name: "Date tests", status: "COMPLETED", conclusion: "FAILURE" }, { name: "Build", status: "COMPLETED", conclusion: "SUCCESS" }] };
    const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n");
    await writeFile(path.join(folder, "view"), JSON.stringify(view));
    await writeFile(path.join(folder, "reviews"), lines({ id: 1, at: "t1", who: "kim", bot: false, state: "APPROVED", said: true }, { id: 2, at: "t2", who: "kim", bot: false, state: "CHANGES_REQUESTED", said: false },
      { id: 3, at: "t8", who: "kim", bot: false, state: "COMMENTED", said: false }, { id: 4, at: null, who: "sam", bot: false, state: "PENDING", said: true }));
    await writeFile(path.join(folder, "issue"), lines({ id: 5, at: "t5", who: "helper[bot]", bot: true }, { id: 6, at: "t6", who: "reader", bot: false }, { id: 7, at: "t7", who: "Sam", bot: false }, { id: 11, at: "t71", who: "passer", bot: false }));
    // Drafted at t3, sent with review 3 at t8; one waits in a review not sent yet.
    await writeFile(path.join(folder, "lines"), lines({ id: 8, at: "t3", who: "kim", bot: false, review: 3 }, { id: 9, at: "t4", who: "sam", bot: false, review: 4 }));
    await writeFile(path.join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\ncase "$*" in\n  "pr view"*) cat '${folder}/view';;\n  "api user"*) echo sam;;\n  *pulls/7/reviews*) cat '${folder}/reviews';;\n  *issues/7/comments*) cat '${folder}/issue';;\n  *pulls/7/comments*) cat '${folder}/lines';;\n  *collaborators/kim/permission*) echo write;;\n  *collaborators/Sam/permission*) echo admin;;\n  *collaborators/reader/permission*) echo read;;\n  *) cat '${folder}/refused' >&2; exit 1;;\nesac\n`);
    await writeFile(path.join(folder, "refused"), "gh: Not Found (HTTP 404)\n");
    await chmod(path.join(bin, "gh"), 0o755);
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    const host = hostInfo("github", { domain: "github.com", webUrl: "https://github.com/fork/app", remote: "origin", source: "remote" }) as GitHost;
    const ask = (already: WatchSeen, known?: string) => providerFor(host)!.watch!(folder, { number: 7, repository: "github.com/team/app", seen: already, ...(known ? { known } : {}) }, host);
    const look = await ask({ at: "", ids: [] });
    expect(look).toMatchObject({ state: "open", checks: "failing", failed: ["Date tests"], running: false, fork: false, conflict: true, headSha: head });
    expect(look.news!.map(item => [item.id, item.kind, item.trusted, item.own, item.changes === true])).toEqual([["r2", "review", true, false, true],
      ["c5", "comment", false, false, false], ["c6", "comment", false, false, false], ["c7", "comment", true, true, false], ["c11", "comment", false, false, false], ["l8", "comment", true, false, false]]);
    expect(look.news!.find(item => item.id === "l8")!.at).toBe("t8");
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    expect(calls).toHaveLength(9); // the last four: who of the four people may write
    expect(calls[0]).toContain("pr view 7 --repo team/app");
    expect(calls.filter(call => /\bbody\b/.test(call))).toHaveLength(1); // whether a review said anything, as a yes or no
    const count = async () => (await readFile(log, "utf8")).trim().split("\n").length;
    await ask({ at: "t8", ids: ["l8"] }, "u2");
    expect(await count()).toBe(10);
    // Only what is new is asked about: here what came after the last look.
    expect((await ask({ at: "t7", ids: ["c7"] })).news!.filter(item => item.trusted).map(item => item.id)).toEqual(["l8"]);
    expect(await count()).toBe(17);
    // No answer is not a no: the look fails and is made again.
    await writeFile(path.join(folder, "refused"), "gh: API rate limit exceeded (HTTP 403)\n");
    await expect(ask({ at: "", ids: [] })).rejects.toThrow();
    await writeFile(path.join(folder, "view"), JSON.stringify({ ...view, isCrossRepository: true }));
    expect(await ask({ at: "t8", ids: ["l8"] }, "u2")).toMatchObject({ fork: true });
  });
});
