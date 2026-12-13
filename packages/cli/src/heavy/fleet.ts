import { placementLimit } from "./cpu.js";
import { workerCap } from "../fanout/picker.js";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { readComputers, type ComputerReport } from "../computers/read.js";
import { redactPeerHandoff } from "../bridge/peer-handoff.js";
import { budgetConfig, defaultBudget, machineConfig } from "./budget.js";
import { acquire, QueueTimeout, type AcquireOptions } from "./slots.js";

type Pool = "workers" | "heavy";
type Counts = { slots: number; running: number; queued: number; free: number };
interface FleetRow { derived?: boolean; name: string; local: boolean; online: boolean; reason?: string; workers?: Counts; heavy?: Counts; minFreeBytes?: number; maxLoadPerCore?: number; room?: number; load?: number; lightOnly?: boolean }
function derivedBudget(totalBytes: number) {
  const budget = defaultBudget(totalBytes);
  const empty = (slots: number) => ({ slots, running: 0, waiting: 0 });
  return { ...budget, workers: empty(workerCap({}, budget.workers, false)), heavy: empty(budget.heavySlots), overBudget: undefined };
}

export function fleetRows(computers: ComputerReport[], config = budgetConfig(), harness = "codex"): FleetRow[] {
  return computers.map(({ name, local, online, enrolled, resources: r }) => {
    const m = machineConfig(name, config);
    const limit = (key: string, fallback: number) => typeof m[key] === "number" && m[key] >= 0 ? m[key] : fallback;
    const row = { name, local, online };
    const unavailable = r?.usableHarnesses && !r.usableHarnesses.includes(harness);
    if (enrolled === false || m.workers === 0 || unavailable) {
      const disabled = { slots: 0, running: 0, queued: 0, free: 0 };
      return { ...row, workers: disabled, heavy: disabled, reason: enrolled === false ? "not enrolled" : unavailable ? `no usable ${harness}` : "workers disabled" };
    }
    if (!online || !r?.cpu || !r.memory) return { ...row, reason: online ? "unknown resources" : "offline" };
    const b = r.budget ?? derivedBudget(r.memory.totalBytes);
    if (!b.workers || !b.heavy) return { ...row, reason: "unknown budget" };
    const pool = (key: Pool) => {
      const { slots, running, waiting } = b[key];
      const setting = key === "heavy" ? "heavySlots" : key;
      const cap = !b.workers.slots || m[setting] === 0 ? 0
        : r.budget ? slots : Math.min(slots, Math.floor(limit(setting, slots)));
      return { slots: cap, running, queued: waiting, free: Math.max(0, cap - running - waiting) };
    };
    const workers = pool("workers"), heavy = pool("heavy");
    const available = r.memory.totalBytes * (r.memory.availablePercent ?? NaN) / 100;
    const load = r.cpu.utilization ?? r.cpu.load1 / r.cpu.cores;
    const minFreeBytes = Math.max(b.minFreeBytes, limit("minFreeGB", 0) * 1024 ** 3);
    const room = available - minFreeBytes, maxLoadPerCore = placementLimit(Math.min(b.maxLoadPerCore, limit("maxLoadPerCore", Infinity)), r.cpu.utilization);
    const ok = !b.overBudget && room >= 0 && load <= maxLoadPerCore;
    return { ...row, ...(!r.budget && { derived: true }), workers, heavy, room, load, minFreeBytes, maxLoadPerCore, lightOnly: b.lightOnly || m.lightOnly === true,
      reason: ok ? undefined : b.overBudget ?? "memory or load limit" };
  });
}

export function choose(rows: FleetRow[], pool: Pool) {
  return rows.filter(r => !r.local && !r.reason && r.workers && r.workers.free > 0 &&
    (pool === "workers" || (!r.lightOnly && r.heavy!.free > 0)))
    .sort((a, b) => b[pool]!.free - a[pool]!.free || b.workers!.free - a.workers!.free ||
      b.room! - a.room! || a.load! - b.load!)[0]?.name;
}

export async function fleetStatus(json: boolean) {
  const { computers, hookError, peerError } = await readComputers();
  const rows = fleetRows(computers);
  if (json) console.log(JSON.stringify({ computers: rows, hookError, peerError }, null, 2));
  else {
    if (hookError || peerError) console.error(hookError ?? peerError);
    for (const r of rows) {
      const show = (key: Pool) => {
        const p = r[key];
        return p ? `${key}: ${p.slots} slots, ${p.running} running, ${p.queued} queued` : "";
      };
      console.log([r.name, r.derived && "(derived)", show("workers"), show("heavy"), r.lightOnly && "light-only", r.reason].filter(Boolean).join("\t"));
    }
  }
  return 0;
}

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

export function remoteArgs(name: string, cwd: string, argv: string[], stdin?: string, label = "Fleet job", token = randomUUID()) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, timeout: 15000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trimEnd();
  const branch = git("symbolic-ref", "--short", "HEAD"), sha = git("rev-parse", "HEAD");
  if (git("status", "--porcelain")) throw new Error("Uncommitted work");
  if (git("ls-remote", "--exit-code", "origin", "refs/heads/" + branch).split("\t")[0] !== sha) throw new Error("Push branch first");
  const project = path.basename(path.dirname(git("rev-parse", "--path-format=absolute", "--git-common-dir")));
  const prefix = git("rev-parse", "--show-prefix");
  const command = (stdin === undefined ? "" : "printf %s " + quote(stdin) + " | ") + "PHREN_FLEET_TICKET=" + token + " " + argv.map(quote).join(" ");
  const prompt = [
    "Run this shell script once in your fresh dispatch worktree. Stop on any failure. Report exit code and failures.",
    "set -e", 'cd "$(git rev-parse --show-toplevel)"',
    'git clone --single-branch --branch ' + quote(branch) + ' -- "$(git remote get-url origin)" fleet-checkout',
    "cd fleet-checkout",
    'test "$(git branch --show-current)" = ' + quote(branch),
    'test "$(git rev-parse HEAD)" = ' + sha,
    "cd " + quote("./" + prefix), command,
  ].join("\n");
  if (redactPeerHandoff(prompt) !== prompt) throw new Error("Dispatch would redact part of the command");
  return [name, project, "--label", label.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 200) || "Fleet job", "--worktree", "--branch", "fleet/" + token, "--prompt", prompt];
}

// Probe through the real queue under its lock. Never retry locally after a dispatch attempt.
export async function place(options: AcquireOptions, cwd: string, argv: string[], stdin?: string) {
  const pool = options.pool;
  if (pool !== "workers" && pool !== "heavy") throw new Error("--anywhere requires the workers or heavy pool.");
  options = { ...options, fleet: true };
  try { return await acquire({ ...options, timeoutMs: 0 }); }
  catch (error) { if (!(error instanceof QueueTimeout)) throw error; }
  const rows = fleetRows((await readComputers()).computers);
  const name = choose(rows, pool);
  if (name) {
    const row = rows.find(r => r.name === name && !r.local)!;
    const id = randomUUID();
    let args;
    try { args = remoteArgs(name, cwd, argv, stdin, options.label, id); }
    catch { console.error("Keeping the job local. Dispatch needs a clean, pushed branch and a brief free of credentials."); }
    if (args) return (await import("../bridge/dispatch-command.js")).runDispatch(args, {
      id, pool, workers: row.workers!.slots, heavySlots: row.heavy!.slots,
      maxLoadPerCore: row.maxLoadPerCore!, minFreeBytes: row.minFreeBytes!,
    });
  }
  if (!options.budget.workers || (pool === "heavy" && (options.budget.lightOnly || !options.budget.heavySlots)))
    throw new QueueTimeout("No eligible computer");
  return acquire(options);
}
