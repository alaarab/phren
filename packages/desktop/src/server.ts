// HTTP + WebSocket server for the Phren desktop phase 0 spike.
import { childrenOf, noCrashImage, noCrashImageOf } from "@phren/cli/bridge/crash-image";
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createReadStream, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import type { Computer, HookRequest, MergedOverview, StartServer, TerminalSession } from "./contract.js";
import { ACTIONS, loadKeyConfig } from "./keys-config.js";
import { masterPids } from "./hosts.js";
import { linkComputer, revokeComputer } from "./keys.js";
import { nodeExtensionsEnabled, rehStatus, setNodeExtensionsEnabled, stopReh } from "./reh.js";
import { isolation } from "./reh-sandbox.js";
import { loadQuotaConfig, updateQuotaConfig } from "./quota-config.js";
import { collectUsage } from "./usage.js";
import { listTraces, startTrace, stopTrace, traceStatus } from "./trace.js";
import { closeAllPreviews, closePreview, listPreviews, openPreview } from "./web-preview.js";
import { MemoryHttpError, createMemoryService, type ReviewActionBody } from "./memory.js";
import {
  ExtensionError,
  extensionFilePath,
  installFromOpenVsx,
  listExtensions,
  searchOpenVsx,
  setEnabled,
  syncNodeExtensions,
  uninstall,
} from "./extensions.js";

const require = createRequire(import.meta.url);
// Source runs live in src/, packaged runs in dist/src/. Resolve the source
// layout directly so development servers never depend on a shared packages/ui
// symlink that another process can remove while modules are loading.
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const UI_DIR = existsSync(resolve(MODULE_DIR, "../ui/index.html"))
  ? resolve(MODULE_DIR, "../ui") : resolve(MODULE_DIR, "../../ui");
const MAX_BODY = 12 * 1024 * 1024;
const COOKIE = "phren_desktop";
const HEARTBEAT_MS = 20_000;
/** Terminal output on its way to a page that acknowledges what it has drawn: the
 * program pauses above the first and carries on below the second (characters). */
const TERM_HIGH_WATER = 512 * 1024;
/** The close code of a terminal whose connection broke, as the page's terminal.js reads it. */
const TERM_LOST = 4255;
const TERM_LOW_WATER = 64 * 1024;
const VENDOR_PREFIXES = ["/vendor/xterm/", "/vendor/addon-fit/", "/vendor/addon-webgl/", "/vendor/monaco/", "/vendor/kit/"];

/** The app's own files: only the app may frame them. Web previews
 * (<secret>.localhost) and extension frames ({{uuid}}.localhost) are the same
 * site as localhost, so the browser would send them the app's cookie in a frame
 * of the app (clickjacking); frame-ancestors keeps them out. */
export const APP_DOCUMENT_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'self'; object-src 'none'; base-uri 'self'",
  "X-Frame-Options": "SAMEORIGIN",
  "X-Content-Type-Options": "nosniff",
} as const;

/** Requests may only name the bound loopback authority; the editor and
 * extension frames additionally use `<uuid>.localhost` on public GET routes. */
function hostAllowed(host: string, port: number, allowSubdomain: boolean): boolean {
  if (host === `localhost:${port}` || host === `127.0.0.1:${port}`) return true;
  return allowSubdomain && new RegExp(`^[a-z0-9-]+\\.localhost:${port}$`).test(host);
}

/** Whether a non-GET/HEAD request may write: JSON body (or an empty DELETE),
 * the desktop header, and a same-origin hint. Exported for tests. */
export function writeAllowed(req: IncomingMessage, port: number): boolean {
  const method = (req.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return true;
  const headers = req.headers;
  const contentType = typeof headers["content-type"] === "string" ? headers["content-type"].toLowerCase() : "";
  const hasBody =
    (typeof headers["content-length"] === "string" && headers["content-length"] !== "0") ||
    headers["transfer-encoding"] !== undefined;
  const json = contentType.startsWith("application/json");
  if (contentType && !json) return false;
  if (!json && !(method === "DELETE" && !hasBody)) return false;
  if (headers["x-phren-desktop"] !== "1") return false;
  if (headers["sec-fetch-site"] === "same-origin") return true;
  const origin = headers["origin"];
  return origin === `http://localhost:${port}` || origin === `http://127.0.0.1:${port}`;
}

/** The Origin to echo on the public routes, when it is the app or a subdomain. */
function publicCorsOrigin(req: IncomingMessage, port: number): string | null {
  const origin = req.headers.origin;
  if (typeof origin !== "string") return null;
  if (origin === `http://localhost:${port}` || origin === `http://127.0.0.1:${port}`) return origin;
  return new RegExp(`^http://[a-z0-9-]+\\.localhost:${port}$`).test(origin) ? origin : null;
}

function corsHeaders(req: IncomingMessage, port: number, allowNull = false): Record<string, string> {
  const headers: Record<string, string> = { Vary: "Origin" };
  // VS Code's extension host fetches extension files from a sandboxed frame,
  // whose Origin is "null"; those files are public Open VSX content.
  const origin = allowNull && req.headers.origin === "null" ? "null" : publicCorsOrigin(req, port);
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function rawToBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** Ping a socket and terminate it after two missed pongs; returns a stopper. */
function startHeartbeat(socket: WebSocket): () => void {
  let missed = 0;
  const onPong = () => {
    missed = 0;
  };
  socket.on("pong", onPong);
  const timer = setInterval(() => {
    if (missed >= 2) {
      socket.terminate();
      return;
    }
    missed += 1;
    try {
      socket.ping();
    } catch {
      // Socket is already closing.
    }
  }, HEARTBEAT_MS);
  return () => {
    clearInterval(timer);
    socket.off("pong", onPong);
  };
}

function tokenEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function readCookie(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function shortMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return Buffer.from(text).subarray(0, 120).toString("utf8");
}

function intParam(value: string | null, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function safeJoin(baseDir: string, rel: string): string | null {
  const full = resolve(baseDir, rel);
  return full === baseDir || full.startsWith(baseDir + sep) ? full : null;
}

function packageDir(pkg: string): string | null {
  try {
    return dirname(require.resolve(`${pkg}/package.json`));
  } catch {
    // Packages whose "exports" hide package.json (monaco-editor): resolve the
    // entry point and walk up to the package folder.
    try {
      let dir = dirname(require.resolve(pkg));
      while (dir !== dirname(dir) && !existsSync(join(dir, "package.json"))) dir = dirname(dir);
      return existsSync(join(dir, "package.json")) ? dir : null;
    } catch {
      return null;
    }
  }
}

function vendorDirs(prefix: string): string[] {
  if (prefix === "/vendor/xterm/") {
    const dir = packageDir("@xterm/xterm");
    return dir ? [join(dir, "lib"), join(dir, "css")] : [];
  }
  if (prefix === "/vendor/kit/") {
    // @phren/desktop-kit's compiled ES modules: transcripts, timeline, tool cards.
    const dir = packageDir("@phren/desktop-kit");
    return dir ? [join(dir, "dist")] : [];
  }
  if (prefix === "/vendor/monaco/") {
    // Monaco's prebuilt browser bundle (AMD loader, editor, workers, codicon font).
    const dir = packageDir("monaco-editor");
    return dir ? [join(dir, "min")] : [];
  }
  const pkg = prefix === "/vendor/addon-fit/" ? "@xterm/addon-fit" : "@xterm/addon-webgl";
  const dir = packageDir(pkg);
  return dir ? [join(dir, "lib")] : [];
}

function resolveStatic(pathname: string): string | null {
  if (pathname === "/vendor/git-hosts.json") return require.resolve("@phren/cli/git-hosts.json");
  if (pathname === "/") return join(UI_DIR, "index.html");
  if (pathname === "/vendor/phren-graph.js") {
    // The CLI's 3D memory graph renderer (packages/cli/browser/graph), built by the CLI.
    const dir = packageDir("@phren/cli");
    const file = dir ? join(dir, "dist", "memory-ui-graph.runtime.js") : null;
    return file && existsSync(file) ? file : null;
  }
  const prefix = VENDOR_PREFIXES.find((p) => pathname.startsWith(p));
  if (prefix) {
    const rel = pathname.slice(prefix.length);
    for (const dir of vendorDirs(prefix)) {
      const full = safeJoin(dir, rel);
      if (full && existsSync(full)) return full;
    }
    return null;
  }
  if (pathname.startsWith("/editor-host/")) {
    // The Vite-built VS Code editor host (packages/desktop-editor).
    const full = safeJoin(join(UI_DIR, "editor-host"), pathname.slice("/editor-host/".length));
    return full && existsSync(full) ? full : null;
  }
  // UI files, including the shell/ and sections/ folders; safeJoin keeps them inside UI_DIR.
  if (!/^(?:[\w-]+\/)*[\w.-]+\.(js|css|html|md|json)$/.test(pathname.slice(1))) return null;
  return safeJoin(UI_DIR, pathname.slice(1));
}

function contentType(file: string): string {
  switch (extname(file).toLowerCase()) {
    case ".html": return "text/html; charset=utf-8";
    case ".js":
    case ".mjs": return "text/javascript; charset=utf-8";
    case ".css": return "text/css; charset=utf-8";
    case ".md": return "text/markdown; charset=utf-8";
    case ".json":
    case ".map": return "application/json; charset=utf-8";
    case ".ttf": return "font/ttf";
    case ".woff": return "font/woff";
    case ".woff2": return "font/woff2";
    case ".wasm": return "application/wasm";
    case ".png": return "image/png";
    case ".svg": return "image/svg+xml";
    default: return "application/octet-stream";
  }
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find((h) => h.toLowerCase() === name);
  return key ? headers[key] : undefined;
}

function parseHostPath(pathname: string): { name: string; hookPath: string } | null {
  const rest = pathname.slice("/hosts/".length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  // A malformed escape is an unknown computer, never a throw: the WebSocket
  // path calls this outside any catch.
  try {
    return { name: decodeURIComponent(rest.slice(0, slash)), hookPath: rest.slice(slash) };
  } catch {
    return null;
  }
}


// Buffer the request body, discarding it past the cap instead of growing memory.
async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    if (overflow) continue;
    size += buf.length;
    if (size > MAX_BODY) {
      overflow = true;
      chunks.length = 0;
    } else {
      chunks.push(buf);
    }
  }
  return overflow ? null : Buffer.concat(chunks);
}

const listenOn = (server: Server, port: number, host: string) =>
  new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(port, host, () => {
      server.off("error", fail);
      done();
    });
  });

/**
 * Listens on 127.0.0.1 and ::1 at one port. The app is addressed as
 * `localhost`, which Chromium may resolve to either loopback; a port held on
 * only one of them leaves the other free for any local process to take and
 * receive the token and cookie (security scan 2026-11-10). With no IPv6
 * loopback nothing can listen there. When ::1 is taken at a port the OS
 * picked, another port is tried; at a fixed port the daemon refuses to start.
 * Returns the port and whether ::1 is held.
 */
export async function listenLoopback(v4: Server, v6: Server, port: number): Promise<{ port: number; ipv6: boolean }> {
  for (let attempt = 0; ; attempt++) {
    await listenOn(v4, port, "127.0.0.1");
    const bound = (v4.address() as AddressInfo).port;
    try {
      await listenOn(v6, bound, "::1");
      return { port: bound, ipv6: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT") return { port: bound, ipv6: false };
      await new Promise<void>((done) => v4.close(() => done()));
      if (code !== "EADDRINUSE" || port !== 0 || attempt >= 4)
        throw new Error(`Port ${bound} is taken on the IPv6 loopback (::1); Phren desktop will not serve its token where another process could receive it.`);
    }
  }
}

/** `listenLoopback` at `prefer` when it is free on both loopbacks, else at any
 * free port. The app keeps its port between launches: the UI's settings, drafts
 * and open tabs live in localStorage, which the browser keys by origin. */
async function listenPreferred(v4: Server, v6: Server, port: number, prefer?: number): Promise<{ port: number; ipv6: boolean }> {
  if (port === 0 && prefer) {
    // A daemon that is just closing (the app restarting for an update) frees it within moments.
    for (let attempt = 0; attempt < 5; attempt++) {
      try { return await listenLoopback(v4, v6, prefer); } catch { /* taken */ }
      await new Promise((done) => setTimeout(done, 100));
    }
  }
  return listenLoopback(v4, v6, port);
}

/** This process first, so that what it starts from now on inherits it; then the connections that are opening, then the open ones. */
async function keepsNoCrashImage(computer: Computer): Promise<boolean> {
  return await noCrashImage() && await noCrashImageOf(await childrenOf(["ssh"]))
    && await masterPids(computer).then((pids) => noCrashImageOf(pids), () => false);
}

export const startServer: StartServer = async (o) => {
  // Browser aborts settle fetch before SSH teardown finishes. Keep the shared
  // memory-search slots until hookRequest itself settles, across all queries.
  let memorySearches = 0;
  const memoryWaiters = new Set<() => void>();
  const proxyRequest: HookRequest = async (computer, method, requestPath, body, signal) => {
    const memorySearch = method === "GET" && /^\/v1\/projects\/[^/]+\/memory\/search(?:\?|$)/.test(requestPath);
    if (!memorySearch) return o.hookRequest(computer, method, requestPath, body, signal);
    while (memorySearches >= 4) {
      signal?.throwIfAborted();
      await new Promise<void>((resolve) => {
        const wake = () => {
          memoryWaiters.delete(wake);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        memoryWaiters.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
      });
    }
    signal?.throwIfAborted();
    memorySearches++;
    try { return await o.hookRequest(computer, method, requestPath, body, signal); }
    finally {
      memorySearches--;
      for (const wake of memoryWaiters) wake();
    }
  };

  /** Overview clients; true while a frame is still being written and a newer one waits. */
  const overviewSockets = new Map<WebSocket, { writing: boolean; stale: boolean }>();
  const liveSockets = new Set<WebSocket>();
  const openHooks = new Set<WebSocket>();
  const terminals = new Map<WebSocket, TerminalSession>();
  const presence = new Map<string, { sentAt: number; unsupportedUntil: number }>();
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  let boundPort = o.port;

  const unauthorized = (res: ServerResponse) => {
    res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("unauthorized");
  };

  const sendJson = (res: ServerResponse, body: unknown, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const sendError = (res: ServerResponse, err: unknown) => {
    sendJson(res, { error: shortMessage(err) }, err instanceof ExtensionError ? err.status : 500);
  };

  const readJson = async (req: IncomingMessage): Promise<unknown> => {
    const buf = await readBody(req);
    if (buf === null) throw new ExtensionError(413, "payload too large");
    if (buf.length === 0) return {};
    try {
      return JSON.parse(buf.toString("utf8"));
    } catch {
      throw new ExtensionError(400, "invalid JSON");
    }
  };

  const overviewFrame = (merged: MergedOverview) => JSON.stringify({ type: "overview", merged });

  // Each frame replaces the last, so a client that is slow to read gets the
  // newest one once it catches up, never a queue of outdated ones.
  const sendOverview = (ws: WebSocket, frame: string) => {
    const state = overviewSockets.get(ws);
    if (!state || ws.readyState !== WebSocket.OPEN) return;
    if (state.writing) { state.stale = true; return; }
    state.writing = true;
    state.stale = false;
    ws.send(frame, () => {
      state.writing = false;
      if (state.stale) sendOverview(ws, overviewFrame(o.hub.current()));
    });
  };

  const rejectUpgrade = (socket: Duplex, status: number, text: string) => {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };

  const accept = (req: IncomingMessage, socket: Duplex, head: Buffer, onOpen: (ws: WebSocket) => void) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      liveSockets.add(ws);
      ws.on("close", () => liveSockets.delete(ws));
      // A bad frame (one over maxPayload, say) is emitted as 'error': unheard,
      // it would throw and take down the daemon with every session.
      ws.on("error", () => ws.terminate());
      onOpen(ws);
    });
  };

  const attachOverview = (ws: WebSocket) => {
    overviewSockets.set(ws, { writing: false, stale: false });
    ws.on("close", () => overviewSockets.delete(ws));
    sendOverview(ws, overviewFrame(o.hub.current()));
  };

  const attachHost = async (ws: WebSocket, pathname: string, search: string) => {
    const parsed = parseHostPath(pathname);
    const computer = parsed && o.computers.find((c) => c.name === parsed.name);
    if (!parsed || !computer) {
      ws.close(1008, "unknown computer");
      return;
    }
    // Attach the browser listeners before the Hook connects, buffering frames
    // so nothing typed during the handshake is lost.
    const buffered: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];
    const stopBrowserPing = startHeartbeat(ws);
    let hook: WebSocket | null = null;
    let browserClosed = false;
    const connecting = new AbortController();

    ws.on("message", (data, isBinary) => {
      if (hook && hook.readyState === WebSocket.OPEN) hook.send(data, { binary: isBinary });
      else if (buffered.length < 256) buffered.push({ data, isBinary });
    });
    ws.on("close", () => {
      browserClosed = true;
      stopBrowserPing();
      connecting.abort(new Error("The app closed this connection."));
      if (hook) {
        openHooks.delete(hook);
        hook.close();
      }
    });

    try {
      hook = await o.hookWebSocket(computer, parsed.hookPath + search, connecting.signal);
    } catch (err) {
      ws.close(1011, shortMessage(err));
      return;
    }
    const hookSocket = hook;
    if (browserClosed || ws.readyState !== WebSocket.OPEN) {
      hookSocket.close();
      return;
    }
    openHooks.add(hookSocket);
    const stopHookPing = startHeartbeat(hookSocket);
    hookSocket.on("message", (data, isBinary) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: isBinary });
    });
    hookSocket.on("close", () => {
      openHooks.delete(hookSocket);
      stopHookPing();
      if (ws.readyState === WebSocket.OPEN) ws.close();
    });
    hookSocket.on("error", (err) => {
      openHooks.delete(hookSocket);
      stopHookPing();
      if (ws.readyState === WebSocket.OPEN) ws.close(1011, shortMessage(err));
    });
    for (const frame of buffered) hookSocket.send(frame.data, { binary: frame.isBinary });
    buffered.length = 0;
  };

  const attachPty = (ws: WebSocket, url: URL) => {
    const computer = o.computers.find((c) => c.name === url.searchParams.get("computer"));
    if (!computer) {
      ws.close(1008, "unknown computer");
      return;
    }
    const server = url.searchParams.get("server") ?? computer.server;
    const cols = intParam(url.searchParams.get("cols"), 120);
    const rows = intParam(url.searchParams.get("rows"), 32);
    let term: TerminalSession;
    try {
      const folder = url.searchParams.get("folder");
      if (folder !== null) {
        if (!o.attachShell) throw new Error("shells are not available");
        term = o.attachShell(computer, folder, cols, rows);
      } else {
        term = o.attachTerminal(computer, server, cols, rows, url.searchParams.get("pane") ?? undefined);
      }
    } catch (err) {
      ws.close(1011, shortMessage(err));
      return;
    }
    terminals.set(ws, term);
    // A program printing faster than the page draws would pile up in the page, and
    // Ctrl-C would show only once all of it was drawn.
    const acks = url.searchParams.get("ack") === "1";
    let undrawn = 0;
    let paused = false;
    term.onData((data) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(data);
      if (!acks) return;
      undrawn += data.length;
      if (!paused && undrawn > TERM_HIGH_WATER) { paused = true; term.pause?.(); }
    });
    term.onExit((code) => {
      // ssh's own 255: the connection is gone, not the shell's end, so the page connects again.
      if (ws.readyState === WebSocket.OPEN) ws.close(code === 255 && !computer.local ? TERM_LOST : 1000);
    });
    ws.on("message", (data, isBinary) => {
      // Binary frames are always input; text frames are control JSON only and
      // are never written to the terminal.
      if (isBinary) {
        term.write(rawToBuffer(data).toString("utf8"));
        return;
      }
      try {
        const msg = JSON.parse(rawToBuffer(data).toString("utf8")) as { type?: string; cols?: number; rows?: number; chars?: number };
        if (msg.type === "resize") {
          term.resize(intParam(String(msg.cols), cols), intParam(String(msg.rows), rows));
        } else if (msg.type === "busy") {
          // Binary, so it can never be taken for the terminal's output.
          const answer = (busy?: boolean) => { if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.from(JSON.stringify({ busy: busy ?? null }))); };
          void Promise.resolve(term.busy?.()).then(answer, () => answer());
        } else if (msg.type === "ack") {
          undrawn = Math.max(0, undrawn - intParam(String(msg.chars), 0));
          if (paused && undrawn < TERM_LOW_WATER) { paused = false; term.resume?.(); }
        }
      } catch {
        // Ignore malformed control frames.
      }
    });
    ws.on("close", () => {
      terminals.delete(ws);
      term.kill();
    });
  };

  // One mirror per computer, shared by every Memory-section request so the 10 s
  // sync throttle and the blob-sha map survive across polls.
  const memory = createMemoryService({ hookRequest: o.hookRequest, computers: o.computers });

  const handleHttp = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
    const pathname = url.pathname;
    const publicGet = req.method === "GET" && (pathname.startsWith("/editor-host/") || pathname.startsWith("/extension-files/"));
    if (!hostAllowed(req.headers.host ?? "", boundPort, publicGet)) {
      res.writeHead(421, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("misdirected");
      return;
    }

    const queryToken = url.searchParams.get("token");
    // The app lives on localhost only: web previews are served on 127.0.0.1, so its
    // host-only cookie must never be set for 127.0.0.1 (cookies ignore ports).
    if (queryToken && (req.headers.host ?? "").startsWith("127.0.0.1:")) {
      res.writeHead(302, { Location: `http://localhost:${boundPort}/?token=${encodeURIComponent(queryToken)}` });
      res.end();
      return;
    }
    if (queryToken && tokenEqual(queryToken, o.token)) {
      res.writeHead(302, {
        "Set-Cookie": `${COOKIE}=${o.token}; HttpOnly; SameSite=Strict; Path=/`,
        Location: "/",
      });
      res.end();
      return;
    }
    // The editor bundle is public code. The extension host frame loads it from
    // its own {{uuid}}.localhost origin, which carries no cookie.
    if (req.method === "GET" && pathname.startsWith("/editor-host/")) {
      const file = resolveStatic(pathname);
      if (!file || !existsSync(file)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...corsHeaders(req, boundPort) });
        res.end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": contentType(file), "Cross-Origin-Resource-Policy": "cross-origin", ...corsHeaders(req, boundPort) });
      createReadStream(file).on("error", () => res.destroy()).pipe(res);
      return;
    }
    // Installed extensions' files are public Open VSX content. VS Code's
    // extension host fetches them from a sandboxed frame that has no origin and
    // sends no cookie, so they are served read-only without the token.
    if (req.method === "GET" && pathname.startsWith("/extension-files/")) {
      const rest = pathname.slice("/extension-files/".length);
      const slash = rest.indexOf("/");
      let file: string | null = null;
      try { file = slash < 0 ? null : extensionFilePath(decodeURIComponent(rest.slice(0, slash)), decodeURIComponent(rest.slice(slash + 1))); } catch { file = null; }
      if (!file || !existsSync(file)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...corsHeaders(req, boundPort, true) });
        res.end("not found");
        return;
      }
      // This route answers on the app's own origin without the cookie check, so an
      // extension's HTML or SVG opened here as a document must not run script with
      // the app's privileges: sandbox it into an opaque origin.
      const type = contentType(file);
      const documentType = type.startsWith("text/html") || type.startsWith("image/svg+xml");
      res.writeHead(200, {
        "Content-Type": type,
        "Cache-Control": "no-store",
        ...(documentType ? { "Content-Security-Policy": "sandbox", "X-Content-Type-Options": "nosniff" } : {}),
        ...corsHeaders(req, boundPort, true),
      });
      createReadStream(file).on("error", () => res.destroy()).pipe(res);
      return;
    }
    const cookie = readCookie(req, COOKIE);
    if (!cookie || !tokenEqual(cookie, o.token)) {
      unauthorized(res);
      return;
    }
    if (!writeAllowed(req, boundPort)) {
      sendJson(res, { error: "forbidden" }, 403);
      return;
    }

    if (pathname === "/api/computers") {
      const computers = o.computers.map((c) => ({
        name: c.name,
        local: c.local,
        address: c.address,
        username: c.username,
        port: c.port,
        server: c.server,
        wsl: c.wsl,
      }));
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(computers));
      return;
    }

    if (pathname === "/api/computers/link" && req.method === "POST") {
      try {
        const body = (await readJson(req)) as { host?: unknown; name?: unknown; server?: unknown };
        if (typeof body.host !== "string" || !body.host.trim()) throw new ExtensionError(400, "An ssh host or user@host is required.");
        if (body.name !== undefined && typeof body.name !== "string") throw new ExtensionError(400, "name must be a string.");
        if (body.server !== undefined && typeof body.server !== "string") throw new ExtensionError(400, "server must be a string.");
        const computer = await linkComputer(body.host.trim(), { name: body.name || undefined, server: body.server || undefined });
        sendJson(res, computer);
      } catch (err) {
        sendError(res, err);
      }
      return;
    }

    if (pathname === "/api/computers/revoke" && req.method === "POST") {
      try {
        const body = (await readJson(req)) as { name?: unknown };
        if (typeof body.name !== "string" || !body.name.trim()) throw new ExtensionError(400, "A computer name is required.");
        const { remote } = await revokeComputer(body.name.trim());
        sendJson(res, { remote });
      } catch (err) {
        sendError(res, err);
      }
      return;
    }

    if (pathname === "/api/layout" && (req.method ?? "GET") === "GET") {
      // A Herdr tab's pane layout around one pane: this computer asks Herdr
      // directly, others through their Hook's /v1/workspaces/layout.
      const computer = o.computers.find((c) => c.name === url.searchParams.get("computer"));
      const server = url.searchParams.get("server") ?? "default";
      const pane = url.searchParams.get("pane") ?? "";
      if (!computer || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(server) || !/^[A-Za-z0-9_:.-]{1,100}$/.test(pane)) {
        sendJson(res, { error: "Invalid computer, server or pane." }, 400);
        return;
      }
      try {
        if (computer.local) {
          const out = await new Promise<string>((resolveOut, rejectOut) => {
            execFile("herdr", ["--session", server, "pane", "layout", "--pane", pane], { timeout: 5_000 }, (err, stdout) => err ? rejectOut(err) : resolveOut(stdout));
          });
          sendJson(res, { layout: (JSON.parse(out) as { result?: { layout?: unknown } }).result?.layout ?? null });
        } else {
          const r = await o.hookRequest(computer, "GET", `/v1/workspaces/layout?server=${encodeURIComponent(server)}&pane=${encodeURIComponent(pane)}`);
          res.writeHead(r.status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(r.body);
        }
      } catch (err) {
        sendJson(res, { error: shortMessage(err) }, 502);
      }
      return;
    }

    if (pathname === "/api/presence" && req.method === "POST") {
      // The owner is using the desktop: tell each online Hook to hold approval
      // alerts to the phone (desk first). At most every 20 s per computer.
      const now = Date.now();
      // One known to be unreachable is skipped: asking would only hold an SSH attempt open.
      const down = new Set(o.hub.current().computers.filter((c) => c.state !== "online").map((c) => c.computer));
      for (const c of o.computers) {
        if (down.has(c.name)) continue;
        const state = presence.get(c.name) ?? { sentAt: 0, unsupportedUntil: 0 };
        presence.set(c.name, state);
        if (now - state.sentAt < 20_000 || now < state.unsupportedUntil) continue;
        state.sentAt = now;
        void o.hookRequest(c, "POST", "/v1/push/presence", { activeForMs: 60_000 })
          .then((r) => { if (r.status === 404 || r.status === 400) state.unsupportedUntil = now + 10 * 60_000; })
          .catch(() => {});
      }
      sendJson(res, { ok: true });
      return;
    }

    if (pathname === "/api/overview") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(o.hub.current()));
      return;
    }

    if (pathname === "/api/usage" && (req.method ?? "GET") === "GET") {
      // The titlebar rings: every computer's account usage, merged by account
      // and cached for a minute so a polling UI never storms the Hooks.
      try {
        sendJson(res, await collectUsage(o.computers, o.hookRequest));
      } catch (err) {
        sendError(res, err);
      }
      return;
    }

    // The Memory section and the graph read one computer's store through the
    // CLI's own parsers; a remote computer is a synced mirror, and a review
    // mutation uploads only the files it changed.
    const memoryError = (err: unknown) => {
      if (err instanceof MemoryHttpError) sendJson(res, { error: err.message }, err.status);
      else sendError(res, err);
    };

    if (pathname.startsWith("/api/memory/")) {
      try {
        const rest = pathname.slice("/api/memory/".length);
        const slash = rest.indexOf("/");
        if (slash <= 0) throw new MemoryHttpError(404, "not found");
        const name = decodeURIComponent(rest.slice(0, slash));
        const sub = rest.slice(slash + 1);
        const computer = o.computers.find((c) => c.name === name);
        if (!computer) throw new MemoryHttpError(404, "unknown computer");
        const project = url.searchParams.get("project");
        if (sub === "review" && req.method === "POST") {
          sendJson(res, await memory.reviewAction(computer, (await readJson(req)) as ReviewActionBody));
        } else if (sub === "schedules" && req.method === "POST") {
          sendJson(res, await memory.saveSchedule(computer, (await readJson(req)) as { project?: unknown; id?: unknown; schedule?: unknown; original?: unknown }));
        } else if (sub === "findings" && req.method === "POST") {
          sendJson(res, await memory.addFinding(computer, (await readJson(req)) as { project?: unknown; text?: unknown }));
        } else if (sub === "notes/remove" && req.method === "POST") {
          sendJson(res, await memory.removeNote(computer, (await readJson(req)) as { project?: unknown; id?: unknown; original?: unknown }));
        } else if (sub === "delete" && req.method === "POST") {
          const body = (await readJson(req)) as { path?: unknown; sha?: unknown };
          sendJson(res, await memory.deleteStoreFile(computer,
            typeof body.path === "string" ? body.path : "",
            typeof body.sha === "string" ? body.sha : ""));
        } else if (sub === "projects") {
          sendJson(res, await memory.projects(computer));
        } else if (sub === "findings") {
          sendJson(res, await memory.findings(computer, project));
        } else if (sub === "review") {
          sendJson(res, await memory.review(computer, project));
        } else if (sub === "notes") {
          sendJson(res, await memory.notes(computer, project));
        } else if (sub === "topics") {
          sendJson(res, await memory.topics(computer, project));
        } else if (sub === "truths") {
          sendJson(res, await memory.truths(computer, project));
        } else {
          throw new MemoryHttpError(404, "not found");
        }
      } catch (err) {
        memoryError(err);
      }
      return;
    }

    if (pathname.startsWith("/api/graph/")) {
      try {
        const name = decodeURIComponent(pathname.slice("/api/graph/".length));
        const computer = o.computers.find((c) => c.name === name);
        if (!computer) throw new MemoryHttpError(404, "unknown computer");
        sendJson(res, await memory.graph(computer, url.searchParams.get("project")));
      } catch (err) {
        memoryError(err);
      }
      return;
    }

    if (pathname === "/api/reh") {
      // The Node extension host: started lazily, address and token for the editor.
      try { await syncNodeExtensions(); } catch { /* still start it */ }
      const status = await rehStatus();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(status));
      return;
    }

    if (pathname === "/api/settings/quota-warning") {
      try {
        if (req.method === "GET") sendJson(res, await loadQuotaConfig());
        else if (req.method === "POST") {
          const body = await readJson(req);
          let update;
          try { update = updateQuotaConfig(body); }
          catch { throw new ExtensionError(400, "Invalid quota warning update."); }
          sendJson(res, await update);
        } else sendJson(res, { error: "method not allowed" }, 405);
      } catch (error) { sendError(res, error); }
      return;
    }

    if (pathname === "/api/keys") {
      // Read on every request so "reload key settings" picks up edits.
      const config = await loadKeyConfig();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ...config, actions: ACTIONS }));
      return;
    }

    if (pathname === "/api/trace" && (req.method ?? "GET") === "GET") {
      sendJson(res, { status: traceStatus(), traces: listTraces() });
      return;
    }

    if (pathname === "/api/trace/start" && req.method === "POST") {
      try {
        const body = (await readJson(req)) as { computers?: unknown };
        let computers: string[];
        if (body.computers === undefined) {
          computers = o.computers.map((c) => c.name);
        } else if (Array.isArray(body.computers) && body.computers.every((n) => typeof n === "string")) {
          computers = body.computers as string[];
        } else {
          throw new ExtensionError(400, "computers must be a list of computer names.");
        }
        const started = startTrace({ computers });
        // Reopen the overview streams so the recording starts with each
        // computer's session list; a replay without it would show nothing.
        o.hub.reconnectAll();
        sendJson(res, { ...started, status: traceStatus() });
      } catch (err) {
        sendError(res, err);
      }
      return;
    }

    if (pathname === "/api/trace/stop" && req.method === "POST") {
      const stopped = stopTrace();
      if (!stopped) {
        sendJson(res, { error: "No recording is running." }, 409);
        return;
      }
      sendJson(res, { file: stopped.file, status: traceStatus() });
      return;
    }

    if (
      pathname === "/api/extensions" ||
      pathname.startsWith("/api/extensions/")
    ) {
      try {
        if (pathname === "/api/extensions" && (req.method ?? "GET") === "GET") {
          sendJson(res, { extensions: await listExtensions() });
          return;
        }
        if (pathname === "/api/extensions/node") {
          // The Node extension host is opt-in: Node extensions run code with the owner's file access.
          if (req.method === "POST") {
            const body = (await readJson(req)) as { enabled?: unknown };
            if (typeof body.enabled !== "boolean") throw new ExtensionError(400, "enabled must be a boolean.");
            await setNodeExtensionsEnabled(body.enabled);
          }
          sendJson(res, { enabled: nodeExtensionsEnabled(), isolation: isolation() });
          return;
        }
        if (pathname === "/api/extensions/search" && (req.method ?? "GET") === "GET") {
          sendJson(res, { extensions: await searchOpenVsx(url.searchParams.get("q") ?? "") });
          return;
        }
        if (pathname === "/api/extensions/install" && req.method === "POST") {
          const body = (await readJson(req)) as { namespace?: unknown; name?: unknown };
          if (typeof body.namespace !== "string" || typeof body.name !== "string") {
            throw new ExtensionError(400, "namespace and name are required.");
          }
          sendJson(res, await installFromOpenVsx(body.namespace, body.name));
          return;
        }
        const enable = /^\/api\/extensions\/([^/]+)\/enable$/.exec(pathname);
        if (enable && req.method === "POST") {
          const body = (await readJson(req)) as { enabled?: unknown };
          if (typeof body.enabled !== "boolean") throw new ExtensionError(400, "enabled must be a boolean.");
          sendJson(res, await setEnabled(decodeURIComponent(enable[1]), body.enabled));
          return;
        }
        const remove = /^\/api\/extensions\/([^/]+)$/.exec(pathname);
        if (remove && req.method === "DELETE") {
          await uninstall(decodeURIComponent(remove[1]));
          sendJson(res, { ok: true });
          return;
        }
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("not found");
      } catch (err) {
        sendError(res, err);
      }
      return;
    }

    if (pathname === "/api/previews" || pathname.startsWith("/api/previews/")) {
      try {
        const remove = /^\/api\/previews\/([^/]+)$/.exec(pathname);
        if (remove && req.method === "DELETE") {
          sendJson(res, { ok: closePreview(decodeURIComponent(remove[1])) });
          return;
        }
        if (pathname !== "/api/previews") {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("not found");
          return;
        }
        if ((req.method ?? "GET") === "GET") {
          sendJson(res, { previews: listPreviews() });
          return;
        }
        if (req.method === "POST") {
          const body = (await readJson(req)) as { computer?: unknown; port?: unknown };
          if (typeof body.computer !== "string" || !body.computer.trim()) throw new ExtensionError(400, "A computer is required.");
          const computer = o.computers.find((c) => c.name === body.computer);
          if (!computer) throw new ExtensionError(404, "Unknown computer.");
          if (typeof body.port !== "number" || !Number.isInteger(body.port) || body.port < 1 || body.port > 65535) {
            throw new ExtensionError(400, "A port is required.");
          }
          sendJson(res, await openPreview(computer, body.port));
          return;
        }
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("method not allowed");
      } catch (err) {
        sendError(res, err);
      }
      return;
    }


    if (pathname.startsWith("/hosts/")) {
      const parsed = parseHostPath(pathname);
      const computer = parsed && o.computers.find((c) => c.name === parsed.name);
      if (!parsed || !computer) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("unknown computer");
        return;
      }
      const controller = new AbortController();
      const requestClosed = () => { if (!req.complete) controller.abort(); };
      const responseClosed = () => { if (!res.writableFinished) controller.abort(); };
      req.on("close", requestClosed);
      res.on("close", responseClosed);
      try {
        const buf = await readBody(req);
        if (buf === null) {
          res.writeHead(413, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("payload too large");
          return;
        }
        let body: unknown;
        if (buf.length > 0) {
          try {
            body = JSON.parse(buf.toString("utf8"));
          } catch {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("invalid JSON");
            return;
          }
        }
        try {
          // The words of a private chat pass through here and the connection to its computer.
          if (parsed.hookPath === "/v1/private-chat/start" && !await keepsNoCrashImage(computer)) {
            sendJson(res, { error: "This app cannot promise that a crash writes nothing of the chat to disk, so there are no private chats in it.", code: "private-chat-system" }, 409);
            return;
          }
          const hookRes = await proxyRequest(computer, req.method ?? "GET", parsed.hookPath + url.search, body, controller.signal);
          if (parsed.hookPath.startsWith("/v1/private-chat/")) rememberPrivateChat(computer, parsed.hookPath, body, hookRes);
          if (controller.signal.aborted) return;
          res.writeHead(hookRes.status, {
            "Content-Type": headerValue(hookRes.headers, "content-type") ?? "application/json; charset=utf-8",
            // Repository bytes (an .svg or .xml from /v1/files/range) must never
            // run as a document on the app origin.
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox",
          });
          res.end(hookRes.body);
        } catch (err) {
          if (controller.signal.aborted) return;
          res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(shortMessage(err));
        }
      } finally {
        req.off("close", requestClosed);
        res.off("close", responseClosed);
      }
      return;
    }

    const file = resolveStatic(pathname);
    if (!file || !existsSync(file)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    // Supply the installed themes to the blocking script without a second request
    // or a stale localStorage snapshot when the computer changed appearance.
    const tokens = pathname === "/shell/theme-boot.js" ? await readFile(join(UI_DIR, "tokens.json"), "utf8") : null;
    res.writeHead(200, { "Content-Type": contentType(file), ...APP_DOCUMENT_HEADERS });
    if (tokens) res.write(`const phrenThemeTokens = ${tokens};\n`);
    createReadStream(file).on("error", () => res.destroy()).pipe(res);
  };

  const server = createServer((req, res) => {
    handleHttp(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("internal error");
      } else {
        res.destroy();
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    if (!hostAllowed(req.headers.host ?? "", boundPort, false)) {
      rejectUpgrade(socket, 421, "Misdirected");
      return;
    }
    // The UI is served as localhost (VS Code's extension frame policy allows
    // localhost workers); 127.0.0.1 stays accepted for older links.
    if (req.headers.origin !== `http://localhost:${boundPort}` && req.headers.origin !== `http://127.0.0.1:${boundPort}`) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    const cookie = readCookie(req, COOKIE);
    if (!cookie || !tokenEqual(cookie, o.token)) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
    const pathname = url.pathname;
    if (pathname === "/api/overview") {
      accept(req, socket, head, attachOverview);
    } else if (pathname === "/pty") {
      accept(req, socket, head, (ws) => attachPty(ws, url));
    } else if (pathname.startsWith("/hosts/")) {
      // A rejection here would be unhandled and stop the daemon.
      accept(req, socket, head, (ws) => void attachHost(ws, pathname, url.search).catch(() => ws.terminate()));
    } else {
      rejectUpgrade(socket, 404, "Not Found");
    }
  });

  o.hub.on("change", (merged) => {
    if (overviewSockets.size === 0) return;
    const frame = overviewFrame(merged);
    for (const ws of overviewSockets.keys()) sendOverview(ws, frame);
  });

  // The same app on the IPv6 loopback, so no other process can hold that half of `localhost`.
  const server6 = createServer(server.listeners("request")[0] as Parameters<typeof createServer>[0] & object);
  for (const listener of server.listeners("upgrade")) server6.on("upgrade", listener as (...args: unknown[]) => void);
  const bound = await listenPreferred(server, server6, o.port, o.preferPort);
  boundPort = bound.port;
  // Bound to both loopbacks only; named localhost so the editor's extension frame
  // (on {{uuid}}.localhost) may load its worker from this origin.
  const url = `http://localhost:${boundPort}/?token=${encodeURIComponent(o.token)}`;

  /** Private chats started through here, by key: they end with the app, also when the page's own last call is lost. */
  const privateChats = new Map<string, Computer>();
  const rememberPrivateChat = (computer: Computer, route: string, body: unknown, answer: { status: number; body: Buffer }) => {
    const key = (value: unknown) => String((value as { key?: unknown } | undefined)?.key ?? "");
    if (route === "/v1/private-chat/start" && answer.status === 200) privateChats.set(key(JSON.parse(answer.body.toString("utf8"))), computer);
    else if (answer.status === 410 || (route === "/v1/private-chat/end" && answer.status === 200)) privateChats.delete(key(body));
  };
  const endPrivateChats = () => Promise.all([...privateChats].map(([key, computer]) =>
    o.hookRequest(computer, "POST", "/v1/private-chat/end", { key }, AbortSignal.timeout(1_500)).catch(() => undefined)));

  const close = async () => {
    await endPrivateChats();
    for (const ws of liveSockets) ws.terminate();
    liveSockets.clear();
    overviewSockets.clear();
    for (const hook of openHooks) hook.terminate();
    openHooks.clear();
    for (const term of terminals.values()) term.kill();
    terminals.clear();
    closeAllPreviews();
    stopReh();
    await new Promise<void>((done) => wss.close(() => done()));
    await new Promise<void>((done) => {
      server.close(() => done());
      server.closeAllConnections();
    });
    if (bound.ipv6)
      await new Promise<void>((done) => {
        server6.close(() => done());
        server6.closeAllConnections();
      });
  };

  return { url, close };
};
