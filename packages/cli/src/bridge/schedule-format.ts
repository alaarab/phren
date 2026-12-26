import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as yaml from "js-yaml";
import { z } from "zod";
import type { SchedulePush, SchedulePushResult } from "./push.js";
import { atomicInPrivateDir, bridgeRoot, object } from "./protocol.js";
import { isValidProjectName } from "../utils-paths.js";
import { tryFileLock } from "../governance/locks.js";
import { logger } from "../logger.js";
import { isAccountSlug } from "./claude-accounts.js";

/** The schedules.yaml store: the schedule and run record shapes, validation,
 * the five time forms evaluated in local time and event triggers, and the run history file. */

export const SCHEDULE_EVERY = ["interval", "daily", "weekly", "once", "cron", "event"] as const;
export const SCHEDULE_HARNESSES = ["claude", "codex", "opencode", "copilot"] as const;
export const SCHEDULE_NOTIFY = ["start", "finish", "failure"] as const;
export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
/** `new` starts a session per firing; `reuse` types the prompt into the schedule's last session while it is still open. */
export const SCHEDULE_SESSIONS = ["new", "reuse"] as const;

export type ScheduleEvery = typeof SCHEDULE_EVERY[number];
export type ScheduleHarness = typeof SCHEDULE_HARNESSES[number];
export type ScheduleNotify = typeof SCHEDULE_NOTIFY[number];
export type Weekday = typeof WEEKDAYS[number];
export type ScheduleSession = typeof SCHEDULE_SESSIONS[number];
export const SCHEDULE_RUN_STATUSES = ["launched", "running", "blocked", "finished", "needs-you", "failed", "skipped"] as const;
export type ScheduleRunStatus = typeof SCHEDULE_RUN_STATUSES[number];
/** How a run ended: done, done but waiting on the owner's answer, or not done. */
/** `reply`: the run's final answer, when the harness's record of it could be read. */
export interface ScheduleRunOutcome { status: "finished" | "needs-you" | "failed"; reason?: string; reply?: string }

/** What a `quiet` schedule's run answers when the owner needs to hear nothing. */
export const QUIET_REPLY = "NOTHING_TO_REPORT";
/** The line the Hook adds to a `quiet` schedule's prompt. */
export function quietPrompt(prompt: string): string {
  return `${prompt.trimEnd()}\n\nOnly the owner's attention is scarce: if nothing here needs them, end with exactly ${QUIET_REPLY} and nothing else. Otherwise end with what they need to know, most important first, in a few plain sentences.`;
}
export function isQuietReply(reply: string | undefined): boolean {
  return reply !== undefined && reply.trim().replace(/[.!`*]+$/g, "").replace(/^[`*]+/, "").trim() === QUIET_REPLY;
}
/** The first line of a reply, short enough for a notification. */
export function replyHeadline(reply: string): string {
  const line = reply.split("\n").map(part => part.replace(/^[#>*\-\s]+/, "").trim()).find(Boolean) ?? "";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

export interface Schedule {
  id: string;
  name: string;
  enabled: boolean;
  computer: string;
  harness: ScheduleHarness;
  model?: string;
  /** Claude account id (a slug) the run uses; absent means the default account. */
  account?: string;
  notify?: ScheduleNotify[];
  /** Notify on finish only when the run has something to report (docs/schedules.md). */
  quiet?: boolean;
  /** Explicit targets; absent means the directory owning this schedule. */
  projects?: string[];
  /** Absent means `new`. */
  session?: ScheduleSession;
  every: ScheduleEvery;
  at?: string;
  days?: Weekday[];
  interval?: string;
  once?: string;
  cron?: string;
  event?: string;
  filters?: { path: string; equals: string | number | boolean | null }[];
  coalesceSeconds?: number;
  prompt: string;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

export interface ScheduleLaunchRecord {
  mode: "herdr" | "headless";
  workspaceId?: string;
  tabId?: string;
  paneId?: string;
  terminalId?: string;
  sessionId?: string;
  server?: string;
  jobDir?: string;
  /** The prompt went to the schedule's earlier session instead of a new one. */
  reused?: boolean;
}

export interface ScheduleRun {
  id: string;
  scheduleId: string;
  project: string;
  scheduleProject?: string;
  batchId?: string;
  startedAt: string;
  finishedAt?: string;
  status: ScheduleRunStatus;
  reason?: string;
  trigger?: { event: string; deliveryId: string };
  outcome?: "accepted" | "ignored" | "duplicate" | "coalesced";
  /** Only referenced scalar fields, capped and credential-redacted. */
  fields?: Record<string, string>;
  blockedStartupPrompt?: string;
  blockNotified?: boolean;
  /** A `quiet` schedule's run that had nothing to report, so no one was notified. */
  quiet?: boolean;
  notified?: boolean;
  notifyReason?: string;
  launch: ScheduleLaunchRecord;
}

export interface ScheduleLaunchResult {
  launch: ScheduleLaunchRecord;
  completion?: Promise<ScheduleRunOutcome>;
  /** Nothing was started: the reused session was busy, for this reason. */
  skipped?: string;
}

export interface ScheduleLaunchContext {
  schedule: Schedule;
  project: string;
  projectDir: string;
  cwd: string;
  runId: string;
  /** With `session: reuse`, the panes this target's earlier runs used, newest first: the newest still open is continued. */
  reuse?: ScheduleLaunchRecord[];
  blockedStartup?: (promptText: string) => void | Promise<void>;
}

export type ScheduleLauncher = ((context: ScheduleLaunchContext) => Promise<ScheduleLaunchResult>) & {
  close?: () => void;
  /** Reconcile a delivery even if a restart lost its target or schedule. */
  withdraw?: (runId: string, reason: string) => Promise<string | undefined>;
  /** Follows a run a previous Hook process launched and never saw finish. */
  resume?: (run: ScheduleRun, schedule: Schedule) => Promise<ScheduleRunOutcome>;
};
export interface SchedulePushSender { notify(value: SchedulePush): Promise<SchedulePushResult> }

export interface ScheduleStatus extends Schedule {
  project: string;
  nextRun: string | null;
  lastRun: Omit<ScheduleRun, "id" | "scheduleId" | "project"> | null;
  lastRuns: ScheduleRun[];
  running: boolean;
  /** Whether this computer owns the schedule: it runs it and answers Run now. */
  owned: boolean;
  /** Why this schedule can never fire, when something is wrong with its computer or source paths. */
  problems?: string[];
}

interface ScheduleDocument {
  document: Record<string, unknown>;
  schedules: Schedule[];
}

const scheduleId = z.string().regex(/^[a-f0-9]{8}$/);
const plain = (max: number) => z.string().min(1).max(max).refine(value => !/[\x00-\x08\x0b-\x1f\x7f]/.test(value));
const singleLine = (max: number) => z.string().min(1).max(max).refine(value => value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value));
const scheduleName = singleLine(80);
const timestamp = z.string().datetime({ offset: true });
const localTimestamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
const clockTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const schedulePath = (projectDir: string) => path.join(projectDir, "schedules.yaml");
export const runningStatuses = new Set<ScheduleRunStatus>(["launched", "running", "blocked"]);
const MAX_SCHEDULES = 64;
const MAX_RUNS = 2000;

function validateLocalTimestamp(value: string): string {
  localTimestamp.parse(value);
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(value)!;
  const parts = match.slice(1).map(Number), date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]));
  if (date.getUTCFullYear() !== parts[0] || date.getUTCMonth() !== parts[1] - 1 || date.getUTCDate() !== parts[2]
      || date.getUTCHours() !== parts[3] || date.getUTCMinutes() !== parts[4] || date.getUTCSeconds() !== parts[5]) {
    throw new Error(`Invalid local schedule time: ${value}`);
  }
  return value;
}

export function intervalMilliseconds(value: string): number {
  const match = /^(\d+)(m|h|d)$/.exec(value);
  if (!match || Number(match[1]) < 1) throw new Error("Interval must look like 30m, 6h, or 2d.");
  const unit = match[2] === "m" ? 60_000 : match[2] === "h" ? 3_600_000 : 86_400_000;
  const milliseconds = Number(match[1]) * unit;
  if (!Number.isSafeInteger(milliseconds)) throw new Error("Schedule interval is too large.");
  return milliseconds;
}

export const eventNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/);
export const payloadPathSchema = z.string().max(200).regex(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*|\.\d+)*$/)
  .refine(value => !value.split(".").some(part => ["__proto__", "prototype", "constructor"].includes(part)));
export const eventFiltersSchema = z.array(z.object({ path: payloadPathSchema,
  equals: z.union([z.string().max(1024), z.number().finite(), z.boolean(), z.null()]),
}).strict()).max(16);

export function parseSchedule(value: unknown): Schedule {
  const raw = object(value);
  const every = z.enum(SCHEDULE_EVERY).parse(raw.every);
  const computer = singleLine(200).parse(raw.computer);
  if (canonicalComputer(computer) === "any") throw new Error('Schedule computer "any" is not supported.');
  const schedule: Schedule = {
    ...raw,
    id: scheduleId.parse(raw.id),
    name: scheduleName.parse(raw.name),
    enabled: z.boolean().parse(raw.enabled),
    computer,
    harness: z.enum(SCHEDULE_HARNESSES).parse(raw.harness),
    every,
    prompt: plain(8000).parse(raw.prompt),
    createdAt: timestamp.parse(raw.createdAt),
    updatedAt: timestamp.parse(raw.updatedAt),
  };
  if (raw.projects !== undefined) schedule.projects = z.array(z.string().refine(isValidProjectName, "Invalid project slug."))
    .min(1).max(64).refine(projects => new Set(projects).size === projects.length, "Projects must be unique.").parse(raw.projects);
  if (raw.session !== undefined) schedule.session = z.enum(SCHEDULE_SESSIONS).parse(raw.session);
  if (raw.model !== undefined) schedule.model = singleLine(200).parse(raw.model);
  if (raw.account !== undefined) schedule.account = z.string().refine(isAccountSlug, "Account must be default or a lowercase slug.").parse(raw.account);
  if (raw.quiet !== undefined) schedule.quiet = z.boolean().parse(raw.quiet);
  if (raw.notify !== undefined) schedule.notify = z.array(z.enum(SCHEDULE_NOTIFY)).max(3).parse(raw.notify)
    .filter((kind, index, kinds) => kinds.indexOf(kind) === index);
  if (every === "daily" || every === "weekly") schedule.at = clockTime.parse(raw.at);
  if (every === "weekly") schedule.days = z.array(z.enum(WEEKDAYS)).min(1).max(7).parse(raw.days).filter((day, index, days) => days.indexOf(day) === index);
  if (every === "interval") { schedule.interval = singleLine(32).parse(raw.interval); intervalMilliseconds(schedule.interval); }
  if (every === "once") schedule.once = validateLocalTimestamp(singleLine(32).parse(raw.once));
  if (every === "cron") { schedule.cron = singleLine(200).parse(raw.cron); parseCron(schedule.cron); }
  if (every === "event") {
    schedule.event = eventNameSchema.parse(raw.event);
    if (raw.filters !== undefined) schedule.filters = eventFiltersSchema.parse(raw.filters);
    if (raw.coalesceSeconds !== undefined) schedule.coalesceSeconds = z.number().int().min(0).max(86400).parse(raw.coalesceSeconds);
  }
  return schedule;
}

export async function readScheduleDocument(projectDir: string): Promise<ScheduleDocument> {
  let text: string;
  try { text = await readFile(schedulePath(projectDir), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { document: { version: 1 }, schedules: [] };
    throw error;
  }
  return parseScheduleDocument(text);
}

/** Synchronous I/O for writers sharing a lock with synchronous store routes. */
export function readScheduleDocumentSync(projectDir: string): ScheduleDocument {
  let text: string;
  try { text = readFileSync(schedulePath(projectDir), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { document: { version: 1 }, schedules: [] };
    throw error;
  }
  return parseScheduleDocument(text);
}

export function parseScheduleDocument(text: string): ScheduleDocument {
  const document = object(yaml.load(text, { schema: yaml.CORE_SCHEMA }));
  if (document.version !== 1 && document.version !== 2) throw new Error("schedules.yaml must have version: 1 or 2.");
  if (!Array.isArray(document.schedules)) throw new Error("schedules.yaml must contain a schedules list.");
  if (document.schedules.length > MAX_SCHEDULES) throw new Error(`A project can have at most ${MAX_SCHEDULES} schedules.`);
  const schedules = document.schedules.map(parseSchedule);
  if (document.version === 1 && schedules.some(item => item.every === "event")) throw new Error("Event schedules require version: 2.");
  if (new Set(schedules.map(item => item.id)).size !== schedules.length) throw new Error("Schedule IDs must be unique within a project.");
  return { document, schedules };
}

const scheduleQueues = new Map<string, Promise<unknown>>();
const SCHEDULE_LOCK_WAIT_MS = 5_000;
/** Hold `<project>/schedules.yaml.lock` (one holder per file, in this process and
 * across processes) for one read, check and write, so two edits never
 * overwrite each other. */
export async function withScheduleLock<T>(projectDir: string, work: () => T | Promise<T>): Promise<T> {
  const file = path.resolve(schedulePath(projectDir));
  const previous = scheduleQueues.get(file) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    const deadline = Date.now() + SCHEDULE_LOCK_WAIT_MS;
    let release = tryFileLock(file);
    while (!release) {
      if (Date.now() >= deadline) throw new Error("schedules.yaml is being changed elsewhere. Try again.");
      await new Promise(resolve => setTimeout(resolve, 50));
      release = tryFileLock(file);
    }
    try {
      const result = work();
      // A synchronous writer must release before yielding: a store route
      // waiting synchronously on this lock otherwise stalls its owner too.
      return result instanceof Promise ? await result : result;
    } finally { release(); }
  });
  scheduleQueues.set(file, next);
  try { return await next; } finally { if (scheduleQueues.get(file) === next) scheduleQueues.delete(file); }
}

export async function writeScheduleDocument(projectDir: string, schedules: Schedule[], original: Record<string, unknown> = { version: 1 }): Promise<void> {
  await atomicInPrivateDir(schedulePath(projectDir), serializeScheduleDocument(schedules, original));
}

export function writeScheduleDocumentSync(projectDir: string, schedules: Schedule[], original: Record<string, unknown> = { version: 1 }): void {
  const text = serializeScheduleDocument(schedules, original), file = schedulePath(projectDir);
  mkdirSync(projectDir, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally {
    try { unlinkSync(temporary); } catch { /* already renamed or not created */ }
  }
}

export function serializeScheduleDocument(schedules: Schedule[], original: Record<string, unknown>): string {
  if (schedules.length > MAX_SCHEDULES) throw new Error(`A project can have at most ${MAX_SCHEDULES} schedules.`);
  schedules.forEach(parseSchedule);
  return yaml.dump({ ...original, version: schedules.some(item => item.every === "event") || original.version === 2 ? 2 : 1, schedules }, { lineWidth: 1000, noRefs: true, sortKeys: false });
}

export function canonicalComputer(value: string): string {
  const normalized = value.trim().toLowerCase();
  return normalized.endsWith(".local") ? normalized.slice(0, -".local".length) : normalized;
}

/** One computer's names differ only in punctuation across macOS ("Sam’s Mac mini",
 * "Sams-Mac-mini"), so letters and digits alone also match. */
function foldedComputer(value: string): string {
  return canonicalComputer(value).replace(/[^\p{L}\p{N}]/gu, "");
}

export function computerMatches(wanted: string, current: string): boolean {
  if (canonicalComputer(wanted) === canonicalComputer(current)) return true;
  const folded = foldedComputer(wanted);
  return folded !== "" && folded === foldedComputer(current);
}

export function scheduleNotifications(schedule: Schedule): Set<ScheduleNotify> {
  return new Set(schedule.notify ?? ["finish", "failure"]);
}

export function scheduleSessionRoute(schedule: Schedule, launch: ScheduleLaunchRecord): string | undefined {
  if (launch.mode !== "herdr" || !launch.server || !launch.workspaceId || !launch.tabId || !launch.paneId) return undefined;
  const route = Buffer.from(JSON.stringify({ server: launch.server, workspace: launch.workspaceId, tab: launch.tabId,
    pane: launch.paneId, source: schedule.harness })).toString("base64url");
  return `phren://session?route=${encodeURIComponent(route)}`;
}

interface CronField { values: number[]; wildcard: boolean }
interface ParsedCron { minute: CronField; hour: CronField; day: CronField; month: CronField; weekday: CronField }

function parseCronField(text: string, minimum: number, maximum: number, sunday = false): CronField {
  const values = new Set<number>(), wildcard = text.startsWith("*");
  for (const part of text.split(",")) {
    const [rangeText, stepText] = part.split("/");
    if (part.split("/").length > 2 || stepText !== undefined && !/^\d+$/.test(stepText)) throw new Error(`Invalid cron field: ${text}`);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1) throw new Error(`Invalid cron step: ${text}`);
    let start: number, end: number;
    if (rangeText === "*") { start = minimum; end = maximum; }
    else if (/^\d+$/.test(rangeText)) start = end = Number(rangeText);
    else {
      const range = /^(\d+)-(\d+)$/.exec(rangeText);
      if (!range) throw new Error(`Invalid cron field: ${text}`);
      start = Number(range[1]); end = Number(range[2]);
    }
    if (start < minimum || end > maximum || start > end) throw new Error(`Cron field is out of range: ${text}`);
    for (let value = start; value <= end; value += step) values.add(sunday && value === 7 ? 0 : value);
  }
  return { values: [...values].sort((left, right) => left - right), wildcard };
}

function parseCron(value: string): ParsedCron {
  const fields = value.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("Cron schedules need five fields.");
  return {
    minute: parseCronField(fields[0], 0, 59), hour: parseCronField(fields[1], 0, 23),
    day: parseCronField(fields[2], 1, 31), month: parseCronField(fields[3], 1, 12),
    weekday: parseCronField(fields[4], 0, 7, true),
  };
}

function cronDayMatches(cron: ParsedCron, date: Date): boolean {
  const day = cron.day.values.includes(date.getDate()), weekday = cron.weekday.values.includes(date.getDay());
  // Vixie cron, entry.c (DOM_STAR/DOW_STAR) and cron.c (find_jobs):
  // a leading star, even with a step, requires both day sets to match.
  return cron.day.wildcard || cron.weekday.wildcard ? day && weekday : day || weekday;
}

function nextCron(schedule: Schedule, after: Date): Date | null {
  const cron = parseCron(schedule.cron!);
  // The Gregorian weekday pattern repeats every 400 years. With two
  // restricted fields a weekday alone can match any day of the month.
  const days = cron.day.wildcard || cron.weekday.wildcard ? cron.day.values : Array.from({ length: 31 }, (_, i) => i + 1);
  const lengths = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const months = cron.month.values.filter(month => lengths[month - 1] >= days[0]);
  if (!months.length) return null;
  const first = after.getFullYear();
  for (let year = first; year <= first + 400; year++) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    if (!leap && months.length === 1 && months[0] === 2 && days[0] === 29) continue;
    for (const month of months) {
      if (year === first && month < after.getMonth() + 1) continue;
      const last = month === 2 && !leap ? 28 : lengths[month - 1];
      for (const day of days) {
        if (day > last) break;
        if (year === first && month === after.getMonth() + 1 && day < after.getDate()) continue;
        const date = new Date(year, month - 1, day);
        if (date.getDate() !== day || !cronDayMatches(cron, date)) continue;
        for (const hour of cron.hour.values) for (const minute of cron.minute.values) {
          const candidate = new Date(year, month - 1, day, hour, minute);
          if (candidate.getHours() === hour && candidate.getMinutes() === minute && candidate > after) return candidate;
        }
      }
    }
  }
  return null;
}

function nextDailyOrWeekly(schedule: Schedule, after: Date): Date | null {
  const [hour, minute] = schedule.at!.split(":").map(Number);
  const allowed = schedule.every === "weekly" ? new Set(schedule.days!.map(day => WEEKDAYS.indexOf(day))) : undefined;
  for (let offset = 0; offset < 370; offset++) {
    const candidate = new Date(after.getFullYear(), after.getMonth(), after.getDate() + offset, hour, minute);
    if (candidate.getHours() !== hour || candidate.getMinutes() !== minute || candidate <= after) continue;
    if (!allowed || allowed.has(candidate.getDay())) return candidate;
  }
  return null;
}

function localDate(value: string): Date | null {
  validateLocalTimestamp(value);
  const parts = value.match(/\d+/g)!.map(Number);
  const date = new Date(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]);
  return date.getFullYear() === parts[0] && date.getMonth() === parts[1] - 1 && date.getDate() === parts[2]
    && date.getHours() === parts[3] && date.getMinutes() === parts[4] && date.getSeconds() === parts[5] ? date : null;
}

export interface ScheduleOccurrence {
  startedAt: string;
  /** Local scheduled time, null for a periodic firing, absent in legacy history. */
  once?: string | null;
}

export function nextRun(schedule: Schedule, lastRun?: ScheduleRun | ScheduleOccurrence): Date | null {
  if (schedule.every === "event") return null;
  if (schedule.every === "once") {
    // A legacy run may have been started early. Only a recorded different
    // scheduled time proves that this is a new occurrence.
    if (lastRun && (!("once" in lastRun) || !lastRun.once || lastRun.once === schedule.once)) return null;
    return localDate(schedule.once!);
  }
  const after = new Date(lastRun?.startedAt ?? schedule.createdAt);
  if (!Number.isFinite(after.getTime())) return null;
  if (schedule.every === "interval") return new Date(after.getTime() + intervalMilliseconds(schedule.interval!));
  if (schedule.every === "cron") return nextCron(schedule, after);
  return nextDailyOrWeekly(schedule, after);
}

/** Summarize the newest firing of one owner's schedule, including old single runs. */
export function latestScheduleBatch(runs: ScheduleRun[]): { lastRun: ScheduleRun | undefined; lastRuns: ScheduleRun[] } {
  const latest = runs.at(-1);
  const lastRuns = latest ? runs.filter(run => latest.batchId ? run.batchId === latest.batchId : run.id === latest.id) : [];
  const priority: ScheduleRunStatus[] = ["blocked", "running", "launched", "failed", "needs-you", "finished", "skipped"];
  const representative = [...lastRuns].sort((a, b) => priority.indexOf(a.status) - priority.indexOf(b.status))[0];
  if (!representative) return { lastRun: undefined, lastRuns };
  const finishedAt = lastRuns.some(run => runningStatuses.has(run.status)) ? undefined
    : lastRuns.map(run => run.finishedAt).filter((time): time is string => Boolean(time)).sort().at(-1);
  return { lastRun: { ...representative, finishedAt }, lastRuns };
}

/** Max panes of one schedule `session: reuse` looks through, and tidies. */
const REUSE_PANES = 8;

/** The distinct Herdr panes a target's runs used, newest first, which `session: reuse` continues (the newest still open) and tidies (the older finished ones). */
export function reusableLaunches(runs: readonly ScheduleRun[]): ScheduleLaunchRecord[] {
  const seen = new Set<string>(), found: ScheduleLaunchRecord[] = [];
  for (let index = runs.length - 1; index >= 0 && found.length < REUSE_PANES; index--) {
    const launch = runs[index].launch;
    if (launch.mode !== "herdr" || !launch.server || !launch.workspaceId || !launch.tabId || !launch.paneId) continue;
    const key = [launch.server, launch.workspaceId, launch.tabId, launch.paneId].join("\0");
    if (seen.has(key)) continue;
    seen.add(key); found.push(launch);
  }
  return found;
}

const ownerKey = (run: ScheduleRun) => `${run.scheduleProject ?? run.project}/${run.scheduleId}`;

async function readLocalFile(file: string): Promise<string> {
  try { return await readFile(file, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
}

// Older Hooks rewrite only run lines. Read the local occurrence copy first
// so an atomic reservation in the main file always wins over an older copy.
export async function readScheduleState(file: string) {
  const runs: ScheduleRun[] = [], consumed = new Map<string, ScheduleOccurrence>();
  const [copy, history] = await Promise.all([readLocalFile(`${file}.occurrences`).catch(error => {
    logger.warn("schedule", `Could not read the local occurrence copy: ${String(error)}`);
    return "";
  }), readLocalFile(file)]);
  for (const line of (copy + "\n" + history).split("\n")) {
    if (!line.trim()) continue;
    try {
      const raw = object(JSON.parse(line));
      if (typeof raw.consumed === "string" && typeof raw.startedAt === "string") {
        consumed.set(raw.consumed, { startedAt: raw.startedAt, ...(typeof raw.once === "string" || raw.once === null ? { once: raw.once } : {}) });
        continue;
      }
      const launch = object(raw.launch);
      if (typeof raw.id !== "string" || typeof raw.scheduleId !== "string" || typeof raw.project !== "string"
          || typeof raw.startedAt !== "string" || !(SCHEDULE_RUN_STATUSES as readonly string[]).includes(String(raw.status))
          || (raw.scheduleProject !== undefined && typeof raw.scheduleProject !== "string")
          || (raw.batchId !== undefined && typeof raw.batchId !== "string")
          || !["herdr", "headless"].includes(String(launch.mode))) continue;
      runs.push(raw as unknown as ScheduleRun);
    } catch { /* A torn final line does not hide older history. */ }
  }
  // A run made by an older Hook after a downgrade supersedes old metadata.
  for (const [key, run] of latestFirings(runs)) {
    if (consumed.get(key)?.startedAt !== run.startedAt) consumed.delete(key);
  }
  return { runs, consumed };
}

function latestFirings(runs: ScheduleRun[]): Map<string, ScheduleRun> {
  const latest = new Map<string, ScheduleRun>();
  for (const run of runs) if (!run.outcome || run.outcome === "accepted") latest.set(ownerKey(run), run);
  return latest;
}

export async function readScheduleRuns(file: string): Promise<ScheduleRun[]> {
  return (await readScheduleState(file)).runs;
}

export async function writeScheduleRuns(file: string, runs: ScheduleRun[], occurrences?: Map<string, ScheduleOccurrence>): Promise<void> {
  const consumed = occurrences ?? (await readScheduleState(file)).consumed;
  // Open children still block their owner. Keep entire retained batches so
  // trimming cannot hide a sibling's failure from the aggregate status.
  const counts = new Map<string, number>();
  const retained = new Set(runs.filter(run => run.outcome && run.outcome !== "accepted").reverse().filter(run => {
    const key = ownerKey(run), count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count); return count <= 50;
  }).map(run => run.id));
  runs = runs.filter(run => !run.outcome || run.outcome === "accepted" || retained.has(run.id));
  const recent = new Set(runs.slice(-MAX_RUNS).map(run => run.id));
  // A later manual launch does not reset an event's coalescing window.
  const newest = runs.reduce((time, run) => Math.max(time, Date.parse(run.startedAt) || 0), 0);
  const accepted = runs.filter(run => run.outcome === "accepted" && Date.parse(run.startedAt) >= newest - 86400_000);
  for (const run of latestFirings(accepted).values()) recent.add(run.id);
  // Keep the newest actual firing readable even by Hooks that only know
  // run lines. A skipped event decision must not evict an accepted batch.
  for (const [key, run] of latestFirings(runs)) {
    recent.add(run.id);
    const occurrence = consumed.get(key);
    if (!occurrence?.once || occurrence.startedAt !== run.startedAt) consumed.delete(key);
  }
  const batches = new Set(runs.filter(run => recent.has(run.id) || runningStatuses.has(run.status))
    .map(run => run.batchId).filter((id): id is string => Boolean(id)));
  const kept = runs.filter(run => recent.has(run.id) || runningStatuses.has(run.status) || (run.batchId && batches.has(run.batchId)));
  const markers = [...consumed].map(([key, occurrence]) => JSON.stringify({ consumed: key, ...occurrence }) + "\n").join("");
  await atomicInPrivateDir(file, kept.map(run => JSON.stringify(run) + "\n").join("") + markers);
  // The reservation is already durable. Failure to refresh the downgrade
  // copy must not strand a launched batch before its workers start.
  const copy = `${file}.occurrences`;
  try {
    if (markers !== await readLocalFile(copy)) await atomicInPrivateDir(copy, markers);
  } catch (error) { logger.warn("schedule", `Could not refresh the local occurrence copy: ${String(error)}`); }
}

export function newScheduleId(existing: Iterable<string>): string {
  const ids = new Set(existing);
  for (;;) {
    const id = randomBytes(4).toString("hex");
    if (!ids.has(id)) return id;
  }
}

export function scheduleRunsFile(): string { return path.join(bridgeRoot(), "schedule-runs.jsonl"); }
