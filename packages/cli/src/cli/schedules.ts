import * as fs from "node:fs";
import { request } from "node:http";
import path from "node:path";
import {
  SCHEDULE_EVERY,
  SCHEDULE_HARNESSES,
  SCHEDULE_SESSIONS,
  WEEKDAYS,
  computerMatches,
  canonicalComputer,
  newScheduleId,
  parseSchedule,
  readScheduleDocument,
  withScheduleLock,
  writeScheduleDocument,
  type Schedule,
  type ScheduleEvery,
  type ScheduleHarness,
  type ScheduleSession,
  type Weekday,
} from "../bridge/schedules.js";
import { object, socketPath, type Json } from "../bridge/protocol.js";
import { listMachines } from "../profile-store.js";
import { getProjectDirs } from "../shared.js";
import { scheduleProblems } from "../bridge/schedule-problems.js";
import { localScheduleNames, ScheduleApprovals } from "../bridge/schedule-approvals.js";
import { unknownSubcommand } from "../text-distance.js";

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value.`);
  return value;
}

function sessionOption(args: string[]): ScheduleSession | undefined {
  const session = option(args, "--session") as ScheduleSession | undefined;
  if (session !== undefined && !SCHEDULE_SESSIONS.includes(session)) throw new Error(`--session must be one of: ${SCHEDULE_SESSIONS.join(", ")}.`);
  return session;
}

/** Whether this computer is the one the schedule names. */
function ownsHere(schedule: Schedule): boolean {
  return localScheduleNames().some(name => computerMatches(schedule.computer, name));
}

function projectDirectory(store: string, name: string): string {
  const directory = getProjectDirs(store).find(candidate => path.basename(candidate).toLowerCase() === name.toLowerCase());
  if (!directory) throw new Error(`Unknown project "${name}".`);
  return directory;
}

function scheduleDescription(schedule: Schedule): string {
  if (schedule.every === "event") return `on ${schedule.event}${schedule.filters?.length ? ` where ${schedule.filters.map(filter => `${filter.path}=${JSON.stringify(filter.equals)}`).join(", ")}` : ""}${schedule.coalesceSeconds ? ` (coalesce ${schedule.coalesceSeconds}s)` : ""}`;
  if (schedule.every === "interval") return `every ${schedule.interval}`;
  if (schedule.every === "daily") return `daily at ${schedule.at}`;
  if (schedule.every === "weekly") return `${schedule.days!.join(",")} at ${schedule.at}`;
  if (schedule.every === "once") return `once ${schedule.once}`;
  return `cron ${schedule.cron}`;
}

async function list(store: string, projectName?: string): Promise<void> {
  const directories = projectName ? [projectDirectory(store, projectName)] : getProjectDirs(store);
  let count = 0;
  for (const directory of directories) {
    const project = path.basename(directory), schedules = (await readScheduleDocument(directory)).schedules;
    for (const schedule of schedules) {
      count++;
      console.log(`${project}  ${schedule.id}  ${schedule.enabled ? "enabled " : "paused  "}  ${schedule.name}`);
      if (schedule.projects) console.log(`  targets: ${schedule.projects.join(", ")}`);
      const problems = await scheduleProblems(schedule, project, { store, owned: ownsHere(schedule) });
      for (const problem of problems) console.log(`  ! ${problem}`);
      console.log(`  ${schedule.computer} · ${schedule.harness}${schedule.model ? `/${schedule.model}` : ""} · ${scheduleDescription(schedule)}${schedule.session === "reuse" ? " · continues one session" : ""}`);
    }
  }
  if (!count) console.log("No schedules.");
}

async function add(store: string, args: string[]): Promise<void> {
  const projectName = args[1];
  if (!projectName || projectName.startsWith("--")) throw new Error("Usage: phren schedule add <project> --name ... --prompt <text>");
  const directory = projectDirectory(store, projectName), file = await readScheduleDocument(directory);
  const name = option(args, "--name"), harness = option(args, "--harness") as ScheduleHarness | undefined;
  const requestedComputer = option(args, "--computer"), every = option(args, "--every") as ScheduleEvery | undefined;
  if (!name || !harness || !requestedComputer || !every) throw new Error("--name, --harness, --computer, and --every are required.");
  if (!SCHEDULE_HARNESSES.includes(harness)) throw new Error(`--harness must be one of: ${SCHEDULE_HARNESSES.join(", ")}.`);
  if (!SCHEDULE_EVERY.includes(every)) throw new Error(`--every must be one of: ${SCHEDULE_EVERY.join(", ")}.`);
  const session = sessionOption(args) ?? (every === "once" ? undefined : "reuse");
  const machines = listMachines(store);
  if (!machines.ok) throw new Error(machines.error);
  const computer = Object.keys(machines.data).find(machine => canonicalComputer(machine) === canonicalComputer(requestedComputer));
  if (!computer) throw new Error(`Computer "${requestedComputer}" is not a machines.yaml key.`);
  const inlinePrompt = option(args, "--prompt"), promptFile = option(args, "--prompt-file");
  if (Boolean(inlinePrompt) === Boolean(promptFile)) throw new Error("Choose exactly one of --prompt or --prompt-file.");
  const prompt = promptFile ? fs.readFileSync(path.resolve(promptFile), "utf8") : inlinePrompt!;
  const now = new Date().toISOString();
  const schedule: Schedule = {
    id: newScheduleId(file.schedules.map(item => item.id)), name, enabled: true, computer, harness,
    ...(option(args, "--projects") ? { projects: option(args, "--projects")!.split(",").map(project => project.trim()) } : {}),
    ...(option(args, "--model") ? { model: option(args, "--model") } : {}),
    ...(option(args, "--account") ? { account: option(args, "--account") } : {}), ...(session ? { session } : {}), every, prompt, createdAt: now, updatedAt: now,
    ...(args.includes("--quiet") ? { quiet: true } : {}),
    ...(option(args, "--at") ? { at: option(args, "--at") } : {}),
    ...(option(args, "--days") ? { days: option(args, "--days")!.split(",").map(day => day.trim().toLowerCase()) as Weekday[] } : {}),
    ...(option(args, "--interval") ? { interval: option(args, "--interval") } : {}),
    ...(option(args, "--once") ? { once: option(args, "--once") } : {}),
    ...(every === "event" ? { event: option(args, "--event"),
      ...(option(args, "--filters") ? { filters: JSON.parse(option(args, "--filters")!) } : {}),
      ...(option(args, "--coalesce-seconds") ? { coalesceSeconds: Number(option(args, "--coalesce-seconds")) } : {}) } : {}),
    ...(option(args, "--cron") ? { cron: option(args, "--cron") } : {}),
  };
  if (schedule.days?.some(day => !WEEKDAYS.includes(day))) throw new Error(`--days accepts: ${WEEKDAYS.join(", ")}.`);
  const validated = parseSchedule(schedule);
  // Refuse what could never fire: the owning computer is this one, so its source paths can be checked now.
  const problems = await scheduleProblems(validated, path.basename(directory), { store, owned: ownsHere(validated) });
  if (problems.length) throw new Error(`This schedule could not run: ${problems.join(" ")}`);
  // Append to the file as it is now, under the lock every schedules.yaml writer takes.
  await withScheduleLock(directory, async () => {
    const current = await readScheduleDocument(directory);
    new ScheduleApprovals(store).saveLocal(path.basename(directory), validated);
    await writeScheduleDocument(directory, [...current.schedules, validated], current.document);
  });
  console.log(`Added schedule ${validated.id} to ${path.basename(directory)}.`);
}

async function update(store: string, args: string[]): Promise<void> {
  const [, projectName, id, flag] = args;
  if (!projectName || projectName.startsWith("--") || !id || id.startsWith("--") || flag !== "--session" || args.length > 5) {
    throw new Error("Usage: phren schedule update <project> <id> --session reuse|new");
  }
  const session = sessionOption(args);
  const directory = projectDirectory(store, projectName);
  await withScheduleLock(directory, async () => {
    const { document } = await readScheduleDocument(directory);
    // Preserve the stored fields as written, before the reader normalizes them.
    const schedules = (document.schedules as Schedule[] | undefined) ?? [];
    const index = schedules.findIndex(schedule => schedule.id === id);
    if (index < 0) throw new Error(`Schedule "${id}" was not found in ${path.basename(directory)}.`);
    const existing = schedules[index];
    const updatedAt = new Date(Math.max(Date.now(), Date.parse(existing.updatedAt) + 1)).toISOString();
    schedules[index] = { ...existing, session, updatedAt };
    await writeScheduleDocument(directory, schedules, document);
    new ScheduleApprovals(store).saveLocal(path.basename(directory), schedules[index]);
  });
  console.log(`Updated schedule ${id}.`);
}

async function mutate(store: string, action: "remove" | "enable" | "disable", projectName: string | undefined, id: string | undefined): Promise<void> {
  if (!projectName || !id) throw new Error(`Usage: phren schedule ${action} <project> <id>`);
  const directory = projectDirectory(store, projectName);
  await withScheduleLock(directory, async () => {
    const file = await readScheduleDocument(directory);
    const existing = file.schedules.find(schedule => schedule.id === id);
    if (!existing) throw new Error(`Schedule "${id}" was not found in ${path.basename(directory)}.`);
    const schedules = action === "remove" ? file.schedules.filter(schedule => schedule.id !== id)
      : file.schedules.map(schedule => schedule.id === id ? { ...schedule, enabled: action === "enable", updatedAt: new Date().toISOString() } : schedule);
    if (action !== "remove") new ScheduleApprovals(store).saveLocal(path.basename(directory), existing);
    await writeScheduleDocument(directory, schedules, file.document);
  });
  console.log(`${action === "remove" ? "Removed" : action === "enable" ? "Enabled" : "Disabled"} schedule ${id}.`);
}

async function approve(store: string, id?: string, projectName?: string): Promise<void> {
  if (!id || !/^[a-f0-9]{8}$/.test(id)) throw new Error("Usage: phren schedule approve <id> [project]");
  const directories = projectName ? [projectDirectory(store, projectName)] : getProjectDirs(store);
  const matches = [];
  for (const directory of directories) {
    if ((await readScheduleDocument(directory)).schedules.some(schedule => schedule.id === id)) matches.push(directory);
  }
  if (matches.length > 1) throw new Error(`Schedule "${id}" exists in multiple projects. Specify the project.`);
  const directory = matches[0];
  if (!directory) throw new Error(`Schedule "${id}" was not found.`);
  const project = path.basename(directory);
  await withScheduleLock(directory, async () => {
    const schedule = (await readScheduleDocument(directory)).schedules.find(item => item.id === id);
    if (!schedule) throw new Error(`Schedule "${id}" was not found in ${project}.`);
    if (!ownsHere(schedule)) throw new Error(`${schedule.computer} owns this schedule; approve it from that computer.`);
    new ScheduleApprovals(store).saveLocal(project, schedule);
  });
  console.log(`Approved schedule ${id} in ${project} on this computer.`);
}

async function hookPost(route: string, data: Json): Promise<Json> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(data);
    const req = request({ socketPath: socketPath(), path: route, method: "POST", timeout: 60_000,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } }, response => {
      let text = "";
      response.on("data", chunk => { text += chunk.toString(); if (text.length > 8 * 1024 * 1024) req.destroy(new Error("Phren Hook response is too large.")); });
      response.on("end", () => {
        let result: Json;
        try { result = object(JSON.parse(text)); } catch { reject(new Error("Phren Hook returned an invalid response.")); return; }
        if ((response.statusCode ?? 500) >= 400) reject(new Error(typeof result.error === "string" ? result.error : "Phren Hook rejected the request."));
        else resolve(result);
      });
    });
    req.on("timeout", () => req.destroy(new Error("Phren Hook did not answer.")));
    req.on("error", error => reject((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ECONNREFUSED"
      ? new Error("Phren Hook is not running. Start it with `phren bridge install`.") : error));
    req.end(payload);
  });
}

async function runNow(project: string | undefined, id: string | undefined): Promise<void> {
  if (!project || !id) throw new Error("Usage: phren schedule run <project> <id>");
  const result = await hookPost("/v1/schedules/run", { project, id });
  const runs = Array.isArray(result.runs) ? result.runs.map(object) : [object(result.run)];
  for (const run of runs) console.log(`${String(run.project)}: ${String(run.status ?? "launched")} (${String(run.id ?? "run recorded")})${run.reason ? ` — ${String(run.reason)}` : ""}`);
  if (result.ok === false) throw new Error("Some schedule targets failed to launch; see the per-project results above.");
}

async function history(args: string[]): Promise<void> {
  const project = args[1] && !args[1].startsWith("--") ? args[1] : undefined;
  const rawLimit = option(args, "--limit"), limit = rawLimit === undefined ? undefined : Number(rawLimit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) throw new Error("--limit must be between 1 and 500.");
  const result = await hookPost("/v1/schedules/history", { ...(project ? { project } : {}), ...(option(args, "--id") ? { id: option(args, "--id") } : {}), ...(limit ? { limit } : {}) });
  const runs = Array.isArray(result.runs) ? result.runs.map(object) : [];
  if (!runs.length) { console.log("No schedule runs."); return; }
  for (const run of runs) console.log(`${String(run.startedAt)}  ${String(run.status).padEnd(9)}  ${String(run.project)}/${String(run.scheduleId)}${run.outcome ? `  ${String(run.outcome)} ${String(object(run.trigger).event)} (${String(object(run.trigger).deliveryId)})` : ""}${run.reason ? `  ${String(run.reason)}` : ""}`);
}

export async function handleScheduleCommand(args: string[], store: string): Promise<number> {
  const action = args[0];
  if (!action || action === "list") await list(store, args[1]);
  else if (action === "add") await add(store, args);
  else if (action === "update") await update(store, args);
  else if (action === "remove" || action === "enable" || action === "disable") await mutate(store, action, args[1], args[2]);
  else if (action === "approve") await approve(store, args[1], args[2]);
  else if (action === "run") await runNow(args[1], args[2]);
  else if (action === "history") await history(args);
  else throw new Error(unknownSubcommand("schedule", action, ["list", "add", "update", "remove", "enable", "disable", "approve", "run", "history"],
    "Usage: phren schedule <list|add|update|remove|enable|disable|approve|run|history>"));
  return 0;
}
