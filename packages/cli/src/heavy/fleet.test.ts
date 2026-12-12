import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "../test-helpers.js";
import { dispatchInputFromArgs } from "../bridge/dispatch-command.js";
import { expect, it } from "vitest";
import { readComputers } from "../computers/read.js";
import { choose, fleetRows, remoteArgs } from "./fleet.js";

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
  const rows = fleetRows(computers, { machines: { load: { maxLoadPerCore: 8 }, limited: { workers: 1 } } });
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
