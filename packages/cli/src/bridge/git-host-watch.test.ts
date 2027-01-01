import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostInfo, providerFor, type GitHost } from "./git-hosts.js";
import type { HostKind } from "./git-hosts.js";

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
    return (known?: string) => providerFor(host)!.watch!(path.join(folder, "repo"), { number: 7, repository: `${domain}/team/app`, ...(known ? { known } : {}) }, host);
  }

  describe("gitboy", () => {
    const pull = { index: 7, state: "open", head_branch: "fix", base_branch: "main", head_sha: head, updated_at: "u2", status: "conflict", author_username: "sam",
      html_url: "https://gitboy.test/team/app/pulls/7",
      reviews: [{ id: 1, reviewer_username: "kim", state: "approved", created_at: "t1" }, { id: 2, reviewer_username: "kim", state: "changes_requested", created_at: "t2" }],
      comments: [{ id: 3, author_username: "lee", created_at: "t3", kind: "comment", event_meta: null }, { id: 4, author_username: "sam", created_at: "t4", kind: "comment" },
        { id: 5, author_username: "sam", created_at: "t5", kind: "event", event_meta: { action: "push" } }] };
    const answers = (visibility: string) => ({ "/repos/team/app/pulls/7": pull, "/repos/team/app": { visibility, owner_username: "sam" }, "/user": { username: "sam" },
      "/repos/team/app/collaborators": [{ username: "kim", permission: "write" }, { username: "lee", permission: "read" }],
      [`/repos/team/app/pipelines?branch=fix&sha=${head}&limit=20`]: [{ iid: 5, sha: head }],
      "/repos/team/app/pipelines/5": { status: "failed", jobs: [{ id: "a", name: "Date tests", status: "failed" }, { id: "b", name: "Build", status: "running" }] } });

    it("reads checks, conflict and people's words in a few calls; approvals and events say nothing", async () => {
      process.env.GITBOY_HOST = "gitboy.test"; process.env.GITBOY_TOKEN = "gbp_test";
      const look = await onHost("gitboy", "gitboy.test", "/api/v1", answers("private"));
      expect(await look()).toEqual({ state: "open", url: pull.html_url, base: "main", headSha: head, updated: "u2", checks: "failing", failed: ["Date tests"], running: true, conflict: true, news: [
        { id: "r2", kind: "review", author: "kim", at: "t2", own: false, trusted: true, changes: true },
        { id: "c3", kind: "comment", author: "lee", at: "t3", own: false, trusted: true },
        { id: "c4", kind: "comment", author: "sam", at: "t4", own: true, trusted: true }] });
      seen = [];
      expect(await look("u2")).not.toHaveProperty("news");
      expect(seen).toHaveLength(3);
    });

    it("trusts only who may write to a public repository", async () => {
      process.env.GITBOY_HOST = "gitboy.test"; process.env.GITBOY_TOKEN = "gbp_test";
      const look = await onHost("gitboy", "gitboy.test", "/api/v1", answers("public"));
      expect((await look()).news!.map(item => [item.author, item.trusted])).toEqual([["kim", true], ["lee", false], ["sam", true]]);
    });
  });

  it("GitLab: takes its words for a requested change, checks who may push, and ignores a pipeline of the commit before", async () => {
    process.env.GITLAB_HOST = "gitlab.example"; process.env.GITLAB_TOKEN = "glpat-test";
    const mr = { iid: 7, sha: head, source_branch: "fix", target_branch: "main", state: "opened", updated_at: "u2", web_url: "https://gitlab.example/team/app/-/merge_requests/7", detailed_merge_status: "ci_must_pass" };
    const base = "/projects/team%2Fapp";
    const answers: Record<string, unknown> = { [`${base}/merge_requests/7`]: { ...mr, head_pipeline: { id: 9, sha: head, status: "failed" } }, "/user": { username: "sam" },
      [`${base}/pipelines/9/jobs?per_page=100&include_retried=false`]: [{ name: "unit", status: "failed" }, { name: "flaky", status: "failed", allow_failure: true }],
      [`${base}/merge_requests/7/notes?sort=desc&order_by=created_at&per_page=100&page=1`]: [
        { id: 1, system: true, body: "requested changes", author: { id: 11, username: "kim" }, created_at: "t1" }, { id: 2, system: true, body: "added 1 commit", author: { id: 12, username: "sam" }, created_at: "t2" },
        { id: 3, system: false, body: "words", author: { id: 13, username: "guest" }, created_at: "t3" }],
      [`${base}/members/all/11`]: { access_level: 30 }, [`${base}/members/all/13`]: { access_level: 10 } };
    const look = await onHost("gitlab", "gitlab.example", "/api/v4", answers);
    expect(await look()).toEqual({ state: "open", url: mr.web_url, base: "main", headSha: head, updated: "u2", checks: "failing", failed: ["unit"], running: false, conflict: false, news: [
      { id: "n1", kind: "review", author: "kim", at: "t1", own: false, trusted: true, changes: true }, { id: "n3", kind: "comment", author: "guest", at: "t3", own: false, trusted: false }] });
    answers[`${base}/merge_requests/7`] = { ...mr, head_pipeline: { id: 9, sha: "0".repeat(40), status: "failed" } };
    expect(await look("u2")).toMatchObject({ checks: "pending", failed: [] });
  });

  it.skipIf(process.platform === "win32")("GitHub: names the repository, never asks for the words themselves, and trusts no bot or passer-by", async () => {
    const bin = path.join(folder, "bin"), log = path.join(folder, "gh.log");
    await mkdir(bin);
    const view = { number: 7, url: "https://github.com/team/app/pull/7", state: "OPEN", headRefOid: head, baseRefName: "main", mergeStateStatus: "DIRTY", updatedAt: "u2",
      statusCheckRollup: [{ name: "Date tests", status: "COMPLETED", conclusion: "FAILURE" }, { name: "Date tests", status: "COMPLETED", conclusion: "FAILURE" }, { name: "Build", status: "COMPLETED", conclusion: "SUCCESS" }] };
    const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n");
    await writeFile(path.join(folder, "view"), JSON.stringify(view));
    await writeFile(path.join(folder, "reviews"), lines({ id: 1, at: "t1", who: "kim", bot: false, role: "MEMBER", state: "APPROVED", said: true }, { id: 2, at: "t2", who: "kim", bot: false, role: "MEMBER", state: "CHANGES_REQUESTED", said: false },
      { id: 3, at: "t3", who: "kim", bot: false, role: "MEMBER", state: "COMMENTED", said: false }, { id: 4, at: null, who: "sam", bot: false, role: "OWNER", state: "PENDING", said: true }));
    await writeFile(path.join(folder, "issue"), lines({ id: 5, at: "t5", who: "helper[bot]", bot: true, role: "MEMBER" }, { id: 6, at: "t6", who: "passer", bot: false, role: "CONTRIBUTOR" }, { id: 7, at: "t7", who: "Sam", bot: false, role: "OWNER" }));
    await writeFile(path.join(folder, "lines"), lines({ id: 8, at: "t8", who: "kim", bot: false, role: "COLLABORATOR" }));
    await writeFile(path.join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\ncase "$*" in\n  "pr view"*) cat '${folder}/view';;\n  "api user"*) echo sam;;\n  *pulls/7/reviews*) cat '${folder}/reviews';;\n  *issues/7/comments*) cat '${folder}/issue';;\n  *pulls/7/comments*) cat '${folder}/lines';;\n  *) exit 1;;\nesac\n`);
    await chmod(path.join(bin, "gh"), 0o755);
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    const host = hostInfo("github", { domain: "github.com", webUrl: "https://github.com/fork/app", remote: "origin", source: "remote" }) as GitHost;
    const ask = (known?: string) => providerFor(host)!.watch!(folder, { number: 7, repository: "github.com/team/app", ...(known ? { known } : {}) }, host);
    const look = await ask();
    expect(look).toMatchObject({ state: "open", checks: "failing", failed: ["Date tests"], running: false, conflict: true, headSha: head });
    expect(look.news!.map(item => [item.id, item.kind, item.trusted, item.own, item.changes === true])).toEqual([["r2", "review", true, false, true],
      ["c5", "comment", false, false, false], ["c6", "comment", false, false, false], ["c7", "comment", true, true, false], ["l8", "comment", true, false, false]]);
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    expect(calls).toHaveLength(5);
    expect(calls[0]).toContain("pr view 7 --repo team/app");
    expect(calls.filter(call => /\bbody\b/.test(call))).toHaveLength(1); // whether a review said anything, as a yes or no
    await ask("u2");
    expect((await readFile(log, "utf8")).trim().split("\n")).toHaveLength(6);
  });
});
