import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-helpers.js";
import { defaultBudget, readBudget, type Pressure } from "./budget.js";
import { acquire, PRIORITIES, poolStatus, QueueTimeout, workerTag } from "./slots.js";
import { elsewhereHint, runHeavy } from "./command.js";
import type { ComputerReport } from "../computers/read.js";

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

  it("gives up after the timeout and leaves no ticket behind", async () => {
    const { take } = pool();
    const held = await take("first");
    await expect(take("late", { timeoutMs: 15 })).rejects.toBeInstanceOf(QueueTimeout);
    expect(poolStatus("heavy", temp!.path).map(t => t.label)).toEqual(["first"]);
    held.release();
  });
});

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
