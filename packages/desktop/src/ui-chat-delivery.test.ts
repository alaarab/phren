import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { ChatTranscriptPreparation, matchesCompletionAnchor, readTranscriptFrame } from "../../desktop-kit/src/index.js";
// @ts-expect-error Plain browser ESM.
import { openChat } from "../ui/chat.js";
// @ts-expect-error Plain browser ESM.
import { createComposer } from "../ui/chat/composer.js";

vi.mock("/vendor/kit/index.js", async () => import("../../desktop-kit/src/index.js"));
const timeline = vi.hoisted(() => ({ loadOlder: async () => {}, render: vi.fn(), isAtBottom: () => true, scrollToBottom() {}, destroy() {} }));
vi.mock("../ui/chat/timeline-view.js", () => ({ createTimelineView: (_el: Element, options: { loadOlder(): Promise<void> }) => {
  timeline.loadOlder = options.loadOlder;
  return timeline;
} }));
vi.mock("../ui/chat/recall.js", () => ({ createRecall: () => ({ el: new Element(), update() {}, destroy() {} }) }));
vi.mock("../ui/chat/knows.js", () => ({ installRememberSelection: () => ({ destroy() {} }) }));

// Minimal DOM for exercising the actual composer and chat socket callbacks.
class Element {
  children: Element[] = [];
  value = "";
  textContent = "";
  className = "";
  style = {};
  dataset = {};
  hidden = false;
  isConnected = false;
  selectionStart = null;
  selectionEnd = null;
  classList = { add() {}, remove() {}, toggle() {} };
  listeners = new Map<string, Function>();
  append(...nodes: Element[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Element[]) { this.children = nodes; }
  setAttribute() {}
  addEventListener(name: string, fn: Function) { this.listeners.set(name, fn); }
  removeEventListener() {}
  focus() {}
  setSelectionRange() {}
  remove() {}
  fire(name: string) { return this.listeners.get(name)?.({ key: "Enter", shiftKey: false, preventDefault() {} }); }
  find(cls: string): Element | undefined { return this.className === cls ? this : this.children.map(n => n.find(cls)).find(Boolean); }
}
class Socket {
  static all: Socket[] = [];
  onmessage?: (event: { data: string }) => void;
  constructor(public url: string) { Socket.all.push(this); }
  close() {}
  frame(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}
const target = { source: "claude", server: "default", pane: "1", session: "s1" };
const user = (line: number, text: string) => ({ line, raw: { type: "user", message: { role: "user", content: text } } });
let storage: Map<string, string>;
let views: { close?: Function; destroy?: Function }[];
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  views = [];
  storage = new Map();
  Socket.all = [];
  timeline.render.mockClear();
  vi.stubGlobal("document", { createElement: () => new Element(), createElementNS: () => new Element(), getElementById: () => true, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
  vi.stubGlobal("location", { protocol: "http:", host: "localhost" });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ state: "queued" }) }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { for (const view of views) { view.close?.(); view.destroy?.(); } vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function chat(backlogLoaded = true) {
  const el = new Element();
  const update = vi.spyOn(ChatTranscriptPreparation.prototype, "update");
  views.push(openChat(el, "mini", { target }));
  const socket = Socket.all.find(s => s.url.includes("/v1/transcripts"))!;
  if (backlogLoaded) socket.frame({ type: "backlog", totalLines: 0, entries: [] });
  const echoes = () => update.mock.calls.at(-1)![1]!.pendingEchoes;
  const send = async (text: string) => { el.find("pc-input")!.value = text; el.find("pc-input")!.fire("keydown"); await vi.advanceTimersByTimeAsync(0); };
  return { el, socket, echoes, send, messages: () => update.mock.calls.at(-1)![0], handle: views.at(-1)! };
}

it("drops a scroll response that arrives after an older Hook resets the chat", async () => {
  const c = chat(false);
  c.socket.frame({ type: "backlog", reset: true, hasMore: true, startLine: 5, totalLines: 6, entries: [user(5, "Before")] });
  fetchMock.mockImplementationOnce(async () => {
    c.socket.frame({ type: "backlog", reset: true, startLine: 3, totalLines: 4, entries: [user(3, "Replacement")] });
    return { ok: true, status: 200, text: async () => JSON.stringify({ type: "older", startLine: 1, totalLines: 6, entries: [user(1, "Removed")] }) };
  });
  void timeline.loadOlder();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchMock.mock.calls.some(([url]) => url.includes("/v1/transcripts/history?"))).toBe(true);
  expect(c.messages().map(message => message.text)).toEqual(["Replacement"]);
});

it("matches the Hook overview's numeric anchor to its transcript block", () => {
  const { overview, transcript } = JSON.parse(readFileSync(new URL(
    "../../cli/fixtures/conformance/session-completion.json", import.meta.url), "utf8"));
  const anchor = overview.groups[0].children[0].completion.entry;
  const frame = readTranscriptFrame(transcript, "claude");
  const prepared = new ChatTranscriptPreparation();
  prepared.update(frame.messages);
  const matches = (value: string) => prepared.entries.flatMap(row => row.messages)
    .filter(message => matchesCompletionAnchor(message, value)).map(message => message.id);
  expect(matches(anchor)).toEqual(["1:0"]);
  expect(matches("1:0")).toEqual(["1:0"]);
  expect(matches("1:1")).toEqual([]);
});

it("places the quota card host between transcript interactions and the composer", () => {
  const c = chat();
  const host = c.el.find("chat-quota-host")!;
  const composer = c.el.find("chat-composer")!;
  const timeline = c.el.find("chat-timeline")!;
  expect(c.el.children.indexOf(host)).toBeGreaterThan(c.el.children.indexOf(timeline));
  expect(c.el.children.indexOf(host) + 1).toBe(c.el.children.indexOf(composer));
});

it("refreshes hand-off notices in an already open chat when overview metadata arrives", () => {
  const c = chat();
  const notices = c.el.find("chat-handoffs")!;
  expect(notices.children).toHaveLength(0);
  c.handle.updateOverview({ handedOffTo: { target: { ...target, source: "codex", session: "new" } } });
  expect(notices.children[0].textContent).toBe("handed off to Codex");
  c.handle.updateOverview({ handedOffFrom: { title: "Original task", target } });
  expect(notices.children).toHaveLength(1);
  expect(notices.children[0].textContent).toBe("handed off from Original task");
  expect(notices.children[0].listeners.has("click")).toBe(true);
});

describe("chat delivery reconciliation", () => {
  it("keeps a removed send's place so its row cannot settle the next identical send", async () => {
    const c = chat();
    await c.send("yes");
    const removed = c.echoes()[0].id;
    expect(c.el.find("pc-pending-x")).toBeUndefined(); // it certainly still goes: nothing that reads as Cancel
    c.socket.frame({ type: "delivery", deliveryId: removed, state: "unknown" });
    c.el.find("pc-pending-x")!.fire("click");
    expect(c.echoes()).toHaveLength(0);
    expect(c.el.find("pc-pending")!.hidden).toBe(true);
    await c.send("yes");
    const next = c.echoes()[0].id;
    c.socket.frame({ type: "append", totalLines: 1, entries: [user(0, "yes")] });
    expect(c.echoes().map(e => e.id)).toEqual([next]);
    expect(c.echoes()).toMatchObject([{ id: next, deliveryState: "queued", waits: false }]); // a bubble with a clock
    await vi.advanceTimersByTimeAsync(2000);
    const polls = fetchMock.mock.calls.filter(([url]) => url.endsWith("/v1/prompt/status"));
    expect(polls.map(([, options]) => JSON.parse(options.body).deliveryId)).toEqual([next]);
    c.socket.frame({ type: "delivery", deliveryId: removed, state: "delivered" });
    c.socket.frame({ type: "delivery", deliveryId: next, state: "failed", reason: "Cancelled before consumption" });
    expect(c.echoes()[0]).toMatchObject({ id: next, deliveryState: "failed" });
    expect(c.el.find("pc-pending-state failed")?.textContent).toBe("Failed: Cancelled before consumption");
  });

  it("anchors an early send after the initial backlog and keeps its failure receipt visible", async () => {
    const c = chat(false);
    await c.send("yes");
    const id = c.echoes()[0].id;
    c.socket.frame({ type: "backlog", totalLines: 10, entries: [user(3, "yes")] });
    expect(c.echoes().map(e => e.id)).toEqual([id]);
    c.socket.frame({ type: "older", totalLines: 10, entries: [user(1, "yes")] });
    await vi.advanceTimersByTimeAsync(2000);
    const polls = fetchMock.mock.calls.filter(([url]) => url.endsWith("/v1/prompt/status"));
    expect(polls).toHaveLength(1);
    expect(JSON.parse(polls[0][1].body).deliveryId).toBe(id);
    c.socket.frame({ type: "delivery", deliveryId: id, state: "failed", reason: "Never reached agent" });
    expect(c.echoes()[0].deliveryState).toBe("failed");
    expect(c.el.find("pc-pending-state failed")?.textContent).toBe("Failed: Never reached agent");
  });

  it.each([0, 10])("settles an early send only on a fresh row after backlog end %s", async (end) => {
    const c = chat(false);
    await c.send("yes");
    c.socket.frame({ type: "backlog", totalLines: end, entries: end ? [user(3, "yes")] : [] });
    expect(c.echoes()).toHaveLength(1);
    c.socket.frame({ type: "append", totalLines: end + 1, entries: [user(end, "yes")] });
    expect(c.echoes()).toHaveLength(0);
  });

  it("settles identical retries FIFO without clearing a failed send except by its own receipt", async () => {
    const c = chat();
    c.socket.frame({ type: "backlog", totalLines: 10, entries: [] });
    await c.send("yes");
    const failed = c.echoes()[0].id;
    c.socket.frame({ type: "delivery", deliveryId: failed, state: "failed", reason: "Never reached agent" });
    await c.send("yes");
    await c.send("yes");
    const [one, two] = c.echoes().slice(1).map(e => e.id);
    c.socket.frame({ type: "append", totalLines: 11, entries: [user(10, "yes")] });
    expect(c.echoes().map(e => e.id)).toEqual([failed, two]);
    c.socket.frame({ type: "delivery", deliveryId: one, state: "delivered" });
    expect(c.el.find("pc-pending-state failed")?.textContent).toBe("Failed: Never reached agent");
    c.socket.frame({ type: "append", totalLines: 12, entries: [user(11, "yes")] });
    expect(c.echoes().map(e => e.id)).toEqual([failed]);
    c.socket.frame({ type: "delivery", deliveryId: failed, state: "delivered" });
    await vi.advanceTimersByTimeAsync(1200);
    expect(c.echoes()).toHaveLength(0);
  });

  it("keeps queued rows pending and polling so cancellation receipts remain visible", async () => {
    const c = chat();
    await c.send("next step");
    const id = c.echoes()[0].id;
    const queued = user(0, "next step");
    c.socket.frame({ type: "append", totalLines: 1, entries: [{ ...queued, raw: { ...queued.raw, phrenQueued: true } }] });
    expect(c.echoes()).toMatchObject([{ id, waits: true }]);
    expect(c.el.find("pc-pending-state queued")).toBeUndefined();
    expect(c.el.find("pc-held-row")).toBeUndefined(); // its bubble in the chat shows it, not a box above the input
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/v1/prompt/status"))).toHaveLength(1);
    c.socket.frame({ type: "delivery", deliveryId: id, state: "failed", reason: "Cancelled before consumption" });
    expect(c.el.find("pc-pending-state failed")?.textContent).toBe("Failed: Cancelled before consumption");
    expect(c.echoes()[0].deliveryState).toBe("failed");
  });

  it("pairs rows with submissions by the Hook's id, never by the same words of another one", async () => {
    const c = chat();
    await c.send("yes");
    await c.send("yes");
    const [one, two] = c.echoes().map(e => e.id);
    const raw = user(0, "yes").raw;
    c.socket.frame({ type: "append", totalLines: 1, entries: [{ line: 0, raw: { ...raw, phrenQueued: true, phrenDeliveryId: two } }] });
    expect(c.echoes().map(e => e.waits)).toEqual([false, true]); // the first one, which the agent does not list, keeps its own bubble
    c.socket.frame({ type: "append", totalLines: 2, entries: [{ line: 1, raw: { ...raw, phrenDeliveryId: "somebody-else" } }] });
    expect(c.echoes().map(e => e.id)).toEqual([one, two]);
    c.socket.frame({ type: "append", totalLines: 3, entries: [{ line: 2, raw: { ...raw, phrenDeliveryId: two } }] });
    expect(c.echoes().map(e => e.id)).toEqual([one]);
  });

  it.each([false, true])("settles a consumed queued submission once when its real row arrives later (reconnect: %s)", async (reconnect) => {
    const c = chat();
    await c.send("yes");
    await c.send("yes");
    const two = c.echoes()[1].id;
    const queued = user(0, "yes");
    c.socket.frame({ type: "append", totalLines: 2, entries: [
      { ...queued, raw: { ...queued.raw, phrenQueued: true, phrenQueueKey: "a".repeat(64) } },
      { ...user(1, "yes"), raw: { ...queued.raw, phrenQueued: true, phrenQueueKey: "b".repeat(64) } },
    ] });
    expect(c.echoes()).toHaveLength(2);
    c.socket.frame({ type: "append", totalLines: 3, entries: [{ line: 2, raw: { type: "phren_queue_consumed", key: "a".repeat(64) } }] });
    expect(c.echoes().map(e => e.id)).toEqual([two]);
    c.socket.frame({ type: "append", totalLines: 4, entries: [user(3, "yes")] });
    expect(c.echoes().map(e => e.id)).toEqual([two]);
    expect(c.el.find("pc-pending-state queued")).toBeUndefined();
    expect(c.echoes()).toMatchObject([{ id: two, waits: true }]); // the agent's row for it is the one bubble
    if (reconnect) {
      // The reconnect window retains A's real row but neither original queue row.
      c.socket.frame({ type: "backlog", reset: true, startLine: 3, totalLines: 100, entries: [user(3, "yes")] });
      expect(c.echoes().map(e => e.id)).toEqual([two]);
      await vi.advanceTimersByTimeAsync(2000);
      const polls = fetchMock.mock.calls.filter(([url]) => url.endsWith("/v1/prompt/status"));
      expect(polls).toHaveLength(1);
      expect(JSON.parse(polls[0][1].body).deliveryId).toBe(two);
      c.socket.frame({ type: "append", totalLines: 101, entries: [user(100, "yes")] });
    } else {
      c.socket.frame({ type: "append", totalLines: 5, entries: [{ line: 4, raw: { type: "phren_queue_consumed", key: "b".repeat(64) } }] });
    }
    expect(c.echoes()).toHaveLength(0);
  });

  it("lets a late delivered receipt recover failure even when transcript text differs", async () => {
    const c = chat();
    await c.send("next step");
    const id = c.echoes()[0].id;
    c.socket.frame({ type: "delivery", deliveryId: id, state: "failed", reason: "Turn ended" });
    // Stale non-delivered receipts must not clear a failure.
    c.socket.frame({ type: "delivery", deliveryId: id, state: "queued" });
    expect(c.echoes()[0].deliveryState).toBe("failed");
    c.socket.frame({ type: "append", totalLines: 1, entries: [user(0, "Harness prefix: next step")] });
    expect(c.echoes()).toHaveLength(1);
    c.socket.frame({ type: "delivery", deliveryId: id, state: "delivered" });
    expect(c.el.find("pc-pending")!.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(1200);
    expect(c.echoes()).toHaveLength(0);
  });

  it("matches complete transcript text after whitespace normalization", async () => {
    const c = chat();
    await c.send("  next\n\tstep  ");
    c.socket.frame({ type: "append", totalLines: 1, entries: [user(0, "next step please")] });
    expect(c.echoes()).toHaveLength(1);
    c.socket.frame({ type: "append", totalLines: 2, entries: [user(1, "next step")] });
    expect(c.echoes()).toHaveLength(0);
    expect(c.el.find("pc-pending")!.hidden).toBe(true);
  });

  it("keeps duplicate submissions until distinct exact user rows after submission", async () => {
    const c = chat();
    c.socket.frame({ type: "backlog", totalLines: 10, entries: [user(3, "yes")] });
    await c.send("yes");
    await c.send("yes");
    c.socket.frame({ type: "append", totalLines: 11, entries: [user(10, "yesterday yes")] });
    expect(c.echoes()).toHaveLength(2);
    c.socket.frame({ type: "older", totalLines: 10, entries: [user(1, "yes")] });
    expect(c.echoes()).toHaveLength(2);
    c.socket.frame({ type: "append", totalLines: 12, entries: [user(11, "yes")] });
    expect(c.echoes()).toHaveLength(1);
    c.socket.frame({ type: "append", totalLines: 12, entries: [user(11, "yes")] });
    expect(c.echoes()).toHaveLength(1);
    c.socket.frame({ type: "append", totalLines: 13, entries: [user(12, "yes")] });
    expect(c.echoes()).toHaveLength(0);
    expect(c.el.find("pc-pending")!.hidden).toBe(true);
  });

  it("uses pushed receipts for both the composer and echoes without stale polling reviving them", async () => {
    const c = chat();
    await c.send("one");
    await c.send("two");
    const [one, two] = c.echoes();
    c.socket.frame({ type: "delivery", deliveryId: "someone-else", state: "delivered" });
    c.socket.frame({ type: "delivery", deliveryId: one.id, state: "delivered" });
    await vi.advanceTimersByTimeAsync(1200);
    expect(c.echoes().map(e => e.id)).toEqual([two.id]);
    expect(c.echoes()[0]).toMatchObject({ text: "two", deliveryState: "queued" });
    await vi.advanceTimersByTimeAsync(800);
    const polls = fetchMock.mock.calls.filter(([url]) => url.endsWith("/v1/prompt/status"));
    expect(polls).toHaveLength(1);
    expect(JSON.parse(polls[0][1].body).deliveryId).toBe(two.id);
  });

  it("ignores a queued poll response arriving after a pushed delivered receipt", async () => {
    const c = chat();
    await c.send("hello");
    let finishPoll!: (value: unknown) => void;
    fetchMock.mockImplementation(() => new Promise(resolve => { finishPoll = resolve; }));
    await vi.advanceTimersByTimeAsync(2000);
    c.socket.frame({ type: "delivery", deliveryId: c.echoes()[0].id, state: "delivered" });
    finishPoll({ ok: true, status: 200, text: async () => JSON.stringify({ state: "queued" }) });
    await vi.advanceTimersByTimeAsync(1200);
    expect(c.echoes()).toHaveLength(0);
    expect(c.el.find("pc-pending")!.hidden).toBe(true);
  });

  it("reserves the next matching row for a receipt settled before the transcript arrives", async () => {
    const c = chat();
    await c.send("yes");
    await c.send("yes");
    const [one, two] = c.echoes();
    c.socket.frame({ type: "delivery", deliveryId: one.id, state: "delivered" });
    await vi.advanceTimersByTimeAsync(1200);
    c.socket.frame({ type: "append", totalLines: 1, entries: [user(0, "yes")] });
    expect(c.echoes().map(e => e.id)).toEqual([two.id]);
    c.socket.frame({ type: "append", totalLines: 2, entries: [user(1, "yes")] });
    expect(c.echoes()).toHaveLength(0);
  });

  it("labels unknown receipts separately from queued and keeps polling", async () => {
    fetchMock.mockImplementation(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ state: "unknown" }) }));
    const c = chat();
    await c.send("hello");
    expect(c.el.find("pc-pending-state unknown")?.textContent).toBe("Unknown");
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/v1/prompt/status"))).toBe(true);
  });

  it("retries a busy or uncertain send under its own id with its image uploaded once", async () => {
    vi.stubGlobal("FileReader", class {
      result = ""; onload?: () => void;
      readAsDataURL() { this.result = "data:image/png;base64,QUJD"; queueMicrotask(() => this.onload?.()); }
    });
    const reply = (status: number, body: unknown) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
    let prompts = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/v1/upload")) return reply(200, { path: "/tmp/up/a.png" });
      if (url.endsWith("/v1/prompt")) {
        prompts++;
        if (prompts === 1) return reply(409, { error: "This agent is working. Try again when it is done." });
        // The daemon's proxy timed out; the Hook may have typed it.
        if (prompts === 2) return reply(502, { error: "timed out" });
      }
      return reply(200, { state: "queued" });
    });
    const c = chat();
    const input = c.el.find("pc-input")!;
    input.listeners.get("paste")!({ clipboardData: { items: [{ kind: "file", type: "image/png", getAsFile: () => ({ type: "image/png", size: 3, name: "a.png" }) }] }, preventDefault() {} });
    await vi.advanceTimersByTimeAsync(0);
    await c.send("look");
    await vi.advanceTimersByTimeAsync(10_000);
    const calls = (suffix: string) => fetchMock.mock.calls.filter(([url]) => url.endsWith(suffix));
    expect(calls("/v1/upload")).toHaveLength(1);
    const bodies = calls("/v1/prompt").map(([, options]) => JSON.parse(options.body));
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies.map(body => body.deliveryId)).size).toBe(1);
    expect(new Set(bodies.map(body => body.text)).size).toBe(1);
    // Never handed back as a draft to send again under a new id.
    expect(input.value).toBe("");
  });

  it("keeps an unanswered send after its retries, polling it and retrying it under the same id", async () => {
    let answer = 502;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/v1/prompt") && answer === 502) return { ok: false, status: 502, text: async () => JSON.stringify({ error: "timed out" }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ state: "unknown" }) };
    });
    const c = chat();
    const input = c.el.find("pc-input")!;
    await c.send("ship it");
    await vi.advanceTimersByTimeAsync(30_000);
    const prompts = () => fetchMock.mock.calls.filter(([url]) => url.endsWith("/v1/prompt")).map(([, options]) => JSON.parse(options.body).deliveryId);
    expect(prompts()).toHaveLength(4);
    expect(input.value).toBe("");
    expect(c.el.find("pc-pending-state unknown")?.textContent).toMatch(/^Unknown/);
    const polled = fetchMock.mock.calls.filter(([url]) => url.endsWith("/v1/prompt/status")).map(([, options]) => JSON.parse(options.body).deliveryId);
    expect(new Set(polled)).toEqual(new Set([prompts()[0]]));
    answer = 200;
    c.el.find("pc-pending-retry")!.fire("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(prompts()).toHaveLength(5);
    expect(new Set(prompts()).size).toBe(1);
  });

  it("ignores a status answer that was on its way when Retry started a new attempt", async () => {
    const unknown = { ok: true, status: 200, text: async () => JSON.stringify({ state: "unknown" }) };
    let held: ((value: unknown) => void) | undefined, hold = false;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/v1/prompt")) return { ok: false, status: 502, text: async () => JSON.stringify({ error: "timed out" }) };
      if (hold && !held) return new Promise(resolve => { held = resolve; });
      return unknown;
    });
    const c = chat();
    await c.send("ship it");
    await vi.advanceTimersByTimeAsync(20_000);
    const prompts = () => fetchMock.mock.calls.filter(([url]) => url.endsWith("/v1/prompt")).length;
    expect(prompts()).toBe(4);
    hold = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(held).toBeDefined(); // a status poll is in flight
    c.el.find("pc-pending-retry")!.fire("click");
    await vi.advanceTimersByTimeAsync(0);
    held!(unknown);
    await vi.advanceTimersByTimeAsync(30_000);
    // The new attempt ran all its retries and offers Retry again.
    expect(prompts()).toBe(8);
    expect(c.el.find("pc-pending-retry")).toBeDefined();
  });
});

it("applies preview changes and clears carried by append and backlog frames", () => {
  const c = chat();
  const preview = { turnStartedAt: "2026-10-13T12:00:00.000Z", text: "Finished reply" };
  c.socket.frame({ type: "preview", preview });
  expect(timeline.render.mock.calls.at(-1)![1]).toMatchObject(preview);
  c.socket.frame({ type: "append", totalLines: 1, entries: [{ line: 0, raw: { type: "assistant", message: { role: "assistant", content: "Finished reply" } } }], preview: null });
  expect(timeline.render.mock.calls.at(-1)![1]).toBeNull();
  c.socket.frame({ type: "backlog", totalLines: 1, entries: [], preview });
  expect(timeline.render.mock.calls.at(-1)![1]).toMatchObject(preview);
  c.socket.frame({ type: "append", totalLines: 1, entries: [] });
  expect(timeline.render.mock.calls.at(-1)![1]).toMatchObject(preview);
});

describe("computer-scoped drafts", () => {
  function composer(computer: string) { const c = createComposer({ computer, target, provider: "claude" }); views.push(c); return c.el as Element; }
  it("keeps drafts separate for the same target on two computers", () => {
    const mini = composer("mini");
    mini.find("pc-input")!.value = "mini draft";
    mini.find("pc-input")!.fire("input");
    expect(composer("book").find("pc-input")!.value).toBe("");
    expect(composer("mini").find("pc-input")!.value).toBe("mini draft");
  });
  it("moves a legacy draft once to the first computer that reads it", () => {
    const legacy = "phren.composer.draft.claude:default:1:s1";
    storage.set(legacy, "saved draft");
    expect(composer("mini").find("pc-input")!.value).toBe("saved draft");
    expect(storage.has(legacy)).toBe(false);
    expect(composer("book").find("pc-input")!.value).toBe("");
    expect(composer("mini").find("pc-input")!.value).toBe("saved draft");
  });
});

it.each([true, false])("rejects an older page from before a replacement backlog (reset=%s)", async reset => {
  const c = chat(false);
  c.socket.frame({ type: "backlog", startLine: 20, totalLines: 21, hasMore: true, entries: [user(20, "First window")] });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const cursors: string[] = [];
  fetchMock.mockImplementation(async (url: string) => {
    const before = new URL(url, "http://localhost").searchParams.get("beforeLine");
    if (before) cursors.push(before);
    if (before === "20") await held;
    const line = Number(before) - 1;
    return { ok: true, status: 200, text: async () => JSON.stringify({
      type: "older", startLine: line, hasMore: true, entries: [user(line, "Previous")],
    }) };
  });
  const older = timeline.loadOlder();
  c.socket.frame({ type: "backlog", reset, startLine: 50, totalLines: 51, hasMore: true, entries: [user(50, "New window")] });
  release();
  await older;
  await timeline.loadOlder();
  expect(cursors).toEqual(["20", "50"]);
});
