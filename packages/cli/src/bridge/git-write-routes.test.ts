import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import path from "node:path";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";

// Only terminal identity is supplied: checkout resolution and all Git operations
// use real linked worktrees through the same route the phone calls.
const pane = vi.hoisted(() => ({ cwd: "", foreground_cwd: "" }));
vi.mock("./herdr.js", async original => ({ ...await original<object>(), validateTarget: async () => pane }));
vi.mock("./health.js", async original => ({ ...await original<object>(), healthDetails: async () => ({ product: "phren-hook" }) }));
import { paneRoute, type PaneRouteContext } from "./server-pane-routes.js";
import { createRouteHandler, type RouteContext } from "./server-routes.js";
import { gitStatus } from "./git.js";

import { noteTurn } from "./turn-records.js";
import * as transcripts from "./transcripts.js";

const exec = promisify(execFile);
let base: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  if (base) await rm(base, { recursive: true, force: true }); base = undefined;
});
const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "claude", session: "11111111-1111-4111-8111-111111111111" };
const route = (action: string, data: Record<string, unknown>) => paneRoute({} as PaneRouteContext,
  new URL(`http://localhost/v1/git/${action}`), { target, ...data }, {} as ServerResponse);

async function checkout() {
  const scratch = path.join(process.cwd(), ".scratch");
  await mkdir(scratch, { recursive: true });
  base = await realpath(await mkdtemp(path.join(scratch, "phren-write-checkout-")));
  const root = path.join(base, "repo"), worker = path.join(base, "worker");
  const env = { ...process.env, HOME: base, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.com",
    GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.com" };
  const git = async (cwd: string, ...args: string[]) => (await exec("git", ["-C", cwd, ...args], { env })).stdout;
  await exec("git", ["init", "-q", "-b", "main", root], { env });
  await writeFile(path.join(root, "file.txt"), "base\n");
  await git(root, "add", "."); await git(root, "commit", "-qm", "baseline");
  await git(root, "worktree", "add", "-qb", "feature", worker);
  await writeFile(path.join(worker, "file.txt"), "worker edit\n");
  pane.cwd = pane.foreground_cwd = root;
  return { root, worker, git };
}

it("refuses all writes after the pane moves, then stages only the refreshed checkout", async () => {
  const { root, worker, git } = await checkout();
  const previous = await route("status", {}) as Awaited<ReturnType<typeof gitStatus>>;
  pane.foreground_cwd = worker; // Same conversation, now in a different checkout.
  for (const action of ["stage", "unstage", "discard", "commit", "push", "pr"]) {
    await expect(route(action, { expectedRepository: previous.repository, paths: ["file.txt"], message: "must not commit" }))
      .rejects.toMatchObject({ status: 409, details: { code: "git-checkout-changed" } });
  }
  expect(await git(root, "diff", "--cached", "--name-only")).toBe("");
  expect(await git(worker, "diff", "--cached", "--name-only")).toBe("");
  expect(await readFile(path.join(worker, "file.txt"), "utf8")).toBe("worker edit\n");
  expect(await git(worker, "rev-parse", "HEAD")).toBe(await git(root, "rev-parse", "HEAD"));
  for (const expectedRepository of ["relative", "", null, 17, "/" + "a".repeat(4096), root + "\0"]) {
    await expect(route("stage", { expectedRepository, paths: ["file.txt"] })).rejects.toThrow();
  }
  const refreshed = await route("status", {}) as Awaited<ReturnType<typeof gitStatus>>;
  await expect(route("stage", { expectedRepository: refreshed.repository, paths: ["file.txt"] })).resolves.toEqual({ ok: true });
  expect((await git(worker, "diff", "--cached", "--name-only")).trim()).toBe("file.txt");
  expect(await git(root, "diff", "--cached", "--name-only")).toBe("");
}, process.platform === "win32" ? 60_000 : 15_000);

function client() {
  const handler = createRouteHandler({ modules: { has: () => true }, streams: {}, agentHooks: { changes: { recordedPaths: async () => [] }, push: { status: { configured: false } } } } as unknown as RouteContext);
  return async (action: string, data: Record<string, unknown> = {}, headers: IncomingHttpHeaders = {}, method = "POST") => {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({ target, ...data }))]), {
      method, url: action.startsWith("/") ? action : `/v1/git/${action}`, headers,
    }) as IncomingMessage;
    let payload = "";
    const response = { statusCode: 200, setHeader: () => {}, end: (value: string) => { payload = value; } } as unknown as ServerResponse;
    await handler(request, response);
    return { status: response.statusCode, body: JSON.parse(payload) };
  };
}

const repositoryRequired = {
  status: 400,
  body: { error: "This app is too old to change Git safely. Update it.", code: "expected-repository-required" },
};

it.each([
  "unstage", "discard", "commit", "push", "pr", "pr/merge", "host-token", "checkout", "fetch", "pull", "apply",
  "checkpoints/preview", "checkpoints/restore", "worktrees/remove", "/v1/projects/example/git/host-token",
])("rejects %s without expectedRepository", async action => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await client()(action)).toEqual(repositoryRequired);
});

it("refuses staging before the index changes and reports missing repositories in health", async () => {
  const { worker, git } = await checkout();
  pane.cwd = pane.foreground_cwd = worker;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const send = client(), headers = { "x-phren-client": "ios", "x-phren-app-version": "0.1.0", "user-agent": "Phren/0.1.0" };
  const stage = { paths: ["file.txt"] };
  for (let i = 0; i < 2; i++) expect(await send("stage", stage, headers)).toEqual(repositoryRequired);
  expect(await git(worker, "diff", "--cached", "--name-only")).toBe("");
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toContain("/v1/git/stage");
  expect((await send("/v1/health/details", {}, {}, "GET")).body.gitWrites).toEqual([
    { client: "ios / 0.1.0 / Phren/0.1.0", count: 2, warning: "2 git writes without expectedRepository from ios / 0.1.0 / Phren/0.1.0" },
  ]);
  expect(await send("stage", { ...stage, expectedRepository: worker }, headers)).toEqual({ status: 200, body: { ok: true } });
  expect((await git(worker, "diff", "--cached", "--name-only")).trim()).toBe("file.txt");
  expect((await client()("/v1/health/details", {}, {}, "GET")).body.gitWrites).toEqual([]);
}, process.platform === "win32" ? 60_000 : 15_000);

it("lists checkpoints without expectedRepository or write diagnostics and still refuses peers", async () => {
  const { worker } = await checkout();
  pane.cwd = pane.foreground_cwd = worker;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const send = client();
  expect(await send("checkpoints")).toMatchObject({
    status: 200, body: { state: "ready", repository: worker, checkpoints: [] },
  });
  expect((await send("checkpoints", {}, { "x-phren-origin": "peer" })).status).toBe(403);
  expect((await send("/v1/health/details", {}, {}, "GET")).body.gitWrites).toEqual([]);
  expect(warn).not.toHaveBeenCalled();
}, process.platform === "win32" ? 60_000 : 15_000);

it("requires session-bound terminal checkout evidence for file tokens and distinguishes clone labels", async () => {
  await checkout();
  const home = path.join(base!, "home"), alias = path.join(base!, "alias");
  const clones = [path.join(base!, "one", "game"), path.join(base!, "two", "game")];
  await mkdir(home);
  for (const clone of clones) {
    await mkdir(clone, { recursive: true });
    await exec("git", ["init", "-q", clone]);
    await writeFile(path.join(clone, "Match.cs"), path.basename(path.dirname(clone)));
  }
  await symlink(path.dirname(clones[0]), alias, process.platform === "win32" ? "junction" : "dir");
  vi.stubEnv("PHREN_BRIDGE_HOME", home);
  vi.stubEnv("GIT_CEILING_DIRECTORIES", base!);
  Object.assign(pane, { cwd: home, foreground_cwd: home, terminal_id: "term-1" });
  const transcript = path.join(base!, "transcript.jsonl");
  await writeFile(transcript, JSON.stringify({ message: { content: [{ type: "tool_use", input: { workdir: clones[0] } }] } }));
  const discover = vi.spyOn(transcripts, "targetTranscriptPath").mockResolvedValue(transcript);
  const send = client();
  const query = (name: string, fields: Record<string, string>) =>
    send(`/v1/files/${name}?${new URLSearchParams({ ...target, ...fields })}`, {}, {}, "GET");
  const lookup = () => query("resolve", { path: "Match.cs", candidates: "1" });
  const lookupMatches = () => query("resolve", { path: "Match.cs", matches: "1" });
  const observe = (observedDirectory: string, terminal = "term-1") => noteTurn(target.server, target.pane, {
    event: "SessionStart", terminal, source: "claude", session: target.session, observedDirectory,
  });

  await observe(clones[0], "old-terminal");
  expect(await lookup()).toEqual({ status: 200, body: { files: [], truncated: false } });
  expect(await lookupMatches()).toEqual({ status: 200, body: { matches: [] } });
  expect(discover).not.toHaveBeenCalled();
  await observe(path.join(alias, "game"));
  expect((await lookup()).body.files).toEqual([]);
  expect((await lookupMatches()).body.matches).toEqual([]);

  for (const clone of clones) await observe(clone);
  const result = await lookup();
  expect(result.status).toBe(200);
  expect(result.body.files.map((file: { checkout: string; path: string }) => [file.checkout, file.path]))
    .toEqual([["1. game · two", "Match.cs"], ["2. game · one", "Match.cs"]]);
  const [first, second] = result.body.files;
  expect(first.fileToken).toEqual(expect.stringMatching(/^[a-f0-9]{64}$/));
  expect(first.fileToken).not.toBe(second.fileToken);
  expect(await query("range", { path: second.path, fileToken: second.fileToken, length: "3" }))
    .toMatchObject({ status: 200, body: { data: Buffer.from("one").toString("base64") } });
  const { body: { matches } } = await lookupMatches();
  expect(matches).toHaveLength(2);
  expect(await query("range", { path: matches[1].path, recentRoot: matches[1].recentRoot, length: "3" }))
    .toMatchObject({ status: 200, body: { data: Buffer.from("one").toString("base64") } });
}, process.platform === "win32" ? 60_000 : 15_000);
