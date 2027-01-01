import type { ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

/** A detached POSIX child leads its own process group. Once reaped, its
 * PID must remain vacant: a new leader with that PID is not our group. */
export function groupRemaining(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false; }
  try { process.kill(-pid, 0); return true; } catch { return false; }
}

/** For a child spawned detached on POSIX. The leader can exit before its
 * descendants, even when they no longer have any of its pipes open. */
export function superviseGroup(child: ChildProcess, graceMs: number) {
  const group = process.platform !== "win32" ? child.pid : undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let deadline = 0;
  const send = (signal: NodeJS.Signals) => {
    try {
      if (!group) child.kill(signal);
      else if ((child.exitCode === null && child.signalCode === null) || groupRemaining(group)) process.kill(-group, signal);
    } catch { /* Already gone. */ }
  };
  return {
    stop(signal: NodeJS.Signals) {
      if (escalation) return;
      send(signal);
      deadline = Date.now() + graceMs;
      escalation = setTimeout(() => send("SIGKILL"), graceMs);
    },
    async finished() {
      if (!escalation) return;
      if (group) {
        // Allow time for the OS to reap killed processes after escalation.
        for (let left = deadline + 1_000 - Date.now(); left > 0 && groupRemaining(group); left -= 25) await sleep(25);
      }
      clearTimeout(escalation);
    },
  };
}
