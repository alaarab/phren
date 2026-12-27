import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
/** In the environment of a program and of everything it starts. */
export const STUDIO_JOB_ENV = "PHREN_STUDIO_JOB";
export interface StudioProcess { pid: number; group: number; /** The program itself, not a helper of it. */ leader: boolean }

export function signalProcess(pid: number, name: NodeJS.Signals): void {
  try { process.kill(pid, name); } catch { /* it ended by itself */ }
}

/**
 * The processes still working on a job, whichever Hook started them. A program
 * is known by its job's own request file in its arguments, a helper by the
 * variable it inherited; no process number is remembered, so none can be
 * mistaken after a crash or a reboot. Throws when the list cannot be read:
 * unknown is not the same as gone.
 */
export async function studioProcesses(job: string): Promise<StudioProcess[]> {
  const mac = process.platform === "darwin";
  const { stdout } = await exec("ps", [mac ? "-axwwE" : "-eww", "-o", "pid=,pgid=,args="], { timeout: 5_000, maxBuffer: 32 * 1024 * 1024 });
  const request = new RegExp(` --request .*/studio/jobs/${job}/request\\.json(?:\\s|$)`), marker = `${STUDIO_JOB_ENV}=${job}`;
  const found: StudioProcess[] = [];
  for (const line of stdout.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!row || Number(row[1]) === process.pid) continue;
    const pid = Number(row[1]), group = Number(row[2]), leader = pid === group && request.test(row[3]);
    if (leader || (mac ? row[3].split(/\s/).includes(marker)
      : (await readFile(`/proc/${pid}/environ`, "utf8").catch(() => "")).split("\0").includes(marker))) found.push({ pid, group, leader });
  }
  return found;
}

/** Ends everything that still works on a job, and returns when it is known to be gone or `givenUp` says so. */
export async function endStudioProcesses(job: string, options: { stopMs: number; retryMs: number; givenUp: () => boolean; list?: typeof studioProcesses }): Promise<void> {
  const list = options.list ?? studioProcesses, groups = new Set<number>();
  let asked: number | undefined, unknown = 0;
  while (!options.givenUp()) {
    let found: StudioProcess[] | undefined;
    try { found = await list(job); } catch {
      if (++unknown === 3) console.error("Studio: the list of running programs cannot be read, so no video starts until it can.");
    }
    if (found) {
      for (const { group, leader } of found) if (leader) groups.add(group);
      const force = asked !== undefined && Date.now() - asked >= options.stopMs;
      // The program goes first and may tidy up; then whatever it left in its group.
      if (force || !found.some(row => row.leader)) {
        for (const group of groups) signalProcess(-group, "SIGKILL");
        for (const { pid } of found) signalProcess(pid, "SIGKILL");
        if (!found.length) return;
      } else if (asked === undefined) {
        asked = Date.now();
        for (const { pid, leader } of found) if (leader) signalProcess(pid, "SIGTERM");
      }
    }
    await new Promise(resolve => setTimeout(resolve, found ? 100 : options.retryMs));
  }
}
