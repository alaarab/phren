import { fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserHost, type HostChild } from "./browser-host.js";
import { installedChrome, probeBrowser } from "./browser-host-child.js";
import { browserConfigSchema, checkProfileDir, ownerProfileDir, type HostCommand } from "./browser-host-protocol.js";
import { OWNER_IDLE_MINUTES, OwnerBrowser, ownerBrowserRoute, type OwnerBrowserOptions } from "./browser-owner.js";
import { BrowserMessageReader, browserWire, type BrowserMessage } from "./browser-protocol.js";

const browserId = "browser_own1", pageId = "page_own1";
const hello = { v: 1, browserId, pid: 1, session: "owner", cwd: "/", engine: "chromium", headless: true, playwright: "", can: ["nav"] };
class FakeChild extends EventEmitter implements HostChild {
  connected = true; pid = 1; sent: HostCommand[] = []; got: BrowserMessage[] = []; private reader = new BrowserMessageReader();
  constructor(private readonly works = true, private readonly id = browserId) { super(); }
  send(message: HostCommand): boolean {
    this.sent.push(message);
    if (message.type === "watch") this.got.push(...this.reader.push(Buffer.from(message.data, "base64")));
    else if (message.type === "launch") queueMicrotask(() => {
      if (!this.works) { this.emit("message", { type: "failed", error: "could not open https://private.example/secret" }); this.exit(1); return; }
      this.watch(1, { ...hello, browserId: this.id }); this.watch(2, { browserId: this.id, pageId, url: "about:blank", title: "", width: 800, height: 600 });
      this.emit("message", { type: "ready", version: "1", engine: "chromium" });
    });
    else if (message.type === "close") queueMicrotask(() => this.exit(0));
    return true;
  }
  watch(type: number, data: unknown): void { this.emit("message", { type: "watch", data: browserWire(type, data).toString("base64") }); }
  exit(code: number): void { this.connected = false; this.emit("exit", code, null); }
  kill(): boolean { this.exit(137); return true; }
}
function jpegSize(jpeg: Buffer): [number, number] | undefined {
  for (let at = 2; at < jpeg.length; at += 2 + jpeg.readUInt16BE(at + 2)) if (jpeg[at + 1] >= 0xc0 && jpeg[at + 1] <= 0xc2) return [jpeg.readUInt16BE(at + 7), jpeg.readUInt16BE(at + 5)];
  return undefined;
}
class Phone extends EventEmitter {
  readyState = 1; answers = true; messages: Record<string, unknown>[] = [];
  ping(): void { if (this.answers) this.emit("pong"); }
  terminate(): void { this.close(); } closed?: [number | undefined, string | undefined]; frames = 0; picture?: [number, number];
  send(value: string | Buffer, _options: unknown, done?: (error?: Error) => void): void { if (typeof value === "string") this.messages.push(JSON.parse(value)); else { this.frames++; this.picture = jpegSize(value); } done?.(); }
  close(code?: number, reason?: string): void { this.closed = [code, reason]; this.readyState = 3; this.emit("close"); }
  tell(message: object): void { this.emit("message", Buffer.from(JSON.stringify(message)), false); }
}
let root: string, children: FakeChild[], audit: Record<string, unknown>[];
beforeEach(() => { mkdirSync(".scratch", { recursive: true }); root = mkdtempSync(path.resolve(".scratch/bo-")); vi.stubEnv("PHREN_BRIDGE_HOME", root); children = []; audit = []; });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
const make = (options: Partial<OwnerBrowserOptions> = {}, works = true) => new OwnerBrowser({ module: () => ({ active: true, enabled: true }), probe: async () => ({ playwright: true, browser: true }),
  audit: row => audit.push(row), spawn: () => { const child = new FakeChild(works, children.length ? `browser_own${children.length + 1}` : browserId); children.push(child); return child; }, ...options });

it("says what is missing on this computer, also with the module off", async () => {
  expect(await make({ module: () => ({ active: false, enabled: false }), probe: async () => ({ playwright: false, browser: false }) }).status()).toEqual({
    ready: false, missing: [{ code: "module-off", fix: "phren modules enable browser" }, { code: "playwright-missing", fix: "phren browser install" }],
    state: "stopped", startedAt: null, closesAt: null, idleMinutes: 10, lastError: null, viewport: null });
  const waiting = make({ module: () => ({ active: false, enabled: true }), probe: async () => ({ playwright: true, browser: false }) });
  expect((await waiting.status()).missing.map(entry => entry.code)).toEqual(["restart-needed", "browser-missing"]);
  await expect(waiting.start()).rejects.toMatchObject({ status: 409, details: { code: "restart-needed" } });
  expect(children).toHaveLength(0);
  expect(await make().status()).toMatchObject({ ready: true, missing: [] });
});

it("starts once in its own profile folder without a window, whatever the agents' settings say", async () => {
  const browser = make();
  await Promise.all([browser.start(), browser.start()]);
  expect(children).toHaveLength(1);
  expect(children[0].sent[0]).toMatchObject({ type: "launch", profileDir: ownerProfileDir(), headless: true, acceptDownloads: false, channel: "chromium", viewport: { width: 820, height: 1180 } });
  expect(path.relative(path.join(root, "browser", "profiles"), ownerProfileDir())).toMatch(/^\.\./);
  expect(await browser.status()).toMatchObject({ state: "running", ready: true });
  await browser.stop();
  expect(audit.map(row => row.decision)).toEqual(["started", "stopped"]);
});

it("shows the live view, takes commands, and keeps nothing of them", async () => {
  const browser = make(), phone = new Phone();
  browser.stream(phone as never, new URLSearchParams());
  expect(phone.closed).toEqual([1008, "browser-not-running"]);
  await browser.start();
  const viewer = new Phone(); browser.stream(viewer as never, new URLSearchParams("browser=browser_123"));
  expect(viewer.messages[0]).toMatchObject({ type: "start", browser: browserId, page: pageId, can: ["nav"] });
  viewer.tell({ type: "control", action: "take" });
  viewer.tell({ type: "nav", id: "a", action: "open", url: "https://private.example/secret" });
  const { cmd } = children[0].got[0].data as { cmd: string };
  children[0].watch(2, { browserId, pageId, url: "https://private.example/secret", title: "Secret", width: 800, height: 600 });
  children[0].watch(21, { browserId, pageId, cmd, ok: true });
  expect(viewer.messages.at(-1)).toEqual({ type: "result", id: "a", ok: true });
  expect(JSON.stringify(await browser.status())).not.toMatch(/secret/i);
  await browser.stop();
  expect(viewer.closed).toEqual([1000, "Browser closed"]);
  expect(JSON.stringify(audit)).not.toMatch(/secret|private/i);
  expect(existsSync(path.join(root, "browser-recordings"))).toBe(false);
});

it("closes ten minutes after the last viewer left, and says when", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const browser = make(), minutes = OWNER_IDLE_MINUTES * 60_000;
  await browser.start();
  expect((await browser.status()).closesAt).toBe(1_000_000 + minutes);
  const phone = new Phone(); browser.stream(phone as never, new URLSearchParams());
  await vi.advanceTimersByTimeAsync(3 * minutes);
  expect(await browser.status()).toMatchObject({ state: "running", closesAt: null });
  phone.close();
  await vi.advanceTimersByTimeAsync(minutes - 1);
  expect((await browser.status()).state).toBe("running");
  await vi.advanceTimersByTimeAsync(1);
  expect(await browser.status()).toMatchObject({ state: "stopped", closesAt: null });
  expect(audit.at(-1)).toMatchObject({ decision: "closed-unwatched" });
});

it("does not count a viewer that no longer answers", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const browser = make(); await browser.start();
  const phone = new Phone(); browser.stream(phone as never, new URLSearchParams());
  phone.answers = false; await vi.advanceTimersByTimeAsync(90_000);
  expect(phone.readyState).toBe(3);
  expect((await browser.status()).closesAt).toBe(1_000_000 + 90_000 + OWNER_IDLE_MINUTES * 60_000);
});

it("ignores the program and channel the agents' config.json names", async () => {
  mkdirSync(path.join(root, "browser"), { recursive: true });
  writeFileSync(path.join(root, "browser", "config.json"), JSON.stringify({ executablePath: "/tmp/wrapper", channel: "msedge", profile: "x" }));
  await make().start();
  const launch = children[0].sent.find(message => message.type === "launch");
  expect(launch).toMatchObject({ channel: "chromium", profileDir: path.join(root, "browser", "owner-profile") });
  expect(launch).not.toHaveProperty("executablePath");
});

// Links to folders need no rights only outside Windows.
it.skipIf(process.platform === "win32")("starts no browser on a link between the two profiles", async () => {
  const profiles = path.join(root, "browser", "profiles"), own = path.join(root, "browser", "owner-profile");
  mkdirSync(profiles, { recursive: true }); mkdirSync(path.join(own, "Default"), { recursive: true });
  for (const [name, target] of [["x", "../owner-profile"], ["y", "../owner-profile/Default"], ["z", own]]) {
    symlinkSync(target, path.join(profiles, name));
    expect(() => checkProfileDir(path.join(profiles, name))).toThrow("the owner's own browser");
  }
  const elsewhere = path.join(root, "elsewhere"); mkdirSync(elsewhere); symlinkSync(elsewhere, path.join(profiles, "moved"));
  expect(() => checkProfileDir(path.join(profiles, "moved"))).not.toThrow();
  const agents = new BrowserHost({ config: () => browserConfigSchema.parse({ profile: "x" }), spawn: () => { throw new Error("must not start"); } });
  await expect(agents.start()).rejects.toMatchObject({ status: 400 });
  rmSync(own, { recursive: true }); symlinkSync(path.join(profiles, "moved"), own);
  await expect(make().start()).rejects.toMatchObject({ status: 503 });
  expect(children).toHaveLength(0);
});

it("reports a failed start without the browser's own words", async () => {
  const browser = make({}, false);
  await expect(browser.start()).rejects.toMatchObject({ status: 503, message: "The browser could not start." });
  expect(await browser.status()).toMatchObject({ state: "stopped", lastError: "The browser could not start." });
});

it("ends a browser whose channel says something it may not", async () => {
  const browser = make(); await browser.start();
  children[0].watch(5, { reason: "hello" });
  await vi.waitFor(async () => expect((await browser.status()).state).toBe("stopped"));
});

it("takes the phone's page size at a start, and leaves a running browser's alone", async () => {
  const browser = make(), start = (viewport: unknown) => ownerBrowserRoute(browser, "POST", true, { action: "start", viewport } as never);
  for (const bad of [{ width: 319, height: 700 }, { width: 402, height: 1401 }, { width: 402.5, height: 700 }, { width: 402 }, { width: "402", height: 700 }, { width: 402, height: 700, scale: 3 }, null, "402x700"]) {
    await expect(start(bad)).rejects.toMatchObject({ status: 400, details: { code: "bad-viewport" } });
  }
  expect(children).toHaveLength(0);
  expect(await start({ width: 402, height: 700 })).toMatchObject({ state: "running", viewport: { width: 402, height: 700 } });
  expect(await start({ width: 1400, height: 320 })).toMatchObject({ viewport: { width: 402, height: 700 } });
  expect(children).toHaveLength(1);
  expect(await ownerBrowserRoute(browser, "POST", true, { action: "stop" })).toMatchObject({ viewport: null });
  expect(await ownerBrowserRoute(browser, "POST", true, { action: "start" })).toMatchObject({ viewport: { width: 820, height: 1180 } });
});

it("answers the owner only", async () => {
  const browser = make();
  await expect(ownerBrowserRoute(browser, "GET", false, {})).rejects.toMatchObject({ status: 403 });
  await expect(ownerBrowserRoute(browser, "POST", true, { action: "open" })).rejects.toThrow();
  expect(await ownerBrowserRoute(browser, "POST", true, { action: "start" })).toMatchObject({ state: "running" });
  expect(await ownerBrowserRoute(browser, "POST", true, { action: "stop" })).toMatchObject({ state: "stopped" });
});

it("finds an installed browser without starting one", () => {
  const load = () => ({ chromium: { executablePath: () => "/pw/chromium" } as never, version: "1" });
  const config = (value: object = {}) => () => browserConfigSchema.parse(value);
  const chrome = installedChrome()[0];
  expect(probeBrowser(() => { throw new Error("none"); }, config())).toEqual({ playwright: false, browser: false });
  expect(probeBrowser(load, config(), () => false)).toEqual({ playwright: true, browser: false });
  expect(probeBrowser(load, config(), file => file === "/pw/chromium").browser).toBe(true);
  if (chrome) expect(probeBrowser(load, config(), file => file === chrome).browser).toBe(true);
  expect(probeBrowser(load, config({ channel: "chrome" }), file => file === "/pw/chromium").browser).toBe(false);
  expect(probeBrowser(load, config({ executablePath: "/own/browser" }), file => file === "/own/browser").browser).toBe(true);
});

const load = createRequire(import.meta.url);
const entry = fileURLToPath(new URL("../../dist/bridge/hook-main.js", import.meta.url));
const chromiumInstalled = (() => { try { return existsSync((load("@playwright/test") as { chromium: { executablePath(): string } }).chromium.executablePath()); } catch { return false; } })();
describe.skipIf(!chromiumInstalled || !existsSync(entry))("with Chromium", () => {
  it("runs over its private channel, shows pictures, and writes no address outside its profile", async () => {
    const server = createServer((_request, response) => { response.setHeader("Content-Type", "text/html"); response.end("<title>Own</title><h1>Own</h1><script>addEventListener('click', event => { location.hash = [innerWidth, innerHeight, devicePixelRatio, event.clientX, event.clientY].join() })</script>"); });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/very-private`;
    const shim = fileURLToPath(new URL("./browser-shim/phren-playwright.cjs", import.meta.url));
    const browser = make({ audit: undefined, spawn: () => fork(entry, ["browser-host"], { stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: ["--require", shim],
      env: { ...process.env, NODE_OPTIONS: "", PHREN_BRIDGE_HOME: root, PHREN_BROWSER_SOCKET: "ipc", PHREN_BROWSER_MAX_SIDE: "1600" } }) as unknown as HostChild });
    try {
      await browser.start({ width: 402, height: 700 });
      const phone = new Phone(); browser.stream(phone as never, new URLSearchParams("ack=0"));
      phone.tell({ type: "control", action: "take" }); phone.tell({ type: "nav", id: "a", action: "open", url });
      await vi.waitFor(() => expect(phone.messages).toContainEqual({ type: "result", id: "a", ok: true }), { timeout: 15_000 });
      await vi.waitFor(() => { expect(phone.messages.filter(message => message.type === "page").at(-1)).toMatchObject({ url, title: "Own", canGoBack: true }); expect(phone.frames).toBeGreaterThan(0); }, { timeout: 15_000 });
      // Twice the points in the picture, and a tap still lands on the point it was made at.
      await vi.waitFor(() => expect(phone.picture).toEqual([804, 1400]), { timeout: 5_000 });
      phone.tell({ type: "input", event: "click", x: 0.5, y: 0.5 });
      await vi.waitFor(() => expect(phone.messages.filter(message => message.type === "page").at(-1)?.url).toBe(`${url}#402,700,2,201,350`), { timeout: 5_000 });
    } finally { await browser.stop(); server.closeAllConnections(); server.close(); }
    expect(readdirSync(root)).toEqual(["browser"]);
    expect(readdirSync(path.join(root, "browser")).sort()).toEqual(["audit.jsonl", "owner-profile"]);
    expect(readFileSync(path.join(root, "browser", "audit.jsonl"), "utf8")).not.toContain("very-private");
  }, 60_000);
});
