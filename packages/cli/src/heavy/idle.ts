import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { load, CORE_SCHEMA } from "js-yaml";
import { budgetFile } from "./budget.js";

export function idleWindow(file = budgetFile()) {
  try {
    const value = (load(readFileSync(file, "utf8"), { schema: CORE_SCHEMA }) as { idleMinutes?: number }).idleMinutes;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value * 60_000;
  } catch { /* No local setting. */ }
  return 20 * 60_000;
}

// ps reports cumulative CPU time, unlike %cpu which can average over the
// entire lifetime of a job. With -S, waited children roll up into the parent.
export function treeTimes(table: string, root: number) {
  const children = new Map<number, number[]>(), times = new Map<number, number>();
  for (const line of table.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s*$/.exec(line);
    if (!match) continue;
    const [, pid, parent, days, hours, minutes, seconds] = match;
    times.set(+pid, (Number(days || 0) * 24 + Number(hours || 0)) * 3600 + +minutes * 60 + +seconds);
    const list = children.get(+parent) ?? [];
    list.push(+pid);
    children.set(+parent, list);
  }
  if (!times.has(root)) throw new Error("Missing process counters");
  const tree = new Map<number, number>(), stack = [root];
  while (stack.length) {
    const pid = stack.pop()!;
    if (tree.has(pid)) continue;
    tree.set(pid, times.get(pid)!);
    stack.push(...children.get(pid) ?? []);
  }
  return tree;
}

export class Activity {
  private samples: { at: number; cpu: number }[] = [];
  private cpu = 0;
  constructor(private windowMs: number) {}

  output() { this.samples = []; }

  sample(at: number, times: Map<number, number>) {
    // Summing per-PID deltas would count a child twice when its parent
    // reaps it. Ignore small decreases from ps rounding at that boundary.
    this.cpu = Math.max(this.cpu, [...times.values()].reduce((sum, seconds) => sum + seconds, 0));
    this.samples.push({ at, cpu: this.cpu });
    while (this.samples.length > 1 && at - this.samples[1].at >= this.windowMs) this.samples.shift();
    const first = this.samples[0], elapsed = at - first.at;
    return elapsed >= this.windowMs && (this.cpu - first.cpu) * 1000 < elapsed * 0.01;
  }
}

export function monitorIdle(change: (idle: boolean) => void, inherited: boolean) {
  const windowMs = idleWindow(), activity = new Activity(windowMs);
  let stopped = false, pending = false, flagged = false;
  let writes = new Map<number, string>();
  const update = (idle: boolean) => {
    if (stopped || flagged === idle) return;
    try { change(idle); flagged = idle; } catch { /* Observations must never interrupt a job. */ }
  };
  const output = () => { activity.output(); update(false); };
  async function sample() {
    if (pending) return;
    pending = true;
    try {
      const probe = promisify(execFile)("ps", ["-S", "-axo", "pid=,ppid=,time="], { timeout: 5000, maxBuffer: 8 << 20 });
      const times = treeTimes((await probe).stdout, process.pid);
      if (probe.child.pid) times.delete(probe.child.pid);
      if (stopped) return;
      if (inherited) {
        // Preserve inherited terminal descriptors on Linux. wchar includes
        // writes to files too, so a job producing artifacts stays active.
        const next = new Map<number, string>();
        for (const pid of times.keys()) {
          if (pid === process.pid) continue;
          const count = /^wchar:\s*(\d+)/m.exec(readFileSync(`/proc/${pid}/io`, "utf8"))?.[1];
          if (!count) throw new Error("Missing write counter");
          if (count !== (writes.get(pid) ?? "0")) output();
          next.set(pid, count);
        }
        writes = next;
      }
      update(activity.sample(Date.now(), times));
    } catch { output(); }
    finally { pending = false; }
  }
  const timer = setInterval(sample, Math.max(1000, Math.min(30_000, windowMs / 10))).unref();
  void sample();
  return { output, stop() { stopped = true; clearInterval(timer); } };
}
