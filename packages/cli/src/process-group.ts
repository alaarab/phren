import { execFileSync, type ChildProcess } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

function output(command: string, args: string[], timeout = 1000) {
  return execFileSync(command, args, { encoding: "utf8", timeout, killSignal: "SIGKILL", windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim();
}

function procStat(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  return { zombie: fields[0] === "Z", group: Number(fields[2]), start: fields[19] };
}

// Windows retains the creator PID, so this finds immediate children after
// command exit but misses grandchildren once the intermediate process exits.
function windowsProcesses(pid: number, timeout = 3000, withBoot = false) {
  const lines = output("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; ${
    withBoot ? `"boot $((Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().Ticks)"; ` : ""
  }Get-CimInstance Win32_Process -Filter 'ProcessId=${pid} OR ParentProcessId=${pid}' | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToUniversalTime().Ticks)" }`], timeout)
    .split(/\r?\n/).filter(Boolean);
  const boot = withBoot ? lines.shift()?.split(" ")[1] : undefined;
  return { boot, rows: lines.map(row => {
    const [id, parent, start] = row.split(" ");
    return { pid: Number(id), parent: Number(parent), start };
  }) };
}

export interface ProcessIdentity { boot?: string; start?: string }

function probe(read: () => string | undefined) {
  try { return read() || undefined; } catch { return undefined; }
}

// A boot cannot change during the reader's lifetime. Retry a failed probe.
let boot: string | undefined;
function bootIdentity() {
  if (process.platform === "linux") return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return output("sysctl", ["-n", "kern.bootsessionuuid"]);
}

export function processStart(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  return probe(() => {
    if (process.platform === "linux") return procStat(pid).start;
    if (process.platform === "win32") return windowsProcesses(pid).rows.find(row => row.pid === pid)?.start;
    return output("ps", ["-o", "lstart=", "-p", String(pid)]);
  });
}

/** `timeout` is for Windows, where one PowerShell reads both parts: its first
 * start on a computer can take several seconds. */
export function processIdentity(pid: number, timeout = 3000): ProcessIdentity {
  if (process.platform === "win32") {
    let start: string | undefined;
    if (Number.isSafeInteger(pid) && pid > 0) probe(() => {
      const read = windowsProcesses(pid, timeout, !boot);
      boot ??= read.boot;
      return start = read.rows.find(row => row.pid === pid)?.start;
    });
    return { boot, start };
  }
  boot ??= probe(bootIdentity);
  return { boot, start: processStart(pid) };
}

function linuxGroup(pid: number, includeLeader: boolean) {
  let live = false;
  try {
    const rows = output("ps", ["-eo", "pid=,pgid=,stat="]);
    for (const row of rows.split("\n")) {
      const [member, group, state] = row.trim().split(/\s+/);
      if (!Number(member) || !Number(group) || !state) throw Error("Unsupported ps format");
      if (Number(group) !== pid || state.startsWith("Z")) continue;
      if (Number(member) === pid && !includeLeader) return false;
      live = true;
    }
    return live;
  } catch { /* Minimal ps or a timed-out snapshot. */ }
  live = false;
  let unknown = false;
  try {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const row = procStat(Number(name));
        if (row.group !== pid || row.zombie) continue;
        if (Number(name) === pid && !includeLeader) return false;
        live = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") unknown = true;
      }
    }
  } catch { return undefined; }
  return live || (unknown ? undefined : false);
}

/** A wall clock time as Windows writes a process's creation, two seconds earlier for a clock that is not exact. */
const windowsTicks = (ms: number) => String(BigInt(Math.floor(ms) - 2_000) * 10_000n + 621_355_968_000_000_000n);

/** Unknown is distinct from gone. Tickets can wait out an unreadable group,
 * but signal forwarding needs positive evidence. `since` is when the group was
 * started at the earliest: Windows gives a number out again while children of
 * its last holder still name it as their parent, some of them as long as the
 * computer runs. A leader that ended before its `start` was read has only that. */
export function groupRemaining(pid: number, includeLeader = false, start?: string, since?: number): boolean | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  if (process.platform === "win32") {
    try {
      const { rows } = windowsProcesses(pid);
      const leader = rows.find(row => row.pid === pid);
      if (leader) return includeLeader && (!start || start === leader.start);
      const earliest = start ?? (since ? windowsTicks(since) : undefined);
      return rows.some(row => row.parent === pid && (!earliest || row.start >= earliest));
    } catch { return undefined; }
  }
  try { process.kill(-pid, 0); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined;
  }
  if (includeLeader && start) {
    const current = processStart(pid);
    if (current && current !== start) return false;
  }
  if (process.platform === "linux") return linuxGroup(pid, includeLeader);
  if (includeLeader) return true;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? true : undefined; }
}

/** Inherited pipes can keep the wrapper alive after the command exits. */
export function boundOutputDrain(child: ChildProcess, ms = 10_000, onTimeout?: () => void) {
  child.once("exit", () => {
    const timer = setTimeout(() => {
      onTimeout?.();
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, ms);
    child.once("close", () => clearTimeout(timer));
  });
}

/** For a child spawned detached on POSIX. The leader can exit before its
 * descendants, even when they no longer have any of its pipes open. */
export function superviseGroup(child: ChildProcess, graceMs: number, onGroup?: (pid: number) => void | (() => void)) {
  const group = process.platform !== "win32" ? child.pid : undefined;
  if (child.pid) {
    const exited = onGroup?.(child.pid);
    if (exited) child.once("exit", exited);
  }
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
    async finished(waitForDescendants = true) {
      // Give descendants time to finish normally. Cancellation during this
      // window still gets its own grace period and escalation.
      if (waitForDescendants && group && !escalation) {
        const end = Date.now() + graceMs;
        for (; !escalation && Date.now() < end && groupRemaining(group);) await sleep(100);
      }
      if (!escalation) return;
      if (group) {
        // Allow time for the OS to reap killed processes after escalation.
        for (; Date.now() < deadline + 1_000 && groupRemaining(group);) await sleep(25);
      }
      clearTimeout(escalation);
    },
  };
}
