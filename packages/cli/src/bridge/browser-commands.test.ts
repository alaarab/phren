import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserMessageReader, type BrowserMessage } from "./browser-protocol.js";
import { BrowserRegistry } from "./browser-registry.js";
import { streamBrowser, webAddress } from "./browser-stream.js";

const browserId = "browser_123", pageId = "page_1234";
const page = { browserId, pageId, url: "https://example.test/", title: "Example", width: 800, height: 600 };
class Program {
  destroyed = false; writableLength = 0; got: BrowserMessage[] = []; private reader = new BrowserMessageReader();
  write(bytes: Buffer): void { this.got.push(...this.reader.push(bytes)); }
}
class Phone extends EventEmitter {
  readyState = 1; messages: Record<string, unknown>[] = [];
  send(value: string | Buffer, _options: unknown, done?: (error?: Error) => void): void { if (typeof value === "string") this.messages.push(JSON.parse(value)); done?.(); }
  close(): void { this.readyState = 3; this.emit("close"); }
  tell(message: object): void { this.emit("message", Buffer.from(JSON.stringify(message)), false); }
  results(): unknown[] { return this.messages.filter(message => message.type === "result"); }
}
let root: string, registry: BrowserRegistry, program: Program;
function start(can?: string[]): Phone {
  registry.accept(program, { type: 1, data: { v: 1, browserId, pid: 1, session: "pane1", cwd: "/project", engine: "chromium", headless: true, playwright: "", ...(can ? { can } : {}) } });
  registry.accept(program, { type: 2, data: page });
  return view();
}
function view(): Phone { const phone = new Phone(); streamBrowser(phone as never, new URLSearchParams(`browser=${browserId}`), registry); return phone; }
beforeEach(() => { mkdirSync(".scratch", { recursive: true }); root = mkdtempSync(path.resolve(".scratch/bc-")); registry = new BrowserRegistry(root); program = new Program(); });
afterEach(() => { vi.useRealTimers(); registry.close(); rmSync(root, { recursive: true, force: true }); });

it("accepts complete web addresses only", () => {
  for (const good of ["https://example.test/a?b=c#d", "http://192.168.1.4:8080/", "HTTPS://Example.test"]) expect(webAddress(good)).toBe(new URL(good).href);
  for (const bad of [undefined, 3, "", "example.test", "file:///etc/hosts", "javascript:alert(1)", "data:text/html,x", "chrome://settings", "about:blank", "https://", "https:///x", "https://name:word@example.test/", "https://name@example.test/", " https://example.test/", `https://example.test/${"a".repeat(8192)}`]) expect(webAddress(bad)).toBeUndefined();
});

it("leaves the commands out for a program with an older preload", () => {
  const phone = start();
  expect(phone.messages[0]).not.toHaveProperty("can");
  phone.tell({ type: "control", action: "take" });
  phone.tell({ type: "nav", id: "a", action: "reload" });
  expect(phone.results()).toEqual([{ type: "result", id: "a", ok: false, code: "no-page" }]);
  expect(program.got).toEqual([]);
});

it("forwards a command from the one in control and passes the answer on once", () => {
  const phone = start(["nav"]), other = view();
  phone.tell({ type: "control", action: "take" });
  other.tell({ type: "nav", id: "x", action: "back" });
  expect(other.results()).toEqual([{ type: "result", id: "x", ok: false, code: "take-control" }]);
  phone.tell({ type: "nav", id: "bad id", action: "back" });
  phone.tell({ type: "nav", id: "scheme", action: "open", url: "file:///etc/hosts" });
  phone.tell({ type: "nav", id: "open", action: "open", url: "https://example.test/next" });
  expect(program.got).toMatchObject([{ type: 17, data: { browserId, pageId, action: "open", url: "https://example.test/next" } }]);
  const { cmd } = program.got[0].data as { cmd: string };
  // Another program cannot answer for this one.
  expect(() => registry.accept({}, { type: 21, data: { browserId, pageId, cmd, ok: true } })).toThrow();
  registry.accept(program, { type: 21, data: { browserId, pageId, cmd, ok: true } });
  registry.accept(program, { type: 21, data: { browserId, pageId, cmd, ok: false, code: "stopped" } });
  expect(phone.results()).toEqual([{ type: "result", id: "scheme", ok: false, code: "bad-address" }, { type: "result", id: "open", ok: true }]);
});

it("counts a command as input for the idle limit", async () => {
  vi.useFakeTimers();
  const phone = start(["nav"]); phone.tell({ type: "control", action: "take" });
  await vi.advanceTimersByTimeAsync(119_000);
  phone.tell({ type: "nav", id: "a", action: "reload" });
  await vi.advanceTimersByTimeAsync(119_000);
  expect(registry.controlled(browserId)).toBe(true);
  await vi.advanceTimersByTimeAsync(1_001);
  expect(registry.controlled(browserId)).toBe(false);
});

it("withdraws what still waits when control is lost, and ends it with the page", async () => {
  vi.useFakeTimers();
  const phone = start(["nav"]), other = view();
  phone.tell({ type: "control", action: "take" });
  phone.tell({ type: "nav", id: "a", action: "open", url: "https://example.test/slow" });
  phone.tell({ type: "nav", id: "b", action: "reload" });
  const [a, b] = program.got.map(message => (message.data as { cmd: string }).cmd);
  other.tell({ type: "control", action: "take" });
  expect(program.got.slice(2)).toEqual([{ type: 22, data: { browserId, pageId, cmd: a } }, { type: 22, data: { browserId, pageId, cmd: b } }]);
  registry.accept(program, { type: 21, data: { browserId, pageId, cmd: a, ok: false, code: "take-control" } });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(phone.results()).toEqual([{ type: "result", id: "a", ok: false, code: "take-control" }, { type: "result", id: "b", ok: false, code: "unknown" }]);
  other.tell({ type: "nav", id: "c", action: "reload" });
  registry.accept(program, { type: 4, data: { browserId, pageId } });
  expect(other.results()).toEqual([{ type: "result", id: "c", ok: false, code: "no-page" }]);
});
