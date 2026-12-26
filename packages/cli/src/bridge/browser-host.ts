import { fork, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BridgeError } from "./protocol.js";
import { browserEnv } from "./browser-env.js";
import { checkProfileDir, defaultHeadless, hostEventSchema, profileDir, readBrowserConfig, type BrowserConfig, type HostCommand, type HostEvent, type Viewport } from "./browser-host-protocol.js";

export type HostState = "stopped" | "starting" | "running" | "stopping";
export interface HostStatus {
  state: HostState; profile: string; headless: boolean; pid: number | null;
  startedAt: number | null; lastUsedAt: number | null; idleMinutes: number;
  version: string | null; lastError: string | null; crashes: number; retryAfter: number | null;
}

/** What the host needs of a forked child; tests pass a fake. */
export interface HostChild {
  pid?: number;
  connected: boolean;
  send(message: HostCommand): boolean;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export interface BrowserHostOptions {
  spawn?: () => HostChild;
  config?: () => BrowserConfig;
  now?: () => number;
  startTimeoutMs?: number;
  stopTimeoutMs?: number;
  /** Another profile folder and launch settings than the configured ones (the owner's browser). */
  launch?: () => { profileDir: string; headless: boolean; acceptDownloads: boolean; viewport: Viewport };
  /** False when someone else decides when the browser closes. */
  closeWhenIdle?: boolean;
  /** Called when the browser is gone, for whatever reason. */
  onExit?: () => void;
}

/** Crashes this close together stop restarts until the window passes. */
export const CRASH_WINDOW_MS = 10 * 60_000;
export const MAX_CRASHES = 3;
const REQUEST_TIMEOUT_MS = 60_000;

/** The Hook's entry point, in the bundle or in the tsc output. */
export function hookEntry(): string {
  const here = fileURLToPath(import.meta.url);
  const sibling = path.join(path.dirname(here), "hook-main.js");
  return path.basename(here) === "browser-host.js" && existsSync(sibling) ? sibling : here;
}

/** The session name the host's browser shows under in the phone's browser list. */
export const HOST_SESSION = "phren-browser";

function forkHost(): HostChild {
  // The browser-watching preload makes the host's pages watchable from the phone.
  let watch: Record<string, string> = {};
  try { watch = browserEnv(HOST_SESSION); } catch { /* no preload installed: the browser still works, unwatched */ }
  // Playwright's debug output names what is typed, and the last lines of a failed start are shown.
  const env = { ...process.env, ...watch, DEBUG: "" };
  return fork(hookEntry(), ["browser-host"], { env, stdio: ["ignore", "ignore", "pipe", "ipc"], serialization: "json" }) as ChildProcess & HostChild;
}

/**
 * Launches the persistent profile on first use, closes it when idle, and
 * restarts it after a crash on the next use, with a crash budget so a browser
 * that cannot start does not loop. One host per Hook.
 */
export class BrowserHost {
  private child?: HostChild;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private state: HostState = "stopped";
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private nextId = 1;
  private idleTimer?: NodeJS.Timeout;
  private crashTimes: number[] = [];
  private info: { startedAt: number | null; lastUsedAt: number | null; version: string | null; lastError: string | null; config: BrowserConfig | null } =
    { startedAt: null, lastUsedAt: null, version: null, lastError: null, config: null };
  private readonly spawn: () => HostChild;
  private readonly config: () => BrowserConfig;
  private readonly now: () => number;

  constructor(private readonly options: BrowserHostOptions = {}) {
    this.spawn = options.spawn ?? forkHost;
    this.config = options.config ?? (() => readBrowserConfig());
    this.now = options.now ?? Date.now;
  }

  status(): HostStatus {
    let config = this.info.config;
    if (!config) try { config = this.config(); } catch { config = null; }
    const crashes = this.recentCrashes();
    return {
      state: this.state, profile: config?.profile ?? "default", headless: config?.headless ?? defaultHeadless(),
      pid: this.child?.pid ?? null, startedAt: this.info.startedAt, lastUsedAt: this.info.lastUsedAt,
      idleMinutes: config?.idleMinutes ?? 10, version: this.info.version, lastError: this.info.lastError,
      crashes: crashes.length, retryAfter: crashes.length >= MAX_CRASHES ? crashes[0] + CRASH_WINDOW_MS : null,
    };
  }

  /** Start the browser if it is not running; resolves once it has a page. */
  async start(): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.state === "running") { this.touch(); return; }
    this.starting ??= this.launch().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  /** One operation in the browser, starting it first if needed. */
  async request(op: string, args: unknown = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    await this.start();
    const child = this.child;
    if (!child?.connected) throw new BridgeError(503, "The browser is not running.");
    const id = this.nextId++;
    this.touch();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new BridgeError(504, `The browser did not finish ${op} in time.`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      if (!child.send({ type: "request", id, op, args })) { clearTimeout(timer); this.pending.delete(id); reject(new BridgeError(503, "The browser is not running.")); }
    }).finally(() => this.touch());
  }

  /** Close the browser; the profile keeps its sign-ins for next time. */
  async stop(): Promise<void> {
    if (this.starting) await this.starting.catch(() => {});
    const child = this.child;
    if (!child || this.state === "stopped") return;
    this.stopping ??= new Promise<void>(resolve => {
      this.state = "stopping";
      const kill = setTimeout(() => child.kill("SIGKILL"), this.options.stopTimeoutMs ?? 5_000);
      child.on("exit", () => { clearTimeout(kill); resolve(); });
      if (!child.connected || !child.send({ type: "close" })) child.kill("SIGTERM");
    }).finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  private recentCrashes(): number[] {
    const since = this.now() - CRASH_WINDOW_MS;
    this.crashTimes = this.crashTimes.filter(time => time > since);
    return this.crashTimes;
  }

  private touch(): void {
    this.info.lastUsedAt = this.now();
    clearTimeout(this.idleTimer);
    if (this.options.closeWhenIdle === false) return;
    const minutes = this.info.config?.idleMinutes ?? 10;
    this.idleTimer = setTimeout(() => { if (this.pending.size === 0) void this.stop(); else this.touch(); }, minutes * 60_000);
    this.idleTimer.unref?.();
  }

  private async launch(): Promise<void> {
    const crashes = this.recentCrashes();
    if (crashes.length >= MAX_CRASHES) {
      const minutes = Math.max(1, Math.ceil((crashes[0] + CRASH_WINDOW_MS - this.now()) / 60_000));
      throw new BridgeError(503, `The browser stopped ${crashes.length} times in ${CRASH_WINDOW_MS / 60_000} minutes${this.info.lastError ? ` (${this.info.lastError})` : ""}. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
    }
    let config: BrowserConfig;
    try { config = this.config(); } catch (error) { throw new BridgeError(400, error instanceof Error ? error.message : "Invalid browser config."); }
    const launch = { profileDir: profileDir(config.profile), headless: config.headless ?? defaultHeadless(), ...this.options.launch?.() };
    try { checkProfileDir(launch.profileDir); } catch (error) { throw new BridgeError(400, error instanceof Error ? error.message : "Invalid browser profile."); }
    this.info.config = config;
    this.state = "starting";
    const child = this.spawn();
    this.child = child;
    let stderr = "";
    (child as unknown as ChildProcess).stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return; settled = true; clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(() => { settle(new BridgeError(504, "The browser did not start within a minute.")); child.kill("SIGKILL"); }, this.options.startTimeoutMs ?? 60_000);
      child.on("message", raw => {
        const parsed = hostEventSchema.safeParse(raw);
        if (!parsed.success) return;
        const event: HostEvent = parsed.data;
        if (event.type === "ready") {
          this.state = "running"; this.info.startedAt = this.now(); this.info.version = event.version || null; this.info.lastError = null;
          this.touch(); settle();
        } else if (event.type === "failed") {
          this.info.lastError = event.error; settle(new BridgeError(503, `The browser could not start: ${event.error}`));
        } else if (event.type === "closed") {
          this.info.lastError = event.reason;
        } else if (event.type === "response") {
          const waiter = this.pending.get(event.id);
          if (!waiter) return;
          this.pending.delete(event.id); clearTimeout(waiter.timer);
          if (event.ok) waiter.resolve(event.result); else waiter.reject(new BridgeError(422, event.error));
        }
      });
      child.on("error", error => { this.info.lastError = error.message; settle(new BridgeError(503, `The browser could not start: ${error.message}`)); });
      child.on("exit", (code, signal) => {
        const expected = this.state === "stopping";
        if (!expected && (code !== 0 || this.state === "starting")) {
          this.crashTimes.push(this.now());
          this.info.lastError ??= signal ? `ended by ${signal}` : `exited with code ${code}${stderr.trim() ? `: ${stderr.trim().split("\n").pop()}` : ""}`;
        }
        if (this.child === child) { this.child = undefined; this.state = "stopped"; this.info.startedAt = null; clearTimeout(this.idleTimer); }
        for (const [id, waiter] of this.pending) { clearTimeout(waiter.timer); waiter.reject(new BridgeError(503, "The browser closed before it answered.")); this.pending.delete(id); }
        settle(new BridgeError(503, `The browser could not start: ${this.info.lastError ?? "it exited"}`));
        this.options.onExit?.();
      });
      child.send({ type: "launch", ...launch,
        ...(config.channel ? { channel: config.channel } : {}), ...(config.executablePath ? { executablePath: config.executablePath } : {}) });
    }).catch(error => { if (this.child === child && this.state === "starting") { this.state = "stopped"; this.child = undefined; } throw error; });
  }
}
