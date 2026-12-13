import { cpus, type CpuInfo } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

export function busyFraction(before: CpuInfo[], after: CpuInfo[]): number | undefined {
  if (before.length !== after.length) return undefined;
  let idle = 0, total = 0;
  for (const [index, cpu] of after.entries()) {
    for (const key of ["idle", "user", "nice", "sys", "irq"] as const) {
      const delta = cpu.times[key] - before[index].times[key];
      if (delta < 0) return undefined;
      total += delta;
      if (key === "idle") idle += delta;
    }
  }
  return total ? (total - idle) / total : undefined;
}

/** Darwin load includes waiting threads. Sample CPU ticks alongside the memory probes. */
export async function cpuUtilization(platform: NodeJS.Platform) {
  if (platform !== "darwin") return undefined;
  const before = cpus();
  await delay(250);
  return busyFraction(before, cpus());
}

/** Utilization saturates at one. Use the gauge's stressed threshold for load limits above one. */
export function placementLimit(limit: number, utilization?: number) {
  return utilization !== undefined && limit > 1 ? 0.9 : limit;
}
