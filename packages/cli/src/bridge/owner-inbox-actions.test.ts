import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Json } from "./protocol.js";
import { bodyDigest, OWNER_PROOF_HEADER } from "./owner-proof.js";
import { OwnerInbox, type InboxSource } from "./owner-inbox.js";
import { InboxActions, inboxActionSchema, needsConfirm, requireAction, runCommand, withSession } from "./owner-inbox-actions.js";
import { BridgeError } from "./protocol.js";
import { createRouteHandler, capabilitiesForModules } from "./server-routes.js";

const state = vi.hoisted(() => ({ home: "" }));
vi.mock("../home-paths.js", async original => ({
  ...(await original<typeof import("../home-paths.js")>()), homeDir: () => state.home,
}));

const ID = "aaaaaaaa-1111-4111-8111-111111111111";
const TITLE = "Merge the header change?";
const SESSION = "bbbbbbbb-1111-4111-8111-111111111111";

/** A paired phone: the key it signs with, and the authorized_keys line that makes it a device. */
function phone() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const wire = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), raw]);
  return {
    privateKey, raw: raw.toString("base64"),
    authorizedKeys: `restrict,pty,command="sh ~/.local/share/phren/bridge/dispatch" ssh-ed25519 ${wire.toString("base64")} phren-iphone\n`,
  };
}

type Phone = ReturnType<typeof phone>;
function proof(device: Phone, raw: string, pathname = "/v1/owner-inbox/act") {
  const payload = Buffer.from(JSON.stringify({
    domain: "phren-owner-request-v1", nonce: randomUUID(), at: new Date().toISOString(),
    method: "POST", path: pathname, body: bodyDigest(Buffer.from(raw)),
  }));
  return Buffer.from(JSON.stringify({
    payload: payload.toString("base64"), signature: sign(null, payload, device.privateKey).toString("base64"), publicKey: device.raw,
  })).toString("base64url");
}

const snapshot = {
  store: "/store", profile: "work", generation: "test",
  // requireRoute finds the conductor module by its route table, then asks has().
  has: (name: string) => name === "conductor",
  modules: [{ name: "conductor", capabilities: ["ownerInbox"] }],
};

let root: string, owner: Phone, inbox: OwnerInbox;
let confirmed = 0;
let actions: InboxActions, sources: InboxSource[], replies: string[][], approved: string[], ran: string[];
let live = true, finish: ((value: { ok: boolean; output: string }) => void) | undefined;

async function call(pathname: string, method: string, payload?: unknown, headers: Record<string, string> = {}) {
  const handler = createRouteHandler({
    modules: snapshot, inboxActions: actions, info: { computer: { id: "computer-1", name: "Test" } }, inbox,
    streams: {}, agentHooks: { overview: { renew() {} }, pendingPanes: () => new Set(), ownerConfirms: { confirm: async () => { confirmed++; } } },
    journal: { record: async () => {} }, tabActivity: { observe: async () => ({ generation: 0, stamps: new Map() }), recordStatus: async () => new Map() },
    contextUsage: { read: async () => new Map() },
  } as never);
  const raw = payload === undefined ? "" : JSON.stringify(payload);
  let responseBody = "";
  const response = { statusCode: 200, setHeader() {}, end(value: string) { responseBody = value; } };
  await handler({
    url: pathname, method, headers,
    [Symbol.asyncIterator]: async function* () { if (payload !== undefined) yield Buffer.from(raw); },
  } as unknown as IncomingMessage, response as unknown as ServerResponse);
  return { status: response.statusCode, data: JSON.parse(responseBody), raw };
}

/** A signed request with one exact body, as the phone sends it. */
function signed(pathname: string, payload: Json) {
  return call(pathname, "POST", payload, { [OWNER_PROOF_HEADER]: proof(owner, JSON.stringify(payload), pathname) });
}
/** A tap on the action as the list shows it, or on the one given. */
const act = async (row: { id: string; updatedAt: string }, more: Json = {}) => {
  const action = (await listed()).find(item => item.id === row.id)?.action ?? shown.get(row.id) ?? {};
  shown.set(row.id, action);
  return signed("/v1/owner-inbox/act", { id: row.id, ifUpdatedAt: row.updatedAt, tap: randomUUID(), action, ...more });
};
const shown = new Map<string, unknown>();
const listed = async () => (await call("/v1/owner-inbox?local=1&compact=1&actions=1", "GET")).data.items as Json[];

/** Add a real persisted row and hand back its stored revision. */
async function add(fields: Json): Promise<{ id: string; updatedAt: string; title: string }> {
  const result = await inbox.run({ action: "add", ...fields });
  return result.item as { id: string; updatedAt: string; title: string };
}
const stored = async () => (await inbox.run({ action: "list", includeResolved: true })).items as Json[];

function newActions(quickMs = 20) {
  return new InboxActions(inbox, {
    reply: async (session, text, id) => { if (!live) return false; replies.push([session, text, id]); return true; },
    approve: async row => { if (!live) throw new BridgeError(409, "This approval is no longer pending."); approved.push(row.actionId!); },
    run: (command, folder) => { ran.push(`${folder ?? "~"} ${command}`); return new Promise(resolve => { finish = resolve; }); },
  }, quickMs);
}
const reply = { kind: "reply", label: "Merge", text: "Yes, merge it.", session: SESSION };
const waiting: InboxSource = { source: "prompt:x", kind: "blocked", title: "Run git status", actionId: "ask-1",
  target: { server: "default", workspace: "w", tab: "t", pane: "p", source: "claude", session: SESSION } };

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "owner-inbox-close-"));
  state.home = path.join(root, "home");
  process.env.PHREN_BRIDGE_HOME = path.join(root, "bridge");
  owner = phone();
  await mkdir(path.join(state.home, ".ssh"), { recursive: true });
  await writeFile(path.join(state.home, ".ssh", "authorized_keys"), owner.authorizedKeys);
  confirmed = 0;
  sources = []; replies = []; approved = []; ran = []; live = true; finish = undefined;
  inbox = new OwnerInbox(async () => sources, path.join(root, "owner-inbox.json"));
  inbox.computer = { id: "computer-1", name: "Test" };
  inbox.approvable = () => live;
  actions = newActions();
});
afterEach(async () => {
  delete process.env.PHREN_BRIDGE_HOME;
  await rm(root, { recursive: true, force: true });
});

describe("one-tap actions", () => {
  it("shows the recommendation and the button only to a reader that asks", async () => {
    await add({ title: TITLE, blocks: true, issue: "github.com/example/widgets#12", recommendation: "Merge it: the tests pass.", suggest: reply });
    expect(await listed()).toEqual([expect.objectContaining({ title: TITLE, recommendation: "Merge it: the tests pass.",
      action: { kind: "reply", label: "Merge", text: "Yes, merge it.", session: SESSION }, category: "owner", blocking: 1,
      issue: { repo: "github.com/example/widgets", number: 12 } })]);
    const plain = (await call("/v1/owner-inbox?local=1&compact=1", "GET")).data.items[0];
    for (const field of ["recommendation", "action", "category", "blocking"]) expect(plain).not.toHaveProperty(field);
  });

  it("marks a row whose sender left the advice or the button out", async () => {
    await add({ title: "Web server is down" });
    expect((await listed())[0]).toMatchObject({ title: "Web server is down", recommendation: "Incomplete: the sender gave no recommendation and no button. Read it and decide." });
    await add({ id: (await listed())[0].id, title: "Web server is down", recommendation: "Restart it." });
    expect((await listed())[0]).toMatchObject({ recommendation: "Incomplete, no button was given: Restart it." });
  });

  it("sends the answer once and takes the row off the list", async () => {
    const row = await add({ title: TITLE, recommendation: "Merge it.", suggest: reply });
    const tap = randomUUID();
    const [first, second] = await Promise.all([act(row, { tap }), act(row, { tap })]);
    expect(first.data).toEqual({ ok: true, state: "done" });
    expect(second.data).toEqual(first.data);
    expect(replies).toEqual([[SESSION, `Re: ${TITLE}\nYes, merge it.`, `inbox-${tap}`]]);
    expect(await listed()).toEqual([]);
    // Also after a restart of the Hook, and another tap does nothing.
    actions = newActions();
    expect((await act(row, { tap })).data).toEqual({ ok: true, state: "done" });
    expect((await act(row)).status).toBe(409);
    expect(replies).toHaveLength(1);
  });

  it.each(["queued", "uncertain"])("keeps a %s reply open until its delivery settles", async state => {
    const row = await add({ title: TITLE, suggest: reply }), tap = randomUUID();
    const target = { server: "default", workspace: "w", tab: "t", pane: "p", source: "claude" as const, session: SESSION };
    let status = "queued";
    const delivery = vi.fn(() => ({ state: status }));
    const send = vi.fn(async () => state === "queued" ? { state: "queued" } : { deliveryUncertain: true });
    const deps = { replyTarget: async () => target, delivery, reply: send, approve: async () => {} };
    actions = new InboxActions(inbox, deps);
    expect((await act(row, { tap })).data.state).toBe("running");
    expect(await listed()).toMatchObject([{ id: row.id, state: "open", actionState: "running" }]);
    expect((await act(row)).status).toBe(409);
    inbox = new OwnerInbox(async () => [], path.join(root, "owner-inbox.json"));
    actions = new InboxActions(inbox, deps);
    expect((await act(row, { tap })).data.state).toBe("running");
    expect(send).toHaveBeenCalledTimes(1);
    expect(delivery).toHaveBeenCalledWith(`inbox-${tap}`, target, `Re: ${TITLE}\n${reply.text}`);
    status = "failed";
    expect(await listed()).toMatchObject([{ id: row.id, state: "open", actionState: "failed" }]);
    expect((await act(row, { tap })).data.state).toBe("failed");
    status = "queued";
    expect((await act(row)).data.state).toBe("running");
    expect(send).toHaveBeenCalledTimes(2);
    status = "delivered";
    expect(await listed()).toEqual([]);
    expect(await stored()).toMatchObject([{ id: row.id, resolution: "done from the phone" }]);
  });

  it.each(["queued", "failed"])("checks a %s reply for late delivery before a new tap", async initial => {
    const row = await add({ title: TITLE, suggest: reply }), tap = randomUUID();
    const target = { server: "default", workspace: "w", tab: "t", pane: "p", source: "claude" as const, session: SESSION };
    let status = initial;
    const send = vi.fn(async () => ({ state: initial }));
    const deps = { replyTarget: async () => target, reply: send, delivery: () => ({ state: status }), approve: async () => {} };
    actions = new InboxActions(inbox, deps);
    expect((await act(row, { tap })).status).toBe(initial === "failed" ? 502 : 200);
    status = "failed";
    expect(await listed()).toMatchObject([{ id: row.id, actionState: "failed" }]);
    expect((await act(row, { tap })).data.state).toBe("failed");
    status = "delivered";
    const request = { id: row.id, ifUpdatedAt: row.updatedAt, action: reply };
    expect((await actions.act({ ...request, tap })).state).toBe("done");
    await expect(actions.act({ ...request, tap: randomUUID() })).rejects.toMatchObject({ status: 409 });
    expect(send).toHaveBeenCalledOnce();
    expect(await listed()).toEqual([]);
  });

  it("releases a reservation left before the sender ran when the Hook restarts", async () => {
    const row = await add({ title: TITLE, suggest: reply }), tap = randomUUID();
    const target = { server: "default", workspace: "w", tab: "t", pane: "p", source: "claude" as const, session: SESSION };
    const send = vi.fn(async () => true);
    const deps = { replyTarget: async () => target, reply: send, delivery: () => undefined, approve: async () => {} };
    actions = new InboxActions(inbox, deps);
    actions.subscribe(() => { throw new Error("Hook stopped before send"); });
    await expect(actions.act({ id: row.id, ifUpdatedAt: row.updatedAt, tap, action: reply })).rejects.toThrow("Hook stopped");
    expect(send).not.toHaveBeenCalled();
    inbox = new OwnerInbox(async () => [], path.join(root, "owner-inbox.json"));
    actions = new InboxActions(inbox, deps);
    expect(await listed()).toMatchObject([{ id: row.id, state: "open", actionState: "failed" }]);
    expect((await act(row)).data.state).toBe("done");
    expect(send).toHaveBeenCalledOnce();
  });

  it("retains a pending permission after a temporary 409", async () => {
    sources = [waiting];
    const [row] = await listed() as { id: string; updatedAt: string }[];
    const approve = vi.fn().mockRejectedValueOnce(new BridgeError(409, "This approval is no longer pending.")).mockResolvedValue(undefined);
    actions = new InboxActions(inbox, { approve, reply: async () => false });
    expect((await act(row)).status).toBe(409);
    expect(await listed()).toMatchObject([{ id: row.id, action: { kind: "approve" } }]);
    expect((await act(row)).data.state).toBe("done");
  });

  it("withdraws an approval when the Hook confirms it expired", async () => {
    sources = [waiting];
    const [row] = await listed() as { id: string; updatedAt: string }[];
    actions = new InboxActions(inbox, { reply: async () => false,
      approve: async () => { throw new BridgeError(409, "Expired", { code: "approval-expired" }); } });
    expect(await act(row)).toMatchObject({ status: 409, data: { code: "no-longer-waiting" } });
    expect(await listed()).toEqual([]);
  });

  it("keeps the answer button when the session cannot be checked", async () => {
    const row = await add({ title: TITLE, suggest: reply });
    const send = vi.fn(async () => true);
    actions = new InboxActions(inbox, { reply: send, approve: async () => {},
      replyTarget: async () => { throw new BridgeError(503, "Discovery unavailable"); } });
    expect((await act(row)).status).toBe(503);
    expect(send).not.toHaveBeenCalled();
    expect(await listed()).toMatchObject([{ id: row.id, state: "open", action: reply }]);
  });

  it("checks the saved delivery instead of typing twice after a completion write fails", async () => {
    const row = await add({ title: TITLE, suggest: reply }), tap = randomUUID();
    const target = { server: "default", workspace: "w", tab: "t", pane: "p", source: "claude" as const, session: SESSION };
    const send = vi.fn(async () => true);
    const delivery = vi.fn(() => ({ state: "delivered" }));
    const deps = { replyTarget: async () => target, delivery, reply: send, approve: async () => {} };
    actions = new InboxActions(inbox, deps);
    const record = inbox.acted.bind(inbox);
    vi.spyOn(inbox, "acted").mockImplementation((...args) => {
      if (args[1].state === "done") throw new Error("Write failed");
      return record(...args);
    });
    const request = { id: row.id, ifUpdatedAt: row.updatedAt, tap, action: reply };
    await expect(actions.act(request)).rejects.toThrow("Write failed");
    inbox = new OwnerInbox(async () => [], path.join(root, "owner-inbox.json"));
    actions = new InboxActions(inbox, deps);
    expect(await actions.act(request)).toEqual({ ok: true, state: "done" });
    expect(delivery).toHaveBeenCalledWith(`inbox-${tap}`, target, `Re: ${TITLE}\n${reply.text}`);
    expect(send).toHaveBeenCalledOnce();
    expect(await listed()).toEqual([]);
  });

  it("needs the paired phone's signature, never a peer's or an agent's word", async () => {
    const row = await add({ title: TITLE, recommendation: "Merge it.", suggest: reply });
    const body = { id: row.id, ifUpdatedAt: row.updatedAt, tap: randomUUID(), action: reply };
    expect((await call("/v1/owner-inbox/act", "POST", body)).data).toMatchObject({ code: "owner-proof-required" });
    expect((await call("/v1/owner-inbox/act", "POST", body, { "x-phren-origin": "peer" })).status).toBe(403);
    expect((await call("/v1/owner-inbox/act", "POST", { ...body, origin: { pane: "p" } })).status).toBe(403);
    expect(confirmed).toBe(0);
    expect(replies).toEqual([]);
  });

  it("does nothing on a row that changed since the phone read it", async () => {
    const row = await add({ id: ID, title: TITLE, recommendation: "Merge it.", suggest: reply });
    await add({ id: ID, title: "Delete the branch?", recommendation: "Delete it.", suggest: { ...reply, text: "Yes, delete it." } });
    expect((await act(row)).status).toBe(409);
    expect(replies).toEqual([]);
  });

  describe("a command", () => {
    const command = "systemctl --user restart preview";
    const suggest = { kind: "run", label: "Restart", folder: "~/app" };
    const addRun = () => add({ id: ID, title: "Restart the preview", command, recommendation: "Restart it.", suggest });

    it("settles a command even when only the running marker fits in metadata", async () => {
      const row = await addRun();
      const file = path.join(root, "owner-inbox.json"), metaFile = file + ".meta";
      const rows = JSON.parse(await readFile(file, "utf8")), meta = JSON.parse(await readFile(metaFile, "utf8"));
      const entry = { action: { ...reply, text: "界".repeat(1_700) } };
      const bytes = Buffer.byteLength(JSON.stringify({ [ID]: entry })) - 1;
      const count = Math.floor((2 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(meta)) - 300) / bytes);
      for (let i = 0; i < count; i++) {
        const id = randomUUID();
        rows.push({ ...rows[0], id });
        meta[id] = entry;
      }
      await writeFile(file, JSON.stringify(rows));
      await writeFile(metaFile, JSON.stringify(meta));
      actions = new InboxActions(inbox, { reply: async () => false, approve: async () => {},
        run: async () => ({ ok: true, output: "界".repeat(2_000) }) });
      const action = (await listed()).find(item => item.id === row.id)!.action as Json;
      const request = { id: row.id, ifUpdatedAt: row.updatedAt, tap: randomUUID(), action };
      expect((await actions.act(request)).state).toBe("done");
      expect((await stored()).find(item => item.id === row.id)).toMatchObject({ state: "resolved" });
      const saved = (await inbox.claim(row.id, row.updatedAt, request.tap)).acted;
      expect(saved?.state).toBe("done");
      expect(saved?.result?.length).toBeLessThan(2_000);
    });

    it("leaves a revised request actionable when the previous command finishes", async () => {
      actions = newActions(4_000);
      const frames: unknown[] = [];
      actions.subscribe(rows => frames.push(...rows));
      const row = await add({ key: "preview", title: "Restart the preview", command, recommendation: "Restart it.", suggest });
      const pending = act(row);
      await vi.waitFor(() => expect(finish).toBeDefined(), { timeout: 1_000 });
      const next = await add({ key: "preview", title: "Check the preview", command: "git status", recommendation: "Check the changes.",
        suggest: { ...suggest, label: "Check" } });
      expect(next.id).toBe(row.id);
      expect(next.updatedAt).not.toBe(row.updatedAt);
      const finishFirst = finish!;
      finishFirst({ ok: true, output: "Restarted." });
      expect((await pending).data.state).toBe("done");
      expect(frames).toMatchObject([{ actionState: "running" }]);
      const [current] = await listed();
      expect(current).toMatchObject({ id: row.id, state: "open", action: { command: "git status" } });
      expect(current).not.toHaveProperty("actionState");
      const retry = act(next);
      await vi.waitFor(() => expect(finish).not.toBe(finishFirst), { timeout: 1_000 });
      finish!({ ok: true, output: "" });
      expect((await retry).data.state).toBe("done");
      expect(ran).toEqual([`~/app ${command}`, "~/app git status"]);
    });

    it("never runs on an agent's, a peer's or an unpaired phone's call", async () => {
      const row = await addRun(), body = { id: row.id, ifUpdatedAt: row.updatedAt, tap: randomUUID(), confirmed: true, action: (await listed())[0].action };
      const stranger = phone(), raw = JSON.stringify(body);
      for (const headers of [{}, { "x-phren-origin": "peer" }, { "x-phren-owner-confirm": "wait" }, { [OWNER_PROOF_HEADER]: proof(stranger, raw) },
        // A signature for other text, or for closing the row, does not carry over.
        { [OWNER_PROOF_HEADER]: proof(owner, raw.replace("preview", "other")) }, { [OWNER_PROOF_HEADER]: proof(owner, raw, "/v1/owner-inbox/close") }] as Record<string, string>[]) {
        expect((await call("/v1/owner-inbox/act", "POST", body, headers)).status).toBe(403);
      }
      const agent = { ...body, origin: { pane: "p" } };
      expect((await signed("/v1/owner-inbox/act", agent)).status).toBe(403);
      expect(confirmed).toBe(0);
      expect(ran).toEqual([]);
    });

    it("runs only the text, folder and computer that were shown", async () => {
      const row = await addRun(), action = (await listed())[0].action as Json;
      for (const other of [{ ...action, command: `${command} ` }, { ...action, folder: "~" }, { ...action, computer: { id: "computer-2", name: "Test" } }, { ...action, confirm: true }, {}]) {
        expect(await act(row, { action: other })).toMatchObject({ status: 409, data: { code: "action-changed" } });
      }
      expect(ran).toEqual([]);
      expect((await act(row, { action })).data.state).toBe("running");
      expect(ran).toEqual([`~/app ${command}`]);
    });

    it("asks again when the text changed after it was shown, even behind the row's back", async () => {
      const row = await addRun(), action = (await listed())[0].action;
      const file = path.join(root, "owner-inbox.json");
      // The same revision with another command, written straight to the file.
      await writeFile(file, (await readFile(file, "utf8")).replace("restart preview", "restart other"));
      expect(await act(row, { action })).toMatchObject({ status: 409, data: { code: "action-changed" } });
      await add({ id: ID, title: "Restart the preview", command: "systemctl --user stop preview", recommendation: "Stop it.", suggest });
      expect((await act(row, { action })).status).toBe(409);
      expect(ran).toEqual([]);
      expect((await listed())[0].action).toMatchObject({ command: "systemctl --user stop preview" });
    });

    it("gets no button when it reads differently from what runs", async () => {
      await expect(add({ title: "Look", command: "ls \u202etxt", recommendation: "Look.", suggest })).rejects.toThrow(/invisible/);
      expect(await listed()).toEqual([]);
    });
  });

  it("answers an app from before the buttons exactly as it did", async () => {
    await add({ id: ID, title: TITLE, blocks: true, recommendation: "Merge it.", suggest: reply });
    const keys = ["createdAt", "id", "kind", "state", "title", "updatedAt"];
    const compact = (await call("/v1/owner-inbox?local=1&compact=1&issues=1&rules=1", "GET")).data.items[0];
    expect(Object.keys(compact).sort()).toEqual([...keys, "blocks"].sort());
    expect(Object.keys((await call("/v1/owner-inbox?local=1", "GET")).data.items[0]).sort()).toEqual(keys);
    // It closes the row the way it always did.
    const closed = await signed("/v1/owner-inbox/close", { id: ID, ifUpdatedAt: compact.updatedAt, decision: "resolve" });
    expect(Object.keys(closed.data.item).sort()).toEqual([...keys, "inboxComputer", "resolvedAt", "resolution"].sort());
  });

  it("asks once more before what cannot be undone", async () => {
    const row = await add({ title: "Buy the domain?", recommendation: "Buy it.", suggest: { ...reply, confirm: true } });
    expect((await listed())[0].action).toMatchObject({ confirm: true });
    const refused = await act(row);
    expect(refused).toMatchObject({ status: 409, data: { code: "confirm-required" } });
    expect(replies).toEqual([]);
    expect((await act(row, { confirmed: true })).data.state).toBe("done");
  });

  it("sends nothing and drops the row when the agent no longer waits", async () => {
    const row = await add({ title: TITLE, recommendation: "Merge it.", suggest: reply });
    live = false;
    expect(await act(row)).toMatchObject({ status: 409, data: { code: "no-longer-waiting" } });
    expect(await listed()).toEqual([]);
  });

  it("allows what a waiting agent asks, and offers no button once it is answered", async () => {
    sources = [waiting];
    const [row] = await listed() as { id: string; updatedAt: string }[];
    expect(row).toMatchObject({ action: { kind: "approve", label: "Allow", decision: "approve" }, blocking: 1 });
    expect((await act(row)).data.state).toBe("done");
    expect(approved).toEqual(["ask-1"]);
    expect(await listed()).toEqual([]);
    sources = [{ ...waiting, actionId: "ask-2", title: "Run rm -rf build" }];
    expect((await listed())[0].action).toMatchObject({ confirm: true });
    live = false;
    expect((await listed())[0]).not.toHaveProperty("action");
  });

  it("follows a long command on its row and tells the open phones", async () => {
    const row = await add({ title: "Restart the preview", command: "systemctl --user restart preview", recommendation: "Restart it.", suggest: { kind: "run", label: "Restart", folder: "~/app" } });
    expect((await listed())[0].action).toEqual({ kind: "run", label: "Restart", command: "systemctl --user restart preview", folder: "~/app", computer: { id: "computer-1", name: "Test" } });
    const frames: unknown[] = [];
    actions.subscribe(rows => frames.push(...rows));
    expect((await act(row)).data).toEqual({ ok: true, state: "running" });
    expect((await listed())[0]).toMatchObject({ actionState: "running", actionStartedAt: expect.any(String) });
    expect(await act(row)).toMatchObject({ status: 409, data: { code: "already-running" } });
    finish!({ ok: false, output: "Unit preview not found." });
    await vi.waitFor(async () => expect((await listed())[0]).toMatchObject({ actionState: "failed", actionResult: "Unit preview not found." }));
    // A failed one can be tried again.
    await act(row);
    finish!({ ok: true, output: "" });
    await vi.waitFor(async () => expect(await listed()).toEqual([]));
    expect(ran).toEqual(Array(2).fill("~/app systemctl --user restart preview"));
    expect(frames).toMatchObject([{ actionState: "running" }, { actionState: "failed" }, { actionState: "running" }, { actionState: "done" }]);
  });

  it("puts a row back as it was, only for the phone", async () => {
    const row = await add({ title: TITLE, recommendation: "Merge it.", suggest: reply });
    const closed = await inbox.close(row.id, row.updatedAt, "dismiss");
    const body = { id: row.id, ifUpdatedAt: closed.updatedAt };
    expect((await call("/v1/owner-inbox/reopen", "POST", body)).status).toBe(403);
    expect((await signed("/v1/owner-inbox/reopen", { ...body, ifUpdatedAt: row.updatedAt })).status).toBe(409);
    expect((await signed("/v1/owner-inbox/reopen", body)).status).toBe(200);
    expect(await listed()).toEqual([expect.objectContaining({ title: TITLE, action: expect.objectContaining({ label: "Merge" }) })]);
  });

  it("keeps a machine's own notices out", async () => {
    sources = [{ source: "store-sync:main:1", kind: "blocked", title: "2 conflicts in the store" }];
    expect(await listed()).toEqual([]);
    expect((await call("/v1/owner-inbox?local=1&compact=1", "GET")).data.items).toHaveLength(1);
  });
});

describe("what an action may be", () => {
  it("takes an agent's word for a warning, never for harmless", () => {
    for (const command of ["git status", "git log --oneline main", "gh pr view 12 -R example/widgets", "open https://example.com/a?b=1&c=2", "brew services restart redis"]) expect(needsConfirm(command), command).toBe(false);
    for (const command of ["sudo ls", "rm -rf build", "git status; rm x", "git status && rm x", "git status & rm x", "ls $(rm x)", "ls > notes", "git status\nrm x", "gh pr merge 12", "git push --force", "npm publish", "curl example.com", "git diff --output=notes", "git diff --outp notes", "git fetch --upload-pack=x"])
      expect(needsConfirm(command), command).toBe(true);
  });

  it("opens https, and http only on a computer's own address", () => {
    const opens = (url: string) => inboxActionSchema.safeParse({ kind: "open", label: "Open", url }).success;
    for (const url of ["https://example.com/pull/1", "http://127.0.0.1:3000", "http://studio.local/", "http://100.80.1.2/"]) expect(opens(url), url).toBe(true);
    for (const url of ["http://example.com", "http://10.evil.example", "file:///etc/hosts", "javascript:alert(1)", "https://user:pw@example.com"]) expect(opens(url), url).toBe(false);
  });

  it("refuses a row without a recommendation and an action", () => {
    expect(() => requireAction({})).toThrow(/recommend/);
    expect(() => requireAction({ recommendation: "Do it." })).toThrow(/--action/);
    expect(() => requireAction({ recommendation: "Do it.", suggest: { kind: "run", label: "Run" } })).toThrow(/--command/);
    expect(() => requireAction({ recommendation: "Do it.", suggest: { kind: "reply", label: "Yes", text: "Yes." } })).toThrow(/session/);
    expect(withSession({ suggest: { kind: "reply", label: "Yes", text: "Yes." } }, { CLAUDE_CODE_SESSION_ID: SESSION }).suggest).toMatchObject({ session: SESSION });
  });

  it.runIf(process.platform !== "win32")("keeps a successful background launch and reports the remaining process", async () => {
    vi.stubEnv("HOME", state.home);
    vi.stubEnv("SHELL", "/bin/sh");
    try {
      const result = await runCommand("sleep 2 >/dev/null 2>&1 & echo $! > child.pid", state.home, 1_000);
      expect(result).toMatchObject({ ok: true, output: expect.stringContaining("still running") });
      expect(process.kill(Number(await readFile(path.join(state.home, "child.pid"), "utf8")), 0)).toBe(true);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(process.platform === "win32" ? [true] : [true, false])("stops a stubborn command group and reports whether the stop was confirmed (%s)", async confirmed => {
    vi.stubEnv("HOME", state.home);
    vi.stubEnv("SHELL", "/bin/sh");
    const kill = process.kill.bind(process);
    // Still send both signals. Simulate a group that remains visible to every final check.
    const signals = vi.spyOn(process, "kill").mockImplementation((pid, signal) =>
      !confirmed && pid < 0 && signal === 0 ? true : kill(pid, signal));
    try {
      const command = process.platform === "win32" ? `"${process.execPath}" -e "setTimeout(()=>{},5000)"` : "trap '' TERM; echo $$; exec sleep 5";
      const result = await runCommand(command, state.home, 300);
      expect(result.ok).toBe(false);
      expect(result.output).toContain(confirmed ? "Stopped after" : "Could not confirm");
      if (confirmed) expect(result.output).toContain("Could not confirm");
      if (process.platform !== "win32") {
        const pid = Number(result.output.split("\n")[0]);
        expect(pid).toBeGreaterThan(0);
        expect(signals).toHaveBeenCalledWith(-pid, "SIGTERM");
        expect(signals).toHaveBeenCalledWith(-pid, "SIGKILL");
        expect(() => kill(-pid, 0)).toThrow();
      }
    } finally { signals.mockRestore(); vi.unstubAllEnvs(); }
  });

  it.skipIf(process.platform === "win32")("runs a command in its folder and keeps what it said", async () => {
    expect(await runCommand("pwd", state.home)).toMatchObject({ ok: true, output: expect.stringContaining(path.basename(state.home)) });
    expect(await runCommand("echo no; exit 3", state.home)).toMatchObject({ ok: false, output: expect.stringMatching(/no\nExit code 3\.$/) });
    expect(await runCommand("sleep 5", state.home, 50)).toMatchObject({ ok: false });
    expect(await runCommand("pwd", path.join(state.home, "missing"))).toMatchObject({ ok: false });
  });
});
