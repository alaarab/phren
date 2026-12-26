import { fork, type ChildProcess } from "node:child_process";
import { z } from "zod";
import { appendBrowserAudit } from "./browser-audit.js";
import { browserEnv } from "./browser-env.js";
import { BrowserHost, hookEntry, type HostChild, type HostState } from "./browser-host.js";
import { browserConfigSchema, hostEventSchema, ownerProfileDir, viewportSchema, type Viewport } from "./browser-host-protocol.js";
import { BrowserMessageReader } from "./browser-protocol.js";
import { BrowserRegistry } from "./browser-registry.js";
import { streamBrowser } from "./browser-stream.js";
import { BridgeError, type Json } from "./protocol.js";
import type { StreamClient } from "./simulator-stream.js";

/**
 * A browser only for the owner, beside the agents' one (browser-host.ts). It
 * has its own profile folder and its own registry: no agent route, list, tool
 * or browser task names it, nothing of it is recorded, and its pictures come
 * over the child's private channel. Agents run as the same user as the Hook,
 * so start, stop and the live view all need the phone's signature
 * (owner-proof.ts). Addresses opened in it are written nowhere.
 */
export const OWNER_IDLE_MINUTES = 10;
/** Upright, and wide enough that sites give their full page; a phone asks for its own size. */
const DEFAULT_VIEWPORT: Viewport = { width: 820, height: 1180 };
const READY_TTL_MS = 60_000, MISSING_TTL_MS = 5_000, PROBE_TIMEOUT_MS = 15_000, VIEW_TIMEOUT_MS = 10_000;

const PING_MS = 30_000, MISSED_PINGS = 2;
/** A socket whose other end can be asked whether it is still there. */
export interface ViewerClient extends StreamClient { ping(): void; terminate(): void; on(event: "message", listener: (data: Buffer, isBinary: boolean) => void): unknown; on(event: "pong", listener: () => void): unknown }

export type MissingCode = "module-off" | "restart-needed" | "playwright-missing" | "browser-missing";
export interface OwnerBrowserStatus {
  ready: boolean; missing: { code: MissingCode; fix: string | null }[];
  state: HostState; startedAt: number | null; closesAt: number | null; idleMinutes: number; lastError: string | null;
  /** The page size of the running browser. */
  viewport: Viewport | null;
}
export interface Installed { playwright: boolean; browser: boolean }
export interface OwnerBrowserOptions {
  /** Whether the browser module is active in this Hook, and whether it is switched on for the next start. */
  module: () => { active: boolean; enabled: boolean };
  spawn?: () => HostChild;
  probe?: () => Promise<Installed>;
  now?: () => number;
  audit?: (row: Record<string, unknown>) => void;
}

function forkOwner(): HostChild {
  return fork(hookEntry(), ["browser-host"], { env: { ...process.env, ...browserEnv("owner"), PHREN_BROWSER_SOCKET: "ipc", PHREN_BROWSER_MAX_SIDE: "1600", DEBUG: "" }, stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "json" }) as ChildProcess & HostChild;
}

/** Playwright is loaded in a short-lived child, so asking costs the Hook no memory. */
function probeInstalled(): Promise<Installed> {
  return new Promise(resolve => {
    const child = fork(hookEntry(), ["browser-host"], { stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "json" });
    const finish = (result: Installed) => { clearTimeout(timer); resolve(result); };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ playwright: false, browser: false }); }, PROBE_TIMEOUT_MS); timer.unref();
    child.on("message", raw => { const event = hostEventSchema.safeParse(raw); if (event.success && event.data.type === "probed") finish({ playwright: event.data.playwright, browser: event.data.browser }); });
    child.on("error", () => finish({ playwright: false, browser: false }));
    child.on("exit", () => finish({ playwright: false, browser: false }));
    child.send({ type: "probe", own: true });
  });
}

export class OwnerBrowser {
  private readonly registry = new BrowserRegistry("", null);
  private readonly host: BrowserHost;
  private readonly now: () => number;
  private readonly audit: (row: Record<string, unknown>) => void;
  private producer?: object;
  private viewers = new Set<object>();
  private closeTimer?: NodeJS.Timeout;
  private closesAt: number | null = null;
  private installed?: { until: number; answer: Promise<Installed> };
  private failed = false;
  private viewport = DEFAULT_VIEWPORT;
  private starting?: Promise<void>;

  constructor(private readonly options: OwnerBrowserOptions) {
    this.now = options.now ?? Date.now;
    this.audit = options.audit ?? appendBrowserAudit;
    this.host = new BrowserHost({
      spawn: () => this.watched((options.spawn ?? forkOwner)()),
      // Never the agents' config.json: a program named there could open this browser to them.
      // Without a window, in the full browser rather than the reduced headless one.
      config: () => browserConfigSchema.parse({ channel: "chromium" }),
      launch: () => ({ profileDir: ownerProfileDir(), headless: true, acceptDownloads: false, viewport: this.viewport }),
      closeWhenIdle: false, now: options.now, onExit: () => this.gone(),
    });
  }

  /** Read the child's pictures and pages from its own channel, and send it input the same way. */
  private watched(child: HostChild): HostChild {
    const reader = new BrowserMessageReader();
    const producer = { destroyed: false, writableLength: 0, write: (bytes: Buffer) => { if (child.connected) child.send({ type: "watch", data: bytes.toString("base64") }); } };
    this.producer = producer;
    child.on("message", raw => {
      const message = raw as { type?: unknown; data?: unknown };
      if (message?.type !== "watch" || typeof message.data !== "string" || producer.destroyed) return;
      try {
        for (const entry of reader.push(Buffer.from(message.data, "base64"))) {
          if (entry.type === 1 || entry.type === 2 || entry.type === 3 || entry.type === 4 || entry.type === 21 || entry.type === 23) this.registry.accept(producer, entry);
          else throw new Error("Invalid producer message");
        }
      } catch { producer.destroyed = true; this.registry.disconnect(producer); void this.host.stop(); }
    });
    return child;
  }
  private gone(): void {
    if (this.producer) this.registry.disconnect(this.producer);
    this.producer = undefined; clearTimeout(this.closeTimer); this.closesAt = null;
  }
  private live() { return this.registry.list().find(browser => browser.live && browser.pages.some(page => page.live)); }

  private async missing(): Promise<OwnerBrowserStatus["missing"]> {
    const module = this.options.module(), missing: OwnerBrowserStatus["missing"] = [];
    if (!module.active) missing.push(module.enabled ? { code: "restart-needed", fix: null } : { code: "module-off", fix: "phren modules enable browser" });
    if (this.host.status().state !== "running") {
      if (!this.installed || this.installed.until <= this.now()) {
        const entry = { until: Infinity, answer: (this.options.probe ?? probeInstalled)() };
        this.installed = entry;
        void entry.answer.then(found => { entry.until = this.now() + (found.browser ? READY_TTL_MS : MISSING_TTL_MS); }, () => { entry.until = 0; });
      }
      const found = await this.installed.answer;
      if (!found.playwright) missing.push({ code: "playwright-missing", fix: "phren browser install" });
      else if (!found.browser) missing.push({ code: "browser-missing", fix: "phren browser install" });
    }
    return missing;
  }

  async status(): Promise<OwnerBrowserStatus> {
    const missing = await this.missing(), { state, startedAt } = this.host.status();
    return { ready: missing.length === 0, missing, state, startedAt, closesAt: this.closesAt, idleMinutes: OWNER_IDLE_MINUTES,
      // Never the browser's own words: they can name an address.
      lastError: this.failed ? "The browser could not start." : null,
      viewport: state === "running" ? { ...this.viewport } : null };
  }

  /** A running browser keeps its size: another viewer may be using it. */
  start(viewport: Viewport = DEFAULT_VIEWPORT): Promise<void> {
    this.starting ??= this.launch(viewport).finally(() => { this.starting = undefined; });
    return this.starting;
  }
  private async launch(viewport: Viewport): Promise<void> {
    const [first] = await this.missing();
    if (first) throw new BridgeError(409, "This computer cannot start a browser yet.", { code: first.code });
    const running = this.host.status().state === "running";
    if (!running) this.viewport = viewport;
    try {
      await this.host.start();
      for (let waited = 0; !this.live() && waited < VIEW_TIMEOUT_MS; waited += 50) await new Promise(done => setTimeout(done, 50));
      if (!this.live()) { await this.host.stop(); throw new Error("no view"); }
    } catch {
      this.failed = true; this.installed = undefined;
      throw new BridgeError(503, "The browser could not start.", { code: "browser-start-failed" });
    }
    this.failed = false;
    if (!running) this.audit({ t: new Date(this.now()).toISOString(), op: "owner-browser", decision: "started" });
    this.closeLater();
  }

  async stop(reason = "stopped"): Promise<void> {
    if (this.host.status().state === "stopped") return;
    await this.host.stop();
    this.audit({ t: new Date(this.now()).toISOString(), op: "owner-browser", decision: reason });
  }

  private closeLater(): void {
    clearTimeout(this.closeTimer); this.closesAt = null;
    if (this.viewers.size || this.host.status().state !== "running") return;
    this.closesAt = this.now() + OWNER_IDLE_MINUTES * 60_000;
    this.closeTimer = setTimeout(() => void this.stop("closed-unwatched"), OWNER_IDLE_MINUTES * 60_000); this.closeTimer.unref();
  }

  /** Called only after the upgrade's signature was checked. */
  stream(client: ViewerClient, query: URLSearchParams): void {
    const browser = this.live();
    if (!browser) { client.close(1008, "browser-not-running"); return; }
    this.viewers.add(client); this.closeLater();
    const left = () => { if (this.viewers.delete(client)) this.closeLater(); };
    client.once("close", left); client.once("error", left);
    // A phone that vanished behind its relay never closes; without an answer it no longer counts as watching.
    let missed = 0;
    client.on("pong", () => { missed = 0; });
    const beat = setInterval(() => {
      if (!this.viewers.has(client)) { clearInterval(beat); return; }
      if (++missed > MISSED_PINGS) { clearInterval(beat); client.terminate(); left(); } else client.ping();
    }, PING_MS); beat.unref();
    streamBrowser(client, query, this.registry, browser.id);
  }
}

const ownerAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), viewport: z.unknown().optional() }).strict(),
  z.object({ action: z.literal("stop") }).strict(),
]);

/** `/v1/browser/owner`: the status, or start and stop once the caller has checked the phone's signature. */
export async function ownerBrowserRoute(browser: OwnerBrowser | undefined, method: string, owner: boolean, data: Json): Promise<OwnerBrowserStatus> {
  if (!owner) throw new BridgeError(403, "This browser belongs to the owner only.");
  if (!browser) throw new BridgeError(503, "The browser is unavailable.");
  if (method === "POST") {
    const request = ownerAction.parse(data);
    if (request.action === "stop") await browser.stop();
    else {
      const viewport = viewportSchema.optional().safeParse(request.viewport);
      if (!viewport.success) throw new BridgeError(400, "The page size must be whole numbers from 320 to 1400.", { code: "bad-viewport" });
      await browser.start(viewport.data);
    }
  }
  return browser.status();
}
