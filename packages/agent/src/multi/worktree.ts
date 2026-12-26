import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs";

const WORKTREE_BASE = path.join(os.homedir(), ".phren-agent", "worktrees");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8", timeout: 30_000 }).trim();
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  agentId: string;
}

/** Create a git worktree for an agent. Returns the worktree path. */
export function createWorktree(cwd: string, agentId: string): WorktreeInfo {
  const safeName = `${agentId.replace(/[^a-zA-Z0-9-]/g, "-")}-${randomUUID()}`;
  const worktreePath = path.join(WORKTREE_BASE, safeName);
  const branch = `phren-agent/${safeName}`;

  try {
    fs.mkdirSync(WORKTREE_BASE, { recursive: true });
    git(cwd, "worktree", "add", "-b", branch, worktreePath);
  } catch (err) {
    throw new Error(`Could not create worktree ${worktreePath} (${branch}). ${err}`, { cause: err });
  }

  return { path: worktreePath, branch, agentId };
}

/** Ignored files would also be lost on removal. Treat an unknown state as dirty. */
export function hasWorktreeChanges(worktreePath: string): boolean {
  try {
    // Git can warn about unreadable directories while still exiting zero.
    const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "--ignored", "--ignore-submodules=none"],
      { cwd: worktreePath, stdio: "pipe", timeout: 30_000 });
    if (status.error || status.status !== 0 || status.stderr.length !== 0 || status.stdout.length !== 0) return true;
    // With -v, lowercase tags mean assume-unchanged and S means skip-worktree.
    return git(worktreePath, "ls-files", "-v", "-z").split("\0").some((entry) => /^[a-zS] /.test(entry));
  } catch {
    return true;
  }
}

/** Remove only a clean checkout still on its original, merged branch. */
export function removeWorktree(cwd: string, worktreePath: string, branch: string): void {
  if (hasWorktreeChanges(worktreePath)) throw new Error("Changes found or status unavailable.");
  if (git(worktreePath, "symbolic-ref", "HEAD") !== `refs/heads/${branch}`) throw new Error("Branch changed.");
  try {
    git(cwd, "merge-base", "--is-ancestor", `refs/heads/${branch}`, "HEAD");
  } catch (err) {
    throw new Error("Could not verify that the branch was merged.", { cause: err });
  }
  git(cwd, "worktree", "remove", worktreePath);
  git(cwd, "branch", "-d", branch);
}

/** Clean up all stale phren-agent worktrees. */
export function cleanupStaleWorktrees(cwd: string): void {
  try {
    git(cwd, "worktree", "prune");
  } catch { /* not a git repo */ }
}
