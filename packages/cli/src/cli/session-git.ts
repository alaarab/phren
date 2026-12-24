/**
 * Git helpers for session hooks.
 * Extracted from hooks-session.ts for modularity.
 */
import { execFile, execFileSync } from "child_process";
import * as path from "path";
import { EXEC_TIMEOUT_MS, debugLog } from "../shared.js";
import { errorMessage, runGit } from "../utils.js";
import { nonInteractiveGitEnv } from "../utils-helpers.js";
import { FileLockBusyError, withFileLock } from "../governance/locks.js";
import { runtimeFile } from "../phren-paths.js";
import { mergeStoreUpstream, type GitResult, type RunStoreGit } from "../sync/store-merge.js";
import { aheadBehind, appendSyncLog, logSyncOutcome, type AheadBehind } from "../sync/outcome.js";
import { activeStoreAuthFailure, authBackoffActive, isGitAuthFailure, storeAuthDetail, withStoreAuthBackoff } from "../sync/auth.js";

// ── Git context ─────────────────────────────────────────────────────────────

export interface GitContext {
  branch: string;
  changedFiles: Set<string>;
}

/**
 * Branch and changed files from one `git status`, not three git spawns: the
 * prompt hook runs this before every prompt, and each spawn cost ~30 ms.
 * No `--no-optional-locks`: status then writes back the stat info it
 * refreshed, and without that a stale index cost ~60 ms on every prompt.
 * Untracked files were never part of the set.
 */
export function getGitContext(cwd?: string): GitContext | null {
  if (!cwd) return null;
  const out = runGit(
    cwd,
    ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=no"],
    EXEC_TIMEOUT_MS,
    debugLog,
  );
  return out === null ? null : parseGitStatus(out);
}

/**
 * `getGitContext` without blocking: the prompt hook starts it before loading the index and reads it after,
 * so git's ~13 ms run beside the ~35 ms index load instead of after it.
 */
export function getGitContextAsync(cwd?: string): Promise<GitContext | null> {
  if (!cwd) return Promise.resolve(null);
  const args = ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=no"];
  return new Promise(resolve => {
    try {
      execFile("git", args, { cwd, encoding: "utf8", timeout: EXEC_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: nonInteractiveGitEnv() }, (error, stdout) => {
        if (error) { debugLog(`getGitContextAsync: git status failed in ${cwd}: ${errorMessage(error)}`); resolve(null); return; }
        resolve(parseGitStatus(stdout.trim()));
      });
    } catch (error: unknown) {
      debugLog(`getGitContextAsync: ${errorMessage(error)}`);
      resolve(null);
    }
  });
}

/** Parses `git status --porcelain=v2 --branch -z`. Paths are relative to the repository root. */
export function parseGitStatus(out: string): GitContext | null {
  const records = out.split("\0");
  let branch: string | null = null;
  const changedFiles = new Set<string>();
  const add = (file: string) => {
    if (!file) return;
    changedFiles.add(file);
    const basename = path.basename(file);
    if (basename) changedFiles.add(basename);
  };
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.startsWith("# branch.head ")) {
      const head = record.slice("# branch.head ".length).trim();
      branch = head === "(detached)" ? "HEAD" : head;
      continue;
    }
    // Ordinary (1), renamed or copied (2) and unmerged (u) entries carry 8, 9
    // and 10 fields before the path; a rename's original path is the next record.
    const fields = record[0] === "1" ? 8 : record[0] === "2" ? 9 : record[0] === "u" ? 10 : 0;
    if (!fields || record[1] !== " ") continue;
    add(record.split(" ").slice(fields).join(" "));
    if (record[0] === "2") i++;
  }
  return branch ? { branch, changedFiles } : null;
}

// ── Git command helpers ─────────────────────────────────────────────────────

function isTransientGitError(message: string): boolean {
  return /(timed out|connection|network|could not resolve host|rpc failed|429|502|503|504|service unavailable)/i.test(message);
}

function shouldRetryGitCommand(args: string[]): boolean {
  const cmd = args[0] || "";
  return cmd === "push" || cmd === "pull" || cmd === "fetch";
}

async function runBestEffortGitCommand(args: string[], cwd: string): Promise<GitResult> {
  const retries = shouldRetryGitCommand(args) ? 2 : 0;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const output = execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        env: nonInteractiveGitEnv(),
      }).trim();
      return { ok: true, output };
    } catch (err: unknown) {
      const message = errorMessage(err);
      if (attempt < retries && !isGitAuthFailure(message) && isTransientGitError(message)) {
        const delayMs = 500 * (attempt + 1);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      const stderr = (err as { stderr?: unknown } | null)?.stderr;
      return { ok: false, output: "", error: message, stderr: typeof stderr === "string" ? stderr : undefined };
    }
  }
  return { ok: false, output: "", error: "git command failed" };
}

const guardedSessionGit = withStoreAuthBackoff((cwd, args) => runBestEffortGitCommand(args, cwd));
export async function runBestEffortGit(args: string[], cwd: string): Promise<{ ok: boolean; output?: string; error?: string }> {
  return guardedSessionGit(cwd, args);
}

/**
 * True when local HEAD and the tracking branch share no common ancestor.
 *
 * This is what happens when a store's remote is re-initialized: every
 * an ordinary pull cannot reconcile it, and the next commit re-enters the
 * same loop forever. A generic "pull failed" sends the user chasing
 * network problems, so it is worth naming — no retry will ever fix it.
 *
 * Returns false when there is no upstream, or when git cannot answer; callers
 * treat that as "some other failure" and report the raw error instead.
 */
export async function hasUnrelatedHistories(cwd: string): Promise<boolean> {
  const upstream = await runBestEffortGit(["rev-parse", "--abbrev-ref", "@{upstream}"], cwd);
  if (!upstream.ok || !upstream.output) return false;

  // Make sure we are comparing against what the remote actually has now.
  await runBestEffortGit(["fetch", "--quiet"], cwd);

  const localHead = await runBestEffortGit(["rev-parse", "HEAD"], cwd);
  const remoteHead = await runBestEffortGit(["rev-parse", upstream.output.trim()], cwd);
  if (!localHead.ok || !remoteHead.ok || !localHead.output || !remoteHead.output) return false;

  // `merge-base` exits non-zero with no output when the two commits are
  // unrelated, which is exactly the signal we want.
  const mergeBase = await runBestEffortGit(["merge-base", localHead.output.trim(), remoteHead.output.trim()], cwd);
  return !mergeBase.ok || !mergeBase.output?.trim();
}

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

export async function countUnsyncedCommits(cwd: string): Promise<number> {
  const upstream = await runBestEffortGit(["rev-parse", "--abbrev-ref", "@{upstream}"], cwd);
  if (!upstream.ok || !upstream.output) {
    const allCommits = await runBestEffortGit(["rev-list", "--count", "HEAD"], cwd);
    if (!allCommits.ok || !allCommits.output) return 0;
    const parsed = Number.parseInt(allCommits.output.trim(), 10);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  const ahead = await runBestEffortGit(["rev-list", "--count", `${upstream.output.trim()}..HEAD`], cwd);
  if (!ahead.ok || !ahead.output) return 0;
  const parsed = Number.parseInt(ahead.output.trim(), 10);
  return Number.isNaN(parsed) ? 0 : parsed;
}

const runSessionStoreGit: RunStoreGit = (cwd, args) => runBestEffortGitCommand(args, cwd);

interface SessionPull {
  ok: boolean;
  /** Another Phren Git operation held the store, so nothing was tried. */
  skipped?: boolean;
  output?: string;
  error?: string;
  counts?: AheadBehind;
}

/** Startup pulls share the store's Git lock and never rewrite local commits. */
export async function pullAtSessionStart(cwd: string, git: RunStoreGit = runSessionStoreGit, now = Date.now()): Promise<SessionPull> {
  const result = await pullAtSessionStartUnlogged(cwd, git, now);
  const counts = await aheadBehind(cwd, git);
  if (result.skipped) appendSyncLog(cwd, "session-start-pull", `skipped ${result.output}`);
  else logSyncOutcome(cwd, "session-start-pull", { ok: result.ok, detail: result.ok ? result.output : result.error, counts });
  return counts ? { ...result, counts } : result;
}

async function pullAtSessionStartUnlogged(cwd: string, git: RunStoreGit, now: number): Promise<SessionPull> {
  let locked = false;
  try {
    return await withFileLock(runtimeFile(cwd, "git-op"), async () => {
      locked = true;
      const auth = activeStoreAuthFailure(cwd);
      if (authBackoffActive(auth, now)) return { ok: false, error: storeAuthDetail(auth!) };
      const result = await mergeStoreUpstream(cwd, {
        git: withStoreAuthBackoff(git, () => now),
        commitMessage: "auto-save phren (session start)",
      });
      return result.status === "updated" || result.status === "unchanged"
        ? { ok: true, output: result.detail }
        : { ok: false, error: result.detail };
    });
  } catch (err: unknown) {
    if (!locked && err instanceof FileLockBusyError) return { ok: true, skipped: true, output: "another Phren Git operation is running" };
    return { ok: false, error: errorMessage(err) };
  }
}

export async function recoverPushConflict(cwd: string): Promise<{ ok: boolean; detail: string; pullStatus: "ok" | "error"; pullDetail: string }> {
  const merged = await mergeStoreUpstream(cwd, { git: withStoreAuthBackoff(runSessionStoreGit), commitLocalWrites: false });
  if (merged.status !== "updated" && merged.status !== "unchanged") {
    return { ok: false, detail: merged.detail, pullStatus: "error", pullDetail: merged.detail };
  }
  const retryPush = await runBestEffortGit(["push"], cwd);
  return {
    ok: retryPush.ok,
    detail: retryPush.ok ? "commit pushed after merging remote changes" : (retryPush.error || "push failed after merging remote changes"),
    pullStatus: "ok",
    pullDetail: merged.detail,
  };
}
