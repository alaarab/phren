import { type CpuInfo, cpus } from "node:os";
import { busyFraction } from "../heavy/cpu.js";
import type { Gpu } from "./gpus.js";

/**
 * The last hour of this computer, a point a minute, for the small lines in the
 * phone's overview (`GET /v1/resources?history=1`). Kept in memory only: it
 * starts empty after a Hook restart.
 */

export const HISTORY_EVERY_MS = 60_000;
export const HISTORY_POINTS = 60;

/** Whole percents, oldest first; null is a minute nobody measured. */
export interface ResourceHistoryAnswer {
  everySeconds: number;
  cpu: Array<number | null>;
  memory: Array<number | null>;
  gpus: Record<string, Array<number | null>>;
}

/** The share of all cores in use between two calls. */
export class CpuMeter {
  private last?: { at: number; cpus: CpuInfo[] };
  private value?: number;
  constructor(private readonly now: () => number = Date.now, private readonly read: () => CpuInfo[] = cpus) {}
  /** 0 to 1 since the call before; calls within a second share an answer, and the first has none. */
  busy(): number | undefined {
    const at = this.now();
    if (this.last && at - this.last.at < 1_000) return this.value;
    const next = this.read();
    const fraction = this.last ? busyFraction(this.last.cpus, next) : undefined;
    this.last = { at, cpus: next };
    this.value = fraction === undefined ? undefined : Math.round(fraction * 100) / 100;
    return this.value;
  }
  /** Moves the start of the next answer up, so it never averages over an old quiet hour. */
  renew(olderThanMs: number): void {
    if (!this.last || this.now() - this.last.at > olderThanMs) this.busy();
  }
}

interface Point { minute: number; cpu?: number; memory?: number; gpus: Record<string, number> }

const busyByCard = (gpus: readonly Gpu[]): Record<string, number> =>
  Object.fromEntries(gpus.flatMap(gpu => gpu.busyPercent === undefined ? [] : [[gpu.id, Math.round(gpu.busyPercent)]]));

export class ResourceHistory {
  private points: Point[] = [];
  constructor(private readonly now: () => number = Date.now) {}
  private minute(): number { return Math.floor(this.now() / HISTORY_EVERY_MS); }

  /** The cards of the minute that began at `at`, once they are read. Too late is a gap, never the wrong minute. */
  addGpus(at: number, gpus: readonly Gpu[] | undefined): void {
    const point = this.points.at(-1);
    if (point && gpus && point.minute === Math.floor(at / HISTORY_EVERY_MS) && Math.abs(this.now() - at) < HISTORY_EVERY_MS) point.gpus = busyByCard(gpus);
  }

  add(value: { cpu?: number; memory?: number; gpus?: readonly Gpu[] }): void {
    const minute = this.minute();
    const gpus = busyByCard(value.gpus ?? []);
    // A clock set back drops what now lies ahead of it.
    this.points = [...this.points.filter(p => p.minute < minute && p.minute > minute - HISTORY_POINTS),
      { minute, gpus, ...(value.cpu !== undefined ? { cpu: Math.round(value.cpu * 100) } : {}),
        ...(value.memory !== undefined ? { memory: Math.round(value.memory * 100) } : {}) }];
  }

  answer(): ResourceHistoryAnswer {
    const last = this.minute();
    const at = new Map(this.points.map(p => [p.minute, p]));
    const line = (pick: (p: Point) => number | undefined) =>
      Array.from({ length: HISTORY_POINTS }, (_, i) => { const p = at.get(last - HISTORY_POINTS + 1 + i); return (p && pick(p)) ?? null; });
    const ids = [...new Set(this.points.flatMap(p => Object.keys(p.gpus)))].slice(0, 16);
    return { everySeconds: HISTORY_EVERY_MS / 1000, cpu: line(p => p.cpu), memory: line(p => p.memory),
      gpus: Object.fromEntries(ids.map(id => [id, line(p => p.gpus[id])])) };
  }
}
