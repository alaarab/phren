import path from "node:path";
import { z } from "zod";
import { getProjectDirs } from "../shared.js";
import { BridgeError } from "./protocol.js";
import {
  SCHEDULE_EVERY, SCHEDULE_HARNESSES, SCHEDULE_NOTIFY, SCHEDULE_SESSIONS, WEEKDAYS,
  eventNameSchema, eventFiltersSchema, parseSchedule, readScheduleDocumentSync, withScheduleLock, writeScheduleDocumentSync, type Schedule,
} from "./schedule-format.js";

const optional = <T extends z.ZodType>(schema: T) => schema.nullable().optional();
const updateSchema = z.object({
  project: z.string().min(1).max(200),
  id: z.string().regex(/^[a-f0-9]{8}$/),
  expectedUpdatedAt: z.string().datetime({ offset: true }),
  changes: z.object({
    name: z.string().optional(), prompt: z.string().optional(), enabled: z.boolean().optional(),
    computer: z.string().optional(), harness: z.enum(SCHEDULE_HARNESSES).optional(),
    every: z.enum(SCHEDULE_EVERY).optional(),
    model: optional(z.string()), account: optional(z.string()),
    notify: optional(z.array(z.enum(SCHEDULE_NOTIFY))), projects: optional(z.array(z.string())),
    session: optional(z.enum(SCHEDULE_SESSIONS)), at: optional(z.string()),
    days: optional(z.array(z.enum(WEEKDAYS))), interval: optional(z.string()),
    once: optional(z.string()), cron: optional(z.string()),
    event: optional(eventNameSchema), filters: optional(eventFiltersSchema), coalesceSeconds: optional(z.number().int().min(0).max(86400)),
  }).strict(),
}).strict();

/** Merge only client edits into a fresh document under the CLI writers' lock. */
export async function updateScheduleRoute(store: string, body: unknown, approve: (project: string, schedule: Schedule) => void,
  rememberOnce?: (project: string, schedule: Schedule) => Promise<void>): Promise<{ ok: true; schedule: Schedule }> {
  let input: z.infer<typeof updateSchema>;
  try { input = updateSchema.parse(body); }
  catch (error) { throw new BridgeError(400, error instanceof Error ? error.message : "Invalid schedule update."); }
  const directory = getProjectDirs(store).find(dir => path.basename(dir).toLowerCase() === input.project.toLowerCase());
  if (!directory) throw new BridgeError(404, `Unknown project "${input.project}".`);
  if (rememberOnce) {
    const previous = readScheduleDocumentSync(directory).schedules.find(item => item.id === input.id);
    if (previous?.every === "once" && previous.updatedAt === input.expectedUpdatedAt) await rememberOnce(path.basename(directory), previous);
  }
  return withScheduleLock(directory, () => {
    const file = readScheduleDocumentSync(directory);
    // Keep raw siblings too: parsing can normalize duplicate days/notifications.
    const schedules = (file.document.schedules as Schedule[] | undefined) ?? [];
    const index = schedules.findIndex(schedule => schedule.id === input.id);
    if (index < 0) throw new BridgeError(404, `Schedule "${input.id}" was not found in ${input.project}.`);
    const current = schedules[index];
    if (current.updatedAt !== input.expectedUpdatedAt) {
      throw new BridgeError(409, "This schedule changed. Refresh it and try again.", { schedule: current });
    }
    const updated = { ...current };
    for (const [key, value] of Object.entries(input.changes)) {
      if (value === null) delete updated[key];
      else updated[key] = value;
    }
    let validated: Schedule;
    try { validated = parseSchedule(updated); }
    catch (error) { throw new BridgeError(400, error instanceof Error ? error.message : "Invalid schedule."); }
    updated.updatedAt = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString();
    schedules[index] = updated;
    approve(path.basename(directory), validated);
    writeScheduleDocumentSync(directory, schedules, file.document);
    return { ok: true, schedule: updated };
  });
}

/** Save a new definition on the receiving Hook, with the same writer lock as edits. */
export async function createScheduleRoute(store: string, body: unknown, approve: (project: string, schedule: Schedule) => void): Promise<{ ok: true; schedule: Schedule }> {
  const input = z.object({ project: z.string().min(1).max(200), schedule: z.record(z.string(), z.unknown()) }).strict().parse(body);
  const directory = getProjectDirs(store).find(dir => path.basename(dir).toLowerCase() === input.project.toLowerCase());
  if (!directory) throw new BridgeError(404, `Unknown project "${input.project}".`);
  let schedule: Schedule;
  try {
    const now = new Date().toISOString();
    schedule = parseSchedule({ ...input.schedule, createdAt: now, updatedAt: now });
  } catch (error) { throw new BridgeError(400, error instanceof Error ? error.message : "Invalid schedule."); }
  return withScheduleLock(directory, () => {
    const file = readScheduleDocumentSync(directory);
    const schedules = (file.document.schedules as Schedule[] | undefined) ?? [];
    if (schedules.some(item => item.id === schedule.id)) throw new BridgeError(409, "A schedule with this id already exists.");
    approve(path.basename(directory), schedule);
    writeScheduleDocumentSync(directory, [...schedules, schedule], file.document);
    return { ok: true, schedule };
  });
}
