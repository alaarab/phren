import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONTINUE_AFTER_MS, CONTINUE_LATE_MS, LimitContinues } from "./limit-continue.js";
import type { ServerResponse } from "node:http";
import { paneRoute, type PaneRouteContext } from "./server-pane-routes.js";
import { BridgeError } from "./protocol.js";
import type { TurnFault } from "./turn-fault.js";

const target = { server: "one", workspace: "w1", tab: "w1:t1", pane: "p1", source: "claude" as const, session: "019a0000-0000-7000-8000-000000000001" };
const AT = "2027-01-01T06:00:00.000Z", UNTIL = "2027-01-01T08:32:00.000Z", BACK = Date.parse(UNTIL) + CONTINUE_AFTER_MS;
let root: string, now: number, fault: TurnFault | undefined, terminal: string, takes: boolean, sent: string[], answer: () => Promise<object>;
const hook = () => new LimitContinues({ file: path.join(root, "limit-continue.json"), now: () => now, fault: async () => fault, takes: async () => takes,
  snapshot: async () => ({ panes: [{ pane_id: "p1", tab_id: "w1:t1", workspace_id: "w1", terminal_id: terminal, agent: "claude" }] }), identity: async () => target.session,
  deliver: async (_target, id) => { sent.push(id); return answer(); } });

describe("continue when the limit ends", () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "phren-limit-"));
    now = Date.parse(AT) + 60_000; fault = { reason: "usage-limit", at: AT, until: UNTIL }; terminal = "t1"; takes = true; sent = []; answer = async () => ({ delivered: true });
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("sends one message when it is back, also after a restart, and never a second", async () => {
    const before = hook();
    expect(await before.set({ target, at: AT, on: true })).toEqual({ ok: true, continueAt: UNTIL });
    await before.set({ target, at: AT, on: true }); // pressed twice
    expect(await before.due(target, fault!)).toBe(UNTIL);
    await before.tick();
    expect(sent).toEqual([]);
    now = BACK;
    const after = hook();
    await Promise.all([after.tick(), after.tick()]);
    await after.tick();
    expect(sent).toHaveLength(1);
    expect(await after.due(target, fault!)).toBeUndefined();
  });

  it.each([
    ["answers that it failed", async () => ({ ok: false, delivered: false, state: "failed" })],
    ["refuses it", async () => { throw new BridgeError(409, "This chat changed."); }],
  ])("lets go when the queue %s, so the row asks the owner again", async (_how, refuse) => {
    const hooks = hook(); await hooks.set({ target, at: AT, on: true });
    now = BACK; answer = refuse; await hooks.tick(); await hooks.tick();
    expect(sent).toHaveLength(1);
    expect(await hooks.due(target, fault!)).toBeUndefined();
  });

  it("asks again with the same id when nobody answered, and waits while a dialog is open", async () => {
    const hooks = hook(); await hooks.set({ target, at: AT, on: true });
    now = BACK; takes = false; await hooks.tick();
    expect(sent).toEqual([]);
    takes = true; answer = async () => { throw new Error("connection lost"); }; await hooks.tick();
    answer = async () => ({ delivered: true }); await hooks.tick(); await hooks.tick();
    expect(sent).toHaveLength(2); expect(sent[1]).toBe(sent[0]);
  });

  it.each([
    ["the owner took it back", async (hooks: LimitContinues) => { await hooks.set({ target, at: AT, on: false }); }],
    ["somebody wrote to the agent", async () => { fault = undefined; }],
    ["it stopped anew", async () => { fault = { reason: "usage-limit", at: "2027-01-01T07:00:00.000Z", until: UNTIL }; }],
    ["another program runs in its place", async () => { terminal = "t2"; }],
    ["the computer slept for more than a day", async () => { now = BACK + CONTINUE_LATE_MS; }],
  ])("sends nothing when %s", async (_why, change) => {
    const hooks = hook(); await hooks.set({ target, at: AT, on: true });
    now = BACK; await change(hooks); await hooks.tick();
    fault = { reason: "usage-limit", at: AT, until: UNTIL }; terminal = "t1"; now = BACK;
    await hooks.tick();
    expect(sent).toEqual([]);
  });

  it("refuses a fault that is over, another kind and a limit without a time", async () => {
    const hooks = hook(), ask = () => hooks.set({ target, at: AT, on: true });
    fault = undefined; await expect(ask()).rejects.toMatchObject({ status: 409 });
    fault = { reason: "server", at: AT }; await expect(ask()).rejects.toMatchObject({ status: 409 });
    fault = { reason: "usage-limit", at: AT }; await expect(ask()).rejects.toMatchObject({ status: 409 });
    await expect(hooks.set({ target, at: AT, on: true, until: UNTIL, text: "anything" })).rejects.toMatchObject({ status: 409 });
  });

  it("is asked for by the owner alone, and refused by a Hook that cannot", async () => {
    const limitContinues = hook(), url = new URL("http://localhost/v1/prompt/when-back");
    const call = (context: object, headers = {}, more = {}) => paneRoute(context as PaneRouteContext, url, { target, at: AT, on: true, ...more }, {} as ServerResponse, headers);
    await expect(call({ limitContinues }, { "x-phren-origin": "peer" })).rejects.toMatchObject({ status: 403 });
    await expect(call({ limitContinues }, { "x-phren-origin": "agent" })).rejects.toMatchObject({ status: 403 });
    await expect(call({ limitContinues }, {}, { origin: { pane: "p2" } })).rejects.toMatchObject({ status: 403 });
    await expect(call({})).rejects.toMatchObject({ status: 404 });
    expect(await limitContinues.due(target, fault!)).toBeUndefined();
    await expect(call({ limitContinues })).resolves.toEqual({ ok: true, continueAt: UNTIL });
  });
});
