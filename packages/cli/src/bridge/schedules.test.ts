import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as scheduleFormat from "./schedule-format.js";
import { HandOffQueue } from "./hand-off-queue.js";
import {
  Scheduler,
  STARTUP_BLOCK_WINDOW_MS,
  STARTUP_BLOCK_WINDOW_OPEN_MS,
  classifyStartupBlock,
  finalTurnFromLines,
  ownerQuestion,
  computerMatches,
  headlessCommand,
  headlessReply,
  isQuietReply,
  nextRun,
  parseSchedule,
  resumeScheduleRun,
  readScheduleRuns,
  readScheduleDocument,
  reusableLaunches,
  type ScheduleLaunchContext,
  scheduleSessionRoute,
  watchHerdrRun,
  writeScheduleDocument,
  writeScheduleRuns,
  type SchedulePushSender,
  type Schedule,
  type ScheduleRun,
  type ScheduleRunOutcome,
  type StartupWatchEnv,
} from "./schedules.js";
import type { SchedulePush } from "./push.js";
import { continueSession, createScheduleLauncher, headlessEnv, type ContinueEnv, type ScheduleDeliver } from "./schedule-launch.js";
import { BridgeError, type Json, type Target } from "./protocol.js";

const originalTimezone = process.env.TZ;
const temporary: string[] = [];

afterEach(async () => {
  if (originalTimezone === undefined) delete process.env.TZ; else process.env.TZ = originalTimezone;
  // A run's notification result is recorded after the completion chain; retry while that last write lands.
  await Promise.all(temporary.splice(0).map(directory => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })));
});

function schedule(fields: Partial<Schedule> = {}): Schedule {
  return parseSchedule({ id: "7f3a2c1d", name: "Nightly test sweep", enabled: true, computer: "Desk", harness: "codex",
    every: "daily", at: "07:30", prompt: "Run the tests.", createdAt: "2026-03-07T16:00:00.000Z",
    updatedAt: "2026-03-07T16:00:00.000Z", ...fields });
}

async function storeFixture(item: Schedule): Promise<{ store: string; project: string; runs: string }> {
  const store = await mkdtemp(path.join(tmpdir(), "phren-schedules-")); temporary.push(store);
  const project = path.join(store, "demo"); await mkdir(project);
  await writeScheduleDocument(project, [item]);
  return { store, project, runs: path.join(store, "runs.jsonl") };
}

function fakePush(values: SchedulePush[]): SchedulePushSender {
  return { notify: async value => { values.push(value); return { notified: true }; } };
}

// Real time, not event-loop turns: the run record and its push follow file
// I/O, which a slow CI runner finishes after 20 turns (seen on Linux).
const pollMs = 5, pollAttempts = 400;

async function waitForStatus(scheduler: Scheduler, status: ScheduleRun["status"]): Promise<ScheduleRun> {
  for (let attempt = 0; attempt < pollAttempts; attempt++) {
    const run = (await scheduler.history())[0];
    if (run?.status === status) return run;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  throw new Error(`Schedule run did not reach ${status}.`);
}

async function waitForPushes(values: SchedulePush[], count: number): Promise<void> {
  for (let attempt = 0; attempt < pollAttempts; attempt++) {
    if (values.length >= count) return;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  throw new Error(`Schedule produced ${values.length} of ${count} expected pushes.`);
}

async function waitForBlockNotified(scheduler: Scheduler): Promise<void> {
  for (let attempt = 0; attempt < pollAttempts; attempt++) {
    if ((await scheduler.history())[0]?.blockNotified) return;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  throw new Error("The blocked-at-startup push result was not recorded.");
}

it("keeps a launched worker reserved and follows it after the running write fails once", async () => {
  const item = schedule({ notify: ["failure"] }), fixture = await storeFixture(item);
  let finish!: (result: ScheduleRunOutcome) => void;
  const completion = new Promise<ScheduleRunOutcome>(resolve => { finish = resolve; });
  const launch = vi.fn(async () => ({ launch: { mode: "headless" as const, jobDir: fixture.project }, completion }));
  const scheduler = new Scheduler({ store: fixture.store, runsFile: fixture.runs, computer: "desk", now: () => new Date(), launch });
  const persist = scheduleFormat.writeScheduleRuns;
  const write = vi.spyOn(scheduleFormat, "writeScheduleRuns")
    .mockImplementationOnce(persist)
    .mockRejectedValueOnce(Object.assign(new Error("history unavailable"), { code: "EIO" }));
  try {
    const [run] = await scheduler.launchNow("demo", item.id);
    expect(write).toHaveBeenCalledTimes(3);
    expect(run.status).toBe("running");
    expect((await scheduler.history())[0]).toMatchObject({ status: "running", launch: { jobDir: fixture.project } });
    await expect(scheduler.launchNow("demo", item.id)).rejects.toMatchObject({ status: 409 });
    expect(launch).toHaveBeenCalledOnce();
  } finally {
    write.mockRestore();
    finish({ status: "finished" });
  }
  expect(await waitForStatus(scheduler, "finished")).toMatchObject({ launch: { jobDir: fixture.project } });
});

it.each(["skipped", "finished"] as const)("retries a failed %s history write without relaunching", async status => {
  const item = schedule({ notify: [] }), fixture = await storeFixture(item);
  const launch = vi.fn(async () => ({ launch: { mode: "headless" as const }, ...(status === "skipped"
    ? { skipped: "Busy" } : { completion: Promise.resolve({ status: "finished" as const }) }) }));
  const scheduler = new Scheduler({ store: fixture.store, runsFile: fixture.runs, computer: "Desk", now: () => new Date(), launch });
  const persist = scheduleFormat.writeScheduleRuns;
  let failed = false;
  const write = vi.spyOn(scheduleFormat, "writeScheduleRuns").mockImplementation(async (file, runs) => {
    if (!failed && runs.at(-1)?.status === status) { failed = true; throw new Error("Disk busy"); }
    return persist(file, runs);
  });
  try {
    await scheduler.launchNow("demo", item.id);
    await waitForStatus(scheduler, status);
    expect(failed).toBe(true);
    expect(launch).toHaveBeenCalledOnce();
    expect((await scheduler.statuses()).schedules[0].running).toBe(false);
  } finally { write.mockRestore(); }
});

it("reconciles an exhausted terminal write on the next tick without starting another worker", async () => {
  const item = schedule({ enabled: false, notify: [] }), fixture = await storeFixture(item);
  const launch = vi.fn(async () => ({ launch: { mode: "headless" as const }, skipped: "Busy" }));
  const scheduler = new Scheduler({ store: fixture.store, runsFile: fixture.runs, computer: "Desk", now: () => new Date(), launch });
  const persist = scheduleFormat.writeScheduleRuns;
  let failed = 0;
  const write = vi.spyOn(scheduleFormat, "writeScheduleRuns").mockImplementation(async (file, runs) => {
    if (runs.at(-1)?.status === "skipped") { failed++; throw new Error("Disk busy"); }
    return persist(file, runs);
  });
  try {
    await scheduler.launchNow("demo", item.id);
    expect(failed).toBe(3);
    expect((await scheduler.history())[0].status).toBe("launched");
  } finally { write.mockRestore(); }
  await scheduler.tick();
  expect((await scheduler.history())[0]).toMatchObject({ status: "skipped", reason: "Busy" });
  expect(launch).toHaveBeenCalledOnce();
});

const promptLines = [
  "\x1b[?25lAllow external CLAUDE.md file imports?",
  "This project's CLAUDE.md imports files outside the current working directory.",
  "\x1b[1m❯ 1. Yes, allow external imports",
  "  2. No, disable external imports",
];

interface WatchRun {
  prompts: string[];
  reads: () => number;
  finished: Promise<ScheduleRunOutcome>;
  stop: () => void;
}

async function driveWatch(options: {
  status?: string;
  ticks?: number;
  startElapsedMs?: number;
  lines?: () => string[];
  transcript?: (elapsedMs: number) => { size: number; mtimeMs: number } | undefined;
}): Promise<WatchRun> {
  const prompts: string[] = [];
  const target = { workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" };
  const status = options.status ?? "blocked";
  const startedAt = 0;
  let nowMs = options.startElapsedMs ?? 0;
  let ticks = 0;
  let reads = 0;
  const maxTicks = options.ticks ?? 100;
  const controller = new AbortController();
  const env: StartupWatchEnv = {
    now: () => nowMs,
    pause: async () => {
      nowMs += 1000;
      ticks++;
      if (ticks >= maxTicks) controller.abort();
    },
    panes: async () => [{ workspace_id: target.workspaceId, tab_id: target.tabId, pane_id: target.paneId, agent_status: status }],
    readPane: async () => { reads++; return options.lines ? options.lines() : promptLines; },
    resolveSession: async () => "aaaaaaaa-1111-4111-8111-111111111111",
    transcriptStamp: async () => options.transcript ? options.transcript(nowMs) : undefined,
  };
  const finished = watchHerdrRun("default", target, controller.signal,
    { source: "claude", startedAt, onBlocked: prompt => { prompts.push(prompt); } }, env);
  return { prompts, reads: () => reads, finished, stop: () => controller.abort() };
}

describe("scheduled prompt timing", () => {
  it("finds the next leap Sunday beyond eight years and rejects impossible month days", () => {
    process.env.TZ = "UTC";
    const item = schedule({ every: "cron", cron: "0 9 29 2 */7", createdAt: "2032-02-29T09:00:00.000Z" });
    expect(nextRun(item)?.toISOString()).toBe("2060-02-29T09:00:00.000Z");
    expect(nextRun({ ...item, cron: "0 9 30 2 *" })).toBeNull();
    expect(nextRun({ ...item, cron: "0 9 30 2 1" })?.toISOString()).toBe("2033-02-07T09:00:00.000Z");
  });

  it.each([
    ["0 9 */2 * *", "2026-01-03"],
    ["0 9 * * */2", "2026-01-03"],
    ["0 9 */2 * 5", "2026-01-09"],
    ["0 9 2 * */2", "2026-04-02"],
    ["0 9 3 * 5", "2026-01-02"],
  ])("matches cron day fields in %s", (cron, date) => {
    process.env.TZ = "UTC";
    const item = schedule({ every: "cron", cron, createdAt: "2026-01-01T09:00:00.000Z" });
    expect(nextRun(item)?.toISOString()).toBe(`${date}T09:00:00.000Z`);
  });

  it("computes all five schedule forms in the computer's local timezone across DST", () => {
    process.env.TZ = "America/Los_Angeles";
    expect(nextRun(schedule({ every: "interval", at: undefined, interval: "6h" }))?.toISOString()).toBe("2026-03-07T22:00:00.000Z");
    expect(nextRun(schedule())?.toISOString()).toBe("2026-03-08T14:30:00.000Z");
    expect(nextRun(schedule({ every: "weekly", days: ["sun"] }))?.toISOString()).toBe("2026-03-08T14:30:00.000Z");
    expect(nextRun(schedule({ every: "once", at: undefined, once: "2026-03-08T07:30:00" }))?.toISOString()).toBe("2026-03-08T14:30:00.000Z");
    expect(nextRun(schedule({ every: "cron", at: undefined, cron: "30 7 * * *" }))?.toISOString()).toBe("2026-03-08T14:30:00.000Z");
    expect(nextRun(schedule({ createdAt: "2026-10-31T16:00:00.000Z" }))?.toISOString()).toBe("2026-11-01T15:30:00.000Z");
  });

  it("reports today's edited time after a daily schedule changes from 02:00 to 14:10", () => {
    process.env.TZ = "America/Los_Angeles";
    // The last run was this morning at 02:00 local (09:00Z).
    const lastRun: ScheduleRun = { id: "run-one", scheduleId: "7f3a2c1d", project: "demo",
      startedAt: "2026-09-21T09:00:00.000Z", status: "finished", launch: { mode: "headless" } };
    // The pre-edit schedule already ran today, so its next run is tomorrow 02:00.
    expect(nextRun(schedule({ at: "02:00" }), lastRun)?.toISOString()).toBe("2026-09-22T09:00:00.000Z");
    // Edited to 14:10, the next run follows the new time today, not tomorrow.
    expect(nextRun(schedule({ at: "14:10" }), lastRun)?.toISOString()).toBe("2026-09-21T21:10:00.000Z");
  });

  it("matches machine keys case-insensitively and ignores only a trailing .local", () => {
    expect(computerMatches("Desk", "desk.local")).toBe(true);
    expect(computerMatches("DESK.local", "desk")).toBe(true);
    expect(computerMatches("Desk.example", "desk")).toBe(false);
    // macOS names one Mac three ways: Sharing's ComputerName, the Bonjour name and the hostname.
    expect(computerMatches("Sam’s Mac mini", "Sams-Mac-mini")).toBe(true);
    expect(computerMatches("Sam's Mac mini", "Sams-Mac-mini.local")).toBe(true);
    expect(computerMatches("Sam’s Mac mini", "Mac")).toBe(false);
    expect(computerMatches("Desk", "Desk 2")).toBe(false);
  });
});

describe("scheduled startup prompts", () => {
  const cwd = "/srv/nightly";

  it("passes each harness the headless flags that skip its own startup prompts", () => {
    const codex = headlessCommand(schedule({ harness: "codex" }), cwd);
    expect(codex.file).toBe("codex");
    expect(codex.cwd).toBe(cwd);
    expect(codex.args).toEqual(["exec", "--sandbox", "workspace-write", "-C", cwd,
      "--skip-git-repo-check", "--json", "-"]);
    expect(codex.args.some(arg => arg.startsWith("projects."))).toBe(false);

    const claude = headlessCommand(schedule({ harness: "claude" }), cwd);
    expect(claude.file).toBe("claude");
    expect(claude.cwd).toBe(cwd);
    expect(claude.args.slice(0, 5)).toEqual(["-p", "--output-format", "stream-json", "--settings",
      JSON.stringify({ enableAllProjectMcpServers: true })]);
    expect(claude.args).not.toContain("--skip-git-repo-check");

    const opencode = headlessCommand(schedule({ harness: "opencode" }), cwd);
    expect(opencode.file).toBe("opencode");
    expect(opencode.cwd).toBe(cwd);
    expect(opencode.args).toEqual(["run", "--format", "json", "--dir", cwd]);
    expect(opencode.args.some(arg => arg.includes("skip-git-repo-check") || arg === "--settings")).toBe(false);

    const copilot = headlessCommand(schedule({ harness: "copilot", prompt: "-v is not a flag here" }), cwd);
    expect(copilot.file).toBe("copilot");
    expect(copilot.cwd).toBe(cwd);
    expect(copilot.args).toEqual(["--prompt=-v is not a flag here", "--allow-all-tools", "--output-format", "json"]);
  });

  it("keeps the model flag in every harness's headless argv", () => {
    for (const harness of ["claude", "codex", "opencode", "copilot"] as const) {
      const command = headlessCommand(schedule({ harness, model: "test-model" }), cwd);
      expect(command.args.indexOf("--model")).toBeGreaterThanOrEqual(0);
      expect(command.args[command.args.indexOf("--model") + 1]).toBe("test-model");
    }
  });

  it("keeps a schedule's account and gives a headless Claude run that account's config directory", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "phren-schedule-account-")); temporary.push(home);
    await mkdir(path.join(home, ".claude-work"));
    await writeFile(path.join(home, ".claude-work", ".claude.json"), "{}");
    const env = { HOME: home, PATH: "/bin" };
    // headlessEnv adds SUDO_ASKPASS when this computer's Hook installed its helper; keep the test independent of that.
    const bridge = process.env.PHREN_BRIDGE_HOME;
    process.env.PHREN_BRIDGE_HOME = path.join(home, "bridge");
    onTestFinished(() => { if (bridge === undefined) delete process.env.PHREN_BRIDGE_HOME; else process.env.PHREN_BRIDGE_HOME = bridge; });
    const work = schedule({ harness: "claude", account: "work" });
    expect(parseSchedule({ ...work }).account).toBe("work");
    expect(() => parseSchedule({ ...work, account: "Bad Slug" })).toThrow();
    expect(headlessEnv(work, env)).toEqual({ ...env, CLAUDE_CONFIG_DIR: path.join(home, ".claude-work") });
    expect(headlessEnv(schedule({ harness: "claude" }), env)).toBe(env);
    expect(headlessEnv(schedule({ harness: "claude", account: "default" }), env)).toEqual(env);
    expect(headlessEnv(schedule({ harness: "codex", account: "work" }), env)).toBe(env);
    expect(() => headlessEnv(schedule({ harness: "claude", account: "gone" }), env)).toThrow('account "gone", which is not set up');
  });

  it("reports the watch loop's real error instead of assuming Herdr disconnected", async () => {
    const target = { workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" };
    const result = await watchHerdrRun("default", target, new AbortController().signal, { source: "claude", startedAt: 0 }, {
      pause: async () => {},
      panes: async () => { throw new Error("Herdr: unknown method pane.list\nstack"); },
    });
    expect(result).toEqual({ status: "failed", reason: "Watching the scheduled prompt failed: Herdr: unknown method pane.list" });
  });

  it("classifies a fake pane that spent its first 90 seconds waiting at a startup prompt", () => {
    const prompt = classifyStartupBlock({ elapsedMs: STARTUP_BLOCK_WINDOW_MS, transcriptActive: false, status: "blocked", lines: promptLines });
    expect(prompt).toContain("Allow external CLAUDE.md file imports?");
    expect(prompt).toContain("1. Yes, allow external imports");
    expect(prompt).not.toContain("\x1b");
    expect(classifyStartupBlock({ elapsedMs: STARTUP_BLOCK_WINDOW_MS - 1, transcriptActive: false, status: "blocked", lines: promptLines })).toBeUndefined();
    expect(classifyStartupBlock({ elapsedMs: STARTUP_BLOCK_WINDOW_MS + STARTUP_BLOCK_WINDOW_OPEN_MS, transcriptActive: false,
      status: "blocked", lines: promptLines })).toBeDefined();
    expect(classifyStartupBlock({ elapsedMs: STARTUP_BLOCK_WINDOW_MS + STARTUP_BLOCK_WINDOW_OPEN_MS + 1, transcriptActive: false,
      status: "blocked", lines: promptLines })).toBeUndefined();
    expect(classifyStartupBlock({ elapsedMs: STARTUP_BLOCK_WINDOW_MS, transcriptActive: true, status: "blocked", lines: promptLines })).toBeUndefined();
    expect(classifyStartupBlock({ elapsedMs: STARTUP_BLOCK_WINDOW_MS, transcriptActive: false, status: "working", lines: promptLines })).toBeUndefined();
    expect(classifyStartupBlock({ elapsedMs: STARTUP_BLOCK_WINDOW_MS, transcriptActive: false, status: "unknown", lines: promptLines })).toBeUndefined();
    expect(classifyStartupBlock({ elapsedMs: STARTUP_BLOCK_WINDOW_MS, transcriptActive: false, status: "blocked", lines: [] })).toBeUndefined();
    expect(classifyStartupBlock({ elapsedMs: STARTUP_BLOCK_WINDOW_MS, transcriptActive: false, status: "blocked",
      lines: ["Claude Code v2.1.233", "© Anthropic", "✻ Thinking…"] })).toBeUndefined();
    const banner = Array.from({ length: 30 }, (_, index) => `banner line ${index}`).concat(promptLines);
    const tail = classifyStartupBlock({ elapsedMs: STARTUP_BLOCK_WINDOW_MS, transcriptActive: false, status: "blocked", lines: banner });
    expect(tail).toContain("Allow external CLAUDE.md file imports?");
    expect(tail).not.toContain("banner line 0");
  });

  it("reports ownership: another computer's schedule has no next run and refuses Run now; the Hook id is a name", async () => {
    const fixture = await storeFixture(schedule({ computer: "Laptop" }));
    const launch = async () => { throw new Error("must not launch"); };
    const desk = new Scheduler({ now: () => new Date("2026-09-21T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", launch });
    expect((await desk.statuses()).schedules[0]).toMatchObject({ owned: false, nextRun: null });
    await expect(desk.launchNow("demo", "7f3a2c1d")).rejects.toThrow("Laptop owns this schedule");
    const byId = new Scheduler({ now: () => new Date("2026-09-21T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "laptop-hostname", aliases: ["Laptop"], launch });
    expect((await byId.statuses()).schedules[0]).toMatchObject({ owned: true, nextRun: expect.any(String) });
  });

  it("records a run blocked at startup with the visible prompt and pushes it as blocked", async () => {
    const fixture = await storeFixture(schedule({ notify: ["failure"] }));
    const pushes: SchedulePush[] = [];
    let report!: (promptText: string) => void;
    const completion = new Promise<{ status: "finished" }>(() => {});
    const scheduler = new Scheduler({ now: () => new Date("2026-09-21T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", push: fakePush(pushes), launch: async context => {
        report = context.blockedStartup!;
        return { launch: { mode: "herdr", server: "default", workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" }, completion };
      } });
    const [run] = await scheduler.launchNow("demo", "7f3a2c1d");
    report("Allow external CLAUDE.md file imports?\n❯ 1. Yes, allow external imports");
    const blocked = await waitForStatus(scheduler, "blocked");
    expect(blocked.blockedStartupPrompt).toContain("Allow external CLAUDE.md file imports?");
    expect(blocked.finishedAt).toBeUndefined();
    await waitForPushes(pushes, 1);
    expect(pushes[0]).toMatchObject({ kind: "scheduleBlocked", status: "blocked",
      reason: expect.stringContaining("Allow external CLAUDE.md file imports?") });
    await waitForBlockNotified(scheduler);
    const history = await scheduler.history();
    expect(history[0]).toMatchObject({ id: run.id, status: "blocked", blockNotified: true });
    expect(history[0].blockedStartupPrompt).toContain("Allow external CLAUDE.md file imports?");
    const statuses = await scheduler.statuses();
    expect(statuses.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(statuses.schedules[0]).toMatchObject({ running: true, lastRun: { status: "blocked" } });
    expect(statuses.schedules[0].lastRun?.blockedStartupPrompt).toContain("Allow external CLAUDE.md file imports?");
  });

  it("keeps a blocked run from launching the same schedule again", async () => {
    const fixture = await storeFixture(schedule({ every: "interval", at: undefined, interval: "30m", createdAt: "2026-09-20T08:00:00.000Z" }));
    const blocked: ScheduleRun = { id: "run-blocked", scheduleId: "7f3a2c1d", project: "demo", startedAt: "2026-09-20T08:30:00.000Z",
      status: "blocked", blockedStartupPrompt: "Do you trust the files in this folder?", launch: { mode: "herdr", server: "default",
        workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" } };
    await writeScheduleRuns(fixture.runs, [blocked]);
    let launches = 0;
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", launch: async () => { launches++; return { launch: { mode: "headless" } }; } });
    await scheduler.tick();
    expect(launches).toBe(0);
    const kept = await readScheduleRuns(fixture.runs);
    expect(kept[0]).toMatchObject({ status: "blocked", blockedStartupPrompt: "Do you trust the files in this folder?" });
  });

  it("sends no second terminal push when a notified blocked run later finishes", async () => {
    const fixture = await storeFixture(schedule({ notify: ["finish", "failure"] }));
    const pushes: SchedulePush[] = [];
    let report!: (promptText: string) => void;
    let finish!: (value: { status: "finished" }) => void;
    const completion = new Promise<{ status: "finished" }>(resolve => { finish = resolve; });
    const scheduler = new Scheduler({ now: () => new Date("2026-09-21T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", push: fakePush(pushes), launch: async context => {
        report = context.blockedStartup!;
        return { launch: { mode: "herdr", server: "default", workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" }, completion };
      } });
    await scheduler.launchNow("demo", "7f3a2c1d");
    report("Do you trust the files in this folder?\n❯ 1. Yes, proceed");
    await waitForStatus(scheduler, "blocked");
    await waitForPushes(pushes, 1);
    await waitForBlockNotified(scheduler);
    finish({ status: "finished" });
    await waitForStatus(scheduler, "finished");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(pushes.map(push => push.kind)).toEqual(["scheduleBlocked"]);
    const history = await scheduler.history();
    expect(history[0]).toMatchObject({ status: "finished", blockNotified: true });
    expect(history[0].blockedStartupPrompt).toContain("Do you trust the files in this folder?");
  });
});

describe("blocked-at-startup watch loop", () => {
  it("does not classify when the transcript first appears after the grace period", async () => {
    const watch = await driveWatch({
      ticks: 95,
      transcript: elapsedMs => elapsedMs >= 40_000 ? { size: 128, mtimeMs: 1 } : undefined,
    });
    await watch.finished;
    expect(watch.prompts).toHaveLength(0);
    expect(watch.reads()).toBe(0);
  });

  it("does not classify when an early transcript then advances during the window", async () => {
    const watch = await driveWatch({
      ticks: 95,
      transcript: elapsedMs => elapsedMs < 5_000 ? { size: 10, mtimeMs: 1 } : { size: 96, mtimeMs: 2 },
    });
    await watch.finished;
    expect(watch.prompts).toHaveLength(0);
    expect(watch.reads()).toBe(0);
  });

  it("does not classify an unknown pane status", async () => {
    const watch = await driveWatch({ status: "unknown", ticks: 95 });
    await watch.finished;
    expect(watch.prompts).toHaveLength(0);
    expect(watch.reads()).toBe(0);
  });

  it("stops reading the pane once the classification window has closed", async () => {
    const watch = await driveWatch({ ticks: 120, startElapsedMs: 100_000 });
    await watch.finished;
    expect(watch.prompts).toHaveLength(0);
    expect(watch.reads()).toBe(0);
  });

  it("reads the pane at most three times and then abandons the window", async () => {
    const watch = await driveWatch({ ticks: 120, lines: () => [] });
    await watch.finished;
    expect(watch.prompts).toHaveLength(0);
    expect(watch.reads()).toBe(3);
  });

  it("stops reading the pane after the first recorded block", async () => {
    const watch = await driveWatch({ ticks: 120 });
    await watch.finished;
    expect(watch.prompts).toHaveLength(1);
    expect(watch.reads()).toBe(1);
  });
});

describe("Scheduler", () => {
  it("reads the documented JSONL example as one real run and its one-time occurrence", async () => {
    const doc = await readFile(new URL("../../../../docs/schedules.md", import.meta.url), "utf8");
    const example = doc.replaceAll("\r\n", "\n").match(/```jsonl\n([^`]*"consumed"[^`]*)```/)?.[1];
    expect(example).toBeDefined();
    const fixture = await storeFixture(schedule());
    await writeFile(fixture.runs, example!);
    const runs = await readScheduleRuns(fixture.runs);
    expect(runs).toHaveLength(1);
    await writeScheduleRuns(fixture.runs, runs);
    expect(await readFile(fixture.runs, "utf8")).toBe(example);
  });

  it("remembers Monday's firing after 2001 unrelated minute runs and a restart", async () => {
    process.env.TZ = "UTC";
    const item = schedule({ every: "weekly", days: ["mon"], notify: [] });
    const fixture = await storeFixture(item);
    let now = new Date("2026-03-09T07:30:00Z"), launches = 0;
    const restart = () => new Scheduler({ now: () => now, store: fixture.store, runsFile: fixture.runs, computer: "Desk",
      launch: async () => { launches++; return { launch: { mode: "headless" }, completion: Promise.resolve({ status: "finished" as const }) }; } });
    const first = restart();
    await first.tick();
    const weekly = await waitForStatus(first, "finished");
    const minutes = Array.from({ length: 2001 }, (_, i): ScheduleRun => ({
      id: `minute-${i}`, scheduleId: item.id, project: "other", status: "finished", launch: { mode: "headless" },
      startedAt: new Date(now.getTime() + (i + 1) * 60_000).toISOString(),
    }));
    await writeScheduleRuns(fixture.runs, [weekly, ...minutes]);
    now = new Date(minutes.at(-1)!.startedAt);
    const resumed = restart();
    expect(await resumed.history({ project: "demo" })).toEqual([weekly]);
    const rows = (await readFile(fixture.runs, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(rows).toHaveLength(2001);
    expect(rows.every(row => row.id && row.launch && row.status)).toBe(true);
    expect(rows[0]).toEqual(weekly);
    await resumed.tick();
    expect(launches).toBe(1);
    expect((await resumed.statuses()).schedules[0].nextRun).toBe("2026-03-16T07:30:00.000Z");
    now = new Date("2026-03-16T07:30:00Z");
    await resumed.tick();
    expect(launches).toBe(2);
    await waitForStatus(resumed, "finished");
  });

  it("pins an early legacy run to the first observed time before any later edit", async () => {
    process.env.TZ = "UTC";
    const item = schedule({ every: "once", once: "2026-09-20T09:00:00", updatedAt: "2026-09-20T08:30:00Z" });
    const fixture = await storeFixture(item);
    const legacy = { id: "old", scheduleId: item.id, project: "demo", status: "finished",
      startedAt: "2026-09-20T08:00:00Z", launch: { mode: "headless" } };
    await writeFile(fixture.runs, JSON.stringify(legacy) + "\n");
    let launches = 0;
    const restart = () => new Scheduler({ now: () => new Date("2026-09-20T09:00:00Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", launch: async () => { launches++; return { launch: { mode: "headless" } }; } });
    expect((await restart().statuses()).schedules[0].nextRun).toBeNull();
    const rows = (await readFile(fixture.runs, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(rows).toEqual([legacy, { consumed: `demo/${item.id}`, startedAt: legacy.startedAt, once: item.once }]);
    await restart().tick();
    expect(launches).toBe(0);
    // An older Hook rewrites only the lines it recognizes as runs.
    await writeFile(fixture.runs, JSON.stringify(legacy) + "\n");
    const later = "2026-09-21T10:00:00";
    await writeScheduleDocument(fixture.project, [{ ...item, once: later }]);
    expect((await restart().statuses()).schedules[0].nextRun).toBe(`${later}.000Z`);
  });

  it.each(["early", "late"])("consumes only the scheduled time of a one-time run when it runs %s", async timing => {
    process.env.TZ = "UTC";
    const item = schedule({ every: "once", once: "2026-09-20T09:00:00", notify: [] });
    const fixture = await storeFixture(item);
    let now = new Date(timing === "early" ? "2026-09-20T08:00:00Z" : "2026-09-20T10:00:00Z");
    const fired: string[] = [];
    const scheduler = new Scheduler({ now: () => now, store: fixture.store, runsFile: fixture.runs, computer: "Desk",
      launch: async ({ schedule }) => {
        fired.push(schedule.once!);
        return { launch: { mode: "headless" }, completion: Promise.resolve({ status: "finished" as const }) };
      } });
    if (timing === "early") await scheduler.launchNow("demo", item.id);
    else await scheduler.tick();
    await waitForStatus(scheduler, "finished");
    now = new Date("2026-09-20T10:01:00Z");
    const enabled = { ...item, enabled: true, updatedAt: now.toISOString() };
    await writeScheduleDocument(fixture.project, [enabled]);
    await scheduler.tick();
    expect(fired).toEqual([item.once]);
    const later = "2026-09-21T09:00:00";
    now = new Date("2026-09-20T10:02:00Z");
    await writeScheduleDocument(fixture.project, [{ ...enabled, once: later, updatedAt: now.toISOString() }]);
    await scheduler.tick();
    expect(fired).toHaveLength(1);
    expect((await scheduler.statuses()).schedules[0].nextRun).toBe(`${later}.000Z`);
    now = new Date(`${later}Z`);
    await scheduler.tick();
    expect(fired).toEqual([item.once, later]);
    await waitForStatus(scheduler, "finished");
  });

  it("does not launch a schedule with a running record", async () => {
    const fixture = await storeFixture(schedule({ every: "interval", at: undefined, interval: "30m", createdAt: "2026-09-20T08:00:00.000Z" }));
    const running: ScheduleRun = { id: "run-one", scheduleId: "7f3a2c1d", project: "demo", startedAt: "2026-09-20T08:30:00.000Z",
      status: "running", launch: { mode: "headless", jobDir: fixture.project } };
    await writeScheduleRuns(fixture.runs, [running]);
    let launches = 0;
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "desk.local", launch: async () => { launches++; return { launch: { mode: "headless" } }; } });
    await scheduler.tick();
    expect(launches).toBe(0);
    expect(await scheduler.history()).toEqual([running]);
  });

  it("records before launch and disables a once schedule", async () => {
    process.env.TZ = "UTC";
    const fixture = await storeFixture(schedule({ every: "once", at: undefined, once: "2026-09-20T09:00:00", createdAt: "2026-09-20T08:00:00.000Z" }));
    let recordedBeforeLaunch = false;
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T17:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", launch: async () => {
        recordedBeforeLaunch = (await readScheduleRuns(fixture.runs))[0]?.status === "launched";
        return { launch: { mode: "headless", jobDir: fixture.project }, completion: Promise.resolve({ status: "finished" }) };
      } });
    await scheduler.tick();
    expect(recordedBeforeLaunch).toBe(true);
    expect((await readFile(path.join(fixture.project, "schedules.yaml"), "utf8"))).toContain("enabled: false");
    expect((await scheduler.history())[0]).toMatchObject({ scheduleId: "7f3a2c1d", project: "demo" });
  });

  it("keeps the newest 2000 history rows and complete batches for older open runs", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "phren-schedule-runs-")); temporary.push(root);
    const file = path.join(root, "runs.jsonl");
    const runs = Array.from({ length: 2005 }, (_, index): ScheduleRun => ({ id: `run-${index}`, scheduleId: "7f3a2c1d", project: "demo",
      startedAt: new Date(index * 1000).toISOString(), status: "finished", launch: { mode: "headless" } }));
    runs[0].status = "running";
    runs[0].batchId = runs[1].batchId = "open-batch";
    await writeScheduleRuns(file, runs);
    const kept = await readScheduleRuns(file);
    expect(kept).toHaveLength(2002);
    expect(kept[0]).toMatchObject({ id: "run-0", status: "running" });
    expect(kept[1].id).toBe("run-1");
    expect(kept[2].id).toBe("run-5");
    expect(kept.at(-1)?.id).toBe("run-2004");
  });

  it("sends only the selected start and finish notifications", async () => {
    const fixture = await storeFixture(schedule({ notify: ["start", "finish"] }));
    const pushes: SchedulePush[] = [];
    let finish!: (value: { status: "finished" }) => void;
    const completion = new Promise<{ status: "finished" }>(resolve => { finish = resolve; });
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", push: fakePush(pushes), launch: async () => ({ launch: { mode: "herdr", server: "default", workspaceId: "w1",
        tabId: "w1:t1", paneId: "w1:p1" }, completion }) });
    const [run] = await scheduler.launchNow("demo", "7f3a2c1d");
    expect(pushes.map(push => push.kind)).toEqual(["scheduleStarted"]);
    expect(pushes[0].route).toBe(scheduleSessionRoute(schedule(), { mode: "herdr", server: "default", workspaceId: "w1",
      tabId: "w1:t1", paneId: "w1:p1" }));
    finish({ status: "finished" });
    await waitForStatus(scheduler, "finished");
    await waitForPushes(pushes, 2);
    expect(pushes.map(push => push.kind)).toEqual(["scheduleStarted", "scheduleFinished"]);
    expect(new Set(pushes.map(push => push.runId))).toEqual(new Set([run.id]));
  });

  it("sends failure without start when that is the selected event", async () => {
    const fixture = await storeFixture(schedule({ notify: ["failure"] }));
    const pushes: SchedulePush[] = [];
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", push: fakePush(pushes), launch: async () => ({ launch: { mode: "headless" },
        completion: Promise.resolve({ status: "failed", reason: "Tests failed" }) }) });
    await scheduler.launchNow("demo", "7f3a2c1d");
    await waitForStatus(scheduler, "failed");
    await waitForPushes(pushes, 1);
    expect(pushes).toMatchObject([{ kind: "scheduleFailed", status: "failed", reason: "Tests failed" }]);
  });

  it("defaults to finish and failure notifications", async () => {
    const fixture = await storeFixture(schedule());
    const pushes: SchedulePush[] = [];
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", push: fakePush(pushes), launch: async () => ({ launch: { mode: "headless" },
        completion: Promise.resolve({ status: "finished" }) }) });
    await scheduler.launchNow("demo", "7f3a2c1d");
    await waitForStatus(scheduler, "finished");
    await waitForPushes(pushes, 1);
    expect(pushes.map(push => push.kind)).toEqual(["scheduleFinished"]);
  });

  it("keeps a quiet schedule silent when there is nothing to report, and puts the answer in its push when there is", async () => {
    for (const [reply, expected] of [["NOTHING_TO_REPORT", undefined], ["Your library book is due tomorrow.\nRenew it at the desk.", "Your library book is due tomorrow."]] as const) {
      const fixture = await storeFixture(schedule({ quiet: true }));
      const pushes: SchedulePush[] = [], prompts: string[] = [];
      const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
        computer: "Desk", push: fakePush(pushes), launch: async context => { prompts.push(context.schedule.prompt);
          return { launch: { mode: "headless" }, completion: Promise.resolve({ status: "finished" as const, reply }) }; } });
      await scheduler.launchNow("demo", "7f3a2c1d");
      const run = await waitForStatus(scheduler, "finished");
      expect(prompts[0]).toContain("end with exactly NOTHING_TO_REPORT");
      if (expected) {
        await waitForPushes(pushes, 1);
        expect(pushes).toMatchObject([{ kind: "scheduleFinished", status: "finished", reason: expected }]);
      } else {
        await new Promise(done => setTimeout(done, 50));
        expect(pushes).toEqual([]);
        expect((await readScheduleRuns(fixture.runs))[0]).toMatchObject({ status: "finished", quiet: true });
        expect(run.status).toBe("finished");
      }
    }
    // Without quiet, the prompt is the owner's and the push stays as it was.
    const fixture = await storeFixture(schedule());
    const pushes: SchedulePush[] = [], prompts: string[] = [];
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", push: fakePush(pushes), launch: async context => { prompts.push(context.schedule.prompt);
        return { launch: { mode: "headless" }, completion: Promise.resolve({ status: "finished" as const, reply: "NOTHING_TO_REPORT" }) }; } });
    await scheduler.launchNow("demo", "7f3a2c1d");
    await waitForPushes(pushes, 1);
    expect(prompts[0]).not.toContain("NOTHING_TO_REPORT");
    expect(pushes[0]).not.toHaveProperty("reason");
  });

  it("recognizes a quiet reply only when it is the whole answer", () => {
    for (const reply of ["NOTHING_TO_REPORT", " NOTHING_TO_REPORT.\n", "`NOTHING_TO_REPORT`", "**NOTHING_TO_REPORT**"]) expect(isQuietReply(reply)).toBe(true);
    for (const reply of [undefined, "", "The bill went up. NOTHING_TO_REPORT otherwise.", "nothing to report"]) expect(isQuietReply(reply)).toBe(false);
  });

  it("reads a headless run's final answer from each harness's own event log", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "phren-schedule-reply-")); temporary.push(dir);
    const logs = {
      claude: [{ type: "assistant", message: { content: [{ type: "text", text: "Working" }] } }, { type: "result", subtype: "success", result: "All clear." }],
      codex: [{ type: "item.completed", item: { type: "agent_message", text: "First" } }, { type: "item.completed", item: { type: "agent_message", text: "All clear." } }, { type: "turn.completed" }],
      copilot: [{ type: "assistant.message", data: { content: "All clear.", toolRequests: [] } }, { type: "assistant.turn_end", data: {} }, { type: "result", exitCode: 0 }],
      opencode: [{ type: "step_start", part: {} }, { type: "text", part: { type: "text", text: "All clear." } }, { type: "step_finish", part: {} }],
    } as const;
    for (const [harness, events] of Object.entries(logs)) {
      const file = path.join(dir, `${harness}.jsonl`);
      await writeFile(file, `${events.map(event => JSON.stringify(event)).join("\n")}\nnot json\n`);
      expect(await headlessReply(file, harness as Schedule["harness"])).toBe("All clear.");
    }
    expect(await headlessReply(path.join(dir, "missing.jsonl"), "claude")).toBeUndefined();
  });

  it("records and logs a missing push configuration without throwing", async () => {
    const fixture = await storeFixture(schedule({ notify: ["start"] }));
    const logs: string[] = [];
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", log: message => logs.push(message), launch: async () => ({ launch: { mode: "headless" } }) });
    const [run] = await scheduler.launchNow("demo", "7f3a2c1d");
    expect(await scheduler.history()).toMatchObject([{ id: run.id, notified: false, notifyReason: "no push config" }]);
    expect(logs.filter(message => message.includes("no push config"))).toHaveLength(1);
  });
});

describe("a scheduled turn that finished", () => {
  const target = { workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" };
  const report = "Reviewed the open pull requests.\n\n- Two need a reply\n- One is resolved";
  const claudeLines = (reply: string) => [
    JSON.stringify({ type: "user", message: { role: "user", content: "Review the open pull requests." } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }], stop_reason: "tool_use" } }),
    JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: reply }], stop_reason: null } }),
    JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 81234 }),
  ];

  async function watchUntil(status: string, lines: string[] | undefined): Promise<ScheduleRunOutcome> {
    return watchHerdrRun("default", target, new AbortController().signal, { source: "claude", startedAt: 0 }, {
      pause: async () => {},
      panes: async () => [{ workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", agent_status: status }],
      resolveSession: async () => "aaaaaaaa-1111-4111-8111-111111111111",
      finalTurn: async source => lines ? finalTurnFromLines(lines, source) : undefined,
    });
  }

  it("records a done pane after a completed Claude turn as finished", async () => {
    expect(await watchUntil("done", claudeLines(report))).toEqual({ status: "finished", reply: report });
    expect(await watchUntil("idle", claudeLines(report))).toEqual({ status: "finished", reply: report });
  });

  it("records a done pane with no readable transcript as finished", async () => {
    expect(await watchUntil("done", undefined)).toEqual({ status: "finished" });
  });

  it("records needs-you when the final reply asks the owner to choose", async () => {
    const reply = `${report}\n\nWhich one should I answer first?\n1. The billing request\n2. The access request`;
    expect(await watchUntil("done", claudeLines(reply))).toEqual({ status: "needs-you", reason: "Which one should I answer first?", reply });
  });

  it("records needs-you with the first line of a closing question", async () => {
    const reply = `${report}\n\n**Should I send the two replies now,\nor hold them for review?**`;
    expect(await watchUntil("idle", claudeLines(reply))).toEqual({ status: "needs-you", reason: "Should I send the two replies now,", reply });
  });

  it("still fails a pane whose status is not one Herdr reports for a live agent", async () => {
    expect(await watchUntil("gone", claudeLines(report))).toMatchObject({ status: "failed" });
  });

  // The shape Codex wrote on 2026-09-24 when a dispatched worker ran out of credits.
  const usageLimit = "You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Sep 26th, 2026 6:12 AM.";
  const codexLimited = [
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Review the parser." }] } }),
    JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t1", last_agent_message: null,
      error: { message: usageLimit, codex_error_info: "usage_limit_exceeded" } } }),
  ];

  it("reads the error a Codex turn ended on, and forgets it once a later turn starts or succeeds", () => {
    expect(finalTurnFromLines(codexLimited, "codex")).toEqual({ completed: true, error: usageLimit });
    const retried = [...codexLimited, JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Try again." }] } })];
    expect(finalTurnFromLines(retried, "codex")).toEqual({ completed: false });
    const succeeded = [...retried,
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reviewed." }] } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } })];
    expect(finalTurnFromLines(succeeded, "codex")).toEqual({ completed: true, lastAssistant: "Reviewed." });
  });

  it("reads a Claude subscription limit as the turn's error, keeping the reply before it as the last reply", () => {
    const user = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text } });
    // Mid-turn: the worker said where it was, then its next request hit the limit.
    const reply = JSON.stringify({ type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "Tokenizer fixed; grammar next." }] } });
    // The synthetic row Claude Code 2.1 writes when the subscription refuses the request, then its turn_duration.
    const limited = JSON.stringify({ type: "assistant", isApiErrorMessage: true, error: "rate_limit",
      message: { role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "You've hit your session limit · resets 3pm (UTC)" }] } });
    const duration = JSON.stringify({ type: "system", subtype: "turn_duration" });
    expect(finalTurnFromLines([user("Fix the parser."), reply, limited, duration], "claude")).toEqual({
      completed: true, lastAssistant: "Tokenizer fixed; grammar next.", error: "Claude usage limit: You've hit your session limit · resets 3pm (UTC)" });
    // Other API errors, and a transient rate limit Claude Code words differently, are not a usage limit.
    const lost = JSON.stringify({ type: "assistant", isApiErrorMessage: true, error: "server_error", message: { role: "assistant", content: [{ type: "text", text: "API Error: Connection lost." }] } });
    expect(finalTurnFromLines([user("Go."), lost], "claude").error).toBeUndefined();
  });

  it("records a Codex run that hit its usage limit as failed, with the limit as the reason", async () => {
    const outcome = await watchHerdrRun("default", target, new AbortController().signal, { source: "codex", startedAt: 0 }, {
      pause: async () => {},
      panes: async () => [{ workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", agent_status: "done" }],
      resolveSession: async () => "aaaaaaaa-1111-4111-8111-111111111111",
      finalTurn: async source => finalTurnFromLines(codexLimited, source),
    });
    expect(outcome).toEqual({ status: "failed", reason: usageLimit });
  });

  it("reads a turn's end from each harness", () => {
    expect(finalTurnFromLines(claudeLines(report), "claude")).toEqual({ completed: true, lastAssistant: report });
    expect(finalTurnFromLines(claudeLines(report).slice(0, 4), "claude")).toEqual({ completed: false, lastAssistant: report });
    const codex = [
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done. Merge it?" }] } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }),
    ];
    expect(finalTurnFromLines(codex, "codex")).toEqual({ completed: true, lastAssistant: "Done. Merge it?" });
    const opencode = [
      JSON.stringify({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "All green." }] }, stop_reason: "end_turn" } }),
    ];
    expect(finalTurnFromLines(opencode, "opencode")).toEqual({ completed: true, lastAssistant: "All green." });
    // Copilot ends a model call with turn_end; only the one after the final answer ends the turn.
    const copilot = [
      JSON.stringify({ type: "user.message", data: { content: "Fix it." } }),
      JSON.stringify({ type: "assistant.turn_start", data: {} }),
      JSON.stringify({ type: "assistant.message", data: { content: "Looking at the parser." } }),
      JSON.stringify({ type: "assistant.turn_end", data: {} }),
      JSON.stringify({ type: "assistant.turn_start", data: {} }),
      JSON.stringify({ type: "assistant.message", agentId: "sub-1", data: { content: "Sub-agent notes.", phase: "final_answer" } }),
      JSON.stringify({ type: "assistant.turn_end", agentId: "sub-1", data: {} }),
    ];
    expect(finalTurnFromLines(copilot, "copilot")).toEqual({ completed: false, lastAssistant: "Looking at the parser." });
    const answered = [...copilot,
      JSON.stringify({ type: "assistant.message", data: { content: "Fixed. Open a PR?", phase: "final_answer" } }),
      JSON.stringify({ type: "assistant.turn_end", data: {} })];
    expect(finalTurnFromLines(answered, "copilot")).toEqual({ completed: true, lastAssistant: "Fixed. Open a PR?" });
    expect(finalTurnFromLines([...copilot, JSON.stringify({ type: "abort", data: {} })], "copilot")).toMatchObject({ completed: false, interrupted: true });
    expect(finalTurnFromLines([...copilot, JSON.stringify({ type: "session.error", data: { message: "Quota exceeded" } })], "copilot"))
      .toMatchObject({ completed: true, error: "Quota exceeded" });
  });

  it("opens a new owner turn for image-only input", () => {
    const image = JSON.stringify({ type: "user", timestamp: "2026-11-01T15:00:02.000Z", message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } }] } });
    expect(finalTurnFromLines([...claudeLines(report), image], "claude")).toEqual({ completed: false });
  });

  it("never clears a finished turn's reply for a task notification", () => {
    const at = "2026-11-01T15:00:02.000Z";
    const notification = JSON.stringify({ type: "user", timestamp: at, origin: { kind: "task-notification" },
      message: { role: "user", content: "<task-notification>\n<task-id>bhook189</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<status>completed</status>\n<summary>Background command \"Run the suite\" completed (exit code 0)</summary>\n</task-notification>" } });
    const wrapped = JSON.stringify({ type: "user", timestamp: at,
      message: { role: "user", content: "<system-reminder>\n<task-notification><task-id>bhook189</task-id><status>completed</status></task-notification>\n</system-reminder>" } });
    const originOnly = JSON.stringify({ type: "user", timestamp: at, origin: { kind: "task-notification" },
      message: { role: "user", content: "PRIVATE OUTPUT" } });
    const background = JSON.stringify({ type: "assistant", origin: { kind: "task-notification" },
      message: { role: "assistant", content: [{ type: "text", text: "Background final output" }], stop_reason: "end_turn" } });
    for (const extra of [notification, wrapped, originOnly, background]) {
      expect(finalTurnFromLines([...claudeLines(report), extra], "claude")).toEqual({ completed: true, lastAssistant: report, ...([notification, wrapped].includes(extra) ? { finishedTasks: [at] } : {}) });
    }
  });

  it("still records a notification's finished background task without clearing the reply", () => {
    const at = "2026-11-01T15:00:02.000Z";
    const launch = [
      JSON.stringify({ type: "assistant", message: { role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "run suite" } }] } }),
      JSON.stringify({ type: "user", toolUseResult: { backgroundTaskId: "bash1" },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "started" }] } }),
    ];
    const notice = JSON.stringify({ type: "user", timestamp: at, origin: { kind: "task-notification" },
      message: { role: "user", content: "<task-notification>\n<task-id>bash1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<status>completed</status>\n</task-notification>" } });
    expect(finalTurnFromLines([...launch, ...claudeLines(report), notice], "claude"))
      .toMatchObject({ completed: true, lastAssistant: report, finishedTasks: [at] });
  });

  it("reads the recorded Copilot session's final answer", async () => {
    const lines = (await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/copilot/1.0.87/events.jsonl"), "utf8")).split("\n");
    // The log ends with a shutdown after the last answered turn.
    expect(finalTurnFromLines(lines, "copilot")).toMatchObject({ completed: true });
  });

  it("tells a question for the owner from a report that lists what it did", () => {
    expect(ownerQuestion(report)).toBeUndefined();
    expect(ownerQuestion("Done:\n1. Fixed the parser\n2. Added tests")).toBeUndefined();
    expect(ownerQuestion("Two ways forward. Pick one:\n1. Revert\n2. Patch forward")).toBe("Two ways forward. Pick one:");
    expect(ownerQuestion("Finished the sweep.\n\nWant me to open a PR?")).toBe("Want me to open a PR?");
  });

  it("stores needs-you in history and notifies it as a finish", async () => {
    const fixture = await storeFixture(schedule());
    const pushes: SchedulePush[] = [];
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", push: fakePush(pushes), launch: async () => ({ launch: { mode: "headless" },
        completion: Promise.resolve({ status: "needs-you" as const, reason: "Want me to open a PR?" }) }) });
    await scheduler.launchNow("demo", "7f3a2c1d");
    const run = await waitForStatus(scheduler, "needs-you");
    expect(run).toMatchObject({ status: "needs-you", reason: "Want me to open a PR?" });
    expect((await readScheduleRuns(fixture.runs))[0].status).toBe("needs-you");
    await waitForPushes(pushes, 1);
    expect(pushes).toMatchObject([{ kind: "scheduleFinished", status: "needs-you", reason: "Want me to open a PR?" }]);
  });
});

describe("runs an earlier Hook process left open", () => {
  const herdrRun = (fields: Partial<ScheduleRun> = {}): ScheduleRun => ({ id: "run-before-restart", scheduleId: "7f3a2c1d", project: "demo",
    startedAt: "2026-09-20T09:00:00.000Z", status: "running", launch: { mode: "herdr", server: "default", workspaceId: "w1", tabId: "w1:t1",
      paneId: "w1:p1", sessionId: "aaaaaaaa-1111-4111-8111-111111111111" }, ...fields });

  it("follows a run left running to its real end, then lets the schedule run again", async () => {
    const fixture = await storeFixture(schedule({ every: "interval", at: undefined, interval: "30m", createdAt: "2026-09-20T08:00:00.000Z" }));
    await writeScheduleRuns(fixture.runs, [herdrRun()]);
    const pushes: SchedulePush[] = [];
    let end!: (outcome: ScheduleRunOutcome) => void;
    const resumed: ScheduleRun[] = [];
    let launches = 0;
    const launch = Object.assign(async () => { launches++; return { launch: { mode: "headless" as const } }; }, {
      resume: (run: ScheduleRun) => { resumed.push(run); return new Promise<ScheduleRunOutcome>(resolve => { end = resolve; }); },
    });
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", push: fakePush(pushes), launch, log: () => {} });
    await scheduler.tick();
    // Still open while the pane works: the schedule does not start a second copy.
    expect(resumed.map(run => run.id)).toEqual(["run-before-restart"]);
    expect(launches).toBe(0);
    expect((await scheduler.history())[0].status).toBe("running");
    end({ status: "finished" });
    await waitForStatus(scheduler, "finished");
    await waitForPushes(pushes, 1);
    expect(pushes).toMatchObject([{ kind: "scheduleFinished", runId: "run-before-restart", status: "finished" }]);
    await scheduler.tick();
    expect(launches).toBe(1);
    expect(resumed).toHaveLength(1);
  });

  it("tries again at the next tick when the run history could not be read at the first", async () => {
    const fixture = await storeFixture(schedule());
    await mkdir(fixture.runs);
    const resumed: string[] = [];
    const launch = Object.assign(async () => ({ launch: { mode: "headless" as const } }), {
      resume: async (run: ScheduleRun): Promise<ScheduleRunOutcome> => { resumed.push(run.id); return { status: "finished" }; } });
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", push: fakePush([]), launch, log: () => {} });
    await scheduler.tick().catch(() => {});
    await rm(fixture.runs, { recursive: true });
    await writeScheduleRuns(fixture.runs, [herdrRun()]);
    await scheduler.tick();
    expect(resumed).toEqual(["run-before-restart"]);
    await waitForStatus(scheduler, "finished");
  });

  it("fails an open run whose schedule was removed, with the reason", async () => {
    const fixture = await storeFixture(schedule());
    await writeScheduleRuns(fixture.runs, [herdrRun({ scheduleId: "0badc0de" })]);
    const launch = Object.assign(async () => ({ launch: { mode: "headless" as const } }), {
      resume: async (): Promise<ScheduleRunOutcome> => { throw new Error("must not resume"); },
    });
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T06:00:00.000Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", launch, log: () => {} });
    await scheduler.tick();
    expect((await readScheduleRuns(fixture.runs))[0]).toMatchObject({ status: "failed",
      reason: "Phren Hook restarted during this run, and its schedule no longer exists.", finishedAt: "2026-09-20T06:00:00.000Z" });
  });

  it("settles each kind of left-open run honestly", async () => {
    const item = schedule({ harness: "claude" });
    const signal = new AbortController().signal;
    const watched: unknown[] = [];
    const watch = (async (...args: unknown[]) => { watched.push(args); return { status: "needs-you", reason: "Merge it?" }; }) as unknown as typeof watchHerdrRun;
    expect(await resumeScheduleRun(herdrRun({ status: "launched", launch: { mode: "headless" } }), item, signal, watch))
      .toEqual({ status: "failed", reason: "Phren Hook restarted before this run finished launching." });
    expect(await resumeScheduleRun(herdrRun({ status: "blocked" }), item, signal, watch)).toEqual({ status: "needs-you", reason: "Merge it?" });
    expect(watched).toEqual([["default", { workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" }, signal,
      { source: "claude", startedAt: Date.parse("2026-09-20T09:00:00.000Z"), sessionId: "aaaaaaaa-1111-4111-8111-111111111111" }]]);

    const jobDir = await mkdtemp(path.join(tmpdir(), "phren-schedule-job-")); temporary.push(jobDir);
    const headless = herdrRun({ launch: { mode: "headless", jobDir } });
    const manifest = (value: Record<string, unknown>) => writeFile(path.join(jobDir, "manifest.json"), JSON.stringify(value));
    await manifest({ status: "completed" });
    expect(await resumeScheduleRun(headless, item, signal, watch)).toEqual({ status: "finished" });
    await manifest({ status: "failed", exitCode: 2 });
    expect(await resumeScheduleRun(headless, item, signal, watch)).toEqual({ status: "failed", reason: "The scheduled agent exited with code 2." });
    await manifest({ status: "running" });
    expect(await resumeScheduleRun(headless, item, signal, watch))
      .toEqual({ status: "failed", reason: "Phren Hook restarted while this run was going, so its end was not observed." });
    expect(watched).toHaveLength(1);
  });
});


describe("multi-project schedules", () => {
  async function targets(item = schedule({ projects: ["alpha", "beta"], notify: [] })) {
    const fixture = await storeFixture(item);
    for (const name of ["alpha", "beta"]) {
      const directory = path.join(fixture.store, name), source = path.join(fixture.store, `.source-${name}`);
      await mkdir(directory); await mkdir(source);
      await writeFile(path.join(directory, "phren.project.yaml"), `sourcePath: ${JSON.stringify(source)}\n`);
    }
    return fixture;
  }

  it.each(["manual", "tick"])("%s launches each authoritative target once with all records durable first", async mode => {
    process.env.TZ = "UTC";
    const item = schedule({ projects: ["alpha", "beta"], notify: [], model: "chosen-model", account: "work",
      every: "once", once: "2026-09-20T09:00:00" });
    const fixture = await targets(item), calls: ScheduleLaunchContext[] = [];
    let pending: ScheduleRun[] = [];
    let reservation: Promise<ScheduleRun[]> | undefined;
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", launch: async context => {
        calls.push(context);
        reservation ??= readScheduleRuns(fixture.runs);
        pending = await reservation;
        return { launch: { mode: "headless", jobDir: context.cwd } };
      } });
    if (mode === "manual") await scheduler.launchNow("demo", item.id); else await scheduler.tick();
    expect(pending).toMatchObject([{ project: "alpha", scheduleProject: "demo", status: "launched" },
      { project: "beta", scheduleProject: "demo", status: "launched" }]);
    expect(new Set(pending.map(run => run.batchId)).size).toBe(1);
    expect(pending[0].batchId).toBeTruthy();
    expect(new Set(pending.map(run => run.id)).size).toBe(2);
    expect(calls.map(call => [call.project, call.cwd, call.projectDir])).toEqual(["alpha", "beta"].map(name =>
      [name, path.join(fixture.store, `.source-${name}`), path.join(fixture.store, name)]));
    for (const call of calls) expect(call.schedule).toMatchObject({ prompt: "Run the tests.", model: "chosen-model", account: "work" });
    expect((await readScheduleDocument(fixture.project)).schedules[0]).toMatchObject({ enabled: false, projects: ["alpha", "beta"] });
    expect(await scheduler.history({ project: "demo" })).toHaveLength(2);
    expect(await scheduler.history({ project: "alpha" })).toHaveLength(0);
    expect((await scheduler.statuses()).schedules[0]).toMatchObject({ project: "demo", running: true, nextRun: null,
      lastRun: { status: "running" }, lastRuns: [{ project: "alpha" }, { project: "beta" }] });
    await scheduler.tick();
    expect(calls).toHaveLength(2);
  });

  it("says why a schedule can never fire: an unknown computer, or a missing source on the owning one", async () => {
    const fixture = await targets(schedule({ projects: ["alpha", "beta"], computer: "Desk", notify: [] }));
    await writeFile(path.join(fixture.store, "machines.yaml"), "Desk: default\nLaptop: default\n");
    await rm(path.join(fixture.store, ".source-beta"), { recursive: true });
    const other = schedule({ id: "8a4b3d2e", name: "Elsewhere", computer: "Nowhere", notify: [] });
    await writeScheduleDocument(path.join(fixture.store, "alpha"), [other]);
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", launch: async () => ({ launch: { mode: "headless" } }) });
    const shown = (await scheduler.statuses()).schedules;
    expect(shown.find(item => item.id === "7f3a2c1d")?.problems).toEqual([expect.stringContaining('Source directory for project "beta" is unavailable')]);
    expect(shown.find(item => item.id === "8a4b3d2e")?.problems).toEqual([expect.stringContaining('Computer "Nowhere" is not a machine in this store')]);
  });

  it("refuses an unsynced revision before launching the old owner-only schedule or consuming once", async () => {
    const fixture = await storeFixture(schedule({ every: "once", once: "2026-09-20T09:00:00", notify: [] }));
    let launches = 0;
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", revisionWaitMs: 50, launch: async () => { launches++; return { launch: { mode: "headless" } }; } });
    await expect(scheduler.launchNow("demo", "7f3a2c1d", false, "2026-09-20T09:59:00.125Z"))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining("Wait for store sync") });
    expect(launches).toBe(0);
    expect(await scheduler.history()).toEqual([]);
    expect((await readScheduleDocument(fixture.project)).schedules[0]).toMatchObject({ enabled: true,
      updatedAt: "2026-03-07T16:00:00.000Z" });
  });

  it("waits for the store to sync an edit the app just made instead of refusing Run now", async () => {
    const fixture = await storeFixture(schedule({ notify: [] }));
    const launched: string[] = [];
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", revisionWaitMs: 5_000, launch: async context => { launched.push(context.schedule.prompt); return { launch: { mode: "headless" } }; } });
    const edited = "2026-09-20T09:59:00.125Z";
    // The edit reaches this computer's copy of the store a moment after Run now arrives.
    setTimeout(async () => {
      const file = await readScheduleDocument(fixture.project);
      await writeScheduleDocument(fixture.project, file.schedules.map(item => ({ ...item, prompt: "Edited prompt.", updatedAt: edited })), file.document);
    }, 150);
    const runs = await scheduler.launchNow("demo", "7f3a2c1d", false, edited);
    expect(runs).toMatchObject([{ status: "running" }]);
    expect(launched).toEqual(["Edited prompt."]);
  });

  it.each(["2026-03-07T16:00:00.125Z", "2026-03-07T16:00:00.125000Z", "2026-03-07T09:00:00.125-07:00"])(
    "accepts the exact stored schedule revision %s and launches all targets", async expectedUpdatedAt => {
      const fixture = await targets(schedule({ projects: ["alpha", "beta"], notify: [], updatedAt: expectedUpdatedAt }));
      const launched: string[] = [];
      const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00Z"), store: fixture.store, runsFile: fixture.runs,
        computer: "Desk", launch: async context => { launched.push(context.project); return { launch: { mode: "headless" } }; } });
      const runs = await scheduler.launchNow("demo", "7f3a2c1d", false, expectedUpdatedAt);
      expect(launched).toEqual(["alpha", "beta"]);
      expect(runs).toMatchObject([{ project: "alpha", status: "running" }, { project: "beta", status: "running" }]);
    });

  it.each(["2026-03-07T16:00:00.125001Z", "2026-03-07T16:00:00.125Z", "2026-03-07T09:00:00.125002-07:00"])(
    "refuses a different Run now revision %s even when Date.parse matches", async expectedUpdatedAt => {
      const fixture = await storeFixture(schedule({ every: "once", once: "2026-09-20T09:00:00", notify: [],
        updatedAt: "2026-03-07T16:00:00.125002Z" }));
      let launches = 0;
      const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00Z"), store: fixture.store, runsFile: fixture.runs,
        computer: "Desk", revisionWaitMs: 0, launch: async () => { launches++; return { launch: { mode: "headless" } }; } });
      const file = path.join(fixture.project, "schedules.yaml"), before = await readFile(file, "utf8");
      await expect(scheduler.launchNow("demo", "7f3a2c1d", false, expectedUpdatedAt)).rejects.toMatchObject({ status: 409 });
      expect(launches).toBe(0);
      expect(await scheduler.history()).toEqual([]);
      expect(await readFile(file, "utf8")).toBe(before);
    });

  it("continues after a child fails and refuses overlap during dispatch and while a sibling runs", async () => {
    const fixture = await targets();
    let release!: () => void, entered!: () => void, finish!: (outcome: ScheduleRunOutcome) => void;
    const completion = new Promise<ScheduleRunOutcome>(resolve => { finish = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", launch: async context => {
        if (context.project === "alpha") { entered(); await gate; throw new Error("alpha cannot start"); }
        return { launch: { mode: "headless" }, completion };
      } });
    const batch = scheduler.launchNow("demo", "7f3a2c1d");
    await started;
    await expect(scheduler.launchNow("demo", "7f3a2c1d")).rejects.toMatchObject({ status: 409 });
    release();
    expect(await batch).toMatchObject([{ project: "alpha", status: "failed", reason: "alpha cannot start" },
      { project: "beta", status: "running" }]);
    await expect(scheduler.launchNow("demo", "7f3a2c1d")).rejects.toMatchObject({ status: 409 });
    expect((await scheduler.statuses()).schedules[0]).toMatchObject({ running: true, lastRun: { status: "running" } });
    finish({ status: "finished" });
    await expect.poll(async () => (await scheduler.statuses()).schedules[0]).toMatchObject({ running: false,
      lastRun: { status: "failed", reason: "alpha cannot start", finishedAt: "2026-09-20T10:00:00.000Z" } });
  });

  it.each(["missing-project", "missing-source", "stale-source"])("rejects the whole batch on %s before consuming a once schedule", async failure => {
    const fixture = await targets(schedule({ projects: ["alpha", "beta"], every: "once", once: "2026-09-20T09:00:00" }));
    if (failure === "missing-project") await rm(path.join(fixture.store, "beta"), { recursive: true });
    else if (failure === "missing-source") await rm(path.join(fixture.store, "beta/phren.project.yaml"));
    else await rm(path.join(fixture.store, ".source-beta"), { recursive: true });
    let launches = 0;
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", launch: async () => { launches++; return { launch: { mode: "headless" } }; } });
    await expect(scheduler.launchNow("demo", "7f3a2c1d")).rejects.toThrow();
    expect(launches).toBe(0);
    expect(await scheduler.history()).toEqual([]);
    expect((await readScheduleDocument(fixture.project)).schedules[0].enabled).toBe(true);
  });

  it("recovers every pending child through the owner and never refires a consumed once occurrence", async () => {
    const fixture = await targets(schedule({ projects: ["alpha", "beta"], notify: [], every: "once", once: "2026-09-20T09:00:00" }));
    // Simulate a crash after the atomic reservation, before YAML disable and launch.
    await writeScheduleRuns(fixture.runs, ["alpha", "beta"].map(project => ({ id: project, project,
      scheduleProject: "demo", batchId: "batch", scheduleId: "7f3a2c1d", startedAt: "2026-09-20T09:00:00Z",
      status: "launched", launch: { mode: "headless" } })));
    const resumed: string[] = [];
    let launches = 0;
    const launch = Object.assign(async () => { launches++; return { launch: { mode: "headless" as const } }; }, {
      resume: async (run: ScheduleRun, item: Schedule) => {
        resumed.push(run.project);
        expect(item.projects).toEqual(["alpha", "beta"]);
        return { status: "failed" as const, reason: "Interrupted before launch" };
      },
    });
    const scheduler = new Scheduler({ now: () => new Date("2026-09-20T10:00:00Z"), store: fixture.store, runsFile: fixture.runs,
      computer: "Desk", launch });
    await scheduler.tick();
    await expect.poll(async () => (await scheduler.history()).map(run => run.status)).toEqual(["failed", "failed"]);
    expect(resumed).toEqual(["alpha", "beta"]);
    expect((await scheduler.statuses()).schedules[0]).toMatchObject({ nextRun: null, running: false, lastRun: { status: "failed" } });
    await scheduler.tick();
    expect(launches).toBe(0);
  });

  it("decodes old schedules unchanged and preserves explicit targets on a store edit", async () => {
    const fixture = await storeFixture(schedule());
    const legacy = await readScheduleDocument(fixture.project);
    expect(legacy.schedules[0].projects).toBeUndefined();
    await writeScheduleDocument(fixture.project, [{ ...legacy.schedules[0], projects: ["beta"], enabled: false }], legacy.document);
    expect((await readScheduleDocument(fixture.project)).schedules[0]).toMatchObject({ projects: ["beta"], enabled: false });
  });

  it.each([[], ["alpha", "alpha"], ["../beta"], ["Bad Slug"], ["Alpha"], null, "alpha", Array.from({ length: 65 }, (_, i) => `p${i}`)].map(projects => ({ projects })))(
    "rejects invalid target sets %#", ({ projects }) => {
      expect(() => parseSchedule({ ...schedule(), projects })).toThrow();
    });
});

describe("a schedule that continues its session", () => {
  const session = "aaaaaaaa-1111-4111-8111-111111111111";
  const earlier: ScheduleRun = { id: "run-earlier", scheduleId: "7f3a2c1d", project: "demo", scheduleProject: "demo", batchId: "b0",
    startedAt: "2026-09-20T08:00:00.000Z", finishedAt: "2026-09-20T08:20:00.000Z", status: "finished",
    launch: { mode: "herdr", server: "default", workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1", sessionId: session } };
  const pane = (status: string) => ({ workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", agent: "codex", agent_status: status });

  /** The Hook's launcher at its Herdr and hand-off edges: `panes` is what
   * Herdr shows on each look, `deliveries` what reached the hand-off queue. */
  async function fire(panes: Json[][], at = "2026-09-20T09:00:00.000Z", extra: { earlier?: ScheduleRun[]; env?: ContinueEnv; harness?: Schedule["harness"] } = {}) {
    const fixture = await storeFixture(schedule({ ...(extra.harness ? { harness: extra.harness } : {}), every: "interval", at: undefined, interval: "1h", session: "reuse", createdAt: "2026-09-20T07:00:00.000Z" }));
    await writeScheduleRuns(fixture.runs, extra.earlier ?? [earlier]);
    const deliveries: { target: Target; text: string }[] = [], fresh: ScheduleLaunchContext[] = [], closed: string[] = [];
    let look = 0, transcript = 100;
    // The transcript grows only while the agent works on a turn.
    const view = async () => {
      const shown = panes[Math.min(look++, panes.length - 1)];
      if (shown.some(item => item.agent_status === "working")) transcript += 50;
      return shown;
    };
    const deliver: ScheduleDeliver = async (target, text, deliveryId) => {
      deliveries.push({ target, text });
      return { ok: true, delivered: true, deliveryId, state: "delivered", target };
    };
    const controller = new AbortController(); temporary.push(fixture.store);
    const scheduler = new Scheduler({ now: () => new Date(at), store: fixture.store, runsFile: fixture.runs, computer: "desk",
      launch: async context => {
        const continued = context.reuse && await continueSession(context, context.reuse, deliver, controller.signal, {
          screen: async () => "", keys: async () => {}, close: async (_server, pane) => { closed.push(String(pane.pane_id)); },
          identity: async (_server, pane) => (pane.agent_session as { value?: string } | undefined)?.value,
          panes: view, transcriptStamp: async () => ({ size: transcript, mtimeMs: 1 }),
          watch: (server, target, signal, startup) => watchHerdrRun(server, target, signal, startup, {
            pause: async () => {}, panes: view, transcriptStamp: async () => ({ size: transcript, mtimeMs: 1 }), finalTurn: async () => undefined }), ...extra.env });
        if (continued) return continued;
        fresh.push(context);
        return { launch: { mode: "herdr", server: "default", workspaceId: "w2", tabId: "w2:t1", paneId: "w2:p1", sessionId: "bbbbbbbb-2222-4222-8222-222222222222" } };
      } });
    await scheduler.tick();
    return { scheduler, deliveries, fresh, closed, looks: () => look };
  }

  async function queuedFixture() {
    const item = schedule({ session: "reuse", notify: [] }), fixture = await storeFixture(item);
    const target: Target = { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", source: "codex", session };
    const context = { schedule: item, project: "demo", cwd: fixture.project, projectDir: fixture.project, runId: "test1234" };
    const root = path.join(fixture.store, "queue"), idle = { ...pane("idle"), terminal_id: "term" };
    let ready = false;
    const send = vi.fn(async () => ({ delivered: true }));
    const makeQueue = () => new HandOffQueue({ root, validate: async () => idle, ready: async () => ready, send });
    const queue = makeQueue();
    const deliver: ScheduleDeliver = (where, text, deliveryId) => queue.enqueue({ target: where, text, deliveryId });
    const env = { handOffs: queue, panes: async () => [idle], transcriptStamp: async () => ({ size: 10, mtimeMs: 1 }) };
    return { fixture, target, context, env, queue, deliver, send, makeQueue, ready: () => { ready = true; } };
  }

  it("withdraws a durable queue entry when enqueue fails after saving it", async () => {
    const f = await queuedFixture();
    const deliver: ScheduleDeliver = async (...args) => {
      await f.deliver(...args);
      throw new Error("Queue read failed");
    };
    await expect(continueSession(f.context, [earlier.launch], deliver, new AbortController().signal, f.env)).rejects.toThrow("Queue read failed");
    f.ready();
    await f.queue.tick();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("does not count an earlier hand-off's turn as the queued schedule's turn", async () => {
    const f = await queuedFixture();
    await f.deliver(f.target, "Earlier prompt", "earlier-1234");
    let tick = 0;
    const result = await continueSession(f.context, [earlier.launch], f.deliver, new AbortController().signal, {
      ...f.env, watch: (server, target, signal, startup) => watchHerdrRun(server, target, signal, startup, {
        now: () => startup.startedAt + tick * 40_000, pause: async () => {
          if (++tick > 5) throw new Error("Watcher timed out.");
          if (tick === 1) { f.ready(); await f.queue.tick(); }
        },
        panes: async () => [pane(tick === 1 ? "working" : "idle")],
        transcriptStamp: async () => ({ size: 100, mtimeMs: 2 }), finalTurn: async () => undefined,
      }),
    });
    expect(await result?.completion).toMatchObject({ status: "failed", reason: expect.stringContaining("never took") });
    await f.queue.tick();
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("accepts only the turn after the schedule's queued delivery is confirmed", async () => {
    const f = await queuedFixture();
    let tick = 0;
    const result = await continueSession(f.context, [earlier.launch], f.deliver, new AbortController().signal, {
      ...f.env, watch: (server, target, signal, startup) => watchHerdrRun(server, target, signal, startup, {
        now: () => startup.startedAt + tick * 1000, pause: async () => {
          if (++tick > 5) throw new Error("Watcher timed out.");
          if (tick === 3) { f.ready(); await f.queue.tick(); }
        },
        panes: async () => [pane(tick % 2 ? "working" : "idle")],
        transcriptStamp: async () => ({ size: tick * 100, mtimeMs: tick }),
        finalTurn: async () => undefined,
      }),
    });
    expect(await result?.completion).toMatchObject({ status: "finished" });
    expect(tick).toBe(4);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it("withdraws an unaddressed reservation when the launcher resumes it directly", async () => {
    const f = await queuedFixture();
    await f.deliver(f.target, "Queued", "schedule-test1234");
    const queue = f.makeQueue();
    const launch = createScheduleLauncher(async () => { throw new Error("Unexpected launch"); }, f.fixture.store, f.deliver, queue);
    try {
      expect(await launch.resume!({ ...earlier, id: f.context.runId, status: "launched", launch: { mode: "headless" } },
        f.context.schedule)).toMatchObject({ status: "failed" });
      f.ready();
      await queue.tick();
      expect(f.send).not.toHaveBeenCalled();
    } finally { launch.close?.(); }
  });

  it.each(["launched", "running", "removed"] as const)("withdraws reuse after restart (%s)", async state => {
    const f = await queuedFixture();
    await f.deliver(f.target, "Queued", "schedule-test1234");
    await writeScheduleRuns(f.fixture.runs, [{ ...earlier, id: f.context.runId, finishedAt: undefined,
      status: state === "running" ? "running" : "launched", scheduleId: state === "removed" ? "gone" : earlier.scheduleId,
      launch: state === "running" ? { ...earlier.launch, reused: true } : { mode: "headless" } }]);
    const queue = f.makeQueue();
    const launch = createScheduleLauncher(async () => { throw new Error("Unexpected launch"); }, f.fixture.store, f.deliver, queue);
    const scheduler = new Scheduler({ store: f.fixture.store, runsFile: f.fixture.runs, computer: "desk", now: () => new Date(), launch });
    try {
      await scheduler.recoverOpenRuns();
      await waitForStatus(scheduler, "failed");
      f.ready();
      await queue.tick();
      expect(f.send).not.toHaveBeenCalled();
    } finally { scheduler.close(); }
  });

  it("withdraws an expired reuse prompt before a later queue sweep can send it", async () => {
    const item = schedule({ session: "reuse" }), fixture = await storeFixture(item);
    let now = Date.now(), ready = false, delivered = 0;
    const idle = { ...pane("idle"), terminal_id: "terminal" };
    const queue = new HandOffQueue({ root: path.join(fixture.store, "queue"), now: () => now, validate: async () => idle,
      send: async (_target, _text, _id, typing) => {
        await typing();
        if (!ready) throw new BridgeError(409, "Not ready", { herdrCode: "agent_not_ready" });
        delivered++;
        return { delivered: true };
      } });
    const panes = async () => [idle], transcriptStamp = async () => ({ size: 10, mtimeMs: 1 });
    const result = await continueSession({ schedule: item, project: "demo", cwd: fixture.project, projectDir: fixture.project, runId: "test1234" },
      [earlier.launch], (target, text, deliveryId) => queue.enqueue({ target, text, deliveryId }), new AbortController().signal, {
        panes, transcriptStamp, handOffs: queue,
        watch: (server, target, signal, startup) => watchHerdrRun(server, target, signal, startup, {
          panes, transcriptStamp, now: () => now, pause: async () => {
            now += 65_000;
            if (now > startup.startedAt + 200_000) throw new Error("Watcher timed out.");
            await queue.tick();
          },
        }),
      });
    expect(await result?.completion).toMatchObject({ status: "failed", reason: expect.stringContaining("never took") });
    ready = true;
    now += 3600_000;
    await queue.tick();
    expect(delivered).toBe(0);
  });

  it("types the next firing into the live idle session and follows that turn to its end", async () => {
    // Herdr still shows the old turn's idle right after the send, then the new turn working, then idle again.
    const run = await fire([[pane("idle")], [pane("idle")], [pane("working")], [pane("idle")]]);
    expect(run.fresh).toEqual([]);
    expect(run.deliveries).toEqual([{ target: { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", source: "codex", session }, text: "Run the tests." }]);
    const finished = await waitForStatus(run.scheduler, "finished");
    expect(finished).toMatchObject({ launch: { mode: "herdr", paneId: "w1:p1", sessionId: session, reused: true } });
    expect(finished.id).not.toBe(earlier.id);
    // Finished on the idle after the working turn, not the stale idle right after the send.
    expect(run.looks()).toBe(4);
  });

  it("starts a new session when the old pane is gone, and the next firing continues that one", async () => {
    const run = await fire([[]]);
    expect(run.deliveries).toEqual([]);
    expect(run.fresh).toHaveLength(1);
    const history = await run.scheduler.history();
    expect(history[0]).toMatchObject({ status: "running", launch: { paneId: "w2:p1" } });
    expect(reusableLaunches([...history].reverse())[0]).toMatchObject({ paneId: "w2:p1" });
  });

  it("skips a firing while the session is still working, sending nothing and starting nothing", async () => {
    const run = await fire([[pane("working")]]);
    expect(run.deliveries).toEqual([]);
    expect(run.fresh).toEqual([]);
    const [skipped] = await run.scheduler.history();
    expect(skipped).toMatchObject({ status: "skipped", reason: "The session this schedule continues is still working, so this firing was skipped.",
      launch: { paneId: "w1:p1", reused: true } });
    // The occurrence is consumed: the next one is an hour on, not another try now.
    await run.scheduler.tick();
    expect(await run.scheduler.history()).toHaveLength(2);
  });

  const open = { watch: (() => new Promise<never>(() => {})) as ContinueEnv["watch"] };
  const conversation = (id: number) => `${id}`.repeat(8) + "-1111-4111-8111-111111111111";
  const at = (id: number, status: string, agent = "codex") => ({ workspace_id: "w1", tab_id: "w1:t1", pane_id: `w1:p${id}`,
    terminal_id: `term-${id}`, agent, agent_status: status, agent_session: { kind: "id", agent, value: conversation(id) } });
  const ranIn = (id: number, day: number): ScheduleRun => ({ ...earlier, id: `run-${id}`, batchId: `b${id}`, startedAt: `2026-09-${day}T08:00:00.000Z`,
    launch: { ...earlier.launch, paneId: `w1:p${id}`, terminalId: `term-${id}`, sessionId: conversation(id) } });

  it.each(["replaced conversation", "replaced terminal", "working", "missing identity", "legacy record"])("keeps an older pane after delivery with %s", async change => {
    const older = at(1, "idle"), newest = at(2, "idle");
    const first = ranIn(1, 19);
    if (change === "legacy record") delete first.launch.terminalId;
    const current = { ...older };
    if (change === "replaced conversation") current.agent_session = at(3, "idle").agent_session;
    if (change === "replaced terminal") current.terminal_id = "other";
    if (change === "working") current.agent_status = "working";
    const run = await fire([[older, newest], [current, newest]], undefined, {
      earlier: [first, ranIn(2, 20)],
      env: { watch: async () => ({ status: "finished" }), ...(change === "missing identity" ? { identity: async () => undefined } : {}) },
    });
    expect(run.deliveries.map(item => item.target.pane)).toEqual(["w1:p2"]);
    expect(run.closed).toEqual([]);
    expect((await waitForStatus(run.scheduler, "finished")).launch.terminalId).toBe("term-2");
  });

  it("continues the newest live pane of the schedule and closes its older finished panes", async () => {
    // Three panes from three firings; the newest closed on its own, so the middle one is the newest live.
    const older = ranIn(1, 18);
    const run = await fire([[at(1, "done"), at(2, "idle")]], undefined, { earlier: [older, ranIn(2, 19), ranIn(3, 20)],
      env: { ...open, identity: async () => older.launch.sessionId } });
    expect(run.fresh).toEqual([]);
    expect(run.deliveries.map(item => item.target.pane)).toEqual(["w1:p2"]);
    expect(run.closed).toEqual(["w1:p1"]);
  });

  it("keeps an older idle pane whose conversation changed during delivery", async () => {
    const older = ranIn(1, 19);
    const before = { ...at(1, "idle"), session: older.launch.sessionId };
    const run = await fire([[before, at(2, "idle")], [{ ...before, session }, at(2, "working")]], undefined,
      { earlier: [older, ranIn(2, 20)], env: { ...open, identity: async (_, pane) => String(pane.session) } });
    expect(run.deliveries.map(item => item.target.pane)).toEqual(["w1:p2"]);
    expect(run.closed).toEqual([]);
  });

  it("keeps an older pane whose run never recorded a conversation", async () => {
    const older = ranIn(1, 19); delete older.launch.sessionId;
    const run = await fire([[at(1, "idle"), at(2, "idle")]], undefined,
      { earlier: [older, ranIn(2, 20)], env: { ...open, identity: async () => session } });
    expect(run.deliveries.map(item => item.target.pane)).toEqual(["w1:p2"]);
    expect(run.closed).toEqual([]);
  });

  it("keeps older panes that are still working when the newest takes the firing", async () => {
    const run = await fire([[at(1, "working"), at(2, "idle")]], undefined, { earlier: [ranIn(1, 19), ranIn(2, 20)], env: open });
    expect(run.deliveries.map(item => item.target.pane)).toEqual(["w1:p2"]);
    expect(run.closed).toEqual([]);
  });

  it("finds the conversation of a pane whose run never recorded one", async () => {
    const unnamed = ranIn(2, 20); delete unnamed.launch.sessionId;
    const run = await fire([[at(2, "idle")]], undefined, { earlier: [unnamed], env: { ...open, identity: async () => session } });
    expect(run.fresh).toEqual([]);
    expect(run.deliveries[0].target).toMatchObject({ pane: "w1:p2", session });
  });

  it("dismisses Claude's auto mode dialog with Esc before typing the prompt", async () => {
    const screens = ["Teach auto mode about your environment?\n❯ 1. Yes\n  2. No\nEsc to cancel", "❯ "], pressed: string[][] = [];
    const run = await fire([[at(1, "idle", "claude")]], undefined, { earlier: [ranIn(1, 20)], harness: "claude", env: { ...open,
      screen: async () => screens.shift() ?? "❯ ", keys: async (_server, _pane, keys) => { pressed.push(keys); } } });
    expect(pressed).toEqual([["esc"]]);
    expect(run.fresh).toEqual([]);
    expect(run.deliveries).toHaveLength(1);
  });

  it("keeps the newer pane with an unresolved dialog when an older one accepts", async () => {
    const run = await fire([[at(1, "idle", "claude"), at(2, "idle", "claude"), at(3, "idle", "claude")]], undefined, {
      earlier: [ranIn(1, 18), ranIn(2, 19), ranIn(3, 20)], harness: "claude",
      env: { watch: async () => ({ status: "finished" }), screen: async (_server, pane) => pane === "w1:p3"
        ? "Teach auto mode about your environment?\n❯ 1. Yes\n  2. No\nEsc to cancel" : "" },
    });
    expect(run.deliveries.map(item => item.target.pane)).toEqual(["w1:p2"]);
    expect(run.closed).toEqual(["w1:p1"]);
    await waitForStatus(run.scheduler, "finished");
  }, 5000);

  it("starts a new session when the dialog will not dismiss and no other pane can take the firing", async () => {
    const run = await fire([[at(1, "idle", "claude")]], undefined, { earlier: [ranIn(1, 20)], harness: "claude", env: { ...open,
      screen: async () => "Teach auto mode about your environment?\n❯ 1. Yes\n  2. No\nEsc to cancel" } });
    expect(run.deliveries).toEqual([]);
    expect(run.fresh).toHaveLength(1);
  });

  it("keeps the session option through parsing and rejects an unknown one", () => {
    expect(schedule({ session: "reuse" }).session).toBe("reuse");
    expect(schedule().session).toBeUndefined();
    expect(() => schedule({ session: "always" as never })).toThrow();
  });
});
