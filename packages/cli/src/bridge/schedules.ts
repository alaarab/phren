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
  readScheduleDocumentSync, readScheduleState, withScheduleLock, writeScheduleDocumentSync, writeScheduleRuns,
  type Schedule, type ScheduleLaunchRecord, type ScheduleLauncher, type ScheduleLaunchResult, type ScheduleNotify, type ScheduleOccurrence, type ScheduleRun, type ScheduleRunOutcome, type SchedulePushSender, type ScheduleStatus,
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
type ReceivedScheduleEvent = ScheduleEvent & {
  duplicate: boolean; receivedAt: string; schedule: Schedule; history: ScheduleRun[]; directories: string[];
};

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
  private readonly dispatching = new Set<string>();
  /** Runs this process launched; any other open run was left by an earlier Hook. */
  private readonly own = new Set<string>();
  private readonly pendingTerminal = new Map<string, Partial<ScheduleRun>>();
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

  private projectDirectory(project: string, directories = this.projectDirectories()): string {
    const found = directories.find(directory => path.basename(directory).toLowerCase() === project.toLowerCase());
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

  /** Bind an old run to the first one-time definition this Hook sees.
   * Run before taking the YAML edit lock, in the same order as prepareRun. */
  async rememberOnce(project: string, schedule: Schedule): Promise<void> {
    if (schedule.every !== "once" || !this.owns(schedule)) return;
    await this.exclusive(async () => this.pinOnce(project, schedule, await readScheduleState(this.runsFile)));
  }

  private async pinOnce(project: string, schedule: Schedule, { runs, consumed }: Awaited<ReturnType<typeof readScheduleState>>): Promise<void> {
    const key = `${project}/${schedule.id}`;
    if (consumed.get(key)?.once) return;
    const last = runs.filter(run => (run.scheduleProject ?? run.project) === project && run.scheduleId === schedule.id
      && (!run.outcome || run.outcome === "accepted")).at(-1);
    const startedAt = consumed.get(key)?.startedAt ?? last?.startedAt;
    if (!startedAt) return;
    consumed.set(key, { startedAt, once: schedule.once });
    await writeScheduleRuns(this.runsFile, runs, consumed);
  }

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
    const { runs, consumed } = await readScheduleState(this.runsFile), result: ScheduleStatus[] = [], computer = this.computer(), names = this.names();
    for (const directory of this.projectDirectories()) {
      let schedules: Schedule[];
      try { schedules = (await readScheduleDocument(directory)).schedules; } catch { continue; }
      const project = path.basename(directory);
      for (const schedule of schedules) {
        const matching = runs.filter(run => (run.scheduleProject ?? run.project) === project && run.scheduleId === schedule.id);
        const { lastRun: last, lastRuns } = latestScheduleBatch(matching);
        const running = matching.some(run => runningStatuses.has(run.status));
        const owned = this.owns(schedule, names);
        const occurrence = consumed.get(`${project}/${schedule.id}`);
        if (owned && schedule.every === "once" && !occurrence?.once && (occurrence || last)) await this.rememberOnce(project, schedule);
        const due = owned ? nextRun(schedule, occurrence ?? last) : null;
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
    const work = this.exclusive(async () => {
      // Broken definitions affect only their own project. A transient read
      // failure aborts the entire admission before anything has been reserved.
      const omit = (directory: string, error: unknown) => {
        const problem = error as { code?: string; mark?: { line?: number } };
        if (RETRYABLE_READS.has(problem.code ?? "")) throw error;
        const line = problem.mark?.line;
        const category = typeof line === "number" ? `YAML error on line ${line + 1}` : problem.code ? "read error" : "invalid schedule";
        this.log(`[schedule] Left out ${path.basename(directory)}: ${category}.`);
      };
      const matches = (schedule: Schedule) => schedule.every === "event" && schedule.event === event.event && this.owns(schedule);
      const definitions = new Map<string, Schedule[]>();
      const directories = getProjectDirs(this.store, undefined, { throwOnScanError: true });
      for (const directory of directories) {
        try {
          const schedules = (await readScheduleDocument(directory)).schedules.filter(matches);
          if (schedules.length) definitions.set(directory, schedules);
        } catch (error) { omit(directory, error); }
      }
      this.approvals.initialize();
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
      const history = await readScheduleRuns(this.runsFile);
      const key = createHash("sha256").update(event.deliveryId).digest("hex");
      // Each reservation contains the delivery ID. It also covers a restart
      // between the atomic history replacement and the separate bounded ledger.
      const duplicate = ids.includes(key) || history.some(run => run.trigger?.deliveryId === event.deliveryId);
      const staged: { directory: string; schedule: Schedule; prepared?: PreparedSchedule; failed?: ScheduleRun }[] = [];
      for (const [directory, schedules] of definitions) {
        const project = path.basename(directory);
        for (const schedule of schedules) {
          const received = { ...event, duplicate, receivedAt, schedule, history, directories };
          try {
            const prepared = await this.prepareRun(project, schedule.id, false, undefined, received);
            if (prepared) staged.push({ directory, schedule, prepared });
          } catch (error) {
            if (RETRYABLE_READS.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
            // Unavailable targets fail independently of healthy siblings.
            const failed: ScheduleRun = { id: randomUUID(), scheduleId: schedule.id, project, scheduleProject: project,
              startedAt: receivedAt, finishedAt: this.now().toISOString(), status: "failed", outcome: "accepted",
              trigger: { event: event.event, deliveryId: event.deliveryId }, launch: { mode: "headless" },
              fields: scheduleEventPrompt(schedule, event).fields,
              reason: redactSecretsForLog(error instanceof Error ? error.message : "Schedule preparation failed.").slice(0, 1000) };
            staged.push({ directory, schedule, failed });
          }
        }
      }

      // Source discovery can take time. Check every definition again without
      // yielding between the check and assembling the single reservation write.
      const current = new Map<string, Schedule[]>();
      for (const directory of definitions.keys()) {
        try { current.set(directory, readScheduleDocumentSync(directory).schedules.filter(matches)); }
        catch (error) { omit(directory, error); }
      }
      const runs: ScheduleRun[] = [], launches: PreparedSchedule[] = [];
      const failures: { run: ScheduleRun; schedule: Schedule }[] = [];
      for (const { directory, schedule, prepared, failed } of staged) {
        const latest = current.get(directory)?.find(item => item.id === schedule.id);
        if (!latest) continue;
        if (JSON.stringify(latest) !== JSON.stringify(schedule)) {
          const project = path.basename(directory);
          runs.push({ id: randomUUID(), scheduleId: schedule.id, project, scheduleProject: project,
            startedAt: receivedAt, finishedAt: receivedAt, status: "skipped", outcome: duplicate ? "duplicate" : "ignored",
            trigger: { event: event.event, deliveryId: event.deliveryId }, launch: { mode: "headless" } });
        } else if (failed) {
          runs.push(failed);
          failures.push({ run: failed, schedule });
        } else if (prepared) {
          runs.push(...prepared.decisions ?? prepared.children.map(child => child.run));
          if (prepared.children.length) launches.push(prepared);
        }
      }
      if (runs.length) await writeScheduleRuns(this.runsFile, [...history, ...runs]);
      for (const prepared of launches) for (const child of prepared.children) this.own.add(child.run.id);
      if (!ids.includes(key)) {
        try { await atomicInPrivateDir(file, JSON.stringify([...ids, key].slice(-1000)) + "\n"); }
        catch (error) {
          if (!runs.length) throw error;
          this.log("[schedule] Delivery recorded in history only. Could not update the delivery ledger.");
        }
      }
      return { response: { ok: true as const, duplicate, runs }, launches, failures };
    }).catch(error => {
      if (RETRYABLE_READS.has((error as NodeJS.ErrnoException).code ?? "")) throw new BridgeError(503, "Could not read schedules. Try again.");
      throw error;
    });
    // Serialize only ledger updates and durable reservations. External worker
    // startup is independent of later deliveries and their acknowledgements.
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
    const prepare = async (): Promise<PreparedSchedule | undefined> => {
      const projectDir = this.projectDirectory(projectName, event?.directories), project = path.basename(projectDir);
      // An event never fires a one-time schedule, so it has no firings to keep.
      const { runs, consumed } = event ? { runs: event.history, consumed: new Map<string, ScheduleOccurrence>() } : await readScheduleState(this.runsFile);
      const stored = event?.schedule ?? readScheduleDocumentSync(projectDir).schedules.find(item => item.id === id);
      if (!stored) throw new BridgeError(404, `Schedule "${id}" was not found in ${project}.`);
      let schedule: Schedule = stored;
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== schedule.updatedAt) {
        throw new BridgeError(409, "This computer has a different schedule revision. Wait for store sync to finish, refresh the schedule, and try Run now again.");
      }
      if (!this.owns(schedule)) throw new BridgeError(409, `${schedule.computer} owns this schedule; run it from that computer.`);
      const matching = runs.filter(run => (run.scheduleProject ?? run.project) === project && run.scheduleId === id);
      if (schedule.every === "once") await this.pinOnce(project, schedule, { runs, consumed });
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
      const key = `${project}/${id}`;
      const due = nextRun(schedule, consumed.get(key) ?? matching.at(-1));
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
        const targetDir = this.projectDirectory(name, event?.directories), target = path.basename(targetDir);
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
      if (event) return { schedule, children }; // Ingestion reserves all matching schedules together.
      // One atomic replacement reserves every target before any external launch.
      if (schedule.every === "once") consumed.set(key, { startedAt, once: schedule.once });
      else consumed.delete(key);
      await writeScheduleRuns(this.runsFile, [...runs, ...children.map(child => child.run)], consumed);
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
    };
    // Event admission already holds the scheduler lock for the whole batch.
    return event ? prepare() : this.exclusive(prepare);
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
        return this.finishRun(child.run, prepared.schedule, "failed", reason);
      }
      if (launched.skipped) {
        return this.recordStatus(child.run, { status: "skipped", finishedAt: this.now().toISOString(), reason: launched.skipped, launch: launched.launch });
      }
      // Observe even an immediate exit while the running record is being retried.
      const completion = launched.completion?.catch((error): ScheduleRunOutcome => ({
        status: "failed", reason: error instanceof Error ? error.message : "The scheduled agent failed.",
      }));
      const running = await this.recordStatus(child.run, { status: "running", launch: launched.launch });
      const notified = this.notifyRun(running, prepared.schedule, "scheduleStarted");
      if (completion) void completion.then(result =>
        this.finishRun(running, prepared.schedule, result.status, result.reason, notified, result.reply)
      ).catch(error => this.log(`[schedule] Could not finish run ${child.run.id}: ${String(error)}`));
      await notified;
      return running;
    }));
  }

  private async recordStatus(run: ScheduleRun, patch: Partial<ScheduleRun> & { status: ScheduleRun["status"] }): Promise<ScheduleRun> {
    for (const delay of [0, 50, 200]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      try { return await this.updateRun(run.id, patch); }
      catch { this.log(`[schedule] Could not record ${patch.status} for run ${run.id}.`); }
    }
    // The reservation still prevents overlap. A terminal patch needs one more
    // chance on the next tick, without launching or notifying a second time.
    if (!runningStatuses.has(patch.status)) this.pendingTerminal.set(run.id, patch);
    return { ...run, ...patch };
  }

  private async updateRun(id: string, patch: Partial<ScheduleRun>): Promise<ScheduleRun> {
    return this.exclusive(async () => {
      const { runs, consumed } = await readScheduleState(this.runsFile), index = runs.findIndex(run => run.id === id);
      if (index < 0) throw new Error("The schedule run record disappeared.");
      runs[index] = { ...runs[index], ...patch };
      await writeScheduleRuns(this.runsFile, runs, consumed);
      return runs[index];
    });
  }

  private async finishRun(previous: ScheduleRun, schedule: Schedule, status: ScheduleRunOutcome["status"], reason?: string,
    previousNotification?: Promise<unknown>, reply?: string): Promise<ScheduleRun> {
    // A quiet schedule that found nothing stays quiet; one that found something says what in its notification.
    const quiet = schedule.quiet && status === "finished" && isQuietReply(reply);
    const headline = schedule.quiet && status === "finished" && reply && !quiet ? replyHeadline(reply) : undefined;
    const run = await this.recordStatus(previous, { status, launch: previous.launch, finishedAt: this.now().toISOString(), ...(reason ? { reason } : {}), ...(quiet ? { quiet: true } : {}) });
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
        const reason = "Phren Hook restarted during this run, and its schedule no longer exists.";
        await this.launch.withdraw?.(run.id, reason);
        await this.recordStatus(run, { status: "failed", finishedAt: this.now().toISOString(), reason });
        continue;
      }
      const known = schedule;
      this.log(`[schedule] Following run ${run.id} of "${known.name}", left ${run.status} by an earlier Hook process.`);
      void resume(run, known)
        .catch((error): ScheduleRunOutcome => ({ status: "failed", reason: error instanceof Error ? error.message : "The scheduled agent failed." }))
        .then(result => this.finishRun(run, known, result.status, result.reason))
        .catch(error => this.log(`[schedule] Could not finish run ${run.id}: ${String(error)}`));
    }
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    this.lastTickAt = this.now();
    try {
      for (const [id, patch] of [...this.pendingTerminal]) {
        this.pendingTerminal.delete(id);
        await this.updateRun(id, patch).catch(() => this.log(`[schedule] Could not reconcile run ${id}.`));
      }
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
