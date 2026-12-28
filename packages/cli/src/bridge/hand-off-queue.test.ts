import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HAND_OFF_MAX_ROWS, HAND_OFF_QUEUE_TIMEOUT_MS, HAND_OFF_RETENTION_MS, HAND_OFF_WAITING_NOTICE_MS, HandOffQueue, UNVERIFIED_NOTICE_MS } from "./hand-off-queue.js";
import { IN_FLIGHT_MS, PromptDeliveries, UNVERIFIED } from "./prompt-deliveries.js";
import { BridgeError, type Json, type Target } from "./protocol.js";
import { codexPromptReady, takesHandOff, takesPrompt } from "./session-activity.js";
import { noteTurn } from "./turn-records.js";

const target: Target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "claude", session: "11111111-1111-4111-8111-111111111111" };
let root: string, pane: Json;
const validate = vi.fn(async () => pane);
const send = vi.fn(async (_target, _text, _id, typing) => { await typing(); return { delivered: true }; });
const queue = () => new HandOffQueue({ root, validate, send });
const message = (deliveryId = "handoff-0001", text = "Review parser") => ({ deliveryId, target, text });
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "phren-outbox-")); pane = { terminal_id: "term1", agent_status: "working" }; validate.mockClear(); validate.mockImplementation(async () => pane); send.mockClear(); send.mockImplementation(async (_t, _s, _i, typing) => { await typing(); return { delivered: true }; }); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("durable Hook hand-off queue", () => {
  it("holds a hand-off behind an idle Claude dialog and delivers once after dismissal", async () => {
    pane = { ...pane, pane_id: target.pane, agent: "claude", agent_status: "idle" };
    let screen = "Setup\nEnter to confirm · Esc to cancel";
    const q = new HandOffQueue({ root, validate, send, ready: (where, current) =>
      takesPrompt(where.server, current, where.session, { held: () => false, screen: async () => screen }) });
    expect(await q.enqueue(message())).toMatchObject({ queued: true, delivered: false });
    await q.tick();
    expect(send).not.toHaveBeenCalled();
    screen = "────\n❯ \n────";
    await q.tick();
    await q.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(await q.status(message().deliveryId, target)).toMatchObject({ delivered: true, queued: false });
  });

  describe("a Claude session at an empty prompt while its helpers still run", () => {
    // What Claude draws there: Herdr reads such a pane working, idle or done, by version.
    const RULE = "─".repeat(60);
    const screen = (footer = ["  ⏵⏵ auto mode on (shift+tab to cycle) · ↓ to manage"], box = "❯ ") => ["● Two helpers are still working.", "", RULE, box, RULE, "", ...footer, "",
      "  ● main", "  ◯ parser-fixes  Fix the parser findings      11m 17s · ↓ 256.7k tokens", "  ◯ docs-fixes  Fix the docs findings      48m 18s · ↓ 106.8k tokens"].join("\n");
    const origin: Target = { ...target, pane: "sender" };
    const senderPane = { terminal_id: "term1", agent: "claude", agent_status: "idle", pane_id: "sender" };
    const helpers = (shown: () => string, more: object = {}) => new HandOffQueue({ root, send, ...more,
      validate: async where => where.pane === "sender" ? senderPane : pane,
      ready: (where, current) => takesHandOff(where.server, current, where.session, { held: () => false, screen: async () => shown() }) });

    it.each([
      ["working", screen()], ["idle", screen()], ["done", screen()],
      ["working", screen(["  ⏵⏵ auto mode on · 2 background tasks · esc to interrupt · ↓ to manage"])],
      ["working", screen(["  repo · main · 40% left", "  ⏵⏵ accept edits on · ↓ to manage"])],
      ["working", screen(["  2 background tasks · ↓ to manage"])],
    ])("types a hand-off there at once (%s)", async (status, shown) => {
      pane = { ...pane, pane_id: target.pane, agent: "claude", agent_status: status };
      expect(await helpers(() => shown).enqueue(message())).toMatchObject({ delivered: true, queued: false });
      expect(send).toHaveBeenCalledTimes(1);
    });
    it("delivers in order beside more helpers than Claude's list shows", async () => {
      pane = { ...pane, pane_id: target.pane, agent: "claude", agent_status: "working" };
      let shown = "half drawn";
      const q = helpers(() => shown);
      for (const id of ["handoff-0001", "handoff-0002", "handoff-0003"]) await q.enqueue(message(id, `Order ${id}`));
      shown = `${screen()}\n  ↓ 2 more`;
      await q.tick(); await q.tick(); await q.tick();
      expect(send.mock.calls.map(call => call[1])).toEqual(["Order handoff-0001", "Order handoff-0002", "Order handoff-0003"]);
    });
    it("still waits behind a dialog drawn over the helpers", async () => {
      pane = { ...pane, pane_id: target.pane, agent: "claude", agent_status: "working" };
      const q = helpers(() => `${screen()}\nDo you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel`);
      expect(await q.enqueue(message())).toMatchObject({ queued: true });
      await q.tick();
      expect(send).not.toHaveBeenCalled();
    });
    it("drops the sender's older orders for a new one, without a notice about each", async () => {
      pane = { ...pane, pane_id: target.pane, agent: "claude", agent_status: "working" };
      let shown = "half drawn";
      const q = helpers(() => shown);
      await q.enqueue({ ...message("old-order-1", "Use the old plan"), origin });
      await q.enqueue({ ...message("old-order-2", "Use the second plan"), origin });
      await q.enqueue({ ...message("new-order-1", "Use the new plan"), origin, replaceQueued: true });
      shown = screen();
      await q.tick(); await q.tick(); await q.tick();
      expect(send.mock.calls.map(call => call[1])).toEqual(["Use the new plan"]);
      expect(await q.status("old-order-1", target)).toMatchObject({ state: "failed", error: expect.stringContaining("Replaced") });
    });
    it.each(["this computer", "another computer"])("sends no \"uncertain\" to a sender on %s for a message that arrived meanwhile", async where => {
      // Live: taken two seconds after typing, in the sweep that typed it, which then announced its older state.
      pane = { ...pane, pane_id: target.pane, agent: "claude", agent_status: "working" };
      const remote = where === "another computer", states = new Map<string, "queued" | "delivered">();
      const notify = vi.fn(async () => ({ delivered: true }));
      let shown = "half drawn";
      const q = helpers(() => shown, { notify, delivery: (_t: Target, id: string) => ({ state: states.get(id) ?? "unknown" }), held: (_t: Target, id: string) => states.get(id) === "queued" });
      send.mockImplementation(async (_t, _s, id, typing) => {
        await typing(); states.set(id, "queued");
        setImmediate(() => states.set(id, "delivered"));
        return { ok: true, queued: true };
      });
      await q.enqueue({ ...message(), origin, ...(remote ? { originComputer: "Desk" } : {}) });
      shown = screen();
      await q.tick(); await q.tick(); await q.tick();
      expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser"]);
      expect(notify).not.toHaveBeenCalled();
      expect(await q.status(message().deliveryId, target)).toMatchObject({ state: "delivered" });
    });
  });

  it("queues busy workers, survives restart, and delivers once at idle even with concurrent retries", async () => {
    expect(await queue().enqueue(message())).toMatchObject({ ok: true, queued: true, delivered: false });
    expect(send).not.toHaveBeenCalled();
    pane.agent_status = "idle";
    const restarted = queue();
    await Promise.all([restarted.tick(), restarted.tick(), restarted.enqueue(message())]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await restarted.status("handoff-0001", target)).toMatchObject({ delivered: true, queued: false });
    expect(await queue().enqueue(message())).toMatchObject({ delivered: true, replayed: true });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("takes back a message still queued, so no later sweep types it, and leaves a typed one alone", async () => {
    const q = queue();
    await q.enqueue(message());
    expect(await q.withdraw("handoff-0001", { ...target, pane: "p2" }, "gone")).toBeUndefined();
    expect(await q.withdraw("handoff-0001", target, "The move stopped waiting for this hand-off.")).toBe("failed");
    pane.agent_status = "idle";
    await queue().tick();
    expect(send).not.toHaveBeenCalled();
    expect(await q.status("handoff-0001", target)).toMatchObject({ state: "failed", error: "The move stopped waiting for this hand-off." });
    // Typed already: the agent has it, and withdrawing says so.
    await q.enqueue(message("handoff-0002"));
    expect(send).toHaveBeenCalledTimes(1);
    expect(await q.withdraw("handoff-0002", target, "late")).toBe("delivered");
    expect(await q.withdraw("handoff-0009", target, "none")).toBeUndefined();
    // Typed but not confirmed: the agent may still take it, so it is left as it is.
    send.mockImplementationOnce(async (_t, _s, _i, typing) => { await typing(); return { delivered: true, deliveryUncertain: true }; });
    await q.enqueue(message("handoff-0003"));
    expect(await q.withdraw("handoff-0003", target, "late")).toBe("uncertain");
    expect(await q.status("handoff-0003", target)).toMatchObject({ state: "uncertain" });
  });
  it("confirms an uncertain Codex hand-off at its cursor before closing, even after a long turn without hooks", async () => {
    const codex = { ...target, source: "codex" as const, session: "01a10831-4b62-7000-8000-000000000001" };
    const sessions = path.join(root, "codex", "sessions", "2026", "10", "28");
    const { mkdir, appendFile } = await import("node:fs/promises");
    await mkdir(sessions, { recursive: true });
    vi.stubEnv("CODEX_HOME", path.join(root, "codex"));
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(root, "bridge"));
    try {
      const rollout = path.join(sessions, `rollout-2026-10-28T12-00-00-${codex.session}.jsonl`);
      const input = (text: string) => JSON.stringify({ type: "response_item", timestamp: new Date().toISOString(),
        payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }) + "\n";
      await writeFile(rollout, input(message().text));
      const deliveries = new PromptDeliveries();
      pane.agent_status = "done";
      const q = new HandOffQueue({ root, validate, send: async (where, text, id, typing) => {
        await typing();
        await deliveries.expect(where, text, 1, undefined, id, "term1");
        deliveries.queue(id, where);
        return { deliveryUncertain: true };
      }, delivery: (where, id) => deliveries.status(id, where),
      confirmCodex: (where, id, terminal) => deliveries.confirmCodexHandOff(where, id, terminal) });
      const close = vi.fn(async () => ({ closed: true }));
      await q.enqueue({ ...message(), target: codex });
      await appendFile(rollout, input("different"));
      expect(await q.whenNoPending(codex, close)).toMatchObject({ closed: false });
      expect(close).not.toHaveBeenCalled();
      await appendFile(rollout, input(message().text) + "x".repeat(600_000));
      expect(await q.whenNoPending(codex, close)).toMatchObject({ closed: true });
      expect(await q.status(message().deliveryId, codex)).toMatchObject({ state: "delivered" });
    } finally { vi.unstubAllEnvs(); }
  });
  it("holds concurrent enqueues until closure finishes and refuses closing with queued work", async () => {
    const q = queue(), closed = vi.fn(async () => ({ closed: true }));
    await q.enqueue(message()); expect(await q.whenNoPending(target, closed)).toMatchObject({ closed: false });
    expect(closed).not.toHaveBeenCalled();
    pane.agent_status = "idle"; await q.tick();
    let release!: () => void, entered!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let exists = true;
    validate.mockImplementation(async () => { if (!exists) throw new BridgeError(409, "pane closed"); return pane; });
    const closing = q.whenNoPending(target, async () => { entered(); await waiting; exists = false; return { closed: true }; });
    await started;
    const incoming = q.enqueue(message("handoff-0002")).catch(error => error);
    release(); expect(await closing).toMatchObject({ closed: true });
    expect(await incoming).toMatchObject({ status: 409 });
  });

  it("runs an action only while a message is still queued, never between the check and its typing", async () => {
    const q = queue(), order: string[] = [];
    // Not made yet: nothing can be typed, so the action runs.
    expect(await q.whileQueued("handoff-0001", target, async () => { order.push("before"); })).toEqual({ ran: true });
    await q.enqueue(message());
    send.mockImplementation(async (_t, _s, _i, typing) => { order.push("typed"); await typing(); return { delivered: true }; });
    // A sweep that would type it waits for the action under way; the action sees it queued.
    pane.agent_status = "idle";
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const interrupt = q.whileQueued("handoff-0001", target, async () => { order.push("escape"); await held; });
    const sweep = q.tick();
    release();
    expect(await interrupt).toEqual({ ran: true });
    await sweep;
    expect(order).toEqual(["before", "escape", "typed"]);
    // Typed: the action does not run, and says why.
    const after = vi.fn(async () => {});
    expect(await q.whileQueued("handoff-0001", target, after)).toEqual({ ran: false, state: "delivered" });
    expect(after).not.toHaveBeenCalled();
    await expect(q.whileQueued("handoff-0001", { ...target, pane: "p9" }, after)).rejects.toMatchObject({ status: 404 });
  });

  it("retains FIFO order across busy turns and rejects message id reuse", async () => {
    const q = queue(); await q.enqueue(message()); await q.enqueue(message("handoff-0002", "Next change"));
    await expect(q.enqueue(message("handoff-0001", "Changed text"))).rejects.toThrow("different message");
    pane.agent_status = "idle"; await q.tick();
    expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser"]);
    await q.tick(); expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser", "Next change"]);
  });
  it("requeues only Herdr agent_not_ready, which guarantees no input", async () => {
    pane.agent_status = "idle";
    send.mockImplementationOnce(async (_t, _s, _i, typing) => { await typing(); throw new BridgeError(409, "not active", { herdrCode: "agent_not_ready" }); });
    const q = queue();
    expect(await q.enqueue(message())).toMatchObject({ queued: true });
    await q.tick(); expect(await q.status("handoff-0001", target)).toMatchObject({ delivered: true });
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("never resends an uncertain delivery or one interrupted between input and acknowledgement", async () => {
    pane.agent_status = "idle";
    send.mockImplementationOnce(async (_t, _s, _i, typing) => { await typing(); throw new Error("ack lost"); });
    const q = queue(); expect(await q.enqueue(message())).toMatchObject({ state: "uncertain", deliveryUncertain: true });
    await q.tick(); await queue().tick(); await q.enqueue(message()); expect(send).toHaveBeenCalledTimes(1);
    const file = path.join(root, "handoff-0001.json"), row = JSON.parse(await readFile(file, "utf8"));
    row.state = "attempting"; await writeFile(file, JSON.stringify(row));
    expect(await queue().status(row.deliveryId, target)).toMatchObject({ state: "uncertain" });
    await queue().tick(); expect(send).toHaveBeenCalledTimes(1);
  });
  it("keeps transport acceptance without submission uncertain, and guards terminal replacement", async () => {
    const q = queue(); await q.enqueue(message()); pane.terminal_id = "replacement"; pane.agent_status = "idle";
    await q.tick(); expect(await q.status("handoff-0001", target)).toMatchObject({ state: "failed" }); expect(send).not.toHaveBeenCalled();
    send.mockImplementationOnce(async (_t, _s, _i, typing) => { await typing(); return { delivered: false, queued: true }; });
    expect(await q.enqueue(message("handoff-0002"))).toMatchObject({ state: "uncertain" });
    await q.tick(); expect(send).toHaveBeenCalledTimes(1);
  });
  it("keeps an offline queued worker and does not answer a blocked dialog", async () => {
    const q = queue(); await q.enqueue(message()); validate.mockRejectedValueOnce(new BridgeError(503, "offline")); await q.tick();
    expect(await q.status("handoff-0001", target)).toMatchObject({ queued: true });
    pane.agent_status = "blocked"; await q.tick(); expect(send).not.toHaveBeenCalled();
  });
  it("fails a hand-off left queued past the timeout and tells its sender it was not delivered", async () => {
    const origin: Target = { ...target, workspace: "w9", pane: "p9", session: "22222222-2222-4222-8222-222222222222" };
    const forward = vi.fn(async () => ({ delivered: true }));
    let clock = Date.parse("2026-12-22T00:00:00.000Z");
    pane = { terminal_id: "term1", agent_status: "working" }; // never ready → stays queued
    const q = new HandOffQueue({ root, validate, send, forward, now: () => clock, ready: async () => false });
    await q.enqueue({ ...message(), origin });
    await q.tick();
    expect(await q.status("handoff-0001", target)).toMatchObject({ queued: true });
    expect(send).not.toHaveBeenCalled();
    clock += HAND_OFF_QUEUE_TIMEOUT_MS + 1_000;
    await q.tick();
    expect(await q.status("handoff-0001", target)).toMatchObject({ state: "failed" });
    expect(forward).toHaveBeenCalledTimes(1); // the sender hears it was not delivered, not silence
    expect(send).not.toHaveBeenCalled();
  });
  it("lets a timed-out head row stop blocking a newer hand-off to the same pane", async () => {
    let clock = Date.parse("2026-12-22T00:00:00.000Z");
    let allowReady = false;
    pane = { terminal_id: "term1", agent_status: "working" };
    const q = new HandOffQueue({ root, validate, send, now: () => clock, ready: async () => allowReady });
    await q.enqueue(message("handoff-0001", "First"));
    clock += HAND_OFF_QUEUE_TIMEOUT_MS + 1_000; // the head ages out
    await q.enqueue(message("handoff-0002", "Second")); // fresh, behind the stuck head
    allowReady = true;
    await q.tick();
    expect(await q.status("handoff-0001", target)).toMatchObject({ state: "failed" });
    expect(send.mock.calls.map(call => call[1])).toEqual(["Second"]); // the newer row got its turn
  });
  it("waits hours for a long turn and delivers at its end", async () => {
    let clock = Date.parse("2026-12-22T00:00:00.000Z");
    const q = new HandOffQueue({ root, validate, send, now: () => clock });
    await q.enqueue(message());
    for (let hour = 0; hour < 11; hour++) { clock += 3_600_000; await q.tick(); }
    expect(await q.status("handoff-0001", target)).toMatchObject({ queued: true });
    pane.agent_status = "idle"; await q.tick();
    expect(await q.status("handoff-0001", target)).toMatchObject({ delivered: true });
  });
  it("types into a working Claude only what its own message queue can hold", async () => {
    const asked: Record<string, boolean> = {};
    let id = "";
    const q = new HandOffQueue({ root, validate, send, interrupt: async () => true, ready: async (_target, _pane, _now, midTurn) => { asked[id] = midTurn; return midTurn; } });
    const each = { "handoff-text": {}, "handoff-now1": { mode: "now" }, "handoff-slash": { text: "/compact" }, "move-1234567": {} };
    for (const [deliveryId, more] of Object.entries(each)) {
      id = deliveryId;
      await q.enqueue({ ...message(deliveryId), target: { ...target, pane: deliveryId }, ...more });
    }
    expect(asked).toEqual({ "handoff-text": true, "handoff-now1": false, "handoff-slash": false, "move-1234567": false });
    expect(send.mock.calls.map(call => call[2])).toEqual(["handoff-text"]);
  });
  it("tells the sender which session and message failed, once, through a durable message without recursion", async () => {
    const origin = { ...target, pane: "sender" };
    const q = new HandOffQueue({ root, validate, send, label: async () => "Parser checks" });
    await q.enqueue({ ...message("handoff-0001", "Review parser\nand its tests"), origin });
    // A Hook without this change must still read the record: the label is not in it.
    expect(Object.keys(JSON.parse(await readFile(path.join(root, "handoff-0001.json"), "utf8"))).sort())
      .toEqual(["createdAt", "deliveryId", "origin", "state", "target", "terminal", "text", "updatedAt"]);
    validate.mockImplementation(async (where: Target) => { if (where.pane === target.pane) throw new BridgeError(404, "The pane closed."); return pane; });
    pane.agent_status = "idle"; for (let i = 0; i < 3; i++) await q.tick();
    expect(send.mock.calls.map(call => call[1])).toEqual(['Hand-off handoff-0001: failed. To Parser checks: "Review parser" (The pane closed.)']);
  });
  it("starts no turn in the sender's chat for a delivery, its own or an older Hook's", async () => {
    const origin = { ...target, pane: "sender" }, q = queue();
    pane.agent_status = "idle";
    await q.enqueue({ ...message(), origin }); await q.tick(); await q.tick();
    const id = `handoff-notice-${"a".repeat(40)}`;
    // The older Hook marks its sender told only once the notice counts as delivered.
    expect(await q.enqueue({ deliveryId: id, target: origin, text: "Hand-off handoff-0009: delivered." })).toMatchObject({ ok: true, delivered: true });
    expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser"]);
    await q.enqueue({ deliveryId: id, target: origin, text: "Hand-off handoff-0009: failed." });
    expect(send).toHaveBeenLastCalledWith(origin, "Hand-off handoff-0009: failed.", id, expect.any(Function));
  });
  it("keeps accepting hand-offs while a notice waits on the sender's Hook, and coalesces ticks", async () => {
    // Two Hooks each notifying the other while holding their own queue lock refused every hand-off on both.
    let answer!: (value: Json) => void;
    const notify = vi.fn(() => new Promise<Json>(resolve => { answer = resolve; }));
    const q = new HandOffQueue({ root, validate, send, notify }), origin = { ...target, pane: "sender" };
    pane.agent_status = "idle";
    send.mockImplementationOnce(async () => { throw new BridgeError(409, "The pane changed."); });
    await q.enqueue({ ...message(), origin, originComputer: "Mac" });
    const ticks = [q.tick(), q.tick(), q.tick()];
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(await q.enqueue(message("handoff-0002", "Next change"))).toMatchObject({ delivered: true });
    expect(await q.status("handoff-0001", target)).toMatchObject({ state: "failed" });
    answer({ queued: true }); await Promise.all(ticks);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await readFile(path.join(root, "handoff-0001.json"), "utf8"))).toMatchObject({ notified: true });
    await q.tick(); expect(notify).toHaveBeenCalledTimes(1);
  });
  it("tells each sender once that its messages still wait after ten minutes, and keeps them in order", async () => {
    let now = Date.parse("2026-11-01T15:17:00.000Z"), ready = false;
    const origin = { ...target, pane: "sender" }, other = { ...target, pane: "other" };
    const senderPane = { terminal_id: "term1", agent_status: "idle" };
    validate.mockImplementation(async (where: Target) => where.pane === target.pane ? pane : senderPane);
    const make = () => new HandOffQueue({ root, validate, send, now: () => now, label: async () => "Parser lead",
      ready: async where => where.pane !== target.pane || ready });
    const q = make();
    await q.enqueue({ ...message("handoff-0001", "First order"), origin }); now += 1_000;
    await q.enqueue({ ...message("handoff-0002", "Second order"), origin }); now += 1_000;
    await q.enqueue({ ...message("handoff-0003", "Another lead's order"), origin: other });
    now += HAND_OFF_WAITING_NOTICE_MS - 3_000; await q.tick(); await q.tick();
    expect(send).not.toHaveBeenCalled();
    now += 5_000; await q.tick(); await q.tick(); await q.tick();
    // Two senders, two queues: which of them hears first says nothing.
    expect(send.mock.calls.map(call => [call[0].pane, call[1]]).sort((a, b) => b[0].localeCompare(a[0]))).toEqual([
      ["sender", expect.stringMatching(/^Hand-off handoff-0001: still waiting after 10 minutes\. To Parser lead: "First order" and 1 more of yours\./)],
      ["other", expect.stringMatching(/^Hand-off handoff-0003: still waiting after 10 minutes\. To Parser lead: "Another lead's order"\./)]]);
    // A later one behind it says nothing new, nor does a restarted Hook repeat itself.
    await q.enqueue({ ...message("handoff-0004", "Fourth order"), origin });
    now += 2 * HAND_OFF_WAITING_NOTICE_MS; await make().tick(); await make().tick();
    expect(send).toHaveBeenCalledTimes(2);
    expect(await q.status("handoff-0001", target)).toMatchObject({ queued: true, state: "queued" });
    ready = true; for (let i = 0; i < 5; i++) await q.tick();
    expect(send.mock.calls.slice(2).map(call => call[1])).toEqual(["First order", "Second order", "Another lead's order", "Fourth order"]);
  });
  it("sends the waiting notice to a sender on another computer, again only until its Hook took it", async () => {
    let now = Date.parse("2026-11-01T15:17:00.000Z");
    const notify = vi.fn(async (): Promise<Json> => { throw new Error("offline"); });
    const q = new HandOffQueue({ root, validate, send, notify, now: () => now });
    await q.enqueue({ ...message(), origin: { ...target, pane: "sender" }, originComputer: "Mac" });
    now += HAND_OFF_WAITING_NOTICE_MS; await q.tick();
    notify.mockResolvedValue({ queued: true });
    await q.tick(); await q.tick(); await q.tick();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ pane: "sender" }), expect.stringContaining("still waiting"), expect.stringMatching(/^handoff-notice-[a-f0-9]{40}$/), "Mac");
    expect(send).not.toHaveBeenCalled();
  });
  it("says uncertain, late, for a message it only could not check, and nothing once the words turn up", async () => {
    let now = Date.parse("2026-11-01T15:17:00.000Z"), there = false;
    const delivery = () => ({ state: "failed" as const, reason: UNVERIFIED.inputBox });
    const arrived = vi.fn(async () => there), origin = { ...target, pane: "sender" };
    const q = new HandOffQueue({ root, validate, send, delivery, arrived, now: () => now });
    pane.agent_status = "idle";
    for (const id of ["handoff-0001", "handoff-0002"]) {
      send.mockClear();
      await q.enqueue({ ...message(id, `Review ${id}`), origin });
      expect(await q.status(id, target)).toMatchObject({ state: "uncertain", deliveryUncertain: true, delivered: false, error: UNVERIFIED.inputBox });
      await q.tick();
      now += UNVERIFIED_NOTICE_MS - 1_000; await q.tick(); await q.tick();
      expect(send).toHaveBeenCalledTimes(1);
      there = id === "handoff-0001";
      now += 1_000; await q.tick(); await q.tick();
      expect(await q.status(id, target)).toMatchObject({ state: there ? "delivered" : "uncertain" });
      expect(send.mock.calls.slice(1).map(call => call[1])).toEqual(there ? [] : [expect.stringMatching(/^Hand-off handoff-0002: uncertain\. /)]);
      there = false;
    }
  });
  it("still tells a sender who started another conversation while the notice waited", async () => {
    let now = Date.parse("2026-11-01T15:17:00.000Z"), session = target.session;
    const next = "22222222-2222-4222-8222-222222222222", origin = { ...target, pane: "sender" };
    validate.mockImplementation(async (where: Target) => {
      if (where.pane === "sender" && where.session !== session) throw new BridgeError(409, "This pane's conversation changed. Reopen the chat.");
      return pane;
    });
    const q = new HandOffQueue({ root, validate, send, now: () => now, delivery: () => ({ state: "failed" as const, reason: UNVERIFIED.inputBox }),
      current: async () => ({ session, terminal: "term1" }) });
    pane.agent_status = "idle";
    await q.enqueue({ ...message(), origin }); await q.tick();
    session = next; now += UNVERIFIED_NOTICE_MS; await q.tick(); await q.tick();
    expect(send.mock.calls.slice(1).map(call => [call[0].session, call[1]])).toEqual([[next, expect.stringContaining("uncertain")]]);
  });
  it("settles an uncertain hand-off by its typed message's outcome, and tells the sender only once there is one", async () => {
    // The agent's UserPromptSubmit came seconds after the send returned (2026-10-17: every hand-off read "uncertain").
    const states = new Map<string, "queued" | "delivered" | "failed">();
    const delivery = vi.fn((_target: Target, id: string) => ({ state: states.get(id) ?? "unknown" as const, ...(states.get(id) === "failed" ? { reason: "The agent finished its turn without taking the message." } : {}) }));
    const held = (_target: Target, id: string) => states.get(id) === "queued";
    const q = new HandOffQueue({ root, validate, send, delivery, held }), origin = { ...target, pane: "sender" };
    const senderPane = { terminal_id: "term1", agent_status: "idle" };
    validate.mockImplementation(async (where: Target) => where.pane === "sender" ? senderPane : pane);
    pane.agent_status = "idle";
    send.mockImplementation(async (_t, _s, id, typing) => { await typing(); states.set(id, "queued"); return { ok: true, queued: true, state: "queued" }; });
    expect(await q.enqueue({ ...message(), origin })).toMatchObject({ state: "typed" });
    await q.tick();
    expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser"]);
    states.set("handoff-0001", "delivered");
    expect(await q.status("handoff-0001", target)).toMatchObject({ ok: true, delivered: true, state: "delivered" });
    await q.tick(); await q.tick();
    expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser"]);
    await q.enqueue({ ...message("handoff-0002", "Next change"), origin });
    await q.tick();
    expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser", "Next change"]);
    states.set("handoff-0002", "failed");
    expect(await q.status("handoff-0002", target)).toMatchObject({ state: "failed", error: "The agent finished its turn without taking the message." });
    await q.tick(); await q.tick();
    expect(send.mock.calls.map(call => call[1]).slice(2)).toEqual(['Hand-off handoff-0002: failed. Message: "Next change" (The agent finished its turn without taking the message.)']);
  });
  it("types nothing more into a pane while its last message waits to be taken", async () => {
    // Herdr read the pane idle while the agent ran its hooks; four hand-offs 5 s apart piled into one input line.
    let holding = false;
    const q = new HandOffQueue({ root, validate, send, inFlight: () => holding });
    pane.agent_status = "idle";
    send.mockImplementation(async (_t, _s, _i, typing) => { await typing(); holding = true; return { ok: true, queued: true }; });
    await q.enqueue(message());
    await q.enqueue(message("handoff-0002", "Next change"));
    await q.tick(); await q.tick();
    expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser"]);
    expect(await q.status("handoff-0002", target)).toMatchObject({ queued: true });
    holding = false; await q.tick();
    expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser", "Next change"]);
  });
  it("delivers to a Claude lead waiting on its background agents, which Herdr reads working, one message at a time", async () => {
    // Live: a lead in "Waiting for 1 background agent to finish" took pasted text plus Enter at once, while
    // Herdr read it working for as long as the agents ran; its hand-offs stayed queued for over an hour.
    vi.stubEnv("PHREN_BRIDGE_HOME", root);
    try {
      let holding = false;
      const q = new HandOffQueue({ root: path.join(root, "hand-offs"), validate, send, inFlight: () => holding, ready: (where, p) => takesPrompt(where.server, p, where.session) });
      pane = { pane_id: "p1", terminal_id: "term1", agent: "claude", agent_status: "working" };
      send.mockImplementation(async (_t, _s, _i, typing) => { await typing(); holding = true; return { ok: true, queued: true }; });
      expect(await q.enqueue(message())).toMatchObject({ queued: true });
      expect(send).not.toHaveBeenCalled();
      const turn = { terminal: "term1", source: "claude" as const, session: target.session };
      await noteTurn("default", "p1", { event: "UserPromptSubmit", ...turn });
      await noteTurn("default", "p1", { event: "Stop", ...turn, background: 1 });
      await q.enqueue(message("handoff-0002", "Next change"));
      await q.tick(); await q.tick();
      expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser"]);
      // Its UserPromptSubmit started a turn: the next waits for that turn to end.
      await noteTurn("default", "p1", { event: "UserPromptSubmit", ...turn });
      holding = false; await q.tick();
      expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser"]);
      await noteTurn("default", "p1", { event: "Stop", ...turn, background: 1 }); await q.tick();
      expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser", "Next change"]);
    } finally { vi.unstubAllEnvs(); }
  });
  it("stops holding a pane whose agent sends no hooks once its message has had its time, and tells the sender", async () => {
    // A Copilot pane (or Codex without hooks): nothing ever settles the typed message, which held every later hand-off for 24 h.
    let clock = 1_000_000;
    const store = new PromptDeliveries(undefined, () => clock, async () => []);
    const copilot: Target = { ...target, source: "copilot" }, origin = { ...copilot, pane: "sender" };
    const forward = vi.fn(async () => ({ delivered: true }));
    pane.agent_status = "idle";
    send.mockImplementation(async (where, text, id, typing) => {
      const taken = store.expect(where, text, 1, undefined, id, "term1");
      await typing(); expect(await taken).toBe("pending"); store.queue(id, where);
      return { ok: true, queued: true };
    });
    const q = new HandOffQueue({ root, validate, send, forward, now: () => clock, delivery: (where, id) => store.status(id, where),
      inFlight: where => store.holding(where), held: (where, id) => store.held(id, where) });
    expect(await q.enqueue({ deliveryId: "handoff-0001", target: copilot, text: "Review parser", origin })).toMatchObject({ state: "typed" });
    await q.enqueue({ deliveryId: "handoff-0002", target: copilot, text: "Next change" });
    await q.tick();
    expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser"]);
    expect(forward).not.toHaveBeenCalled();
    clock += IN_FLIGHT_MS; await q.tick();
    expect(send.mock.calls.map(call => call[1])).toEqual(["Review parser", "Next change"]);
    expect(forward).toHaveBeenCalledExactlyOnceWith(origin, 'Hand-off handoff-0001: uncertain. Message: "Review parser"', expect.any(String));
  });
  it("refuses a message for a conversation its pane no longer shows, and follows it only for the Hook's own notice", async () => {
    const session = "22222222-2222-4222-8222-222222222222"; pane.agent_status = "idle";
    validate.mockImplementation(async (where: Target) => { if (where.session !== session) throw new BridgeError(409, "This pane's conversation changed. Reopen the chat."); return pane; });
    const q = new HandOffQueue({ root, validate, send, current: async () => ({ session, terminal: pane.terminal_id }) });
    await expect(q.enqueue(message())).rejects.toMatchObject({ status: 409 });
    expect(send).not.toHaveBeenCalled();
    expect(await q.enqueue(message("handoff-0002"), { followPane: true })).toMatchObject({ delivered: true, target: { ...target, session } });
  });
  it("follows its pane to the conversation that replaced the one it was queued for", async () => {
    // A Codex pane went through four threads in six hours (w6D, 2026-10-04);
    // each queued hand-off failed as "This pane's conversation changed".
    let session = target.session;
    validate.mockImplementation(async (where: Target) => { if (where.session !== session) throw new BridgeError(409, "This pane's conversation changed. Reopen the chat."); return pane; });
    const current = vi.fn(async () => ({ session, terminal: pane.terminal_id }));
    const q = new HandOffQueue({ root, validate, send, current });
    await q.enqueue(message());
    session = "22222222-2222-4222-8222-222222222222"; pane.agent_status = "idle";
    await q.tick();
    expect(send).toHaveBeenCalledExactlyOnceWith({ ...target, session }, "Review parser", "handoff-0001", expect.any(Function));
    // Still found by the target it was sent to, and replayed rather than resent.
    expect(await q.status("handoff-0001", target)).toMatchObject({ delivered: true, target: { ...target, session } });
    expect(await q.enqueue(message())).toMatchObject({ delivered: true, replayed: true });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("still fails loudly when the pane's agent was replaced by another terminal", async () => {
    let session = target.session;
    validate.mockImplementation(async (where: Target) => { if (where.session !== session) throw new BridgeError(409, "This pane's conversation changed. Reopen the chat."); return pane; });
    const q = new HandOffQueue({ root, validate, send, current: async () => ({ session, terminal: "term2" }) });
    await q.enqueue(message());
    session = "22222222-2222-4222-8222-222222222222"; pane.agent_status = "idle";
    await q.tick();
    expect(await q.status("handoff-0001", target)).toMatchObject({ state: "failed", error: "This pane's conversation changed. Reopen the chat." });
    expect(send).not.toHaveBeenCalled();
  });
  describe("retention", () => {
    const DAY = 86_400_000;
    const names = async () => (await readdir(root)).sort();
    it("drops settled rows past retention but never a queued or attempting one", async () => {
      let clock = Date.parse("2026-01-01T00:00:00Z");
      const q = new HandOffQueue({ root, validate, send, now: () => clock });
      pane.agent_status = "idle"; await q.enqueue(message("handoff-done")); // delivered
      send.mockImplementationOnce(async () => { throw new BridgeError(409, "gone"); });
      await q.enqueue(message("handoff-fail", "Other")); // failed before typing
      const other = { ...target, pane: "p2" };
      // Age the settled rows past retention first, then add the live rows: a
      // queued row younger than the delivery timeout stays queued through the sweep.
      clock += HAND_OFF_RETENTION_MS + DAY;
      pane.agent_status = "working"; await q.enqueue({ deliveryId: "handoff-wait", target: other, text: "Later" }); // queued
      const file = path.join(root, "handoff-stuck.json");
      await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(path.join(root, "handoff-wait.json"), "utf8")), deliveryId: "handoff-stuck", target: { ...target, pane: "p3" }, state: "attempting" }));
      await q.tick();
      // The attempting row recovers as uncertain on read and is kept this sweep; the queued row stays queued.
      expect(await names()).toEqual(["handoff-stuck.json", "handoff-wait.json"]);
      expect(await q.status("handoff-wait", other)).toMatchObject({ queued: true });
    });
    it("sweeps at most daily from tick", async () => {
      let clock = Date.parse("2026-01-01T00:00:00Z");
      const q = new HandOffQueue({ root, validate, send, now: () => clock });
      pane.agent_status = "idle"; await q.enqueue(message());
      const HOUR = 3_600_000;
      clock += HAND_OFF_RETENTION_MS - HOUR; await q.tick(); expect(await names()).toEqual(["handoff-0001.json"]); // swept, not yet old
      clock += 2 * HOUR; await q.tick(); expect(await names()).toEqual(["handoff-0001.json"]); // old, but swept an hour ago
      clock += DAY; await q.tick(); expect(await names()).toEqual([]);
    });
    it("caps the directory, dropping the oldest settled rows first and keeping queued ones", async () => {
      let clock = Date.parse("2026-01-01T00:00:00Z");
      const q = new HandOffQueue({ root, validate, send, now: () => clock });
      const busy = { ...target, pane: "busy" }, row = (id: string, state: string, t: Target = target) => ({ target: t, text: "x", deliveryId: id, terminal: "term1", state,
        createdAt: new Date(clock).toISOString(), updatedAt: new Date(clock).toISOString() });
      await writeFile(path.join(root, "handoff-queued-old.json"), JSON.stringify(row("handoff-queued-old", "queued", busy)));
      for (let i = 0; i < HAND_OFF_MAX_ROWS + 5; i++) { clock += 1000; const id = `handoff-${String(i).padStart(4, "0")}`; await writeFile(path.join(root, `${id}.json`), JSON.stringify(row(id, "delivered"))); }
      clock += 1000; pane.agent_status = "working";
      await q.enqueue({ deliveryId: "handoff-new", target: busy, text: "y" });
      const left = await names();
      expect(left).toHaveLength(HAND_OFF_MAX_ROWS);
      expect(left).toContain("handoff-queued-old.json"); expect(left).toContain("handoff-new.json");
      for (const i of [0, 1, 2, 3, 4, 5, 6]) expect(left).not.toContain(`handoff-${String(i).padStart(4, "0")}.json`);
      expect(left).toContain("handoff-0007.json");
    });
  });
});

it.each(["codex", "claude"] as const)("interrupts a busy %s once, then waits for idle and confirmed submission", async source => {
  const where = { ...target, source };
  const interrupt = vi.fn(async () => true);
  let screen = "›\nTab to queue message";
  const q = new HandOffQueue({ root, validate, send, interrupt,
    ready: async (t, current, immediate) => await takesPrompt(t.server, current, t.session)
      && (!immediate || source !== "codex" || codexPromptReady(screen)) });
  const request = { ...message(), target: where, mode: "now" };
  const receipt = await q.enqueue(request);
  expect(receipt).toMatchObject({ state: "interrupted", interrupted: true, delivered: false, queued: true });
  await q.enqueue(request);
  await q.tick();
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(where, "term1");
  expect(send).not.toHaveBeenCalled();
  pane.agent_status = "idle";
  if (source === "codex") {
    await q.tick();
    expect(send).not.toHaveBeenCalled();
    screen = "› Ask Codex to do anything\n? for shortcuts";
  }
  await q.tick();
  expect(send).toHaveBeenCalledTimes(1);
  expect(await q.status(request.deliveryId, where)).toMatchObject({
    state: "delivered", delivered: true, interrupted: true, interruptedAt: receipt.interruptedAt,
  });
});

it("does not count a paste retained by the composer as delivery or paste twice", async () => {
  const q = new HandOffQueue({ root, validate, send, interrupt: async () => true });
  const where = { ...target, source: "codex" as const };
  await q.enqueue({ ...message(), target: where, mode: "now" });
  pane.agent_status = "idle";
  send.mockResolvedValueOnce({ delivered: false });
  await q.tick();
  await q.tick();
  expect(await q.status(message().deliveryId, where)).toMatchObject({ state: "uncertain", delivered: false, interrupted: true });
  expect(send).toHaveBeenCalledTimes(1);
});

it("replaces only queued messages from the same sender and computer to this session", async () => {
  const q = queue();
  const origin = { ...target, pane: "p2" };
  const from = { origin, originComputer: "Desk" };
  await q.enqueue({ ...message("old-msg-01"), ...from });
  await q.enqueue({ ...message("old-msg-02"), ...from });
  await q.enqueue({ ...message("other-001"), ...from, originComputer: "Laptop" });
  await q.enqueue({ ...message("other-002"), ...from, origin: { ...origin, pane: "p3" } });
  await q.enqueue({ ...message("other-003"), ...from, target: { ...target, session: "22222222-1111-4111-8111-111111111111" } });
  await q.enqueue(message("internal-1"));
  const request = { ...message("urgent-01", "Stop"), ...from, mode: "now", replaceQueued: true };
  await q.enqueue(request);
  await q.enqueue({ ...message("new-msg-1"), ...from });
  await q.enqueue(request);
  for (const id of ["old-msg-01", "old-msg-02"]) expect(await q.status(id, target)).toMatchObject({ state: "failed", error: expect.stringContaining("Replaced") });
  for (const id of ["other-001", "other-002", "other-003", "internal-1", "new-msg-1"]) expect(await q.status(id, target)).toMatchObject({ state: "queued" });
  pane.agent_status = "idle";
  await q.tick();
  expect(send.mock.calls[0][1]).toBe("Stop");
});

it("keeps a transport acknowledgement typed until submission is recorded", async () => {
  pane.agent_status = "idle";
  let submitted = false;
  const q = new HandOffQueue({ root, validate, send, held: () => !submitted,
    delivery: () => ({ state: submitted ? "delivered" : "queued" }) });
  expect(await q.enqueue(message())).toMatchObject({ state: "typed", delivered: false, submitted: false });
  submitted = true;
  expect(await q.status(message().deliveryId, target)).toMatchObject({ state: "delivered", delivered: true, submitted: true });
  expect(send).toHaveBeenCalledTimes(1);
});

it("reports a definitive refusal even after reserving the send", async () => {
  pane.agent_status = "idle";
  send.mockImplementationOnce(async (_t, _s, _i, typing) => {
    await typing();
    throw new BridgeError(409, "Codex refused the message: no active turn", { promptNotSent: true });
  });
  const q = queue();
  const request = { ...message(), target: { ...target, source: "codex" } };
  expect(await q.enqueue(request)).toMatchObject({ state: "failed", error: expect.stringContaining("no active turn") });
  await q.tick();
  expect(await q.enqueue(request)).toMatchObject({ state: "failed", replayed: true });
  expect(send).toHaveBeenCalledTimes(1);
});

it("reports a blocked Codex steer immediately instead of letting it expire behind an unconfirmed paste", async () => {
  const request = { ...message(), target: { ...target, source: "codex" } };
  const q = new HandOffQueue({ root, validate, send, ready: async () => true, inFlight: () => true });
  expect(await q.enqueue(request)).toMatchObject({ state: "failed", error: expect.stringMatching(/unconfirmed/i) });
  await q.tick();
  expect(send).not.toHaveBeenCalled();
});

it.each([`pr-${"a".repeat(40)}`, `notice-${"b".repeat(32)}`, `handoff-notice-${"c".repeat(40)}`])("keeps %s behind an unconfirmed send", async id => {
  let holding = true;
  const request = { ...message(id), target: { ...target, source: "codex" } };
  const q = new HandOffQueue({ root, validate, send, ready: async () => true, inFlight: () => holding });
  expect(await q.enqueue(request)).toMatchObject({ state: "queued" });
  await q.tick();
  expect(send).not.toHaveBeenCalled();
  holding = false;
  await q.tick(); await q.tick();
  expect(send).toHaveBeenCalledTimes(1);
  expect(await q.status(id, request.target)).toMatchObject({ state: "delivered" });
});
