import { spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_MODULES } from "../modules/registry.js";
import { bodyDigest, OWNER_PROOF_HEADER } from "./owner-proof.js";
import { createRouteHandler } from "./server-routes.js";
import { Studio, type StudioOptions } from "./studio.js";
import { readStudioConfig, STUDIO_ROUTES } from "./studio-config.js";
import { studioProcesses } from "./studio-leftovers.js";
import { processStartTime } from "./worker-identity.js";

/** A stand-in for the program behind a choice. It follows docs/studio.md and notes how it was called. */
const ENGINE = `
const fs = require("fs"), path = require("path");
const [flag, value] = process.argv.slice(2), here = path.dirname(__filename);
const note = row => fs.appendFileSync(path.join(here, "calls.jsonl"), JSON.stringify({ argv: process.argv.slice(2), env: process.env, pid: process.pid, ...row }) + "\\n");
if (flag === "--delete") {
  note({});
  if (fs.existsSync(path.join(here, "busy"))) process.exit(75);
  if (fs.existsSync(path.join(here, "keep"))) process.exit(0);
  fs.rmSync(path.join(here, "jobs", value), { recursive: true, force: true });
  fs.rmSync(path.join(here, "output", "set", "long_" + value + ".mp4"), { force: true });
  process.exit(0);
}
const request = JSON.parse(fs.readFileSync(value, "utf8")), { job, mode } = request;
note({ request, mode: fs.statSync(value).mode & 0o777 });
console.log(request.prompt); console.error(request.prompt);
if (mode === "refuse") process.exit(2);
if (mode === "busy" && !fs.existsSync(path.join(here, "free"))) process.exit(75);
const folder = path.join(here, "jobs", job), file = path.join(here, "output", "set", "long_" + job + ".mp4");
fs.mkdirSync(folder, { recursive: true }); fs.mkdirSync(path.dirname(file), { recursive: true });
const state = row => { fs.writeFileSync(path.join(folder, "s.tmp"), JSON.stringify(row)); fs.renameSync(path.join(folder, "s.tmp"), path.join(folder, "state.json")); };
if (mode === "fail") { state({ state: "failed", code: "memory", message: request.prompt }); process.exit(1); }
if (mode === "silently" && fs.existsSync(file)) process.exit(0);
const stop = () => { state({ state: "cancelled" }); process.exit(130); };
process.on("SIGTERM", () => {
  note({ stopped: true });
  if (mode === "stubborn") return;
  if (mode !== "held") return stop();
  // Stays until the test has read the answer to its cancel.
  setInterval(() => { if (fs.existsSync(path.join(here, "let-go"))) stop(); }, 10);
});
if (mode === "waits") state({ state: "waiting", waitingFor: "graphics", piece: 1, pieces: 2 });
else state({ state: "making", piece: 1, pieces: 2, fraction: 0.5, actualSeconds: request.seconds });
if (mode === "helped") note({ helper: require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }).pid });
if (mode === "crash") { note({ helper: require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }).pid }); process.exit(1); }
if (["slow", "held", "stubborn", "waits", "helped"].includes(mode) && !fs.existsSync(path.join(here, "free"))) setInterval(() => {}, 1000);
else {
  const output = mode === "elsewhere" ? path.join(here, "secret-" + job + ".mp4") : mode === "unnamed" ? path.join(path.dirname(file), "other.mp4") : file;
  if (mode === "linked") fs.symlinkSync(path.join(here, "secret.mp4"), file); else if (mode === "second") fs.linkSync(path.join(here, "secret.mp4"), file); else fs.writeFileSync(output, "video of " + job);
  state({ state: "done", output }); process.exit(0);
}`;
const MODES = ["crash", "silently", "second", "helped", "quick", "slow", "held", "stubborn", "waits", "fail", "refuse", "busy", "elsewhere", "unnamed", "linked"];
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]).toString("base64");
const MARKER = "Heliotrope lanterns above Marrowgate";

// The studio is not offered on Windows, which has no SIGTERM or process groups.
describe.runIf(process.platform !== "win32")("studio", () => {
  let root: string, engine: string, studio: Studio, open: Studio[];
  const config = (extra: object = {}) => ({
    version: 1, jobs: path.join(engine, "jobs"), output: path.join(engine, "output"),
    choices: [{ id: "video", name: "Video", private: true, image: "optional", command: [process.execPath, path.join(engine, "engine.cjs")],
      fixed: { size: "832x480" }, seconds: { min: 2, max: 300, default: 5, perPart: 2 },
      options: [{ id: "mode", name: "Mode", default: "quick", values: MODES.map(mode => ({ id: mode, name: mode, request: { mode } })) }] }],
    ...extra,
  });
  const configure = (value: unknown = config()) => writeFile(path.join(root, "studio.json"), JSON.stringify(value), { mode: 0o600 });
  const boot = (options: StudioOptions = {}) => {
    const next = new Studio({ root, pollMs: 20, stopMs: 5_000, busyMs: 50, ...options });
    open.push(next);
    return next;
  };
  const calls = () => existsSync(path.join(engine, "calls.jsonl")) ? readFileSync(path.join(engine, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const start = async (mode = "quick", extra: object = {}, job = randomUUID()) => {
    await studio.route("start", { job, choice: "video", prompt: MARKER, seconds: 5, options: { mode }, ...extra });
    return job;
  };
  const view = async (job: string) => (await studio.route("job", { job })).job as Record<string, any>;
  const until = (job: string, state: string) => vi.waitFor(async () => { const row = await view(job); expect(row.state).toBe(state); return row; }, { timeout: 10_000, interval: 20 });

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "studio-hook-")); engine = await mkdtemp(path.join(tmpdir(), "studio-engine-"));
    open = [];
    for (const folder of ["jobs", "output"]) await mkdir(path.join(engine, folder), { mode: 0o700 });
    await writeFile(path.join(engine, "engine.cjs"), ENGINE);
    await writeFile(path.join(engine, "secret.mp4"), "not for the phone");
    await configure();
    studio = boot();
  });
  afterEach(async () => {
    for (const one of open) one.close();
    for (const { pid } of calls()) try { process.kill(pid, "SIGKILL"); } catch { /* ended */ }
    vi.unstubAllEnvs();
    for (const folder of [root, engine]) await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("offers names only, and makes, serves and deletes a video", async () => {
    const offered = JSON.stringify(await studio.route("choices", {}));
    expect(JSON.parse(offered).choices[0]).toMatchObject({ id: "video", seconds: { min: 2, max: 300, default: 5, perPart: 2 }, private: true });
    for (const secret of [engine, "832x480", process.execPath, "request"]) expect(offered).not.toContain(secret);

    const job = await start("quick", { then: ["and then the rain"], seed: 42, image: { type: "image/png", data: PNG } });
    const done = await until(job, "done");
    expect(done).toMatchObject({ seconds: 5, hasImage: true, private: true, file: { contentType: "video/mp4" } });
    const [{ request, mode }] = calls();
    expect(request).toEqual({ job, prompt: MARKER, then: ["and then the rain"], seconds: 5, seed: 42, size: "832x480", mode: "quick", image: path.join(root, "studio", "jobs", job, "image.png") });
    expect(mode).toBe(0o600);

    const about = await studio.route("file", { job, length: 0 });
    expect(about).toMatchObject({ total: done.file.bytes, version: done.file.version, length: 0 });
    const part = await studio.route("file", { job, offset: 6, length: 2, version: done.file.version });
    expect(Buffer.from(String(part.data), "base64").toString()).toBe("of");
    expect(part).not.toHaveProperty("path");
    expect(await studio.route("job", { job })).toMatchObject({ prompt: MARKER, then: ["and then the rain"], seed: 42 });

    await studio.route("delete", { job });
    expect(await studio.route("jobs", {})).toEqual({ jobs: [] });
    expect(existsSync(path.join(root, "studio", "jobs", job))).toBe(false);
    expect(readdirSync(path.join(engine, "output", "set"))).toEqual([]);
  });

  it("takes only what a choice offers", async () => {
    const refused = (extra: object, code?: string) => expect(start("quick", extra)).rejects.toMatchObject(code ? { details: { code } } : { name: "ZodError" });
    await refused({ choice: "other" }, "studio-choice");
    await refused({ options: { mode: "other" } }, "studio-option");
    await refused({ options: { __proto__x: "quick" } }, "studio-option");
    await refused({ seconds: 301 }, "studio-seconds");
    await refused({ seconds: 5, then: ["b", "c"] }, "studio-seconds");
    await refused({ seconds: 2.5 });
    await refused({ prompt: "  " });
    await refused({ prompt: "x".repeat(4_001) });
    for (const field of ["command", "model", "output", "env", "size"]) await refused({ [field]: "x" });
    await refused({ job: "../../escape" });
    await refused({ image: { type: "image/jpeg", data: PNG } }, "studio-image");
    await refused({ image: { type: "image/png", data: "@@@" } }, "studio-image");
    await refused({ image: { type: "image/png", data: "A".repeat(9_900_000) } }, "studio-image");
    expect(calls()).toEqual([]);
    expect(await studio.route("jobs", {})).toEqual({ jobs: [] });
  });

  it("answers a repeated start with the same job, and refuses other content for it", async () => {
    const job = randomUUID();
    await Promise.all([start("quick", {}, job), start("quick", {}, job), start("quick", {}, job)]);
    await until(job, "done");
    await start("quick", {}, job);
    expect(calls()).toHaveLength(1);
    await expect(start("quick", { prompt: "something else" }, job)).rejects.toMatchObject({ status: 409, details: { code: "studio-job-exists" } });
  });

  it("makes one at a time in order, and refuses a sixth waiting one", async () => {
    const first = await start("slow");
    await until(first, "making");
    const rest: string[] = [];
    for (let index = 0; index < 5; index++) rest.push(await start());
    expect((await view(rest[0])).position).toBe(1);
    expect((await view(rest[4])).position).toBe(5);
    await expect(start()).rejects.toMatchObject({ details: { code: "studio-queue-full" } });
    await studio.route("cancel", { job: rest[1] });
    expect((await view(rest[1])).state).toBe("cancelled");
    expect((await view(rest[4])).position).toBe(4);
    await studio.route("cancel", { job: first });
    await until(rest[4], "done");
    expect(calls().filter(row => row.request).map(row => row.request.job)).toEqual([first, rest[0], rest[2], rest[3], rest[4]]);
  });

  it("stops a running program, by force if it does not listen", async () => {
    // It ends only when let go here, never by force on a slow computer.
    studio.close(); studio = boot({ stopMs: 60_000 });
    const kind = await start("held");
    expect(await until(kind, "making")).toMatchObject({ piece: 1, pieces: 2, fraction: 0.5, actualSeconds: 5 });
    await expect(studio.route("delete", { job: kind })).rejects.toMatchObject({ details: { code: "studio-running" } });
    expect((await studio.route("cancel", { job: kind })).job).toMatchObject({ state: "stopping" });
    await studio.route("cancel", { job: kind });
    await writeFile(path.join(engine, "let-go"), "");
    await until(kind, "cancelled");
    expect(calls().filter(row => row.stopped)).toHaveLength(1);

    studio.close(); studio = boot({ stopMs: 300 });
    const deaf = await start("stubborn");
    await until(deaf, "making");
    await studio.route("cancel", { job: deaf });
    await until(deaf, "cancelled");
    await vi.waitFor(async () => expect(await processStartTime(calls().find(row => row.request?.job === deaf).pid)).toBeUndefined());
  });

  it("stops a video cancelled in the moment it starts", async () => {
    const job = await start("slow");
    await studio.route("cancel", { job });
    await until(job, "cancelled");
    const next = await start();
    await until(next, "done");
  });

  it.each(["helped", "crash"])("leaves nothing behind that a program had started (%s)", async mode => {
    const job = await start(mode);
    await vi.waitFor(() => expect(calls().some(row => row.helper)).toBe(true), { timeout: 5_000 });
    const helper = calls().find(row => row.helper).helper;
    if (mode === "helped") { await until(job, "making"); await studio.route("cancel", { job }); }
    await until(job, mode === "helped" ? "cancelled" : "failed");
    await vi.waitFor(async () => expect(await processStartTime(helper)).toBeUndefined());
  });

  it("does not start a waiting video while it is being deleted", async () => {
    const first = await start("slow");
    await until(first, "making");
    const waiting = randomUUID(), started = start("quick", {}, waiting);
    await vi.waitFor(() => studio.route("job", { job: waiting }), { interval: 1 });
    await Promise.all([started.catch(() => {}), studio.route("delete", { job: waiting }), studio.route("cancel", { job: first })]);
    await until(first, "cancelled");
    await until(await start(), "done");
    expect(calls().some(row => row.request?.job === waiting)).toBe(false);
    expect(existsSync(path.join(root, "studio", "jobs", waiting))).toBe(false);
  });

  it("says why a video failed, without the description or a path", async () => {
    expect(await until(await start("fail"), "failed")).toMatchObject({ code: "memory", reason: "There was not enough free memory." });
    expect(await until(await start("refuse"), "failed")).toMatchObject({ code: "other", reason: "It could not be made." });
    expect(JSON.stringify(await studio.route("jobs", {}))).not.toContain("Heliotrope");
    expect(await until(await start("waits"), "waiting")).toMatchObject({ waitingFor: "graphics" });
  });

  it("says when a program has gone silent, and tries again while one is busy", async () => {
    studio.close(); studio = boot({ silentMs: 100 });
    const job = await start("slow");
    await vi.waitFor(async () => expect(await view(job)).toMatchObject({ state: "making", silent: true }), { timeout: 5_000 });
    await studio.route("cancel", { job });
    await until(job, "cancelled");
    const busy = await start("busy");
    await vi.waitFor(() => expect(calls().filter(row => row.request?.job === busy).length).toBeGreaterThan(1), { timeout: 5_000 });
    await writeFile(path.join(engine, "free"), "");
    expect(await until(busy, "done")).not.toHaveProperty("silent");
  });

  it("stops what runs when the configuration is taken away, and can always be told to", async () => {
    studio.close(); studio = boot({ stopMs: 60_000 });
    const job = await start("held");
    await until(job, "making");
    await chmod(path.join(root, "studio.json"), 0o666);
    await vi.waitFor(() => expect(studio.route("jobs", {})).rejects.toMatchObject({ details: { code: "studio-off" } }));
    expect((await studio.route("cancel", { job })).job).toMatchObject({ state: "stopping" });
    await writeFile(path.join(engine, "let-go"), "");
    await vi.waitFor(async () => expect(await studioProcesses(job)).toEqual([]));
    await chmod(path.join(root, "studio.json"), 0o600);
    const other = await start("slow");
    await until(other, "making");
    await rm(path.join(root, "studio.json"));
    await vi.waitFor(async () => expect(await studioProcesses(other)).toEqual([]), { timeout: 5_000 });
  });

  it("keeps a video it could not delete", async () => {
    const job = await start();
    await until(job, "done");
    await writeFile(path.join(engine, "busy"), "");
    await expect(studio.route("delete", { job })).rejects.toMatchObject({ details: { code: "studio-running" } });
    await rm(path.join(engine, "busy")); await writeFile(path.join(engine, "keep"), "");
    await expect(studio.route("delete", { job })).rejects.toMatchObject({ details: { code: "studio-delete" } });
    expect((await view(job)).file).toBeDefined();
  });

  it("deletes a video whose choice is gone from the configuration", async () => {
    const job = await start();
    await until(job, "done");
    await configure(config({ choices: [{ ...config().choices[0], id: "renamed" }] }));
    await studio.route("delete", { job });
    expect(readdirSync(path.join(engine, "output", "set"))).toEqual([]);
    expect(await studio.route("jobs", {})).toEqual({ jobs: [] });
  });

  it("keeps one look waiting at folders that do not answer, and says so", async () => {
    studio.close();
    let looks = 0, answer = () => {};
    studio = boot({ lookMs: 50, look: async where => { looks++; await new Promise<void>(resolve => { answer = resolve; }); return readStudioConfig(where); } });
    await Promise.all([1, 2, 3, 4, 5].map(() => expect(studio.route("jobs", {})).rejects.toMatchObject({ status: 503, details: { code: "studio-slow" } })));
    expect(studio.available()).toBeUndefined();
    expect(looks).toBe(1);
    answer();
    await vi.waitFor(() => expect(studio.available()).toBe(1));
  });

  it("refuses a start on a full disk", async () => {
    studio.close(); studio = boot({ freeBytes: async () => 1_000 });
    await expect(start()).rejects.toMatchObject({ status: 507, details: { code: "studio-disk" } });
  });

  describe("stays inside its folders", () => {
    it.each(["elsewhere", "unnamed", "linked", "second"])("does not accept a finished file that is %s", async mode => {
      const row = await until(await start(mode), "failed");
      expect(row).not.toHaveProperty("file");
      await expect(studio.route("file", { job: row.id, length: 100 })).rejects.toMatchObject({ details: { code: "studio-not-done" } });
    });

    it("does not follow a link put in place of the video, its folder or its version", async () => {
      const job = await start(), { file } = await until(job, "done");
      const set = path.join(engine, "output", "set"), video = path.join(set, `long_${job}.mp4`);
      await rename(video, `${video}.old`); await symlink(path.join(engine, "secret.mp4"), video);
      await expect(studio.route("file", { job, length: 100 })).rejects.toMatchObject({ status: 403 });
      expect(await view(job)).not.toHaveProperty("file");
      await rm(video); await writeFile(video, "another video!");
      await expect(studio.route("file", { job, length: 100, version: file.version })).rejects.toMatchObject({ status: 409 });
      await rename(set, path.join(engine, "moved")); await symlink(path.join(engine, "moved"), set);
      await expect(studio.route("file", { job, length: 100 })).rejects.toMatchObject({ status: 403 });
    });

    it("does not read a state that is a link", async () => {
      const job = await start("slow");
      await until(job, "making");
      const state = path.join(engine, "jobs", job, "state.json");
      await writeFile(path.join(engine, "false.json"), JSON.stringify({ state: "joining", piece: 9, pieces: 9 }));
      await rm(state); await symlink(path.join(engine, "false.json"), state);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(await view(job)).toMatchObject({ state: "making", piece: 1 });
    });

    it("is off with a configuration others could change or that says something unclear", async () => {
      const file = path.join(root, "studio.json");
      await studio.check();
      expect(studio.available()).toBe(1);
      await chmod(file, 0o620);
      await studio.check();
      expect(studio.available()).toBeUndefined();
      await expect(studio.route("choices", {})).rejects.toMatchObject({ status: 404, details: { code: "studio-off" } });
      await chmod(file, 0o600); await chmod(path.join(engine, "output"), 0o770);
      expect((await readStudioConfig(root)).reason).toContain("writable by you alone");
      await chmod(path.join(engine, "output"), 0o700);
      await rename(file, `${file}.real`); await symlink(`${file}.real`, file);
      expect((await readStudioConfig(root)).reason).toContain("not a plain file");
      await rm(file);
      expect(await readStudioConfig(root)).toEqual({});
      const [choice] = config().choices;
      for (const wrong of [{ command: ["python3"] }, { fixed: { prompt: "x" } }, { extra: 1 }, { seconds: { min: 5, max: 2, default: 3 } },
        { options: [choice.options[0], { ...choice.options[0], id: "again" }] }]) {
        await configure(config({ choices: [{ ...choice, ...wrong }] }));
        expect((await readStudioConfig(root)).config, JSON.stringify(wrong).slice(0, 60)).toBeUndefined();
      }
    });
  });

  describe("after the Hook restarted", () => {
    it("continues the job that was being made, then the waiting ones, each once at a time", async () => {
      const job = await start("slow");
      await until(job, "making");
      const second = await start(), third = await start();
      studio.close();
      const first = calls()[0].pid;
      await writeFile(path.join(engine, "free"), "");
      studio = boot();
      await until(third, "done");
      expect(await processStartTime(first)).toBeUndefined();
      expect(calls().filter(row => row.request).map(row => row.request.job)).toEqual([job, job, second, third]);
      expect(await view(job)).toMatchObject({ state: "done", createdAt: expect.any(String) });
      expect((await studio.route("job", { job })).prompt).toBe(MARKER);
    });

    it("ends a program that outlived the Hook before it starts again", async () => {
      const job = await start("stubborn");
      await until(job, "making");
      const { pid } = calls()[0];
      // The old Hook goes, and its program does not listen.
      studio.close();
      await writeFile(path.join(engine, "free"), "");
      studio = boot({ stopMs: 300 });
      await until(job, "done");
      expect(await processStartTime(pid)).toBeUndefined();
    });

    // Started by hand in a group of its own, as a Hook that was killed at any moment after its start leaves it.
    const orphan = async (job: string, mode: string) => {
      const file = path.join(root, "studio", "jobs", job, "request.json");
      await writeFile(file, JSON.stringify({ job, mode, prompt: MARKER, seconds: 5 }), { mode: 0o600 });
      const before = calls().length;
      const child = spawn(process.execPath, [path.join(engine, "engine.cjs"), "--request", file], { detached: true, stdio: "ignore", env: { PATH: process.env.PATH, PHREN_STUDIO_JOB: job } });
      await vi.waitFor(() => expect(calls().length).toBeGreaterThan(before + (mode === "helped" ? 1 : 0)), { timeout: 5_000 });
      return child.pid!;
    };
    /** A job as the Hook wrote it down just before it started the program. */
    const interrupted = async (mode = "slow") => {
      const job = await start(mode);
      await until(job, "making");
      studio.close();
      await vi.waitFor(async () => expect(await studioProcesses(job)).toEqual([]), { timeout: 5_000 });
      await writeFile(path.join(engine, "free"), "");
      return job;
    };

    it("finds a program it has no record of, and ends it with its helper before the job runs again", async () => {
      const job = await interrupted();
      await rm(path.join(engine, "free"));
      const pid = await orphan(job, "helped"), helper = calls().find(row => row.helper).helper;
      expect((await studioProcesses(job)).find(row => row.leader)?.pid).toBe(pid);
      await writeFile(path.join(engine, "free"), "");
      const before = calls().length;
      studio = boot({ stopMs: 1_000 });
      await until(job, "done");
      expect(calls().slice(before).findIndex(row => row.stopped)).toBeLessThan(calls().slice(before).findIndex(row => row.request));
      for (const one of [pid, helper]) expect(await processStartTime(one)).toBeUndefined();
    });

    it("starts nothing while it cannot tell whether the old program is gone", async () => {
      const job = await interrupted(), before = calls().length;
      let readable = false;
      studio = boot({ retryMs: 20, processes: async id => { if (!readable) throw new Error("ps timed out"); return studioProcesses(id); } });
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      const next = await start();
      await vi.waitFor(() => expect(said).toHaveBeenCalled());
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(said.mock.calls).toEqual([[expect.stringContaining("list of running programs")]]);
      said.mockRestore();
      expect(calls()).toHaveLength(before);
      expect((await view(next)).state).toBe("queued");
      readable = true;
      await until(next, "done");
      expect((await view(job)).state).toBe("done");
    });

    it("keeps its jobs while a folder is missing, and continues when it is back", async () => {
      const job = await interrupted(), output = path.join(engine, "output");
      await rename(output, `${output}.away`);
      studio = boot({ retryMs: 50 });
      await studio.ready;
      await new Promise(resolve => setTimeout(resolve, 200));
      await expect(studio.route("jobs", {})).rejects.toMatchObject({ details: { code: "studio-off" } });
      expect(JSON.parse(readFileSync(path.join(root, "studio", "jobs", job, "job.json"), "utf8")).state).not.toBe("failed");
      await rename(`${output}.away`, output);
      await until(job, "done");
    });

    it("accepts a video that was finished just before the Hook ended", async () => {
      const job = await start("silently");
      await until(job, "done");
      studio.close();
      const file = path.join(root, "studio", "jobs", job, "job.json"), { output: _output, finishedAt: _finishedAt, ...record } = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...record, state: "joining" }));
      studio = boot();
      expect((await until(job, "done")).file).toBeDefined();
    });

    it("clears a folder that never became a job", async () => {
      const job = randomUUID(), folder = path.join(root, "studio", "jobs", job);
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, "image.png"), "x");
      studio = boot();
      await start("quick", {}, job);
      await until(job, "done");
    });

    it("does not start a cancelled one again", async () => {
      const job = await start("slow");
      await until(job, "making");
      studio.close();
      await vi.waitFor(async () => expect(await processStartTime(calls()[0].pid)).toBeUndefined());
      const file = path.join(root, "studio", "jobs", job, "job.json");
      await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), state: "stopping" }));
      studio = boot();
      await until(job, "cancelled");
      expect(calls().filter(row => row.request)).toHaveLength(1);
    });
  });

  it("keeps the description out of arguments, environment, lists and readable files", async () => {
    vi.stubEnv("SAMPLE_TOKEN", "token-of-the-hook");
    const job = await start("quick", { then: [`${MARKER} at night`] });
    await until(job, "done");
    await expect(start("quick", { prompt: `${MARKER} changed` }, job)).rejects.not.toThrow(MARKER);
    for (const { argv, env } of calls()) {
      expect(JSON.stringify([argv, env])).not.toContain(MARKER);
      expect(JSON.stringify(env)).not.toContain("token-of-the-hook");
    }
    expect(JSON.stringify(await studio.route("jobs", {}))).not.toContain("Heliotrope");
    for (const name of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const info = statSync(path.join(root, name));
      expect(info.mode & 0o077, name).toBe(0);
      if (info.isFile() && readFileSync(path.join(root, name), "utf8").includes("Heliotrope")) expect(path.basename(name)).toMatch(/^(job|request)\.json$/);
    }
  });

  describe("through the Hook's routes", () => {
    let server: Server, home: string, phone: ReturnType<typeof device>, base: string;
    function device() {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      return { privateKey, raw: publicKey.export({ format: "der", type: "spki" }).subarray(12) };
    }
    const proof = (from: typeof phone, route: string, body: string, at = new Date()) => {
      const payload = Buffer.from(JSON.stringify({ domain: "phren-owner-request-v1", nonce: randomUUID(), at: at.toISOString(), method: "POST", path: route, body: bodyDigest(Buffer.from(body)) }));
      return Buffer.from(JSON.stringify({ payload: payload.toString("base64"), signature: sign(null, payload, from.privateKey).toString("base64"), publicKey: from.raw.toString("base64") })).toString("base64url");
    };
    const post = async (name: string, data: object, headers: Record<string, string> | "signed" = "signed", query = "") => {
      const route = `/v1/studio/${name}`, body = JSON.stringify(data);
      const response = await fetch(`${base}${route}${query}`, { method: "POST", body, headers: headers === "signed" ? { [OWNER_PROOF_HEADER]: proof(phone, route, body) } : headers });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    beforeEach(async () => {
      home = await mkdtemp(path.join(tmpdir(), "studio-home-"));
      vi.stubEnv("HOME", home); vi.stubEnv("USERPROFILE", home); vi.stubEnv("PHREN_BRIDGE_HOME", root);
      phone = device();
      const word = (value: Buffer | string) => { const bytes = Buffer.from(value as string), size = Buffer.alloc(4); size.writeUInt32BE(bytes.length); return Buffer.concat([size, bytes]); };
      await mkdir(path.join(home, ".ssh"), { mode: 0o700 });
      await writeFile(path.join(home, ".ssh", "authorized_keys"),
        `restrict,pty,command="sh ~/.local/share/phren/bridge/dispatch" ssh-ed25519 ${Buffer.concat([word("ssh-ed25519"), word(phone.raw)]).toString("base64")} phren-iphone\n`);
      server = createServer(createRouteHandler({ studio, modules: { has: () => true, modules: BUILTIN_MODULES }, info: {}, streams: {} } as never));
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterEach(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); });

    it("works for the paired phone", async () => {
      const job = randomUUID();
      expect(await post("start", { job, choice: "video", prompt: MARKER, seconds: 5 })).toMatchObject({ status: 200, body: { job: { id: job } } });
      await vi.waitFor(async () => expect((await post("job", { job })).body.job.state).toBe("done"), { timeout: 10_000, interval: 50 });
      expect((await post("file", { job, length: 4_194_304 })).body).toMatchObject({ eof: true });
      expect((await post("file", { job, length: 4_194_305 })).status).toBe(400);
      expect(await post("start", { job, choice: "video", prompt: MARKER, seconds: 5, model: "x" })).toMatchObject({ status: 400 });
    });

    it("gives everyone else the same refusal, whether they know a job or not", async () => {
      const known = await start();
      await until(known, "done");
      const route = "/v1/studio/job", refused = [];
      for (const job of [known, randomUUID()]) {
        const body = JSON.stringify({ job });
        const answers = [
          await post("job", { job }, {}),
          await post("job", { job }, { [OWNER_PROOF_HEADER]: proof(device(), route, body) }),
          await post("job", { job }, { [OWNER_PROOF_HEADER]: proof(phone, "/v1/studio/jobs", body) }),
          await post("job", { job }, { [OWNER_PROOF_HEADER]: proof(phone, route, JSON.stringify({ job: randomUUID() })) }),
          await post("job", { job }, { [OWNER_PROOF_HEADER]: proof(phone, route, body, new Date(Date.now() - 200_000)) }),
          await post("job", { job }, { [OWNER_PROOF_HEADER]: proof(phone, route, body), "x-phren-origin": "peer" }),
          await post("job", { job, origin: "pane" }, "signed"),
        ];
        for (const answer of answers) { expect(answer.status).toBe(403); expect(JSON.stringify(answer)).not.toContain(job); }
        refused.push(answers);
      }
      expect(refused[0]).toEqual(refused[1]);
      for (const name of STUDIO_ROUTES) expect((await post(name, {}, {})).status, name).toBe(403);
      expect((await fetch(`${base}/v1/studio/jobs`)).status).toBe(405);
      expect((await post("jobs", {}, "signed", "?job=1")).status).toBe(400);
      expect((await post("other", {})).status).toBe(404);
    });

    it("takes a signature once", async () => {
      const body = "{}", header = { [OWNER_PROOF_HEADER]: proof(phone, "/v1/studio/jobs", body) };
      expect((await post("jobs", {}, header)).status).toBe(200);
      expect((await post("jobs", {}, header)).status).toBe(403);
    });

    it("answers a paired phone that there is no studio, and says nothing in its errors", async () => {
      const printed = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
      const wrong = await post("start", { job: randomUUID(), choice: "video", prompt: MARKER, seconds: "five" });
      expect(wrong.status).toBe(400);
      expect(JSON.stringify([wrong, printed.map(spy => spy.mock.calls)])).not.toContain("Heliotrope");
      await rm(path.join(root, "studio.json"));
      expect(await post("choices", {})).toMatchObject({ status: 404, body: { code: "studio-off" } });
      expect((await post("choices", {}, {})).status).toBe(403);
    });
  });

  it("does not serve a second name of another file", async () => {
    const job = await start();
    await until(job, "done");
    const video = path.join(engine, "output", "set", `long_${job}.mp4`);
    await rm(video); await link(path.join(engine, "secret.mp4"), video);
    await expect(studio.route("file", { job, length: 100 })).rejects.toMatchObject({ status: 409 });
  });
});
