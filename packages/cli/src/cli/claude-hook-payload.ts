import * as fs from "node:fs";
import * as path from "node:path";

export interface ClaudeHookPayload { hook_event_name?: string; session_id?: string; transcript_path?: string; cwd?: string; source?: string }

export function readClaudeHookPayload(): ClaudeHookPayload | undefined {
  if (process.stdin.isTTY) return;
  try { return JSON.parse(fs.readFileSync(0, "utf8")) as ClaudeHookPayload; } catch { return; }
}

/**
 * Whether claude-unmanaged.ts has anything to decide, asked before loading it: it brings the fan-out launcher and
 * the Hook's transcript readers with it (~60 modules), and a session that is nobody's worker needs none of them.
 * A yes is not an answer, only a reason to load the real check.
 */
export function mayBeUnmanagedWorker(payload: ClaudeHookPayload | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return !!payload?.session_id && !env.PHREN_FANOUT_JOB && !env.PHREN_FANOUT_DIR
    && !!(env.CODEX_THREAD_ID || env.CODEX_SESSION_ID
      || (env.CLAUDE_CODE_SESSION_ID && env.CLAUDE_CODE_SESSION_ID !== payload.session_id));
}

export function hasUnmanagedJob(payload: ClaudeHookPayload | undefined, store: string): boolean {
  if (typeof payload?.session_id !== "string") return false;
  return fs.existsSync(path.join(store, ".runtime", "agent-fanouts", `claude-unmanaged-${payload.session_id}`));
}
