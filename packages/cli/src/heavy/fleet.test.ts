import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "../test-helpers.js";
import { dispatchInputFromArgs } from "../bridge/dispatch-command.js";
import { expect, it } from "vitest";
import { readComputers } from "../computers/read.js";
import { choose, fleetRows, remoteArgs } from "./fleet.js";

it("offers neither pool on a NAS or a computer without the requested CLI", async () => {
  const { computers } = await readComputers({ request: async () => ({ peers: [
    { name: "nas", resources: { ...health(12), usableHarnesses: [] } },
    { name: "studio", resources: { ...health(4), usableHarnesses: ["claude"] } },
  ] }) });
  for (const row of fleetRows(computers, {}).slice(1)) {
    expect(row).toMatchObject({ workers: { slots: 0, free: 0 }, heavy: { slots: 0, free: 0 } });
  }
  expect(choose(fleetRows(computers, {}, "claude"), "workers")).toBe("studio");
});

function health(slots: number) {
  return { budget: { workers: { slots, running: 1, waiting: 0 }, heavy: { slots, running: 0, waiting: 1 },
    minFreeBytes: 2 ** 30, maxLoadPerCore: 1.5 }, cpu: { cores: 4, load1: 3 },
    memory: { totalBytes: 16 * 2 ** 30, availablePercent: 50 } };
}

it("uses the Hook pools, excludes local and offline machines and ranks spare slots", async () => {
  const { computers } = await readComputers({ request: async () => ({
    resources: health(20), peers: [{ name: "down", error: "offline", resources: health(12) },
      { name: "linux", resources: health(3) }, { name: "Mac.local", resources: health(6) }],
  }) });
  expect(choose(fleetRows(computers, {}), "heavy")).toBe("Mac.local");
  const rows = fleetRows(computers, { machines: { mac: { lightOnly: true } } });
  expect(choose(rows, "heavy")).toBe("linux");
  expect(choose(rows, "workers")).toBe("Mac.local");
  expect(rows[1].reason).toBe("offline");
  expect(rows[2].heavy).toEqual({ slots: 3, running: 0, queued: 1, free: 2 });
});

it("never loosens peer caps and accounts for waiting jobs", async () => {
  const { computers } = await readComputers({ request: async () => ({ peers: [
    { name: "busy", resources: health(1) },
    { name: "load", resources: { ...health(4), cpu: { cores: 4, load1: 7 } } },
    { name: "memory", resources: { ...health(4), memory: { totalBytes: 2 ** 30, availablePercent: 10 } } },
    { name: "limited", resources: health(4) },
  ] }) });
  const rows = fleetRows(computers, { machines: { load: { maxLoadPerCore: 8 }, limited: { workers: 0 } } });
  expect(choose(rows, "workers")).toBeUndefined();
  expect(choose(rows, "heavy")).toBeUndefined();
});

it("submits a valid dispatch on the same branch and pins the commit and relative folder", async () => {
  const temp = makeTempDir("fleet-checkout-");
  try {
    const cwd = join(temp.path, "demo");
    mkdirSync(cwd);
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "feature/build");
    git("-c", "user.email=test@example.org", "-c", "user.name=test", "commit", "--allow-empty", "-m", "base");
    git("remote", "add", "origin", cwd);
    mkdirSync(join(cwd, "app"));
    const args = remoteArgs("builder", join(cwd, "app"), ["phren", "heavy", "--", "echo", "it's fine"], undefined, "build");
    expect(() => remoteArgs("builder", cwd, ["phren", "heavy", "--", "tool", "--password", "example"])).toThrow(/redact/);
    const input = await dispatchInputFromArgs(args);
    expect(input).toMatchObject({ computer: "builder", project: "demo", branch: expect.stringMatching(/^fleet\//), worktree: true, label: "build" });
    expect(input.prompt).toContain("--branch 'feature/build'");
    expect(input.prompt).toContain(git("rev-parse", "HEAD"));
    expect(input.prompt).toContain("cd './app/'");
    expect(input.prompt).toContain("'it'\\''s fine'");
  } finally { temp.cleanup(); }
});

it("reserves both pools once and transfers the lease to the job without raising caps", async () => {
  const { acquire, poolStatus, QueueTimeout } = await import("./slots.js");
  const temp = makeTempDir("fleet-lease-");
  try {
    const options = { root: temp.path, pool: "heavy", slots: 8, priority: 1, label: "build", fleet: true, timeoutMs: 0,
      budget: { workers: 2, heavySlots: 1, minFreeBytes: 1, maxLoadPerCore: 1 },
      pressure: async () => ({ totalBytes: 10, availableBytes: 5, load1: 0, cores: 1 }), report: () => {} };
    const lease = await acquire({ ...options, reserve: "first" });
    expect(poolStatus("workers", temp.path)).toHaveLength(1);
    await expect(acquire(options)).rejects.toThrow(QueueTimeout);
    const job = await acquire({ ...options, redeem: "first" });
    lease.release();
    await expect(acquire({ ...options, redeem: "first" })).rejects.toThrow(QueueTimeout);
    expect(poolStatus("workers", temp.path)).toHaveLength(1);
    job.release();
    expect(poolStatus("heavy", temp.path)).toHaveLength(0);
    expect(poolStatus("workers", temp.path)).toHaveLength(0);
    await expect(acquire({ ...options, budget: { ...options.budget, workers: 0 } })).rejects.toThrow(QueueTimeout);
    await expect(acquire({ ...options, budget: { ...options.budget, minFreeBytes: 9 } })).rejects.toThrow(QueueTimeout);
  } finally { temp.cleanup(); }
});

it("uses the reporting Hook's own budget for status and placement", async () => {
  const temp = makeTempDir("fleet-budget-");
  try {
    const { agentBudget } = await import("./budget-status.js");
    const { writeFileSync } = await import("node:fs");
    mkdirSync(join(temp.path, "phren"));
    writeFileSync(join(temp.path, "phren/budget.yaml"), "workers: 20\nheavySlots: 8\n");
    const budget = agentBudget({ totalBytes: 16 * 2 ** 30, cores: 4, load1: 1 }, Date.now(), temp.path,
      { XDG_CONFIG_HOME: temp.path, PHREN_PATH: temp.path });
    const { computers } = await readComputers({ request: async () => ({ peers: [
      { name: "builder", resources: { ...health(1), budget } }, { name: "other", resources: health(10) },
    ] }) });
    const rows = fleetRows(computers, { machines: { builder: { workers: 6, heavySlots: 4 } } });
    expect(rows[1]).toMatchObject({ workers: { slots: 20, free: 20 }, heavy: { slots: 8 } });
    expect(choose(rows, "workers")).toBe("builder");
  } finally { temp.cleanup(); }
});

it("marks memory-derived slots for older Hooks", async () => {
  const { cpu, memory } = health(1);
  const { computers } = await readComputers({ request: async () => ({ peers: [{ name: "legacy", resources: { cpu, memory } }] }) });
  const rows = fleetRows(computers, {});
  expect(rows[1]).toMatchObject({ derived: true, workers: { slots: 2 }, heavy: { slots: 1 } });
  expect(choose(rows, "workers")).toBe("legacy");
});

it("never places either pool on disabled or unenrolled computers", async () => {
  const disabled = health(8);
  disabled.budget.workers.slots = 0;
  const { computers } = await readComputers({ request: async () => ({ peers: [
    { name: "disabled", resources: disabled }, { name: "storage", enrolled: false, resources: health(8) },
    { name: "unlinked", code: "peer-key-not-enrolled", error: "not enrolled" },
  ] }) });
  const rows = fleetRows(computers, {});
  expect(rows.slice(1).map(r => r.workers?.slots)).toEqual([0, 0, 0]);
  expect(choose(rows, "workers")).toBeUndefined();
  expect(choose(rows, "heavy")).toBeUndefined();
});

it("places on an idle Mac despite a high load average", async () => {
  const { computers } = await readComputers({ request: async () => ({ peers: [
    { name: "studio", resources: { ...health(4), platform: "darwin", cpu: { cores: 4, load1: 12, utilization: 0.08 } } },
  ] }) });
  expect(choose(fleetRows(computers, {}), "workers")).toBe("studio");
});
