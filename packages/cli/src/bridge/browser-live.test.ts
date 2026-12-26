import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
      if (request.url === "/login") { response.end(`<title>Login</title><input id=name style="position:absolute;left:0;top:0;width:200px;height:40px"><input id=word type=password style="position:absolute;left:0;top:100px;width:200px;height:40px"><button style="position:absolute;left:0;top:200px;width:200px;height:40px" onclick="word.type='text'">Show</button>`); return; }
      if (request.url === "/framed") { response.end(`<title>Framed</title><iframe src="http://localhost:${(server.address() as AddressInfo).port}/login" style="position:absolute;left:0;top:0;width:400px;height:300px;border:0"></iframe>`); return; }
      const at = (top: number) => `style="position:absolute;left:0;top:${top}px;width:200px;height:40px"`;
      const pages: Record<string, string> = {
        // Everything the person does here: field at 100, a button that shows it at 200, a plain field at 300.
        "/code": `<input autocomplete=one-time-code ${at(100)}><input ${at(300)}>`,
        "/marked": `<input type=text autocomplete=new-password ${at(100)}><input ${at(300)}>`,
        "/replaced": `<input id=word type=password ${at(100)}><button ${at(200)} onclick="const shown = document.createElement('input'); shown.style.cssText = word.style.cssText; shown.value = word.value; word.replaceWith(shown)">Show</button><input ${at(300)}>`,
        "/shadow": `<div id=host></div><input ${at(300)}><script>const root = host.attachShadow({ mode: 'closed' }); root.innerHTML = '<input type=password ${at(100)}><button ${at(200)}>Show</button>'; root.querySelector('button').onclick = () => { root.querySelector('input').type = 'text'; };</script>`,
        "/beside": `<iframe src="http://localhost:${(server.address() as AddressInfo).port}/login" style="position:absolute;left:0;top:0;width:400px;height:250px;border:0"></iframe><input ${at(300)}>`,
        "/form": `<form action=/done><input name=word type=password ${at(100)}></form>`,
        "/busy": `<button ${at(100)} onclick="const end = Date.now() + 14000; while (Date.now() < end); location.href = '/auto'">Work</button>`,
        "/auto": `<title>auto</title><input autofocus ${at(100)}>`,
        "/long": `<title>${"t".repeat(17_000)}</title><script>location.hash = "h".repeat(17_000)</script>`,
      };
      if (pages[request.url!]) { response.end(pages[request.url!]); return; }
      response.end(`<title>${request.url}</title><h1>${request.url}</h1>`);
    });
    await new Promise<void>(done => server.listen(0, done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    registry = new BrowserRegistry(root); await registry.start();
    const script = path.join(root, "program.cjs");
    writeFileSync(script, `const { chromium } = require(${JSON.stringify(load.resolve("@playwright/test"))});
      let page; chromium.launch({ headless: true }).then(async browser => { page = await browser.newPage(); await page.goto(${JSON.stringify(`${base}/first`)}); });
      process.on("message", async code => process.send({ value: await page.evaluate(code) }));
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
    expect(phone.messages[0]).toMatchObject({ type: "start", can: ["nav", "paste"], pasteMax: 32_768 });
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

  const recording = (state: string, reason: string | null) => phone.until(() => { const now = phone.last("control")?.recording as { state: string; reason: string | null } | undefined; return now?.state === state && now.reason === reason; }, `recording ${state} ${reason}`);
  // The page is 1280 by 720.
  const click = (x: number, y: number) => phone.tell({ type: "input", event: "click", x: x / 1280, y: y / 720 });
  const inspect = (code: string) => new Promise<unknown>(done => { child.once("message", answer => done((answer as { value: unknown }).value)); child.send(code); });
  const kept = () => registry.recordings!.list()[0].frames;

  it.each(["/login", "/framed"])("pauses the recording while a password field has the focus, or its text is shown: %s", async route => {
    phone.tell({ type: "control", action: "take" });
    expect(await phone.run({ type: "nav", action: "open", url: `${base}${route}` })).toMatchObject({ ok: true });
    await phone.at(`${base}${route}`);
    click(20, 20); await recording("on", null);
    click(20, 120); await recording("paused", "password");
    const before = kept();
    phone.tell({ type: "input", event: "text", text: "hidden" });
    const seen = phone.frames; await phone.until(() => phone.frames > seen, "a live picture");
    await new Promise(done => setTimeout(done, 700));
    expect(kept()).toBe(before);
    click(20, 220); await new Promise(done => setTimeout(done, 700));
    expect(phone.last("control")).toMatchObject({ recording: { state: "paused", reason: "password" } });
    expect(kept()).toBe(before);
    expect(await phone.run({ type: "nav", action: "open", url: `${base}/after${route}` })).toMatchObject({ ok: true });
    await recording("on", null); await phone.until(() => kept() > before, "a recorded picture");
  }, 60_000);

  it.each(["/code", "/marked", "/replaced", "/shadow", "/beside"])("keeps nothing of a page after a secret was entered there, also once the focus is elsewhere: %s", async route => {
    phone.tell({ type: "control", action: "take" });
    expect(await phone.run({ type: "nav", action: "open", url: `${base}${route}` })).toMatchObject({ ok: true });
    await phone.at(`${base}${route}`);
    click(20, 320); await recording("on", null);
    click(20, 120); await phone.until(() => (phone.last("control")?.recording as { state: string }).state === "paused", "the pause");
    const before = kept();
    phone.tell({ type: "input", event: "text", text: "S3cret" }); await new Promise(done => setTimeout(done, 400));
    click(20, 220); await new Promise(done => setTimeout(done, 400));
    click(20, 320); phone.tell({ type: "input", event: "text", text: "plain" });
    await new Promise(done => setTimeout(done, 900));
    expect(phone.last("control")).toMatchObject({ recording: { state: "paused", reason: "password" } });
    expect(kept()).toBe(before);
    expect(await phone.run({ type: "nav", action: "open", url: `${base}/after${route}` })).toMatchObject({ ok: true });
    await recording("on", null); await phone.until(() => kept() > before, "a recorded picture");
  }, 60_000);

  it("keeps only the site of an address after the person typed", async () => {
    phone.tell({ type: "control", action: "take" });
    expect(await phone.run({ type: "nav", action: "open", url: `${base}/form` })).toMatchObject({ ok: true });
    await phone.at(`${base}/form`);
    click(20, 120); phone.tell({ type: "input", event: "text", text: "Typed7Secret" }); phone.tell({ type: "input", event: "key", key: "Enter" });
    await phone.at(`${base}/done?word=Typed7Secret`);
    await recording("on", null);
    for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) if (file.isFile()) expect(readFileSync(path.join(file.parentPath, file.name)).includes("Typed7Secret")).toBe(false);
  }, 60_000);

  it("survives a page with an endless title and address", async () => {
    phone.tell({ type: "control", action: "take" });
    expect(await phone.run({ type: "nav", action: "open", url: `${base}/long` })).toMatchObject({ ok: true });
    await phone.until(() => String(phone.last("page")?.url).startsWith(`${base}/long#hhh`), "the long address");
    expect(String(phone.last("page")?.title).length).toBeLessThanOrEqual(1000);
    expect(await phone.run({ type: "nav", action: "open", url: `${base}/fine` })).toMatchObject({ ok: true });
    await phone.at(`${base}/fine`);
  }, 60_000);

  it("never carries out what a busy page had not taken when control ended", async () => {
    phone.tell({ type: "control", action: "take" });
    expect(await phone.run({ type: "nav", action: "open", url: `${base}/busy` })).toMatchObject({ ok: true });
    const { page } = await phone.at(`${base}/busy`);
    click(20, 120);
    phone.tell({ type: "input", event: "key", key: "ArrowDown" }); phone.tell({ type: "input", event: "text", text: "late-typed" });
    expect(await phone.run({ type: "paste", page, text: "late-paste" })).toMatchObject({ ok: false, code: "unknown" });
    phone.tell({ type: "control", action: "release" });
    await phone.at(`${base}/auto`); await new Promise(done => setTimeout(done, 1_000));
    phone.tell({ type: "control", action: "take" });
    expect(registry.siteOnly(registry.list()[0].id)).toBe(true);
    const value = await inspect("document.querySelector('input').value");
    expect(value).toBe("");
  }, 60_000);

  it("pastes whole or not at all, and records nothing until control is back and the page has moved on", async () => {
    const secret = `Zq7-${"\n\u0001é".repeat(40)}-end`;
    phone.tell({ type: "control", action: "take" });
    expect(await phone.run({ type: "nav", action: "open", url: `${base}/login` })).toMatchObject({ ok: true });
    const { page } = await phone.at(`${base}/login`);
    click(20, 20); await recording("on", null);
    expect(await phone.run({ type: "paste", page, text: "x".repeat(32_769) })).toMatchObject({ ok: false, code: "too-long" });
    expect(await phone.run({ type: "paste", page: "another_page", text: secret })).toMatchObject({ ok: false, code: "page-changed" });
    await recording("on", null);
    expect(await phone.run({ type: "paste", page, text: secret })).toMatchObject({ ok: true });
    await recording("paused", "paste");
    await new Promise(done => setTimeout(done, 300));
    const before = kept();
    click(20, 120); click(20, 20);
    expect(await phone.run({ type: "nav", action: "open", url: `${base}/result?q=Zq7-in-the-address` })).toMatchObject({ ok: true });
    await phone.at(`${base}/result?q=Zq7-in-the-address`);
    await new Promise(done => setTimeout(done, 700));
    expect(phone.last("control")).toMatchObject({ recording: { state: "paused", reason: "paste" } });
    phone.tell({ type: "control", action: "release" });
    await recording("on", null); await phone.until(() => kept() > before, "a recorded picture");
    phone.tell({ type: "control", action: "take" });
    expect(await phone.run({ type: "nav", action: "back" })).toMatchObject({ ok: true });
    await recording("paused", "paste");
    phone.tell({ type: "control", action: "release" });
    await new Promise(done => setTimeout(done, 700));
    expect(phone.last("control")).toMatchObject({ recording: { state: "paused", reason: "paste" } });
    for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) if (file.isFile()) expect(readFileSync(path.join(file.parentPath, file.name)).includes("Zq7-")).toBe(false);
  }, 60_000);
});
