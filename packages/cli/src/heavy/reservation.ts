import { z } from "zod";
import { readBudget, readPressure } from "./budget.js";
import { acquire, PRIORITIES } from "./slots.js";
import { workerCap } from "./worker-cap.js";

export const reservationSchema = z.object({
  id: z.string().uuid(), pool: z.enum(["workers", "heavy"]), workers: z.number().int().positive(),
  heavySlots: z.number().int().nonnegative(), minFreeBytes: z.number().nonnegative(), maxLoadPerCore: z.number().positive(),
}).strict();
export type Reservation = z.infer<typeof reservationSchema>;

// Reserve before launching the dispatch agent. Its command takes ownership
// under the same queue lock. A missing command expires after five minutes.
export async function reserve(input: unknown, label: string) {
  const request = reservationSchema.parse(input);
  const pressure = await readPressure(), budget = readBudget(pressure.totalBytes);
  budget.workers = Math.min(workerCap(budget.workers), request.workers);
  budget.heavySlots = Math.min(budget.heavySlots, request.heavySlots);
  budget.maxLoadPerCore = Math.min(budget.maxLoadPerCore, request.maxLoadPerCore);
  budget.minFreeBytes = Math.max(budget.minFreeBytes, request.minFreeBytes);
  return acquire({ pool: request.pool, priority: PRIORITIES.normal, label, budget, fleet: true,
    slots: request.pool === "workers" ? budget.workers : budget.heavySlots,
    pressure: async () => pressure, report: () => {}, timeoutMs: 0, reserve: request.id });
}
