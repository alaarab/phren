import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleScheduleCommand } from "../cli/schedules.js";
import { BUILTIN_MODULES } from "../modules/registry.js";
import { capabilitiesForModules, createRouteHandler, type RouteContext } from "./server-routes.js";
import { parseSchedule, readScheduleDocument, withScheduleLock, writeScheduleDocument, type Schedule } from "./schedule-format.js";
import { Scheduler } from "./schedules.js";
import { OwnerInbox } from "./owner-inbox.js";
import * as locks from "../governance/locks.js";

const original = parseSchedule({ id: "7f3a2c1d", name: "Sweep", enabled: true, computer: "Desk", harness: "codex",
  every: "daily", at: "07:30", prompt: "Run the tests.", model: "test-model",
  createdAt: "2026-03-07T16:00:00.000Z", updatedAt: "2026-03-07T16:00:00.000Z",
  future: { nested: ["keep", 42] } });
let store: string, project: string, file: string;
let handler: ReturnType<typeof createRouteHandler>;
let scheduler: Scheduler, runsFile: string, now: Date;
const launched = vi.fn();
const log = vi.fn();
function makeScheduler() {
  return new Scheduler({ store, runsFile, computer: "Desk", now: () => now, log,
    launch: async ({ schedule }) => {
      launched(schedule.prompt);
      return { launch: { mode: "headless" }, skipped: "Test launcher completed." };
    } });
}
beforeEach(async () => {
  await mkdir(path.resolve(".scratch"), { recursive: true });
  store = await mkdtemp(path.resolve(".scratch/schedule-update-"));
  project = path.join(store, "demo"); file = path.join(project, "schedules.yaml");
  await mkdir(project);
  const bridgeDir = path.join(store, "bridge");
  await mkdir(bridgeDir);
  await writeFile(path.join(bridgeDir, "computer-id"), "Desk");
  vi.stubEnv("PHREN_BRIDGE_HOME", bridgeDir);
  runsFile = path.join(bridgeDir, "schedule-runs.jsonl");
  now = new Date(2026, 2, 12, 12);
  launched.mockClear();
  log.mockClear();
  scheduler = makeScheduler();
  await writeScheduleDocument(project, [original, { ...original, id: "abcdef12", name: "Other", days: ["mon", "mon"] }],
    { version: 1, futureDocument: { keep: true } });
  const modules = { store, modules: BUILTIN_MODULES.filter(m => m.name === "schedules"), has: (name: string) => name === "schedules" };
  handler = createRouteHandler({ modules, scheduleStore: store, scheduler, streams: {}, info: {} } as unknown as RouteContext);
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(store, { recursive: true, force: true }); });

async function post(body: unknown, route = "/v1/schedules/update", headers?: IncomingMessage["headers"]) {
  const request = Readable.from([Buffer.from(JSON.stringify(body))]) as IncomingMessage;
  request.method = "POST"; request.url = route;
  request.headers = headers ?? {};
  let payload = "";
  const response = { statusCode: 200, setHeader() {}, end(value: string) { payload = value; } };
  await handler(request, response as unknown as ServerResponse);
  return { status: response.statusCode, body: JSON.parse(payload) };
}
const input = (changes: unknown) => ({ project: "demo", id: original.id, expectedUpdatedAt: original.updatedAt, changes });

describe("CLI schedule session mode", () => {
  it.each([
    { name: "recurring default", args: ["--every", "daily", "--at", "07:30"], session: "reuse" },
    { name: "recurring opt-out", args: ["--every", "daily", "--at", "07:30", "--session", "new"], session: "new" },
    { name: "one-time default", args: ["--every", "once", "--once", "2099-01-01T07:30:00"], session: undefined },
  ])("writes the $name session mode on add", async ({ args, session }) => {
    await writeFile(path.join(store, "machines.yaml"), "Desk: work\n");
    await handleScheduleCommand(["add", "demo", "--name", "New sweep", "--harness", "codex", "--computer", "Desk",
      "--prompt", "Run the tests.", ...args], store);
    const { schedules } = await readScheduleDocument(project);
    expect(schedules[0]).toEqual(original);
    expect(schedules[2]).toMatchObject({ name: "New sweep" });
    if (session === undefined) expect(schedules[2]).not.toHaveProperty("session");
    else expect(schedules[2].session).toBe(session);
  });

  it("changes an existing schedule's session mode in both directions and advances its revision", async () => {
    const before = (await readScheduleDocument(project)).document;
    let previousRevision = original.updatedAt;
    for (const session of ["reuse", "new"]) {
      await handleScheduleCommand(["update", "demo", original.id, "--session", session], store);
      const { document, schedules: [updated] } = await readScheduleDocument(project);
      expect(document).toEqual({ ...before, schedules: [
        { ...original, session, updatedAt: updated.updatedAt }, (before.schedules as Schedule[])[1],
      ] });
      expect(Date.parse(updated.updatedAt)).toBeGreaterThan(Date.parse(previousRevision));
      previousRevision = updated.updatedAt;
    }
  });

  it.each([
    { id: original.id, session: "invalid", error: /--session must be one of/ },
    { id: "abcdef99", session: "reuse", error: /Schedule "abcdef99" was not found/ },
  ])("rejects invalid updates without writing ($id, $session)", async ({ id, session, error }) => {
    const before = await readFile(file, "utf8");
    await expect(handleScheduleCommand(["update", "demo", id, "--session", session], store)).rejects.toThrow(error);
    expect(await readFile(file, "utf8")).toBe(before);
  });
});

describe("Hook schedule updates", () => {
  it("records the legacy one-time date before the first edit changes it", async () => {
    const once = "2026-03-12T09:00:00", later = "2026-03-13T09:00:00";
    await writeScheduleDocument(project, [{ ...original, every: "once", once, enabled: false }]);
    await writeFile(runsFile, JSON.stringify({ id: "early", scheduleId: original.id, project: "demo",
      startedAt: new Date(2026, 2, 12, 8).toISOString(), status: "finished", launch: { mode: "headless" } }) + "\n");
    expect((await post(input({ once: later, enabled: true }))).status).toBe(200);
    expect(await readFile(runsFile, "utf8")).toContain(JSON.stringify(once));
    expect((await makeScheduler().statuses()).schedules[0].nextRun).toBe(new Date(2026, 2, 13, 9).toISOString());
  });

  it("merges edits, removes optional fields, and preserves unknown fields and sibling bytes", async () => {
    const before = await readFile(file, "utf8"), sibling = before.slice(before.indexOf("  - id: abcdef12"));
    const result = await post(input({ name: "Edited", model: null }));
    expect(result.status).toBe(200);
    const { model: _model, ...kept } = original;
    expect(result.body).toMatchObject({ ok: true, schedule: { ...kept, name: "Edited", updatedAt: expect.any(String) } });
    expect(result.body.schedule).not.toHaveProperty("model");
    expect(Date.parse(result.body.schedule.updatedAt)).toBeGreaterThan(Date.parse(original.updatedAt));
    const after = await readFile(file, "utf8");
    expect(after.slice(after.indexOf("  - id: abcdef12"))).toBe(sibling);
    expect((await readScheduleDocument(project)).document.futureDocument).toEqual({ keep: true });
    expect(capabilitiesForModules({ modules: BUILTIN_MODULES.filter(m => m.name === "schedules"), has: (name: string) => name === "schedules" } as never).scheduleUpdate).toBe(true);
  });

  it("returns the fresh schedule on conflict and writes nothing", async () => {
    const before = await readFile(file, "utf8");
    const result = await post({ ...input({ prompt: "Stale" }), expectedUpdatedAt: "2026-01-01T00:00:00Z" });
    expect(result).toMatchObject({ status: 409, body: { schedule: original, error: expect.any(String) } });
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("refuses a stale revision that differs below one millisecond", async () => {
    const current = { ...original, updatedAt: "2026-03-07T16:00:00.0002Z" };
    await writeScheduleDocument(project, [current]);
    const before = await readFile(file, "utf8");
    const result = await post({ ...input({ name: "Stale" }), expectedUpdatedAt: "2026-03-07T16:00:00.0001Z" });
    expect(result).toMatchObject({ status: 409, body: { schedule: current } });
    expect(await readFile(file, "utf8")).toBe(before);
    const saved = await post({ ...input({ name: "Fresh" }), expectedUpdatedAt: current.updatedAt });
    expect(saved.status).toBe(200);
    expect(saved.body.schedule.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it.each(["unchanged", "daily", "once-time", "revision"])("consumes only the original once occurrence during a concurrent %s edit", async change => {
    const once = { ...original, every: "once" as const, once: "2026-03-07T17:00:00", notify: [] };
    const sibling = { ...original, id: "abcdef12" };
    await writeScheduleDocument(project, [once, sibling]);
    let resume!: (value: string) => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const scheduler = new Scheduler({ store, runsFile: path.join(store, "runs.jsonl"), computer: "Desk",
      now: () => new Date(), launch: async () => ({ launch: { mode: "headless" } }),
      locateProject: () => { entered(); return new Promise(resolve => { resume = resolve; }); } });
    const running = scheduler.launchNow("demo", once.id);
    await ready;
    let edited: Schedule = once;
    let siblingEdit, beforeConsumption = "";
    try {
      if (change === "revision") {
        const result = await post(input({ name: "New once name" }));
        expect(result.status).toBe(200);
        edited = result.body.schedule;
      } else if (change !== "unchanged") {
        // Keep the revision unchanged to independently exercise each timing guard.
        edited = { ...once, ...(change === "daily" ? { every: "daily" as const } : { once: "2026-03-08T17:00:00" }) };
        await withScheduleLock(project, async () => { await writeScheduleDocument(project, [edited, sibling]); });
      }
      siblingEdit = await post({ ...input({ name: "New sibling name" }), id: sibling.id });
      expect(siblingEdit.status).toBe(200);
      beforeConsumption = await readFile(file, "utf8");
    } finally { resume(project); }
    await running;
    const schedules = (await readScheduleDocument(project)).schedules;
    if (change === "unchanged") {
      expect(schedules[0]).toMatchObject({ ...once, enabled: false, updatedAt: expect.any(String) });
      expect(schedules[0].updatedAt).not.toBe(once.updatedAt);
    } else {
      expect(schedules[0]).toEqual(edited);
      expect(await readFile(file, "utf8")).toBe(beforeConsumption);
    }
    expect(schedules[1]).toEqual(siblingEdit!.body.schedule);
  });

  it.each(["update", "consume-once"])("%s releases the schedule lock before a synchronous store writer runs on the next microtask", async mode => {
    if (mode === "consume-once") await writeScheduleDocument(project,
      [{ ...original, every: "once", once: "2026-03-07T17:00:00", notify: [] }]);
    vi.stubEnv("PHREN_FILE_LOCK_MAX_WAIT_MS", "50"); vi.stubEnv("PHREN_FILE_LOCK_POLL_MS", "10");
    const acquire = locks.tryFileLock;
    let competing!: Promise<unknown>;
    vi.spyOn(locks, "tryFileLock").mockImplementation(target => {
      const release = acquire(target);
      if (release && target === file) competing = Promise.resolve().then(() => {
        locks.withFileLock(file, () => {});
      }).catch(error => error);
      return release;
    });
    if (mode === "update") {
      expect((await post(input({ name: "Edited" }))).status).toBe(200);
    } else {
      const scheduler = new Scheduler({ store, runsFile: path.join(store, "runs.jsonl"), computer: "Desk",
        now: () => new Date(), launch: async () => ({ launch: { mode: "headless" } }) });
      expect((await scheduler.launchNow("demo", original.id))[0].status).toBe("running");
      expect((await readScheduleDocument(project)).schedules[0].enabled).toBe(false);
    }
    await expect(competing).resolves.toBeUndefined();
  });

  it("changes timing forms and launch settings together without dropping other fields", async () => {
    const changes = { every: "weekly", at: "09:45", days: ["mon", "fri"], prompt: "New prompt", enabled: false,
      computer: "Laptop", harness: "claude", account: "default", session: "reuse", projects: ["alpha", "beta"], notify: ["start"] };
    const result = await post(input(changes));
    expect(result).toMatchObject({ status: 200, body: { schedule: { ...original, ...changes, updatedAt: expect.any(String) } } });
    expect((await readScheduleDocument(project)).schedules[0]).toEqual(result.body.schedule);
  });

  it.each([
    input({ every: "interval", interval: "0h" }), input({ name: null }), input({ at: null }),
    input({ enabled: "false" }), input({ every: "interval", interval: 12 }), input({ days: "mon" }),
    input({ every: "daily", cron: 123 }), input({ future: "overwrite" }), input({ updatedAt: original.updatedAt }),
    input(null), { ...input({}), unexpected: true }, { ...input({}), expectedUpdatedAt: 1 },
    { ...input({}), expectedUpdatedAt: undefined },
  ])("rejects invalid edits without writing (%j)", async body => {
    const before = await readFile(file, "utf8"), result = await post(body);
    expect(result).toMatchObject({ status: 400, body: { error: expect.any(String) } });
    expect(await readFile(file, "utf8")).toBe(before);
    if ((body.changes as { interval?: unknown } | null)?.interval === "0h") expect(result.body.error).toContain("Interval must look like");
  });

  it.each(["abcdef99", "missing-project"])("returns 404 for missing %s without writing", async missing => {
    const before = await readFile(file, "utf8");
    expect((await post({ ...input({ name: "Missing" }), ...(missing === "missing-project" ? { project: missing } : { id: missing }) })).status).toBe(404);
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("serializes an HTTP edit and a CLI edit behind the same held lock", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const hold = withScheduleLock(project, async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); });
    await ready;
    const before = await readFile(file, "utf8");
    const update = post(input({ name: "HTTP edit" }));
    const cli = handleScheduleCommand(["disable", "demo", "abcdef12"], store);
    try {
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(await readFile(file, "utf8")).toBe(before);
    } finally { release(); }
    await hold;
    expect((await update).status).toBe(200);
    await cli;
    expect((await readScheduleDocument(project)).schedules).toMatchObject([
      { id: original.id, name: "HTTP edit", future: original.future }, { id: "abcdef12", enabled: false },
    ]);
  });

  it("resolves the project name case-insensitively", async () => {
    const result = await post({ ...input({ name: "Case edit" }), project: "DEMO" });
    expect(result).toMatchObject({ status: 200, body: { schedule: { id: original.id, name: "Case edit" } } });
    expect((await readScheduleDocument(project)).schedules[0].name).toBe("Case edit");
  });

  it("bumps the revision for an edit that changes no fields", async () => {
    const result = await post(input({}));
    expect(result.status).toBe(200);
    expect(result.body.schedule).toMatchObject({ ...original, updatedAt: expect.any(String) });
    expect(Date.parse(result.body.schedule.updatedAt)).toBeGreaterThan(Date.parse(original.updatedAt));
    expect((await readScheduleDocument(project)).schedules[0]).toEqual(result.body.schedule);
  });

  it("advances a far-future revision by one millisecond instead of moving it backwards", async () => {
    const ahead = { ...original, updatedAt: "2099-01-01T00:00:00.000Z" };
    await writeScheduleDocument(project, [ahead]);
    const result = await post({ ...input({ name: "Ahead" }), expectedUpdatedAt: ahead.updatedAt });
    expect(result).toMatchObject({ status: 200, body: { schedule: { name: "Ahead", updatedAt: "2099-01-01T00:00:00.001Z" } } });
  });

  it("checks the revision after a competing CLI edit releases the lock", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const hold = withScheduleLock(project, async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); });
    await ready;
    // The CLI queues its disable first; the HTTP request must read after it.
    const cli = handleScheduleCommand(["disable", "demo", original.id], store);
    const update = post(input({ name: "Stale edit" }));
    release();
    await hold; await cli;
    const afterCLI = await readFile(file, "utf8"), result = await update;
    expect(result).toMatchObject({ status: 409, body: { schedule: { name: original.name, enabled: false } } });
    expect(result.body.schedule.updatedAt).not.toBe(original.updatedAt);
    expect(await readFile(file, "utf8")).toBe(afterCLI);
  });
});

describe("Local schedule approvals", () => {
  it("migrates existing schedules once, skips a synced addition across restarts, and runs it after CLI approval", async () => {
    await writeScheduleDocument(project, [original]);
    await scheduler.tick();
    expect(launched.mock.calls).toEqual([[original.prompt]]);
    const synced = { ...original, id: "abcdef12", name: "Imported", prompt: "Check the docs." };
    await writeScheduleDocument(project, [original, synced]);
    await scheduler.tick();
    await scheduler.tick();
    const restarted = makeScheduler();
    await restarted.tick();
    expect(launched).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.filter(([message]) => message.includes("first use"))).toHaveLength(1);
    expect(log.mock.calls.filter(([message]) => message.includes("Waiting for local approval"))).toHaveLength(1);
    const inbox = new OwnerInbox(async () => restarted.approvalInboxSources());
    expect((await inbox.run({ action: "list" })).items).toEqual([expect.objectContaining({
      source: "schedule-approval:demo:abcdef12", project: "demo", title: expect.stringContaining("Imported"),
    })]);
    await handleScheduleCommand(["approve", synced.id], store);
    expect((await inbox.run({ action: "list" })).items).toEqual([]);
    await restarted.tick();
    expect(launched).toHaveBeenLastCalledWith(synced.prompt);
  });

  it("keeps clock edits approved and requires a fresh Inbox approval when the prompt changes", async () => {
    await writeScheduleDocument(project, [{ ...original, at: "20:00", createdAt: new Date(2026, 2, 12, 0).toISOString() }]);
    await scheduler.tick();
    expect(launched).not.toHaveBeenCalled();
    const retimed = { ...original, at: "06:00", createdAt: new Date(2026, 2, 12, 0).toISOString() };
    await writeScheduleDocument(project, [retimed]);
    await scheduler.tick();
    expect(launched.mock.calls).toEqual([[original.prompt]]);
    now = new Date(2026, 2, 13, 12);
    const edited = { ...retimed, prompt: "Review the docs." };
    await writeScheduleDocument(project, [edited]);
    await scheduler.tick();
    expect(launched).toHaveBeenCalledTimes(1);
    const [row] = scheduler.approvalInboxSources();
    expect(row.title).toContain("Changed fields: prompt.");
    const payload = { project: "demo", id: edited.id, fingerprint: row.actionId };
    const approve = "/v1/schedules/approve";
    const newer = { ...edited, prompt: "Review the changelog." };
    await writeScheduleDocument(project, [newer]);
    expect((await post(payload, approve)).status).toBe(409);
    const [fresh] = scheduler.approvalInboxSources();
    const current = { ...payload, fingerprint: fresh.actionId };
    expect((await post(current, approve, { "x-phren-origin": "peer" })).status).toBe(403);
    expect((await post(current, approve)).status).toBe(200);
    expect(scheduler.approvalInboxSources()).toEqual([]);
    await scheduler.tick();
    expect(launched).toHaveBeenLastCalledWith(newer.prompt);
  });

  it("approves definitions created or edited through the owner Hook", async () => {
    await writeScheduleDocument(project, []);
    await scheduler.tick();
    const created = await post({ project: "demo", schedule: original }, "/v1/schedules/create");
    expect(created.status).toBe(200);
    expect(scheduler.approvalInboxSources()).toEqual([]);
    const updated = await post({ ...input({ prompt: "Check the test output." }), expectedUpdatedAt: created.body.schedule.updatedAt });
    expect(updated.status).toBe(200);
    expect(scheduler.approvalInboxSources()).toEqual([]);
    const synced = { ...updated.body.schedule, prompt: "Review the test output." };
    await writeScheduleDocument(project, [synced]);
    expect(scheduler.approvalInboxSources()).toHaveLength(1);
    const payload = { project: "demo", id: original.id };
    expect((await post(payload, "/v1/schedules/run", { "x-phren-origin": "peer" })).status).toBe(403);
    expect((await post(payload, "/v1/schedules/run")).status).toBe(200);
    expect(launched.mock.calls).toEqual([[synced.prompt]]);
    expect(scheduler.approvalInboxSources()).toEqual([]);
  });

  it("blocks events from launching synced definitions and permits a later delivery after approval", async () => {
    await writeScheduleDocument(project, []);
    await scheduler.tick();
    const eventSchedule = { ...original, every: "event" as const, event: "ci.finished", prompt: "Review CI." };
    await writeScheduleDocument(project, [eventSchedule]);
    const ingest = (deliveryId: string) => scheduler.ingestEvent({ event: "ci.finished", deliveryId, payload: {} });
    expect((await ingest("unapproved")).runs).toEqual([]);
    expect(launched).not.toHaveBeenCalled();
    await handleScheduleCommand(["approve", original.id, "demo"], store);
    expect((await ingest("approved")).runs).toHaveLength(1);
    await vi.waitFor(() => expect(launched).toHaveBeenCalledWith(eventSchedule.prompt));
    await vi.waitFor(async () => expect((await scheduler.history())[0].status).toBe("skipped"));
  });
});
