/** One line per sync outcome in background-sync.log, and the words doctor and status show for it. */
import * as fs from "fs";
import * as path from "path";
import { runtimeFile } from "../phren-paths.js";
import { debugLog } from "../shared.js";
import { errorMessage } from "../utils.js";
import { scrubGitAuthText } from "./auth-diagnostics.js";

type RunGit = (cwd: string, args: string[]) => Promise<{ ok: boolean; output?: string; error?: string }>;

export interface AheadBehind { ahead: number; behind: number }

export function syncConflictSummary(count: number): string {
  return `Store sync stopped: ${count} ${count === 1 ? "file conflicts" : "files conflict"}`;
}

/** Commits on each side of the upstream, from the last fetched tracking ref. Undefined without an upstream. */
export async function aheadBehind(cwd: string, git: RunGit): Promise<AheadBehind | undefined> {
  try {
    const counts = await git(cwd, ["rev-list", "--left-right", "--count", "HEAD...@{u}"]);
    const match = counts.ok ? /^(\d+)\s+(\d+)$/.exec((counts.output ?? "").trim()) : null;
    return match ? { ahead: Number(match[1]), behind: Number(match[2]) } : undefined;
  } catch (err: unknown) {
    debugLog(`ahead/behind: ${errorMessage(err)}`);
    return undefined;
  }
}

/**
 * The line of an error that says what went wrong, bounded and without URL
 * credentials, for logs and one-line status text. Usually the first one; but
 * Node starts a failed command's message with "Command failed: <command>" and
 * puts Git's own words after it.
 */
export function firstLine(text: string | undefined, max = 200): string {
  const lines = scrubGitAuthText(text ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const command = lines[0]?.indexOf("Command failed: ") ?? -1;
  const reason = command < 0 ? undefined : gitReason(lines.slice(1));
  return (reason ? lines[0].slice(0, command) + reason : lines[0] ?? "").slice(0, max);
}

function gitReason(lines: string[]): string | undefined {
  const at = lines.findIndex((line) => /^(?:fatal|error):/i.test(line));
  // Over SSH this closes every failure; the line before it has the cause.
  if (at > 0 && /^fatal: Could not read from remote repository/i.test(lines[at])) return lines[at - 1];
  return lines[at] ?? lines[0];
}

export function formatCounts(counts: Partial<AheadBehind> | undefined): string {
  return counts && typeof counts.ahead === "number" && typeof counts.behind === "number"
    ? ` (ahead ${counts.ahead}, behind ${counts.behind})` : "";
}

/** Appends `[time] <source>: ok|failed <reason> (ahead N, behind M)` to the store's background-sync.log. */
export function logSyncOutcome(
  phrenPath: string,
  source: string,
  outcome: { ok: boolean; detail?: string; counts?: AheadBehind },
): void {
  // Long enough for a conflict detail to keep its whole file list.
  const reason = firstLine(outcome.detail, 1000);
  appendSyncLog(phrenPath, source, `${outcome.ok ? "ok" : "failed"}${reason ? ` ${reason}` : ""}${formatCounts(outcome.counts)}`);
}

export function appendSyncLog(phrenPath: string, source: string, detail: string): void {
  try {
    const logPath = runtimeFile(phrenPath, "background-sync.log");
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${source}: ${detail}\n`);
  } catch (err: unknown) { debugLog(`${source} log: ${errorMessage(err)}`); }
}

/**
 * What doctor's runtime-auto-save check says: a failure names its first
 * error line and the ahead/behind counts instead of only "sync-failed".
 */
export function describeAutoSave(
  autoSave: { status?: string; detail?: string; at?: string } | undefined,
  sync: { ahead?: number; behind?: number } | undefined,
): string {
  if (!autoSave?.status) return "no auto-save runtime record yet";
  const at = autoSave.at ? ` @ ${autoSave.at}` : "";
  if (autoSave.status === "sync-failed" || autoSave.status === "error") {
    const reason = firstLine(autoSave.detail);
    const label = autoSave.status === "sync-failed" ? "sync failed" : "auto-save failed";
    return `${label}${reason ? `: ${reason}` : ""}${formatCounts(sync)}${at}`;
  }
  return `last auto-save: ${autoSave.status}${at}`;
}
