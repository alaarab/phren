import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { archiveFinishedFanouts, codexEventThread, containedFanoutRoot, fanoutChildID, localLiveness, manifestSchema, storeRoot, type FanoutManifest } from "./fanouts.js";
import { atomic, BridgeError, targetSchema, type Target } from "./protocol.js";
import { listedChildAgent, type ChildAgentRelation } from "./transcripts.js";
import { countTick } from "./metrics.js";

export const fanoutMessageSchema = z.object({
  target: targetSchema,
  child: z.string().regex(/^[a-f0-9]{32}$/),
  text: z.string().min(1).max(32768).refine(value => value.trim().length > 0 && !/[\x00-\x08\x0b-\x1f\x7f]/.test(value)),
}).strict();
const receiptSchema = z.object({
  id: z.string().uuid(), text: z.string().max(32768),
  status: z.enum(["queued", "running", "completed", "failed"]),
  createdAt: z.string(),
});
export type FanoutMessage = z.infer<typeof receiptSchema>;
interface Job { directory: string; manifest: FanoutManifest }
interface Dependencies {
  validate: (target: Target) => Promise<unknown>;
  tree: (target: Target) => Promise<ChildAgentRelation[]>;
  run?: (job: Job, text: string) => Promise<number>;
}

/** Durable per-job messages. A running receipt is never replayed after a Hook restart. */
export class FanoutMessages {
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private readonly resumes = new Map<string, { round: string; controller: AbortController }>();
  constructor(private readonly env: NodeJS.ProcessEnv, private readonly deps: Dependencies) {}

  start(): void {
    this.timer = setInterval(() => { countTick("fanout-messages"); void this.tick().catch(() => {}); }, 1000);
    this.timer.unref();
    void this.tick().catch(() => {});
  }
  close(): void { clearInterval(this.timer); }

  private async jobs(): Promise<Job[]> {
    const root = await containedFanoutRoot(this.env);
    if (!root) return [];
    const jobs: Job[] = [];
    for (const name of (await readdir(root)).slice(0, 1024)) {
      const directory = path.join(root, name);
      try {
        if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) continue;
        const file = path.join(directory, "manifest.json"), info = await lstat(file);
        if (!info.isFile() || info.isSymbolicLink() || info.size > 65536) continue;
        const manifest = manifestSchema.parse(JSON.parse(await readFile(file, "utf8")));
        if (manifest.id === name) jobs.push({ directory, manifest });
      } catch { /* A torn or foreign job cannot receive input. */ }
    }
    return jobs;
  }

  /** Whether any job holds a `.queued.json` message. This runs every second all
   * day while finished jobs stay listed for a day, so it asks before reading
   * their manifests; most jobs never get a message folder. */
  private async anyQueued(): Promise<boolean> {
    const root = await containedFanoutRoot(this.env);
    if (!root) return false;
    for (const name of (await readdir(root)).slice(0, 1024)) {
      const messages = path.join(root, name, "messages");
      // A throwing async stat costs an error object per job per second.
      try { if (!lstatSync(messages, { throwIfNoEntry: false })) continue; } catch { continue; }
      if ((await readdir(messages).catch(() => [])).some(file => file.endsWith(".queued.json"))) return true;
    }
    return false;
  }

  /** The session a resumed round continues: the manifest's, or a Codex
   * worker's thread from its event log when the launcher never wrote it. */
  private session(job: Job) {
    return codexEventThread(job.manifest, path.join(job.directory, job.manifest.eventLog));
  }

  private async selected(target: Target, child: string, action: "resume" | "stop" = "resume"): Promise<Job> {
    await this.deps.validate(target);
    const found = listedChildAgent(await this.deps.tree(target), child);
    const relation = found && ("relation" in found ? found.relation : found.waiting);
    if (!relation?.fanout || (action === "resume" && !relation.fanout.resumable)) {
      throw new BridgeError(404, "That worker is not available in this conversation.");
    }
    const root = await containedFanoutRoot(this.env);
    // A running ticket can still be addressed by its original queue id.
    const job = (await this.jobs()).find(job => root && fanoutChildID(root, job.manifest) === relation.id);
    if (!job || (action === "resume" && !await this.session(job))) {
      throw new BridgeError(404, "That worker does not belong to this store.");
    }
    return job;
  }

  async stop(input: unknown): Promise<{ ok: true }> {
    const { target, child } = fanoutMessageSchema.omit({ text: true }).parse(input);
    const job = await this.selected(target, child, "stop");
    const resume = this.resumes.get(job.directory);
    if (resume && resume.round === job.manifest.startedAt && job.manifest.status === "running") {
      resume.controller.abort();
      return { ok: true };
    }
    const live = await localLiveness(job.directory, job.manifest, this.env);
    // Only the store supervisor owns a process group. An in-process resume
    // can name the Hook itself as wrapper and must never go to --stop.
    if (job.manifest.status !== "running" || !live?.pgid || live.pgid !== live.wrapperPid || live.wrapperPid === process.pid) {
      throw new BridgeError(409, "This worker has no running local supervisor.");
    }
    const store = await realpath(storeRoot(this.env));
    const script = path.join(store, "global/skills/fanout/scripts/run.sh");
    try {
      if (await realpath(script) !== script) throw new Error("Redirected launcher");
      await promisify(execFile)(script, ["--stop", job.directory], {
        env: { ...this.env, PHREN_PATH: store }, timeout: 30_000, maxBuffer: 64 * 1024,
      });
    } catch {
      throw new BridgeError(409, "The worker supervisor could not stop this job.");
    }
    return { ok: true };
  }

  async send(input: unknown): Promise<{ ok: true; message: FanoutMessage }> {
    const data = fanoutMessageSchema.parse(input);
    const job = await this.selected(data.target, data.child);
    const directory = await this.messageDirectory(job);
    const message: FanoutMessage = { id: randomUUID(), text: data.text, status: "queued", createdAt: new Date().toISOString() };
    const pending = (await this.records(job)).filter(row => row.message.status === "queued");
    if (pending.length >= 32) throw new BridgeError(429, "This worker already has 32 queued messages.");
    const file = path.join(directory, `${message.createdAt.replace(/[:.]/g, "-")}-${message.id}.queued.json`);
    await atomic(file, JSON.stringify(message));
    await this.drain(job);
    const fresh = (await this.records(job)).find(row => row.message.id === message.id)?.message;
    return { ok: true, message: fresh ?? message };
  }

  /** Archive every finished worker of one live parent now, instead of after
   * the sweep's 24 hours. The sweep's own checks apply: a job without an exit
   * stamp, with a message lock or with queued messages stays put. */
  async archiveFinished(input: unknown): Promise<{ ok: true; archived: number }> {
    const { target } = z.object({ target: targetSchema }).strict().parse(input);
    await this.deps.validate(target);
    const { moved } = await archiveFinishedFanouts(this.env, { olderThanMs: 0, parent: { session: target.session, provider: target.source } });
    return { ok: true, archived: moved.length };
  }

  async list(targetValue: unknown, childValue: unknown): Promise<{ messages: FanoutMessage[] }> {
    const target = targetSchema.parse(targetValue), child = fanoutMessageSchema.shape.child.parse(childValue);
    const job = await this.selected(target, child);
    return { messages: (await this.records(job)).map(row => row.message) };
  }

  private async messageDirectory(job: Job): Promise<string> {
    const directory = path.join(job.directory, "messages");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (await realpath(directory) !== directory) throw new BridgeError(400, "Invalid worker message directory.");
    return directory;
  }

  private async records(job: Job): Promise<Array<{ file: string; message: FanoutMessage }>> {
    const directory = path.join(job.directory, "messages");
    const info = await lstat(directory).catch(() => undefined);
    if (!info) return [];
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== directory) {
      throw new BridgeError(400, "Invalid worker message directory.");
    }
    const rows: Array<{ file: string; message: FanoutMessage }> = [];
    for (const name of (await readdir(directory)).sort().slice(-512)) {
      if (!/^[0-9TZ-]+-[a-f0-9-]+\.(queued|sent)\.json$/.test(name)) continue;
      const file = path.join(directory, name), info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 262144) continue;
      try { rows.push({ file, message: receiptSchema.parse(JSON.parse(await readFile(file, "utf8"))) }); } catch { /* Ignore torn receipts. */ }
    }
    return rows;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (!await this.anyQueued()) return;
      for (const job of await this.jobs()) {
        if (["queued", "running"].includes(job.manifest.status)) continue;
        if ((await this.records(job).catch(() => [])).some(row => row.message.status === "queued")) await this.drain(job).catch(() => {});
      }
    }
    finally { this.ticking = false; }
  }

  private async drain(job: Job): Promise<void> {
    const lock = path.join(job.directory, "message-lock");
    try { await mkdir(lock, { mode: 0o700 }); } catch { return; }
    let launched = false;
    let pending: { file: string; message: FanoutMessage } | undefined;
    let started: FanoutManifest | undefined;
    try {
      // Re-read under the job lock. The original launcher owns the manifest until it finishes.
      const fresh = (await this.jobs()).find(candidate => candidate.directory === job.directory);
      if (!fresh || ["queued", "running"].includes(fresh.manifest.status)) return;
      const session = await this.session(fresh);
      if (!session || !["codex", "opencode", "claude"].includes(fresh.manifest.provider)) return;
      const next = (await this.records(fresh)).find(row => row.message.status === "queued");
      if (!next) return;
      pending = next;
      if (!(await lstat(fresh.manifest.worktree)).isDirectory()) throw new BridgeError(409, "The worker's original worktree is unavailable.");
      // Refuse redirected output files before the launcher opens them for writing.
      for (const name of [fresh.manifest.eventLog, "events.jsonl", "stderr.log", "final.txt", "exit.txt", "blocked.json", "prompt.txt"]) {
        const info = await lstat(path.join(fresh.directory, name)).catch(() => undefined);
        if (info && (!info.isFile() || info.isSymbolicLink())) throw new BridgeError(400, "Invalid worker output file.");
      }
      const round = path.join(fresh.directory, "rounds");
      await mkdir(round, { recursive: true, mode: 0o700 });
      if (await realpath(round) !== round) throw new BridgeError(400, "Invalid worker round directory.");
      const roundDir = path.join(round, next.message.id);
      await mkdir(roundDir, { mode: 0o700 });
      await writeFile(path.join(roundDir, "prompt.txt"), next.message.text, { mode: 0o600 });
      for (const name of ["stderr.log", "final.txt", "exit.txt", "blocked.json", "prompt.txt"]) {
        await rename(path.join(fresh.directory, name), path.join(roundDir, `previous-${name}`)).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      }
      await writeFile(path.join(fresh.directory, "prompt.txt"), next.message.text, { mode: 0o600 });
      const sentFile = next.file.replace(/\.queued\.json$/, ".sent.json");
      const message: FanoutMessage = { ...next.message, status: "running" };
      await atomic(next.file, JSON.stringify(message));
      await rename(next.file, sentFile);
      pending = { file: sentFile, message };
      const now = new Date().toISOString();
      const manifest = { ...fresh.manifest, session, status: "running" as const, updatedAt: now, startedAt: now,
        resumes: session, finishedAt: undefined, exitCode: undefined };
      await atomic(path.join(fresh.directory, "manifest.json"), JSON.stringify(manifest));
      started = manifest;
      await appendFile(path.join(fresh.directory, manifest.eventLog), JSON.stringify({
        type: "phren/fanout-message", timestamp: now, id: message.id, text: message.text,
      }) + "\n", { mode: 0o600 });
      const run = this.deps.run ?? (async (job: Job, text: string) => {
        const controller = new AbortController();
        this.resumes.set(job.directory, { round: job.manifest.startedAt, controller });
        const { launch } = await import("../fanout/launcher.js");
        return launch({ store: storeRoot(this.env), provider: job.manifest.provider, label: job.manifest.taskLabel,
          reason: job.manifest.reason ?? "Continue worker", model: job.manifest.model ?? "", worktree: job.manifest.worktree,
          signal: controller.signal, resume: job.manifest.session ?? session, prompt: text }, { job: job.directory, manifest: job.manifest });
      });
      launched = true;
      void run({ ...fresh, manifest }, message.text).then(async code => {
        await atomic(sentFile, JSON.stringify({ ...message, status: code === 0 ? "completed" : "failed" }));
      }).catch(async () => {
        await atomic(sentFile, JSON.stringify({ ...message, status: "failed" }));
        await atomic(path.join(fresh.directory, "manifest.json"), JSON.stringify({ ...manifest, status: "failed", finishedAt: new Date().toISOString() }));
      }).finally(async () => {
        this.resumes.delete(job.directory);
        await rm(lock, { recursive: true, force: true });
      }).catch(() => {});
    } catch (error) {
      if (!pending) throw error;
      // Once accepted, report a failed receipt instead of leaving a hidden queued
      // message behind an HTTP error that would invite the person to resend it.
      await atomic(pending.file, JSON.stringify({ ...pending.message, status: "failed" }));
      if (pending.file.endsWith(".queued.json")) await rename(pending.file, pending.file.replace(/\.queued\.json$/, ".sent.json"));
      if (started) await atomic(path.join(job.directory, "manifest.json"), JSON.stringify({
        ...started, status: "failed", finishedAt: new Date().toISOString(),
      }));
    } finally { if (!launched) await rm(lock, { recursive: true, force: true }); }
  }
}
