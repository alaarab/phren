import { spawn as spawnChild, type ChildProcess } from "node:child_process";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { homeDir } from "../home-paths.js";
import type { ViewerClient } from "./browser-owner.js";
import { FrameReader } from "./frame-reader.js";
import { helperFile, verifiedHelper } from "./native-helpers.js";
import { readOwnerPhones } from "./owner-proof.js";
import { atomicInPrivateDir, BridgeError, bridgeRoot, type Json } from "./protocol.js";
import { screenSupported, screenWords } from "./screen-platform.js";
import { activeScreenPolicy, phoneMark, SCREEN_PROTECTION, type ScreenPhone, type ScreenPolicy } from "./screen-policy.js";

/**
 * The whole screen of this computer, live on the owner's phone, view only:
 * `POST /v1/screen/status` and `WS /v1/screen/view/<display>`. Both need the
 * phone's signature from the first request (owner-proof.ts), and the monitor
 * and "view" are in the signed path. Nothing here can move a mouse or press a
 * key. `screenview` (native/screenview.swift, on Linux screenview-linux.py) shows the sign and takes the
 * picture in one process, so neither lives without the other. Pictures pass
 * through memory to the one viewer and are written nowhere.
 */
export const SCREEN_IDLE_MS = 600_000;
export const SCREEN_IDLE_WARNING_MS = 30_000;
/** How long nobody can start again after Stop at the computer. */
export const SCREEN_STOP_MS = 300_000;
/** From the start of the helper to the first picture on its way to the phone. */
export const SCREEN_FIRST_PICTURE_MS = 15_000;
export const SCREEN_PULL_MS = 10_000;
export const SCREEN_ACK_MS = 15_000;
export const SCREEN_CHECK_MS = 500;
const PING_MS = 15_000, MISSED_PINGS = 2;
const STATUS_TTL_MS = 2_000, PROBE_MS = 10_000, HELPER_WAIT_MS = 1_500, HELPER_RETRY_MS = 60_000;
const TERM_AFTER_MS = 250, KILL_AFTER_MS = 2_000;

export const SCREEN_MAX_MESSAGE = 262_144;
const MAX_CONTROL_BYTES = 256, HEADER_BYTES = 24, OPEN = 1;
/** Longest side and pictures per second; `screenview` holds the bit rates. */
export const SCREEN_TIERS = [{ size: 640, fps: 4 }, { size: 960, fps: 8 }, { size: 1280, fps: 10 }, { size: 1920, fps: 12 }] as const;
const MAX_TIER = SCREEN_TIERS.length - 1;

/** What the owner does at the computer, with the helper's real place there. */
export function screenPermissionFix(platform: NodeJS.Platform = process.platform): string {
  if (platform === "linux") return "This desktop gives no pictures of its screen. Allow it in Hyprland's permissions.";
  return `In System Settings, open Privacy & Security, then Screen & System Audio Recording. Press +, then Shift-Command-G, enter ${homeRelative(helperFile("screenview"))} and switch it on.`;
}
/** The Go to Folder window knows ~, and the account's name stays off the phone. */
function homeRelative(file: string): string {
  const home = homeDir() + path.sep;
  return file.startsWith(home) ? `~/${file.slice(home.length)}` : file;
}

export type ScreenState = "unsupported" | "off" | "phone-not-allowed" | "stopped" | "helper-missing" | "preparing" | "locked" | "permission-missing" | "no-display" | "busy" | "ready";
export type ScreenEnd = Exclude<ScreenState, "ready"> | "sign-closed" | "bad-control" | "log-failed" | "slow-link" | "idle" | "display-gone" | "capture-failed" | "shutdown";
const CLOSE_CODES: Partial<Record<ScreenEnd, number>> = { busy: 1013, "slow-link": 1013, idle: 1000, "display-gone": 4404, "capture-failed": 1011, shutdown: 1001 };

export interface ScreenDisplay { id: string; name: string; width: number; height: number; main: boolean }
export interface ScreenStatus {
  version: 1; state: ScreenState; modes: ["view"]; displays: ScreenDisplay[]; retryAt: number | null; fix: string | null;
  protection: typeof SCREEN_PROTECTION; idleMinutes: number;
}

const probeSchema = z.object({
  screenRecording: z.boolean(), locked: z.boolean(),
  displays: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/), name: z.string(), width: z.number().int().positive(), height: z.number().int().positive(), main: z.boolean() })),
});
export type ScreenProbe = z.infer<typeof probeSchema>;

interface ScreenDeps {
  supported: () => boolean;
  policy: () => Promise<ScreenPolicy | undefined>;
  /** The phones that count as the owner's now: unpairing one ends its view too, and a new one waits for its yes. */
  paired: () => Promise<Set<string>>;
  helper: () => Promise<string>;
  probe: (binary: string) => Promise<ScreenProbe>;
  spawn: (binary: string, display: string, phoneName: string) => ChildProcess;
  now: () => number;
}

function probeHelper(binary: string): Promise<ScreenProbe> {
  return new Promise((resolve, reject) => {
    const child = spawnChild(binary, ["status"], { stdio: ["ignore", "pipe", "ignore"] });
    let said = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), PROBE_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { if (said.length < 65_536) said += chunk; });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", () => { clearTimeout(timer); try { resolve(probeSchema.parse(JSON.parse(said))); } catch (error) { reject(error); } });
  });
}

const defaultDeps: ScreenDeps = {
  supported: () => screenSupported(),
  policy: () => activeScreenPolicy(),
  // A list that cannot be read lets nobody look.
  paired: async () => new Set((await readOwnerPhones().catch(() => [])).map(phone => phone.key)),
  helper: () => verifiedHelper("screenview"),
  probe: probeHelper,
  // Every user of the computer can list a program's arguments; its environment only programs of this user and root can read.
  spawn: (binary, display, phoneName) => spawnChild(binary, ["view", display], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, PHREN_SCREEN_PHONE: phoneName } }),
  now: () => Date.now(),
};
let deps = defaultDeps;
/** Replaces part of the seam to the computer (tests need no Mac); answers a restore. */
export function setScreenDeps(replacement: Partial<ScreenDeps>): () => void {
  const previous = deps;
  deps = { ...deps, ...replacement };
  return () => { deps = previous; };
}

const folder = () => path.join(bridgeRoot(), "screen");
const stoppedFile = () => path.join(folder(), "stopped.json");

let stoppedUntil = 0;
/** Until when nobody may start; also kept on disk, so a new Hook knows it. */
async function blockedUntil(): Promise<number | undefined> {
  const now = deps.now();
  const saved = await readFile(stoppedFile(), "utf8").then(text => Number((JSON.parse(text) as { until?: unknown }).until)).catch(() => 0);
  // A clock that was set back must not block for longer than Stop does.
  const until = Math.max(stoppedUntil, saved > now + SCREEN_STOP_MS ? 0 : saved || 0);
  return until > now ? until : undefined;
}
function block(): void {
  stoppedUntil = deps.now() + SCREEN_STOP_MS;
  void atomicInPrivateDir(stoppedFile(), { until: stoppedUntil }, 0o600).catch(() => undefined);
}

let helperFailedAt = 0;
/** The helper's file, or why there is none yet. Building it takes minutes, so a phone never waits for that. */
async function helperNow(): Promise<{ binary: string } | "preparing" | "helper-missing"> {
  if (deps.now() - helperFailedAt < HELPER_RETRY_MS) return "helper-missing";
  let timer: NodeJS.Timeout | undefined;
  const built = deps.helper().then(binary => ({ binary }), () => { helperFailedAt = deps.now(); return "helper-missing" as const; });
  const answer = await Promise.race([built, new Promise<"preparing">(resolve => { timer = setTimeout(() => resolve("preparing"), HELPER_WAIT_MS); })]);
  clearTimeout(timer);
  return answer;
}

/** Whether this phone may look at all, before anything about the computer is found out. */
async function admitted(key: string): Promise<{ phone: ScreenPhone } | "unsupported" | "off" | "phone-not-allowed"> {
  if (!deps.supported()) return "unsupported";
  const policy = await deps.policy();
  if (!policy) return "off";
  const phone = policy.phones.find(row => row.key === key);
  return phone && (await deps.paired()).has(key) ? { phone } : "phone-not-allowed";
}

let probed: { until: number; answer: Promise<ScreenProbe> } | undefined;
function probe(binary: string): Promise<ScreenProbe> {
  if (!probed || probed.until <= deps.now()) {
    const entry = { until: deps.now() + STATUS_TTL_MS, answer: deps.probe(binary) };
    entry.answer.catch(() => { entry.until = 0; });
    probed = entry;
  }
  return probed.answer;
}

const FIXES: Partial<Record<ScreenState, string>> = { off: "phren screen on", "phone-not-allowed": "phren screen on",
  "helper-missing": screenWords().tools };

/** What the phone shows before the picture. Never asks macOS for anything. */
export async function screenStatus(key: string): Promise<ScreenStatus> {
  const answer = (state: ScreenState, more: Partial<ScreenStatus> = {}): ScreenStatus => ({ version: 1, state, modes: ["view"], displays: [], retryAt: null,
    fix: state === "permission-missing" ? screenPermissionFix() : FIXES[state] ?? null, protection: SCREEN_PROTECTION, idleMinutes: SCREEN_IDLE_MS / 60_000, ...more });
  const admission = await admitted(key);
  if (typeof admission === "string") return answer(admission);
  const until = await blockedUntil();
  if (until) return answer("stopped", { retryAt: until });
  const helper = await helperNow();
  if (typeof helper === "string") return answer(helper);
  let found: ScreenProbe;
  try { found = await probe(helper.binary); } catch { throw new BridgeError(503, "The screen helper did not answer.", { code: "screen-helper" }); }
  if (found.locked) return answer("locked");
  if (!found.screenRecording) return answer("permission-missing");
  const displays = found.displays.slice(0, 16).map(row => ({ ...row, name: row.name.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 80) || `Display ${row.id}` }))
    .sort((a, b) => Number(b.main) - Number(a.main));
  if (!displays.length) return answer("no-display");
  return answer(current && !current.ended ? "busy" : "ready", { displays });
}

export function screenOwnerOnly(owner: boolean): void {
  if (!owner) throw new BridgeError(403, "Only the owner's phone can view this screen.", { code: "screen-owner-only" });
}

/** `POST /v1/screen/status`, once the caller has checked who signed. */
export async function screenRoute(key: string | undefined, data: Json): Promise<ScreenStatus> {
  // The proof answers no key only for a route it does not know, which must never open this one.
  if (!key) throw new BridgeError(403, "This needs the phone's signature.", { code: "owner-proof-required" });
  if (Object.keys(data).length) throw new BridgeError(400, "This route takes an empty object.", { code: "screen-bad-request" });
  return screenStatus(key);
}

const VIEW_PATH = /^\/v1\/screen\/view\/([A-Za-z0-9_-]{1,32})$/;
/** The monitor in a view path; undefined for any other path. */
export function screenViewDisplay(pathname: string): string | undefined { return VIEW_PATH.exec(pathname)?.[1]; }

/** When, which phone, view: nothing else is ever written. */
async function log(event: "start" | "end", phone: ScreenPhone): Promise<void> {
  await mkdir(folder(), { recursive: true, mode: 0o700 });
  await appendFile(path.join(folder(), "log.jsonl"), JSON.stringify({ at: new Date(deps.now()).toISOString(), event, mode: "view", phone: phone.name, key: phoneMark(phone.key) }) + "\n", { mode: 0o600 });
}

interface Picture { sync: boolean; width: number; height: number; micros: bigint }
/** One record of `screenview`, checked before it goes to the phone. */
export function readPicture(body: Buffer, maxSide: number): Picture {
  const bad = (): never => { throw new Error("bad picture"); };
  if (body.length < HEADER_BYTES + 5 || body.length > SCREEN_MAX_MESSAGE || body.toString("latin1", 0, 4) !== "SCV1" || body[4] > 1) bad();
  const sync = body[4] === 1, width = body.readUInt16BE(6), height = body.readUInt16BE(8);
  if (body[5] !== (sync ? 2 : 0) || body.readUInt16BE(10) !== 0 || body.readUInt32BE(12) !== 0) bad();
  if (width < 2 || height < 2 || width % 2 || height % 2 || Math.max(width, height) > maxSide) bad();
  let at = HEADER_BYTES;
  for (const type of sync ? [7, 8] : []) {
    if (at + 2 > body.length) bad();
    const length = body.readUInt16BE(at); at += 2;
    if (!length || at + length > body.length || (body[at] & 0x1f) !== type) bad();
    at += length;
  }
  if (at >= body.length) bad();
  while (at < body.length) {
    if (at + 4 > body.length) bad();
    const length = body.readUInt32BE(at); at += 4;
    if (!length || at + length > body.length) bad();
    at += length;
  }
  return { sync, width, height, micros: body.readBigUInt64BE(16) };
}

const EXITS: Record<number, ScreenEnd> = { 3: "permission-missing", 5: "display-gone", 6: "off", 9: "sign-closed", 10: "stopped", 11: "locked" };
/** Somebody at the computer ended the sign's process; a crash is none of these. */
const ENDED_BY_HAND = new Set<NodeJS.Signals>(["SIGTERM", "SIGKILL", "SIGINT", "SIGQUIT", "SIGHUP"]);

/** The one that watches, and every socket that is open or still asking. */
let current: ScreenView | undefined;
const views = new Set<ScreenView>();
let shuttingDown = false;

/** Hook shutdown. No view starts after it. */
export function closeScreenViews(): void { shuttingDown = true; for (const view of views) view.end("shutdown"); }

/** Test seam: forget the viewer, the block and what was found out. */
export function resetScreenViews(): void {
  for (const view of views) view.end("shutdown");
  views.clear(); current = undefined; shuttingDown = false; stoppedUntil = 0; helperFailedAt = 0; probed = undefined; announceAfter = 0;
}

process.once("exit", () => { current?.kill(); });

/**
 * One viewer. The helper answers one PULL at a time, the next PULL waits for
 * the phone's ack, and every way out goes through `end`.
 */
class ScreenView {
  ended = false;
  /** Settles when the helper is gone, so two never run side by side. */
  readonly gone: Promise<void>;
  private left!: () => void;
  private child?: ChildProcess;
  private phone?: ScreenPhone;
  /** The line in the log that somebody watches; the one about the end waits for it. */
  private entry?: Promise<void>;
  private timers = new Set<NodeJS.Timeout>();
  private named = new Map<string, NodeJS.Timeout>();
  private readonly reader = new FrameReader(SCREEN_MAX_MESSAGE + 1);

  private ready = false;
  private pulling = false;
  private lastPull = -Infinity;
  private outstanding?: { seq: number; tier: number; at: number };
  private seq = 0;
  private epoch = 0;
  private size?: { width: number; height: number };
  private wantsSync = true;
  private tier = 1;
  private wantedTier = 1;
  private maxTier = MAX_TIER;
  private oversize = 0;
  private lastMicros?: bigint;

  constructor(private readonly client: ViewerClient, private readonly display: string, private readonly key: string) {
    this.gone = new Promise(resolve => { this.left = resolve; });
    client.once("close", () => this.end());
    client.once("error", () => this.end());
    client.on("message", (data, isBinary) => this.control(data, isBinary));
  }

  /** One timer per name; setting it again replaces it. */
  private later(name: string, ms: number, task: () => void): void {
    this.cancel(name);
    if (this.ended) return;
    const timer = setTimeout(() => { this.named.delete(name); task(); }, Math.max(0, Math.ceil(ms)));
    timer.unref();
    this.named.set(name, timer);
  }
  private cancel(name: string): void { clearTimeout(this.named.get(name)); this.named.delete(name); }

  async run(): Promise<void> {
    try {
      if (shuttingDown) { this.end("shutdown"); return; }
      if (!await this.allowed()) return;
      // Changing the monitor: the last helper may still be on its way out.
      if (current?.ended) await current.gone;
      if (this.ended) return;
      if (current) { this.end("busy"); return; }
      current = this;
      void this.gone.then(() => { if (current === this) current = undefined; });
      const helper = await helperNow();
      if (typeof helper === "string") { this.end(helper); return; }
      // Asked again right before the start: finding the helper took time.
      const phone = await this.allowed();
      if (phone) this.start(helper.binary, phone);
    } catch { this.end("capture-failed"); } finally { if (!this.child) this.left(); }
  }
  private async allowed(): Promise<ScreenPhone | undefined> {
    const admission = await admitted(this.key), until = typeof admission === "string" ? undefined : await blockedUntil();
    if (this.ended) return undefined;
    if (typeof admission === "string") { this.end(admission); return undefined; }
    if (until) { this.end("stopped"); return undefined; }
    this.phone = admission.phone;
    return admission.phone;
  }

  private start(binary: string, phone: ScreenPhone): void {
    const child = deps.spawn(binary, this.display, phone.name);
    this.child = child;
    child.once("exit", (code, signal) => { this.exited(code, signal); this.left(); });
    child.once("error", () => { this.end("capture-failed"); if (child.pid === undefined) this.left(); });
    child.stdin?.on("error", () => undefined);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.ended) return;
      try { for (const record of this.reader.push(chunk)) if (!this.ended) this.record(record); } catch { this.end("capture-failed"); }
    });
    this.later("first", SCREEN_FIRST_PICTURE_MS, () => this.end("capture-failed"));
    this.used();
    this.repeat(SCREEN_CHECK_MS, () => void this.recheck());
    let missed = 0;
    this.client.on("pong", () => { missed = 0; });
    this.repeat(PING_MS, () => {
      if (missed++ < MISSED_PINGS) { this.client.ping(); return; }
      this.client.terminate(); this.end();
    });
  }
  private repeat(ms: number, task: () => void): void {
    const timer = setInterval(task, ms); timer.unref();
    this.timers.add(timer);
  }

  private exited(code: number | null, signal: NodeJS.Signals | null): void {
    if (code === 10) block();
    if (this.ended) return;
    const byHand = signal !== null && ENDED_BY_HAND.has(signal);
    if (byHand) block();
    this.end(byHand ? "sign-closed" : EXITS[code ?? -1] ?? "capture-failed");
  }

  /** Switching off at the computer and unpairing the phone reach an open view. */
  private async recheck(): Promise<void> {
    const admission = await admitted(this.key).catch(() => "off" as const);
    if (typeof admission === "string") this.end(admission);
  }

  end(why?: ScreenEnd): void {
    if (this.ended) return;
    this.ended = true;
    for (const timer of this.timers) clearInterval(timer);
    for (const timer of this.named.values()) clearTimeout(timer);
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.stdin?.end("STOP\n");
      const term = setTimeout(() => child.kill("SIGTERM"), TERM_AFTER_MS), kill = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
      child.once("exit", () => { clearTimeout(term); clearTimeout(kill); });
    }
    const phone = this.phone;
    if (this.entry && phone) void this.entry.then(() => log("end", phone)).catch(() => undefined);
    if (why && this.client.readyState === OPEN) try { this.client.close(CLOSE_CODES[why] ?? 1008, why); } catch { /* already gone */ }
  }
  kill(): void { this.child?.kill("SIGKILL"); }

  /** The person touched the view: the end without use moves on. */
  private used(): void {
    this.later("idle", SCREEN_IDLE_MS - SCREEN_IDLE_WARNING_MS, () => {
      this.send({ type: "idle", closesInMs: SCREEN_IDLE_WARNING_MS });
      this.later("idle", SCREEN_IDLE_WARNING_MS, () => this.end("idle"));
    });
  }

  private send(message: Record<string, unknown> | Buffer): void {
    if (this.ended || this.client.readyState !== OPEN) return;
    const binary = Buffer.isBuffer(message);
    this.client.send(binary ? message : JSON.stringify(message), { binary }, error => { if (error) this.end("capture-failed"); });
  }

  private pull(): void {
    if (this.ended || !this.ready || this.pulling || this.outstanding) return;
    // The first picture always comes in the first quality; what the phone chose meanwhile follows it.
    const tier = this.seq ? this.wantedTier : Math.min(this.tier, this.maxTier);
    const wait = this.lastPull + 1000 / SCREEN_TIERS[tier].fps - performance.now();
    if (wait > 0) { this.later("pull", wait, () => this.pull()); return; }
    this.cancel("pull");
    if (this.tier !== tier) { this.tier = tier; this.wantsSync = true; }
    this.pulling = true;
    this.lastPull = performance.now();
    this.later("answer", SCREEN_PULL_MS, () => this.end("capture-failed"));
    this.child?.stdin?.write(`PULL ${this.tier} ${this.wantsSync ? 1 : 0}\n`);
  }

  private record(record: Buffer): void {
    const tag = record[0];
    if (tag === 3 && record.length === 1 && !this.entry && this.phone) {
      // No picture without its line in the log.
      this.entry = log("start", this.phone);
      this.entry.then(() => { this.ready = true; this.pull(); }, () => this.end("log-failed"));
      return;
    }
    if (!this.pulling || ![0, 1, 2, 4].includes(tag) || tag !== 1 && tag !== 4 && record.length !== 1) throw new Error("unexpected record");
    this.pulling = false;
    this.cancel("answer");
    if (tag === 1 || tag === 4) { this.picture(record.subarray(1), tag === 4); return; }
    if (tag === 2) {
      this.wantsSync = true;
      if (this.tier === 0 && ++this.oversize >= 3) { this.end("slow-link"); return; }
      this.maxTier = Math.max(0, Math.min(this.maxTier, this.tier - 1));
      this.wantedTier = Math.min(this.wantedTier, this.maxTier);
    }
    this.pull();
  }

  /** `restarted`: the helper began a new encoder by itself, as after a change of the monitor. */
  private picture(body: Buffer, restarted: boolean): void {
    const picture = readPicture(body, SCREEN_TIERS[this.tier].size);
    const announce = this.wantsSync || restarted || picture.width !== this.size?.width || picture.height !== this.size.height;
    if (announce && !picture.sync || this.lastMicros !== undefined && picture.micros <= this.lastMicros) throw new Error("unexpected picture");
    this.lastMicros = picture.micros;
    if (announce) {
      this.wantsSync = false;
      this.size = { width: picture.width, height: picture.height };
      this.send({ type: "start", version: 1, mode: "view", display: this.display, codec: "h264", epoch: ++this.epoch, ...this.size, tier: this.tier, maxTier: this.maxTier });
    }
    this.oversize = 0;
    const seq = ++this.seq, message = Buffer.from(body);
    message.writeUInt32BE(seq, 12);
    this.outstanding = { seq, tier: this.tier, at: performance.now() };
    this.later("ack", SCREEN_ACK_MS, () => this.end("slow-link"));
    this.send(message);
    this.cancel("first");
  }

  private control(data: Buffer, isBinary: boolean): void {
    if (this.ended) return;
    let message: z.infer<typeof controlSchema>;
    try {
      if (isBinary || data.length > MAX_CONTROL_BYTES) throw new Error("bad control");
      message = controlSchema.parse(JSON.parse(data.toString("utf8")));
    } catch { this.end("bad-control"); return; }
    if (message.type === "use") { if (this.child) this.used(); return; }
    if (message.type === "set") { this.wantedTier = Math.min(message.tier, this.maxTier); this.pull(); return; }
    if (message.seq > this.seq) { this.end("bad-control"); return; }
    const picture = this.outstanding;
    if (picture?.seq !== message.seq) return;
    this.outstanding = undefined;
    this.cancel("ack");
    if (message.type === "ack") this.send({ type: "stats", seq: picture.seq, ackMs: Math.round(performance.now() - picture.at), tier: picture.tier });
    else this.wantsSync = true;
    this.pull();
  }
}

const seqField = z.number().int().min(1).max(4_294_967_295);
/** All a viewer can say. There is no message for a mouse or a key. */
const controlSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ack"), seq: seqField }).strict(),
  z.object({ type: z.literal("keyframe"), seq: seqField }).strict(),
  z.object({ type: z.literal("set"), tier: z.number().int().min(0).max(MAX_TIER) }).strict(),
  z.object({ type: z.literal("use") }).strict(),
]);

/** Called only after the upgrade's signature was checked; `key` is the phone that signed. */
export async function viewScreen(client: ViewerClient, display: string, key: string): Promise<void> {
  const view = new ScreenView(client, display, key);
  views.add(view);
  try { await view.run(); await view.gone; } finally { views.delete(view); }
}

export const ANNOUNCE_RETRY_MS = 300_000;
let announceAfter = 0;
/** Tells the owner's phones each time viewing was switched on at the computer, once it could be sent. */
export async function announceScreenPolicy(notify: (phones: string) => Promise<boolean>): Promise<void> {
  if (!deps.supported()) return;
  const policy = await deps.policy();
  if (!policy) return;
  const file = path.join(folder(), "announced.json");
  const last = await readFile(file, "utf8").then(text => (JSON.parse(text) as { id?: unknown }).id).catch(() => undefined);
  if (last === policy.id || deps.now() < announceAfter) return;
  // One attempt at a time, and the next one not at once.
  announceAfter = deps.now() + ANNOUNCE_RETRY_MS;
  if (await notify(policy.phones.map(phone => phone.name).join(", "))) {
    await atomicInPrivateDir(file, { id: policy.id }, 0o600);
    announceAfter = 0;
  }
}
