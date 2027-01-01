import { execFileSync, type ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

/** A ticket can outlive its wrapper while the detached leader is still
 * running. After a known leader exit, a live PID instead means reuse. */
export function groupRemaining(pid: number, includeLeader = false): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || process.platform === "win32") return false;
  try { process.kill(-pid, 0); } catch { return false; }
  if (process.platform === "linux") {
    // Signal zero also finds unreaped zombies. Inspect the group in one
    // snapshot so a zombie leader neither hides nor counts as live work.
    try {
      const rows = execFileSync("ps", ["-eo", "pid=,pgid=,stat="], { encoding: "utf8", timeout: 1000 });
      let live = false;
      for (const row of rows.trim().split("\n")) {
        const [member, group, state] = row.trim().split(/\s+/);
        if (Number(group) !== pid || !state || state.startsWith("Z")) continue;
        if (Number(member) === pid && !includeLeader) return false;
        live = true;
      }
      return live;
    } catch { /* Fall back to the POSIX probes when ps is unavailable. */ }
  }
  if (includeLeader) return true;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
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
