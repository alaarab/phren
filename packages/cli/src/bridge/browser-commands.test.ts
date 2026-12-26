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

const jpeg = (value: number) => Buffer.from([0xff, 0xd8, value, 0xff, 0xd9]);
const all = ["nav", "paste", "focus"];
const picture = (n: number, value = n) => registry.accept(program, { type: 3, data: { browserId, pageId, t: n * 1000, width: 800, height: 600, n }, jpeg: jpeg(value) });
const look = (n: number, state: "clear" | "password" | "unknown", doc = "one", entry = 1, record = state === "clear") => registry.accept(program, { type: 23, data: { browserId, pageId, n, state, mark: { doc, entry }, record } });
const frames = () => registry.recordings!.index(browserId).frames.map(frame => frame.t);
const recording = (phone: Phone) => phone.messages.filter(message => message.type === "control").at(-1)!.recording;

it("records a picture only once its page was found clear, and says when it pauses", () => {
  const phone = start(all);
  picture(1); expect(frames()).toEqual([]);
  look(1, "clear", "one", 1, false); expect(frames()).toEqual([]);
  look(1, "clear"); expect(frames()).toEqual([1000]);
  picture(2); look(2, "password"); expect(recording(phone)).toEqual({ state: "paused", reason: "password" });
  picture(3); look(3, "unknown"); expect(recording(phone)).toEqual({ state: "paused", reason: "unknown" });
  picture(4); look(4, "clear"); expect(recording(phone)).toEqual({ state: "on", reason: null });
  expect(frames()).toEqual([1000, 4000]);
});

it("records nothing for a program whose preload cannot tell", () => {
  const phone = start(["nav"]);
  picture(1); look(1, "clear");
  expect(frames()).toEqual([]); expect(recording(phone)).toEqual({ state: "paused", reason: "unknown" });
});

it("holds the recording after a paste until control is back and the page moved on, and keeps only the site", () => {
  const phone = start(all); phone.tell({ type: "control", action: "take" });
  picture(1); look(1, "clear");
  picture(2); // still waits for its look when the paste comes
  phone.tell({ type: "paste", id: "p", page: pageId, text: "private words" });
  expect(recording(phone)).toEqual({ state: "paused", reason: "paste" });
  look(2, "clear");
  const sent = program.got.at(-1)!.data as { cmd: string; text: string };
  expect(sent.text).toBe("private words");
  registry.accept(program, { type: 21, data: { browserId, pageId, cmd: sent.cmd, ok: true, marks: [{ doc: "one", entry: 1 }, { doc: "one", entry: 2 }] } });
  expect(phone.results()).toEqual([{ type: "result", id: "p", ok: true }]);
  registry.accept(program, { type: 2, data: { ...page, url: "https://example.test/find?q=private+words", title: "private words" } });
  picture(3); look(3, "clear", "two", 3);
  expect(recording(phone)).toEqual({ state: "paused", reason: "paste" });
  expect(frames()).toEqual([1000]);
  phone.tell({ type: "control", action: "release" });
  expect(recording(phone)).toEqual({ state: "on", reason: null });
  // The still page sends no new picture; the one it rests on is kept now.
  expect(frames()).toEqual([1000, 3000]);
  // Back at the entry that got the text, whether Chromium kept the document or loads it again.
  picture(4); look(4, "clear", "three", 2);
  expect(recording(phone)).toEqual({ state: "paused", reason: "paste" });
  expect(frames()).toEqual([1000, 3000]);
  const { navigations } = registry.recordings!.index(browserId).meta;
  expect(navigations.at(-1)).toMatchObject({ url: "https://example.test", title: "" });
  expect(JSON.stringify(registry.recordings!.index(browserId).meta)).not.toMatch(/private/);
});

it("refuses a paste that is too long or meant for another page, and does not carry one out after control is lost", () => {
  const phone = start(all);
  const paste = (id: string, text: string, target = pageId) => phone.tell({ type: "paste", id, page: target, text });
  paste("none", "x");
  phone.tell({ type: "control", action: "take" });
  paste("long", "é".repeat(16_385)); paste("other", "x", "page_other");
  expect(program.got).toEqual([]);
  paste("fits", "é".repeat(16_384));
  expect(program.got).toHaveLength(1);
  phone.tell({ type: "control", action: "release" });
  expect(program.got.at(-1)).toMatchObject({ type: 22, data: { cmd: (program.got[0].data as { cmd: string }).cmd } });
  expect(phone.results()).toEqual([
    { type: "result", id: "none", ok: false, code: "take-control" }, { type: "result", id: "long", ok: false, code: "too-long" }, { type: "result", id: "other", ok: false, code: "page-changed" },
  ]);
});
