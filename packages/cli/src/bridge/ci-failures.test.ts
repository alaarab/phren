import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cards from "../../fixtures/conformance/ci-failure-cards.json";
import type { AgentHooks } from "./agent-hooks.js";
import { registerCiOrigin } from "./ci-failures.js";
import { codexServers, type CodexServerEntry } from "./codex-servers.js";
import { HandOffQueue } from "./hand-off-queue.js";
import { findPane, paneIdentity, snapshot, validateTarget } from "./herdr.js";
import { ModelSwitcher } from "./model-switch.js";
import type { ModelCatalog } from "./models.js";
import { scopedKeyLine } from "./pair.js";
import { PermissionModeSwitcher } from "./permission-mode.js";
import { PromptDeliveries } from "./prompt-deliveries.js";
import { BridgeError, type Json, type Target } from "./protocol.js";
import { admitPeerRequest, admitScopedRequest, scopedDispatch } from "./scoped-gateway.js";
import { paneRouteOnce, type PaneRouteContext } from "./server-pane-routes.js";
import { createRouteHandler, type RouteContext } from "./server-routes.js";
import { SettingsSwitcher } from "./settings-switch.js";
import { SideQuestions } from "./side-questions.js";
import { terminalPaneFromEnv, terminalProvider } from "./terminal.js";

vi.mock(import("./herdr.js"), async original => ({
  ...await original(), paneIdentity: vi.fn(), snapshot: vi.fn(), validateTarget: vi.fn(),
}));
vi.mock(import("./terminal.js"), async original => ({
  ...await original(), terminalPaneFromEnv: vi.fn(),
}));

const target = {
  server: "work", workspace: "w1", tab: "t1", pane: "p1", source: "codex", session: "aaaaaaaa-1111-4111-8111-111111111111",
} satisfies Target;
const replacement = { ...target, session: "bbbbbbbb-2222-4222-8222-222222222222" };
const change = { repo: "gitboy.example/Project/Widgets", branch: "fix/parser", commit: "a".repeat(40) };
const diagnostics = { step: "Unit tests", failedTests: ["parses a type"], logTail: "Assertion failed\r\nAuthorization: Bearer test-credential" };
const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEWhFCx/BoeHGP4KuXTnSU1szj0tNbYHo3BHMBe4YQ+h";
const secondKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEWhFCx/BoeHGP4KuXTnSU1szj0tNbYHo3BHMBe4YQ+i";
const scopeFor = (key: string) => /gitboy-ci:[a-f0-9]{64}/.exec(scopedKeyLine("gitboy-ci", key))![0];
const scope = scopeFor(publicKey);
const reporterId = scope.split(":")[1];
const route = "/v1/ci/failures";
const get = (chat: Target) => `GET ${route}?${new URLSearchParams(chat)} HTTP/1.1\r\nHost: phren.local\r\nConnection: close\r\n\r\n`;

function requestHead(input: unknown, extra = "", url = route) {
  const body = Buffer.from(JSON.stringify(input));
  const head = `POST ${url} HTTP/1.1\r\nHost: phren.local\r\nConnection: close\r\n${extra}Content-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`;
  return { head, body };
}
function parseResponse(wire: string) {
  const [head, body] = wire.split("\r\n\r\n");
  const status = Number(head.split(" ")[1]);
  // Node frames the Hook's responses with chunked encoding unless a gateway
  // supplies Content-Length for its own refusals.
  const value = /transfer-encoding: chunked/i.test(head) ? body.split("\r\n")[1] : body;
  return { status, body: JSON.parse(value) as Json };
}

describe("CI failure hand-off over the Hook API", () => {
  let root: string;
  let socket: string;
  let server: Server;
  let live: Json;
  let entry: CodexServerEntry;
  let deliveries: PromptDeliveries;
  let queue: HandOffQueue;
  let handle: ReturnType<typeof createRouteHandler>;
  let paneContext: PaneRouteContext;
  let sent: Array<{ session: string; text: string }>;
  let afterAttempt: (() => void) | undefined;
  let models: () => Promise<Array<{ id: string; name: string }>>;
  let acknowledge: boolean;

  async function raw(wire: string) {
    const client = connect(socket);
    client.once("connect", () => client.write(wire));
    client.setEncoding("utf8");
    let response = "";
    for await (const chunk of client) response += chunk;
    return parseResponse(response);
  }

  async function report(input: unknown, forced = scope, extra = "") {
    const { head, body } = requestHead(input, extra);
    const stream = new PassThrough(), output = new PassThrough();
    let response = "";
    output.setEncoding("utf8").on("data", chunk => { response += chunk; });
    const done = scopedDispatch(forced, "phren-hook v1 pipe", { input: stream, output, socket });
    stream.end(Buffer.concat([Buffer.from(head), body]));
    await done;
    return parseResponse(response);
  }

  async function startAttempt(attemptId = "attempt-7", source = reporterId) {
    return registerCiOrigin({ ...change, attemptId, reporterId: source });
  }
  async function failure(eventId = "attempt-7.unit") {
    return { ...change, ...diagnostics, ...await startAttempt(eventId.split(".", 1)[0]), eventId };
  }

  function openQueue() {
    queue = new HandOffQueue({
      root: path.join(root, "hand-offs"),
      now: () => Date.parse(cards.failures[0].createdAt),
      validate: validateTarget,
      delivery: (address, id) => deliveries.status(id, address),
      send: async (address, text, deliveryId, typing, terminal) =>
        await paneRouteOnce(paneContext, new URL("http://phren.local/v1/prompt"), { target: address, text, deliveryId, hookQueued: true },
          {} as never, async () => { await typing(); afterAttempt?.(); }, {}, terminal) as Json,
    });
    handle = createRouteHandler({ streams: {}, handOffs: queue, modules: { has: () => true } } as unknown as RouteContext);
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "phren-ci-"));
    vi.stubEnv("PHREN_BRIDGE_HOME", root);
    live = {
      workspace_id: target.workspace, tab_id: target.tab, pane_id: target.pane, agent: target.source,
      session: target.session, terminal_id: "term-1", agent_status: "working",
    };
    entry = { threadId: target.session } as CodexServerEntry;
    vi.mocked(terminalPaneFromEnv).mockResolvedValue({ server: target.server, workspace: target.workspace, tab: target.tab, pane: target.pane });
    vi.mocked(snapshot).mockImplementation(async () => ({ panes: [live] }));
    vi.mocked(paneIdentity).mockImplementation(async (_server, pane) => String(pane.session));
    vi.mocked(validateTarget).mockImplementation(async address => {
      const pane = findPane({ panes: [live] }, address);
      if (!pane || pane.session !== address.session) throw new BridgeError(409, "The conversation changed.");
      return { ...pane };
    });
    vi.spyOn(codexServers, "forTarget").mockImplementation(address => address.session === entry.threadId ? entry : undefined);
    vi.spyOn(codexServers, "setNextTurn").mockImplementation(() => undefined);
    vi.spyOn(terminalProvider(), "prompt").mockImplementation(async () => { throw new Error("Unexpected terminal paste"); });
    sent = [];
    acknowledge = true;
    afterAttempt = undefined;
    deliveries = new PromptDeliveries(undefined, Date.now, async () => []);
    vi.spyOn(codexServers, "send").mockImplementation(async (_entry, text, session) => {
      sent.push({ session: session!, text });
      if (acknowledge) await deliveries.submitted(target, text);
      return { turnId: "turn-1" };
    });
    models = async () => [{ id: "model", name: "Model" }];
    const agentHooks = { approval: () => undefined, terminalPrompt: () => undefined, servedQuestion: () => undefined,
      menuClosed() {}, clearTerminalPrompt() {}, deliveries } as unknown as AgentHooks;
    paneContext = {
      agentHooks, modelSwitcher: new ModelSwitcher(agentHooks, { list: () => models() } as unknown as ModelCatalog),
      settingsSwitcher: new SettingsSwitcher(agentHooks), permissionModeSwitcher: new PermissionModeSwitcher(agentHooks),
      sideQuestions: new SideQuestions(),
    } as PaneRouteContext;
    openQueue();
    socket = process.platform === "win32" ? `\\\\.\\pipe\\phren-ci-${randomUUID()}` : path.join(root, "s");
    server = createServer((req, res) => { void handle(req, res); });
    server.listen(socket);
    await once(server, "listening");
  });

  afterEach(async () => {
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("requires a paired reporter and a bound origin, through the scoped gateway and the raw owner pipe", async () => {
    const input = await failure();
    const { head, body } = requestHead(input, `X-Phren-Origin: gitboy-ci\r\nX-Phren-CI-Reporter: ${reporterId}\r\nX-Phren-CI-Proof: ${"0".repeat(64)}\r\n`);
    expect(admitScopedRequest("gitboy-read", head, body)).toMatchObject({ ok: false, status: 403 });
    expect(admitScopedRequest("gitboy-write", head, body)).toMatchObject({ ok: false, status: 403 });
    expect(admitScopedRequest("gitboy-ci", get(target))).toMatchObject({ ok: false, status: 403 });
    const prompt = requestHead({ target, text: "run my prompt" }, "", "/v1/prompt");
    expect(admitScopedRequest("gitboy-ci", prompt.head, prompt.body)).toMatchObject({ ok: false, status: 403 });
    expect(await raw(head + body)).toMatchObject({ status: 403 });
    const peer = admitPeerRequest(head, body);
    if (!peer.ok) throw new Error("Expected peer gateway to rebuild the request.");
    expect(await raw(peer.request)).toMatchObject({ status: 403 });
    expect(await report({ ...input, originToken: undefined })).toMatchObject({ status: 400 });
    expect(await report({ ...input, commit: "b".repeat(40) })).toMatchObject({ status: 403, body: { code: "ci-origin-mismatch" } });
    expect(await report({ ...input, eventId: "attempt-8.unit" })).toMatchObject({ status: 403, body: { code: "ci-origin-mismatch" } });
    expect(await report({ ...input, sessionId: replacement.session })).toMatchObject({ status: 403, body: { code: "ci-origin-mismatch" } });
    expect(await report(input, scopeFor(secondKey))).toMatchObject({ status: 403, body: { code: "ci-origin-mismatch" } });
    expect(await report(input, scope, "X-Phren-CI-Proof: fake\r\n")).toMatchObject({ status: 200, body: { state: "queued" } });
    expect(await raw(get(target))).toEqual({ status: 200, body: cards });
  });

  it.each([
    { repo: "GITHUB.COM/Example/Widgets", normalized: "github.com/example/widgets" },
    { repo: "gitlab.example/team/subgroup/widgets.git", normalized: "gitlab.example/team/subgroup/widgets" },
  ])("binds the normalized repository identity for $repo", async ({ repo, normalized }) => {
    const origin = await registerCiOrigin({ ...change, repo, attemptId: "attempt-7", reporterId });
    const input = { ...change, ...diagnostics, ...origin, repo: normalized, eventId: "attempt-7.unit" };
    expect(await report(input)).toMatchObject({ status: 200, body: { state: "queued" } });
    expect(await raw(get(target))).toMatchObject({ body: { failures: [{ repo: normalized }] } });
  });

  it("refuses a replacement that is already in the submitting pane when the first report arrives", async () => {
    const input = await failure();
    live.session = replacement.session;
    live.agent_status = "idle";
    expect(await report(input)).toMatchObject({ status: 404, body: { code: "ci-session-not-found" } });
    expect(await raw(get(replacement))).toMatchObject({ status: 200, body: { failures: [] } });
    expect(sent).toEqual([]);
  });

  it("recovers at idle, keys retries per reporter and event, and redacts before trimming", async () => {
    const longLog = "token=x\n".repeat(1350) + "final assertion";
    const input = { ...await failure(), logTail: longLog };
    const accepted = await report(input);
    expect(accepted).toMatchObject({ status: 200, body: { deliveryId: expect.any(String), state: "queued" } });
    expect(accepted.body).not.toHaveProperty("target");

    openQueue();
    live.agent_status = "idle";
    await queue.tick();
    expect(await report(input)).toMatchObject({ status: 200, body: { deliveryId: accepted.body.deliveryId, state: "delivered", replayed: true } });
    expect(await report({ ...input, logTail: longLog.replaceAll("=x", "=y") })).toMatchObject({ status: 409, body: { code: "ci-event-conflict" } });
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("final assertion");
    expect(sent[0].text).toContain("[redacted]");
    expect(sent[0].text).not.toContain("token=x");
    const { body } = await raw(get(target));
    expect(body.failures).toMatchObject([{ deliveryId: accepted.body.deliveryId, eventId: input.eventId, logTail: expect.stringContaining("final assertion") }]);
    expect(JSON.stringify(body)).not.toContain("token=x");
    expect(JSON.stringify(body)).not.toContain(input.originToken);
    const second = await report({ ...input, eventId: "attempt-8.unit", ...await startAttempt("attempt-8") });
    expect(second.body.deliveryId).not.toBe(accepted.body.deliveryId);
    const anotherScope = scopeFor(secondKey);
    const third = await report({ ...input, ...await startAttempt("attempt-7", anotherScope.split(":")[1]) }, anotherScope);
    expect(third).toMatchObject({ status: 200, body: { state: "delivered" } });
    expect(third.body.deliveryId).not.toBe(accepted.body.deliveryId);
  });

  it("refuses to paste into a replacement after persisting the attempt", async () => {
    const input = await failure();
    live.agent_status = "idle";
    afterAttempt = () => { live.session = replacement.session; entry.threadId = replacement.session; };
    expect(await report(input)).toMatchObject({ status: 200, body: { state: "failed" } });
    expect(codexServers.send).not.toHaveBeenCalled();
    expect(terminalProvider().prompt).not.toHaveBeenCalled();
    expect(await raw(get(replacement))).toMatchObject({ status: 200, body: { failures: [] } });
  });

  it("settles the brief only from the originating thread and never falls back to a pane paste", async () => {
    const input = await failure();
    live.agent_status = "idle";
    acknowledge = false;
    entry.activeTurn = "brief-wait";
    const first = await report(input);
    expect(first).toMatchObject({ status: 200, body: { state: "uncertain" } });
    expect(sent[0].session).toBe(target.session);
    await deliveries.submitted(replacement, sent[0].text);
    expect(await report(input)).toMatchObject({ body: { state: "uncertain" } });
    await deliveries.submitted(target, sent[0].text);
    expect(await report(input)).toMatchObject({ body: { state: "delivered" } });
    const second = await failure("attempt-8.unit");
    entry.threadId = undefined;
    expect(await report(second)).toMatchObject({ status: 200, body: { state: "failed" } });
    expect(terminalProvider().prompt).not.toHaveBeenCalled();
  });

  it("keeps a snapshot failure queued while the production prompt route holds a model switch", async () => {
    const snapshot = { repo: "gitboy.example/Project/Snapshots", snapshotId: "snapshot-42" };
    const { originToken } = await registerCiOrigin({ ...snapshot, attemptId: "snapshot-42", reporterId });
    const input = { ...snapshot, originToken, eventId: "snapshot-42.build", step: "Build", failedTests: [], logTail: "" };
    let finish!: (value: Array<{ id: string; name: string }>) => void;
    models = () => new Promise(resolve => { finish = resolve; });
    const switching = paneContext.modelSwitcher.switch(target, { model: "model" });
    live.agent_status = "idle";
    try {
      expect(await report(input)).toMatchObject({ status: 200, body: { state: "queued" } });
      expect(sent).toEqual([]);
    } finally {
      finish([{ id: "model", name: "Model" }]);
      await switching;
    }
    await queue.tick();
    expect(await report(input)).toMatchObject({ status: 200, body: { state: "delivered" } });
    expect(await raw(get(target))).toMatchObject({ status: 200, body: { failures: [expect.objectContaining(snapshot)] } });
  });
});
