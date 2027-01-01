import * as fs from "fs";
import * as path from "path";
import { tryFileLock } from "../governance/locks.js";
import { getRuntimeHealth, updateRuntimeHealth } from "../governance/policy.js";
import { storeCommitMessage } from "../machine-identity.js";
import { debugLog } from "../shared.js";
import { errorMessage } from "../utils.js";
import { conflictStrategy, resolveStoreConflicts } from "./conflict-resolve.js";
import { EXCLUDE_STORE_LOCKS, gitOperationRecovery, inProgressGitOperation, storeAutoCommitBlocker } from "./git-state.js";
import { appendSyncLog, firstLine } from "./outcome.js";

export interface GitResult { ok: boolean; output: string; error?: string; stderr?: string }
export type RunStoreGit = (cwd: string, args: string[]) => Promise<GitResult>;

export type StoreMergeStatus = "unchanged" | "updated" | "conflict" | "busy" | "error";
export interface StoreMergeResult {
  status: StoreMergeStatus;
  detail: string;
  conflicts?: string[];
  committedLocalWrites?: boolean;
  /** Where the pre-merge HEAD was kept when local and remote had both moved. */
  backupRef?: string;
}

/** Pre-merge HEADs, one ref per diverged merge, named by the time it was taken (store-cleanup.ts prunes them). */
export const BACKUP_REF_PREFIX = "refs/phren/backup/";

export interface StoreMergeOptions {
  git: RunStoreGit;
  /** A head advertised by ls-remote. Lets polling avoid an unnecessary fetch. */
  advertisedHead?: string;
  /** Callers that just made their own commit can skip the auto-save commit. */
  commitLocalWrites?: boolean;
  commitMessage?: string;
  /** The store is shared: commit only TEAM_STORE_PATHSPECS. Falls back to the checkout's own team bootstrap file. */
  team?: boolean;
}

/** The staged diff, added lines only, for `storeAutoCommitBlocker`. */
export const STAGED_DIFF = ["diff", "--cached", "--no-color", "--no-ext-diff", "-U0"];

export const SENSITIVE_STORE_PATHSPECS = [".phren-import-*/*", ".env", "**/.env", "*.pem", "*.key", ".config/auth-profiles.json"];

/**
 * Files phren is allowed to auto-stage in a team store. Anything not in this
 * list (notably `.runtime/`, secrets, build output) is skipped on session-stop
 * and `push_changes`.
 */
export const TEAM_STORE_PATHSPECS = [
  "*/journal/*",
  "*/truths.md",
  "*/FINDINGS.md",
  "*/FINDINGS.md.bak",
  "*/summary.md",
  "*/review.md",
  "*/AGENTS.md",
  "*/topic-config.json",
  "*/phren.project.yaml",
  "*/reference/**",
  "*/skills/**",
  "*/notes/**",
  ":(top,glob)*/dreams/????????T??????Z-??????.json",
  ":(top,glob)*/dreams/decisions/*/[0-9]*-????????-????-????-????-????????????.json",
  ".phren-team.yaml",
] as const;

/** A checkout with a team bootstrap file is shared, whoever is asking. */
export function isTeamStore(cwd: string, team?: boolean): boolean {
  return team ?? fs.existsSync(path.join(cwd, ".phren-team.yaml"));
}

const LIST_STAGED = ["diff", "--cached", "--name-only", "--no-renames", "-z"];
const STORE_EXCLUSIONS = [EXCLUDE_STORE_LOCKS, ...SENSITIVE_STORE_PATHSPECS.map(spec => `:(exclude)${spec}`)];

/** A merge commit always takes the entire index. Ask Git to apply the same pathspecs as add. */
export async function canCommitStoreIndex(cwd: string, git: RunStoreGit, team?: boolean): Promise<boolean> {
  const all = await git(cwd, LIST_STAGED);
  if (!all.ok) return false;
  const specs = isTeamStore(cwd, team) ? TEAM_STORE_PATHSPECS : ["."];
  const allowed = await git(cwd, [...LIST_STAGED, "--", ...specs, ...STORE_EXCLUSIONS]);
  return allowed.ok && allowed.output === all.output;
}

// withFileLock writes PID and time. tryFileLock adds a random ownership token.
const LOCK_CONTENT = /^\d+\n\d+(?:\n\d+(?:\.\d+)?(?:e-\d+)?(?:\nenv=[^\n]*)?)?$/;
const INCOMPLETE_LOCK = /^(?:\d+\n)?$/;

/** Only inspect untracked lock candidates Git could add. Never follow a symlink
 * or reclaim an unrelated lockfile. tryFileLock checks for a live owner. */
async function recoverStoreLocks(cwd: string, git: RunStoreGit): Promise<void> {
  const locks = await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--", "*.lock"]);
  if (!locks.ok) return;
  for (const file of locks.output.split("\0").filter(Boolean)) {
    const lock = path.join(cwd, file);
    try {
      const stat = fs.lstatSync(lock);
      if (!stat.isFile() || stat.size > 128) continue;
      const contents = fs.readFileSync(lock, "utf8");
      if (!LOCK_CONTENT.test(contents) && !(file.endsWith(".md.lock") && INCOMPLETE_LOCK.test(contents))) continue;
      tryFileLock(lock.slice(0, -5))?.();
    } catch { /* A writer can release its lock during the scan. Add still excludes it. */ }
  }
}

/** Stage what phren may commit: everything in a personal store, only the shared paths in a team store. */
export async function stageStoreWrites(cwd: string, git: RunStoreGit, team?: boolean): Promise<GitResult> {
  await recoverStoreLocks(cwd, git);
  if (isTeamStore(cwd, team)) {
    // One at a time: a single pathspec that matches nothing would abort the whole add.
    for (const spec of TEAM_STORE_PATHSPECS) {
      const add = await git(cwd, ["add", "--sparse", "--", spec, EXCLUDE_STORE_LOCKS]);
      if (add.ok) continue;
      const reason = (add.stderr || add.error || "").trim();
      if (!reason.endsWith(`fatal: pathspec '${spec}' did not match any files`)) return add;
    }
  } else {
    const add = await git(cwd, ["add", "--sparse", "-A", "--", ".", EXCLUDE_STORE_LOCKS]);
    if (!add.ok) return add;
  }
  return git(cwd, ["reset", "HEAD", "--", ...SENSITIVE_STORE_PATHSPECS]);
}

/** The one automatic commit of local writes: never during an unfinished Git operation, never with conflict markers. */
export async function commitLocalStoreWrites(cwd: string, git: RunStoreGit, message: string, team?: boolean): Promise<{ committed: boolean; error?: string }> {
  const busy = await storeAutoCommitBlocker(cwd);
  if (busy) return { committed: false, error: busy };
  const add = await stageStoreWrites(cwd, git, team);
  if (!add.ok) return { committed: false, error: add.error || "git add failed" };
  const staged = await git(cwd, LIST_STAGED);
  if (!staged.ok) return { committed: false, error: staged.error || "git diff failed" };
  let files = staged.output.split("\0").filter(Boolean);
  let only: string[] = [];
  if (isTeamStore(cwd, team) || files.some(file => /\.[^/]*\.lock$/i.test(file))) {
    // Something else may already be staged in the shared checkout: leave it staged and out of the commit.
    const specs = isTeamStore(cwd, team) ? TEAM_STORE_PATHSPECS : ["."];
    const shared = await git(cwd, [...LIST_STAGED, "--", ...specs, ...STORE_EXCLUSIONS]);
    if (!shared.ok) return { committed: false, error: shared.error || "git diff failed" };
    const allowed = shared.output.split("\0").filter(Boolean);
    if (allowed.length < files.length) only = ["--only", "--", ...allowed.map((file) => `:(literal)${file}`)];
    files = allowed;
  }
  if (!files.length) return { committed: false };
  const blocked = await storeAutoCommitBlocker(cwd, () => git(cwd, STAGED_DIFF));
  if (blocked) return { committed: false, error: blocked };
  const commit = await git(cwd, ["-c", "commit.gpgsign=false", "commit", "-m", storeCommitMessage(message), ...only]);
  return commit.ok ? { committed: true } : { committed: false, error: commit.error || "git commit failed" };
}

async function conflictedPaths(cwd: string, git: RunStoreGit): Promise<string[]> {
  const result = await git(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"]);
  return result.ok ? result.output.split("\0").filter(Boolean) : [];
}

const ABORTED_CONFLICT = "Merge aborted; manual resolution is required for: ";

function recordMergeConflicts(cwd: string, conflictFiles?: string[]): void {
  try {
    const previous = getRuntimeHealth(cwd).lastSync;
    if (JSON.stringify(previous?.conflictFiles) === JSON.stringify(conflictFiles)) return;
    const clearLastError = !conflictFiles && previous?.lastError?.startsWith(ABORTED_CONFLICT);
    updateRuntimeHealth(cwd, { lastSync: {
      conflictFiles,
      ...(clearLastError ? { lastError: undefined, lastErrorAt: undefined } : {}),
    } });
  } catch (err) { debugLog(`store merge conflict status: ${errorMessage(err)}`); }
}

async function abortMerge(cwd: string, git: RunStoreGit): Promise<boolean> {
  if (inProgressGitOperation(cwd) !== "merge") return true;
  const aborted = await git(cwd, ["merge", "--abort"]);
  if (aborted.ok) return true;
  const reset = await git(cwd, ["reset", "--merge", "ORIG_HEAD"]);
  return reset.ok && inProgressGitOperation(cwd) !== "merge";
}

/** Our lock kept Git from removing the folder of a deleted file. Empty, it would pass for a project. */
function removeEmptyFolders(cwd: string, file: string): void {
  if (fs.existsSync(path.join(cwd, file))) return;
  for (let folder = path.dirname(file); folder !== "."; folder = path.dirname(folder)) {
    try { fs.rmdirSync(path.join(cwd, folder)); } catch { return; }
  }
}

/**
 * The store Git lock serializes syncs, but a content writer takes only its
 * file's lock. Take the affected locks before Git checks or changes the
 * worktree, through resolution and any abort. Never wait for a writer while
 * holding another lock. For abandoned merges the index already lists the
 * paths Git may restore. Disable rename detection to cover both names.
 */
export async function lockMergeFiles(cwd: string, git: RunStoreGit, target?: string) {
  const changes = await git(cwd, ["diff", "--no-renames", "--name-status", "-z",
    ...(target ? ["HEAD", target] : ["--cached", "HEAD"]), "--"]);
  if (!changes.ok) throw new Error("Cannot list the files Git may change. Retry sync.");
  // With renames off, each status is followed by exactly one literal path.
  const files = changes.output.split("\0").filter((_, i) => i % 2 === 1).sort();
  const releases: (() => void)[] = [];
  const held = new Set<string>();
  const release = () => {
    for (const unlock of releases.reverse()) unlock();
    for (const file of files) removeEmptyFolders(cwd, file);
  };
  try {
    for (const file of files) {
      // Incoming paths may not exist here yet. Never create their locks
      // through a symlink or let stale-lock cleanup remove unrelated data.
      let parent = cwd;
      for (const part of file.split("/").slice(0, -1)) {
        parent = path.join(parent, part);
        if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new Error(`Cannot lock ${file} through a symlink. Check the store and retry.`);
        }
      }
      const fullPath = path.join(cwd, file);
      const lock = fullPath + ".lock";
      const stat = fs.lstatSync(lock, { bigint: true, throwIfNoEntry: false });
      if (stat) {
        // The other spelling of a case-only rename may be our own lock.
        if (held.has(`${stat.dev}:${stat.ino}`)) continue;
        const contents = stat.isFile() && stat.size <= 128 ? fs.readFileSync(lock, "utf8") : undefined;
        if (contents === undefined || (!INCOMPLETE_LOCK.test(contents) && !LOCK_CONTENT.test(contents))) {
          throw new Error(`Cannot use ${file}.lock as a lock. Check the file and retry.`);
        }
      }
      const unlock = tryFileLock(fullPath);
      if (!unlock) {
        release();
        return undefined;
      }
      releases.push(unlock);
      const owned = fs.lstatSync(lock, { bigint: true });
      held.add(`${owned.dev}:${owned.ino}`);
    }
    return release;
  } catch (err) {
    release();
    throw err;
  }
}

/**
 * Fetch and integrate a store's configured upstream without rebasing local
 * commits. Known store files are resolved by conflict-resolve.ts. A conflict
 * that needs a person aborts the merge and stays visible until a later retry
 * integrates the upstream.
 */
export async function mergeStoreUpstream(cwd: string, options: StoreMergeOptions): Promise<StoreMergeResult> {
  const { git } = options;
  const operation = inProgressGitOperation(cwd);
  if (operation) {
    const recovery = gitOperationRecovery(operation);
    return {
      status: "busy",
      detail: `The store already has a Git operation in progress (${operation}). Run '${recovery}' in the store before syncing again.`,
    };
  }

  const branch = await git(cwd, ["symbolic-ref", "--quiet", "HEAD"]);
  if (!branch.ok) return { status: "error", detail: "No branch is checked out." };

  let committedLocalWrites = false;
  if (options.commitLocalWrites !== false) {
    const saved = await commitLocalStoreWrites(cwd, git, options.commitMessage ?? "auto-save phren (store sync)", options.team);
    if (saved.error) return { status: "error", detail: `Cannot commit local store writes: ${saved.error}` };
    committedLocalWrites = saved.committed;
  }

  const refs = await git(cwd, ["for-each-ref", "--format=%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream)", branch.output]);
  const [remote, remoteRef, trackingRef] = refs.output.split("\t");
  if (!refs.ok || !remote || !remoteRef || !trackingRef) {
    return {
      status: "unchanged",
      detail: committedLocalWrites ? "Committed local store writes; no tracking remote is configured." : "No tracking remote is configured.",
      committedLocalWrites,
    };
  }

  const tracked = await git(cwd, ["rev-parse", "--verify", trackingRef]);
  if (!options.advertisedHead || !tracked.ok || tracked.output !== options.advertisedHead) {
    const fetched = await git(cwd, ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--", remote, `${remoteRef}:${trackingRef}`]);
    if (!fetched.ok) return { status: "error", detail: `Fetch failed: ${firstLine(fetched.error, 400) || "unknown Git error"}`, committedLocalWrites };
  }

  const target = await git(cwd, ["rev-parse", "--verify", trackingRef]);
  if (!target.ok || !target.output) return { status: "error", detail: "Cannot read the fetched tracking branch.", committedLocalWrites };

  if ((await git(cwd, ["merge-base", "--is-ancestor", target.output, "HEAD"])).ok) {
    recordMergeConflicts(cwd);
    return {
      status: "unchanged",
      detail: committedLocalWrites ? "Committed local store writes; the store already contains the remote changes." : "The store already contains the remote changes.",
      committedLocalWrites,
    };
  }

  const canFastForward = (await git(cwd, ["merge-base", "--is-ancestor", "HEAD", target.output])).ok;
  // Both sides moved: keep the local history reachable before merging into it.
  let backupRef: string | undefined;
  if (!canFastForward) {
    const ref = `${BACKUP_REF_PREFIX}${Date.now()}`;
    if (!(await git(cwd, ["update-ref", ref, "HEAD"])).ok) {
      return { status: "error", detail: "Cannot keep a backup of the store's history before merging.", committedLocalWrites };
    }
    backupRef = ref;
  }
  let release;
  try { release = await lockMergeFiles(cwd, git, target.output); }
  catch (err) { return { status: "error", detail: errorMessage(err), committedLocalWrites }; }
  if (!release) return { status: "busy", detail: "A store file is being written. Retry sync.", committedLocalWrites };
  try {
    return await integrateStore(cwd, git, target.output, committedLocalWrites, backupRef);
  } finally { release(); }
}

async function integrateStore(cwd: string, git: RunStoreGit, target: string, committedLocalWrites: boolean, backupRef?: string): Promise<StoreMergeResult> {
  const canFastForward = !backupRef;
  const merged = await git(cwd, canFastForward
    ? ["merge", "--ff-only", target]
    : ["-c", "commit.gpgsign=false", "merge", "--no-edit", target]);
  if (merged.ok) {
    recordMergeConflicts(cwd);
    return {
      status: "updated",
      detail: canFastForward ? "Store fast-forwarded to the remote." : "Store merged with the remote.",
      committedLocalWrites,
      ...(backupRef ? { backupRef } : {}),
    };
  }

  const initialConflicts = await conflictedPaths(cwd, git);
  if (initialConflicts.length === 0 && inProgressGitOperation(cwd) !== "merge") {
    return {
      status: "error",
      detail: `Merge failed before it started: ${merged.error || "unknown Git error"}`,
      committedLocalWrites,
    };
  }
  let mergeError = merged.error;
  let resolved = false;
  if (initialConflicts.length > 0) {
    try { resolved = resolveStoreConflicts(cwd).unresolved.length === 0; }
    catch (err) { mergeError = errorMessage(err); }
  }
  if (resolved) {
    const commit = await git(cwd, ["-c", "commit.gpgsign=false", "commit", "--no-edit"]);
    if (commit.ok) {
      recordMergeConflicts(cwd);
      const retired: string[] = [], other: string[] = [];
      for (const file of initialConflicts) {
        (conflictStrategy(file) === "retired-tasks" ? retired : other).push(file);
      }
      if (retired.length) appendSyncLog(cwd, "store-merge", `resolved retired tasks using upstream: ${retired.join(", ")}`);
      return {
        status: "updated",
        detail: other.length ? `Store merged with the remote; resolved conflicts in ${other.join(", ")}.` : "Store merged with the remote.",
        conflicts: initialConflicts,
        committedLocalWrites,
        ...(backupRef ? { backupRef } : {}),
      };
    }
    mergeError = commit.error;
  }

  const conflicts = await conflictedPaths(cwd, git);
  const cleaned = await abortMerge(cwd, git);
  if (conflicts.length > 0) recordMergeConflicts(cwd, conflicts);
  if (!cleaned) {
    return {
      status: "error",
      detail: `Merge cleanup failed${conflicts.length ? ` after conflicts in: ${conflicts.join(", ")}` : ""}. Run 'git merge --abort' in the store.`,
      conflicts,
      committedLocalWrites,
    };
  }
  if (conflicts.length > 0) {
    return {
      status: "conflict",
      detail: ABORTED_CONFLICT + conflicts.join(", "),
      conflicts,
      committedLocalWrites,
    };
  }
  return {
    status: "error",
    detail: `Merge failed and was aborted: ${mergeError || "unknown Git error"}`,
    committedLocalWrites,
  };
}
