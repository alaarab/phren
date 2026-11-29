import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cards from "../../fixtures/conformance/ci-failure-cards.json";
import { HandOffQueue } from "./hand-off-queue.js";
import { findPane, paneIdentity, serversStrict, snapshot, validateTarget } from "./herdr.js";
import { git } from "./projects.js";
import { BridgeError, type Json, type Target } from "./protocol.js";
import { admitPeerRequest, admitScopedRequest } from "./scoped-gateway.js";
import { createRouteHandler, type RouteContext } from "./server-routes.js";

vi.mock(import("./herdr.js"), async original => ({
  ...await original(),
  paneIdentity: vi.fn(),
  serversStrict: vi.fn(),
  snapshot: vi.fn(),
  validateTarget: vi.fn(),
}));

const target = {
  server: "work", workspace: "w1", tab: "t1", pane: "p1", source: "codex", session: "aaaaaaaa-1111-4111-8111-111111111111",
} satisfies Target;
const other = { ...target, pane: "p2", session: "bbbbbbbb-2222-4222-8222-222222222222" };
const failure = {
  repo: "gitboy.example/Project/Widgets", branch: "fix/parser", commit: "a".repeat(40),
  step: "Unit tests", failedTests: ["parses a type"], logTail: "Assertion failed\r\nAuthorization: Bearer test-credential",
};
const route = "/v1/ci/failures";
const get = (chat: Target) => `GET ${route}?${new URLSearchParams(chat)} HTTP/1.1\r\n\r\n`;

function requestHead(input: unknown, url = route) {
  const body = Buffer.from(JSON.stringify(input));
  return {
    head: `POST ${url} HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`,
    body,
  };
}

async function call(handle: ReturnType<typeof createRouteHandler>, wire: string) {
  const [head, body] = wire.split("\r\n\r\n");
  const [first, ...headerLines] = head.split("\r\n");
  const [method, url] = first.split(" ");
  const headers = Object.fromEntries(headerLines.map(header => {
    const colon = header.indexOf(":");
    return [header.slice(0, colon).toLowerCase(), header.slice(colon + 1).trim()];
  }));
  const request = Object.assign(Readable.from([Buffer.from(body)]), { method, url, headers });
  let result: Json = {};
  const response = { statusCode: 200, setHeader() {}, end(text: string) { result = JSON.parse(text); } };
  await handle(request as unknown as IncomingMessage, response as unknown as ServerResponse);
  return { status: response.statusCode, body: result };
}

async function report(handle: ReturnType<typeof createRouteHandler>, input: unknown) {
  const { head, body } = requestHead(input);
  const admitted = admitScopedRequest("gitboy-ci", head, body);
  if (!admitted.ok) return { status: admitted.status, body: { error: admitted.error } as Json };
  return call(handle, admitted.request);
}

describe("CI failure hand-off over the Hook API", () => {
  let root: string;
  let panes: Json[];
  let handle: ReturnType<typeof createRouteHandler>;
  let queue: HandOffQueue;
  let sent: Array<{ target: Target; text: string }>;

  function openQueue() {
    return new HandOffQueue({
      root: path.join(root, "hand-offs"),
      now: () => Date.parse(cards.failures[0].createdAt),
      validate: validateTarget,
      current: async address => {
        const pane = findPane({ panes }, address);
        return pane ? { session: String(pane.session), terminal: pane.terminal_id } : undefined;
      },
      send: async (target, text, _id, typing) => {
        await typing();
        sent.push({ target, text });
        return { delivered: true };
      },
    });
  }

  function serve(queue: HandOffQueue) {
    return createRouteHandler({ streams: {}, handOffs: queue, modules: { has: () => true } } as unknown as RouteContext);
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "phren-ci-handoff-"));
    const cwd = path.join(root, "work");
    await mkdir(cwd);
    await git(cwd, "init", "--initial-branch=fix/parser");
    await git(cwd, "remote", "add", "origin", "git@github.com:example/widgets.git");
    await git(cwd, "remote", "add", "gitboy", "https://gitboy.example/Project/Widgets.git");
    panes = [{
      workspace_id: target.workspace, tab_id: target.tab, pane_id: target.pane, agent: target.source,
      session: target.session, terminal_id: "term-1", agent_status: "working", cwd,
    }];
    vi.mocked(serversStrict).mockResolvedValue([{ session: target.server }]);
    vi.mocked(snapshot).mockImplementation(async () => ({ panes }));
    vi.mocked(paneIdentity).mockImplementation(async (_server, pane) => String(pane.session));
    vi.mocked(validateTarget).mockImplementation(async address => {
      const pane = findPane({ panes }, address);
      if (!pane || pane.session !== address.session) throw new BridgeError(409, "The conversation changed.");
      return pane;
    });
    sent = [];
    queue = openQueue();
    handle = serve(queue);
  });

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("only admits reports from the CI scope, which cannot read cards or send prompts", async () => {
    const { head, body } = requestHead(failure);
    expect(admitScopedRequest("gitboy-read", head, body)).toMatchObject({ ok: false, status: 403 });
    expect(admitScopedRequest("gitboy-write", head, body)).toMatchObject({ ok: false, status: 403 });
    expect(admitScopedRequest("gitboy-ci", get(target))).toMatchObject({ ok: false, status: 403 });
    const prompt = requestHead({ target, text: "run my prompt" }, "/v1/prompt");
    expect(admitScopedRequest("gitboy-ci", prompt.head, prompt.body)).toMatchObject({ ok: false, status: 403 });
    expect(await call(handle, head + body)).toMatchObject({ status: 403 });
    const peer = admitPeerRequest(head.replace("Content-Type:", "X-Phren-Origin: gitboy-ci\r\nContent-Type:"), body);
    if (!peer.ok) throw new Error("Expected the peer gateway to forward the rebuilt request.");
    expect(await call(handle, peer.request)).toMatchObject({ status: 403 });
    expect(await report(handle, { ...failure, target })).toMatchObject({ status: 400 });
    expect(await report(handle, { ...failure, snapshotId: "snapshot-8" })).toMatchObject({ status: 400 });
  });

  it("matches the Gitboy remote and branch, queues through restart, and delivers once at idle", async () => {
    expect(await report(handle, { ...failure, branch: "other" })).toMatchObject({ status: 404, body: { code: "ci-session-not-found" } });
    expect(await report(handle, { ...failure, repo: "gitboy.example/Other/Widgets" })).toMatchObject({ status: 404 });
    const accepted = await report(handle, failure);
    expect(accepted).toMatchObject({ status: 200, body: { deliveryId: expect.any(String), state: "queued" } });
    expect(accepted.body).not.toHaveProperty("target");
    expect(sent).toEqual([]);

    queue = openQueue();
    handle = serve(queue);
    const card = { ...failure, logTail: "Assertion failed\nAuthorization: [redacted]", deliveryId: accepted.body.deliveryId };
    expect(await call(handle, get(target))).toEqual({ status: 200, body: cards });
    panes[0].agent_status = "idle";
    await queue.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0].target).toEqual(target);
    expect(sent[0].text).toContain("Assertion failed");
    expect(sent[0].text).not.toContain("test-credential");

    const repoDir = String(panes[0].cwd);
    await git(repoDir, "symbolic-ref", "HEAD", "refs/heads/different-branch");
    expect(await report(handle, failure)).toMatchObject({ status: 200, body: { deliveryId: accepted.body.deliveryId, state: "delivered", replayed: true } });
    expect(await call(handle, get(target))).toMatchObject({ body: { failures: [{ ...card, state: "delivered" }] } });
    expect(sent).toHaveLength(1);
  });

  it.each([
    { name: "GitHub", repo: "GITHUB.COM/Example/Widgets" },
    { name: "GitLab", repo: "gitlab.example/team/subgroup/widgets", url: "git@gitlab.example:team/subgroup/widgets.git" },
  ])("matches $name checkout identities", async ({ repo, url }) => {
    if (url) await git(String(panes[0].cwd), "remote", "add", "ci-upstream", url);
    expect(await report(handle, { ...failure, repo })).toMatchObject({ status: 200, body: { state: "queued" } });
  });

  it("uses the attached session id for a snapshot and keeps the brief out of replacement conversations", async () => {
    panes.push({ ...panes[0], pane_id: other.pane, terminal_id: "term-2", session: other.session });
    expect(await report(handle, failure)).toMatchObject({ status: 409, body: { code: "ci-session-ambiguous" } });
    const snapshot = { repo: "gitboy.example/Project/Snapshots", snapshotId: "snapshot-42", step: "Build", failedTests: [], logTail: "", sessionId: other.session };
    expect(await report(handle, snapshot)).toMatchObject({ status: 200, body: { state: "queued" } });
    expect(await call(handle, get(target))).toMatchObject({ status: 200, body: { failures: [] } });
    expect(await call(handle, get(other))).toMatchObject({ status: 200, body: { failures: [expect.objectContaining(snapshot)] } });
    const replacement = { ...other, session: "cccccccc-3333-4333-8333-333333333333" };
    Object.assign(panes[1], { session: replacement.session, agent_status: "idle" });
    await queue.tick();
    expect(sent).toEqual([]);
    expect(await call(handle, get(replacement))).toMatchObject({ status: 200, body: { failures: [] } });
    expect(await report(handle, snapshot)).toMatchObject({ status: 200, body: { state: "failed", replayed: true } });
  });
});
