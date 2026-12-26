import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hookRequest } from "./client.js";
import { dispatchReceipt, dispatchStatus, repointDispatchOrigins, updateReceipt, type Receipt } from "./dispatch.js";
import { DispatchReturns } from "./dispatch-returns.js";
import { launchBriefSchema } from "./launch-brief.js";
import { addHookPeer, hookPeers, migratePeers } from "./peers.js";
import { objects, type Json } from "./protocol.js";

vi.mock("./host-key.js", () => ({ localHostKeyLine: async () => undefined }));
vi.mock("./computer-names.js", () => ({ localNames: () => ["Laptop"] }));

const at = "2026-09-23T12:00:00.000Z";
const now = () => Date.parse(at) + 1000;
const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "codex" as const, session: randomUUID() };
const peer = { name: "Mini", username: "user", address: "build.example", port: 22, server: "default",
  hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8g" };
const base: Receipt = { id: randomUUID(), computer: "Mini", computerId: randomUUID(), project: "demo", harness: "codex",
  label: "Checks", createdAt: at, updatedAt: at, state: "accepted", target, brief: "launch" };
let root: string;
const file = (id: string) => path.join(root, "dispatches", `${id}.json`);
const save = (row: Receipt & { task?: unknown }) => writeFile(file(row.id), JSON.stringify(row));

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "phren-ledger-"));
  vi.stubEnv("PHREN_BRIDGE_HOME", root);
  vi.stubEnv("HOME", root);
  vi.stubEnv("PHREN_PATH", path.join(root, "store"));
  await mkdir(path.join(root, "dispatches"));
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

it("reads v0.3.101 task-bound receipts and briefs and transfers an unrelated conductor", async () => {
  const task = { storeId: "1234abcd", project: "demo", stableId: "deadbeef" };
  const brief = { id: base.id, text: "Run checks" };
  expect(launchBriefSchema.parse({ ...brief, task })).toEqual(brief);
  expect(launchBriefSchema.safeParse({ ...brief, task, extra: true }).success).toBe(false);
  await save({ ...base, task });
  await save({ ...base, id: randomUUID(), task, closedAt: at });
  expect(await dispatchReceipt(base.id)).toEqual(base);
  const commit = vi.fn(async () => {});
  await repointDispatchOrigins({ server: "default", pane: "old" },
    { server: "default", workspace: "w2", tab: "t2", pane: "new", agent: "codex", terminal: "term" }, commit);
  expect(commit).toHaveBeenCalledOnce();
  await new DispatchReturns({ now, peers: async () => [peer], request: async (_, route) => route === "/v1/health"
    ? { computer: { id: base.computerId } } : { workers: [{ state: "done", completed: true, reply: "Passed" }] } }).poll();
  expect(await dispatchReceipt(base.id)).toMatchObject({ returned: { state: "done", reply: "Passed" } });
  expect(JSON.parse(await readFile(file(base.id), "utf8"))).not.toHaveProperty("task");
  await writeFile(file(base.id), JSON.stringify({ ...base, task, extra: true }));
  await expect(dispatchReceipt(base.id)).rejects.toThrow();
});

// hooks.yaml must be mode 0600, and Windows files carry no POSIX mode bits.
it.skipIf(process.platform === "win32")("follows arrival, approval, completion and close through a migrated computer alias", async () => {
  const store = path.join(root, "store"), first = path.join(root, "first");
  await mkdir(store);
  await mkdir(first);
  await addHookPeer({ ...peer, name: "Build" }, first);
  await addHookPeer(peer, root);
  await save({ ...base, state: "uncertain" });
  await migratePeers(store, first);
  await migratePeers(store, root);
  expect(await hookPeers(root)).toMatchObject([{ name: "Build", aliases: ["Mini"] }]);
  let done = false;
  const calls: string[] = [];
  const returns = new DispatchReturns({ now, peers: () => hookPeers(root), isLocal: () => false, request: async (host, route) => {
    calls.push(`${host.name} ${route}`);
    if (route === "/v1/health") return { computer: { id: base.computerId } };
    if (route.startsWith("/v1/dispatch/arrival")) return { arrival: { accepted: { at, target } } };
    if (route === "/v1/dispatch/workers") return { workers: [done ? { state: "done", completed: true, reply: "Passed" }
      : { state: "blocked", approval: { actionId: "ask", tool: "shell" } }] };
    return { ok: true, closed: true };
  } });
  await returns.poll();
  expect(await dispatchReceipt(base.id)).toMatchObject({ state: "accepted", approval: { actionId: "ask" } });
  await returns.answerApproval(base.id, "approve", "ask");
  done = true;
  await returns.poll();
  expect(await returns.take()).toMatchObject([{ state: "done", reply: "Passed" }]);
  expect(calls).toContain("Build /v1/approvals/answer");
  expect(calls).toContain("Build /v1/dispatch/close");
  expect((await dispatchReceipt(base.id))?.closedAt).toBeDefined();
});

it.each([true, false])("shares one deferred health request for 100 receipts per peer (available %s)", async available => {
  await Promise.all(Array.from({ length: 100 }, () => save({ ...base, id: randomUUID() })));
  let probes = 0;
  const returns = new DispatchReturns({ now, peers: async () => [peer], request: async (_, route) => {
    if (route !== "/v1/health") return { workers: [] };
    probes++;
    await new Promise<void>(resolve => setImmediate(resolve));
    if (!available) throw new Error("offline");
    return { computer: { id: base.computerId } };
  } });
  await returns.poll();
  expect(probes).toBe(1);
  await returns.poll();
  expect(probes).toBe(available ? 1 : 2);
});

it("keeps the previous receipt when an update exceeds the byte limit", async () => {
  await save(base);
  await expect(updateReceipt(base.id, value => {
    value.moves = Array.from({ length: 8 }, () => ({ id: randomUUID(), at, handoff: "界".repeat(4000),
      from: { harness: "codex" }, to: { harness: "codex" } }));
    return true;
  })).rejects.toThrow();
  expect(await dispatchReceipt(base.id)).toEqual(base);
});

it("delivers a backlog larger than the HTTP client's limit exactly once across batches", async () => {
  const ids = Array.from({ length: 270 }, () => randomUUID());
  await Promise.all(ids.map(id => save({ ...base, id, returned: {
    state: "done", at, read: false, turn: "1234567890abcdef", reply: "x".repeat(4000),
  } })));
  const closed: string[] = [];
  const returns = new DispatchReturns({ now, isLocal: () => false, peers: async () => [peer],
    close: async receipt => { closed.push(receipt.id); return { closed: true }; } });
  const server = createServer(async (request, response) => {
    request.resume();
    response.end(JSON.stringify({ returns: await returns.take() }));
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening", { signal: AbortSignal.timeout(2_000) });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No test port");
    const take = async () => objects((await hookRequest("/v1/dispatch/returns", {}, { host: "127.0.0.1", port: address.port }, 10_000)).returns);
    const first = await take();
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThan(ids.length);
    expect([...closed].sort()).toEqual(first.map(row => row.id).sort());
    expect((await returns.take(false)).length).toBe(ids.length - first.length);
    const all: Json[] = [...first, ...await take()];
    expect(all.map(row => row.id).sort()).toEqual(ids.sort());
    expect(all.every(row => row.reply === "x".repeat(4000))).toBe(true);
    expect(closed.sort()).toEqual(ids);
    expect(await take()).toEqual([]);
  } finally { server.close(); }
}, 30_000);
