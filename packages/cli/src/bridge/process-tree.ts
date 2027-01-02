import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { execProbe } from "./probe-processes.js";

interface Row { parent: number; start: string; command: string; /** On a processor, or next in line for one: a shell at its prompt sleeps. */ computing?: boolean }

/** One snapshot keeps parentage even if TERM immediately orphans a child. */
export async function processTable(): Promise<Map<number, Row>> {
  const { stdout } = await execProbe("ps", ["-axo", "pid=,ppid=,stat=,lstart=,comm="], { timeout: 3000, maxBuffer: 8 << 20 });
  const table = new Map<number, Row>();
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+((?:\S+\s+){4}\S+)\s+(.+)$/.exec(line);
    if (m && !m[3].startsWith("Z")) table.set(Number(m[1]), {
      parent: Number(m[2]), start: m[4].replace(/\s+/g, " "), command: m[5].split("/").pop()!, computing: m[3].startsWith("R"),
    });
  }
  if (!table.has(process.pid)) throw new Error("Could not inspect the process tree.");
  return table;
}

/** Linux ps derives wall time from boot time, which can shift during a
 * stop. Kernel start ticks remain stable even across clock corrections. */
export async function startTicks(pid: number): Promise<string | undefined> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export interface RootProcess { pid: number; start?: string }

export async function terminateTrees(roots: RootProcess[]): Promise<void> {
  if (!roots.length) return;
  let table = await processTable();
  const protectedIds = new Set([0, 1]);
  for (let pid = process.pid; pid && !protectedIds.has(pid); pid = table.get(pid)?.parent ?? 0) protectedIds.add(pid);
  const tracked = new Map<number, string>();
  for (const { pid, start } of roots) {
    const row = table.get(pid);
    if (!row || (start && row.start !== start)) continue;
    if (protectedIds.has(pid)) throw new Error("Refusing to stop the Hook or its ancestors.");
    tracked.set(pid, row.start);
  }

  const identities = new Map<number, string>();
  const signalled = new Set<number>();
  const deadline = Date.now() + 1200;
  while (tracked.size) {
    for (const [pid, start] of tracked) if (!table.has(pid) || (process.platform !== "linux" && table.get(pid)?.start !== start)) tracked.delete(pid);
    if (identities.size) {
      await Promise.all([...tracked.keys()].map(async pid => {
        if (await startTicks(pid) !== identities.get(pid)) tracked.delete(pid);
      }));
    }
    // Pick up children born during shutdown too, including new process groups.
    const children = new Map<number, number[]>();
    for (const [pid, { parent }] of table) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent)!.push(pid);
    }
    for (const pid of tracked.keys()) for (const child of children.get(pid) ?? []) {
      if (!protectedIds.has(child) && !identities.has(child)) tracked.set(child, table.get(child)!.start);
    }
    if (process.platform === "linux") {
      await Promise.all([...tracked.keys()].filter(pid => !identities.has(pid)).map(async pid => {
        const ticks = await startTicks(pid);
        if (ticks) identities.set(pid, ticks);
        else tracked.delete(pid);
      }));
    }
    if (!tracked.size) return;
    const force = Date.now() >= deadline;
    for (const pid of [...tracked.keys()].reverse()) {
      if (!force && signalled.has(pid)) continue;
      try { process.kill(pid, force ? "SIGKILL" : "SIGTERM"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      signalled.add(pid);
    }
    if (Date.now() > deadline + 2000) throw new Error("Could not confirm process tree exit.");
    await delay(80);
    table = await processTable();
  }
}
