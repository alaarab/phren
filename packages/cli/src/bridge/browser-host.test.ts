import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserHost, MAX_CRASHES, type HostChild } from "./browser-host.js";
import { runBrowserHost } from "./browser-host-child.js";
import { browserConfigSchema, profileDir, type HostCommand } from "./browser-host-protocol.js";

let root: string;
beforeEach(() => {
  mkdirSync(".scratch", { recursive: true });
  root = mkdtempSync(path.resolve(".scratch/browser-host-"));
  vi.stubEnv("PHREN_BRIDGE_HOME", root);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

/** A child that answers like the real one, scripted per test. */
class FakeChild extends EventEmitter implements HostChild {
  connected = true;
  pid = 4242;
  sent: HostCommand[] = [];
  constructor(private readonly onLaunch: (child: FakeChild) => void = child => child.reply({ type: "ready", version: "1.0.0", engine: "chromium" })) { super(); }
  send(message: HostCommand): boolean {
    this.sent.push(message);
    if (message.type === "launch") queueMicrotask(() => this.onLaunch(this));
    else if (message.type === "request") queueMicrotask(() => this.reply({ type: "response", id: message.id, ok: true, result: { op: message.op } }));
    else if (message.type === "close") queueMicrotask(() => this.exit(0));
    return true;
  }
  reply(message: unknown): void { this.emit("message", message); }
  exit(code: number): void { this.connected = false; this.emit("exit", code, null); }
  kill(): boolean { queueMicrotask(() => this.exit(137)); return true; }
}

const config = (idleMinutes = 10) => () => browserConfigSchema.parse({ idleMinutes, headless: true });

describe("BrowserHost lifecycle", () => {
  it("launches one browser for concurrent first requests and answers each", async () => {
    const children: FakeChild[] = [];
    const host = new BrowserHost({ spawn: () => { const child = new FakeChild(); children.push(child); return child; }, config: config() });
    const answers = await Promise.all([host.request("status"), host.request("status"), host.request("status")]);
    expect(children).toHaveLength(1);
    expect(answers).toEqual([{ op: "status" }, { op: "status" }, { op: "status" }]);
    expect(host.status()).toMatchObject({ state: "running", version: "1.0.0" });
  });

  it("closes an idle browser and starts it again on the next request", async () => {
    vi.useFakeTimers();
    let spawned = 0;
    const host = new BrowserHost({ spawn: () => { spawned++; return new FakeChild(); }, config: config(1) });
    await host.request("status");
    await vi.advanceTimersByTimeAsync(61_000);
    expect(host.status().state).toBe("stopped");
    await host.request("status");
    expect(spawned).toBe(2);
  });

  it("stops restarting a browser that keeps failing and says when to retry", async () => {
    let now = 1_000_000;
    let spawned = 0;
    const host = new BrowserHost({ now: () => now, config: config(), spawn: () => {
      spawned++;
      return new FakeChild(child => { child.reply({ type: "failed", error: "profile is locked" }); child.exit(1); });
    } });
    for (let i = 0; i < MAX_CRASHES; i++) await expect(host.start()).rejects.toThrow("profile is locked");
    await expect(host.start()).rejects.toThrow(/stopped 3 times in 10 minutes \(profile is locked\)\. Try again in 10 minutes/);
    expect(spawned).toBe(MAX_CRASHES);
    now += 10 * 60_000 + 1;
    await expect(host.start()).rejects.toThrow("profile is locked");
    expect(spawned).toBe(MAX_CRASHES + 1);
  });

  it("does not count a window the owner closed as a crash", async () => {
    const children: FakeChild[] = [];
    const host = new BrowserHost({ spawn: () => { const child = new FakeChild(); children.push(child); return child; }, config: config() });
    await host.start();
    children[0].reply({ type: "closed", reason: "The browser window was closed." });
    children[0].exit(0);
    expect(host.status()).toMatchObject({ state: "stopped", crashes: 0 });
    await host.request("status");
    expect(children).toHaveLength(2);
  });

  it("kills a browser that does not close when asked", async () => {
    const child = new FakeChild();
    child.send = function (message) { this.sent.push(message); if (message.type === "launch") queueMicrotask(() => this.reply({ type: "ready", version: "", engine: "chromium" })); return true; };
    const host = new BrowserHost({ spawn: () => child, config: config(), stopTimeoutMs: 20 });
    await host.start();
    await host.stop();
    expect(host.status().state).toBe("stopped");
  });
});

/** The real child, in process, joined to the host by a pair of emitters standing in for the fork's IPC channel. */
function inProcessChild(): HostChild {
  const toChild = new EventEmitter(), toHost = new EventEmitter();
  const child = Object.assign(toHost, {
    connected: true, pid: process.pid,
    send(message: HostCommand) { setImmediate(() => toChild.emit("message", message)); return true; },
    kill() { toChild.emit("disconnect"); return true; },
  }) as unknown as HostChild & EventEmitter;
  void runBrowserHost({ send: message => setImmediate(() => toHost.emit("message", message)), on: (event: string, listener: (...args: unknown[]) => void) => toChild.on(event, listener) } as never,
    undefined, undefined, code => { (child as { connected: boolean }).connected = false; toHost.emit("exit", code, null); });
  return child;
}

const chromiumInstalled = (() => {
  try { return existsSync((createRequire(import.meta.url)("@playwright/test") as { chromium: { executablePath(): string } }).chromium.executablePath()); }
  catch { return false; }
})();

describe.skipIf(!chromiumInstalled)("BrowserHost with Chromium", () => {
  it("keeps a private profile that opens again after the browser closes", async () => {
    const host = new BrowserHost({ spawn: inProcessChild, config: config() });
    expect(await host.request("status")).toEqual({ pages: [{ url: "about:blank", title: "" }] });
    expect(statSync(profileDir("default")).mode & 0o777).toBe(0o700);
    await host.stop();
    expect(host.status().state).toBe("stopped");
    // Chromium's profile lock is released, so the same profile starts again.
    expect(await host.request("status")).toMatchObject({ pages: [{ url: "about:blank" }] });
    await host.stop();
  }, 60_000);
});
