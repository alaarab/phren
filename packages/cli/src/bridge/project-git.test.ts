import type { OwnerCard } from "./owner-confirm.js";
import { OwnerPresses } from "./owner-press.js";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearProjectConfigCache } from "../project-config.js";
import { initTestPhrenRoot, makeTempDir } from "../test-helpers.js";
import { createRouteHandler } from "./server-routes.js";

let store: string, work: string, cleanups: (() => void)[] = [];

/** What the phone was asked. It says yes. */
const cards: OwnerCard[] = [];
const ownerPresses = new OwnerPresses({ phones: async () => 1, hold: async card => { cards.push(card); } });
async function hookGet(url: string, { git = true, activity = [] as unknown[], data = undefined as unknown, headers = {}, reviews = undefined as unknown } = {}): Promise<{ status: number; body: any }> {
  const handler = createRouteHandler({ modules: { has: (name: string) => name !== "git" || git, store }, info: {}, streams: {},
    agentHooks: { overview: { renew() {} }, pendingPanes: () => new Set() }, journal: { record: async () => {}, recent: async () => activity },
    tabActivity: { observe: async () => ({ generation: 0, stamps: new Map() }), recordStatus: async () => new Map() }, contextUsage: { read: async () => new Map() }, requestReviews: reviews,
    ownerPresses } as never);
  let result = "";
  const response = { statusCode: 200, setHeader() {}, end(value: string) { result = value; } };
  await handler({ url, method: data === undefined ? "GET" : "POST", headers, [Symbol.asyncIterator]: async function* () { if (data !== undefined) yield Buffer.from(JSON.stringify(data)); } } as unknown as IncomingMessage, response as unknown as ServerResponse);
  return { status: response.statusCode, body: JSON.parse(result) };
}

/** A checkout on branch `main` whose remote is a domain no provider claims, so nothing goes to the network. */
function checkout(name: string): string {
  const dir = path.join(work, name);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://git.example.com/me/forge.git");
  // native: on Windows the plain realpath keeps 8.3 short names (RUNNER~1); git and the Hook give the long one.
  return fs.realpathSync.native(dir);
}

function register(project: string, sourcePath: string) {
  fs.mkdirSync(path.join(store, project), { recursive: true });
  fs.writeFileSync(path.join(store, project, "phren.project.yaml"), `sourcePath: ${sourcePath}\n`);
  fs.writeFileSync(path.join(store, project, "FINDINGS.md"), `# ${project} Findings\n`);
}

beforeEach(() => {
  const s = makeTempDir("project-git-store-"), w = makeTempDir("project-git-work-");
  store = s.path; work = w.path; cleanups = [s.cleanup, w.cleanup];
  initTestPhrenRoot(store);
  clearProjectConfigCache();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); for (const cleanup of cleanups) cleanup(); });

describe("GET /v1/projects/:project/git", () => {
  it("reads the registered checkout's branch and host", async () => {
    const repo = checkout("forge-registered");
    register("forge-registered", repo);
    const { status, body } = await hookGet("/v1/projects/forge-registered/git");
    expect(status).toBe(200);
    expect(body).toMatchObject({ project: "forge-registered", directory: repo, branch: "main", available: false, reason: "unknown-host" });
    expect(body.host).toMatchObject({ domain: "git.example.com", source: "none" });
  });

  it("returns the actual API host in project git info without exposing URL credentials", async () => {
    const repo = checkout("forge-api");
    register("forge-api", repo);
    vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(work, "global.gitconfig"));
    execFileSync("git", ["-C", repo, "remote", "set-url", "origin", "https://gitlab.example.com/me/forge.git"]);
    execFileSync("git", ["-C", repo, "config", "remote.origin.phrenHost", "gitlab"]);
    execFileSync("git", ["-C", repo, "config", "--global", "phren.gitlab.example.com.api", "https://api-user:api-secret@other.example:8443/api/v4"]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("[]")));
    const response = await hookGet("/v1/projects/forge-api/git");
    expect(response).toMatchObject({ status: 200, body: { host: { domain: "gitlab.example.com", apiHost: "other.example:8443" } } });
    expect(JSON.stringify(response)).not.toContain("api-secret");
  });

  it("falls back to the folder a session ran in when the recorded path is another computer's", async () => {
    const repo = checkout("forge-elsewhere");
    register("forge-elsewhere", "/nowhere/forge-elsewhere");
    const { status, body } = await hookGet("/v1/projects/forge-elsewhere/git", { activity: [{ directory: path.join(repo, "src"), at: "2026-10-12T00:00:00Z" }] });
    expect(status).toBe(200);
    expect(body.directory).toBe(repo);
  });

  it("says when this computer has no checkout, and needs the git module", async () => {
    register("forge-missing", "/nowhere/forge-missing");
    expect(await hookGet("/v1/projects/forge-missing/git")).toMatchObject({ status: 404, body: { code: "no-checkout" } });
    expect((await hookGet("/v1/projects/forge-missing/git", { git: false })).status).toBe(404);
    expect((await hookGet("/v1/projects/..%2Fetc/git")).status).toBe(400);
  });
});

describe("POST /v1/projects/:project/git/host-token", () => {
  it("uses the same checkout lookup and no-checkout refusal, with the git module required", async () => {
    register("forge-missing", "/nowhere/forge-missing");
    const data = { token: "private-test-token", expectedHost: "gitlab.example.com", expectedRepository: path.join(work, "missing") };
    expect(await hookGet("/v1/projects/forge-missing/git/host-token", { data }))
      .toEqual({ status: 404, body: { error: "No checkout of this project on this computer.", code: "no-checkout" } });
    expect((await hookGet("/v1/projects/forge-missing/git/host-token", { data, git: false })).status).toBe(404);
  });

  it("checks the checkout and host before storing a token and keeps secrets out of replies and logs", async () => {
    const repo = checkout("forge-connect");
    register("forge-connect", "/nowhere/forge-connect");
    execFileSync("git", ["-C", repo, "remote", "set-url", "origin", "https://gitlab.example.com/me/forge.git"]);
    execFileSync("git", ["-C", repo, "config", "remote.origin.phrenHost", "gitlab"]);
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(work, "bridge"));
    const token = "private-test-token";
    const logs = ["log", "warn", "error", "info", "debug"].map(method => vi.spyOn(console, method as "log").mockImplementation(() => {}));
    const fetchHost = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ username: "sam" })));
    vi.stubGlobal("fetch", fetchHost);
    const route = "/v1/projects/forge-connect/git/host-token";
    const activity = [{ directory: path.join(repo, "src"), at: "2026-10-12T00:00:00Z" }];
    const file = path.join(work, "bridge", "git-hosts.json");
    const data = { token, expectedHost: "gitlab.example.com", expectedRepository: repo };
    const peer = await hookGet(route, { activity, data, headers: { "x-phren-origin": "peer" } });
    expect(peer.status).toBe(403);
    const moved = await hookGet(route, { activity, data: { ...data, expectedRepository: path.join(work, "old-checkout") } });
    expect(moved).toMatchObject({ status: 409, body: { code: "git-checkout-changed" } });
    const mismatch = await hookGet(route, { activity, data: { ...data, expectedHost: "gitlab.old.example.com" } });
    expect(mismatch).toEqual({ status: 409, body: { error: "The project's remote changed. Reopen to review the new host.", code: "host-changed" } });
    expect(fetchHost).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);
    const missingHost = await hookGet(route, { activity, data: { token, expectedRepository: repo } });
    expect(missingHost.status).toBe(400);
    expect(fetchHost).not.toHaveBeenCalled();
    const yes = async () => {
      const press = randomUUID();
      for (;;) { const answer = await hookGet(route, { activity, data: { ...data, press } }); if (!["confirm", "working"].includes(answer.body.reason)) return answer; }
    };
    cards.length = 0;
    const success = await yes();
    expect(cards).toMatchObject([{ title: "Add the GitLab account @sam for gitlab.example.com" }]);
    expect(success).toMatchObject({ status: 200, body: { ok: true, domain: "gitlab.example.com", user: "sam" } });
    // Read before the question and again after the yes.
    expect(fetchHost).toHaveBeenCalledTimes(2);
    expect(fetchHost.mock.calls[0][1].headers["PRIVATE-TOKEN"]).toBe(token);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).hosts["gitlab.example.com"].token).toBe(token);
    fetchHost.mockImplementation(async () => new Response(JSON.stringify({ message: `invalid token ${token}` }), { status: 500 }));
    const refused = await yes();
    expect(refused).toMatchObject({ status: 200, body: { ok: false, reason: "failed" } });
    fetchHost.mockImplementation(async () => new Response(JSON.stringify({ username: token })));
    const echoed = await yes();
    expect(echoed).toMatchObject({ status: 200, body: { ok: false, reason: "auth" } });
    expect(JSON.stringify([peer, moved, mismatch, missingHost, success, refused, echoed, ...logs.map(log => log.mock.calls)])).not.toContain(token);
  });
});

describe("owner git accounts", () => {
  it("keeps peers and agents out, honors disabled Git and never logs or echoes credentials", async () => {
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(work, "bridge"));
    const route = "/v1/git/accounts/add";
    const data = { domain: "gitlab.example", kind: "gitlab", token: "private-test-token" };
    const logs = ["log", "warn", "error", "info", "debug"].map(method => vi.spyOn(console, method as "log").mockImplementation(() => {}));
    const request = vi.fn().mockResolvedValue(Response.json({ message: data.token }, { status: 500 }));
    vi.stubGlobal("fetch", request);
    for (const origin of ["peer", "agent"]) {
      expect((await hookGet(route, { data, headers: { "x-phren-origin": origin } })).status).toBe(403);
    }
    expect((await hookGet(route, { data, git: false })).status).toBe(404);
    expect(request).not.toHaveBeenCalled();
    const refused = await hookGet(route, { data });
    expect(refused.status).toBe(502);
    expect(JSON.stringify([refused, logs.map(log => log.mock.calls)])).not.toContain(data.token);
  });
});

describe("/v1/projects/:project/git/review", () => {
  const route = "/v1/projects/forge-review/git/review", remote = "git.example.com/me/forge";
  const made = () => { register("forge-review", checkout("forge-review")); const calls: unknown[] = [];
    const say = (name: string) => async (place: { number: number; remote: string }, data?: unknown, signed?: boolean) => { calls.push([name, place.number, place.remote, data, ...(signed === undefined ? [] : [signed])]); return { ok: true }; };
    return { calls, reviews: { open: say("open"), save: say("save"), send: say("send"), discard: say("discard"), waiting: async () => ({ 7: 2 }) } }; };

  it("opens, keeps and sends a review of the repository the list named, and counts what waits", async () => {
    const { calls, reviews } = made();
    expect((await hookGet("/v1/projects/forge-review/git", { reviews })).body).toMatchObject({ remote, reviews: { 7: 2 } });
    expect(await hookGet(`${route}?number=7&expectedRemote=${encodeURIComponent(remote)}`, { reviews })).toMatchObject({ status: 200, body: { ok: true } });
    await hookGet(route, { reviews, data: { number: 7, expectedRemote: remote, action: "save", draft: { body: "x" } } });
    await hookGet(route, { reviews, data: { number: 7, expectedRemote: remote, action: "send", rev: 3, headSha: "a1" } });
    expect(calls).toEqual([["open", 7, remote, undefined], ["save", 7, remote, { body: "x" }], ["send", 7, remote, { rev: 3, headSha: "a1" }, false]]);
    expect(await hookGet(route, { reviews, data: { number: 7, expectedRemote: "git.example.com/me/other", action: "send", rev: 3, headSha: "a1" } })).toMatchObject({ status: 409 });
    expect(await hookGet(route, { reviews, data: { number: 7, expectedRemote: remote } })).toMatchObject({ status: 400 });
    expect(calls).toHaveLength(3);
    // A signature that does not hold is no weaker way in: it is refused, not asked about.
    expect(await hookGet(route, { reviews, data: { number: 7, expectedRemote: remote, action: "send", rev: 3, headSha: "a1" }, headers: { "x-phren-owner-proof": "bm90IGl0" } })).toMatchObject({ status: 403 });
    expect(calls).toHaveLength(3);
  });

  it("is a person's alone: an agent and another computer can neither read, write nor send one", async () => {
    const { calls, reviews } = made(), data = { number: 7, expectedRemote: remote, action: "send", rev: 3, headSha: "a1" };
    for (const origin of ["peer", "agent"]) {
      expect(await hookGet(route, { reviews, data, headers: { "x-phren-origin": origin } })).toMatchObject({ status: 403 });
      expect(await hookGet(`${route}?number=7&expectedRemote=${encodeURIComponent(remote)}`, { reviews, headers: { "x-phren-origin": origin } })).toMatchObject({ status: 403 });
    }
    expect(await hookGet(route, { reviews, data: { ...data, origin: { server: "default", pane: "p1" } } })).toMatchObject({ status: 403 });
    expect(calls).toEqual([]);
  });
});
