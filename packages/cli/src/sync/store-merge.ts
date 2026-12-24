import { getRuntimeHealth, updateRuntimeHealth } from "../governance/policy.js";
import { storeCommitMessage } from "../machine-identity.js";
import { debugLog } from "../shared.js";
import { errorMessage } from "../utils.js";
import { conflictStrategy, resolveStoreConflicts } from "./conflict-resolve.js";
import { gitOperationRecovery, inProgressGitOperation, storeAutoCommitBlocker } from "./git-state.js";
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
}

/** The staged diff, added lines only, for `storeAutoCommitBlocker`. */
export const STAGED_DIFF = ["diff", "--cached", "--no-color", "--no-ext-diff", "-U0"];

export const SENSITIVE_STORE_PATHSPECS = [".env", "**/.env", "*.pem", "*.key", ".config/auth-profiles.json"];

async function commitLocalStoreWrites(cwd: string, git: RunStoreGit, message: string): Promise<{ committed: boolean; error?: string }> {
  const add = await git(cwd, ["add", "--sparse", "-A"]);
  if (!add.ok) return { committed: false, error: add.error || "git add failed" };
  await git(cwd, ["reset", "HEAD", "--", ...SENSITIVE_STORE_PATHSPECS]);
  const staged = await git(cwd, ["diff", "--cached", "--name-only"]);
  if (!staged.ok) return { committed: false, error: staged.error || "git diff failed" };
  if (!staged.output) return { committed: false };
  const blocked = await storeAutoCommitBlocker(cwd, () => git(cwd, STAGED_DIFF));
  if (blocked) return { committed: false, error: blocked };
  const commit = await git(cwd, ["-c", "commit.gpgsign=false", "commit", "-m", storeCommitMessage(message)]);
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
    const saved = await commitLocalStoreWrites(cwd, git, options.commitMessage ?? "auto-save phren (store sync)");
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
  const merged = await git(cwd, canFastForward
    ? ["merge", "--ff-only", target.output]
    : ["-c", "commit.gpgsign=false", "merge", "--no-edit", target.output]);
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
  if (initialConflicts.length > 0 && resolveStoreConflicts(cwd).unresolved.length === 0) {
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
