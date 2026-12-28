import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Housekeeper, HousekeepingStore } from "./housekeeper.js";
import { type InventoryOptions, parseDockerSize, scanInventory, type SessionRow, sessionRowsFromOverview } from "./inventory.js";
import { viewSchema } from "./report.js";
import { type PaneDispatch, removeCacheEntry } from "./safety.js";

// Real git processes start slowly on Windows.
vi.setConfig({ testTimeout: process.platform === "win32" ? 60_000 : 15_000 });
const created: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function temp(prefix = "phren-hk-inv-") { const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix))); created.push(dir); return dir; }
const old = async (p: string, days = 30) => { const t = (Date.now() - days * 86_400_000) / 1000; await utimes(p, t, t); };

/** A home with a project (main checkout, a clean pushed worktree, an unpushed one, node_modules),
 * DerivedData, and a scratch root with an old folder, a fresh one, a checkout and a symlink. */
async function computer() {
  const home = await temp();
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: home,
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
  const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", ["-C", cwd, ...args], { env, timeout: 10_000 })).stdout;
  const projects = path.join(home, "Projects"), app = path.join(projects, "app"), remote = path.join(home, "remote.git");
  await mkdir(app, { recursive: true });
  await git(home, "init", "-q", "--bare", remote);
  await git(app, "init", "-q", "-b", "main");
  await writeFile(path.join(app, "package.json"), "{}\n");
  await writeFile(path.join(app, ".gitignore"), "node_modules\n");
  await git(app, "add", "."); await git(app, "commit", "-qm", "start");
  await git(app, "remote", "add", "origin", remote); await git(app, "push", "-q", "origin", "main");
  const clean = path.join(projects, "app-clean"), ahead = path.join(projects, "app-ahead");
  await git(app, "worktree", "add", "-q", "-b", "clean", clean); await git(clean, "push", "-q", "origin", "clean");
  await git(app, "worktree", "add", "-q", "-b", "ahead", ahead);
  await writeFile(path.join(ahead, "x.txt"), "x\n"); await git(ahead, "add", "."); await git(ahead, "commit", "-qm", "local");
  await mkdir(path.join(app, "node_modules", "dep"), { recursive: true });
  await writeFile(path.join(app, "node_modules", "dep", "index.js"), "x".repeat(50_000));

  const derived = path.join(home, "Library/Developer/Xcode/DerivedData");
  await mkdir(path.join(derived, "App-old"), { recursive: true });
  await writeFile(path.join(derived, "App-old", "build.o"), "x".repeat(200_000));
  await old(path.join(derived, "App-old"));

  const scratch = path.join(home, "tmp");
  await mkdir(path.join(scratch, "train-old"), { recursive: true });
  await writeFile(path.join(scratch, "train-old", "f"), "x".repeat(80_000));
  await old(path.join(scratch, "train-old"));
  await mkdir(path.join(scratch, "train-new"));
  await writeFile(path.join(scratch, "train-new", "f"), "x".repeat(10_000));
  await symlink(projects, path.join(scratch, "link-to-projects"), process.platform === "win32" ? "junction" : "dir");
  const tmpCheckout = path.join(scratch, "checkout");
  await git(app, "worktree", "add", "-q", "-b", "tmp-work", tmpCheckout); await git(tmpCheckout, "push", "-q", "origin", "tmp-work");
  await old(tmpCheckout);

  const options = {
    home, platform: "darwin" as NodeJS.Platform, roots: [projects, scratch], tmpRoots: [scratch],
    rules: [{ id: "derived-data", root: derived, minAgeDays: 14 }],
    processes: async () => [], panes: async () => [],
  };
  return { home, app, clean, ahead, derived, scratch, tmpCheckout, options, git };
}

describe("inventory", () => {
  it("lists every worktree with what it holds and whether it may go", async () => {
    const { app, clean, ahead, tmpCheckout, options } = await computer();
    const inventory = await scanInventory({ ...options, sessions: async () => [{ pane: { target: { server: "default", pane: "p1" }, label: "ios" }, agent: "claude", cwd: process.platform === "win32" ? ahead.toUpperCase().replaceAll(path.sep, "/") : ahead }] });
    const rows = Object.fromEntries(inventory.worktrees.map(row => [row.path, row]));
    expect(Object.keys(rows).sort()).toEqual([app, clean, ahead, tmpCheckout].sort());
    expect(rows[app]).toMatchObject({ main: true, branch: "main", action: { allowed: false, reason: "It is the repository's main checkout." } });
    expect(rows[clean]).toMatchObject({ main: false, repo: app, branch: "clean", dirty: 0, unpushed: 0, stashes: 0, action: { kind: "remove-worktree", allowed: true } });
    expect(rows[ahead]).toMatchObject({ unpushed: 1, sessions: [{ pane: { label: "ios" }, agent: "claude" }],
      action: { allowed: false, reason: "It has commits that aren't on any remote." } });
    expect(rows[clean].sizeBytes).toBeGreaterThan(0);
    expect(Date.parse(rows[clean].lastCommitAt!)).toBeGreaterThan(Date.now() - 3_600_000);
  });

  it("ranks the space users and says which may be cleared", async () => {
    const { app, derived, scratch, options } = await computer();
    const inventory = await scanInventory(options);
    const rows = Object.fromEntries(inventory.space.map(row => [row.path, row]));
    expect(inventory.space.map(row => row.sizeBytes)).toEqual([...inventory.space.map(row => row.sizeBytes)].sort((a, b) => b - a));
    expect(rows[path.join(derived, "App-old")]).toMatchObject({ kind: "derived-data", action: { kind: "delete-path", label: "Clear cache", allowed: true } });
    expect(rows[path.join(scratch, "train-old")]).toMatchObject({ kind: "tmp", action: { allowed: true } });
    expect(rows[path.join(scratch, "train-new")]).toMatchObject({ action: { allowed: false, reason: "It was changed in the last day." } });
    expect(rows[path.join(app, "node_modules")]).toMatchObject({ kind: "node_modules", action: { label: "Delete node_modules", allowed: true } });
    // A symlink is never listed; a checkout in scratch is a worktree row, not a folder to delete.
    expect(rows[path.join(scratch, "link-to-projects")]).toBeUndefined();
    expect(rows[path.join(scratch, "checkout")]).toBeUndefined();
  });

  it("lets a pane be closed only when nothing would be lost", async () => {
    const pane = (id: string, extra: Partial<SessionRow> = {}): SessionRow => ({ pane: { target: { server: "default", pane: id } },
      terminal: `term-${id}`, session: `chat-${id}`, agent: "claude", status: "idle", ...extra });
    const sessions = [pane("p1", { idleSeconds: 7200 }), pane("p2", { status: "working" }), pane("p3"), pane("p4", { role: "conductor" }), pane("p5"),
      pane("p6", { terminal: undefined }), pane("p7", { session: undefined }), pane("p8", { status: "unknown" }),
      pane("p9", { status: undefined }), pane("p10", { status: "done" })];
    const dispatches: PaneDispatch[] = [{ server: "default", pane: "p3", returned: { read: false } }, { server: "default", pane: "p5" }];
    const inventory = await scanInventory({ processes: async () => [], panes: async () => [], roots: [], tmpRoots: [], rules: [], sessions: async () => sessions, dispatches: async () => dispatches });
    expect(inventory.sessions.map(row => [row.pane.target.pane, row.action.allowed, row.action.reason ?? null])).toEqual([
      ["p1", true, null],
      ["p2", false, "Its agent is working."],
      ["p3", false, "Its return hasn't been read yet."],
      ["p4", false, "It is the conductor."],
      ["p5", false, "Its dispatched work hasn't returned yet."],
      ["p6", false, "Phren couldn't verify this session."],
      ["p7", false, "Phren couldn't verify this session."],
      ["p8", false, "Phren couldn't verify that the agent is idle."],
      ["p9", false, "Phren couldn't verify that the agent is idle."],
      ["p10", true, null],
    ]);
    const blind = await scanInventory({ processes: async () => [], panes: async () => [], roots: [], tmpRoots: [], rules: [], sessions: async () => [pane("p1")],
      dispatches: async () => { throw new Error("receipts unreadable"); } });
    expect(blind.sessions[0].action).toMatchObject({ allowed: false, reason: "Phren couldn't check its dispatches, so it stays open." });
  });

  it("keeps a pane whose displayed idle state has no lifecycle evidence", async () => {
    const overview = { groups: [{ children: [{ agent: "opencode", agentStatus: "idle",
      target: { server: "tmux", pane: "p1", session: "ses_chat1" } }] }] };
    const sessions = async () => sessionRowsFromOverview(overview, Date.now(), [
      { pane_id: "p1", agent: "opencode", terminal_id: "term1", agent_status: "idle", agent_status_verified: false },
    ]);
    const inventory = await scanInventory({ home: await temp(), roots: [], rules: [], tmpRoots: [], processes: async () => [], panes: async () => [],
      sessions, dispatches: async () => [] });
    expect(inventory.sessions[0].action).toMatchObject({ allowed: false, reason: "Phren couldn't verify that the agent is idle." });
  });

  it("reads agent panes from the Hook's workspace overview", () => {
    const now = Date.parse("2026-11-15T12:00:00Z");
    const overview = { groups: [{ label: "phren", children: [
      { agent: "claude", agentStatus: "idle", title: "housekeeping", cwd: "/Users/a/Projects/phren", lastChangedAt: "2026-11-15T11:00:00Z",
        target: { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", source: "claude", session: "s" } },
      { label: "shell", target: { server: "default", pane: "w1:p2" } },
    ] }] };
    const panes = [{ workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", agent: "claude", terminal_id: "term", agent_status: "idle" }];
    expect(sessionRowsFromOverview(overview, now, panes)).toEqual([{ pane: { target: { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1" }, label: "phren" },
      agent: "claude", session: "s", terminal: "term", title: "housekeeping", status: "idle", cwd: "/Users/a/Projects/phren", idleSeconds: 3600 }]);
  });

  it.each([["11.2GB", 11_200_000_000], ["512MB", 512_000_000], ["0B", 0], ["1.5GiB", 1_610_612_736]])("reads docker's %s", (text, bytes) => {
    expect(parseDockerSize(text)).toBe(bytes);
  });
});

describe("handling inventory rows", () => {
  async function keeper(options: Awaited<ReturnType<typeof computer>>["options"] & Partial<InventoryOptions>, extra: Record<string, unknown> = {}) {
    return new Housekeeper({ computer: "mini", resources: async () => ({
      collectedAt: new Date().toISOString(), platform: "darwin", uptimeSeconds: 1, cpu: { cores: 8, load1: 1, load5: 1, load15: 1, loadPerCore: 0.1 },
      memory: { totalBytes: 1 }, heavy: [], pressure: { cpu: 0, memory: 0, disk: 0, overall: 0 }, level: "ok", warnings: [] }),
      processes: options.processes, panes: options.panes, checks: [], store: new HousekeepingStore(await temp()), freeBytes: async () => 0,
      inventory: options, ...extra });
  }

  it.each(["clone", "worktree"])("keeps a clean nested %s even when it appears after the dependency scan", async kind => {
    const { app, git, options } = await computer();
    const modules = path.join(app, "node_modules"), lib = path.join(modules, "dep", "vendor", "lib");
    const housekeeper = await keeper({ ...options, sizeOf: async () => 100 });
    const action = async () => (await housekeeper.scan()).space.find(row => row.path === modules)!.action!;
    const original = await action();
    expect(original).toMatchObject({ allowed: true, label: "Delete node_modules" });
    await mkdir(path.dirname(lib), { recursive: true });
    if (kind === "clone") await git(app, "clone", "-q", "-b", "main", app, lib);
    else await git(app, "worktree", "add", "-q", "--detach", lib, "main");
    const head = await git(lib, "rev-parse", "HEAD");
    expect(await git(lib, "status", "--porcelain")).toBe("");
    const [result] = (await housekeeper.approve([original.id], "phone")).results;
    expect(result.status).toBe("refused");
    expect(await git(lib, "rev-parse", "HEAD")).toBe(head);
    expect(await action()).toMatchObject({ allowed: false, reason: "It contains a Git checkout in node_modules." });
  });

  it.each([false, true])("rechecks node_modules at approval for a new private clone (nested %s)", async nested => {
    const { options, app, git } = await computer();
    const housekeeper = await keeper(options);
    await housekeeper.run("manual");
    await housekeeper.scan();
    const modules = path.join(app, "node_modules"), lib = path.join(modules, "lib");
    const row = (await housekeeper.view(false, true))!.inventory!.space.find(item => item.path === modules)!;
    expect(row.action).toMatchObject({ allowed: true, label: "Delete node_modules" });
    if (nested) {
      await git(app, "clone", "-q", "-b", "main", app, lib);
      await git(lib, "commit", "--allow-empty", "-qm", "local library work");
    }
    const [result] = (await housekeeper.approve([row.action!.id], "phone")).results;
    expect(result.status).toBe(nested ? "refused" : "done");
    if (nested) expect((await git(lib, "log", "-1", "--format=%s")).trim()).toBe("local library work");
    else await expect(stat(modules)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    { session: "replacement" }, { terminal: "replacement" }, { status: "working" },
    { terminal: undefined }, { session: undefined }, { status: "unknown" },
  ])("refuses a scanned close action after a fresh pane check finds %o", async change => {
    const original = { pane: { target: { server: "default", workspace: "w1", tab: "t1", pane: "p1" } },
      agent: "claude", status: "idle", terminal: "term", session: "s" };
    const closed: string[] = [];
    const housekeeper = await keeper({ home: await temp(), platform: "linux", roots: [], tmpRoots: [], rules: [],
      processes: async () => [], panes: async () => [], dispatches: async () => [],
      sessions: async () => [original], freshSession: async () => ({ ...original, ...change }) },
      { closePane: async (_server: string, pane: string) => { closed.push(pane); } });
    await housekeeper.run("manual");
    await housekeeper.scan();
    const action = (await housekeeper.view(false, true))!.inventory!.sessions[0].action;
    expect(action.allowed).toBe(true);
    expect((await housekeeper.approve([action.id], "phone")).results).toMatchObject([{ status: "refused" }]);
    expect(closed).toEqual([]);
  });

  it("passes the freshly verified session through to the terminal close", async () => {
    const row = { pane: { target: { server: "default", pane: "p1" } }, agent: "claude", session: "s", terminal: "term", status: "idle" };
    const closePane = vi.fn(async () => {});
    const housekeeper = await keeper({ home: await temp(), platform: "linux", roots: [], tmpRoots: [], rules: [],
      processes: async () => [], panes: async () => [], dispatches: async () => [], sessions: async () => [row] }, { closePane });
    await housekeeper.run("manual");
    await housekeeper.scan();
    const action = (await housekeeper.view(false, true))!.inventory!.sessions[0].action;
    expect((await housekeeper.approve([action.id], "phone")).results).toMatchObject([{ status: "done" }]);
    expect(closePane).toHaveBeenCalledExactlyOnceWith("default", "p1", row);
  });

  it("keeps a pushed worktree with an ignored clone holding local commits", async () => {
    const { app, clean, git, options } = await computer();
    const housekeeper = await keeper({ ...options, sizeOf: async () => 100 });
    const action = async () => (await housekeeper.scan()).worktrees.find(row => row.path === clean)!.action;
    const original = await action();
    expect(original.allowed).toBe(true);
    const lib = path.join(clean, "node_modules", "lib");
    await git(clean, "clone", "-q", "-b", "main", app, lib);
    await git(lib, "commit", "--allow-empty", "-qm", "local");
    expect((await housekeeper.approve([original.id], "phone")).results).toMatchObject([{ status: "refused" }]);
    expect(await action()).toMatchObject({ allowed: false, reason: "It has commits that aren't on any remote." });
    expect((await removeCacheEntry(clean, { ...options, protected: [], rules: [{ id: "builds", root: path.dirname(clean), minAgeDays: 0 }] })).removed).toBe(false);
    expect(await git(lib, "log", "-1", "--format=%s")).toContain("local");
  });

  it.each(["submodule", "vendored file"])("protects a modified %s in node_modules from approval and automatic cleanup", async kind => {
    const { app, git, options } = await computer();
    const modules = path.join(app, "node_modules"), lib = path.join(modules, "lib");
    const housekeeper = await keeper({ ...options, sizeOf: async () => 100 });
    const action = async () => (await housekeeper.scan()).space.find(row => row.path === modules)!.action!;
    const original = await action();
    expect(original.allowed).toBe(true);
    await writeFile(path.join(app, ".gitignore"), "node_modules/dep\n");
    if (kind === "submodule") await git(app, "-c", "protocol.file.allow=always", "submodule", "add", "-q", app, "node_modules/lib");
    else {
      await mkdir(lib);
      await writeFile(path.join(lib, "package.json"), "{}");
    }
    await git(app, "add", ".");
    await git(app, "commit", "-qm", "dependency");
    await writeFile(path.join(lib, "package.json"), "{\"private\":true}");
    expect((await housekeeper.approve([original.id], "phone")).results).toMatchObject([{ status: "refused" }]);
    expect((await action()).allowed).toBe(false);
    const cache = { ...options, protected: [], rules: [{ id: "builds", root: app, minAgeDays: 0 }], now: Date.now() + 86_400_000 };
    expect(await removeCacheEntry(modules, cache)).toMatchObject({ removed: false, decision: { reason: "git-checkout",
      blockers: expect.arrayContaining([expect.objectContaining({ code: kind === "submodule" ? "uncommitted-changes" : "tracked-files" })]) } });
    expect((await stat(path.join(lib, "package.json"))).isFile()).toBe(true);
  });

  it.each(["dirty", "unpushed"])("keeps node_modules with a %s clone at scan and approval", async change => {
    const { app, git, options } = await computer();
    const modules = path.join(app, "node_modules"), lib = path.join(modules, "local-lib");
    const housekeeper = await keeper({ ...options, sizeOf: async () => 100 });
    const modulesAction = async () => (await housekeeper.scan()).space.find(row => row.path === modules)!.action!;
    // Keep the directory timestamp and action ID stable as the clone appears.
    await mkdir(lib);
    const original = await modulesAction();
    expect(original.allowed).toBe(true);
    await git(app, "clone", "-q", "-b", "main", app, lib);
    expect(await modulesAction()).toMatchObject({ id: original.id, allowed: false, reason: "It contains a Git checkout in node_modules." });
    await writeFile(path.join(lib, "package.json"), "{\"private\":true}\n");
    if (change === "unpushed") await git(lib, "commit", "-qam", "local only");

    expect((await housekeeper.approve([original.id], "phone")).results).toMatchObject([{ status: "refused" }]);
    expect((await stat(path.join(lib, "package.json"))).isFile()).toBe(true);
    expect((await modulesAction()).allowed).toBe(false);
  });

  it.each(["session", "terminal"] as const)("refuses a stale close after the pane's %s changes", async field => {
    const identity = { session: "chat-1", terminal: "term-1" };
    const closed: string[] = [];
    const sessions = async () => sessionRowsFromOverview({ groups: [{ children: [{
      agent: "claude", agentStatus: "idle", target: { server: "default", pane: "p1", source: "claude", session: identity.session },
    }] }] }, Date.now(), [{ pane_id: "p1", agent: "claude", terminal_id: identity.terminal, agent_status: "idle" }]);
    const housekeeper = await keeper({ home: await temp(), platform: "linux", roots: [], tmpRoots: [], rules: [],
      processes: async () => [], panes: async () => [], sessions, dispatches: async () => [] },
      { closePane: async (_server: string, pane: string) => { closed.push(pane); } });
    const original = (await housekeeper.scan()).sessions[0].action;
    expect(original.allowed).toBe(true);
    identity[field] = "replacement";
    expect((await housekeeper.approve([original.id], "phone")).results).toMatchObject([{ status: "refused" }]);
    expect(closed).toEqual([]);
    expect((await housekeeper.scan()).sessions[0].action.id).not.toBe(original.id);
  });

  const idle: SessionRow = { pane: { target: { server: "default", workspace: "w1", tab: "t1", pane: "p1" } },
    terminal: "term-1", session: "aaaaaaaa-1111-4111-8111-111111111111", agent: "claude", status: "idle" };

  it("keeps the pane when dispatches become unreadable after the scan", async () => {
    const closePane = vi.fn();
    const processRows = vi.fn(async () => []);
    let readable = true;
    const housekeeper = await keeper({ home: await temp(), platform: "linux", roots: [], tmpRoots: [], rules: [],
      processes: async () => [], panes: async () => [], sessions: async () => [idle],
      dispatches: async () => { if (!readable) throw new Error("unreadable"); return []; } }, { closePane, processSources: { rows: processRows, platform: "darwin" } });
    const { id } = (await housekeeper.scan()).sessions[0].action;
    readable = false;
    expect((await housekeeper.approve([id], "phone")).results).toMatchObject([{ status: "refused", reason: expect.stringMatching(/dispatches/) }]);
    expect((await housekeeper.scan()).sessions[0].action.allowed).toBe(false);
    expect(processRows).not.toHaveBeenCalled();
    expect(closePane).not.toHaveBeenCalled();
  });

  it("approves rows by action id, re-checks each live, and drops what it handled", async () => {
    const machine = await computer();
    let status = "idle";
    const closed: string[] = [];
    const housekeeper = await keeper({ ...machine.options,
      sessions: async () => [{ ...idle, status }], dispatches: async () => [] },
      { closePane: async (_server: string, pane: string) => { closed.push(pane); } });
    await housekeeper.run("manual");
    await housekeeper.scan();
    const inventory = async () => viewSchema.parse(await housekeeper.view(false, true)).inventory!;
    const id = (rows: Array<{ path?: string; action?: { id: string } }>, p: string) => rows.find(row => row.path === p)!.action!.id;
    const cleanId = id((await inventory()).worktrees, machine.clean);
    const tmpId = id((await inventory()).space, path.join(machine.scratch, "train-old"));
    const paneId = (await inventory()).sessions[0].action.id;

    // Between scan and approve the scratch folder gets used and the agent starts working.
    await writeFile(path.join(machine.scratch, "train-old", "g"), "new");
    status = "working";
    const first = await housekeeper.approve([cleanId, tmpId, paneId], "phone");
    expect(first.results).toEqual([
      { id: cleanId, status: "done", freedBytes: 0 },
      { id: tmpId, status: "refused", reason: "It was changed in the last day." },
      { id: paneId, status: "refused", reason: "Its agent is working." },
    ]);
    await expect(stat(machine.clean)).rejects.toThrow();
    expect((await stat(path.join(machine.scratch, "train-old"))).isDirectory()).toBe(true);
    expect(closed).toEqual([]);

    status = "idle";
    expect((await housekeeper.approve([paneId], "phone")).results).toEqual([{ id: paneId, status: "done", freedBytes: 0 }]);
    expect(closed).toEqual(["p1"]);
    expect((await inventory()).worktrees.map(row => row.path)).not.toContain(machine.clean);
    expect((await inventory()).sessions).toEqual([]);
    expect((await housekeeper.view())!.cleaned.map(entry => [entry.area, entry.by])).toEqual([["worktrees", "phone"], ["sessions", "phone"]]);
  });
});
