import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tryFileLock } from "../governance/locks.js";
import { runtimeDir } from "../phren-paths.js";
import { nonInteractiveGitEnv } from "../utils-helpers.js";
import { STALE_GIT_STATE_MS, STALE_INDEX_LOCK_MS, cleanupStore } from "./store-cleanup.js";
import { BACKUP_REF_PREFIX, lockMergeFiles, stageStoreWrites } from "./store-merge.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function temp(prefix: string): string {
  const scratch = path.join(process.cwd(), ".scratch");
  fs.mkdirSync(scratch, { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(scratch, prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: nonInteractiveGitEnv(),
  }).trim();
}

async function run(cwd: string, args: string[]): Promise<{ ok: boolean; output: string; error?: string }> {
  try {
    return {
      ok: true,
      output: execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
        cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: nonInteractiveGitEnv(),
      }),
    };
  } catch (error: unknown) {
    const failed = error as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    return { ok: false, output: String(failed.stdout ?? ""), error: String(failed.stderr ?? failed.message ?? "") };
  }
}

function repo(): string {
  const root = temp("phren-cleanup-");
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.email", "cleanup-test@example.com");
  git(root, "config", "user.name", "Cleanup test");
  fs.writeFileSync(path.join(root, "file.txt"), "base\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "initial");
  return root;
}

/** A repository left in the middle of a conflicting merge. */
function conflicted(): string {
  const root = repo();
  const file = path.join(root, "file.txt");
  git(root, "checkout", "--quiet", "-b", "feature");
  fs.writeFileSync(file, "feature\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "feature");
  git(root, "checkout", "--quiet", "main");
  fs.writeFileSync(file, "main\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "main");
  try { git(root, "merge", "--no-ff", "feature"); } catch { /* expected conflict */ }
  expect(fs.existsSync(path.join(root, ".git", "MERGE_HEAD"))).toBe(true);
  return root;
}

/**
 * A conflicting merge where a file git auto-merged cleanly is overwritten by a
 * session afterward, so `git merge --abort` fails with "Entry ... not uptodate".
 * conflict.md (both sides rewrote it) stays unmerged; clean.md (disjoint edits)
 * auto-merges and is then dirtied.
 */
function abortBlocked(): string {
  const root = repo();
  const conflict = path.join(root, "conflict.md");
  const clean = path.join(root, "clean.md");
  const numbered = Array.from({ length: 40 }, (_, i) => `${i + 1}`).join("\n") + "\n";
  fs.writeFileSync(conflict, "conflict-base\n");
  fs.writeFileSync(clean, numbered);
  git(root, "add", ".");
  git(root, "commit", "-m", "add files");
  git(root, "checkout", "--quiet", "-b", "feature");
  fs.writeFileSync(conflict, "feature\n");
  fs.writeFileSync(clean, numbered.replace(/^2$/m, "two-feature"));
  git(root, "add", ".");
  git(root, "commit", "-m", "feature");
  git(root, "checkout", "--quiet", "main");
  fs.writeFileSync(conflict, "main\n");
  fs.writeFileSync(clean, numbered.replace(/^38$/m, "thirty-eight-main"));
  git(root, "add", ".");
  git(root, "commit", "-m", "main");
  try { git(root, "merge", "--no-ff", "feature"); } catch { /* expected conflict */ }
  // A session writes to the cleanly auto-merged file after the merge staged it.
  fs.writeFileSync(clean, "session edit\n");
  expect(fs.existsSync(path.join(root, ".git", "MERGE_HEAD"))).toBe(true);
  return root;
}

function age(file: string, now: number, ms: number): void {
  const at = new Date(now - ms);
  fs.utimesSync(file, at, at);
}

describe("cleanupStore", () => {
  it("leaves a team merge and its index untouched when a private file is staged", async () => {
    const root = repo();
    fs.mkdirSync(path.join(root, "demo"));
    const file = path.join(root, "demo", "review.md");
    git(root, "checkout", "-b", "feature");
    fs.writeFileSync(file, "- feature\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "feature");
    git(root, "checkout", "main");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "- main\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "main");
    expect(() => git(root, "merge", "feature")).toThrow();
    fs.writeFileSync(path.join(root, "private.md"), "private\n");
    git(root, "add", "private.md");
    const before = git(root, "ls-files", "--stage");
    const conflict = fs.readFileSync(file, "utf8");
    const done = await cleanupStore(root, run, { team: true, now: Date.now() + STALE_GIT_STATE_MS + 60_000 });
    expect(done.join(" ")).toContain("staged");
    expect(git(root, "ls-files", "--stage")).toBe(before);
    expect(fs.readFileSync(file, "utf8")).toBe(conflict);
    expect(fs.existsSync(path.join(root, ".git", "MERGE_HEAD"))).toBe(true);
  });

  it.each([true, false])("recovers abandoned note locks before add and never stages live locks (team=%s)", async team => {
    const root = repo();
    const dir = path.join(root, "demo", "notes");
    fs.mkdirSync(dir, { recursive: true });
    const dead = path.join(dir, "2026-03-01.md.lock");
    const partial = path.join(dir, "2026-03-03.md.lock");
    const unrelated = path.join(dir, "yarn.lock");
    const live = path.join(dir, "2026-03-02.md");
    fs.writeFileSync(dead, `${spawnSync(process.execPath, ["-e", ""], { timeout: 5000 }).pid}\n${Date.now() - 60_000}\n0.25`);
    fs.writeFileSync(live, "Keep this note\n");
    fs.writeFileSync(partial, "");
    fs.writeFileSync(unrelated, "unrelated data\n");
    age(partial, Date.now(), 60_000);
    age(unrelated, Date.now(), 60_000);
    const release = tryFileLock(live)!;
    try {
      const result = await stageStoreWrites(root, async (cwd, args) => {
        if (args[0] === "add") {
          expect(fs.existsSync(dead)).toBe(false);
          expect(fs.existsSync(partial)).toBe(false);
        }
        const step = await run(cwd, args);
        if (args[0] === "add") expect(git(root, "ls-files")).not.toMatch(/\.md\.lock$/m);
        return step;
      }, team);
      expect(result.ok).toBe(true);
      expect(fs.existsSync(live + ".lock")).toBe(true);
      expect(fs.readFileSync(unrelated, "utf8")).toBe("unrelated data\n");
      expect(git(root, "ls-files")).toContain("demo/notes/2026-03-02.md");
      // A lockfile someone keeps is not one of phren's locks.
      expect(git(root, "ls-files")).toContain("demo/notes/yarn.lock");
    } finally { release(); }
  });

  it.each(["empty", "PID only"])("reclaims an incomplete stale lock (%s) but protects fresh and unrelated files", async kind => {
    const root = repo();
    const lock = path.join(root, "file.txt.lock");
    const changes = async () => ({ ok: true, output: "M\0file.txt\0" });
    const exited = spawnSync(process.execPath, ["-e", ""], { timeout: 5000 }).pid;
    fs.writeFileSync(lock, kind === "empty" ? "" : `${exited}\n`);
    expect(await lockMergeFiles(root, changes)).toBeUndefined();
    age(lock, Date.now(), 60_000);
    const release = await lockMergeFiles(root, changes);
    expect(release).toBeDefined();
    release!();
    fs.writeFileSync(lock, "unrelated data\n");
    age(lock, Date.now(), 60_000);
    await expect(lockMergeFiles(root, changes)).rejects.toThrow(/Cannot use/);
    expect(fs.readFileSync(lock, "utf8")).toBe("unrelated data\n");
  });

  it("takes each physical lock once for a case-only rename", async () => {
    const root = repo();
    const changes = async () => ({ ok: true, output: "D\0Guide.md\0A\0guide.md\0" });
    const release = await lockMergeFiles(root, changes);
    expect(release).toBeDefined();
    try {
      for (const name of ["Guide.md", "guide.md"]) expect(fs.existsSync(path.join(root, name + ".lock"))).toBe(true);
    } finally { release!(); }
    expect(fs.readdirSync(root).filter(name => name.endsWith(".lock"))).toEqual([]);
  });

  const indexLocks: [string, number, boolean][] = [
    ["stale", STALE_INDEX_LOCK_MS + 60_000, false],
    ["fresh", 60_000, true],
  ];
  it.each(indexLocks)("removes only a %s Git index lock", async (_label, ms, remains) => {
    const now = Date.now();
    const root = repo();
    const lock = path.join(root, ".git", "index.lock");
    fs.writeFileSync(lock, "");
    age(lock, now, ms);
    const done = await cleanupStore(root, run, { now });
    expect(fs.existsSync(lock)).toBe(remains);
    expect(done.some((line) => line.includes("removed a Git index lock"))).toBe(!remains);
  });

  it("defers abandoned merge cleanup while a writer owns a conflicted file", async () => {
    const root = conflicted();
    const release = tryFileLock(path.join(root, "file.txt"))!;
    try {
      const done = await cleanupStore(root, run, { now: Date.now() + STALE_GIT_STATE_MS + 60_000 });
      expect(done.some((line) => line.includes("aborted a merge"))).toBe(false);
      expect(fs.existsSync(path.join(root, ".git", "MERGE_HEAD"))).toBe(true);
    } finally { release(); }
  });

  it("aborts a merge whose marker and index are both abandoned", async () => {
    const now = Date.now();
    const root = conflicted();
    age(path.join(root, ".git", "MERGE_HEAD"), now, STALE_GIT_STATE_MS + 60_000);
    age(path.join(root, ".git", "index"), now, STALE_GIT_STATE_MS + 60_000);
    const done = await cleanupStore(root, run, { now });
    expect(fs.existsSync(path.join(root, ".git", "MERGE_HEAD"))).toBe(false);
    expect(git(root, "status", "--porcelain")).toBe("");
    // merge --abort restores Git's checkout bytes (CRLF with core.autocrlf).
    expect(fs.readFileSync(path.join(root, "file.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("main\n");
    expect(done.some((line) => line.includes("aborted a merge"))).toBe(true);
  });

  it("leaves a merge alone while someone is still resolving its index", async () => {
    const now = Date.now();
    const root = conflicted();
    age(path.join(root, ".git", "MERGE_HEAD"), now, STALE_GIT_STATE_MS + 60_000);
    const done = await cleanupStore(root, run, { now });
    expect(fs.existsSync(path.join(root, ".git", "MERGE_HEAD"))).toBe(true);
    expect(git(root, "status", "--porcelain")).toContain("UU file.txt");
    expect(done.some((line) => line.includes("aborted"))).toBe(false);
  });

  it.each([
    ["edited but not staged", false],
    ["staged", true],
  ])("keeps an old merge whose conflict a person resolved by hand (%s)", async (_label, staged) => {
    const now = Date.now();
    const root = conflicted();
    fs.writeFileSync(path.join(root, "file.txt"), "resolved by hand\n");
    if (staged) git(root, "add", "file.txt");
    age(path.join(root, ".git", "MERGE_HEAD"), now, STALE_GIT_STATE_MS + 60_000);
    age(path.join(root, ".git", "index"), now, STALE_GIT_STATE_MS + 60_000);
    const done = await cleanupStore(root, run, { now });
    expect(fs.readFileSync(path.join(root, "file.txt"), "utf8")).toBe("resolved by hand\n");
    expect(fs.existsSync(path.join(root, ".git", "MERGE_HEAD"))).toBe(true);
    expect(done.some((line) => line.includes("being resolved by hand"))).toBe(true);
  });

  it("keeps a hand-resolved conflict beside an edit that blocks the abort", async () => {
    const now = Date.now();
    const root = abortBlocked();
    fs.writeFileSync(path.join(root, "conflict.md"), "resolved by hand\n");
    age(path.join(root, ".git", "MERGE_HEAD"), now, STALE_GIT_STATE_MS + 60_000);
    age(path.join(root, ".git", "index"), now, STALE_GIT_STATE_MS + 60_000);
    await cleanupStore(root, run, { now });
    expect(fs.readFileSync(path.join(root, "conflict.md"), "utf8")).toBe("resolved by hand\n");
    expect(fs.readFileSync(path.join(root, "clean.md"), "utf8")).toBe("session edit\n");
  });

  it("leaves an old rebase to the person who started it", async () => {
    const now = Date.now();
    const root = conflicted();
    git(root, "merge", "--abort");
    try { git(root, "rebase", "feature"); } catch { /* expected conflict */ }
    fs.writeFileSync(path.join(root, "file.txt"), "resolved by hand\n");
    git(root, "add", "file.txt");
    age(path.join(root, ".git", "rebase-merge"), now, STALE_GIT_STATE_MS + 60_000);
    age(path.join(root, ".git", "index"), now, STALE_GIT_STATE_MS + 60_000);
    await cleanupStore(root, run, { now });
    expect(fs.existsSync(path.join(root, ".git", "rebase-merge"))).toBe(true);
    expect(fs.readFileSync(path.join(root, "file.txt"), "utf8")).toBe("resolved by hand\n");
  });

  it("finishes an abandoned merge it cannot abort, keeping local edits, and says so", async () => {
    const now = Date.now();
    const root = abortBlocked();
    age(path.join(root, ".git", "MERGE_HEAD"), now, STALE_GIT_STATE_MS + 60_000);
    age(path.join(root, ".git", "index"), now, STALE_GIT_STATE_MS + 60_000);
    // `git merge --abort` fails here, so the merge is finished rather than left open.
    expect(() => git(root, "merge", "--abort")).toThrow();

    const done = await cleanupStore(root, run, { now });

    expect(fs.existsSync(path.join(root, ".git", "MERGE_HEAD"))).toBe(false);
    expect(git(root, "status", "--porcelain")).toBe("");
    // The conflicting Markdown unions both sides; the session's edit survives.
    const conflict = fs.readFileSync(path.join(root, "conflict.md"), "utf8");
    expect(conflict).toContain("feature");
    expect(conflict).toContain("main");
    expect(fs.readFileSync(path.join(root, "clean.md"), "utf8").replace(/\r\n/g, "\n")).toBe("session edit\n");
    expect(done.some((line) => line.includes("finished a merge") && line.includes("keeping local edits"))).toBe(true);
    expect(git(root, "ls-files")).not.toMatch(/\.lock$/m);
  });

  it("deletes only backup refs past the keep window", async () => {
    const now = Date.now();
    const root = repo();
    const oldRef = `${BACKUP_REF_PREFIX}${now - 15 * 86_400_000}`;
    const recentRef = `${BACKUP_REF_PREFIX}${now - 86_400_000}`;
    git(root, "update-ref", oldRef, "HEAD");
    git(root, "update-ref", recentRef, "HEAD");
    const done = await cleanupStore(root, run, { now });
    const refs = git(root, "for-each-ref", "--format=%(refname)", BACKUP_REF_PREFIX).split("\n").filter(Boolean);
    expect(refs).toEqual([recentRef]);
    expect(done.some((line) => line.includes(`deleted backup ${oldRef.slice("refs/".length)}`))).toBe(true);
  });

  it("prunes worktree records whose folders are gone and keeps live ones", async () => {
    const root = repo();
    const base = temp("phren-worktrees-");
    const live = path.join(base, "live");
    const gone = path.join(base, "gone");
    git(root, "worktree", "add", "--detach", "--quiet", live, "HEAD");
    git(root, "worktree", "add", "--detach", "--quiet", gone, "HEAD");
    fs.rmSync(gone, { recursive: true, force: true });
    const done = await cleanupStore(root, run);
    const listed = git(root, "worktree", "list", "--porcelain");
    // Git's porcelain paths use forward slashes on Windows too.
    expect(listed).toContain(live.split(path.sep).join("/"));
    expect(listed).not.toContain(gone.split(path.sep).join("/"));
    expect(done).toContain("pruned 1 worktree record(s) whose folders were gone");
  });

  it("removes an old lock whose owner exited but keeps fresh and live locks", async () => {
    const now = Date.now();
    const root = repo();
    const dir = runtimeDir(root);
    fs.mkdirSync(dir, { recursive: true });
    const exited = spawnSync(process.execPath, ["-e", ""]).pid!;
    fs.writeFileSync(path.join(dir, "dead.lock"), `${exited}\n`);
    fs.writeFileSync(path.join(dir, "live.lock"), `${process.pid}\n`);
    fs.writeFileSync(path.join(dir, "fresh.lock"), `${exited}\n`);
    fs.writeFileSync(path.join(dir, "notes.txt"), "keep me\n");
    const foreign = path.join(dir, "foreign.lock");
    fs.writeFileSync(foreign, `${exited}\n0\n0.5\nenv=other-platform`);
    age(foreign, now, STALE_INDEX_LOCK_MS + 60_000);
    age(path.join(dir, "dead.lock"), now, STALE_INDEX_LOCK_MS + 60_000);
    age(path.join(dir, "live.lock"), now, STALE_INDEX_LOCK_MS + 60_000);
    age(path.join(dir, "fresh.lock"), now, 60_000);
    age(path.join(dir, "notes.txt"), now, STALE_INDEX_LOCK_MS + 60_000);
    const done = await cleanupStore(root, run, { now });
    expect(fs.existsSync(foreign)).toBe(true);
    expect(fs.existsSync(path.join(dir, "dead.lock"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "live.lock"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "fresh.lock"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "notes.txt"))).toBe(true);
    expect(done).toContain("removed lock dead.lock left by a process that has exited");
  });
});
