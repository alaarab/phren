import { MAX_PASTE_BYTES, NAV_ACTIONS, type BrowserInput, type CommandResult, type NavAction } from "./browser-protocol.js";
import { browserId } from "./browser-recordings.js";
import type { BrowserPage, BrowserRegistry } from "./browser-registry.js";
import { ACK_WINDOW, LatestFrame, type StreamClient } from "./simulator-stream.js";

/** Room for the longest paste with every character escaped in JSON. */
export const MAX_BROWSER_SOCKET_MESSAGE = 262_144;
const COMMAND_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A complete web address without a name or password, or nothing. The Hook never guesses a scheme or a search. */
export function webAddress(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 8192 || !/^https?:\/\/[^\s/]/i.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.href.length > 8192) return undefined;
    return url.href;
  } catch { return undefined; }
}
const pageState = (page?: BrowserPage) => ({ loading: page?.loading ?? false, canGoBack: page?.back ?? false, canGoForward: page?.forward ?? false });

/** `own`: the one browser of a registry that holds the owner's; its route names no browser. */
export function streamBrowser(client: StreamClient, query: URLSearchParams, registry: BrowserRegistry, own?: string): void {
  let id: string, explicit: string | null;
  const ack = query.get("ack") === "1";
  try {
    id = own ?? browserId(query.get("browser")); explicit = query.get("page");
    if (explicit !== null) browserId(explicit);
    if (query.has("ack") && !["0", "1"].includes(query.get("ack")!)) throw new Error("Invalid ack");
  } catch { client.close(1008, "Invalid browser stream request"); return; }
  const browser = registry.get(id);
  let page = explicit ? browser?.pages.find(p => p.id === explicit && p.live) : browser?.pages.filter(p => p.live).at(-1);
  if (!browser?.live || (explicit && !page)) { client.close(1008, "Browser or page unavailable"); return; }
  const latest = new LatestFrame((frame, done) => {
    if (client.readyState !== 1) { done(new Error("closed")); return; }
    client.send(frame, { binary: true }, done);
  }, { window: ack ? ACK_WINDOW : 1, acked: ack });
  const connection = {};
  let inputWindow = 0, inputCount = 0, commandWindow = 0, commandCount = 0;
  let closed = false, recording = "";
  const text = (value: object) => { if (client.readyState === 1) client.send(JSON.stringify(value), { binary: false }); };
  const end = () => { if (closed) return; closed = true; latest.close(); registry.off("change", change); registry.off("frame", frame); registry.off("control", control); registry.release(id, connection, "disconnected"); };
  const change = (changed: string) => {
    if (changed !== id || closed) return;
    if (!browser.live) { end(); client.close(1000, "Browser closed"); return; }
    const next = explicit ? browser.pages.find(p => p.id === explicit && p.live) : browser.pages.filter(p => p.live).at(-1);
    if (!next) { page = undefined; latest.discardWaiting(); return; }
    if (next.id !== page?.id) {
      // Keep the acknowledgement window across page switches; an ack may be for the old page.
      latest.discardWaiting(); page = next;
      text({ type: "page", page: next.id, url: next.url, title: next.title, ...pageState(next) });
      // What is recorded is said for the page on screen.
      if (JSON.stringify(registry.recordingState(id, next.id)) !== recording) control(id);
      const last = registry.last(id, next.id); if (last) latest.offer(last);
    } else text({ type: "page", page: next.id, url: next.url, title: next.title, ...pageState(next) });
  };
  const control = (changed: string) => { if (changed !== id || closed) return; const state = registry.controlState(id, connection, page?.id); recording = JSON.stringify(state.recording); text(state); };
  const frame = (browserId: string, pageId: string, jpeg: Buffer) => { if (browserId === id && pageId === page?.id) latest.offer(jpeg); };
  registry.on("change", change); registry.on("frame", frame); registry.on("control", control);
  client.once("close", end); client.once("error", end);
  /** `nav` and `paste` from the phone: always answered, with a code and never with text from the page. */
  const command = (message: Record<string, unknown>) => {
    const commandId = message.id;
    if (typeof commandId !== "string" || !COMMAND_ID.test(commandId)) return;
    const reply = (result: CommandResult) => text({ type: "result", id: commandId, ...result });
    if (registry.controlState(id, connection).holder !== "you") { reply({ ok: false, code: "take-control" }); return; }
    const now = Date.now(); if (now - commandWindow >= 1000) { commandWindow = now; commandCount = 0; }
    if (++commandCount > 10) { reply({ ok: false, code: "busy" }); return; }
    if (!page) { reply({ ok: false, code: "no-page" }); return; }
    if (message.type === "paste") {
      if (typeof message.text !== "string" || !message.text) { reply({ ok: false, code: "unknown" }); return; }
      if (Buffer.byteLength(message.text) > MAX_PASTE_BYTES) { reply({ ok: false, code: "too-long" }); return; }
      // The person chose the page they saw; another one may have come up meanwhile.
      if (message.page !== page.id) { reply({ ok: false, code: "page-changed" }); return; }
      registry.command(id, connection, { kind: "paste", pageId: page.id, text: message.text }, reply); return;
    }
    if (!NAV_ACTIONS.includes(message.action as NavAction)) { reply({ ok: false, code: "unknown" }); return; }
    const action = message.action as NavAction, url = action === "open" ? webAddress(message.url) : undefined;
    if (action === "open" && !url) { reply({ ok: false, code: "bad-address" }); return; }
    registry.command(id, connection, { kind: "nav", pageId: page.id, action, ...(url ? { url } : {}) }, reply);
  };
  client.on("message", (data, binary) => {
    if (closed || binary || data.length > MAX_BROWSER_SOCKET_MESSAGE) return;
    try {
      const message = JSON.parse(data.toString());
      if (message.type === "nav" || message.type === "paste") { command(message); return; }
      if (data.length > 16_384) return;
      if (message.type === "ack") { latest.ack(); return; }
      if (message.type === "control") {
        if (message.action === "take") registry.take(id, connection);
        else if (message.action === "release") registry.release(id, connection);
        return;
      }
      if (message.type !== "input") return;
      if (registry.controlState(id, connection).holder !== "you") { text({ type: "error", message: "Take control first" }); return; }
      const now = Date.now(); if (now - inputWindow >= 1000) { inputWindow = now; inputCount = 0; }
      if (++inputCount > 60 || !page) return;
      const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
      const clamp = (n: number) => Math.max(0, Math.min(1, n));
      let event: Record<string, unknown>;
      if (message.event === "click" || message.event === "wheel") {
        if (!finite(message.x) || !finite(message.y)) return;
        if (message.event === "wheel" && (!finite(message.dx) || !finite(message.dy))) return;
        event = { event: message.event, x: clamp(message.x), y: clamp(message.y), ...(message.event === "wheel" ? { dx: Math.max(-5, Math.min(5, message.dx)), dy: Math.max(-5, Math.min(5, message.dy)) } : {}) };
      } else if (message.event === "text" && typeof message.text === "string" && message.text.length <= 1000) event = { event: "text", text: message.text };
      else if (message.event === "key" && ["Enter", "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(message.key)) event = { event: "key", key: message.key };
      else return;
      registry.input(id, connection, { ...event, browserId: id, pageId: page.id } as BrowserInput);
    } catch { /* Ignore malformed phone messages. */ }
  });
  const can = ["nav", "paste"].filter(feature => registry.can(id, feature));
  text({ type: "start", format: "jpeg", browser: id, page: page?.id ?? null, url: page?.url ?? "", title: page?.title ?? "", width: page?.width ?? 0, height: page?.height ?? 0, ack,
    ...pageState(page), ...(can.length ? { can } : {}), ...(can.includes("paste") ? { pasteMax: MAX_PASTE_BYTES } : {}) });
  control(id);
  if (page) { const last = registry.last(id, page.id); if (last) latest.offer(last); }
}
