// A raw byte pipe to a computer's Hook. Local talks to the Unix socket;
// remote rides a fresh SSH process, so either can carry one HTTP request or
// one WebSocket.
import { spawn } from "node:child_process";
import { request, type IncomingHttpHeaders } from "node:http";
import { connect } from "node:net";
import path from "node:path";
import { Duplex } from "node:stream";
import { WebSocket } from "ws";
import type { Computer, HookRequest, HookResponse, HookWebSocket, OpenHookPipe } from "./contract.js";
import { channelPool, persistentChannelPool } from "./channel-pool.js";
import { bridgeRoot, gatewayCommand, masterKey } from "./hosts.js";
import { recordHttp, recordWebSocket } from "./trace.js";

const MAX_BODY = 16 * 1024 * 1024;
const REQUEST_TIMEOUT = 60_000;
const HANDSHAKE_TIMEOUT = 20_000;

/** Open pipes to other computers that carry no request now, by computer. A new one costs an SSH channel and a
 * process over there, several times what most answers take, so the next request takes one of these. */
const idlePipes = new Map<string, Duplex[]>();
/** When each of them is closed: a second before the Hook would. */
const idleTimers = new WeakMap<Duplex, ReturnType<typeof setTimeout>>();
/** Kept per computer: as many as one click asks at once. Each holds a channel of the pool. */
const MAX_IDLE_PIPES = 8;

function takeIdlePipe(key: string): Duplex | undefined {
  const pipe = idlePipes.get(key)?.pop();
  if (pipe) clearTimeout(idleTimers.get(pipe));
  return pipe;
}

/** Keep `pipe` for the next request, for as long as the Hook keeps it (`seconds`, from its Keep-Alive header). */
function keepIdlePipe(key: string, pipe: Duplex, seconds: number): void {
  const list = idlePipes.get(key) ?? [];
  if (pipe.destroyed || seconds < 2 || list.length >= MAX_IDLE_PIPES) { pipe.destroy(); return; }
  idlePipes.set(key, list);
  if (!idleTimers.has(pipe)) {
    pipe.once("close", () => {
      clearTimeout(idleTimers.get(pipe));
      const at = list.indexOf(pipe);
      if (at >= 0) list.splice(at, 1);
    });
    pipe.once("end", () => pipe.destroy());
    pipe.on("error", () => undefined); // it may break while nobody asks anything of it
  }
  const timer = setTimeout(() => pipe.destroy(), (seconds - 1) * 1000);
  timer.unref();
  idleTimers.set(pipe, timer);
  list.push(pipe);
}

export const openHookPipe: OpenHookPipe = c => openPipe(c);

function openPipe(c: Computer, signal?: AbortSignal, persistent = true): Promise<Duplex> {
  return c.local ? localPipe(signal) : remotePipe(c, persistent, signal);
}

function localPipe(signal?: AbortSignal): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const socket = connect(path.join(bridgeRoot(), "hook.sock"));
    const abort = (): void => { socket.destroy(signal?.reason); };
    signal?.addEventListener("abort", abort, { once: true });
    const cleanup = (): void => signal?.removeEventListener("abort", abort);
    socket.once("connect", () => { cleanup(); resolve(socket); });
    socket.once("error", error => { cleanup(); reject(error); });
  });
}

async function remotePipe(c: Computer, persistent: boolean, signal?: AbortSignal): Promise<Duplex> {
  // One master slot per pipe: the pool spreads the desktop's concurrent
  // channels over up to 4 connections so sshd's per-connection MaxSessions
  // (10) is never exceeded.
  const pool = persistent ? persistentChannelPool : channelPool;
  const channel = await pool.acquire(masterKey(c), { signal });
  let released = false;
  const release = (): void => { if (released) return; released = true; channel.release(); };
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      const { file, args } = gatewayCommand(c, "phren-hook v1 pipe", { slot: channel.slot });
      child = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      release();
      reject(error);
      return;
    }
    const stdout = child.stdout!;
    const stdin = child.stdin!;
    let diagnostic = "";
    let sawData = false;
    let settled = false;
    // Keep only stderr's tail: SSH explains connection failures on its last line.
    child.stderr!.on("data", (bytes: Buffer) => { diagnostic = (diagnostic + bytes.toString()).slice(-4096); });
    const pipe = new Duplex({
      read() { stdout.resume(); },
      write(chunk, encoding, callback) { stdin.write(chunk, encoding, callback); },
      final(callback) { stdin.end(callback); },
      destroy(error, callback) { child.kill(); release(); callback(error); },
    });
    stdout.on("data", chunk => { sawData = true; if (!pipe.push(chunk)) stdout.pause(); });
    stdout.on("end", () => pipe.push(null));
    stdout.on("error", error => pipe.destroy(error));
    stdin.on("error", error => pipe.destroy(error));
    child.on("error", error => { if (!settled) { settled = true; release(); reject(error); } else pipe.destroy(error); });
    child.on("spawn", () => { if (!settled) { settled = true; resolve(pipe); } });
    // SSH exiting before the first byte means the pipe never connected.
    child.on("exit", code => {
      release();
      if (code === 0 || sawData) return;
      const error = new Error(stderrLine(diagnostic) || `${c.wsl ? "wsl.exe" : "ssh"} exited with code ${code ?? "unknown"}.`);
      if (!settled) { settled = true; reject(error); } else pipe.destroy(error);
    });
  });
}

function stderrLine(diagnostic: string): string {
  return diagnostic.split(/\r?\n/).map(text => text.replace(/[\x00-\x1f\x7f]/g, " ").trim()).filter(Boolean).pop() ?? "";
}

export const hookRequest: HookRequest = async (c, method, requestPath, body, signal) => {
  try {
    const response = await requestOnce(c, method, requestPath, body, signal);
    recordHttp(c, method, requestPath, body, response);
    return response;
  } catch (error) {
    recordHttp(c, method, requestPath, body, null, error instanceof Error ? error.message : String(error));
    throw error;
  }
};

async function requestOnce(c: Computer, method: string, requestPath: string, body?: unknown, signal?: AbortSignal): Promise<HookResponse> {
  const controller = new AbortController();
  let pipe: Duplex | undefined;
  const abort = () => {
    controller.abort(signal?.reason);
    pipe?.destroy();
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(() => {
    controller.abort(new Error(pipe ? "Hook request timed out after 60 s." : "Hook request timed out waiting for a channel after 60 s."));
    pipe?.destroy(controller.signal.reason);
  }, REQUEST_TIMEOUT);
  try {
    const key = c.local ? "" : masterKey(c);
    pipe = (key && takeIdlePipe(key)) || await openPipe(c, controller.signal, false);
    controller.signal.throwIfAborted();
    const connection = pipe;
    return await new Promise<HookResponse>((resolve, reject) => {
      const fail = (error: Error) => reject(controller.signal.aborted ? controller.signal.reason : error);
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = request({
        createConnection: () => connection,
        signal: controller.signal,
        method,
        path: requestPath,
        headers: {
          Host: "phren.local",
          Connection: key ? "keep-alive" : "close",
          "X-Phren-Client": "desktop",
          ...(payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": payload.byteLength }),
        },
      }, response => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BODY) req.destroy(new Error("Hook response exceeds 16 MiB."));
          else chunks.push(chunk);
        });
        response.on("error", fail);
        if (key && response.headers.connection !== "close") connection.once("free", () =>
          keepIdlePipe(key, connection, Number(/timeout=(\d+)/.exec(String(response.headers["keep-alive"]))?.[1]) || 0));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: lowerHeaders(response.headers), body: Buffer.concat(chunks) }));
      });
      req.on("error", fail);
      req.end(payload);
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    if (controller.signal.aborted) pipe?.destroy();
  }
}

function lowerHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers))
    if (value !== undefined) out[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  return out;
}

export const hookWebSocket: HookWebSocket = async (c, requestPath, signal) => {
  const pipe = await openPipe(c, signal);
  if (signal?.aborted) { pipe.destroy(); throw signal.reason; }
  const socket = new WebSocket(`ws://phren.local${requestPath}`, {
    createConnection: () => pipe,
    perMessageDeflate: false,
    headers: { Host: "phren.local", "X-Phren-Client": "desktop" },
  });
  recordWebSocket(socket, c.name, requestPath);
  return new Promise((resolve, reject) => {
    // A Hook that accepts the connection but never answers the upgrade must not
    // hold an SSH channel (and its pool slot) forever.
    const deadline = setTimeout(() => {
      socket.terminate();
      pipe.destroy();
      reject(new Error("The Hook did not answer the WebSocket handshake in 20 s."));
    }, HANDSHAKE_TIMEOUT);
    const abandon = (): void => {
      socket.terminate();
      pipe.destroy();
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abandon, { once: true });
    const settled = (): void => { clearTimeout(deadline); signal?.removeEventListener("abort", abandon); };
    socket.once("open", settled);
    socket.once("error", settled);
    socket.once("close", settled);
    // The Hook can send its first frame in the same chunk as the handshake, before
    // the caller attaches a listener; hold frames until the caller's .then has run.
    socket.once("open", () => { socket.pause(); resolve(socket); setImmediate(() => socket.resume()); });
    socket.once("error", reject);
    socket.once("unexpected-response", (req, response) => {
      req.destroy();
      pipe.destroy();
      reject(new Error(`Hook WebSocket handshake failed with status ${response.statusCode ?? 0}.`));
    });
    socket.once("close", () => pipe.destroy());
  });
};
