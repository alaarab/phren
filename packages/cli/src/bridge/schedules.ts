import { readFile, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { localNames, stableComputerName } from "./computer-names.js";
import path from "node:path";
import type { SchedulePush, SchedulePushKind, SchedulePushResult } from "./push.js";
import { parseScheduleEvent, scheduleEventPrompt, type ScheduleEvent } from "./schedule-events.js";
import { atomicInPrivateDir, BridgeError } from "./protocol.js";
import { ScheduleApprovals } from "./schedule-approvals.js";
import { scheduleProblems } from "./schedule-problems.js";
import { redactSecretsForLog } from "../content/secrets.js";
import { getProjectDirs } from "../shared.js";
import {
  computerMatches, isQuietReply, latestScheduleBatch, nextRun, quietPrompt, replyHeadline, readScheduleDocument, readScheduleRuns, reusableLaunches, runningStatuses, scheduleNotifications, scheduleSessionRoute,
  readScheduleDocumentSync, withScheduleLock, writeScheduleDocumentSync, writeScheduleRuns,
  type Schedule, type ScheduleLaunchRecord, type ScheduleLauncher, type ScheduleLaunchResult, type ScheduleNotify, type ScheduleRun, type ScheduleRunOutcome, type SchedulePushSender, type ScheduleStatus,
} from "./schedule-format.js";

export * from "./schedule-format.js";
export * from "./schedule-launch.js";
export * from "./schedule-watch.js";

interface PreparedSchedule {
  schedule: Schedule;
  children: { project: string; projectDir: string; cwd: string; reuse?: ScheduleLaunchRecord[]; run: ScheduleRun }[];
  decisions?: ScheduleRun[];
}
/** A read that can work a moment later, unlike a file with a mistake in it. */
const RETRYABLE_READS = new Set(["EIO", "EMFILE", "ENFILE", "EBUSY", "EAGAIN", "EINTR", "ETIMEDOUT"]);
type ReceivedScheduleEvent = ScheduleEvent & { duplicate: boolean; receivedAt: string; schedule: Schedule };

export class Scheduler {
  private readonly now: () => Date;
  private readonly store: string;
  private readonly launch: ScheduleLauncher;
  private readonly runsFile: string;
  private readonly computer: () => string;
  /** Every name this computer answers to; a schedule names one of them. */
  private readonly names: () => string[];
  private readonly locateProject: (project: string) => Promise<string | undefined>;
  private readonly push?: SchedulePushSender;
  private readonly log: (message: string) => void;
  private readonly revisionWaitMs: number;
  private readonly approvals: ScheduleApprovals;
  private serial: Promise<void> = Promise.resolve();
  private ticking = false;
  private eventSerial: Promise<unknown> = Promise.resolve();
  private readonly dispatching = new Set<string>();
  /** Runs this process launched; any other open run was left by an earlier Hook. */
  private readonly own = new Set<string>();
  private recovered = false;
  /** When the scheduler last looked for due work; a health read shows it. */
  lastTickAt?: Date;

  constructor(options: { now: () => Date; store: string; launch: ScheduleLauncher; runsFile: string; computer?: string | (() => string);
    /** Further names this computer answers to, such as its Hook computer id. */
    aliases?: string[];
    locateProject?: (project: string) => Promise<string | undefined>; push?: SchedulePushSender; log?: (message: string) => void;
    /** How long Run now waits for the store to catch up with the revision the app saw (default 30 s). */
    revisionWaitMs?: number }) {
    this.revisionWaitMs = options.revisionWaitMs ?? 30_000;
    this.now = options.now; this.store = options.store; this.launch = options.launch; this.runsFile = options.runsFile;
    if (typeof options.computer === "function") this.computer = options.computer;
    else { const computer = options.computer; this.computer = () => computer ?? stableComputerName(); }
    const aliases = options.aliases ?? [];
    this.names = options.computer === undefined ? () => [...localNames(), ...aliases] : () => [this.computer(), ...aliases];
    this.locateProject = options.locateProject ?? (async () => undefined);
    this.push = options.push;
    this.log = options.log ?? (message => console.error(message));
    this.approvals = new ScheduleApprovals(this.store, this.names, this.log, path.dirname(this.runsFile));
  }

  private projectDirectories(): string[] { return getProjectDirs(this.store); }

  private projectDirectory(project: string): string {
    const found = this.projectDirectories().find(directory => path.basename(directory).toLowerCase() === project.toLowerCase());
    if (!found) throw new BridgeError(404, `Unknown project "${project}".`);
    return found;
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.serial;
    let release!: () => void;
    this.serial = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await operation(); } finally { release(); }
  }

  private owns(schedule: Schedule, names = this.names()): boolean {
    return names.some(name => computerMatches(schedule.computer, name));
  }

  approvalInboxSources() { return this.approvals.inboxSources(); }

  approveLocalEdit(project: string, schedule: Schedule): void { this.approvals.saveLocal(project, schedule); }

  async approveSchedule(projectName: string, id: string, expectedFingerprint: string): Promise<{ ok: true }> {
    const directory = this.projectDirectory(projectName), project = path.basename(directory);
    return withScheduleLock(directory, () => {
      const schedule = readScheduleDocumentSync(directory).schedules.find(item => item.id === id);
      if (!schedule) throw new BridgeError(404, `Schedule "${id}" was not found in ${project}.`);
      if (!this.owns(schedule)) throw new BridgeError(409, `${schedule.computer} owns this schedule; approve it from that computer.`);
      this.approvals.approve(this.approvals.candidate(project, schedule), expectedFingerprint);
      return { ok: true };
    });
  }

  async statuses(): Promise<{ computer: string; timeZone: string; schedules: ScheduleStatus[] }> {
    const runs = await readScheduleRuns(this.runsFile), result: ScheduleStatus[] = [], computer = this.computer(), names = this.names();
    for (const directory of this.projectDirectories()) {
      let schedules: Schedule[];
      try { schedules = (await readScheduleDocument(directory)).schedules; } catch { continue; }
      const project = path.basename(directory);
      for (const schedule of schedules) {
        const matching = runs.filter(run => (run.scheduleProject ?? run.project) === project && run.scheduleId === schedule.id);
        const { lastRun: last, lastRuns } = latestScheduleBatch(matching);
        const running = matching.some(run => runningStatuses.has(run.status));
        const due = this.owns(schedule, names) ? nextRun(schedule, last) : null;
        const owned = this.owns(schedule, names);
        const problems = await scheduleProblems(schedule, project, { store: this.store, owned, locate: this.locateProject });
        result.push({ ...schedule, project, lastRuns, owned, ...(problems.length ? { problems } : {}), nextRun: due?.toISOString() ?? null,
          lastRun: last ? { startedAt: last.startedAt, ...(last.finishedAt ? { finishedAt: last.finishedAt } : {}), status: last.status,
            ...(last.batchId ? { batchId: last.batchId, scheduleProject: last.scheduleProject } : {}),
            ...(last.reason ? { reason: last.reason } : {}),
            ...(last.trigger ? { trigger: last.trigger, outcome: last.outcome, fields: last.fields } : {}),
            ...(last.blockedStartupPrompt ? { blockedStartupPrompt: last.blockedStartupPrompt } : {}),
            ...(last.blockNotified !== undefined ? { blockNotified: last.blockNotified } : {}), launch: last.launch } : null, running });
      }
    }
    return { computer, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, schedules: result };
  }

  async history(filters: { project?: string; id?: string; limit?: number } = {}): Promise<ScheduleRun[]> {
    const limit = Math.min(500, Math.max(1, filters.limit ?? 50));
    return (await readScheduleRuns(this.runsFile)).filter(run => (!filters.project || (run.scheduleProject ?? run.project).toLowerCase() === filters.project.toLowerCase())
      && (!filters.id || run.scheduleId === filters.id)).slice(-limit).reverse();
  }

  /** Delivery IDs are Hook-wide, independent of the bounded run history. */
  ingestEvent(body: unknown): Promise<{ ok: true; duplicate: boolean; runs: ScheduleRun[] }> {
    const receivedAt = this.now().toISOString(), event = parseScheduleEvent(body);
    const work = this.eventSerial.catch(() => undefined).then(async () => {
      // A project that cannot be read right now might contain another match. Don't
      // consume the delivery id until it answers. One with a broken file is left out,
      // or a single typo would keep every event from every project.
      const read = async <T>(directory: string, load: () => T | Promise<T>): Promise<T | undefined> => {
        try { return await load(); }
        catch (error) {
          if (RETRYABLE_READS.has(String((error as NodeJS.ErrnoException).code))) throw new BridgeError(503, "Could not read schedules. Try again.");
          this.log(`[schedule] Left out ${path.basename(directory)}: ${String(error)}`);
          return undefined;
        }
      };
      const matches = (schedule: Schedule) => schedule.every === "event" && schedule.event === event.event && this.owns(schedule);
      const directories: string[] = [];
      for (const directory of this.projectDirectories()) {
        if ((await read(directory, () => readScheduleDocument(directory)))?.schedules.some(matches)) directories.push(directory);
      }
      this.approvals.initialize();
      const definitions: { project: string; schedules: Schedule[] }[] = [];
      const duplicate = await this.exclusive(async () => {
        const file = `${this.runsFile}.deliveries.json`;
        let ids: string[];
        try {
          const value: unknown = JSON.parse(await readFile(file, "utf8"));
          if (!Array.isArray(value) || !value.every(id => typeof id === "string")) throw new Error("Invalid schedule delivery ledger.");
          ids = value;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          ids = [];
        }
        const key = createHash("sha256").update(event.deliveryId).digest("hex");
        // Recheck the matching projects after the scan, before recording the
        // delivery. Preparation uses these definitions without another read.
        for (const directory of directories) {
          const document = await read(directory, () => readScheduleDocumentSync(directory));
          if (document) definitions.push({ project: path.basename(directory), schedules: document.schedules.filter(matches) });
        }
        if (ids.includes(key)) return true;
        await atomicInPrivateDir(file, JSON.stringify([...ids, key].slice(-1000)) + "\n");
        return false;
      });
      const runs: ScheduleRun[] = [], launches: PreparedSchedule[] = [];
      const failures: { run: ScheduleRun; schedule: Schedule }[] = [];
      for (const { project, schedules } of definitions) {
        for (const schedule of schedules) {
          const received = { ...event, duplicate, receivedAt, schedule };
          let prepared: PreparedSchedule | undefined;
          try { prepared = await this.prepareRun(project, schedule.id, false, undefined, received); }
          catch (error) {
            // A definition with unavailable targets must not consume the event
            // for its healthy siblings. Persist its own failed attempt first.
            const failed: ScheduleRun = { id: randomUUID(), scheduleId: schedule.id, project, scheduleProject: project,
              startedAt: receivedAt, finishedAt: this.now().toISOString(), status: "failed", outcome: "accepted",
              trigger: { event: event.event, deliveryId: event.deliveryId }, launch: { mode: "headless" },
              fields: scheduleEventPrompt(schedule, event).fields,
              reason: redactSecretsForLog(error instanceof Error ? error.message : "Schedule preparation failed.").slice(0, 1000) };
            await this.exclusive(async () => writeScheduleRuns(this.runsFile, [...await readScheduleRuns(this.runsFile), failed]));
            runs.push(failed);
            failures.push({ run: failed, schedule });
            continue;
          }
          if (!prepared) continue;
          runs.push(...prepared.decisions ?? prepared.children.map(child => child.run));
          if (prepared.children.length) launches.push(prepared);
        }
      }
      return { response: { ok: true as const, duplicate, runs }, launches, failures };
    });
    // Serialize only ledger updates and durable reservations. External worker
    // startup is independent of later deliveries and their acknowledgements.
    this.eventSerial = work.then(() => undefined, () => undefined);
    return work.then(({ response, launches, failures }) => {
      for (const { run, schedule } of failures) void this.notifyRun(run, schedule, "scheduleFailed").catch(() => {
        this.log(`[schedule] Could not record preparation failure notification for ${run.id}.`);
      });
      for (const prepared of launches) void this.launchPrepared(prepared).catch(() => {
        this.log(`[schedule] Could not persist event launch results for ${prepared.schedule.id}.`);
      });
      return response;
    });
  }

  async launchNow(projectName: string, id: string, onlyIfDue = false, expectedUpdatedAt?: string): Promise<ScheduleRun[]> {
    const key = `${projectName.toLowerCase()}/${id}`;
    if (this.dispatching.has(key)) throw new BridgeError(409, "This schedule is already launching.");
    this.dispatching.add(key);
    try {
      if (expectedUpdatedAt !== undefined) await this.awaitRevision(projectName, id, expectedUpdatedAt);
      return await this.prepareAndLaunch(projectName, id, onlyIfDue, expectedUpdatedAt); }
    finally { this.dispatching.delete(key); }
  }

  /** An edit made on another computer reaches this one with the store's sync. A Run now right after it waits for the
   * schedule to arrive (or catch up) rather than failing; a copy newer than the app's, or none after the wait, is
   * left to `prepareAndLaunch`'s revision check. */
  private async awaitRevision(projectName: string, id: string, expectedUpdatedAt: string): Promise<void> {
    const expected = Date.parse(expectedUpdatedAt), deadline = Date.now() + this.revisionWaitMs;
    for (;;) {
      const found = await readScheduleDocument(this.projectDirectory(projectName)).then(file => file.schedules.find(item => item.id === id), () => undefined);
      if (found && Date.parse(found.updatedAt) >= expected) return;
      if (Date.now() >= deadline) return;
      await new Promise(resolve => setTimeout(resolve, Math.min(1_000, Math.max(10, this.revisionWaitMs / 10))));
    }
  }

  private async prepareAndLaunch(projectName: string, id: string, onlyIfDue: boolean, expectedUpdatedAt?: string): Promise<ScheduleRun[]> {
    return this.launchPrepared(await this.prepareRun(projectName, id, onlyIfDue, expectedUpdatedAt));
  }

  private async prepareRun(projectName: string, id: string, onlyIfDue: boolean, expectedUpdatedAt?: string,
    event?: ReceivedScheduleEvent): Promise<PreparedSchedule | undefined> {
    return this.exclusive(async () => {
      const projectDir = this.projectDirectory(projectName), project = path.basename(projectDir);
      const runs = await readScheduleRuns(this.runsFile);
      const stored = event?.schedule ?? readScheduleDocumentSync(projectDir).schedules.find(item => item.id === id);
      if (!stored) throw new BridgeError(404, `Schedule "${id}" was not found in ${project}.`);
      let schedule: Schedule = stored;
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== schedule.updatedAt) {
        throw new BridgeError(409, "This computer has a different schedule revision. Wait for store sync to finish, refresh the schedule, and try Run now again.");
      }
      if (!this.owns(schedule)) throw new BridgeError(409, `${schedule.computer} owns this schedule; run it from that computer.`);
      const matching = runs.filter(run => (run.scheduleProject ?? run.project) === project && run.scheduleId === id);
      let eventFields: Record<string, string> | undefined;
      if (event) {
        const rendered = scheduleEventPrompt(schedule, event);
        eventFields = rendered.fields;
        const lastAccepted = matching.filter(run => run.outcome === "accepted").at(-1);
        const outcome = event.duplicate ? "duplicate" : !schedule.enabled || !rendered.matches ? "ignored"
          : lastAccepted && Date.parse(event.receivedAt) - Date.parse(lastAccepted.startedAt) < (schedule.coalesceSeconds ?? 0) * 1000 ? "coalesced"
          : matching.some(run => runningStatuses.has(run.status)) ? "ignored" : "accepted";
        if (outcome !== "accepted") {
          const run: ScheduleRun = { id: randomUUID(), scheduleId: id, project, scheduleProject: project,
            startedAt: event.receivedAt, finishedAt: event.receivedAt, status: "skipped", launch: { mode: "headless" },
            trigger: { event: event.event, deliveryId: event.deliveryId }, outcome, fields: eventFields };
          await writeScheduleRuns(this.runsFile, [...runs, run]);
          return { schedule, children: [], decisions: [run] };
        }
        schedule = { ...schedule, prompt: rendered.prompt };
      }
      // A quiet schedule's agent is told how to say there is nothing to report.
      if (schedule.quiet) schedule = { ...schedule, prompt: quietPrompt(schedule.prompt) };
      if (matching.some(run => runningStatuses.has(run.status))) {
        throw new BridgeError(409, `Schedule "${schedule.name}" is already running.`);
      }
      // Recheck a tick's snapshot after a concurrent Run now or schedule edit.
      const due = nextRun(schedule, matching.at(-1));
      if (onlyIfDue && (!schedule.enabled || !due || due > this.now())) return undefined;
      const candidate = this.approvals.candidate(project, stored);
      const automatic = onlyIfDue || event !== undefined;
      if (automatic) {
        if (!this.approvals.permits(candidate)) return undefined;
      } else {
        this.approvals.approve(candidate);
      }
      const targets = [];
      for (const [name, configuredSource] of candidate.sources) {
        const targetDir = this.projectDirectory(name), target = path.basename(targetDir);
        const source = configuredSource ?? await this.locateProject(target);
        if (!source && schedule.projects) throw new BridgeError(409, `No source directory for project "${target}" on this computer.`);
        const cwd = source ?? targetDir;
        if (!await stat(cwd).then(info => info.isDirectory()).catch(() => false)) {
          throw new BridgeError(409, `Source directory for project "${target}" is unavailable: ${cwd}`);
        }
        targets.push({ project: target, projectDir: targetDir, cwd });
      }
      const batchId = randomUUID(), startedAt = event?.receivedAt ?? this.now().toISOString();
      const children = targets.map(target => ({ ...target,
        ...(schedule.session === "reuse" ? { reuse: reusableLaunches(matching.filter(run => run.project === target.project)) } : {}), run: {
        id: randomUUID(), scheduleId: id, project: target.project, scheduleProject: project, batchId,
        startedAt, status: "launched", launch: { mode: "headless" },
        ...(event ? { trigger: { event: event.event, deliveryId: event.deliveryId }, outcome: "accepted", fields: eventFields } : {}),
      } as ScheduleRun }));
      // One atomic replacement reserves every target before any external launch.
      await writeScheduleRuns(this.runsFile, [...runs, ...children.map(child => child.run)]);
      for (const child of children) this.own.add(child.run.id);
      if (schedule.every === "once" && schedule.enabled) {
        try {
          await withScheduleLock(projectDir, () => {
            const current = readScheduleDocumentSync(projectDir);
            const schedules = (current.document.schedules as Schedule[] | undefined) ?? [];
            const index = schedules.findIndex(item => item.id === id);
            if (index < 0) return; // A concurrent removal must stay removed.
            const occurrence = schedules[index];
            // Consume only the revision that fired, never an edited or rescheduled row.
            if (occurrence.every !== "once" || occurrence.once !== schedule.once || occurrence.updatedAt !== schedule.updatedAt) return;
            schedules[index] = { ...schedules[index], enabled: false,
              updatedAt: new Date(Math.max(this.now().getTime(), Date.parse(schedules[index].updatedAt) + 1)).toISOString() };
            writeScheduleDocumentSync(projectDir, schedules, current.document);
          });
        }
        catch (error) {
          // The durable batch already consumes the occurrence. A YAML write
          // failure must not strand pending children in this running process.
          this.log(`[schedule] Could not disable consumed once schedule ${project}/${id}: ${String(error)}`);
        }
      }
      return { schedule, children };
    });
  }

  private async launchPrepared(prepared: PreparedSchedule | undefined): Promise<ScheduleRun[]> {
    if (!prepared) return [];
    if (prepared.decisions) return prepared.decisions;
    // Independent attempts: one target's startup failure never cancels siblings.
    return Promise.all(prepared.children.map(async child => {
      let launched: ScheduleLaunchResult;
      try {
        launched = await this.launch({ schedule: prepared.schedule, project: child.project, projectDir: child.projectDir,
          cwd: child.cwd, runId: child.run.id, ...(child.reuse ? { reuse: child.reuse } : {}),
          blockedStartup: promptText => this.recordBlockedStartup(child.run.id, prepared.schedule, promptText) });
      } catch (error) {
        const reason = error instanceof Error ? error.message : "The scheduled agent could not start.";
        return this.finishRun(child.run.id, prepared.schedule, "failed", reason);
      }
      if (launched.skipped) {
        return this.updateRun(child.run.id, { status: "skipped", finishedAt: this.now().toISOString(), reason: launched.skipped, launch: launched.launch });
      }
      // Observe even an immediate exit while the running record is being retried.
      const completion = launched.completion?.catch((error): ScheduleRunOutcome => ({
        status: "failed", reason: error instanceof Error ? error.message : "The scheduled agent failed.",
      }));
      const running = await this.recordRunning(child.run, launched.launch);
      const notified = this.notifyRun(running, prepared.schedule, "scheduleStarted");
      if (completion) void completion.then(result =>
        this.finishRun(child.run.id, prepared.schedule, result.status, result.reason, notified, result.reply, launched.launch)
      ).catch(error => this.log(`[schedule] Could not finish run ${child.run.id}: ${String(error)}`));
      await notified;
      return running;
    }));
  }

  private async recordRunning(run: ScheduleRun, launch: ScheduleLaunchRecord): Promise<ScheduleRun> {
    const patch = { status: "running" as const, launch };
    for (const delay of [0, 50, 200]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      try { return await this.updateRun(run.id, patch); }
      catch (error) { this.log(`[schedule] Could not record running worker ${run.id}: ${String(error)}`); }
    }
    // The durable "launched" reservation still prevents overlap. Completion
    // writes the launch details again even if every running write failed.
    return { ...run, ...patch };
  }

  private async updateRun(id: string, patch: Partial<ScheduleRun>): Promise<ScheduleRun> {
    return this.exclusive(async () => {
      const runs = await readScheduleRuns(this.runsFile), index = runs.findIndex(run => run.id === id);
      if (index < 0) throw new Error("The schedule run record disappeared.");
      runs[index] = { ...runs[index], ...patch };
      await writeScheduleRuns(this.runsFile, runs);
      return runs[index];
    });
  }

  private async finishRun(id: string, schedule: Schedule, status: ScheduleRunOutcome["status"], reason?: string,
    previousNotification?: Promise<unknown>, reply?: string, launch?: ScheduleLaunchRecord): Promise<ScheduleRun> {
    // A quiet schedule that found nothing stays quiet; one that found something says what in its notification.
    const quiet = schedule.quiet && status === "finished" && isQuietReply(reply);
    const headline = schedule.quiet && status === "finished" && reply && !quiet ? replyHeadline(reply) : undefined;
    const run = await this.updateRun(id, { status, ...(launch ? { launch } : {}), finishedAt: this.now().toISOString(), ...(reason ? { reason } : {}), ...(quiet ? { quiet: true } : {}) });
    await previousNotification;
    if (quiet || run.blockedStartupPrompt && run.blockNotified) return run;
    await this.notifyRun(run, schedule, status === "failed" ? "scheduleFailed" : "scheduleFinished", headline);
    return run;
  }

  private async recordBlockedStartup(id: string, schedule: Schedule, promptText: string): Promise<void> {
    try {
      const prompt = promptText.slice(0, 4000);
      const run = await this.updateRun(id, { status: "blocked", blockedStartupPrompt: prompt });
      const delivered = await this.notifyRun(run, schedule, "scheduleBlocked", `Blocked at startup: ${prompt}`);
      if (delivered) await this.updateRun(id, { blockNotified: true });
    } catch (error) {
      this.log(`[schedule] blocked-at-startup record for run ${id} failed: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  private async notifyRun(run: ScheduleRun, schedule: Schedule, kind: SchedulePushKind, reason?: string): Promise<boolean> {
    const preference: ScheduleNotify = kind === "scheduleStarted" ? "start" : kind === "scheduleFinished" ? "finish" : "failure";
    if (!scheduleNotifications(schedule).has(preference)) return false;
    const route = scheduleSessionRoute(schedule, run.launch);
    const text = reason ?? run.reason;
    const value: SchedulePush = { kind, scheduleId: schedule.id, project: run.project, name: schedule.name,
      computer: schedule.computer, runId: run.id,
      status: kind === "scheduleStarted" ? "running" : kind === "scheduleFinished" ? (run.status === "needs-you" ? "needs-you" : "finished")
        : kind === "scheduleBlocked" ? "blocked" : "failed",
      ...(text ? { reason: text } : {}), ...(route ? { route } : {}) };
    let result: SchedulePushResult;
    try { result = this.push ? await this.push.notify(value) : { notified: false, reason: "no push config" }; }
    catch { result = { notified: false, reason: "push delivery failed" }; }
    try {
      await this.updateRun(run.id, { notified: result.notified, ...(result.reason ? { notifyReason: result.reason } : { notifyReason: undefined }) });
    } catch (error) {
      this.log(`[schedule] ${kind} notification result for run ${run.id} could not be recorded: ${error instanceof Error ? error.message : "unknown error"}`);
    }
    if (!result.notified) this.log(`[schedule] ${kind} notification for run ${run.id}: ${result.reason ?? "not delivered"}`);
    return result.notified;
  }

  /**
   * Settles the runs an earlier Hook process left open (a restart or crash
   * mid-run). Each is followed to its real end where the launcher can, and
   * otherwise failed with the reason, since an open run blocks its schedule
   * for good. Runs once, on the first tick, with a launcher that can resume.
   */
  async recoverOpenRuns(): Promise<void> {
    const resume = this.launch.resume;
    if (this.recovered || !resume) return;
    const open = await this.exclusive(async () => {
      const pending = (await readScheduleRuns(this.runsFile)).filter(run => runningStatuses.has(run.status) && !this.own.has(run.id));
      for (const run of pending) this.own.add(run.id);
      return pending;
    });
    // Only once the runs were read: a failed read is tried again at the next tick.
    this.recovered = true;
    for (const run of open) {
      let schedule: Schedule | undefined;
      try { schedule = (await readScheduleDocument(this.projectDirectory(run.scheduleProject ?? run.project))).schedules.find(item => item.id === run.scheduleId); }
      catch { schedule = undefined; }
      if (!schedule) {
        await this.updateRun(run.id, { status: "failed", finishedAt: this.now().toISOString(),
          reason: "Phren Hook restarted during this run, and its schedule no longer exists." })
          .catch(error => this.log(`[schedule] Could not close run ${run.id}: ${String(error)}`));
        continue;
      }
      const known = schedule;
      this.log(`[schedule] Following run ${run.id} of "${known.name}", left ${run.status} by an earlier Hook process.`);
      void resume(run, known)
        .catch((error): ScheduleRunOutcome => ({ status: "failed", reason: error instanceof Error ? error.message : "The scheduled agent failed." }))
        .then(result => this.finishRun(run.id, known, result.status, result.reason))
        .catch(error => this.log(`[schedule] Could not finish run ${run.id}: ${String(error)}`));
    }
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    this.lastTickAt = this.now();
    try {
      this.approvals.initialize();
      await this.recoverOpenRuns().catch(error => this.log(`[schedule] Recovering open runs failed: ${String(error)}`));
      const status = await this.statuses(), now = this.now();
      for (const schedule of status.schedules) {
        if (!schedule.enabled || schedule.running || !schedule.nextRun || new Date(schedule.nextRun) > now) continue;
        await this.launchNow(schedule.project, schedule.id, true).catch(() => {});
      }
    } finally { this.ticking = false; }
  }

  close(): void { this.launch.close?.(); }
}
