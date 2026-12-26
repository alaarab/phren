import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserRegistry } from "./browser-registry.js";
import { browserSocketPath } from "./browser-socket.js";
import { streamBrowser } from "./browser-stream.js";

/** The live view against a real Chromium started by a real program with the real preload. */
const load = createRequire(import.meta.url);
const chromiumInstalled = (() => {
  try { return existsSync((load("@playwright/test") as { chromium: { executablePath(): string } }).chromium.executablePath()); }
  catch { return false; }
})();

type Message = Record<string, unknown> & { type: string };
class Phone extends EventEmitter {
  readyState = 1; messages: Message[] = []; frames = 0; private commands = 0;
  send(value: string | Buffer, _options: unknown, done?: (error?: Error) => void): void {
    if (typeof value === "string") this.messages.push(JSON.parse(value)); else { this.frames++; queueMicrotask(() => this.tell({ type: "ack" })); }
    done?.(); this.emit("seen");
  }
  close(): void { this.readyState = 3; this.emit("close"); }
  tell(message: object): void { this.emit("message", Buffer.from(JSON.stringify(message)), false); }
  last(type: string): Message | undefined { return this.messages.filter(message => message.type === type).at(-1); }
  async until<T>(read: () => T | undefined | false, what: string, ms = 15_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = read(); if (value) return value;
      if (Date.now() > end) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(this.messages.slice(-5))}`);
      await new Promise(done => setTimeout(done, 20));
    }
  }
  async run(message: object): Promise<Message> {
    const id = `c${++this.commands}`; this.tell({ ...message, id });
    return this.until(() => this.messages.find(entry => entry.type === "result" && entry.id === id), `the answer to ${JSON.stringify(message)}`);
  }
  at(url: string): Promise<Message> { return this.until(() => { const page = this.last("page"); return page?.url === url && page.loading === false ? page : undefined; }, url); }
}

describe.skipIf(!chromiumInstalled)("live view with Chromium", () => {
  let root: string, registry: BrowserRegistry, server: Server, base: string, child: ChildProcess, phone: Phone;
  beforeAll(async () => {
    mkdirSync(".scratch", { recursive: true });
    root = mkdtempSync(path.resolve(".scratch/bl-"));
    server = createServer((request, response) => {
      if (request.url === "/slow") return; // never answers
      response.setHeader("Content-Type", "text/html");
      response.end(`<title>${request.url}</title><h1>${request.url}</h1>`);
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    registry = new BrowserRegistry(root); await registry.start();
    const script = path.join(root, "program.cjs");
    writeFileSync(script, `const { chromium } = require(${JSON.stringify(load.resolve("@playwright/test"))});
      chromium.launch({ headless: true }).then(async browser => { const page = await browser.newPage(); await page.goto(${JSON.stringify(`${base}/first`)}); });
      process.on("disconnect", () => process.exit());`);
    const shim = fileURLToPath(new URL("./browser-shim/phren-playwright.cjs", import.meta.url));
    child = spawn(process.execPath, ["--require", shim, script], { stdio: ["ignore", "ignore", "inherit", "ipc"], env: { ...process.env, NODE_OPTIONS: "", PHREN_BROWSER_SOCKET: browserSocketPath(root), PHREN_BROWSER_SESSION: "live" } });
    phone = new Phone();
    const browser = await phone.until(() => registry.list().find(entry => entry.pages[0]?.url.endsWith("/first")), "the browser", 40_000);
    streamBrowser(phone, new URLSearchParams(`browser=${browser.id}&ack=1`), registry);
  }, 60_000);
  afterAll(async () => {
    const gone = child && new Promise(done => child.once("exit", done)); child?.disconnect(); await gone;
    registry?.close(); server?.closeAllConnections(); server?.close(); rmSync(root, { recursive: true, force: true });
  });

  it("opens addresses, goes back and forward, reloads and stops, only for the one in control", async () => {
    expect(phone.messages[0]).toMatchObject({ type: "start", can: ["nav"] });
    expect(await phone.run({ type: "nav", action: "open", url: `${base}/refused` })).toEqual({ type: "result", id: "c1", ok: false, code: "take-control" });
    phone.tell({ type: "control", action: "take" });
    expect(await phone.run({ type: "nav", action: "open", url: `${base}/second` })).toMatchObject({ ok: true });
    expect(await phone.at(`${base}/second`)).toMatchObject({ canGoBack: true, canGoForward: false });
    await phone.until(() => phone.last("page")?.title === "/second", "the title");
    expect(await phone.run({ type: "nav", action: "forward" })).toMatchObject({ ok: false, code: "no-history" });
    expect(await phone.run({ type: "nav", action: "back" })).toMatchObject({ ok: true });
    await phone.at(`${base}/first`);
    await phone.until(() => phone.last("page")?.canGoForward === true, "the way forward");
    expect(await phone.run({ type: "nav", action: "forward" })).toMatchObject({ ok: true });
    await phone.at(`${base}/second`);
    expect(await phone.run({ type: "nav", action: "reload" })).toMatchObject({ ok: true });
    await phone.at(`${base}/second`);
  }, 60_000);

  it("stops an address that does not answer, reports one that fails, and drops one when control is lost", async () => {
    phone.tell({ type: "control", action: "take" });
    const slow = phone.run({ type: "nav", action: "open", url: `${base}/slow` });
    await phone.until(() => phone.last("page")?.loading === true, "loading");
    expect(await phone.run({ type: "nav", action: "stop" })).toMatchObject({ ok: true });
    expect(await slow).toMatchObject({ ok: false, code: "stopped" });
    expect(await phone.run({ type: "nav", action: "open", url: "http://127.0.0.1:9/" })).toMatchObject({ ok: false, code: "load-failed" });
    await phone.until(() => phone.last("page")?.url === "http://127.0.0.1:9/", "the address that failed");
    const lost = phone.run({ type: "nav", action: "open", url: `${base}/slow` });
    await phone.until(() => phone.last("page")?.loading === true, "loading");
    phone.tell({ type: "control", action: "release" });
    expect(await lost).toMatchObject({ ok: false, code: "take-control" });
    await phone.until(() => phone.last("page")?.loading === false, "the end of loading");
  }, 60_000);
});
