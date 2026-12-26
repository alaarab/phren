import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createServer, connect, type Server, type Socket } from "node:net";
import path from "node:path";
import { BrowserMessageReader, browserWire, type ProducerMessage, type Ask, type BrowserInput, type BrowserOutcome, type CommandResult, type NavAction } from "./browser-protocol.js";
import { browserSocketPath } from "./browser-socket.js";
import { BrowserRecordings } from "./browser-recordings.js";

export interface BrowserPage { id: string; url: string; title: string; width: number; height: number; live: boolean; loading?: boolean; back?: boolean; forward?: boolean }
export interface NavRequest { kind: "nav"; pageId: string; action: NavAction; url?: string }
export type CommandRequest = NavRequest;
interface PendingCommand { browserId: string; pageId: string; holder: object; reply: (result: CommandResult) => void; timer: ReturnType<typeof setTimeout> }
/** Longer than the preload gives a page to load, so its own answer comes first. */
const NAV_ANSWER_MS = 70_000;
/** What a preload has to say whether a withdrawn command was still carried out. */
const CANCEL_ANSWER_MS = 2_000;
const MAX_PENDING_COMMANDS = 8;
export interface BrowserHelp { reason: string; t: number }
/** Pages one browser lists, open and closed. */
export const MAX_PAGES = 200;
export interface BrowserSession { id: string; session: string; cwd: string; engine: string; headless: boolean; startedAt: number; endedAt: number | null; live: boolean; pages: BrowserPage[]; control: { held: boolean; since: number | null }; help: BrowserHelp | null }
const MAX_INPUT_BACKLOG = 1024 * 1024;
export class BrowserRegistry extends EventEmitter {
  private browsers = new Map<string, BrowserSession>();
  private owners = new Map<string, object>();
  private controls = new Map<string, { holder: object; since: number; lastInput: number; timer: ReturnType<typeof setTimeout> }>();
  private asks = new Map<string, { owner: object; settle: (outcome: BrowserOutcome) => void; taken: boolean; timer: ReturnType<typeof setTimeout> }>();
  private commands = new Map<string, PendingCommand>();
  private features = new Map<string, ReadonlySet<string>>();
  private frames = new Map<string, Buffer>();
  private server?: Server;
  private sockets = new Set<Socket>();
  private timer?: ReturnType<typeof setInterval>;
  readonly recordings: BrowserRecordings | null;
  /** `recordings` null: nothing of these browsers is ever kept (the owner's own browser). */
  constructor(readonly root: string, recordings?: BrowserRecordings | null) { super(); this.recordings = recordings === undefined ? new BrowserRecordings(path.join(root, "browser-recordings")) : recordings; }
  list(now = Date.now()): BrowserSession[] {
    for (const [id, b] of this.browsers) if (b.endedAt !== null && now - b.endedAt > 3_600_000) this.browsers.delete(id);
    return [...this.browsers.values()].reverse().sort((a, b) => Number(b.live) - Number(a.live) || b.startedAt - a.startedAt);
  }
  get(id: string): BrowserSession | undefined { return this.browsers.get(id); }
  last(browser: string, page: string): Buffer | undefined { return this.frames.get(`${browser}/${page}`); }
  accept(owner: object, message: ProducerMessage): void {
    const { data } = message, id = data.browserId;
    if (message.type === 1) {
      if (this.browsers.has(id)) throw new Error("Duplicate browser");
      this.recordings?.start(message.data);
      this.owners.set(id, owner);
      this.features.set(id, new Set(message.data.can ?? []));
      this.browsers.set(id, { id, session: message.data.session, cwd: message.data.cwd, engine: "chromium", headless: message.data.headless, startedAt: Date.now(), endedAt: null, live: true, pages: [], control: { held: false, since: null }, help: null });
    } else {
      const browser = this.browsers.get(id);
      if (!browser?.live || this.owners.get(id) !== owner) throw new Error("Unknown browser");
      if (message.type === 2) {
        const p = message.data;
        let page = browser.pages.find(page => page.id === p.pageId);
        if (page && !page.live) throw new Error("Closed page");
        if (!page) {
          // A page that opens and closes popups in a loop must not grow this list: the oldest closed pages go first.
          while (browser.pages.length >= MAX_PAGES) {
            const closed = browser.pages.findIndex(page => !page.live);
            if (closed < 0) throw new Error("Too many pages");
            browser.pages.splice(closed, 1);
          }
          page = { id: p.pageId, url: p.url, title: p.title, width: p.width, height: p.height, live: true }; browser.pages.push(page);
        }
        Object.assign(page, { url: p.url, title: p.title, width: p.width, height: p.height, loading: p.loading ?? false, back: p.back ?? false, forward: p.forward ?? false });
        this.recordings?.page(p);
      } else if (message.type === 3) {
        const p = browser.pages.find(p => p.id === message.data.pageId && p.live);
        if (!p) throw new Error("Unknown page");
        p.width = message.data.width; p.height = message.data.height;
        this.frames.set(`${id}/${p.id}`, message.jpeg);
        this.recordings?.frame(message.data, message.jpeg);
        this.emit("frame", id, p.id, message.jpeg); return;
      } else if (message.type === 21) {
        const pending = this.commands.get(message.data.cmd);
        if (pending?.browserId === id) this.settle(message.data.cmd, message.data.ok ? { ok: true } : { ok: false, code: message.data.code ?? "unknown" });
        return;
      } else if (message.data.pageId) {
        const p = browser.pages.find(p => p.id === message.data.pageId);
        if (!p) throw new Error("Unknown page");
        p.live = false; this.frames.delete(`${id}/${p.id}`);
        this.recordings?.closePage(id, p.id);
        for (const [cmd, pending] of this.commands) if (pending.browserId === id && pending.pageId === p.id) this.settle(cmd, { ok: false, code: "no-page" });
      } else { this.end(id); return; }
    }
    this.emit("change", id);
  }
  controlState(id: string, connection: object): { type: "control"; holder: "you" | "other" | null; help: BrowserHelp | null } {
    const control = this.controls.get(id);
    return { type: "control", holder: control ? control.holder === connection ? "you" : "other" : null, help: this.get(id)?.help ?? null };
  }
  take(id: string, holder: object): void {
    const browser = this.get(id); if (!browser?.live) return;
    const ask = this.asks.get(id); if (ask) ask.taken = true;
    const previous = this.controls.get(id); if (previous?.holder === holder) return;
    if (previous) { clearTimeout(previous.timer); this.withdraw(id, previous.holder); this.handoff(id, "release", "stolen"); }
    const now = Date.now();
    const control = { holder, since: now, lastInput: now, timer: setTimeout(() => this.release(id, holder, "idle"), 120_000) };
    control.timer.unref(); this.controls.set(id, control);
    browser.control = { held: true, since: now };
    this.handoff(id, "take"); this.controlChanged(id);
  }
  release(id: string, holder: object, reason?: string): void {
    const control = this.controls.get(id); if (!control || control.holder !== holder) return;
    clearTimeout(control.timer); this.controls.delete(id);
    this.withdraw(id, holder);
    const browser = this.get(id); if (browser) browser.control = { held: false, since: null };
    this.handoff(id, "release", reason);
    if (this.asks.get(id)?.taken) this.finishAsk(id, "done");
    this.controlChanged(id);
  }
  input(id: string, holder: object, input: BrowserInput): boolean {
    const control = this.controls.get(id);
    if (!control || control.holder !== holder) return false;
    if (!this.get(id)?.pages.some(p => p.id === input.pageId && p.live)) return true;
    this.used(id, holder);
    this.write(id, 0x10, input);
    return true;
  }
  /** Any input from the person in control starts their two idle minutes again. */
  private used(id: string, holder: object): void {
    const control = this.controls.get(id); if (!control) return;
    control.lastInput = Date.now(); clearTimeout(control.timer);
    control.timer = setTimeout(() => this.release(id, holder, "idle"), 120_000); control.timer.unref();
  }
  private write(id: string, type: number, data: unknown): boolean {
    const socket = this.owners.get(id) as Socket | undefined;
    try {
      if (!socket?.write || socket.destroyed || socket.writableLength >= MAX_INPUT_BACKLOG) return false;
      socket.write(browserWire(type, data)); return true;
    } catch { return false; /* A disconnected producer cannot take down the Hook. */ }
  }
  /** Whether the preload this browser started with understands a command. */
  can(id: string, feature: string): boolean { return this.features.get(id)?.has(feature) === true; }
  /** One command from the person in control; answered exactly once. */
  command(id: string, holder: object, request: CommandRequest, reply: (result: CommandResult) => void): void {
    if (this.controls.get(id)?.holder !== holder) { reply({ ok: false, code: "take-control" }); return; }
    this.used(id, holder);
    if (!this.get(id)?.pages.some(p => p.id === request.pageId && p.live) || !this.can(id, request.kind)) { reply({ ok: false, code: "no-page" }); return; }
    if ([...this.commands.values()].filter(pending => pending.browserId === id).length >= MAX_PENDING_COMMANDS) { reply({ ok: false, code: "busy" }); return; }
    const { kind: _kind, pageId, ...rest } = request, cmd = randomUUID();
    const timer = setTimeout(() => this.settle(cmd, { ok: false, code: "unknown" }), NAV_ANSWER_MS); timer.unref();
    this.commands.set(cmd, { browserId: id, pageId, holder, reply, timer });
    if (!this.write(id, 0x11, { browserId: id, pageId, cmd, ...rest })) this.settle(cmd, { ok: false, code: "busy" });
  }
  private settle(cmd: string, result: CommandResult): void {
    const pending = this.commands.get(cmd); if (!pending) return;
    clearTimeout(pending.timer); this.commands.delete(cmd); pending.reply(result);
  }
  /**
   * Control ended while commands waited: the preload drops what it has not
   * done yet and answers take-control, or says that it was already done.
   */
  private withdraw(id: string, holder: object): void {
    for (const [cmd, pending] of this.commands) if (pending.browserId === id && pending.holder === holder) {
      clearTimeout(pending.timer);
      pending.timer = setTimeout(() => this.settle(cmd, { ok: false, code: "unknown" }), CANCEL_ANSWER_MS); pending.timer.unref();
      this.write(id, 0x16, { browserId: id, pageId: pending.pageId, cmd });
    }
  }
  private handoff(id: string, kind: "take" | "release" | "help", reason?: string): void {
    try { this.recordings?.handoff(id, kind, reason); } catch { /* Control survives recording failures. */ }
  }
  private controlChanged(id: string): void { this.emit("control", id); this.emit("change", id); }
  private finishAsk(id: string, outcome?: BrowserOutcome): void {
    const ask = this.asks.get(id); if (!ask) return;
    clearTimeout(ask.timer); this.asks.delete(id);
    const browser = this.get(id); if (browser) browser.help = null;
    if (outcome) ask.settle(outcome);
    this.controlChanged(id);
  }
  private ask(socket: Socket, request: Ask): void {
    const live = this.list().filter(b => b.live);
    const browser = request.browserId ? live.find(b => b.id === request.browserId) : live.find(b => request.session !== undefined && b.session === request.session) ?? live[0];
    if (!browser) { socket.end(browserWire(0x13, { outcome: "no-browser" })); return; }
    this.startAsk(browser, socket, request.reason, request.timeout ?? 900, outcome => { if (!socket.destroyed) socket.end(browserWire(0x13, { outcome })); });
    socket.write(browserWire(0x12, { browserId: browser.id }));
  }
  private startAsk(browser: BrowserSession, owner: object, reason: string, timeout: number, settle: (outcome: BrowserOutcome) => void): void {
    this.finishAsk(browser.id, "timeout");
    const timer = setTimeout(() => this.finishAsk(browser.id, "timeout"), timeout * 1000); timer.unref();
    this.asks.set(browser.id, { owner, settle, timer, taken: this.controls.has(browser.id) });
    browser.help = { reason, t: Date.now() };
    this.handoff(browser.id, "help", reason); this.controlChanged(browser.id);
  }
  /** The live browser a session name started (the Hook's own browser is "phren-browser"). */
  liveSession(session: string): BrowserSession | undefined { return this.list().find(b => b.live && b.session === session); }
  /** Whether a person on the phone has taken over this browser. */
  controlled(id: string): boolean { return this.controls.has(id); }
  /**
   * Ask the owner to take over a browser from inside the Hook, as `phren browser ask`
   * does over the socket: resolves when they hand it back, or with timeout / ended.
   * Aborting the signal withdraws the ask.
   */
  askOwner(id: string, reason: string, timeout: number, signal?: AbortSignal): Promise<BrowserOutcome> {
    const browser = this.get(id);
    if (!browser?.live) return Promise.resolve("no-browser");
    return new Promise(resolve => {
      const owner = {};
      const withdraw = () => { if (this.asks.get(id)?.owner === owner) this.finishAsk(id); resolve("ended"); };
      signal?.addEventListener("abort", withdraw, { once: true });
      this.startAsk(browser, owner, reason, timeout, outcome => { signal?.removeEventListener("abort", withdraw); resolve(outcome); });
    });
  }
  disconnect(owner: object): void { for (const [id, who] of this.owners) if (who === owner) this.end(id); }
  private end(id: string): void {
    const b = this.browsers.get(id); if (!b?.live) return;
    // Settle help as ended before releasing control (which normally completes it).
    this.finishAsk(id, "ended");
    const control = this.controls.get(id); if (control) this.release(id, control.holder, "ended");
    for (const [cmd, pending] of this.commands) if (pending.browserId === id) this.settle(cmd, { ok: false, code: "no-page" });
    b.live = false; b.endedAt = Date.now(); this.owners.delete(id); this.features.delete(id);
    for (const p of b.pages) { p.live = false; this.frames.delete(`${id}/${p.id}`); }
    try { this.recordings?.end(id); } catch { /* Preserve live lifecycle even if the disk failed. */ }
    this.emit("change", id);
  }
  async start(): Promise<void> {
    this.recordings?.recover(); this.recordings?.retain();
    const socketPath = browserSocketPath(this.root);
    const old = process.platform === "win32" ? undefined : await fs.lstat(socketPath).catch(() => undefined);
    if (old) {
      if (!old.isSocket() || (process.getuid && old.uid !== process.getuid())) throw new Error("Unexpected browser socket");
      const live = await new Promise<boolean>(resolve => { const s = connect(socketPath); s.once("connect", () => { s.destroy(); resolve(true); }); s.once("error", () => resolve(false)); s.setTimeout(500, () => { s.destroy(); resolve(true); }); });
      if (live) throw new Error("Browser socket already active");
      await fs.unlink(socketPath);
    }
    this.server = createServer(socket => {
      if (this.sockets.size >= 128) { socket.destroy(); return; }
      this.sockets.add(socket); const reader = new BrowserMessageReader();
      let mode: "ask" | "browser" | undefined, asked = false;
      socket.on("data", (chunk: Buffer) => { try { for (const message of reader.push(chunk)) {
        if (!mode) mode = message.type === 5 ? "ask" : "browser";
        if (mode === "ask") {
          if (message.type !== 5 || asked) throw new Error("Invalid ask connection");
          asked = true; this.ask(socket, message.data);
        } else if (message.type === 1 || message.type === 2 || message.type === 3 || message.type === 4 || message.type === 21) this.accept(socket, message);
        else throw new Error("Invalid producer message");
      } } catch { socket.destroy(); } });
      socket.on("error", () => {});
      socket.on("close", () => { this.sockets.delete(socket); for (const [id, ask] of this.asks) if (ask.owner === socket) this.finishAsk(id); this.disconnect(socket); });
    });
    await new Promise<void>((resolve, reject) => { this.server!.once("error", reject); this.server!.listen(socketPath, resolve); });
    if (process.platform !== "win32") await fs.chmod(socketPath, 0o600);
    this.timer = setInterval(() => { try { this.recordings?.retain(); this.list(); } catch { /* disk unavailable */ } }, 3_600_000); this.timer.unref();
  }
  close(): void { clearInterval(this.timer); for (const s of this.sockets) s.destroy(); for (const id of this.owners.keys()) this.end(id); this.server?.close(); }
}
