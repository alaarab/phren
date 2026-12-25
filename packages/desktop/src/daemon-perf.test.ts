// The daemon's overview, proxy and startup paths: what it sends, what it lets go of, and the port it keeps.
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { Computer, DesktopServerOptions, HookResponse, MergedOverview, OverviewHub } from "./contract.js";
// @ts-expect-error plain ESM shared with the Electron shell
import { readShellState, saveShellState } from "../electron/shell-state.js";
import { createOverviewHub } from "./overview.js";
import { startServer } from "./server.js";
import { collectUsage, fetchUsage } from "./usage.js";

const TOKEN = "daemon-perf-token";
const DESK: Computer = { name: "Desk", local: true, server: "default" };
const LAPTOP: Computer = { ...DESK, name: "Laptop" };
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  vi.useRealTimers();
});

const ok = (body: unknown): HookResponse => ({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)) });

/** A hub whose frames the test sets. */
function fakeHub(first: MergedOverview) {
  const emitter = new EventEmitter();
  let merged = first;
  const hub: OverviewHub = { start() {}, stop() {}, setComputers() {}, reconnectAll() {}, current: () => merged, on: (event, fn) => { emitter.on(event, fn); } };
  return { hub, emit(next: MergedOverview) { merged = next; emitter.emit("change", next); } };
}

async function serve(options: Partial<DesktopServerOptions> = {}) {
  const server = await startServer({
    port: 0, token: TOKEN, computers: [DESK], hub: fakeHub({ computers: [] }).hub,
    hookRequest: async () => ok({}), hookWebSocket: async () => { throw new Error("no hook"); },
    attachTerminal: () => { throw new Error("no terminal"); }, ...options,
  });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await server.close(); } };
  cleanup.push(close);
  return { port: Number(new URL(server.url).port), close };
}

function open(port: number, route: string): WebSocket {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${route}`, { headers: { Cookie: `phren_desktop=${TOKEN}`, Origin: `http://localhost:${port}` } });
  ws.on("error", () => {});
  cleanup.push(() => ws.terminate());
  return ws;
}

describe("overview hub", () => {
  it("keeps an unreachable computer offline through its retries", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const hub = createOverviewHub([DESK], async () => { attempts++; throw new Error("ssh: no route"); });
    cleanup.push(() => hub.stop());
    const states: string[] = [];
    hub.on("change", (merged) => states.push(merged.computers[0].state));
    hub.start();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempts).toBeGreaterThan(4);
    expect(states[0]).toBe("connecting");
    expect(states.slice(states.indexOf("offline"))).not.toContain("connecting");
  });

  it("abandons a handshake that timed out", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const hub = createOverviewHub([DESK], (_c, _path, signal) => { signals.push(signal!); return new Promise(() => {}); });
    cleanup.push(() => hub.stop());
    hub.start();
    await vi.advanceTimersByTimeAsync(19_000);
    expect(signals[0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(signals[0].aborted).toBe(true);
  });
});

describe("quiet computers", () => {
  it("cost no frame for a heartbeat that says nothing new", async () => {
    vi.useFakeTimers();
    const hook = new EventEmitter() as EventEmitter & { terminate(): void };
    hook.terminate = () => {};
    const hub = createOverviewHub([DESK], async () => hook as unknown as WebSocket);
    cleanup.push(() => hub.stop());
    const frames: MergedOverview[] = [];
    hub.on("change", (merged) => frames.push(merged));
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    const say = async (frame: object) => { hook.emit("message", Buffer.from(JSON.stringify(frame))); await vi.advanceTimersByTimeAsync(1_000); };
    await say({ type: "overview", groups: [], phren: { version: "1", capabilities: { diff: true } } });
    const before = frames.length;
    for (let i = 0; i < 5; i++) await say({ type: "heartbeat", phren: { version: "1", capabilities: { diff: true } } });
    expect(frames.length).toBe(before);
    await say({ type: "heartbeat", phren: { version: "2", capabilities: { diff: true } } });
    expect(frames.length).toBe(before + 1);
    expect(frames.at(-1)!.computers[0].overview!.phren).toMatchObject({ version: "2" });
  });
});

describe("terminal output", () => {
  /** A program that prints a block whenever it is read. */
  async function flood(query: string) {
    let print: (data: string) => void = () => {};
    const calls: string[] = [];
    const { port } = await serve({ attachTerminal: () => ({ write() {}, resize() {}, onData: (fn) => { print = fn; }, onExit() {}, kill() {},
      pause: () => { calls.push("pause"); }, resume: () => { calls.push("resume"); } }) });
    const ws = open(port, `/pty?computer=Desk${query}`);
    let got = 0;
    ws.on("message", (data) => { got += String(data).length; });
    await new Promise((done) => ws.once("open", done));
    return { ws, calls, print: (n: number) => print("x".repeat(n)), got: () => got };
  }

  it("stops the program while the page has too much left to draw", async () => {
    const { ws, calls, print, got } = await flood("&ack=1");
    for (let i = 0; i < 9; i++) print(64 * 1024);
    expect(calls).toEqual(["pause"]);
    await vi.waitFor(() => expect(got()).toBe(9 * 64 * 1024));
    ws.send(JSON.stringify({ type: "ack", chars: 64 * 1024 }));
    await new Promise((done) => setTimeout(done, 50));
    expect(calls).toEqual(["pause"]);
    ws.send(JSON.stringify({ type: "ack", chars: 8 * 64 * 1024 }));
    await vi.waitFor(() => expect(calls).toEqual(["pause", "resume"]));
  });

  it("never waits for a page that does not acknowledge", async () => {
    const { calls, print } = await flood("");
    for (let i = 0; i < 20; i++) print(64 * 1024);
    expect(calls).toEqual([]);
  });
});

describe("overview socket", () => {
  it("gives a client that fell behind the newest overview, not every one it missed", async () => {
    const pad = "x".repeat(1024 * 1024);
    const frame = (n: number): MergedOverview => ({ computers: [{ computer: "Desk", state: "online", error: `${n} ${pad}` }] });
    const { hub, emit } = fakeHub(frame(0));
    const { port } = await serve({ hub });
    const ws = open(port, "/api/overview");
    const seen: number[] = [];
    ws.on("message", (data) => seen.push(parseInt((JSON.parse(String(data)) as { merged: MergedOverview }).merged.computers[0].error!, 10)));
    await vi.waitFor(() => expect(seen).toEqual([0]));
    ws.pause();
    for (let n = 1; n <= 40; n++) { emit(frame(n)); await new Promise((done) => setTimeout(done, 5)); }
    ws.resume();
    await vi.waitFor(() => expect(seen.at(-1)).toBe(40), { timeout: 5_000 });
    expect(seen.length).toBeLessThan(25);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
  });
});

describe("requests nobody waits for", () => {
  it("stops connecting to the Hook when the app closes the socket first", async () => {
    let signal: AbortSignal | undefined;
    const { port } = await serve({ hookWebSocket: (_c, _path, s) => { signal = s; return new Promise((_, reject) => s?.addEventListener("abort", () => reject(s.reason))); } });
    const ws = open(port, "/hosts/Desk/v1/transcripts");
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(signal!.aborted).toBe(false);
    ws.terminate();
    await vi.waitFor(() => expect(signal!.aborted).toBe(true));
  });

  it("reports presence only to computers that are online", async () => {
    const asked: string[] = [];
    const { hub } = fakeHub({ computers: [{ computer: "Desk", state: "online" }, { computer: "Laptop", state: "offline" }] });
    const { port } = await serve({ hub, computers: [DESK, LAPTOP], hookRequest: async (c) => { asked.push(c.name); return ok({}); } });
    const res = await fetch(`http://127.0.0.1:${port}/api/presence`, {
      method: "POST", body: "{}",
      headers: { Cookie: `phren_desktop=${TOKEN}`, "Content-Type": "application/json", "X-Phren-Desktop": "1", Origin: `http://localhost:${port}` },
    });
    expect(res.status).toBe(200);
    expect(asked).toEqual(["Desk"]);
  });

  it("aborts a usage report that timed out", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const read = fetchUsage([DESK], (_c, _m, _p, _b, s) => { signal = s; return new Promise(() => {}); });
    await vi.advanceTimersByTimeAsync(6_000);
    expect((await read).unreachable).toEqual([{ computer: "Desk", error: expect.stringContaining("timed out") }]);
    expect(signal!.aborted).toBe(true);
  });

  it("shares one usage read between callers that arrive together", async () => {
    let calls = 0;
    const request = async () => { calls++; await new Promise((done) => setTimeout(done, 20)); return ok({ accounts: [] }); };
    const at = Date.now() + 3_600_000; // past anything cached
    const [a, b] = await Promise.all([collectUsage([DESK], request, at), collectUsage([DESK], request, at)]);
    expect(calls).toBe(1);
    expect(a).toBe(b);
  });
});

describe("the port kept between launches", () => {
  it("serves on the preferred port again after a restart", async () => {
    const first = await serve();
    await first.close();
    expect((await serve({ preferPort: first.port })).port).toBe(first.port);
  });

  it("takes another port when the preferred one is in use", async () => {
    const other = createServer();
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    cleanup.push(() => new Promise((done) => other.close(done)));
    const taken = (other.address() as AddressInfo).port;
    const { port } = await serve({ preferPort: taken });
    expect(port).not.toBe(taken);
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(401);
  });

  it("remembers only a usable port and colour", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "shell-state-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "shell-state.json");
    expect(readShellState(file)).toEqual({ port: null, background: null });
    saveShellState(file, { port: 43210 });
    saveShellState(file, { background: "#000000" });
    saveShellState(file, { port: 80, background: "url(x)" });
    expect(readShellState(file)).toEqual({ port: 43210, background: "#000000" });
    writeFileSync(file, "{");
    expect(readShellState(file)).toEqual({ port: null, background: null });
  });
});
