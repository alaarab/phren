import * as groups from "../process-group.js";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-helpers.js";
import { defaultBudget, readBudget, type Pressure } from "./budget.js";
import { FileLockBusyError, tryFileLock, withFileLock } from "../governance/locks.js";
import { acquire, PRIORITIES, poolStatus, QueueTimeout, workerTag } from "./slots.js";
import { elsewhereHint, runHeavy } from "./command.js";
import type { ComputerReport } from "../computers/read.js";

vi.mock("../governance/locks.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../governance/locks.js")>();
  return { ...actual, withFileLock: vi.fn(actual.withFileLock) };
});

const GB = 1024 ** 3;
const budget = defaultBudget(31 * GB);
const calm: Pressure = { totalBytes: 31 * GB, availableBytes: 20 * GB, load1: 2, cores: 16 };
let temp: ReturnType<typeof makeTempDir> | undefined;
afterEach(() => { temp?.cleanup(); temp = undefined; vi.unstubAllEnvs(); });

function pool(overrides: Partial<Parameters<typeof acquire>[0]> = {}) {
  temp ??= makeTempDir("heavy-slots-");
  const messages: string[] = [];
  const take = (label: string, more: Partial<Parameters<typeof acquire>[0]> = {}) => acquire({ pool: "heavy", slots: 1, priority: PRIORITIES.normal, label, budget,
    pressure: async () => calm, report: m => messages.push(`${label}: ${m}`), pollMs: 5, root: temp!.path, ...overrides, ...more });
  return { take, messages };
}

function fastLocks() {
  vi.stubEnv("PHREN_FILE_LOCK_MAX_WAIT_MS", "20");
  vi.stubEnv("PHREN_FILE_LOCK_POLL_MS", "5");
}

async function within<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no result within ${ms}ms`)), ms); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

describe("per-machine budget", () => {
  it("defaults to four workers and two heavy jobs on the 31 GB box, overridden by budget.yaml and then the environment", () => {
    expect(defaultBudget(31.3 * GB)).toMatchObject({ workers: 4, heavySlots: 2, minFreeBytes: 3 * GB });
    expect(defaultBudget(16 * GB)).toMatchObject({ workers: 2, heavySlots: 1 });
    temp = makeTempDir("heavy-budget-");
    const file = path.join(temp.path, "budget.yaml");
    fs.writeFileSync(file, "workers: 6\nheavySlots: 3\nminFreeGB: 5\n");
    expect(readBudget(31 * GB, { PHREN_HEAVY_SLOTS: "1" }, file)).toMatchObject({ workers: 6, heavySlots: 1, minFreeBytes: 5 * GB, maxLoadPerCore: 1.5 });
    expect(readBudget(31 * GB, { PHREN_FANOUT_WORKERS: "zero" }, path.join(temp.path, "missing.yaml")).workers).toBe(4);
  });
});

describe("heavy-job slots", () => {
  it("runs N at once and starts waiting release work before earlier normal work", async () => {
    const { take, messages } = pool();
    const first = await take("first");
    const order: string[] = [];
    const normal = take("normal").then(held => { order.push("normal"); return held; });
    await new Promise(resolve => setTimeout(resolve, 20));
    const release = take("release", { priority: PRIORITIES.release }).then(held => { order.push("release"); return held; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(messages).toContain("normal: queued: all 1 slot busy: first (pid " + process.pid + ", 0s)");
    first.release();
    (await release).release();
    (await normal).release();
    expect(order).toEqual(["release", "normal"]);
  });

  it("lets others pass a job held back only by its own smaller slot limit, for half an hour", async () => {
    const { take } = pool({ slots: 3 });
    const running = await take("running");
    const alone = take("alone", { slots: 1 });
    await new Promise(resolve => setTimeout(resolve, 20));
    const passing = await take("passing");
    await expect(take("late", { timeoutMs: 0, now: () => Date.now() + 31 * 60_000 })).rejects.toThrow("1 job ahead (alone, normal)");
    running.release();
    passing.release();
    (await alone).release();
  });

  it("a waiting job follows a limit that is raised or lowered while it waits", async () => {
    const { take, messages } = pool();
    let slots = 1;
    const limits = () => ({ slots, budget: { ...budget, heavySlots: slots } });
    const poll = () => new Promise(resolve => setTimeout(resolve, 30));
    const first = await take("first");
    const second = take("second", { limits });
    await poll();
    expect(messages.at(-1)).toMatch(/^second: queued: all 1 slot busy/);
    slots = 2;
    const running = await second;

    slots = 3;
    const third = await take("third", { limits });
    const fourth = take("fourth", { limits });
    await poll();
    slots = 1;
    await poll();
    expect(poolStatus("heavy", temp!.path).find(t => t.label === "fourth")?.slots).toBe(1);
    first.release();
    running.release();
    await poll();
    expect(poolStatus("heavy", temp!.path).find(t => t.label === "fourth")?.state).toBe("waiting");
    third.release();
    (await fourth).release();
  });

  it("waits while the budget is set to none", async () => {
    const { take, messages } = pool();
    let slots = 0;
    const held = take("paused", { limits: () => ({ slots, budget }) });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(messages).toEqual(["paused: queued: this computer's budget allows no jobs in this pool now"]);
    slots = 1;
    (await held).release();
  });

  it("frees the slot of a job whose process is gone", async () => {
    const { take } = pool();
    await take("killed", { pid: 999_999 });
    const next = await take("next");
    expect(poolStatus("heavy", temp!.path).map(t => t.label)).toEqual(["next"]);
    next.release();
  });

  it("holds new work while memory is short only when something else in the pool runs", async () => {
    let pressure: Pressure = { ...calm, availableBytes: 1 * GB };
    const { take, messages } = pool({ slots: 3, pressure: async () => pressure });
    const first = await take("first");
    expect(messages[0]).toMatch(/^first: warning: 1\.0 GB of 31\.0 GB memory available, under the 3\.0 GB floor; starting anyway/);
    const second = take("second");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(messages.some(m => m.startsWith("second: queued: 1.0 GB of 31.0 GB memory available"))).toBe(true);
    pressure = calm;
    (await second).release();
    first.release();
  });

  it("does not take a slot freed after the queue deadline", async () => {
    const { take } = pool();
    const first = await take("first");
    let clock = Date.now();
    const sleep = vi.fn(async () => { clock += 2_000; first.release(); });
    await expect(take("late", { timeoutMs: 600, pollMs: 5_000, now: () => clock, sleep })).rejects.toBeInstanceOf(QueueTimeout);
    expect(sleep).toHaveBeenCalledWith(600);
    expect(poolStatus("heavy", temp!.path)).toEqual([]);
    (await take("probe", { timeoutMs: 0 })).release();
  });
  it("rejects a retry that expires during the admission decision", async () => {
    const { take } = pool();
    const first = await take("first");
    let clock = Date.now();
    const limits = { ...budget, get minFreeBytes() { clock += 1000; return budget.minFreeBytes; } };
    let retry = false;
    await expect(within(take("late", { timeoutMs: 600, now: () => clock,
      sleep: async () => { first.release(); retry = true; },
      limits: () => ({ slots: 1, budget: retry ? limits : budget }),
    }))).rejects.toBeInstanceOf(QueueTimeout);
    expect(poolStatus("heavy", temp!.path)).toEqual([]);
  });
  it("gives up after the timeout and leaves no ticket behind", async () => {
    const { take } = pool();
    const held = await take("first");
    await expect(take("late", { timeoutMs: 15 })).rejects.toBeInstanceOf(QueueTimeout);
    expect(poolStatus("heavy", temp!.path).map(t => t.label)).toEqual(["first"]);
    held.release();
  });
});

describe("a busy queue lock", () => {
  it("never starts a waiting job while the lock is busy, then starts it after release", async () => {
    fastLocks();
    temp = makeTempDir("heavy-busy-");
    const { take } = pool();
    const unlock = tryFileLock(path.join(temp.path, "heavy", ".queue"));
    expect(unlock).toBeTypeOf("function");
    let started = false;
    const waiting = take("busy").then(held => { started = true; return held; });
    waiting.catch(() => {});
    try {
      await vi.waitFor(() => {
        expect(poolStatus("heavy", temp!.path).map(t => ({ label: t.label, state: t.state }))).toEqual([{ label: "busy", state: "waiting" }]);
      }, { timeout: 1_500, interval: 5 });
      await new Promise(resolve => setTimeout(resolve, 90));
      expect(started).toBe(false);
      expect(poolStatus("heavy", temp!.path)).toMatchObject([{ label: "busy", state: "waiting" }]);
      unlock!();
      const held = await within(waiting);
      expect(started).toBe(true);
      held.release();
    } finally { unlock?.(); }
  });

  it("keeps A's place ahead of B and its ticket unchanged while the lock is busy", async () => {
    fastLocks();
    temp = makeTempDir("heavy-busy-order-");
    const { take } = pool();
    const holder = await take("holder");
    const unlock = tryFileLock(path.join(temp.path, "heavy", ".queue"));
    expect(unlock).toBeTypeOf("function");
    const order: string[] = [];
    let a: Promise<Awaited<ReturnType<typeof take>>> | undefined;
    let b: Promise<Awaited<ReturnType<typeof take>>> | undefined;
    try {
      a = take("A").then(held => { order.push("A"); return held; });
      a.catch(() => {});
      await vi.waitFor(() => {
        expect(poolStatus("heavy", temp!.path).some(t => t.label === "A" && t.state === "waiting")).toBe(true);
      }, { timeout: 1_500, interval: 5 });
      const before = poolStatus("heavy", temp!.path).find(t => t.label === "A")!;
      await new Promise(resolve => setTimeout(resolve, 5));
      b = take("B").then(held => { order.push("B"); return held; });
      b.catch(() => {});
      await vi.waitFor(() => {
        expect(poolStatus("heavy", temp!.path).some(t => t.label === "B" && t.state === "waiting")).toBe(true);
      }, { timeout: 1_500, interval: 5 });
      await new Promise(resolve => setTimeout(resolve, 90));
      expect(poolStatus("heavy", temp!.path).find(t => t.label === "A")).toMatchObject({ id: before.id, createdAt: before.createdAt, state: "waiting" });
      unlock!();
      holder.release();
      const heldA = await within(a);
      expect(order).toEqual(["A"]);
      expect(poolStatus("heavy", temp!.path).find(t => t.label === "A")).toMatchObject({ id: before.id, createdAt: before.createdAt, state: "running" });
      heldA.release();
      const heldB = await within(b);
      expect(order).toEqual(["A", "B"]);
      heldB.release();
    } finally { unlock?.(); holder.release(); }
  });

  it("times out with QueueTimeout while the lock stays busy and leaves no ticket", async () => {
    fastLocks();
    temp = makeTempDir("heavy-busy-timeout-");
    const { take } = pool();
    const unlock = tryFileLock(path.join(temp.path, "heavy", ".queue"));
    expect(unlock).toBeTypeOf("function");
    try {
      const error = await within(take("late", { timeoutMs: 80 }).catch(error => error));
      expect(error).toBeInstanceOf(QueueTimeout);
      expect(error.message).toMatch(/in the queue: the queue is busy$/);
      expect(poolStatus("heavy", temp!.path)).toEqual([]);
    } finally { unlock?.(); }
  });

  it("waits for the inner lock of a paired job and names that inner lock", async () => {
    fastLocks();
    temp = makeTempDir("heavy-inner-busy-");
    let clock = 1_000_000;
    const { take, messages } = pool();
    const unlock = tryFileLock(path.join(temp.path, "workers", ".queue"));
    expect(unlock).toBeTypeOf("function");
    let started = false;
    const waiting = take("paired", { fleet: true, now: () => clock, timeoutMs: 10 * 60_000 }).then(held => { started = true; return held; });
    waiting.catch(() => {});
    try {
      await vi.waitFor(() => {
        expect(poolStatus("heavy", temp!.path).map(t => t.state)).toEqual(["waiting"]);
        expect(messages).toContain("paired: queued: the queue is busy, asking again");
      }, { timeout: 1_500, interval: 5 });
      clock += 60_000;
      const inner = path.join(temp!.path, "workers", ".queue.lock");
      const outer = path.join(temp!.path, "heavy", ".queue.lock");
      await vi.waitFor(() => {
        expect(messages.some(m => m.includes(inner) && m.includes(`pid ${process.pid}`))).toBe(true);
      }, { timeout: 1_500, interval: 5 });
      const long = messages.filter(m => m.includes(inner));
      expect(long).toHaveLength(1);
      expect(long[0]).not.toContain(outer);
      unlock!();
      const held = await within(waiting);
      expect(started).toBe(true);
      held.release();
    } finally { unlock?.(); }
  });

  it("reports the busy queue once, then once a minute names the owner and lock file", async () => {
    fastLocks();
    temp = makeTempDir("heavy-busy-report-");
    let clock = 1_000_000;
    let tries = 0;
    const { take, messages } = pool({ now: () => clock, timeoutMs: 10 * 60_000, pressure: async () => { tries++; return calm; } });
    const unlock = tryFileLock(path.join(temp.path, "heavy", ".queue"));
    expect(unlock).toBeTypeOf("function");
    let started = false;
    const waiting = take("busy").then(held => { started = true; return held; });
    waiting.catch(() => {});
    const busyLine = "busy: queued: the queue is busy, asking again";
    const lockPath = path.join(temp!.path, "heavy", ".queue.lock");
    try {
      await vi.waitFor(() => {
        expect(messages).toContain(busyLine);
        expect(tries).toBeGreaterThanOrEqual(3);
      }, { timeout: 1_500, interval: 5 });
      expect(messages.filter(m => m === busyLine)).toHaveLength(1);
      clock += 60_000;
      const beforeLong = tries;
      await vi.waitFor(() => {
        expect(messages.some(m => m.includes(lockPath) && m.includes(`pid ${process.pid}`) && m.includes("1m"))).toBe(true);
      }, { timeout: 1_500, interval: 5 });
      const long = messages.find(m => m.includes(lockPath))!;
      expect(long).toMatch(/If that process is not a phren job, delete the file$/);
      await vi.waitFor(() => expect(tries).toBeGreaterThanOrEqual(beforeLong + 2), { timeout: 1_500, interval: 5 });
      expect(messages.filter(m => m.includes(lockPath))).toHaveLength(1);
      expect(messages.filter(m => m === busyLine)).toHaveLength(1);
      unlock!();
      const held = await within(waiting);
      expect(started).toBe(true);
      expect(messages.at(-1)).toMatch(/^busy: started/);
      held.release();
    } finally { unlock?.(); }
  });

  it("clears a stale lock left by a dead process and starts the job", async () => {
    fastLocks();
    temp = makeTempDir("heavy-stale-lock-");
    const dir = path.join(temp.path, "heavy");
    fs.mkdirSync(dir, { recursive: true });
    const lockPath = path.join(dir, ".queue.lock");
    fs.writeFileSync(lockPath, "2147483647\n" + (Date.now() - 60_000) + "\nold\n", { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, old, old);
    const { take } = pool();
    const held = await within(take("after-stale", { timeoutMs: 2_000 }));
    held.release();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("ends the job on a lock error that is not the queue being busy", async () => {
    fastLocks();
    temp = makeTempDir("heavy-lock-error-");
    vi.mocked(withFileLock).mockImplementationOnce(() => { throw new Error("disk full"); });
    const { take } = pool();
    const error = await within(take("broken").catch(error => error));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(FileLockBusyError);
    expect((error as Error).message).toBe("disk full");
    expect(poolStatus("heavy", temp!.path)).toEqual([]);
  });
});

it.skipIf(process.platform === "win32")("holds the slot through cancellation of a resistant grandchild", async () => {
  temp = makeTempDir("heavy-group-");
  const root = temp.path, ready = path.join(root, "ready");
  fs.mkdirSync(path.join(root, "phren"));
  fs.writeFileSync(path.join(root, "phren", "budget.yaml"), "minFreeGB: 0.001\nmaxLoadPerCore: 100000\n");
  const grandchild = `
    process.on("SIGTERM", () => {});
    setTimeout(() => process.exit(0), 20000);
    require("node:fs").writeFileSync(${JSON.stringify(ready)}, String(process.pid));
  `;
  const wrapper = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" });`;
  const command = new URL("./command.ts", import.meta.url).href;
  const supervisor = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { runHeavy } from ${JSON.stringify(command)};
    process.exitCode = await runHeavy(["--slots", "1", "--timeout", "0", "--", process.execPath, "-e", ${JSON.stringify(wrapper)}]);
  `], { env: { ...process.env, PHREN_SLOTS_DIR: root, XDG_CONFIG_HOME: root }, stdio: "ignore", timeout: 15_000 });
  const signal = process.kill;
  const kill = vi.spyOn(process, "kill").mockImplementation((target, sig) => {
    if (target === pid && sig === "SIGKILL") return true;
    return signal(target, sig);
  });
  let pid: number | undefined;
  try {
    pid = await vi.waitFor(() => Number(fs.readFileSync(ready, "utf8")), { timeout: 5_000 });
    supervisor.kill("SIGTERM");
    await vi.waitFor(() => expect(supervisor.exitCode).toBe(143), { timeout: 8_000 });
    const next = await pool().take("next", { timeoutMs: 0 });
    try { expect(() => process.kill(pid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" })); }
    finally { next.release(); }
  } finally {
    // Only signal the owned child handle. The grandchild has its own 20 s deadline.
    if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill("SIGKILL");
    const calls = kill.mock.calls.slice();
    kill.mockRestore();
    expect(calls).not.toContainEqual([pid, "SIGKILL"]);
  }
}, 15_000);
it("phren heavy runs the command, returns its exit code and frees the slot", async () => {
  temp = makeTempDir("heavy-command-");
  vi.stubEnv("PHREN_SLOTS_DIR", temp.path);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  expect(await runHeavy(["--label", "exit three", "--", process.execPath, "-e", "process.exit(3)"])).toBe(3);
  expect(poolStatus("heavy", temp.path)).toEqual([]);
  await expect(runHeavy(["--slots", "0", "--", "true"])).rejects.toThrow("--slots");
});

it("a zero budget immediately declines a local job without blaming --slots", async () => {
  temp = makeTempDir("heavy-disabled-");
  vi.stubEnv("PHREN_SLOTS_DIR", temp.path);
  vi.stubEnv("PHREN_HEAVY_SLOTS", undefined);
  vi.stubEnv("XDG_CONFIG_HOME", temp.path);
  fs.mkdirSync(path.join(temp.path, "phren"));
  fs.writeFileSync(path.join(temp.path, "phren", "budget.yaml"), "heavySlots: 0\n");
  const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(await runHeavy(["--timeout", "1", "--", process.execPath, "-e", ""])).toBe(75);
    const output = said.mock.calls.flat().join("");
    expect(output).toMatch(/this computer takes no heavy jobs/i);
    expect(output).not.toMatch(/--slots|queued/);
    expect(poolStatus("heavy", temp.path)).toEqual([]);
  } finally { said.mockRestore(); }
}, 10_000);

it("rechecks the 64-slot limit when a waiting job reloads its budget", async () => {
  temp = makeTempDir("heavy-limit-");
  vi.stubEnv("PHREN_SLOTS_DIR", temp.path);
  vi.stubEnv("PHREN_HEAVY_SLOTS", "1");
  const first = await acquire({ pool: "heavy", slots: 1, priority: PRIORITIES.normal, label: "first", budget,
    pressure: async () => calm, report: () => {}, root: temp.path, timeoutMs: 1000 });
  const said = vi.spyOn(process.stderr, "write").mockImplementation(message => {
    if (String(message).includes("all 1 slot busy")) vi.stubEnv("PHREN_HEAVY_SLOTS", "65");
    return true;
  });
  try {
    await expect(runHeavy(["--timeout", "0.2", "--", process.execPath, "-e", ""])).rejects.toThrow(/64/);
    expect(poolStatus("heavy", temp.path).map(t => t.label)).toEqual(["first"]);
  } finally { first.release(); said.mockRestore(); }
}, 20_000);

it("a waiting phren heavy starts once budget.yaml allows it", async () => {
  temp = makeTempDir("heavy-reread-");
  vi.stubEnv("PHREN_SLOTS_DIR", path.join(temp.path, "slots"));
  vi.stubEnv("XDG_CONFIG_HOME", temp.path);
  vi.stubEnv("PHREN_HEAVY_SLOTS", undefined);
  const config = path.join(temp.path, "phren", "budget.yaml");
  const allow = (heavySlots: number) => fs.writeFileSync(config, `heavySlots: ${heavySlots}\nminFreeGB: 0.001\nmaxLoadPerCore: 100000\n`);
  fs.mkdirSync(path.dirname(config));
  allow(1);
  const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const first = await acquire({ pool: "heavy", slots: 1, priority: PRIORITIES.normal, label: "first", budget,
    pressure: async () => calm, report: () => {}, root: path.join(temp.path, "slots") });
  try {
    const waiting = runHeavy(["--timeout", "0.3", "--", process.execPath, "-e", ""]);
    await vi.waitFor(() => expect(said.mock.calls.flat().join("")).toContain("all 1 slot busy"), 10_000);
    allow(2);
    expect(await waiting).toBe(0);
    expect(said.mock.calls.flat().join("")).toMatch(/started.*\[heavy: 2 slots/);
  } finally { first.release(); said.mockRestore(); }
}, 30_000);

it("names the least pressed other computer that is not stressed for a job held back here", () => {
  const computer = (name: string, local: boolean, overall: number, level = "ok") => ({ name, local, online: true,
    resources: { level, pressure: { overall }, memory: { availablePercent: 60 }, cpu: { load1: 3, cores: 10 } } }) as unknown as ComputerReport;
  const hint = elsewhereHint([computer("omarchy", true, 0.1), computer("Jets", false, 0.95, "stressed"), computer("MacBook", false, 0.4), computer("Mini", false, 0.5)], "pnpm test");
  expect(hint).toMatch(/^MacBook has room \(60% memory available, load 3 on 10 cores\)\..*phren dispatch MacBook <project> --worktree --prompt "Check out <branch>, run pnpm test, /);
  expect(elsewhereHint([computer("omarchy", true, 0.1), computer("Jets", false, 0.95, "stressed")], "pnpm test")).toBeUndefined();
});

// #909: a fan-out wrapper waiting in the `workers` queue has no manifest yet;
// its ticket names the lead so the phone can show it queued under that lead.
describe("a workers ticket names the fan-out worker it waits for", () => {
  const lead = "18688F28-520A-42B7-B33B-3B5D7D754191", thread = "cccccccc-3333-4333-8333-333333333333";
  it("tags the supervised child just like a direct harness wrapper", () => {
    const child = ["/scripts/codex.sh", "--model", "gpt-6.3-astra"];
    for (const command of [child, ["python3", "/scripts/jobs.py", "--supervise", ...child]]) {
      expect(workerTag(command, { CLAUDE_CODE_SESSION_ID: lead }, () => undefined))
        .toMatchObject({ provider: "codex", model: "gpt-6.3-astra" });
    }
  });

  const wrapper = ["/store/global/skills/fanout/scripts/codex.sh", "--label", "review", "--worktree", "/wt", "--model", "gpt-6.2-sol"];

  it("takes the parent the manifest would, and the harness and model from the command", () => {
    expect(workerTag(wrapper, { CLAUDE_CODE_SESSION_ID: lead }, () => undefined))
      .toEqual({ parent: { provider: "claude", session: lead.toLowerCase() }, provider: "codex", model: "gpt-6.2-sol" });
    // Codex wins unless the nearest agent above is Claude, as in parent.sh.
    expect(workerTag(["opencode.sh"], { CLAUDE_CODE_SESSION_ID: lead, CODEX_THREAD_ID: thread }, () => "codex"))
      .toEqual({ parent: { provider: "codex", session: thread }, provider: "opencode" });
    expect(workerTag(["opencode.sh"], { CLAUDE_CODE_SESSION_ID: lead, CODEX_THREAD_ID: thread }, () => "claude")?.parent)
      .toEqual({ provider: "claude", session: lead.toLowerCase() });
    // `phren fanout run` knows its flags; the picker may not have chosen yet.
    expect(workerTag([], { CLAUDE_CODE_SESSION_ID: lead }, () => undefined, { provider: "claude", model: "opus" }))
      .toEqual({ parent: { provider: "claude", session: lead.toLowerCase() }, provider: "claude", model: "opus" });
    expect(workerTag([], { CLAUDE_CODE_SESSION_ID: lead }, () => undefined, {})).toEqual({ parent: { provider: "claude", session: lead.toLowerCase() } });
  });

  it("names nothing without a launching agent, and no harness it does not know", () => {
    expect(workerTag(wrapper, {}, () => undefined)).toBeUndefined();
    expect(workerTag(wrapper, { CLAUDE_CODE_SESSION_ID: "not-a-session" }, () => undefined)).toBeUndefined();
    expect(workerTag(["pnpm", "--provider", "gemini", "test"], { CLAUDE_CODE_SESSION_ID: lead }, () => undefined)?.provider).toBeUndefined();
  });

  it("is written into the waiting ticket", async () => {
    temp ??= makeTempDir("heavy-slots-");
    const worker = workerTag(wrapper, { CLAUDE_CODE_SESSION_ID: lead }, () => undefined)!;
    const held = await acquire({ pool: "workers", slots: 1, priority: PRIORITIES.normal, label: "review", budget,
      pressure: async () => calm, report: () => {}, pollMs: 5, root: temp.path, worker });
    expect(poolStatus("workers", temp.path)[0].worker).toEqual(worker);
    held.release();
  });
});

it("keeps live idle slots but reclaims a dead holder before admitting a waiter", async () => {
  const { take } = pool();
  const live = await take("quiet");
  live.setIdle(true);
  await expect(take("blocked", { timeoutMs: 0 })).rejects.toThrow(QueueTimeout);
  expect(poolStatus("heavy", temp!.path)[0]).toMatchObject({ idle: true, pid: process.pid });
  live.release();
  const file = path.join(temp!.path, "heavy", "dead.json");
  fs.writeFileSync(file, JSON.stringify({ pid: 2147483647, state: "running", id: "dead" }));
  const next = await take("next", { timeoutMs: 0 });
  expect(fs.existsSync(file)).toBe(false);
  next.release();
});

it.each(["normal", "killed", "inherited pipes"])("keeps the computer slot through %s wrapper exit", async mode => {
  const { take } = pool();
  const root = temp!.path, ready = path.join(root, "ready"), finish = path.join(root, "finish");
  const command = new URL("./command.ts", import.meta.url).href;
  const child = `
    const fs = require("node:fs");
    const end = Date.now() + 14000;
    setInterval(() => {
      if (fs.existsSync(${JSON.stringify(finish)}) || Date.now() >= end) process.exit();
    }, 25);
    fs.writeFileSync(${JSON.stringify(ready)}, "");
  `;
  // Node on Windows ends its children with itself unless they are detached.
  const leader = `const descendant = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { detached: ${process.platform === "win32"}, stdio: ${mode === "inherited pipes"} ? "inherit" : "ignore" });
    if (${mode !== "killed"}) descendant.unref();`;
  const wrapper = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { runHeavy } from ${JSON.stringify(command)};
    process.exitCode = await runHeavy(["--slots", "1", "--timeout", "0", "--", process.execPath, "-e", ${JSON.stringify(leader)}]);
  `], { env: { ...process.env, PHREN_SLOTS_DIR: root }, stdio: "ignore", timeout: mode === "inherited pipes" ? 17_000 : 12_000 });
  try {
    await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true), { timeout: 5000 });
    if (mode === "killed") {
      expect(wrapper.kill("SIGKILL")).toBe(true);
      await vi.waitFor(() => {
        if (process.platform === "win32" && wrapper.signalCode === null) expect(wrapper.exitCode).toBe(1);
        else expect(wrapper.signalCode).toBe("SIGKILL");
      }, { timeout: 2000 });
    }
    await expect(take("next", { timeoutMs: 0 })).rejects.toThrow(QueueTimeout);
    if (mode !== "killed") {
      await vi.waitFor(() => expect(wrapper.exitCode).toBe(0), { timeout: mode === "inherited pipes" ? 11500 : 7500 });
      await expect(take("after grace", { timeoutMs: 0 })).rejects.toThrow(QueueTimeout);
    }
    fs.writeFileSync(finish, "");
    await vi.waitFor(() => expect(poolStatus("heavy", root)).toEqual([]), { timeout: 3000 });
  } finally {
    fs.writeFileSync(finish, "");
  }
}, 18000);

it.each(["boot", "start"])("checks surviving work on wrapper %s mismatch", async field => {
  // A busy Windows computer can take longer to say who this process is than the
  // pool waits. Read it here with more time, and let the pool ask once more.
  const me = groups.processIdentity(process.pid, 60_000), now = performance.now() + 60_000;
  const known = vi.spyOn(groups, "processIdentity").mockReturnValue(me), clock = vi.spyOn(performance, "now").mockReturnValue(now);
  const held = await pool().take("reused").finally(() => { known.mockRestore(); clock.mockRestore(); });
  const file = path.join(temp!.path, "heavy", held.id + ".json");
  const row = JSON.parse(fs.readFileSync(file, "utf8"));
  expect(row[field]).toBeTruthy();
  fs.writeFileSync(file, JSON.stringify({ ...row, [field]: "different", pgid: 42 }));
  const probe = vi.spyOn(groups, "groupRemaining").mockReturnValue(true);
  try {
    expect(poolStatus("heavy", temp!.path)).toHaveLength(field === "boot" ? 0 : 1);
    probe.mockReturnValue(false);
    expect(poolStatus("heavy", temp!.path)).toEqual([]);
  } finally { probe.mockRestore(); held.release(); }
}, 90_000);

it("asks for the group of a command that was too short to be read only since its start", async () => {
  const held = await pool().take("short", { fleet: true });
  const probe = vi.spyOn(groups, "groupRemaining").mockReturnValue(false), start = vi.spyOn(groups, "processStart").mockReturnValue(undefined);
  try {
    held.setGroup(712)();
    const startedAt = JSON.parse(fs.readFileSync(path.join(temp!.path, "heavy", held.id + ".json"), "utf8")).startedAt;
    expect(startedAt).toBeGreaterThan(0);
    expect(poolStatus("heavy", temp!.path)).toEqual([]);
    expect(probe).toHaveBeenCalledWith(712, false, undefined, startedAt);
  } finally { probe.mockRestore(); start.mockRestore(); held.release(); }
});

it.each(["released", "open pipes"])("expires a daemon in both pools ten minutes after exit (%s) and reports the release", async mode => {
  const held = await pool().take("daemon", { fleet: true });
  const probe = vi.spyOn(groups, "groupRemaining").mockReturnValue(true);
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    const exited = held.setGroup(42);
    const exit = Date.now() + 3600000;
    clock.mockReturnValue(exit);
    if (mode === "released") held.release();
    else exited();
    clock.mockReturnValue(exit + 599999);
    expect(poolStatus("heavy", temp!.path)).toHaveLength(1);
    clock.mockReturnValue(exit + 600000);
    for (const name of ["heavy", "workers"]) expect(poolStatus(name, temp!.path)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/daemon.*10 minutes/));
  } finally { clock.mockRestore(); warn.mockRestore(); probe.mockRestore(); }
});

it("bounds orphaned children even when the process table is unreadable", async () => {
  const held = await pool().take("orphan");
  const file = path.join(temp!.path, "heavy", held.id + ".json");
  const row = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...row, pid: 2147483647, pgid: 42 }));
  const probe = vi.spyOn(groups, "groupRemaining").mockReturnValue(undefined);
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(poolStatus("heavy", temp!.path)).toHaveLength(1);
    const old = new Date(Date.now() - 600001);
    fs.utimesSync(file, old, old);
    expect(poolStatus("heavy", temp!.path)).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  } finally { probe.mockRestore(); warn.mockRestore(); held.release(); }
});
