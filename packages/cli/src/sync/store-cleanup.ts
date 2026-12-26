/**
 * What a store sync leaves behind when something dies halfway: Git's own
 * merge/rebase state and index lock, Phren's lock files, pre-merge backup refs
 * and worktrees whose folders are gone. Each is removed only once it is
 * clearly abandoned, never while a process could still own it.
 */
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { runtimeDir } from "../phren-paths.js";
import { reclaimFileLock } from "../governance/locks.js";
import { gitOperationRecovery, inProgressGitOperation } from "./git-state.js";
import { resolveStoreConflicts } from "./conflict-resolve.js";
import { BACKUP_REF_PREFIX, isTeamStore, stageStoreWrites, TEAM_STORE_PATHSPECS, type RunStoreGit } from "./store-merge.js";
import { nonInteractiveGitEnv } from "../utils-helpers.js";

/** Git state untouched this long is abandoned: no Phren step holds a merge open for minutes. */
export const STALE_GIT_STATE_MS = 60 * 60 * 1000;
export const STALE_INDEX_LOCK_MS = 10 * 60 * 1000;
export const BACKUP_REF_KEEP_DAYS = 14;

export interface CleanupOptions { now?: number; backupKeepDays?: number; team?: boolean }

function gitDir(store: string): string | undefined {
  const dotGit = path.join(store, ".git");
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) return dotGit;
    const match = /^gitdir:\s*(.+)\s*$/i.exec(fs.readFileSync(dotGit, "utf8"));
    return match ? path.resolve(store, match[1]) : undefined;
  } catch { return undefined; }
}

function ageMs(file: string, now: number): number | undefined {
  try { return now - fs.statSync(file).mtimeMs; } catch { return undefined; }
}

function pidAlive(pid: number): boolean {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; }
  catch (error: unknown) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/**
 * What a person or a session did to an open merge since Git stopped in it,
 * found by repeating the merge in memory: "resolving" when a conflicted file
 * was changed or staged (or that cannot be ruled out), "edited" when only
 * cleanly merged files have staged changes ("private" for staged changes
 * outside team paths), "untouched" otherwise. Only the
 * last can be aborted without losing anyone's work.
 */
function mergeWork(store: string, team?: boolean): "untouched" | "edited" | "resolving" | "private" {
  const run = (args: string[]) => spawnSync("git", args, {
    cwd: store, encoding: "utf8", env: nonInteractiveGitEnv(), timeout: 30_000, maxBuffer: 256 * 1024 * 1024,
  });
  const list = (text: string) => text.split("\0").filter(Boolean);
  // Exit 1 means conflicts; anything else (an older Git without merge-tree --write-tree) cannot be judged.
  const again = run(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", "HEAD", "MERGE_HEAD"]);
  if (again.status !== 0 && again.status !== 1) return "resolving";
  const [tree, ...conflicts] = list(again.stdout);
  const unmerged = new Set(list(run(["diff", "--name-only", "--diff-filter=U", "-z"]).stdout));
  // Marker lines name the branches, which differ between the two merges.
  const plain = (text: string) => text.replace(/\r\n/g, "\n").replace(/^([<>|])\1{6}.*$/gm, "$1");
  for (const file of new Set(conflicts)) {
    if (!unmerged.has(file)) return "resolving";
    const merged = run(["show", `${tree}:${file}`]);
    let current: string | undefined;
    try { current = fs.readFileSync(path.join(store, file), "utf8"); } catch { /* deleted */ }
    if (merged.status === 0 ? current === undefined || plain(current) !== plain(merged.stdout) : current !== undefined) return "resolving";
  }
  const diff = ["diff", "--cached", "--name-only", "--no-renames", "-z", tree];
  const staged = run(diff);
  if (staged.status !== 0) return "resolving";
  const edits = list(staged.stdout).filter((file) => !unmerged.has(file));
  if (!edits.length) return "untouched";
  // Git cannot limit a merge commit to selected paths. Check before resolving or restaging anything.
  if (isTeamStore(store, team)) {
    const shared = run([...diff, "--", ...TEAM_STORE_PATHSPECS]);
    if (shared.status !== 0) return "resolving";
    const allowed = new Set(list(shared.stdout));
    if (edits.some(file => !allowed.has(file))) return "private";
  }
  return "edited";
}

/**
 * Finish an abandoned merge that `git merge --abort` refused (worktree files
 * written after the merge staged them). Resolve what conflict-resolve.ts can,
 * stage the worktree so no local edit is lost, and commit the merge. Returns
 * false when a conflict still needs a person or the commit fails, so the
 * caller can say the merge is stuck rather than silently claim success.
 */
async function finishAbandonedMerge(store: string, git: RunStoreGit, team?: boolean): Promise<boolean> {
  try {
    if (resolveStoreConflicts(store).unresolved.length > 0) return false;
    if (!(await stageStoreWrites(store, git, team)).ok) return false;
    const commit = await git(store, ["-c", "commit.gpgsign=false", "commit", "--no-edit"]);
    return commit.ok && inProgressGitOperation(store) !== "merge";
  } catch { return false; }
}

/** Removes abandoned sync leftovers and says what it removed, one line each. */
export async function cleanupStore(store: string, git: RunStoreGit, options: CleanupOptions = {}): Promise<string[]> {
  const now = options.now ?? Date.now();
  const done: string[] = [];
  const dir = gitDir(store);
  if (!dir) return done;

  const operation = inProgressGitOperation(store);
  if (operation === "index lock") {
    const age = ageMs(path.join(dir, "index.lock"), now);
    if (age !== undefined && age > STALE_INDEX_LOCK_MS) {
      fs.rmSync(path.join(dir, "index.lock"), { force: true });
      done.push(`removed a Git index lock left ${Math.round(age / 60_000)} minutes ago`);
    }
  } else if (operation === "merge") {
    // Phren starts no rebase, cherry-pick or revert, so those always belong to a person and stay.
    // The newest of the marker and the index: someone resolving by hand keeps touching the index.
    const ages = [ageMs(path.join(dir, "MERGE_HEAD"), now), ageMs(path.join(dir, "index"), now)].filter((age): age is number => age !== undefined);
    if (ages.length && Math.min(...ages) > STALE_GIT_STATE_MS) {
      const hours = Math.round(Math.min(...ages) / 3_600_000);
      const abort = gitOperationRecovery(operation).split(" ").slice(1);
      const work = mergeWork(store, options.team);
      if (work === "private") {
        done.push("Kept the merge open because it has staged edits outside team paths. Resolve it by hand.");
      } else if (work === "resolving") {
        done.push(`kept a merge left open ${hours} hours ago: its conflicts are being resolved by hand (git status in the store)`);
      } else if (work === "untouched" && (await git(store, abort)).ok) done.push(`aborted a merge abandoned ${hours} hours ago`);
      else {
        // `git merge --abort` refuses with "Entry ... not uptodate" once a
        // session has written to a file the merge staged, and would drop an
        // edit that was staged too. Leaving the merge open makes every later
        // sync abort, so finish it instead of aborting:
        // resolve what conflict-resolve.ts can, keep the local edits, commit.
        // Report the outcome either way so the stuck state is never silent.
        const finished = await finishAbandonedMerge(store, git, options.team);
        done.push(finished
          ? `finished a merge abandoned ${hours} hours ago that could not be aborted, keeping local edits`
          : `a merge abandoned ${hours} hours ago could not be aborted or finished; resolve it by hand (git status in the store)`);
      }
    }
  }

  const keepMs = (options.backupKeepDays ?? BACKUP_REF_KEEP_DAYS) * 86_400_000;
  const refs = await git(store, ["for-each-ref", "--format=%(refname)", BACKUP_REF_PREFIX]);
  if (refs.ok) {
    const old = refs.output.split("\n").filter((ref) => {
      const at = Number(ref.slice(BACKUP_REF_PREFIX.length));
      return Number.isFinite(at) && at > 0 && now - at > keepMs;
    });
    for (const ref of old) if ((await git(store, ["update-ref", "-d", ref])).ok) done.push(`deleted backup ${ref.slice("refs/".length)}`);
  }

  const before = await git(store, ["worktree", "list", "--porcelain"]);
  if ((await git(store, ["worktree", "prune"])).ok) {
    const after = await git(store, ["worktree", "list", "--porcelain"]);
    const count = (text: string) => text.split("\n").filter((line) => line.startsWith("worktree ")).length;
    const pruned = before.ok && after.ok ? count(before.output) - count(after.output) : 0;
    if (pruned > 0) done.push(`pruned ${pruned} worktree record(s) whose folders were gone`);
  }

  // Phren's own locks recover from a dead owner when next taken; one nobody
  // takes again (a renamed lock, a crashed one-off) would otherwise stay forever.
  let entries: string[] = [];
  try { entries = fs.readdirSync(runtimeDir(store)); } catch { /* no runtime folder yet */ }
  for (const name of entries.filter((entry) => entry.endsWith(".lock"))) {
    const file = path.join(runtimeDir(store), name);
    const age = ageMs(file, now);
    if (age === undefined || age < STALE_INDEX_LOCK_MS) continue;
    let contents: string;
    try { contents = fs.readFileSync(file, "utf8"); } catch { continue; }
    const pid = Number.parseInt(contents.split("\n")[0], 10);
    if (pidAlive(pid)) continue;
    try { if (!reclaimFileLock(file, contents, now - STALE_INDEX_LOCK_MS)) continue; } catch { continue; }
    done.push(`removed lock ${name} left by a process that has exited`);
  }
  return done;
}
