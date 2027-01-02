import { boundOutputDrain, groupRemaining, superviseGroup } from "../process-group.js";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { prepareCommand } from "../process-launch.js";
import { atomicWriteText } from "../phren-paths.js";
import { livenessGone, livenessSchema, localComputerID, manifestSchema, type FanoutManifest } from "../bridge/fanouts.js";
import { codex } from "./adapters/codex.js";
import { opencode } from "./adapters/opencode.js";
import { claude } from "./adapters/claude.js";
import { uuid, type LaunchOptions, type Provider } from "./adapters/types.js";
import { LoopWatchdog, stderrRefusal } from "./watchdog.js";
export const adapters = { codex, opencode, claude };
const TERMINATION_GRACE_MS = 5_000;
export interface JobOptions extends Omit<LaunchOptions, "job"> { onGroup?: (pid: number) => void | (() => void); onOutput?: () => void; signal?: AbortSignal; store: string; provider: Provider; label: string; reason: string; prompt: string }
export function jobsRoot(store: string): string { return path.join(store, ".runtime", "agent-fanouts"); }
export function readJob(store: string, id: string): FanoutManifest {
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id)) throw new Error("Invalid job id.");
  const root = fs.realpathSync(jobsRoot(store)), job = path.join(root, id);
  if (!fs.lstatSync(job).isDirectory() || fs.realpathSync(job) !== job) throw new Error("Invalid job directory.");
  const file = path.join(job, "manifest.json"), info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 65_536) throw new Error("Invalid job manifest.");
  const result = manifestSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  if (result.id !== id) throw new Error("Job id does not match its manifest.");
  return result;
}
export function listJobs(store: string): FanoutManifest[] {
  if (!fs.existsSync(jobsRoot(store))) return [];
  return fs.readdirSync(jobsRoot(store)).flatMap(id => { try { return [readJob(store, id)]; } catch { return []; } });
}
/** Called under the launch lock. Only this computer's matching round can be retired. */
export async function runningJobs(store: string, env: NodeJS.ProcessEnv = process.env) {
  const running: FanoutManifest[] = [];
  const jobs = listJobs(store);
  if (!jobs.length) return running;
  const root = fs.realpathSync(jobsRoot(store));
  for (const job of jobs) {
    if (job.status !== "running" && job.status !== "queued") continue;
    const directory = path.join(root, job.id), exit = path.join(directory, "exit.txt");
    if (fs.existsSync(exit)) continue;
    if (job.status === "running" && await livenessGone(directory, job, env)) {
      const fresh = readJob(store, job.id);
      if (fs.existsSync(exit) || (fresh.status !== "running" && fresh.status !== "queued")) continue;
      if (fresh.startedAt === job.startedAt && fresh.status === "running") {
        const now = new Date().toISOString();
        writeManifest(directory, { ...fresh, status: "failed", exitCode: 1, finishedAt: now, updatedAt: now });
        atomicWriteText(exit, "1\n", { mode: 0o600 });
        continue;
      }
    }
    running.push(job);
  }
  return running;
}
export function swiftBuildCount(): number {
  if (process.platform === "win32") return 0;
  const output = execFileSync("ps", ["-axo", "comm="], { encoding: "utf8", timeout: 5_000 });
  return output.split("\n").filter(line => path.basename(line.trim()) === "xcodebuild").length;
}
/** The nearest codex or claude process above this one. Each agent sets its
 * own id for the commands it runs and inherits the other's, so a Claude
 * started from Codex has both; the process tree says which one launched. */
export function nearestAgent(pid = process.ppid): "codex" | "claude" | undefined {
  if (process.platform === "win32") return undefined;
  for (let depth = 0; depth < 16 && pid > 1; depth++) {
    let row: string;
    try { row = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 }).trim(); } catch { return undefined; }
    const match = /^(\d+)\s+(.+)$/.exec(row);
    if (!match) return undefined;
    const name = path.basename(match[2].trim());
    if (name === "claude") return "claude";
    if (name === "codex" || name.startsWith("codex-")) return "codex";
    pid = Number(match[1]);
  }
  return undefined;
}
export function writeManifest(job: string, manifest: FanoutManifest): void {
  atomicWriteText(path.join(job, "manifest.json"), JSON.stringify(manifestSchema.parse(manifest)) + "\n");
  fs.chmodSync(path.join(job, "manifest.json"), 0o600);
}
export function createJob(options: JobOptions, env: NodeJS.ProcessEnv = process.env, nearest = nearestAgent): { job: string; manifest: FanoutManifest } {
  if (!options.label.trim() || options.label.length > 200) throw new Error("Choose a label of 1 to 200 characters.");
  const worktree = fs.realpathSync(options.worktree);
  if (!fs.statSync(worktree).isDirectory()) throw new Error("Choose a worktree directory.");
  const id = `${options.provider}-${randomBytes(12).toString("hex")}`;
  const root = jobsRoot(options.store), job = path.join(root, id);
  fs.mkdirSync(job, { recursive: true, mode: 0o700 }); fs.chmodSync(root, 0o700);
  const claudeParent = uuid(env.CLAUDE_CODE_SESSION_ID);
  let codexParent = uuid(env.CODEX_THREAD_ID || env.CODEX_SESSION_ID);
  if (codexParent && claudeParent && nearest() === "claude") codexParent = undefined;
  const now = new Date().toISOString();
  const manifest: FanoutManifest = { schemaVersion: 1, id, provider: options.provider, taskLabel: options.label,
    cwd: worktree, worktree, model: options.model, eventLog: "events.jsonl", createdAt: now, startedAt: now, updatedAt: now,
    status: "running", reason: options.reason, ...(options.resume ? { resumes: options.resume } : {}),
    ...(codexParent ? { parent: { provider: "codex", session: codexParent } } : claudeParent ? { parent: { provider: "claude", session: claudeParent } } : {}) };
  for (const [file, content] of Object.entries({ "prompt.txt": options.prompt, "events.jsonl": "", "stderr.log": "" })) fs.writeFileSync(path.join(job, file), content, { mode: 0o600 });
  writeManifest(job, manifest);
  return { job, manifest };
}

function writeLiveness(job: string, round: string, computer: string | null, childPid: number): void {
  const start = (pid: number) => execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: 2_000, maxBuffer: 4_096,
  }).trim().replace(/\s+/g, " ");
  try {
    const sidecar = livenessSchema.parse({
      v: 1, computer, round, wrapperPid: process.pid, wrapperStart: start(process.pid), childPid, childStart: start(childPid),
    });
    atomicWriteText(path.join(job, "liveness.json"), JSON.stringify(sidecar) + "\n", { mode: 0o600 });
  } catch { /* Start evidence is optional: the provider may already have exited. */ }
}

/** `terminationGraceMs` is how long a cancelled worker has after SIGTERM before SIGKILL; tests shorten it so they
 * never race the real five seconds. */
export async function launch(options: JobOptions, reservation = createJob(options),
  timing: { terminationGraceMs?: number; drainMs?: number } = {}): Promise<number> {
  const terminationGraceMs = timing.terminationGraceMs ?? TERMINATION_GRACE_MS;
  const { job, manifest } = reservation, adapter = adapters[options.provider];
  const posix = process.platform !== "win32";
  const computer = posix ? await localComputerID(process.env) ?? null : null;
  console.log(job);
  const out = fs.openSync(path.join(job, manifest.eventLog), "a"), err = fs.openSync(path.join(job, "stderr.log"), "a");
  // A served harness answers only with this password, so another local
  // process cannot approve the worker's permission asks.
  const password = randomBytes(24).toString("hex");
  let pending = "", stderr = "", cancelled = false;
  let childClosed = false;
  const kill = () => { if (!childClosed) group.stop("SIGTERM"); };
  const cancel = () => { cancelled = true; kill(); };
  // Listen before spawning: until a listener exists, SIGTERM kills this process outright and leaves the job
  // "running". Listeners run only once this synchronous stretch ends, by which time `child` is set.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, cancel);
  let child: ReturnType<typeof spawn>;
  try {
    const args = adapter.argv({ ...options, job });
    const run = posix ? prepareCommand("nice", ["-n", "15", adapter.command, ...args]) : prepareCommand(adapter.command, args);
    child = spawn(run.command, run.args, {
      windowsVerbatimArguments: run.windowsVerbatimArguments,
      cwd: manifest.worktree, env: { ...process.env, PHREN_FANOUT_JOB: manifest.id, PHREN_FANOUT_DIR: job,
        ...(adapter.drive ? { PHREN_FANOUT_APPROVALS: "1", OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: password } : {}) },
      stdio: ["pipe", "pipe", "pipe"], detached: posix,
    });
  } catch (error) {
    for (const signal of signals) process.off(signal, cancel);
    throw error;
  }
  const group = superviseGroup(child, terminationGraceMs, options.onGroup);
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener("abort", cancel, { once: true });
  if (posix && child.pid !== undefined) writeLiveness(job, manifest.startedAt, computer, child.pid);
  let refused: { type: string; pattern: string; message: string } | undefined;
  const watchdog = new LoopWatchdog();
  let writeFailed = false;
  const persist = (write: () => void) => {
    if (writeFailed) return false;
    try { write(); return true; }
    catch { writeFailed = true; kill(); return false; }
  };
  const record = (session: string | undefined) => { if (session && !manifest.session) { manifest.session = session; persist(() => writeManifest(job, manifest)); } };
  const events = (chunk: Buffer | string) => {
    options.onOutput?.();
    if (!persist(() => fs.writeSync(out, chunk.toString()))) return;
    pending += chunk.toString();
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
      try { const event = JSON.parse(line); watchdog.observe(event); record(adapter.session(event)); refused ??= adapter.refusal?.(event); } catch { /* Partial or non-JSON provider output. */ }
    }
    if (pending.length > 1_048_576) pending = "";
  };
  if (!adapter.drive) child.stdout?.on("data", events);
  child.stderr?.on("data", (chunk: Buffer) => { options.onOutput?.(); persist(() => fs.writeSync(err, chunk)); stderr = (stderr + chunk.toString("utf8")).slice(-16_384); });
  child.stdin?.on("error", () => {});
  child.stdin?.end(adapter.drive ? undefined : options.prompt);
  const closed = new Promise<number>(resolve => {
    let spawnFailed = false;
    child.once("error", error => {
      persist(() => fs.writeSync(err, `${error.message}\n`));
      spawnFailed = true;
    });
    boundOutputDrain(child, timing.drainMs, () => { manifest.survivingDescendants = true; });
    child.once("close", code => {
      void group.finished(false).then(() => {
        if (!manifest.survivingDescendants && child.pid && groupRemaining(child.pid, false, undefined, Date.parse(manifest.startedAt))) manifest.survivingDescendants = true;
        childClosed = true;
        resolve(cancelled ? 130 : spawnFailed ? 127 : code ?? 1);
      });
    });
  });
  const timer = setInterval(() => {
    const reason = watchdog.reason();
    if (!reason) return;
    persist(() => {
      fs.writeFileSync(path.join(job, "looped.txt"), reason + "\n", { mode: 0o600 });
      atomicWriteText(path.join(job, "blocked.json"), JSON.stringify({ type: "tool_loop", pattern: "", message: reason, at: new Date().toISOString() }));
    });
    kill();
  }, 30_000);
  let exitCode: number;
  if (adapter.drive) {
    // The served harness never exits on its own: the driver's result is the
    // worker's, and the server stops once the session is done.
    const driven = await Promise.race([
      adapter.drive(child, { ...options, worktree: manifest.worktree, job, jobId: manifest.id, password, emit: events, session: record })
        .catch(error => { persist(() => fs.writeSync(err, `${error instanceof Error ? error.message : String(error)}\n`)); return 1; }),
      closed.then(code => code === 0 ? 1 : code)]);
    kill();
    await closed;
    exitCode = cancelled ? 130 : driven;
  } else exitCode = await closed;
  clearInterval(timer);
  options.signal?.removeEventListener("abort", cancel);
  for (const signal of signals) process.off(signal, cancel);
  for (const fd of [out, err]) {
    try { fs.closeSync(fd); } catch { writeFailed = true; }
  }
  if (writeFailed) {
    console.error("Could not save worker output.");
    const now = new Date().toISOString();
    try { fs.writeFileSync(path.join(job, "exit.txt"), "1\n", { mode: 0o600 }); } catch { /* Disk may still be full. */ }
    try { writeManifest(job, { ...manifest, status: "failed", exitCode: 1, updatedAt: now, finishedAt: now }); } catch { /* Best effort. */ }
    return 1;
  }
  const blockedFile = path.join(job, "blocked.json"), refusal = refused ?? stderrRefusal(stderr);
  if (refusal && !fs.existsSync(blockedFile)) atomicWriteText(blockedFile, JSON.stringify({ ...refusal, at: new Date().toISOString() }));
  const blocked = fs.existsSync(blockedFile);
  if (blocked) console.error(`blocked: ${fs.readFileSync(blockedFile, "utf8").slice(0, 4000)}`);
  fs.writeFileSync(path.join(job, "exit.txt"), `${exitCode}\n`, { mode: 0o600 });
  writeManifest(job, { ...manifest, status: cancelled ? "cancelled" : blocked || exitCode !== 0 ? "failed" : "completed",
    exitCode, updatedAt: new Date().toISOString(), finishedAt: new Date().toISOString() });
  return blocked && exitCode === 0 ? 1 : exitCode;
}
