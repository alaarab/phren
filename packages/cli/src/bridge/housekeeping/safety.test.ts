import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertHousekeepingGit, cacheDecision, checkoutBlockers, deletionDecision, parseLsofCwds, removeApprovedPath, removeCacheEntry, removeWorktreeSafely,
  SafetyViolation, type CacheRule, type InUseSources,
} from "./safety.js";

// Real git processes start slowly on Windows.
vi.setConfig({ testTimeout: process.platform === "win32" ? 60_000 : 15_000 });
const execFileAsync = promisify(execFile);
const idle: InUseSources = { processes: async () => [], panes: async () => [] };
const created: string[] = [];
afterEach(async () => { for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function temp(prefix: string) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix))); created.push(dir); return dir;
}

/** A repository pushed to a local bare remote, plus a linked worktree on a
 * branch that is also pushed: the "clean and pushed" baseline. */
async function pushedRepository() {
  const base = await temp("phren-hk-");
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: base,
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
  const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", ["-C", cwd, ...args], { env, timeout: 10_000 })).stdout;
  const remote = path.join(base, "remote.git"), root = path.join(base, "repo"), worktree = path.join(base, "repo-feature");
  await mkdir(root);
  await git(base, "init", "-q", "--bare", remote);
  await git(root, "init", "-q", "-b", "main");
  await writeFile(path.join(root, "a.txt"), "one\n");
  await git(root, "add", "."); await git(root, "commit", "-qm", "start");
  await git(root, "remote", "add", "origin", remote);
  await git(root, "push", "-q", "origin", "main");
  await git(root, "worktree", "add", "-q", "-b", "feature", worktree);
  await git(worktree, "push", "-q", "origin", "feature");
  return { base, root, worktree, remote, git };
}

const codes = (blockers: { code: string }[]) => blockers.map(b => b.code).sort();

describe("housekeeping git gate", () => {
  it.each([
    ["reset", "--hard"], ["reset", "--hard", "origin/main"], ["checkout", "--", "."], ["restore", "."], ["clean", "-fdx"],
    ["switch", "main"], ["push", "origin", "--delete", "feature"], ["branch", "-D", "feature"], ["stash", "drop"],
    ["stash", "clear"], ["stash", "pop"], ["worktree", "remove", "--force", "/x"], ["worktree", "remove", "-f", "/x"],
    ["worktree", "remove", "-ff", "/x"], ["worktree", "prune", "--expire", "now"], ["-c", "core.hooksPath=/x", "status"],
    ["-C", "/elsewhere", "reset", "--hard"], ["pull"], ["update-ref", "-d", "refs/heads/x"], ["gc", "--prune=now"],
  ])("refuses git %s", (...args) => {
    expect(() => assertHousekeepingGit(args)).toThrow(SafetyViolation);
  });

  it.each([
    ["status", "--porcelain=v1"], ["rev-list", "--count", "HEAD", "--not", "--remotes"], ["stash", "list"],
    ["submodule", "status", "--recursive"], ["worktree", "list", "--porcelain"], ["worktree", "remove", "--", "/x"],
    ["worktree", "prune", "--dry-run"],
  ])("admits git %s", (...args) => {
    expect(() => assertHousekeepingGit(args)).not.toThrow();
  });
});

describe("checkout blockers", () => {
  it("finds nothing to lose in a clean, pushed worktree, and removes it without force", async () => {
    const { worktree, root, git } = await pushedRepository();
    expect(await checkoutBlockers(worktree, "worktree", idle)).toEqual([]);
    expect(await removeWorktreeSafely(worktree, idle)).toEqual({ removed: true, blockers: [] });
    await expect(stat(worktree)).rejects.toThrow();
    // The branch is left in place.
    expect(await git(root, "branch", "--list", "feature")).toContain("feature");
  });

  // 2026-11-08: worktrees with unpushed commits were deleted, and tracked edits
  // in about 24 repositories were discarded by `git reset --hard`.
  it("keeps a worktree with a commit on no remote", async () => {
    const { worktree, git } = await pushedRepository();
    await writeFile(path.join(worktree, "b.txt"), "two\n");
    await git(worktree, "add", "."); await git(worktree, "commit", "-qm", "local only");
    expect(codes(await checkoutBlockers(worktree, "worktree", idle))).toEqual(["unpushed-commits"]);
    const result = await removeWorktreeSafely(worktree, idle);
    expect(result.removed).toBe(false);
    expect((await stat(worktree)).isDirectory()).toBe(true);
  });

  it("keeps a repository whose only unpushed work is on a branch that is not checked out", async () => {
    const { root, worktree, git } = await pushedRepository();
    await git(root, "worktree", "remove", process.platform === "win32" ? worktree.replaceAll(path.sep, "/") : worktree);
    await git(root, "branch", "side");
    await git(root, "worktree", "add", "-q", worktree, "side");
    await writeFile(path.join(worktree, "c.txt"), "c\n");
    await git(worktree, "add", "."); await git(worktree, "commit", "-qm", "side work");
    await git(root, "worktree", "remove", process.platform === "win32" ? worktree.replaceAll(path.sep, "/") : worktree);
    expect(codes(await checkoutBlockers(root, "repository", idle))).toEqual(["unpushed-commits"]);
  });

  it("keeps a checkout with tracked edits, untracked files, a stash or an operation in progress", async () => {
    const { root, worktree, git } = await pushedRepository();
    await writeFile(path.join(root, "a.txt"), "edited\n");
    await writeFile(path.join(root, "new.txt"), "new\n");
    expect(codes(await checkoutBlockers(root, "repository", idle))).toEqual(["linked-worktrees", "uncommitted-changes", "untracked-files"]);

    await writeFile(path.join(worktree, "a.txt"), "stashed\n");
    await git(worktree, "stash", "-q");
    await writeFile(path.join(root, ".git", "worktrees", "repo-feature", "MERGE_HEAD"), "0".repeat(40) + "\n");
    expect(codes(await checkoutBlockers(worktree, "worktree", idle))).toEqual(["in-progress-operation", "stash"]);
  });

  it("keeps a worktree whose submodule has edits or unpushed commits", async () => {
    const { base, worktree, git } = await pushedRepository();
    const lib = path.join(base, "lib");
    await mkdir(lib);
    await git(lib, "init", "-q", "-b", "main");
    await writeFile(path.join(lib, "l.txt"), "l\n");
    await git(lib, "add", "."); await git(lib, "commit", "-qm", "lib");
    await git(worktree, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "vendor/lib");
    await git(worktree, "commit", "-qm", "add submodule");
    await git(worktree, "push", "-q", "origin", "feature");
    const sub = path.join(worktree, "vendor/lib");
    await writeFile(path.join(sub, "l.txt"), "edited\n");
    // The superproject reports the dirty submodule too.
    expect(codes(await checkoutBlockers(worktree, "worktree", idle))).toEqual(["dirty-submodule", "uncommitted-changes"]);
    await git(sub, "commit", "-qam", "sub work");
    expect(codes(await checkoutBlockers(worktree, "worktree", idle))).toEqual(["uncommitted-changes", "unpushed-submodule"]);
  });

  it("keeps a checkout a process or pane is running in", async () => {
    const { worktree } = await pushedRepository();
    const sources: InUseSources = {
      processes: async () => [{ pid: 4242, cwd: path.join(worktree), command: "xcodebuild" }],
      panes: async () => [{ pane: "w1:p2", cwd: worktree, title: "ios-lead" }],
    };
    expect(codes(await checkoutBlockers(worktree, "worktree", sources))).toEqual(["bound-pane", "live-process"]);
    // A failed process listing keeps it as well.
    const broken: InUseSources = { processes: async () => { throw new Error("lsof failed"); }, panes: async () => [] };
    expect(codes(await checkoutBlockers(worktree, "worktree", broken))).toEqual(["inspection-failed"]);
  });

  it("refuses the main checkout as a worktree, a repository with linked worktrees, a symlink and a non-repository", async () => {
    const { base, root, worktree } = await pushedRepository();
    expect(codes(await checkoutBlockers(root, "worktree", idle))).toEqual(["main-checkout"]);
    expect(codes(await checkoutBlockers(root, "repository", idle))).toEqual(["linked-worktrees"]);
    const link = path.join(base, "link");
    await symlink(worktree, link, process.platform === "win32" ? "junction" : "dir");
    expect(codes(await checkoutBlockers(link, "worktree", idle))).toEqual(["symlink"]);
    const plain = path.join(base, "plain"); await mkdir(plain);
    expect(codes(await checkoutBlockers(plain, "worktree", idle))).toEqual(["inspection-failed"]);
  });
});

describe("cache allowlist", () => {
  async function caches() {
    const home = await temp("phren-hk-home-");
    const derived = path.join(home, "Library/Developer/Xcode/DerivedData");
    const deviceFs = path.join(home, "Library/Developer/CoreDevice/DeviceFS");
    await mkdir(derived, { recursive: true }); await mkdir(deviceFs, { recursive: true });
    const rules: CacheRule[] = [
      { id: "derived-data", root: derived, minAgeDays: 14 },
      // A rule that wrongly names a protected root still cannot reach it.
      { id: "bad-rule", root: path.join(home, "Library/Developer/CoreDevice"), minAgeDays: 0 },
    ];
    const old = async (p: string) => { await mkdir(p, { recursive: true }); const t = (Date.now() - 30 * 86_400_000) / 1000; await utimes(p, t, t); return p; };
    const context = { ...idle, rules, protected: [path.join(home, "Library/Developer/CoreDevice")] };
    return { home, derived, deviceFs, old, context };
  }

  it("acts on an old entry inside an allow-listed root and on nothing else", async () => {
    const { home, derived, deviceFs, old, context } = await caches();
    const stale = await old(path.join(derived, "App-abc"));
    expect(await cacheDecision(stale, context)).toEqual({ verdict: "auto", rule: "derived-data" });

    const fresh = path.join(derived, "App-new"); await mkdir(fresh);
    expect(await cacheDecision(fresh, context)).toMatchObject({ verdict: "suggest", reason: "too-recent" });
    expect(await cacheDecision(derived, context)).toMatchObject({ verdict: "suggest", reason: "outside-allowlist" });
    expect(await cacheDecision(await old(path.join(home, "elsewhere")), context)).toMatchObject({ verdict: "suggest", reason: "outside-allowlist" });
    expect(await cacheDecision(await old(path.join(deviceFs, "sim")), context)).toMatchObject({ verdict: "keep", reason: "protected-path" });
    // An ancestor of a protected root is protected too.
    expect(await cacheDecision(path.join(home, "Library/Developer"), context)).toMatchObject({ verdict: "keep", reason: "protected-path" });
  });

  it("never follows a symlink planted inside a cache root", async () => {
    const { home, derived, old, context } = await caches();
    const precious = await old(path.join(home, "Projects/app"));
    await writeFile(path.join(precious, "work.swift"), "x");
    const link = path.join(derived, "Trap");
    await symlink(precious, link, process.platform === "win32" ? "junction" : "dir");
    expect(await cacheDecision(link, context)).toMatchObject({ verdict: "keep", reason: "symlink" });
    expect((await removeCacheEntry(link, context)).removed).toBe(false);
    expect((await stat(path.join(precious, "work.swift"))).isFile()).toBe(true);
  });

  it("keeps a cache entry with a checkout whose work is nowhere else, at any depth, and lets a pushed one go", async () => {
    const { derived, old, context } = await caches();
    const { base, git } = await pushedRepository();
    const build = path.join(derived, "job-12"), checkout = path.join(build, "builds", "app");
    await mkdir(path.dirname(checkout), { recursive: true });
    await git(base, "clone", "-q", path.join(base, "remote.git"), checkout);
    await old(build);
    expect(await cacheDecision(build, context)).toMatchObject({ verdict: "auto" });
    await writeFile(path.join(checkout, "unsaved.txt"), "work"); await old(build);
    expect(await removeCacheEntry(build, context)).toMatchObject({ removed: false, decision: { verdict: "keep", reason: "git-checkout", blockers: [{ code: "untracked-files" }] } });
    // The owner's own request does not override it either, and a recent entry is looked through too.
    const recent = { ...context, rules: context.rules.map(rule => ({ ...rule, minAgeDays: 60 })) };
    expect(await removeCacheEntry(build, recent, true)).toMatchObject({ removed: false, decision: { reason: "git-checkout" } });
    expect((await removeApprovedPath(build, recent)).decision).toMatchObject({ allowed: false });
    expect((await stat(path.join(checkout, "unsaved.txt"))).isFile()).toBe(true);
    // Clones the tool makes for itself are part of its cache.
    expect(await cacheDecision(build, { ...context, rules: context.rules.map(rule => ({ ...rule, ownClones: ["builds"] })) })).toMatchObject({ verdict: "auto" });
  });

  async function buildJob() {
    const { base, remote, git } = await pushedRepository();
    const root = path.join(base, "phren-ci-builds"), job = path.join(root, "job");
    await mkdir(root);
    await git(base, "clone", "-q", "-b", "main", remote, job);
    const context = { ...idle, rules: [{ id: "phren-ci-builds", root, minAgeDays: 7 }], now: Date.now() + 10 * 86_400_000 };
    return { job, git, remote, context };
  }

  it("keeps a private branch when the build checkout is on an unborn branch", async () => {
    const { job, git, context } = await buildJob();
    await git(job, "commit", "--allow-empty", "-qm", "private");
    const commit = await git(job, "rev-parse", "main");
    await git(job, "switch", "--orphan", "empty");
    expect(await removeCacheEntry(job, context)).toMatchObject({ removed: false, decision: { blockers: [{ code: "unpushed-commits" }] } });
    expect(await git(job, "rev-parse", "main")).toBe(commit);
  });

  it("keeps a detached commit reachable only through a local tag", async () => {
    const { job, git, context } = await buildJob();
    await git(job, "switch", "-q", "--detach");
    await git(job, "commit", "--allow-empty", "-qm", "local snapshot");
    const commit = await git(job, "rev-parse", "HEAD");
    await git(job, "tag", "snapshot");
    await git(job, "switch", "-q", "main");
    expect(await removeCacheEntry(job, context)).toMatchObject({ removed: false, decision: { blockers: [{ code: "unpushed-commits" }] } });
    expect(await git(job, "rev-parse", "snapshot")).toBe(commit);
  });

  it("discards the inventory walk before approving dependency deletion", async () => {
    const { job, git, remote, context } = await buildJob();
    const modules = path.join(job, "node_modules"), lib = path.join(modules, "lib");
    await mkdir(modules);
    await writeFile(path.join(job, "package.json"), "{}");
    const inventory = { ...context, dependencyChecks: new Map() };
    expect(await deletionDecision(modules, inventory)).toMatchObject({ allowed: true });
    expect(inventory.dependencyChecks.get(modules)).toEqual([]);
    await git(job, "clone", "-q", "-b", "main", remote, lib);
    expect(await removeApprovedPath(modules, inventory)).toMatchObject({
      removed: false, decision: { blockers: [{ code: "dependency-checkout" }] },
    });
    expect(await readFile(path.join(lib, "a.txt"), "utf8")).toBe("one\n");
  });

  it.each(["ordinary", "--assume-unchanged", "--skip-worktree"])("keeps edits to vendored files tracked by the parent of node_modules (%s)", async flag => {
    const { job, git, context } = await buildJob();
    const modules = path.join(job, "node_modules"), file = path.join(modules, "vendored.js");
    await mkdir(modules);
    await writeFile(path.join(job, "package.json"), "{}");
    await writeFile(file, "original\n");
    await git(job, "add", "-f", "package.json", "node_modules/vendored.js");
    await git(job, "commit", "-qm", "vendor dependency");
    if (flag !== "ordinary") {
      await git(job, "update-index", flag, "node_modules/vendored.js");
      expect((await removeApprovedPath(modules, context)).removed).toBe(false);
    }
    await writeFile(file, "local edit\n");
    if (flag !== "ordinary") expect(await git(job, "status", "--porcelain", "--", "node_modules")).toBe("");
    expect(await removeApprovedPath(modules, context)).toMatchObject({ removed: false, decision: { blockers: [{ code: "uncommitted-changes" }] } });
    expect(await readFile(file, "utf8")).toBe("local edit\n");
  });

  it("checks a submodule's independent linked worktree inside another project's dependencies", async () => {
    const { job, git, remote, context } = await buildJob();
    await git(job, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "-b", "main", remote, "lib");
    const parent = path.join(path.dirname(job), "other");
    await git(job, "clone", "-q", "-b", "main", remote, parent);
    await writeFile(path.join(parent, "package.json"), "{}");
    await writeFile(path.join(parent, ".gitignore"), "node_modules/\n");
    const modules = path.join(parent, "node_modules"), linked = path.join(modules, "linked");
    await mkdir(modules);
    await git(path.join(job, "lib"), "worktree", "add", "-q", "--detach", linked);
    await writeFile(path.join(linked, "a.txt"), "local edit\n");
    expect(await removeApprovedPath(modules, context)).toMatchObject({ removed: false, decision: { blockers: [{ code: "uncommitted-changes" }] } });
    expect(await readFile(path.join(linked, "a.txt"), "utf8")).toBe("local edit\n");
  });

  it("removes a pushed build with one initialized and one deinitialized clean submodule", async () => {
    const { job, git, remote, context } = await buildJob();
    for (const name of ["first", "second"]) {
      await git(job, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "-b", "main", "--name", `vendor/${name}`, remote, name);
    }
    await git(job, "commit", "-qm", "pin libraries");
    await git(job, "push", "-q", "origin", "main");
    const partial = path.join(path.dirname(job), "partial");
    await git(job, "clone", "-q", "-b", "main", remote, partial);
    await git(partial, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--", "first");
    expect(await git(partial, "submodule", "status")).toMatch(/^-[0-9a-f]+ second/m);
    expect((await removeCacheEntry(partial, context)).removed).toBe(true);
    await git(job, "submodule", "deinit", "--", "second");
    expect(await git(job, "submodule", "status")).toMatch(/^-[0-9a-f]+ second/m);
    expect((await removeCacheEntry(job, context)).removed).toBe(true);
  });

  it.each(["branch", "stash", "tag"])("keeps a clean pinned submodule's private %s even after removing the gitlink", async kind => {
    const { job, git, remote, context } = await buildJob();
    await git(job, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "-b", "main", remote, "lib");
    await git(job, "commit", "-qm", "pin library");
    await git(job, "push", "-q", "origin", "main");
    const sub = path.join(job, "lib");
    expect(await cacheDecision(job, context)).toMatchObject({ verdict: "auto" });
    if (kind !== "stash") {
      if (kind === "branch") await git(sub, "switch", "-qc", "private");
      else await git(sub, "switch", "-q", "--detach");
      await git(sub, "commit", "--allow-empty", "-qm", "private");
      if (kind === "tag") await git(sub, "tag", "local-snapshot");
      await git(sub, "switch", "-q", "main");
    } else {
      await writeFile(path.join(sub, "a.txt"), "draft\n");
      await git(sub, "stash", "-q");
    }
    const ref = kind === "branch" ? "refs/heads/private" : kind === "tag" ? "refs/tags/local-snapshot" : "refs/stash";
    const commit = await git(sub, "rev-parse", ref);
    expect(await git(job, "status", "--porcelain")).toBe("");
    expect(await removeCacheEntry(job, context)).toMatchObject({ removed: false,
      decision: { blockers: [{ code: kind === "stash" ? "stash" : "unpushed-submodule" }] } });
    expect(await git(sub, "rev-parse", ref)).toBe(commit);
    await git(job, "submodule", "deinit", "--", "lib");
    expect(await git(job, "submodule", "status")).toMatch(/^-/);
    expect(await removeCacheEntry(job, context)).toMatchObject({ removed: false, decision: { reason: "git-checkout" } });
    expect(await git(job, "--git-dir=.git/modules/lib", "rev-parse", ref)).toBe(commit);
    await git(job, "rm", "-q", "lib");
    await git(job, "commit", "-qm", "remove library");
    await git(job, "push", "-q", "origin", "main");
    expect(await git(job, "submodule", "status")).toBe("");
    expect(await removeCacheEntry(job, context)).toMatchObject({ removed: false,
      decision: { blockers: [{ code: kind === "stash" ? "stash" : "unpushed-submodule" }] } });
    expect(await git(job, "--git-dir=.git/modules/lib", "rev-parse", ref)).toBe(commit);
  });

  it("keeps an old build when only a local tag reaches an unpushed commit", async () => {
    const { base, git, root } = await pushedRepository();
    const { derived, old, context } = await caches();
    const run = path.join(derived, "run");
    await git(base, "clone", "-q", "-b", "main", root, run);
    await git(run, "switch", "--detach");
    await git(run, "commit", "--allow-empty", "-qm", "local");
    await git(run, "tag", "local");
    await git(run, "switch", "main");
    await old(run);
    expect(await removeCacheEntry(run, context)).toMatchObject({ removed: false, decision: { verdict: "keep", blockers: [{ code: "unpushed-commits" }] } });
  });

  it("keeps an orphan checkout with an unpushed sibling branch in an old build", async () => {
    const { base, git } = await pushedRepository();
    const root = path.join(base, "phren-ci-builds"), run = path.join(root, "run");
    await mkdir(run, { recursive: true });
    await git(run, "init", "-q", "-b", "main");
    await git(run, "commit", "--allow-empty", "-qm", "local only");
    await git(run, "switch", "--orphan", "empty");
    const context = { ...idle, protected: [], rules: [{ id: "phren-ci-builds", root, minAgeDays: 7 }], now: Date.now() + 8 * 86_400_000 };
    expect(await cacheDecision(run, context)).toMatchObject({
      verdict: "keep", reason: "git-checkout", blockers: [{ code: "unpushed-commits" }],
    });
  });

  it("keeps a cache entry a process is using, and removes it once free", async () => {
    const { derived, old, context } = await caches();
    const entry = await old(path.join(derived, "App-busy"));
    const busy = { ...context, processes: async () => [{ pid: 7, cwd: path.join(entry, "Build") }] };
    expect(await removeCacheEntry(entry, busy)).toMatchObject({ removed: false, decision: { verdict: "keep", reason: "in-use" } });
    expect((await stat(entry)).isDirectory()).toBe(true);
    expect((await removeCacheEntry(entry, context)).removed).toBe(true);
    await expect(stat(entry)).rejects.toThrow();
  });
});

it("reads process folders from lsof's field output", () => {
  expect(parseLsofCwds("p12\ncnode\nn/Users/a/Projects/x\np13\ncxcodebuild\nn/tmp/build\n")).toEqual([
    { pid: 12, command: "node", cwd: "/Users/a/Projects/x" },
    { pid: 13, command: "xcodebuild", cwd: "/tmp/build" },
  ]);
});
