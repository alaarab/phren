import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DispatchService, dispatchStatus, reconcileInterruptedDispatches, updateReceipt } from "./dispatch.js";
import { cleanupIdempotencyLocks, findIdempotencyKey, idempotencyKeyFile, markHookServerProcess, requestIdempotencyCancel, reserveIdempotencyKey, updateIdempotencyPhase, withIdempotencyKeyLock } from "./dispatch-idempotency.js";
import { DispatchReturns } from "./dispatch-returns.js";
import { dispatchClonePaths } from "./dispatch-clone.js";
import { git } from "./projects.js";
import { recordBriefArrival, writeLaunchBrief } from "./launch-brief.js";
import { closeRequestFromArgs, dispatchInputFromArgs } from "./dispatch-command.js";
import { waitForDispatch } from "./dispatch-wait.js";
import { cancelDispatch, closeVerifiedWorker, paneBinding, paneRunsTarget } from "./worker-close.js";
import { acquireLaunchLock, launchLockFile, markSubmitted, processStartTime, releaseLaunchLock, setWorkerProcessScan, workerFilePath } from "./worker-identity.js";
import { hookRequest } from "./client.js";
import { hookPeers, peerRequest } from "./peers.js";
import { setTerminalProvider, type TerminalProvider } from "./terminal.js";
import { atomicInPrivateDir, type Json } from "./protocol.js";
import { legacyReceipt } from "./__fixtures__/dispatch-receipt-v1.js";

// Worker identity reads the process start time with `ps -o lstart`, which Windows lacks.
const noProcessStart = process.platform === "win32";

vi.mock("./peers.js", () => {
  const hookPeers = vi.fn();
  return { hookPeers, peerRequest: vi.fn(), optionalHookPeers: async () => ({ peers: await hookPeers().catch(() => []) }) };
});
vi.mock("./computer-names.js", () => ({ localNames: () => ["Laptop.example.net", "Laptop"] }));
vi.mock("./client.js", () => ({ hookRequest: vi.fn() }));
vi.mock("./housekeeping/safety.js", async original => ({ ...await original<object>(), liveProcessCwds: async () => [] }));
vi.mock("./server-pane-routes.js", async original => ({ ...await original<object>(), allPaneSessions: async () => [] }));

const localID = "30000000-0000-4000-8000-000000000009";
const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "codex", starting: true, startingToken: "a".repeat(64) };
const brief = { computer: "local", project: "phren", harness: "codex", prompt: "A private worker brief", label: "Tests" };
const service = () => new DispatchService(undefined, undefined, 1);

describe("local dispatch", () => {
  let root: string;
  const children: ChildProcess[] = [];
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "phren-dispatch-local-")); vi.stubEnv("PHREN_BRIDGE_HOME", root);
    markHookServerProcess();
    vi.mocked(hookPeers).mockResolvedValue([]);
    vi.mocked(peerRequest).mockResolvedValue({ ok: true });
    vi.mocked(hookRequest).mockImplementation(async route => route === "/v1/dispatch/capacity"
      ? { product: "phren-hook", protocol: 1, computer: { id: localID }, servers: ["default"], working: 0 }
      : route.startsWith("/v1/workspaces/launch") ? { ok: true, target } : { ok: true });
    // A successful scan with no marker: a missing worker file after the
    // submitted grace is gone, independent of the host's real process table.
    setWorkerProcessScan(async () => ({ ok: true }));
  });
  afterEach(async () => {
    for (const child of children) child.kill("SIGKILL");
    children.length = 0;
    setWorkerProcessScan(undefined);
    vi.unstubAllEnvs(); vi.resetAllMocks(); await rm(root, { recursive: true, force: true });
  });

  const liveWorker = async (id: string): Promise<number> => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    children.push(child);
    const pid = child.pid!;
    const start = await processStartTime(pid);
    if (!start) throw new Error("no start time");
    await mkdir(path.dirname(workerFilePath(id)), { recursive: true });
    await writeFile(workerFilePath(id), `${pid} ${start}\n`, { mode: 0o600 });
    return pid;
  };

  const launches = () => vi.mocked(hookRequest).mock.calls.filter(call => call[0].startsWith("/v1/workspaces/launch"));

  it("writes an issue-bound dispatch receipt that a strict older Hook accepts", async () => {
    const session = { server: target.server, workspace: target.workspace, tab: target.tab, pane: target.pane,
      source: "codex", session: "30000000-0000-4000-8000-000000000010" };
    vi.mocked(hookRequest).mockImplementation(async route => route === "/v1/dispatch/capacity"
      ? { product: "phren-hook", protocol: 1, computer: { id: localID }, servers: ["default"], working: 0 }
      : route.startsWith("/v1/workspaces/launch") ? { ok: true, target: session } : { ok: true });
    const issue = { repo: "gitboy.example/example/widgets", number: 42 };
    const result = await service().dispatch({ ...brief, issue });
    expect(result).toMatchObject({ ok: true, state: "accepted", target: session });
    const saved = JSON.parse(await readFile(path.join(root, "dispatches", `${result.id}.json`), "utf8"));
    expect(legacyReceipt.parse(saved)).toMatchObject({ id: result.id, target: session });
    expect(vi.mocked(hookRequest).mock.calls.find(call => call[0] === "/v1/prompt")?.[1]?.text)
      .toContain("PRs against gitboy.example/example/widgets say Closes #42.");
  });

  it("accepts the same multibyte brief from a file and stdin", async () => {
    const text = "界".repeat(32768);
    const file = path.join(root, "multibyte");
    await writeFile(file, text);
    const args = ["local", "demo", "--prompt-file"];
    expect((await dispatchInputFromArgs([...args, file])).prompt).toEqual(text);
    expect((await dispatchInputFromArgs([...args, "-"], Readable.from([text]))).prompt).toEqual(text);
  });

  it("reads the brief from stdin, never argv, and refuses both or an oversized brief", async () => {
    const secret = "SECRET-BRIEF-FROM-STDIN";
    const args = ["local", "demo", "--harness", "claude", "--prompt-file", "-", "--idempotency-key", "gitboy:host:1"];
    const input = await dispatchInputFromArgs(args, Readable.from([secret]));
    expect(input).toMatchObject({ computer: "local", project: "demo", harness: "claude", prompt: secret, label: "gitboy:host:1", idempotencyKey: "gitboy:host:1" });
    expect(args.join(" ")).not.toContain(secret);
    expect((await dispatchInputFromArgs(["local", "demo", "--prompt", "short"])).label).toBe("gitboy agent");
    await expect(dispatchInputFromArgs(["local", "demo", "--prompt", "a", "--prompt-file", "-"], Readable.from(["b"])))
      .rejects.toThrow("exactly one");
    await expect(dispatchInputFromArgs(["local", "demo", "--prompt-file", "-"], Readable.from(["x".repeat(32769)])))
      .rejects.toThrow("too large");
    await writeFile(path.join(root, "oversized-brief"), "x".repeat(40000));
    await expect(dispatchInputFromArgs(["local", "demo", "--prompt-file", path.join(root, "oversized-brief")]))
      .rejects.toThrow("too large");
    let chunks = 0;
    async function* endless() { for (;;) { chunks++; yield "x".repeat(1024); } }
    await expect(dispatchInputFromArgs(["local", "demo", "--prompt-file", "-"], Readable.from(endless())))
      .rejects.toThrow("too large");
    expect(chunks).toBeLessThan(40);
  });

  it("returns the dispatch a key already started, and one concurrent pair starts one agent", async () => {
    const key = "gitboy:gitboy.example.com:session-1";
    const first = await service().dispatch({ ...brief, worktree: true, idempotencyKey: key });
    expect(first).toMatchObject({ existing: false, dispatch: first.id, id: first.id });
    expect((await findIdempotencyKey(key))?.phase).toBe("launched");
    const again = await service().dispatch({ ...brief, worktree: true, idempotencyKey: key });
    expect(again).toMatchObject({ existing: true, dispatch: first.id, id: first.id });
    expect(launches()).toHaveLength(1);

    const other = "gitboy:gitboy.example.com:session-2";
    const [a, b] = await Promise.all([
      service().dispatch({ ...brief, worktree: true, idempotencyKey: other }),
      service().dispatch({ ...brief, worktree: true, idempotencyKey: other }),
    ]);
    expect(a.id).toBe(b.id);
    expect([a.existing, b.existing].sort()).toEqual([false, true]);
    expect(launches()).toHaveLength(2);
  });

  it("survives a reload of the store and names the worktree branch", async () => {
    const key = "gitboy:gitboy.example.com:session-3";
    const first = await service().dispatch({ ...brief, idempotencyKey: key, worktree: true });
    expect(first).toMatchObject({ existing: false, branch: "agent/gitboy-gitboy.example.com-session-3" });
    expect(launches()[0][1]).toMatchObject({ worktree: { branch: "agent/gitboy-gitboy.example.com-session-3" } });

    const reloaded = await service().dispatch({ ...brief, worktree: true, idempotencyKey: key });
    expect(reloaded).toMatchObject({ existing: true, id: first.id });
    expect(launches()).toHaveLength(1);

    const named = await service().dispatch({ ...brief, idempotencyKey: "gitboy:gitboy.example.com:session-4", worktree: true, branch: "agent/42-1a2b3c4d" });
    expect(named.branch).toBe("agent/42-1a2b3c4d");
    expect(launches()[1][1]).toMatchObject({ worktree: { branch: "agent/42-1a2b3c4d" } });
  });

  it("refuses a keyed dispatch without a managed worktree clone", async () => {
    await expect(service().dispatch({ ...brief, idempotencyKey: "gitboy:host:no-clone" }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining("requires --worktree") });
    expect(launches()).toHaveLength(0);
  });

  it("refuses full-access, non-supervised modes and non-claude/codex harnesses for a keyed dispatch", async () => {
    await expect(service().dispatch({ ...brief, worktree: true, idempotencyKey: "gitboy:host:full", permissionMode: "full-access" }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining("full-access") });
    await expect(service().dispatch({ ...brief, harness: "claude", worktree: true, idempotencyKey: "gitboy:host:auto", permissionMode: "auto" }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining("supervised") });
    await expect(service().dispatch({ ...brief, harness: "copilot", worktree: true, idempotencyKey: "gitboy:host:copilot", permissionMode: "auto" }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining("claude or codex") });
    expect(launches()).toHaveLength(0);
    const placed = await service().dispatch({ ...brief, harness: "codex", worktree: true, idempotencyKey: "gitboy:host:supervised" });
    expect(placed).toMatchObject({ permissionMode: "supervised" });
    expect(launches().at(-1)?.[1]).toMatchObject({ permissionMode: "supervised" });
  });

  it("publishes one reservation under concurrent owners and never reclaims an unreadable one", async () => {
    const key = "gitboy:host:race";
    const [a, b] = await Promise.all([
      reserveIdempotencyKey(key, randomUUID(), randomUUID()),
      reserveIdempotencyKey(key, randomUUID(), randomUUID()),
    ]);
    expect([a.reserved, b.reserved].sort()).toEqual([false, true]);
    const record = await findIdempotencyKey(key);
    expect(record).toBeDefined();
    const names = await readdir(path.dirname(idempotencyKeyFile(key)));
    expect(names.some(name => name.endsWith(".lock") || name.includes(".lock.reclaim-"))).toBe(false);
    expect(await updateIdempotencyPhase(key, randomUUID(), "failed")).toBe(false);

    const corrupt = "gitboy:host:corrupt";
    await reserveIdempotencyKey(corrupt, randomUUID(), randomUUID());
    await writeFile(idempotencyKeyFile(corrupt), "");
    await expect(reserveIdempotencyKey(corrupt, randomUUID(), randomUUID()))
      .rejects.toMatchObject({ status: 503, message: expect.stringContaining("unreadable") });
  });

  it("serializes withIdempotencyKeyLock operations for the same key", async () => {
    const key = "gitboy:host:mutex";
    await reserveIdempotencyKey(key, randomUUID(), randomUUID());
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = withIdempotencyKeyLock(key, async () => {
      order.push("first-start");
      await gate;
      order.push("first-end");
    });
    const second = withIdempotencyKeyLock(key, async () => { order.push("second"); });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(order).toEqual(["first-start"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-start", "first-end", "second"]);
  });

  it("cleans leftover lock and reclaim files on Hook start", async () => {
    const key = "gitboy:host:leftover";
    await reserveIdempotencyKey(key, randomUUID(), randomUUID());
    const file = idempotencyKeyFile(key);
    const hash = path.basename(file, ".json");
    const dir = path.dirname(file);
    await writeFile(path.join(dir, `${hash}.lock`), "old");
    await writeFile(path.join(dir, `${hash}.lock.reclaim-old`), "old");
    await cleanupIdempotencyLocks();
    expect(await readFile(path.join(dir, `${hash}.lock`), "utf8").catch(() => "")).toBe("");
    expect(await readFile(path.join(dir, `${hash}.lock.reclaim-old`), "utf8").catch(() => "")).toBe("");
  });

  it.skipIf(noProcessStart)("publishes no interrupted-launch failure while a live launch lock is held", async () => {
    const key = "gitboy:host:live-lock-6m";
    const id = randomUUID();
    await reserveIdempotencyKey(key, id, randomUUID(), { project: "phren", harness: "codex", label: "Live", computer: "local" }, Date.now() - 6 * 60_000);
    const lock = await acquireLaunchLock(id);
    try {
      await reconcileInterruptedDispatches();
      expect((await dispatchStatus()).find(row => row.id === id)).toBeUndefined();
    } finally { await releaseLaunchLock(lock); }
    await reconcileInterruptedDispatches();
    expect((await dispatchStatus()).find(row => row.id === id)).toMatchObject({ state: "failed", error: "launch interrupted" });
  });

  it("recovers a launched key interrupted during brief confirmation without relaunching", async () => {
    const key = "worker:interrupted", id = randomUUID(), owner = randomUUID(), at = new Date().toISOString();
    await reserveIdempotencyKey(key, id, owner);
    await updateIdempotencyPhase(key, owner, "launched");
    await atomicInPrivateDir(path.join(root, "dispatches", `${id}.json`), {
      id, idempotencyKey: key, computer: "local", project: "phren", harness: "codex", label: "Tests",
      target, state: "sending", brief: "launch", createdAt: at, updatedAt: at,
    });
    const session = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "codex" as const, session: randomUUID() };
    await writeLaunchBrief({ id, text: brief.prompt });
    await recordBriefArrival(id, "UserPromptSubmit", session);
    await reconcileInterruptedDispatches();
    const returns = new DispatchReturns({ localWorkers: async () => ({
      workers: [{ state: "done", session: session.session, completed: true, reply: "Checks passed." }],
    }) });
    await returns.poll();
    expect(await dispatchStatus()).toMatchObject([{ id, state: "accepted", target: session,
      returned: { state: "done", reply: "Checks passed." } }]);
    expect((await findIdempotencyKey(key))?.phase).toBe("launched");
    expect(hookRequest).not.toHaveBeenCalled();
  });

  it("turns a stale reservation into a failed interrupted launch and never relaunches", async () => {
    const key = "gitboy:host:interrupted";
    const id = randomUUID();
    await reserveIdempotencyKey(key, id, randomUUID(), { project: "phren", harness: "codex", label: "Interrupted", computer: "local" },
      Date.now() - 6 * 60_000);
    await reconcileInterruptedDispatches();
    expect((await dispatchStatus()).find(row => row.id === id)).toMatchObject({
      state: "failed", error: "launch interrupted", returned: { state: "failed", error: "launch interrupted" },
    });
    expect(await service().dispatch({ ...brief, worktree: true, idempotencyKey: key }))
      .toMatchObject({ existing: true, id, state: "failed", error: "launch interrupted" });
    expect(launches()).toHaveLength(0);
  });

  it("recovers an interrupted launch from its arrival record", async () => {
    const key = "gitboy:host:arrived";
    const id = randomUUID();
    await reserveIdempotencyKey(key, id, randomUUID(), { project: "phren", harness: "codex", label: "Arrived", computer: "local" },
      Date.now() - 6 * 60_000);
    // A SessionStart arrival always names the agent's session.
    const arrived = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "codex", session: "019a0000-0000-7000-8000-000000000001", starting: true, startingToken: "b".repeat(64) };
    await writeLaunchBrief({ id, text: "brief" });
    await recordBriefArrival(id, "SessionStart", arrived);
    await reconcileInterruptedDispatches();
    // Recovered by its session, so the target drops the starting-token fields.
    const { starting: _starting, startingToken: _token, ...identified } = arrived;
    const recovered = (await dispatchStatus()).find(row => row.id === id);
    expect(recovered).toMatchObject({ state: "accepted", target: identified });
    expect(recovered?.target).not.toHaveProperty("startingToken");
    expect((await findIdempotencyKey(key))?.phase).toBe("launched");
  });

  it("persists a cancel before the first receipt and never launches", async () => {
    const key = "gitboy:host:pre-receipt";
    const id = randomUUID();
    await reserveIdempotencyKey(key, id, randomUUID(), { project: "phren", harness: "codex", label: "Pre", computer: "local" });
    expect(await cancelDispatch({ idempotencyKey: key })).toMatchObject({ dispatch: id, closed: false });
    expect((await dispatchStatus()).find(row => row.id === id)).toMatchObject({
      state: "failed", error: "cancelled", returned: { state: "failed", error: "cancelled" },
    });
    expect(await service().dispatch({ ...brief, worktree: true, idempotencyKey: key })).toMatchObject({ existing: true, id, state: "failed", error: "cancelled" });
    expect(launches()).toHaveLength(0);
  });

  it("retains a failed clone, removes its secrets, and deletes it after retention", async () => {
    const key = "gitboy:host:retain";
    const placed = await service().dispatch({ ...brief, idempotencyKey: key, worktree: true });
    const paths = dispatchClonePaths(placed.id);
    await mkdir(paths.cloneDir, { recursive: true });
    await git(paths.cloneDir, "init", "-q");
    await writeFile(paths.gitConfigFile, "managed config\n");
    await writeFile(paths.agentTokenFile, "token\n");
    await updateReceipt(placed.id, value => {
      value.returned = { state: "failed", at: new Date().toISOString(), error: "boom", read: false };
      value.submittedAt = new Date(Date.now() - 130_000).toISOString();
      return true;
    });
    await markSubmitted(placed.id, new Date(Date.now() - 130_000));
    const returns = new DispatchReturns({ now: () => Date.now(), request: async () => ({}), peers: async () => [],
      isLocal: () => true, localWorkers: async () => ({ workers: [] }) });
    const restore = setTerminalProvider({ snapshot: async () => ({ panes: [] }) } as unknown as TerminalProvider);
    try {
      await returns.cleanup();
      expect(await stat(paths.cloneDir).then(() => true, () => false)).toBe(true);
      expect(await stat(paths.gitConfigFile).catch(() => undefined)).toBeUndefined();
      expect(await stat(paths.agentTokenFile).catch(() => undefined)).toBeUndefined();
      expect((await dispatchStatus()).find(row => row.id === placed.id)?.retainedUntil).toEqual(expect.any(String));
      await updateReceipt(placed.id, value => { value.retainedUntil = new Date(Date.now() - 1_000).toISOString(); return true; });
      await reconcileInterruptedDispatches();
      expect(await stat(paths.cloneDir).catch(() => undefined)).toBeUndefined();
    } finally { restore(); }
  });

  it.skipIf(noProcessStart)("keeps a failed clone and token while its pane still runs, even after retention", async () => {
    const placed = await service().dispatch({ ...brief, idempotencyKey: "gitboy:host:failed-alive", worktree: true });
    const paths = dispatchClonePaths(placed.id);
    await mkdir(path.join(paths.cloneDir, ".git"), { recursive: true });
    await writeFile(paths.gitConfigFile, "managed config\n");
    await writeFile(paths.agentTokenFile, "token\n");
    await liveWorker(placed.id);
    await updateReceipt(placed.id, value => {
      value.returned = { state: "failed", at: new Date().toISOString(), error: "usage limit", read: false };
      value.endedAt = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
      value.retainedUntil = new Date(Date.now() - 1_000).toISOString();
      return true;
    });
    const restore = setTerminalProvider({ snapshot: async () => ({ panes: [{ pane_id: target.pane,
      workspace_id: target.workspace, tab_id: target.tab, agent: target.source }] }) } as unknown as TerminalProvider);
    try {
      await reconcileInterruptedDispatches();
      expect(await stat(paths.cloneDir).then(() => true, () => false)).toBe(true);
      expect(await stat(paths.agentTokenFile).then(() => true, () => false)).toBe(true);
      expect((await dispatchStatus()).find(row => row.id === placed.id)?.endedAt).toBeUndefined();
    } finally { restore(); }
  });

  it("deletes a failed clone after retention once its pane is confirmed gone", async () => {
    const placed = await service().dispatch({ ...brief, idempotencyKey: "gitboy:host:failed-gone", worktree: true });
    const paths = dispatchClonePaths(placed.id);
    await mkdir(paths.cloneDir, { recursive: true });
    await git(paths.cloneDir, "init", "-q");
    await writeFile(paths.gitConfigFile, "managed config\n");
    await writeFile(paths.agentTokenFile, "token\n");
    await updateReceipt(placed.id, value => {
      value.returned = { state: "failed", at: new Date().toISOString(), error: "usage limit", read: false };
      value.submittedAt = new Date(Date.now() - 130_000).toISOString();
      value.endedAt = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
      value.retainedUntil = new Date(Date.now() - 1_000).toISOString();
      return true;
    });
    await markSubmitted(placed.id, new Date(Date.now() - 130_000));
    const restore = setTerminalProvider({ snapshot: async () => ({ panes: [] }) } as unknown as TerminalProvider);
    try {
      await reconcileInterruptedDispatches();
      expect(await stat(paths.cloneDir).catch(() => undefined)).toBeUndefined();
      expect(await stat(paths.agentTokenFile).catch(() => undefined)).toBeUndefined();
    } finally { restore(); }
  });

  it("never touches a peer dispatch's files when cleaning up", async () => {
    const id = randomUUID();
    const paths = dispatchClonePaths(id);
    await mkdir(path.join(paths.cloneDir, ".git"), { recursive: true });
    await writeFile(paths.gitConfigFile, "config\n");
    await writeFile(paths.agentTokenFile, "token\n");
    const at = new Date().toISOString();
    await atomicInPrivateDir(path.join(root, "dispatches", `${id}.json`), {
      id, computer: "Peer", project: "phren", harness: "codex", label: "peer", state: "accepted",
      createdAt: at, updatedAt: at, returned: { state: "failed", at, error: "boom", read: false },
      cloneDir: paths.cloneDir, gitConfigFile: paths.gitConfigFile, agentTokenFile: paths.agentTokenFile,
    });
    const returns = new DispatchReturns({ now: () => Date.now(), request: async () => ({}), peers: async () => [],
      isLocal: () => false, localWorkers: async () => ({ workers: [] }) });
    await returns.cleanup();
    expect(await stat(paths.cloneDir).then(() => true, () => false)).toBe(true);
    expect(await stat(paths.gitConfigFile).then(() => true, () => false)).toBe(true);
    expect(await stat(paths.agentTokenFile).then(() => true, () => false)).toBe(true);
  });

  it("takes one terminal snapshot per cleanup pass, however many ended workers it checks", async () => {
    // 71 ended local workers with a snapshot each made every dispatch_returns take ~8 s on the Mini.
    const long = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
    const ids: string[] = [];
    for (let index = 0; index < 5; index++) {
      const placed = await service().dispatch({ ...brief, label: `ended-${index}` });
      ids.push(placed.id);
      await updateReceipt(placed.id, value => {
        value.target = { ...value.target!, pane: `p${index}` };
        value.returned = { state: "gone", at: new Date().toISOString(), read: true };
        value.endedAt = long;
        value.retainedUntil = new Date(Date.now() - 1_000).toISOString();
        return true;
      });
    }
    // One of them still runs: its retention clock is cleared, as before.
    let snapshots = 0;
    const restore = setTerminalProvider({ snapshot: async () => { snapshots++;
      return { panes: [{ pane_id: "p2", workspace_id: target.workspace, tab_id: target.tab, agent: target.source }] }; } } as unknown as TerminalProvider);
    try {
      const returns = new DispatchReturns({ now: () => Date.now(), request: async () => ({}), peers: async () => [], isLocal: () => true });
      await returns.cleanup();
      expect(snapshots).toBe(1);
      const rows = await dispatchStatus();
      expect(rows.filter(row => ids.includes(row.id) && row.endedAt).map(row => row.label).sort()).toEqual(["ended-0", "ended-1", "ended-3", "ended-4"]);
      await returns.cleanup();
      // Each pass looks again: a pass never reuses an earlier pass's snapshot.
      expect(snapshots).toBe(2);
    } finally { restore(); }
  });

  it.skipIf(noProcessStart)("does not delete a done clone while its worker is still bound", async () => {
    const placed = await service().dispatch({ ...brief, idempotencyKey: "gitboy:host:live-done", worktree: true });
    const paths = dispatchClonePaths(placed.id);
    await mkdir(path.join(paths.cloneDir, ".git"), { recursive: true });
    await writeFile(paths.gitConfigFile, "config\n");
    await writeFile(paths.agentTokenFile, "token\n");
    await liveWorker(placed.id);
    await updateReceipt(placed.id, value => {
      value.returned = { state: "done", at: new Date().toISOString(), reply: "ok", read: true };
      value.retainedUntil = new Date(Date.now() - 1_000).toISOString();
      return true;
    });
    const restore = setTerminalProvider({
      snapshot: async () => ({ panes: [{ pane_id: target.pane, workspace_id: target.workspace, tab_id: target.tab,
        terminal_id: "term-1", agent: target.source, agent_status: "idle", startingToken: target.startingToken }] }),
    } as unknown as TerminalProvider);
    try {
      await reconcileInterruptedDispatches();
      expect(await stat(paths.cloneDir).then(() => true, () => false)).toBe(true);
    } finally { restore(); }
  });

  it("transfers a cancel that lands before first-receipt creation", async () => {
    const key = "gitboy:host:between";
    vi.mocked(hookRequest).mockImplementation(async route => {
      if (route === "/v1/dispatch/capacity") {
        await requestIdempotencyCancel(key);
        return { product: "phren-hook", protocol: 1, computer: { id: localID }, servers: ["default"], working: 0 };
      }
      if (route.startsWith("/v1/workspaces/launch")) return { ok: true, target };
      return { ok: true };
    });
    const result = await service().dispatch({ ...brief, worktree: true, idempotencyKey: key });
    expect(result).toMatchObject({ state: "failed", error: "cancelled" });
    expect(launches()).toHaveLength(0);
  });

  it.skipIf(noProcessStart)("closes a running dispatch once and its wait ends cancelled", async () => {
    const placed = await service().dispatch({ ...brief, worktree: true, idempotencyKey: "gitboy:host:close" });
    await liveWorker(placed.id);
    let panes = [{ pane_id: target.pane, workspace_id: target.workspace, tab_id: target.tab,
      terminal_id: "term-1", agent: target.source, agent_status: "working", startingToken: target.startingToken }];
    const closePane = vi.fn(async () => { panes = []; });
    const restore = setTerminalProvider({
      snapshot: async () => ({ panes }),
      processes: async () => ({ shellPid: 777, foregroundPids: [777] }),
      closePane,
    } as unknown as TerminalProvider);
    try {
      expect(await cancelDispatch({ dispatch: placed.id })).toMatchObject({ dispatch: placed.id, closed: true });
      expect(await cancelDispatch({ dispatch: placed.id })).toMatchObject({ dispatch: placed.id, closed: false });
      expect(closePane).toHaveBeenCalledTimes(1);
    } finally { restore(); }

    const lines: Json[] = [];
    const code = await waitForDispatch(placed.id, { intervalMs: 1, jitter: false, out: line => lines.push(line),
      request: async (route, data) => {
        if (route === `/v1/dispatch?id=${placed.id}`) return { dispatches: await dispatchStatus() };
        if (route.startsWith("/v1/dispatch/returns")) return { returns: [] };
        return { ok: true, ...(data ?? {}) };
      } });
    expect(code).toBe(1);
    expect(lines.at(-1)).toMatchObject({ dispatch: placed.id, state: "failed", final: true, error: "cancelled" });
  });

  it.skipIf(noProcessStart)("closes by idempotency key, refuses both forms, and an unknown key closes nothing", async () => {
    const key = "gitboy:host:close-key";
    const placed = await service().dispatch({ ...brief, worktree: true, idempotencyKey: key });
    await liveWorker(placed.id);
    let panes = [{ pane_id: target.pane, workspace_id: target.workspace, tab_id: target.tab,
      terminal_id: "term-1", agent: target.source, agent_status: "working", startingToken: target.startingToken }];
    const closePane = vi.fn(async () => { panes = []; });
    const restore = setTerminalProvider({
      snapshot: async () => ({ panes }),
      processes: async () => ({ shellPid: 777, foregroundPids: [777] }),
      closePane,
    } as unknown as TerminalProvider);
    try {
      expect(await cancelDispatch({ idempotencyKey: key })).toMatchObject({ dispatch: placed.id, closed: true });
      expect(await cancelDispatch({ idempotencyKey: "gitboy:host:missing" })).toEqual({ ok: true, closed: false });
      await expect(cancelDispatch({ dispatch: placed.id, idempotencyKey: key } as never)).rejects.toThrow();
      expect(closeRequestFromArgs(["--idempotency-key", key])).toEqual({ idempotencyKey: key });
      expect(closeRequestFromArgs([placed.id])).toEqual({ dispatch: placed.id });
      expect(() => closeRequestFromArgs([placed.id, "--idempotency-key", key])).toThrow();
      expect(closePane).toHaveBeenCalledTimes(1);
    } finally { restore(); }
  });

  it.skipIf(noProcessStart)("keeps a cancel pending while a live launch lock is held, and ignores a stale one", async () => {
    const placed = await service().dispatch({ ...brief, worktree: true, idempotencyKey: "gitboy:host:pending" });
    await updateReceipt(placed.id, value => { value.submittedAt = new Date(Date.now() - 130_000).toISOString(); return true; });
    await markSubmitted(placed.id, new Date(Date.now() - 130_000));
    const lock = await acquireLaunchLock(placed.id);
    try {
      expect(await cancelDispatch({ dispatch: placed.id })).toMatchObject({ dispatch: placed.id, closed: false, pending: true });
    } finally { await releaseLaunchLock(lock); }
    // The launch is over and wrote no worker identity: no worker is running.
    expect(await cancelDispatch({ dispatch: placed.id })).toMatchObject({ dispatch: placed.id, closed: false, gone: true });
    // Closing it again is idempotent.
    expect(await cancelDispatch({ dispatch: placed.id })).toMatchObject({ dispatch: placed.id, closed: false });
    // A stale lock (its owner process is gone) on a fresh dispatch is ignored.
    const second = await service().dispatch({ ...brief, worktree: true, idempotencyKey: "gitboy:host:stale-lock" });
    await updateReceipt(second.id, value => { value.submittedAt = new Date(Date.now() - 130_000).toISOString(); return true; });
    await markSubmitted(second.id, new Date(Date.now() - 130_000));
    await writeFile(launchLockFile(second.id), JSON.stringify({ pid: 999999, start: "gone", nonce: "stale" }), { mode: 0o600 });
    expect(await cancelDispatch({ dispatch: second.id })).toMatchObject({ dispatch: second.id, closed: false, gone: true });
  });

  it("finalizes a vanished worker without closing a pane", async () => {
    const placed = await service().dispatch({ ...brief, worktree: true, idempotencyKey: "gitboy:host:gone" });
    await updateReceipt(placed.id, value => { value.submittedAt = new Date(Date.now() - 130_000).toISOString(); return true; });
    await markSubmitted(placed.id, new Date(Date.now() - 130_000));
    const closePane = vi.fn(async () => undefined);
    const restore = setTerminalProvider({ snapshot: async () => ({ panes: [] }), closePane } as unknown as TerminalProvider);
    try {
      expect(await cancelDispatch({ dispatch: placed.id })).toMatchObject({ dispatch: placed.id, closed: false, gone: true });
      expect(closePane).not.toHaveBeenCalled();
      expect((await dispatchStatus()).find(row => row.id === placed.id)).toMatchObject({
        closedAt: expect.any(String), returned: { state: "failed", error: "cancelled" },
      });
    } finally { restore(); }
  });

  it("does not treat a replacement session or missing evidence as the recorded worker", () => {
    const recorded = { ...target, session: "s-recorded" };
    expect(paneRunsTarget(recorded as never, { agent: "codex" }, { sessionId: "s-other" })).toBe(false);
    expect(paneRunsTarget(recorded as never, { agent: "codex" }, { sessionId: "s-recorded" })).toBe(true);
    expect(paneBinding(target as never, { agent: "codex" }, {})).toBe("unknown");
  });

  it("keeps secrets when the worker identity is unknown", async () => {
    const placed = await service().dispatch({ ...brief, worktree: true, idempotencyKey: "gitboy:host:unknown" });
    const paths = dispatchClonePaths(placed.id);
    await mkdir(path.join(paths.cloneDir, ".git"), { recursive: true });
    await writeFile(paths.agentTokenFile, "token\n");
    await writeFile(workerFilePath(placed.id), "not a pid\n", { mode: 0o600 });
    expect(await cancelDispatch({ dispatch: placed.id })).toMatchObject({ dispatch: placed.id, closed: false, pending: true });
    expect(await stat(paths.agentTokenFile).then(() => true, () => false)).toBe(true);
    expect((await dispatchStatus()).find(row => row.id === placed.id)).toMatchObject({ cancelRequestedAt: expect.any(String) });
    expect((await dispatchStatus()).find(row => row.id === placed.id)?.closedAt).toBeUndefined();
  });

  it("records cancelRequestedAt during placement instead of reporting gone", async () => {
    const placed = await service().dispatch({ ...brief, worktree: true, idempotencyKey: "gitboy:host:placing" });
    const file = path.join(root, "dispatches", `${placed.id}.json`);
    const receipt = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...receipt, state: "launching" }));
    expect(await cancelDispatch({ dispatch: placed.id })).toMatchObject({ dispatch: placed.id, closed: false, pending: true });
    expect(JSON.parse(await readFile(file, "utf8")).cancelRequestedAt).toEqual(expect.any(String));
  });

  it.skipIf(noProcessStart)("lets the launcher close a pane cancelled during placement", async () => {
    let panes = [{ pane_id: target.pane, workspace_id: target.workspace, tab_id: target.tab,
      terminal_id: "term-1", agent: target.source, agent_status: "working", startingToken: target.startingToken }];
    const closePane = vi.fn(async () => { panes = []; });
    const restore = setTerminalProvider({ snapshot: async () => ({ panes }),
      processes: async () => ({ shellPid: 777, foregroundPids: [777] }), closePane } as unknown as TerminalProvider);
    vi.mocked(hookRequest).mockImplementation(async (route, data) => {
      if (route === "/v1/dispatch/capacity") return { product: "phren-hook", protocol: 1, computer: { id: localID }, servers: ["default"], working: 0 };
      if (route.startsWith("/v1/workspaces/launch")) {
        const id = String((data?.brief as Json).id);
        await liveWorker(id);
        const file = path.join(root, "dispatches", `${id}.json`);
        const receipt = JSON.parse(await readFile(file, "utf8"));
        await writeFile(file, JSON.stringify({ ...receipt, cancelRequestedAt: new Date().toISOString() }));
        return { ok: true, target };
      }
      return { ok: true };
    });
    try {
      const result = await service().dispatch({ ...brief, worktree: true, idempotencyKey: "gitboy:host:launcher-cancel" });
      expect(result).toMatchObject({ state: "failed", error: "cancelled" });
      expect(closePane).toHaveBeenCalled();
      expect((await findIdempotencyKey("gitboy:host:launcher-cancel"))?.phase).toBe("failed");
    } finally { restore(); }
  });

  it.skipIf(noProcessStart)("keeps a keyed lost-reply launch pending under its lock, then terminates by worker identity", async () => {
    const id = randomUUID();
    const base = { id, computer: "local", project: "phren", harness: "codex", label: "Lost reply", idempotencyKey: `gitboy:host:${id}`,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), state: "uncertain", launchServer: "default" } as unknown as Parameters<typeof closeVerifiedWorker>[0];
    const lock = await acquireLaunchLock(id);
    try {
      // The launch handler still holds the lock: a worker may be starting.
      expect(await closeVerifiedWorker(base)).toMatchObject({ dispatch: id, closed: false, pending: true });
    } finally { await releaseLaunchLock(lock); }

    // A fresh module state still finds the live worker through its file.
    await liveWorker(id);
    const closePane = vi.fn(async () => undefined);
    const restore = setTerminalProvider({ snapshot: async () => ({ panes: [{ pane_id: "p9", workspace_id: "w9", tab_id: "t9", agent: "codex" }] }),
      processes: async () => ({ shellPid: 777, foregroundPids: [777] }), closePane } as unknown as TerminalProvider);
    try {
      expect(await closeVerifiedWorker(base)).toMatchObject({ closed: true });
      // No recorded target: the worker is terminated, but no pane is touched.
      expect(closePane).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  const ambiguousReceipt = async (key: string, outcome: "ambiguous" | "not-started" = "ambiguous") => {
    const id = randomUUID();
    const paths = dispatchClonePaths(id);
    await mkdir(path.join(paths.cloneDir, ".git"), { recursive: true });
    await writeFile(paths.gitConfigFile, "managed config\n");
    await writeFile(paths.agentTokenFile, "token\n");
    const at = new Date().toISOString();
    const startingToken = "c".repeat(64);
    await reserveIdempotencyKey(key, id, randomUUID(), { project: "phren", harness: "codex", label: "Ambiguous",
      computer: "local", startingToken, cloneDir: paths.cloneDir, gitConfigFile: paths.gitConfigFile, agentTokenFile: paths.agentTokenFile });
    await atomicInPrivateDir(path.join(root, "dispatches", `${id}.json`), {
      id, computer: "local", project: "phren", harness: "codex", label: "Ambiguous", idempotencyKey: key,
      createdAt: at, updatedAt: at, state: "uncertain", launchOutcome: outcome, launchServer: "default", startingToken,
      returned: { state: "failed", at, error: "504", read: false },
      cloneDir: paths.cloneDir, gitConfigFile: paths.gitConfigFile, agentTokenFile: paths.agentTokenFile,
    });
    return { id, paths, startingToken };
  };

  it("records a starting token before the launch request", async () => {
    const placed = await service().dispatch({ ...brief, worktree: true, idempotencyKey: "gitboy:host:starting-token" });
    const body = launches()[0][1] as Json;
    expect(body.startingToken).toMatch(/^[a-f0-9]{64}$/);
    expect((await dispatchStatus()).find(row => row.id === placed.id)?.startingToken).toBe(body.startingToken);
  });

  it.skipIf(noProcessStart)("reconcile keeps secrets while a keyed worker is alive and removes them once it is gone", async () => {
    const { id, paths } = await ambiguousReceipt("gitboy:host:reconcile-alive");
    await liveWorker(id);
    await reconcileInterruptedDispatches();
    expect(await stat(paths.agentTokenFile).then(() => true, () => false)).toBe(true);
    const child = children[children.length - 1];
    child.kill("SIGKILL");
    await new Promise<void>(resolve => child.once("exit", () => resolve()));
    await reconcileInterruptedDispatches();
    expect(await stat(paths.agentTokenFile).catch(() => undefined)).toBeUndefined();
    expect((await dispatchStatus()).find(row => row.id === id)?.endedAt).toEqual(expect.any(String));
  });

  it("never signals a reused PID and never closes its pane", async () => {
    const placed = await service().dispatch({ ...brief, worktree: true, idempotencyKey: "gitboy:host:reused" });
    // The worker file names this test process, but with another start time.
    await writeFile(workerFilePath(placed.id), `${process.pid} Thu Jan  1 00:00:00 1970\n`, { mode: 0o600 });
    const closePane = vi.fn(async () => undefined);
    const restore = setTerminalProvider({
      snapshot: async () => ({ panes: [{ pane_id: target.pane, workspace_id: target.workspace, tab_id: target.tab, agent: target.source }] }),
      processes: async () => ({ shellPid: 777, foregroundPids: [process.pid] }),
      closePane,
    } as unknown as TerminalProvider);
    try {
      expect(await cancelDispatch({ dispatch: placed.id })).toMatchObject({ dispatch: placed.id, closed: false, gone: true });
      expect(closePane).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  it.skipIf(noProcessStart)("does not kill a replacement process in the same pane", async () => {
    const placed = await service().dispatch({ ...brief, worktree: true, idempotencyKey: "gitboy:host:replacement" });
    await liveWorker(placed.id);
    await markSubmitted(placed.id, new Date(Date.now() - 130_000));
    const closePane = vi.fn(async () => undefined);
    const restore = setTerminalProvider({
      snapshot: async () => ({ panes: [{ pane_id: target.pane, workspace_id: target.workspace, tab_id: target.tab, agent: target.source }] }),
      processes: async () => ({ shellPid: 777, foregroundPids: [process.pid] }),
      closePane,
    } as unknown as TerminalProvider);
    try {
      expect(await cancelDispatch({ dispatch: placed.id })).toMatchObject({ dispatch: placed.id, closed: true });
      expect(closePane).not.toHaveBeenCalled();
      expect(await (await import("./worker-identity.js")).workerAlive(placed.id)).toBe("gone");
    } finally { restore(); }
  });

  it.skipIf(noProcessStart)("finds a live worker through its durable file after a simulated Hook restart", async () => {
    const placed = await service().dispatch({ ...brief, worktree: true, idempotencyKey: "gitboy:host:restart" });
    await liveWorker(placed.id);
    await markSubmitted(placed.id, new Date(Date.now() - 130_000));
    vi.resetModules();
    const fresh = await import("./worker-close.js");
    const identity = await import("./worker-identity.js");
    identity.setWorkerProcessScan(async () => ({ ok: true }));
    const terminal = await import("./terminal.js");
    const dispatch = await import("./dispatch.js");
    terminal.setTerminalProvider({ snapshot: async () => ({ panes: [] }), processes: async () => ({ foregroundPids: [] }),
      closePane: vi.fn() } as unknown as TerminalProvider);
    const receipt = (await dispatch.dispatchStatus()).find(row => row.id === placed.id)!;
    expect(await identity.workerAlive(placed.id)).toBe("alive");
    expect(await fresh.closeVerifiedWorker(receipt)).toMatchObject({ dispatch: placed.id, closed: true });
    expect(await identity.workerAlive(placed.id)).toBe("gone");
  });

  it("refuses withIdempotencyKeyLock outside the Hook server process", async () => {
    vi.resetModules();
    const fresh = await import("./dispatch-idempotency.js");
    await expect(fresh.withIdempotencyKeyLock("gitboy:host:guard", async () => undefined))
      .rejects.toMatchObject({ status: 403 });
  });

});
