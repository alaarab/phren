import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rm, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { fileContentType, fileVersion, MAX_FILE_RANGE, readFileRange } from "./file-range.js";
import { atomicInPrivateDir, BridgeError, bridgeRoot, type Json, object } from "./protocol.js";
import { readStudioConfig, type StudioChoice, type StudioRoute, type StudioConfig, type StudioValue } from "./studio-config.js";
import { processStartTime } from "./worker-identity.js";

/**
 * The phone's studio: runs one of this computer's configured programs
 * (studio-config.ts) on what the owner typed, one job at a time, and serves
 * the finished file. Every route is a POST signed by the owner's phone, with
 * ids in the signed body. The phone never names a command, path, flag or
 * environment variable, and the description lives only in 0600 files here and
 * in the answer to `job`. The contract is docs/studio.md.
 */
export const STUDIO_LIMITS = { prompt: 4_000, parts: 60, imageBytes: 7 * 1024 * 1024, queued: 5 } as const;
const MAX_JOBS = 100;
const MIN_FREE_BYTES = 1024 ** 3;
/** Exit codes a program answers with (docs/studio.md). */
const EXIT_BUSY = 75;

const IMAGES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as const;
const FAILURES = {
  memory: "There was not enough free memory.",
  disk: "The disk is full.",
  renderer: "The program that draws the pictures failed.",
  image: "The picture could not be used.",
  model: "The model could not be loaded.",
  other: "It could not be made.",
} as const;
type Failure = keyof typeof FAILURES;
const failure = z.enum(Object.keys(FAILURES) as [Failure, ...Failure[]]);

const text = z.string().max(STUDIO_LIMITS.prompt).refine(value => value.trim().length > 0 && !value.includes("\0"), "Text is needed.");
const jobID = z.string().uuid().transform(value => value.toLowerCase());
const slug = z.string().max(40);
const startSchema = z.object({
  job: jobID, choice: slug, prompt: text, then: z.array(text).max(STUDIO_LIMITS.parts - 1).default([]),
  seconds: z.number().int(), options: z.record(slug, slug).default({}), seed: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  image: z.object({ type: z.enum(Object.keys(IMAGES) as [keyof typeof IMAGES, ...(keyof typeof IMAGES)[]]), data: z.string().min(1) }).strict().optional(),
}).strict();
const oneJob = z.object({ job: jobID }).strict();
const fileSchema = z.object({ job: jobID, offset: z.number().int().min(0).default(0), length: z.number().int().min(0).max(MAX_FILE_RANGE), version: z.string().max(200).optional() }).strict();

const WORKING = ["starting", "waiting", "making", "joining"] as const;
const stateSchema = z.enum(["queued", ...WORKING, "stopping", "done", "failed", "cancelled"]);
type State = z.infer<typeof stateSchema>;
const recordSchema = z.object({
  id: jobID, order: z.number(), choice: z.string(), private: z.boolean(), state: stateSchema, seconds: z.number(),
  options: z.record(z.string(), z.string()), prompt: z.string(), then: z.array(z.string()), seed: z.number(),
  /** The file name of the picture in this job's folder. */
  image: z.enum(["image.jpg", "image.png", "image.webp"]).optional(),
  digest: z.string(), createdAt: z.string(), startedAt: z.string().optional(), updatedAt: z.string(), finishedAt: z.string().optional(),
  piece: z.number().optional(), pieces: z.number().optional(), fraction: z.number().optional(), actualSeconds: z.number().optional(),
  waitingFor: z.string().optional(), code: failure.optional(), reason: z.string().optional(),
  /** The finished file, relative to the configured output folder. */
  output: z.string().optional(),
  /** The running program, to find it again after the Hook restarted. */
  process: z.object({ pid: z.number(), started: z.string() }).optional(),
});
type Job = z.infer<typeof recordSchema>;
const ended = (state: State) => state === "done" || state === "failed" || state === "cancelled";

/** What a program reports in its state.json. Fields it gets wrong are dropped, not trusted. */
const engineState = z.object({
  state: z.string().max(40).optional().catch(undefined),
  piece: z.number().int().min(0).max(10_000).optional().catch(undefined), pieces: z.number().int().min(1).max(10_000).optional().catch(undefined),
  fraction: z.number().min(0).max(1).optional().catch(undefined), actualSeconds: z.number().positive().max(7_200).optional().catch(undefined),
  waitingFor: z.enum(["memory", "renderer", "graphics"]).optional().catch(undefined),
  code: failure.optional().catch(undefined), message: z.string().optional().catch(undefined), output: z.string().max(4_096).optional().catch(undefined),
});
type EngineState = z.infer<typeof engineState>;

/** A program's own sentence, unless it repeats the description or names a path. */
export function studioReason(message: string | undefined, code: Failure, prompts: readonly string[]): string {
  const clean = (message ?? "").replace(/[\x00-\x1f\x7f\s]+/g, " ").trim();
  const words = (value: string) => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const said = ` ${words(clean).join(" ")} `;
  const repeats = prompts.some(prompt => {
    const parts = words(prompt), run = Math.min(3, parts.length);
    return run > 0 && parts.some((_, at) => at + run <= parts.length && said.includes(` ${parts.slice(at, at + run).join(" ")} `));
  });
  return !clean || clean.length > 300 || repeats || /[\\/]\S/.test(clean) ? FAILURES[code] : clean;
}

function decodeImage(image: { type: keyof typeof IMAGES; data: string }): Buffer {
  const bad = (message: string) => new BridgeError(400, message, { code: "studio-image" });
  if (image.data.length > Math.ceil(STUDIO_LIMITS.imageBytes / 3) * 4) throw bad("The picture is larger than 7 MB.");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) throw bad("The picture could not be read.");
  const bytes = Buffer.from(image.data, "base64");
  if (bytes.length > STUDIO_LIMITS.imageBytes) throw bad("The picture is larger than 7 MB.");
  const matches = image.type === "image/jpeg" ? bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
    : image.type === "image/png" ? bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      : bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP";
  if (!matches) throw bad("Only JPEG, PNG and WebP pictures can be used.");
  return bytes;
}

/** Only what a program needs to start; nothing else of the Hook's own environment. */
function childEnvironment(): NodeJS.ProcessEnv {
  const names = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "XDG_RUNTIME_DIR"];
  return Object.fromEntries(names.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
}

export interface StudioOptions {
  root?: string;
  /** How often a running job's state is read, how long a stopped program may take, and how long to wait for one that says it is busy. */
  pollMs?: number; stopMs?: number; busyMs?: number; busyTries?: number; silentMs?: number; deleteMs?: number;
  freeBytes?: (folder: string) => Promise<number>;
}

export class Studio {
  private jobs = new Map<string, Job>();
  private saving = new Map<string, Promise<void>>();
  private writes = new Map<string, Promise<void>>();
  private deleting = new Set<string>();
  private running?: { id: string; child?: ChildProcess; started?: boolean; kill?: NodeJS.Timeout; wake?: () => void };
  private closed = false;
  private order = 0;
  readonly ready: Promise<void>;

  constructor(private options: StudioOptions = {}) {
    this.ready = this.load().catch(() => {});
    void this.ready.then(() => this.next());
  }

  private get root() { return this.options.root ?? bridgeRoot(); }
  private get folder() { return path.join(this.root, "studio", "jobs"); }
  private at(id: string, ...rest: string[]) { return path.join(this.folder, id, ...rest); }

  /** The capability: 1 while this computer has a valid configuration. */
  available(): 1 | undefined { return readStudioConfig(this.root).config ? 1 : undefined; }

  private config(): StudioConfig {
    const { config } = readStudioConfig(this.root);
    if (!config) throw new BridgeError(404, "This computer does not offer a studio.", { code: "studio-off" });
    return config;
  }

  private choice(config: StudioConfig, id: string): StudioChoice {
    const found = config.choices.find(row => row.id === id);
    if (!found) throw new BridgeError(400, "This choice is not offered any more.", { code: "studio-choice" });
    return found;
  }

  private find(id: string): Job {
    const job = this.jobs.get(id);
    if (!job || this.deleting.has(id)) throw new BridgeError(404, "This video is no longer on the computer.", { code: "studio-job" });
    return job;
  }

  /** Whoever calls has checked the owner's signature over the route and `data`. */
  async route(route: StudioRoute, data: Json): Promise<Json> {
    await this.ready;
    const config = this.config();
    switch (route) {
      case "choices": z.object({}).strict().parse(data); return this.choices(config);
      case "start": return this.start(config, data);
      case "jobs": z.object({}).strict().parse(data); return { jobs: await Promise.all(this.newest().map(job => this.view(job, config))) };
      case "job": {
        const job = this.find(oneJob.parse(data).job);
        return { job: await this.view(job, config), prompt: job.prompt, then: job.then, seed: job.seed };
      }
      case "cancel": {
        const job = this.find(oneJob.parse(data).job);
        await this.cancel(job);
        return { job: await this.view(job, config) };
      }
      case "file": {
        const { job: id, offset, length, version } = fileSchema.parse(data), job = this.find(id);
        if (job.state !== "done" || !job.output) throw new BridgeError(409, "This video is not finished.", { code: "studio-not-done" });
        const { path: _path, ...range } = await readFileRange(config.output, job.output, offset, length, version);
        const info = await lstat(path.join(await realpath(config.output), job.output)).catch(() => undefined);
        if (!info || info.nlink !== 1 || fileVersion(info) !== range.version) throw new BridgeError(409, "The file changed. Open it again.");
        return range;
      }
      case "delete": await this.remove(config, this.find(oneJob.parse(data).job)); return { ok: true };
    }
  }

  private choices(config: StudioConfig): Json {
    return {
      choices: config.choices.map(({ id, name, private: hidden, image, seconds, options }) => ({ id, name, private: hidden, image, seconds,
        options: options.map(row => ({ id: row.id, name: row.name, default: row.default, values: row.values.map(value => ({ id: value.id, name: value.name })) })) })),
      limits: STUDIO_LIMITS,
    };
  }

  private newest() { return [...this.jobs.values()].filter(job => !this.deleting.has(job.id)).sort((a, b) => b.order - a.order); }
  private queue() { return this.newest().filter(job => job.state === "queued").reverse(); }

  private async view(job: Job, config: StudioConfig): Promise<Json> {
    const { id, choice, private: hidden, state, seconds, options, piece, pieces, fraction, actualSeconds, waitingFor, reason, code, createdAt, startedAt, updatedAt, finishedAt } = job;
    const active = !ended(state) && state !== "queued";
    const file = state === "done" && job.output ? await this.finished(config, job.output) : undefined;
    return {
      id, choice, private: hidden, state, seconds, options, hasImage: !!job.image, actualSeconds, createdAt, startedAt, updatedAt, finishedAt,
      ...(state === "queued" ? { position: this.queue().indexOf(job) + 1 } : {}),
      ...(active ? { piece, pieces, fraction } : {}), ...(state === "waiting" ? { waitingFor } : {}),
      ...(active && Date.now() - Date.parse(updatedAt) > (this.options.silentMs ?? 180_000) ? { silent: true } : {}),
      ...(state === "failed" ? { reason, code } : {}), ...(file ? { file } : {}),
    };
  }

  private async finished(config: StudioConfig, output: string): Promise<Json | undefined> {
    try {
      const range = await readFileRange(config.output, output, 0, 0);
      return { bytes: range.total, contentType: range.contentType, version: range.version };
    } catch { return undefined; }
  }

  private async start(config: StudioConfig, data: Json): Promise<Json> {
    const input = startSchema.parse(data);
    const choice = this.choice(config, input.choice);
    if (input.seconds < choice.seconds.min || input.seconds > choice.seconds.max) {
      throw new BridgeError(400, `Choose between ${choice.seconds.min} and ${choice.seconds.max} seconds.`, { code: "studio-seconds" });
    }
    const least = (choice.seconds.perPart ?? 0) * (input.then.length + 1);
    if (input.seconds < least) throw new BridgeError(400, `${input.then.length + 1} parts need at least ${least} seconds.`, { code: "studio-seconds" });
    const options: Record<string, string> = Object.fromEntries(choice.options.map(row => [row.id, row.default]));
    for (const [id, value] of Object.entries(input.options)) {
      const row = choice.options.find(option => option.id === id);
      if (!row?.values.some(item => item.id === value)) throw new BridgeError(400, "This option is not offered any more.", { code: "studio-option" });
      options[id] = value;
    }
    if (input.image ? choice.image === "none" : choice.image === "required") {
      throw new BridgeError(400, input.image ? "This choice takes no picture." : "This choice needs a picture.", { code: "studio-image" });
    }
    const image = input.image ? decodeImage(input.image) : undefined;
    const digest = createHash("sha256").update(JSON.stringify([input.choice, input.prompt, input.then, input.seconds,
      Object.entries(options).sort(([a], [b]) => a.localeCompare(b)), input.seed ?? null, input.image?.type ?? null])).update(image ?? "").digest("hex");

    const free = await (this.options.freeBytes ?? (async folder => { const disk = await statfs(folder); return disk.bavail * disk.bsize; }))(config.output);
    // From here to the entry in `jobs` nothing waits, so two requests cannot both pass.
    const known = this.jobs.get(input.job);
    if (known) {
      if (this.deleting.has(known.id) || known.digest !== digest) throw new BridgeError(409, "This video was already started with other content.", { code: "studio-job-exists" });
      await this.saving.get(known.id);
      return { job: await this.view(known, config) };
    }
    if (free < MIN_FREE_BYTES) throw new BridgeError(507, "This computer's disk is almost full.", { code: "studio-disk" });
    if (this.jobs.size >= MAX_JOBS) throw new BridgeError(409, "Delete some videos first: this computer keeps 100.", { code: "studio-full" });
    if (this.queue().length >= STUDIO_LIMITS.queued) throw new BridgeError(409, "Five videos are already waiting.", { code: "studio-queue-full" });
    const now = new Date().toISOString();
    const job: Job = {
      id: input.job, order: ++this.order, choice: choice.id, private: choice.private, state: "queued", seconds: input.seconds, options,
      prompt: input.prompt, then: input.then, seed: input.seed ?? randomInt(2 ** 47), digest, createdAt: now, updatedAt: now,
      ...(input.image ? { image: `image.${IMAGES[input.image.type]}` as const } : {}),
    };
    this.jobs.set(job.id, job);
    const saved = (async () => {
      await mkdir(this.folder, { recursive: true, mode: 0o700 });
      await mkdir(this.at(job.id), { mode: 0o700 });
      if (image && job.image) await writeFile(this.at(job.id, job.image), image, { mode: 0o600, flag: "wx" });
      await this.save(job);
    })();
    this.saving.set(job.id, saved);
    try { await saved; } catch (error) {
      this.jobs.delete(job.id);
      await rm(this.at(job.id), { recursive: true, force: true }).catch(() => {});
      throw error;
    } finally { this.saving.delete(job.id); }
    this.next();
    return { job: await this.view(job, config) };
  }

  /** One write at a time per job, each of the job as it is then. */
  private save(job: Job): Promise<void> {
    const write = (this.writes.get(job.id) ?? Promise.resolve()).catch(() => {})
      .then(() => atomicInPrivateDir(this.at(job.id, "job.json"), job));
    this.writes.set(job.id, write);
    return write.finally(() => { if (this.writes.get(job.id) === write) this.writes.delete(job.id); });
  }

  private async load(): Promise<void> {
    for (const id of await readdir(this.folder).catch(() => [] as string[])) {
      let job: Job;
      try { job = recordSchema.parse(JSON.parse(await readFile(this.at(id, "job.json"), "utf8"))); } catch { continue; }
      if (job.id !== id) continue;
      this.jobs.set(id, job);
      this.order = Math.max(this.order, job.order);
    }
    // The Hook went down in the middle of these. A program that outlived it is
    // ended first: two may never work on one job, and nobody watches the old one.
    await Promise.all([...this.jobs.values()].filter(job => !ended(job.state) && job.state !== "queued").map(async job => {
      if (job.process) await this.endLeftover(job.process);
      delete job.process;
      if (job.state === "stopping") this.finish(job, "cancelled"); else job.state = "queued";
      await this.save(job).catch(() => {});
    }));
  }

  private async endLeftover({ pid, started }: NonNullable<Job["process"]>): Promise<void> {
    const same = async () => await processStartTime(pid) === started;
    if (!await same()) return;
    const gone = async (within: number) => {
      for (const until = Date.now() + within; Date.now() < until;) {
        await new Promise(resolve => setTimeout(resolve, 100));
        if (!await same()) return true;
      }
      return false;
    };
    signal(pid, "SIGTERM");
    if (await gone(this.options.stopMs ?? 20_000)) return;
    signal(-pid, "SIGKILL");
    await gone(5_000);
  }

  private finish(job: Job, state: "done" | "failed" | "cancelled", code?: Failure, message?: string) {
    job.state = state; job.finishedAt = job.updatedAt = new Date().toISOString();
    delete job.process; delete job.waitingFor;
    if (code) { job.code = code; job.reason = studioReason(message, code, [job.prompt, ...job.then]); }
  }

  /** Starts the oldest waiting job, if none runs. */
  private next(): void {
    if (this.closed || this.running) return;
    const job = this.queue().find(row => !this.saving.has(row.id));
    if (!job) return;
    this.running = { id: job.id };
    job.state = "starting"; job.updatedAt = new Date().toISOString(); job.startedAt ??= job.updatedAt;
    void this.run(job).catch(() => this.finish(job, "failed", "other"))
      .then(() => this.closed ? undefined : this.save(job).catch(() => {}))
      .then(() => { this.running = undefined; this.next(); });
  }

  private async run(job: Job): Promise<void> {
    const { config } = readStudioConfig(this.root), choice = config?.choices.find(row => row.id === job.choice);
    if (!config || !choice) return this.finish(job, "failed", "other", "This choice is not offered any more.");
    const request: Record<string, unknown> = {};
    for (const option of choice.options) Object.assign(request, option.values.find(value => value.id === (job.options[option.id] ?? option.default))?.request satisfies Record<string, StudioValue> | undefined);
    Object.assign(request, choice.fixed, { job: job.id, prompt: job.prompt, then: job.then, seconds: job.seconds, seed: job.seed },
      job.image ? { image: this.at(job.id, job.image) } : {});
    const file = this.at(job.id, "request.json");
    await atomicInPrivateDir(file, request);
    for (let tries = 0; !this.closed; tries++) {
      if (this.stopping(job)) return this.finish(job, "cancelled");
      const since = Date.now(), code = await this.once(job, choice, config, file);
      if (this.closed) return;
      const last = await this.readState(config, job, since);
      if (code === 0) {
        const output = await this.outputOf(config, job, last?.output);
        if (output) { job.output = output; return this.finish(job, "done"); }
        return this.finish(job, "failed", "other", "The program finished without a usable video.");
      }
      if (this.stopping(job)) return this.finish(job, "cancelled");
      if (code !== EXIT_BUSY) return this.finish(job, "failed", last?.state === "failed" && last.code || "other", last?.state === "failed" ? last.message : undefined);
      if (tries >= (this.options.busyTries ?? 60)) return this.finish(job, "failed", "other", "Another program is still working on this video.");
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, this.options.busyMs ?? 10_000);
        if (this.running) this.running.wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  }

  // Read through a method: the state changes while `run` waits.
  private stopping(job: Job) { return job.state === "stopping"; }

  /** One run of the program; its exit code, or -1 when it did not start or was killed. */
  private async once(job: Job, choice: StudioChoice, config: StudioConfig, request: string): Promise<number> {
    const since = Date.now();
    const child = spawn(choice.command[0], [...choice.command.slice(1), "--request", request],
      // Its output is dropped: it may repeat the description. A group of its own, so nothing it started outlives a stop.
      { cwd: this.at(job.id), env: childEnvironment(), stdio: "ignore", detached: true });
    const exit = new Promise<number>(resolve => { child.once("error", () => resolve(-1)); child.once("exit", code => resolve(code ?? -1)); });
    if (this.running) this.running.child = child;
    let reading = false;
    const poll = setInterval(() => {
      if (reading) return;
      reading = true;
      void this.readState(config, job, since).then(async state => {
        if (state && child.exitCode === null && child.signalCode === null && !this.closed) await this.observe(job, state);
      }).catch(() => {}).finally(() => { reading = false; });
    }, this.options.pollMs ?? 1_000);
    try {
      if (child.pid) {
        const started = await processStartTime(child.pid).catch(() => undefined);
        if (started && child.exitCode === null) job.process = { pid: child.pid, started };
        await this.save(job).catch(() => {});
        // Cancelled, or the Hook closed, before the program could be told. From here `cancel` tells it itself.
        if (this.running) this.running.started = true;
        if (this.stopping(job) || this.closed) this.stop(child);
      }
      const code = await exit;
      // Asked to stop, it may have left something it started behind.
      if (child.pid && (this.stopping(job) || this.closed)) signal(-child.pid, "SIGKILL");
      return code;
    } finally {
      clearInterval(poll);
      if (this.running?.kill) clearTimeout(this.running.kill);
      if (this.running) { this.running.child = this.running.kill = this.running.started = undefined; }
      delete job.process;
    }
  }

  private async observe(job: Job, state: EngineState & { at: string }): Promise<void> {
    const before = job.state, next = WORKING.find(name => name === state.state);
    if (next && before !== "stopping" && !ended(before)) job.state = next;
    job.updatedAt = state.at;
    Object.assign(job, { piece: state.piece, pieces: state.pieces, fraction: state.fraction, waitingFor: state.waitingFor });
    if (state.actualSeconds) job.actualSeconds = state.actualSeconds;
    if (job.state !== before) await this.save(job).catch(() => {});
  }

  /** The program's state.json, if it is a plain file it wrote in this run. */
  private async readState(config: StudioConfig, job: Job, since: number): Promise<(EngineState & { at: string }) | undefined> {
    const file = path.join(config.jobs, job.id, "state.json");
    try {
      if (!(await lstat(path.dirname(file))).isDirectory()) return undefined;
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        // Two seconds for file systems that keep coarse times.
        if (!info.isFile() || info.size > 65_536 || info.mtimeMs < since - 2_000) return undefined;
        return { ...engineState.parse(object(JSON.parse(await handle.readFile("utf8")))), at: info.mtime.toISOString() };
      } finally { await handle.close(); }
    } catch { return undefined; }
  }

  /** The finished file relative to the output folder: named after this job, a video, and reached without a link. */
  private async outputOf(config: StudioConfig, job: Job, named: string | undefined): Promise<string | undefined> {
    if (!named) return undefined;
    try {
      const base = await realpath(config.output);
      const file = path.isAbsolute(named) ? path.join(await realpath(path.dirname(named)), path.basename(named)) : path.join(base, named);
      const relative = path.relative(base, file);
      if (!path.basename(relative).includes(job.id) || !fileContentType(relative).startsWith("video/")) return undefined;
      const range = await readFileRange(base, relative, 0, 0);
      return range.total > 0 ? relative : undefined;
    } catch { return undefined; }
  }

  private async cancel(job: Job): Promise<void> {
    if (ended(job.state) || job.state === "stopping") return;
    await this.saving.get(job.id);
    if (job.state === "queued") this.finish(job, "cancelled");
    else {
      job.state = "stopping"; job.updatedAt = new Date().toISOString();
      if (this.running?.id === job.id) {
        this.running.wake?.();
        // Until it has started, `once` stops it itself.
        if (this.running.child && this.running.started) this.stop(this.running.child);
      }
    }
    await this.save(job);
  }

  private stop(child: ChildProcess): void {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    if (this.closed || !this.running || this.running.kill) return;
    this.running.kill = setTimeout(() => { if (child.pid && child.exitCode === null && child.signalCode === null) signal(-child.pid, "SIGKILL"); }, this.options.stopMs ?? 20_000);
  }

  private async remove(config: StudioConfig, job: Job): Promise<void> {
    if (!ended(job.state) && job.state !== "queued") throw new BridgeError(409, "Stop this video before you delete it.", { code: "studio-running" });
    // First of all, so that a waiting job cannot start while it is being deleted.
    this.deleting.add(job.id);
    try {
      await this.saving.get(job.id);
      // A job that never started left nothing with the program.
      if (job.startedAt) {
        const choice = this.choice(config, job.choice);
        const code = await this.deleteWith(choice, job.id);
        if (code === EXIT_BUSY) throw new BridgeError(409, "Stop this video before you delete it.", { code: "studio-running" });
        const left = job.output && await lstat(path.join(config.output, job.output)).catch(() => undefined);
        if (code !== 0 || left) throw new BridgeError(503, "The video could not be deleted. It is still on the computer.", { code: "studio-delete" });
      }
      await this.writes.get(job.id)?.catch(() => {});
      await rm(this.at(job.id), { recursive: true, force: true });
      this.jobs.delete(job.id);
    } finally { this.deleting.delete(job.id); this.next(); }
  }

  private deleteWith(choice: StudioChoice, id: string): Promise<number> {
    return new Promise(resolve => {
      const child = spawn(choice.command[0], [...choice.command.slice(1), "--delete", id], { cwd: this.root, env: childEnvironment(), stdio: "ignore", detached: true });
      const timer = setTimeout(() => { if (child.pid) signal(-child.pid, "SIGKILL"); }, this.options.deleteMs ?? 15_000);
      const end = (code: number | null) => { clearTimeout(timer); resolve(code ?? -1); };
      child.once("error", () => end(-1)); child.once("exit", end);
    });
  }

  /** The Hook ends: its program is asked to stop, and the next Hook continues the job. */
  close(): void {
    this.closed = true;
    this.running?.wake?.();
    if (this.running?.child) this.stop(this.running.child);
  }
}

function signal(pid: number, name: NodeJS.Signals): void {
  try { process.kill(pid, name); } catch { /* it ended by itself */ }
}
