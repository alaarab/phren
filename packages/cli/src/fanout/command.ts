import { monitorIdle } from "../heavy/idle.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { readFanoutPolicy } from "../heavy/worker-cap.js";
import type { CliContext } from "../cli-registry.js";
import { withFileLock } from "../governance/locks.js";
import { archiveFinishedFanouts } from "../bridge/fanouts.js";
import { workerCap, pick, type Candidate, type Tier } from "./picker.js";
import { readUsage, recentProviderErrors } from "./usage.js";
import { createJob, jobsRoot, launch, listJobs, nearestAgent, readJob, swiftBuildCount } from "./launcher.js";
import { readBudgetSettings, readPressure } from "../heavy/budget.js";
import { type AcquireOptions, acquire, PRIORITIES, QueueTimeout, workerTag, type Held, type PriorityName } from "../heavy/slots.js";

export async function runFanout(args: string[], ctx: CliContext): Promise<number | void> {
  const [action, ...rest] = args, store = ctx.phrenPath();
  if (action === "usage") {
    console.log("Provider\tWindow\tUsed\tResets");
    for (const account of await readUsage()) {
      if (!account.windows.length) console.log(`${account.source}\t${account.message ?? "Usage unavailable"}`);
      for (const window of account.windows) console.log(`${account.source}\t${window.name}\t${window.usedPercent === undefined ? "unknown" : window.usedPercent + " percent"}\t${window.resetsAt ?? "unknown"}`);
    }
    return;
  }
  if (action === "list") { for (const job of listJobs(store)) console.log(`${job.id}\t${job.status}\t${job.provider}/${job.model}\t${job.taskLabel}`); return; }
  if (action === "archive") { if (rest.some(arg => arg !== "--dry-run")) throw new Error("Usage: phren fanout archive [--dry-run]"); console.log(await archiveFinishedFanouts({ ...process.env, PHREN_PATH: store }, { dryRun: rest.includes("--dry-run") })); return; }
  if (!["run", "resume", "review"].includes(action)) throw new Error("Usage: phren fanout run|usage|resume|review|list|archive");
  const previous = action === "run" ? undefined : readJob(store, rest.shift() ?? "");
  const flags: Record<string, string> = {}, extra: string[] = [];
  let anywhere = false;
  while (rest.length) {
    if (action === "run" && rest[0] === "--anywhere") { anywhere = true; rest.shift(); continue; }
    const key = rest.shift()!, value = rest.shift();
    if (!["--tier", "--provider", "--model", "--label", "--worktree", "--variant", "--extra", "--priority", "--wait"].includes(key) || !value) throw new Error(`Invalid fan-out option ${key}`);
    if (key === "--extra") extra.push(value); else flags[key.slice(2)] = value;
  }
  const tier = flags.tier ?? (action === "review" ? "review" : "narrow");
  if (!["narrow", "wide", "review"].includes(tier)) throw new Error("Choose tier narrow, wide or review.");
  if (previous && !previous.session) throw new Error("This job has no resumable session.");
  if (previous && flags.provider && flags.provider !== previous.provider) throw new Error("Resume must use the job's original provider.");
  if (previous && flags.worktree && path.resolve(flags.worktree) !== path.resolve(previous.worktree)) throw new Error("Resume must use the job's original worktree.");
  const label = flags.label ?? previous?.taskLabel, worktree = flags.worktree ?? previous?.worktree;
  if (!label || !worktree) throw new Error("phren fanout run needs --label and --worktree.");
  let prompt = action === "review" && process.stdin.isTTY ? "Review your changes for correctness and regressions. Report findings without editing files." : fs.readFileSync(0, "utf8");
  if (!prompt.trim() && action === "review") prompt = "Review your changes for correctness and regressions. Report findings without editing files.";
  if (!prompt.trim()) throw new Error("Provide a brief on stdin.");
  const policy = readFanoutPolicy(store);
  // Wait for this computer's worker budget rather than start a worker it has
  // no memory or CPU for (heavy/budget.ts; see `phren heavy status`).
  if (flags.priority && !(flags.priority in PRIORITIES)) throw new Error("Choose priority release, normal or low.");
  const waitMinutes = flags.wait === undefined ? 120 : Number(flags.wait);
  if (!Number.isFinite(waitMinutes) || waitMinutes < 0) throw new Error("--wait takes minutes (0 to fail at once when the computer is full).");
  const { totalBytes } = await readPressure();
  let slots = 0, workerBudget = { workers: 0, explicitWorkers: false };
  const limits = () => {
    const { budget, explicitWorkers } = readBudgetSettings(totalBytes);
    workerBudget = { workers: budget.workers, explicitWorkers };
    slots = workerCap(policy, budget.workers, explicitWorkers);
    return { slots, budget: { ...budget, workers: slots } };
  };
  let held: Held | number;
  try {
    const worker = workerTag([], process.env, () => nearestAgent(), { provider: flags.provider ?? previous?.provider, model: flags.model ?? previous?.model });
    const redeem = process.env.PHREN_FLEET_TICKET;
    if (redeem) delete process.env.PHREN_FLEET_TICKET;
    const admission: AcquireOptions = { redeem, pool: "workers", ...limits(), limits, priority: PRIORITIES[(flags.priority ?? "normal") as PriorityName], label,
      pressure: () => readPressure(), timeoutMs: waitMinutes * 60_000, report: message => console.error(`phren fanout: ${message} (worker budget ${slots} on this computer)`),
      ...(worker ? { worker } : {}) };
    const remote = Object.entries(flags).flatMap(([key, value]) => ["--" + key, key === "worktree" ? "." : value]);
    held = anywhere ? await (await import("../heavy/fleet.js")).place(admission, worktree,
      ["phren", "fanout", "run", ...remote, ...extra.flatMap(value => ["--extra", value])], prompt) : await acquire(admission);
    if (typeof held === "number") return held;
  } catch (error) {
    if (error instanceof QueueTimeout) { console.error(`phren fanout: not started, ${error.message}`); return 75; }
    throw error;
  }
  const monitor = monitorIdle(held.setIdle, false);
  try {
    const usage = await readUsage(), errors = recentProviderErrors(), needsSwift = /\b(swift|xcodebuild|ios)\b/i.test(prompt);
    fs.mkdirSync(jobsRoot(store), { recursive: true, mode: 0o700 });
    const reserved = withFileLock(path.join(jobsRoot(store), "launch"), () => {
      const running = listJobs(store).filter(job => !fs.existsSync(path.join(jobsRoot(store), job.id, "exit.txt")));
      const chosen = pick({ policy, workerBudget, tier: tier as Tier, usage, errors, running, swiftBuilds: needsSwift ? swiftBuildCount() : 0, needsSwift,
        override: { provider: (flags.provider ?? previous?.provider) as Candidate["provider"] | undefined, model: flags.model ?? previous?.model } });
      // An OpenCode worker is driven over HTTP; there is no command line to extend.
      if (chosen.provider === "opencode" && extra.length) throw new Error("OpenCode workers take no --extra arguments.");
      console.log(chosen.reason);
      const options = { ...chosen, store, label, worktree, prompt, review: tier === "review", resume: previous?.session, variant: flags.variant, extra };
      return { options, reservation: createJob(options) };
    });
    return await launch({ ...reserved.options, onOutput: monitor.output }, reserved.reservation);
  } finally { monitor.stop(); held.release(); }
}
