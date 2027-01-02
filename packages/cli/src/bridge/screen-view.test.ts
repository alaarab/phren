import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { BUILTIN_MODULES } from "../modules/registry.js";
import type { ViewerClient } from "./browser-owner.js";
import { OWNER_PROOF_HEADER, OwnerProof } from "./owner-proof.js";
import type { Json } from "./protocol.js";
import { newScreenPolicy, policyPlace, type ScreenPolicy } from "./screen-policy.js";
import { ANNOUNCE_RETRY_MS, announceScreenPolicy, closeScreenViews, leaveScreenHelper, readPicture, resetScreenViews, SCREEN_ACK_MS, SCREEN_IDLE_MS, SCREEN_IDLE_WARNING_MS, SCREEN_KEYS, SCREEN_MAX_MESSAGE, SCREEN_PULL_MS,
  SCREEN_FIRST_PICTURE_MS, SCREEN_STOP_MS, SCREEN_TIERS, screenControlFix, screenPermissionFix, screenStatus, screenTarget, setScreenDeps, viewScreen, type ScreenProbe } from "./screen-view.js";
import { capabilitiesForModules, createRouteHandler } from "./server-routes.js";
import { serve } from "./server.js";

/** The bytes `screenview` answers a PULL with. */
function picture(tier: number, sync: boolean, micros: number, body = 40): Buffer {
  const header = Buffer.alloc(24);
  header.write("SCV1", 0, "latin1"); header[4] = sync ? 1 : 0; header[5] = sync ? 2 : 0;
  header.writeUInt16BE(SCREEN_TIERS[tier].size, 6); header.writeUInt16BE(SCREEN_TIERS[tier].size / 2, 8); header.writeBigUInt64BE(BigInt(micros), 16);
  const set = (type: number) => Buffer.from([0, 2, type, 1]), unit = Buffer.alloc(4 + body, 0x41);
  unit.writeUInt32BE(body, 0);
  return Buffer.concat([header, ...(sync ? [set(0x67), set(0x68)] : []), unit]);
}
function record(tag: number, body = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5); head.writeUInt32BE(body.length + 1, 0); head[4] = tag;
  return Buffer.concat([head, body]);
}

/** Stands in for the helper process: records what it is told, says what the test wants. */
class FakeHelper extends EventEmitter {
  pid = 4242; exitCode: number | null = null; signalCode: NodeJS.Signals | null = null;
  readonly said: string[] = []; readonly signals: string[] = [];
  readonly stdout = new EventEmitter();
  readonly stdin = Object.assign(new EventEmitter(), {
    write: (text: string) => { this.said.push(text.trim()); this.onPull?.(text.trim()); return true; },
    end: (text?: string) => { if (text) this.said.push(text.trim()); },
  });
  onPull?: (line: string) => void;
  private micros = 0;
  constructor(readonly display: string, readonly phoneName: string, readonly mode = "view") { super(); }
  kill(signal: NodeJS.Signals) { this.signals.push(signal); return true; }
  say(bytes: Buffer) { this.stdout.emit("data", bytes); }
  ready() { this.say(record(3)); }
  /** Answer the PULL that waits, as the real helper would. */
  answer(options: { sync?: boolean; size?: number; restarted?: boolean } = {}) {
    const [, tier, reset] = this.said.at(-1)!.split(" ");
    this.say(record(options.restarted ? 4 : 1, picture(options.size ?? Number(tier), options.sync ?? (options.restarted || reset === "1"), ++this.micros)));
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null) { this.exitCode = code; this.signalCode = signal; this.emit("exit", code, signal); }
  get pulls() { return this.said.filter(line => line.startsWith("PULL")); }
}
class FakePhone extends EventEmitter {
  readyState = 1; pings = 0; terminated = false;
  readonly text: Json[] = []; readonly pictures: Buffer[] = [];
  closed?: [number | undefined, string | undefined];
  send(data: string | Buffer, _options: unknown, done?: () => void) { if (Buffer.isBuffer(data)) this.pictures.push(data); else this.text.push(JSON.parse(data) as Json); done?.(); }
  close(code?: number, reason?: string) { this.closed ??= [code, reason]; this.readyState = 3; this.emit("close", code); }
  terminate() { this.terminated = true; this.readyState = 3; this.emit("close", 1006); }
  ping() { this.pings++; }
  say(message: unknown) { this.emit("message", Buffer.from(typeof message === "string" ? message : JSON.stringify(message)), false); }
}
const KEY = Buffer.alloc(32, 7).toString("base64"), OTHER = Buffer.alloc(32, 9).toString("base64");
const MONITORS = [{ id: "4", name: "Side", width: 1920, height: 1080, main: false }, { id: "1", name: "Built-in", width: 3024, height: 1964, main: true }];

describe("the whole screen", () => {
  let root: string, policy: ScreenPolicy | undefined, paired: Set<string>, probe: ScreenProbe, helpers: FakeHelper[], restore: () => void, probes: number;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "phren-screen-"));
    vi.stubEnv("PHREN_BRIDGE_HOME", root);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
    policy = newScreenPolicy([{ key: KEY, name: "Sample phone" }]); paired = new Set([KEY, OTHER]);
    probe = { screenRecording: true, input: true, locked: false, displays: MONITORS }; helpers = []; probes = 0;
    restore = setScreenDeps({ supported: () => true, policy: async () => policy, paired: async () => paired, helper: async () => "/unused", now: () => Date.now(),
      probe: async () => { probes++; return probe; },
      spawn: (_binary, display, phoneName, mode) => { const helper = new FakeHelper(display, phoneName, mode); helpers.push(helper); return helper as unknown as ChildProcess; } });
  });
  afterEach(async () => { resetScreenViews(); restore(); vi.useRealTimers(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

  const open = (display = "1", key = KEY, mode: "view" | "control" = "view") => { const phone = new FakePhone(); void viewScreen(phone as unknown as ViewerClient, { mode, display }, key); return phone; };
  /** A phone that watches, with the first PULL waiting. */
  const watching = async (display?: string, mode?: "view" | "control") => {
    const phone = open(display, KEY, mode), count = helpers.length;
    await vi.waitFor(() => expect(helpers).toHaveLength(count + 1));
    const helper = helpers.at(-1)!;
    helper.ready();
    await vi.waitFor(() => expect(helper.pulls).toHaveLength(1));
    return { phone, helper };
  };
  const refused = async (display?: string, key?: string) => { const phone = open(display, key); await vi.waitFor(() => expect(phone.closed).toBeDefined()); return phone.closed; };
  const pullAfterAck = async (phone: FakePhone, helper: FakeHelper, message: unknown = { type: "ack", seq: phone.pictures.length }) => {
    const before = helper.pulls.length;
    phone.say(message);
    await vi.advanceTimersByTimeAsync(300);
    expect(helper.pulls).toHaveLength(before + 1);
  };
  const logRows = async () => (await readFile(path.join(root, "screen", "log.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line) as Json);

  describe("status", () => {
    it("lists the monitors, the main one first, when everything is in place", async () => {
      expect(await screenStatus(KEY)).toEqual({ version: 1, state: "ready", modes: ["view"], displays: [MONITORS[1], MONITORS[0]], retryAt: null, fix: null, controlFix: "phren screen on --control", protection: "mistakes", idleMinutes: 10 });
    });
    it("says why there is nothing to see, and finds nothing out for a phone that may not look", async () => {
      const state = async (key = KEY) => { resetScreenViews(); const answer = await screenStatus(key); expect(answer.displays).toEqual([]); return answer; };
      probe = { ...probe, displays: [] }; expect((await state()).state).toBe("no-display");
      probe = { screenRecording: false, input: true, locked: false, displays: MONITORS }; expect(await state()).toMatchObject({ state: "permission-missing", fix: screenPermissionFix() });
      probe = { ...probe, locked: true }; expect((await state()).state).toBe("locked");
      const seen = probes;
      expect(await state(OTHER)).toMatchObject({ state: "phone-not-allowed", fix: "phren screen on" });
      paired.delete(KEY); expect((await state()).state).toBe("phone-not-allowed");
      policy = undefined; expect(await state()).toMatchObject({ state: "off", fix: "phren screen on" });
      restore(); restore = setScreenDeps({ supported: () => false }); expect((await state()).state).toBe("unsupported");
      expect(probes).toBe(seen);
    });
    it("names the helper's real place in the way to the permission", async () => {
      probe = { ...probe, screenRecording: false };
      expect(screenPermissionFix("darwin")).toContain(` ${path.join(root, "native", "screenview")} `);
      vi.stubEnv("PHREN_BRIDGE_HOME", ""); vi.stubEnv("HOME", homedir());
      expect(screenPermissionFix("darwin")).toContain(` ~/${path.join(".local", "share", "phren", "bridge", "native", "screenview")} `);
      expect((await screenStatus(KEY)).fix).toBe(screenPermissionFix());
    });
    it("does not wait for the helper to be built, and says when it cannot be", async () => {
      let fail: () => void = () => {};
      const undo = setScreenDeps({ helper: () => new Promise((_resolve, reject) => { fail = () => reject(new Error("no compiler")); }) });
      const answered = vi.fn();
      void screenStatus(KEY).then(status => answered(status.state));
      await vi.waitFor(() => expect(answered).toHaveBeenCalledWith("preparing"), 10_000);
      fail(); await vi.advanceTimersByTimeAsync(1);
      expect((await screenStatus(KEY)).state).toBe("helper-missing");
      undo();
    });
    it("says when the helper does not answer, and asks it again", async () => {
      const undo = setScreenDeps({ probe: async () => { throw new Error("no answer"); } });
      await expect(screenStatus(KEY)).rejects.toMatchObject({ status: 503, details: { code: "screen-helper" } });
      undo();
      expect((await screenStatus(KEY)).state).toBe("ready");
    });
    it("is busy, with the monitors, while somebody watches", async () => {
      await watching();
      expect(await screenStatus(KEY)).toMatchObject({ state: "busy", displays: [{ id: "1" }, { id: "4" }] });
    });
  });

  it("refuses a view for the same reasons, without starting the helper", async () => {
    expect(await refused("1", OTHER)).toEqual([1008, "phone-not-allowed"]);
    policy = undefined;
    expect(await refused()).toEqual([1008, "off"]);
    expect(helpers).toHaveLength(0);
  });

  it("asks for no picture before the sign is up, and for the chosen monitor only", async () => {
    const phone = open("4");
    await vi.waitFor(() => expect(helpers).toHaveLength(1));
    expect(helpers[0]).toMatchObject({ display: "4", phoneName: "Sample phone" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(helpers[0].said).toEqual([]);
    helpers[0].ready();
    await vi.waitFor(() => expect(helpers[0].said).toEqual(["PULL 1 1"]));
    expect(phone.closed).toBeUndefined();
  });

  it("ends when the sign does not come up", async () => {
    const phone = open();
    await vi.waitFor(() => expect(helpers).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(SCREEN_FIRST_PICTURE_MS);
    expect(phone.closed).toEqual([1011, "capture-failed"]);
    expect(helpers[0].said).toEqual(["STOP"]);
  });

  it("ends when the sign is up but no picture comes", async () => {
    const { phone, helper } = await watching();
    helper.onPull = () => queueMicrotask(() => { if (!phone.closed) helper.say(record(0)); });
    helper.say(record(0));
    await vi.advanceTimersByTimeAsync(SCREEN_FIRST_PICTURE_MS - 2_000);
    expect(phone.closed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(phone.closed).toEqual([1011, "capture-failed"]);
  });

  it("sends one picture at a time, each after the last one's ack", async () => {
    const { phone, helper } = await watching();
    helper.answer();
    expect(phone.text).toEqual([{ type: "start", version: 1, mode: "view", display: "1", codec: "h264", epoch: 1, width: 960, height: 480, tier: 1, maxTier: 3 }]);
    expect(phone.pictures[0].readUInt32BE(12)).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(helper.pulls).toHaveLength(1);
    await pullAfterAck(phone, helper);
    expect(phone.text[1]).toMatchObject({ type: "stats", seq: 1, tier: 1 });
    expect(helper.pulls[1]).toBe("PULL 1 0");
    helper.answer();
    expect(phone.pictures[1].readUInt32BE(12)).toBe(2);
    expect(phone.text.filter(row => row.type === "start")).toHaveLength(1);
    // An old ack says nothing about the picture on its way.
    phone.say({ type: "ack", seq: 1 });
    await vi.advanceTimersByTimeAsync(500);
    expect(helper.pulls).toHaveLength(2);
  });

  it("asks again when nothing changed, at most as often as the tier allows", async () => {
    const { helper } = await watching();
    helper.say(record(0));
    await vi.advanceTimersByTimeAsync(20);
    expect(helper.pulls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(130);
    expect(helper.pulls).toEqual(["PULL 1 1", "PULL 1 1"]);
  });

  it("asks for a key picture and announces a new epoch for another tier and after a picture the phone could not decode", async () => {
    const { phone, helper } = await watching();
    helper.answer();
    phone.say({ type: "set", tier: 3 });
    await pullAfterAck(phone, helper);
    expect(helper.pulls.at(-1)).toBe("PULL 3 1");
    helper.answer();
    await pullAfterAck(phone, helper, { type: "keyframe", seq: 2 });
    expect(helper.pulls.at(-1)).toBe("PULL 3 1");
    helper.answer();
    expect(phone.text.filter(row => row.type === "start")).toMatchObject([{ epoch: 1, tier: 1 }, { epoch: 2, tier: 3, width: 1920 }, { epoch: 3, tier: 3 }]);
  });

  it("announces a new epoch when the helper says it restarted by itself, also at the same size", async () => {
    const { phone, helper } = await watching();
    helper.answer({ restarted: true });
    await pullAfterAck(phone, helper);
    // A key picture alone is no restart.
    helper.answer({ sync: true });
    await pullAfterAck(phone, helper);
    expect(helper.pulls.at(-1)).toBe("PULL 1 0");
    helper.answer({ restarted: true });
    const start = { type: "start", width: 960, height: 480, tier: 1 };
    expect(phone.text.filter(row => row.type === "start")).toMatchObject([{ ...start, epoch: 1 }, { ...start, epoch: 2 }]);
    expect(phone.pictures).toHaveLength(3);
  });

  it("begins with tier 1 although the phone chose another one before the first picture", async () => {
    const phone = open();
    phone.say({ type: "set", tier: 3 });
    await vi.waitFor(() => expect(helpers).toHaveLength(1));
    helpers[0].ready();
    await vi.waitFor(() => expect(helpers[0].pulls).toEqual(["PULL 1 1"]));
    helpers[0].answer();
    await pullAfterAck(phone, helpers[0]);
    expect(helpers[0].pulls.at(-1)).toBe("PULL 3 1");
    helpers[0].answer();
    expect(phone.text.filter(row => row.type === "start")).toMatchObject([{ tier: 1, epoch: 1 }, { tier: 3, epoch: 2 }]);
  });

  it("goes down when pictures are too large, and gives up at the smallest", async () => {
    const { phone, helper } = await watching();
    helper.say(record(2));
    await vi.advanceTimersByTimeAsync(300);
    expect(helper.pulls.at(-1)).toBe("PULL 0 1");
    phone.say({ type: "set", tier: 3 });
    for (let i = 0; i < 3; i++) { helper.say(record(2)); await vi.advanceTimersByTimeAsync(300); }
    expect(helper.pulls.every(line => !line.startsWith("PULL 3"))).toBe(true);
    expect(phone.closed).toEqual([1013, "slow-link"]);
  });

  it.each([
    ["a second picture nobody asked for", (helper: FakeHelper) => { helper.answer(); helper.answer(); }],
    ["a picture larger than the tier", (helper: FakeHelper) => helper.answer({ size: 3 })],
    ["a picture that needs an earlier one as the first", (helper: FakeHelper) => helper.answer({ sync: false })],
    ["a restart that begins without a key picture", (helper: FakeHelper) => helper.answer({ restarted: true, sync: false })],
    ["a record without a meaning", (helper: FakeHelper) => helper.say(record(9))],
  ])("ends on %s", async (_name, misbehave) => {
    const { phone, helper } = await watching();
    misbehave(helper);
    expect(phone.closed).toEqual([1011, "capture-failed"]);
  });

  describe("whatever is not in the contract ends it", () => {
    it.each([
      { type: "tap", x: 0.5, y: 0.5 }, { type: "key", key: "return" }, { type: "text", text: "x" }, { type: "scroll", dx: 1, dy: 1 },
      { type: "ack", seq: 2 }, { type: "set", tier: 4 }, { type: "use", x: 1 }, "not json", JSON.stringify({ type: "use", pad: "x".repeat(300) }),
    ])("%j", async message => {
      const { phone, helper } = await watching();
      helper.answer();
      phone.say(message);
      expect(phone.closed).toEqual([1008, "bad-control"]);
      expect(helper.said.at(-1)).toBe("STOP");
    });
  });

  it.each([[3, 1008, "permission-missing"], [5, 4404, "display-gone"], [6, 1008, "off"], [9, 1008, "sign-closed"], [11, 1008, "locked"], [4, 1011, "capture-failed"]])(
    "helper exit %i closes with %i %s and nobody is kept out", async (exit, code, reason) => {
      const { phone, helper } = await watching();
      helper.exit(exit);
      expect(phone.closed).toEqual([code, reason]);
      helper.answer();
      expect(phone.pictures).toHaveLength(0);
      expect((await screenStatus(KEY)).state).toBe("ready");
    });

  it.each([["Stop", 10, null, "stopped"], ["ending the sign's process", null, "SIGKILL", "sign-closed"]] as const)(
    "%s at the computer keeps everybody out for a while, also after a restart", async (_name, code, signal, reason) => {
      const { phone, helper } = await watching();
      helper.exit(code, signal);
      expect(phone.closed).toEqual([1008, reason]);
      const until = Date.now() + SCREEN_STOP_MS;
      expect(await refused()).toEqual([1008, "stopped"]);
      await vi.waitFor(async () => expect(await readdir(path.join(root, "screen"))).toContain("stopped.json"));
      resetScreenViews();
      const status = await screenStatus(KEY);
      expect(status.state).toBe("stopped");
      expect(Math.abs(status.retryAt! - until)).toBeLessThan(1_000);
      await vi.advanceTimersByTimeAsync(SCREEN_STOP_MS);
      expect((await screenStatus(KEY)).state).toBe("ready");
    });

  it("counts Stop also when the view was just ending by itself", async () => {
    const { phone, helper } = await watching();
    phone.close(1000);
    helper.exit(10);
    expect((await screenStatus(KEY)).state).toBe("stopped");
  });

  it("ends when switched off and when the phone is unpaired", async () => {
    const first = await watching();
    policy = undefined;
    await vi.advanceTimersByTimeAsync(600);
    expect(first.phone.closed).toEqual([1008, "off"]);
    first.helper.exit(0);
    policy = newScreenPolicy([{ key: KEY, name: "Sample phone" }]);
    const second = await watching();
    paired.delete(KEY);
    await vi.advanceTimersByTimeAsync(600);
    expect(second.phone.closed).toEqual([1008, "phone-not-allowed"]);
  });

  it("lets one phone watch; the next one gets in when the first helper is gone", async () => {
    const first = await watching();
    expect(await refused("4")).toEqual([1013, "busy"]);
    expect(first.phone.closed).toBeUndefined();
    first.phone.close(1000);
    const second = open("4");
    await vi.advanceTimersByTimeAsync(100);
    expect(helpers).toHaveLength(1);
    expect(first.helper.said.at(-1)).toBe("STOP");
    first.helper.exit(0);
    await vi.waitFor(() => expect(helpers).toHaveLength(2));
    expect(second.closed).toBeUndefined();
    expect(helpers[1].display).toBe("4");
  });

  it("forces a helper out that ignores STOP", async () => {
    const { phone, helper } = await watching();
    phone.close(1000);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(helper.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("lets a helper release a held button when the Hook itself ends, and never cuts off one that is stopping", async () => {
    const { phone, helper } = await watching("1");
    leaveScreenHelper();
    expect(helper.signals).toEqual(["SIGTERM"]);
    helper.signals.length = 0;
    phone.close(1000);
    expect(helper.said.at(-1)).toBe("STOP");
    leaveScreenHelper();
    expect(helper.signals).toEqual([]);
  });

  it("warns, then ends without use, while the phone keeps acknowledging pictures", async () => {
    const { phone, helper } = await watching();
    const picture = () => { if (phone.closed) return; helper.answer(); phone.say({ type: "ack", seq: phone.pictures.length }); };
    helper.onPull = line => { if (line.startsWith("PULL")) queueMicrotask(picture); };
    picture();
    const wait = async (ms: number) => { for (let left = ms; left > 0; left -= 10_000) { await vi.advanceTimersByTimeAsync(Math.min(left, 10_000)); phone.emit("pong"); } };
    await wait(SCREEN_IDLE_MS - SCREEN_IDLE_WARNING_MS);
    expect(phone.text.filter(row => row.type === "idle")).toEqual([{ type: "idle", closesInMs: SCREEN_IDLE_WARNING_MS }]);
    const acknowledged = phone.text.filter(row => row.type === "stats").length;
    expect(acknowledged).toBeGreaterThan(1_000);
    phone.say({ type: "use" });
    await wait(SCREEN_IDLE_WARNING_MS);
    expect(phone.closed).toBeUndefined();
    await wait(SCREEN_IDLE_MS);
    expect(phone.text.filter(row => row.type === "stats").length).toBeGreaterThan(acknowledged);
    expect(phone.closed).toEqual([1000, "idle"]);
  });

  it("ends for a phone that is gone or too slow, and for a helper that hangs", async () => {
    const slow = await watching();
    slow.helper.answer();
    await vi.advanceTimersByTimeAsync(SCREEN_ACK_MS);
    expect(slow.phone.closed).toEqual([1013, "slow-link"]);
    slow.helper.exit(0);
    const hung = await watching();
    await vi.advanceTimersByTimeAsync(SCREEN_PULL_MS);
    expect(hung.phone.closed).toEqual([1011, "capture-failed"]);
    hung.helper.exit(0);
    const gone = await watching();
    gone.helper.answer();
    gone.phone.say({ type: "ack", seq: 1 });
    await vi.waitFor(() => expect(gone.helper.pulls).toHaveLength(2));
    gone.helper.onPull = () => queueMicrotask(() => gone.helper.say(record(0)));
    gone.helper.say(record(0));
    await vi.advanceTimersByTimeAsync(45_000);
    expect(gone.phone.terminated).toBe(true);
    expect(gone.helper.said.at(-1)).toBe("STOP");
  });

  it("shows nothing when its line in the log cannot be written", async () => {
    await writeFile(path.join(root, "screen"), "in the way");
    const phone = open();
    await vi.waitFor(() => expect(helpers).toHaveLength(1));
    helpers[0].ready();
    await vi.waitFor(() => expect(phone.closed).toEqual([1008, "log-failed"]));
    expect(helpers[0].pulls).toEqual([]);
  });

  it("writes when, which phone and view, and never a picture", async () => {
    const { phone, helper } = await watching("4");
    helper.answer();
    phone.close(1000); helper.exit(0);
    await vi.waitFor(async () => expect(await logRows()).toHaveLength(2));
    const rows = await logRows();
    expect(rows.map(row => row.event)).toEqual(["start", "end"]);
    for (const row of rows) { expect(Object.keys(row).sort()).toEqual(["at", "event", "key", "mode", "phone"]); expect(row).toMatchObject({ mode: "view", phone: "Sample phone" }); }
    expect(await readdir(root, { recursive: true })).toEqual(expect.arrayContaining(["screen"]));
    expect((await readdir(path.join(root, "screen"))).sort()).toEqual(["log.jsonl"]);
  });

  it("closes with the Hook and opens no more", async () => {
    const { phone } = await watching();
    closeScreenViews();
    expect(phone.closed).toEqual([1001, "shutdown"]);
    expect(await refused()).toEqual([1001, "shutdown"]);
  });

  it("tells the phones once each time it is switched on", async () => {
    const notify = vi.fn(async () => true);
    await announceScreenPolicy(notify); await announceScreenPolicy(notify);
    expect(notify).toHaveBeenCalledExactlyOnceWith("Sample phone", false);
    policy = newScreenPolicy([{ key: KEY, name: "Sample phone" }], undefined, true);
    await announceScreenPolicy(notify);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith("Sample phone", true);
  });

  it("tells again later when the notice did not go out", async () => {
    const notify = vi.fn(async () => false);
    await announceScreenPolicy(notify); await announceScreenPolicy(notify);
    expect(notify).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(ANNOUNCE_RETRY_MS);
    notify.mockResolvedValue(true);
    await announceScreenPolicy(notify); await vi.advanceTimersByTimeAsync(ANNOUNCE_RETRY_MS); await announceScreenPolicy(notify);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  describe("with mouse and keyboard", () => {
    const allow = () => { policy = newScreenPolicy([{ key: KEY, name: "Sample phone" }], undefined, true); };
    const input = (id: number, act: Record<string, unknown>) => ({ type: "input", id, do: act });
    /** A phone in control that has its first picture. */
    const using = async () => { allow(); const both = await watching("1", "control"); both.helper.answer(); return both; };

    it("is offered only where it is switched on and the computer takes input", async () => {
      allow();
      expect(await screenStatus(KEY)).toMatchObject({ state: "ready", modes: ["view", "control"], controlFix: null });
      resetScreenViews(); probe = { ...probe, input: false };
      expect(await screenStatus(KEY)).toMatchObject({ state: "ready", modes: ["view"], controlFix: screenControlFix() });
    });
    it("never begins with a switch for viewing only, and ends when that is all that is left", async () => {
      const phone = open("1", KEY, "control");
      await vi.waitFor(() => expect(phone.closed).toEqual([1008, "control-off"]));
      expect(helpers).toHaveLength(0);
      const started = await using();
      expect(started.helper.mode).toBe("control");
      policy = newScreenPolicy([{ key: KEY, name: "Sample phone" }]);
      await vi.advanceTimersByTimeAsync(600);
      expect(started.phone.closed).toEqual([1008, "control-off"]);
    });
    it("passes each act on in the helper's words and says whether it was done", async () => {
      const { phone, helper } = await using();
      const acts: [Record<string, unknown>, string][] = [
        [{ act: "move", x: 0, y: 65_535 }, "move 0 65535"], [{ act: "click", x: 1, y: 2, button: "right", count: 2 }, "click 1 2 right 2"],
        [{ act: "drag", x: 1, y: 2, phase: "down" }, "drag 1 2 down"], [{ act: "scroll", x: 1, y: 2, dx: 0, dy: -40 }, "scroll 1 2 0 -40"],
        [{ act: "text", text: "héllo\nthere 😀" }, `text ${Buffer.from("héllo\nthere 😀").toString("base64")}`], [{ act: "key", key: "c", mods: ["cmd", "shift"] }, "key c 9"],
      ];
      for (const [index, [act, line]] of acts.entries()) { phone.say(input(index + 1, act)); expect(helper.said.at(-1)).toBe(`INPUT ${index + 1} ${line}`); }
      helper.say(record(5, Buffer.from([0, 0, 0, 1, 1]))); helper.say(record(5, Buffer.from([0, 0, 0, 2, 0])));
      expect(phone.text.slice(-2)).toEqual([{ type: "did", id: 1, ok: true }, { type: "did", id: 2, ok: false }]);
      expect(phone.text[0]).toMatchObject({ type: "start", mode: "control" });
      phone.close();
      await vi.waitFor(async () => expect((await logRows()).map(row => [row.event, row.mode])).toEqual([["start", "control"], ["end", "control"]]));
      expect(await readFile(path.join(root, "screen", "log.jsonl"), "utf8")).not.toMatch(/llo|click|key c/);
    });
    it("presses nothing before the first picture or when too much waits", async () => {
      allow();
      const { phone, helper } = await watching("1", "control"), act = { act: "move", x: 1, y: 1 };
      phone.say(input(1, act));
      expect(phone.text).toEqual([{ type: "did", id: 1, ok: false }]);
      helper.answer();
      for (let id = 1; id <= 33; id++) phone.say(input(id, act));
      expect(helper.said.filter(line => line.startsWith("INPUT"))).toHaveLength(32);
      expect(phone.text.at(-1)).toEqual({ type: "did", id: 33, ok: false });
    });
    it("ends on anything that is no act, and a view takes none at all", async () => {
      const click = { act: "click", x: 1, y: 1, button: "left", count: 1 };
      for (const act of [{ act: "run", text: "x" }, { ...click, x: 65_536 }, { ...click, x: 0.5 }, { ...click, count: 4 }, { ...click, more: 1 }, { act: "key", key: "c 9\nSTOP", mods: [] }, { act: "text", text: "\u001b[A" }, { act: "text", text: "\ud800" }, { act: "text", text: "x".repeat(501) }]) {
        resetScreenViews(); const { phone, helper } = await using(), said = helper.said.length;
        phone.say(input(1, act));
        expect(phone.closed, JSON.stringify(act)).toEqual([1008, "bad-control"]);
        expect(helper.said.slice(said)).toEqual(["STOP"]);
      }
      resetScreenViews(); const { phone, helper } = await watching(); helper.answer();
      phone.say(input(1, click));
      expect(phone.closed).toEqual([1008, "bad-control"]);
    });
    it("counts as use, and a missing permission has its own word", async () => {
      const { phone, helper } = await using();
      phone.say({ type: "ack", seq: 1 });
      await vi.advanceTimersByTimeAsync(5_000);
      phone.say(input(1, { act: "move", x: 1, y: 1 }));
      expect(phone.text.some(message => message.type === "idle")).toBe(false);
      helper.exit(12);
      expect(phone.closed).toEqual([1008, "control-permission-missing"]);
    });
  });

  it.runIf(process.platform !== "win32")("sees Stop and a killed sign from a real process", async () => {
    vi.useRealTimers();
    const code = "process.stdout.write(Buffer.from([0,0,0,1,3])); process.stdin.on('data', d => { if (String(d).startsWith('PULL') && process.argv[1] === '7') process.exit(10); }); process.stdin.on('end', () => process.exit(0));";
    const children: ChildProcess[] = [];
    const undo = setScreenDeps({ spawn: (_binary, display) => { const child = spawn(process.execPath, ["-e", code, display], { stdio: ["pipe", "pipe", "ignore"] }); children.push(child); return child; } });
    try {
      const stopped = open("7");
      await vi.waitFor(() => expect(stopped.closed).toEqual([1008, "stopped"]), 10_000);
      resetScreenViews(); await vi.waitFor(() => rm(path.join(root, "screen", "stopped.json")));
      const phone = open("1");
      await vi.waitFor(async () => expect(await logRows()).toHaveLength(3), 10_000);
      process.kill(children[1].pid!, "SIGKILL");
      await vi.waitFor(() => expect(phone.closed).toEqual([1008, "sign-closed"]), 10_000);
    } finally { undo(); for (const child of children) child.kill("SIGKILL"); }
  }, 40_000);
});

it.runIf(process.platform === "linux")("the Linux helper hears from the desktop that a held button is up before it ends", () => {
  const code = `
import runpy, sys, threading
made = runpy.run_path(sys.argv[1], run_name="helper")
said = []
class Way:
    def send(self, *_): said.append("sent")
    def round_trip(self, seconds): said.append("answered"); raise OSError("gone")
hands = made["Hands"].__new__(made["Hands"])
hands.way, hands.pointer, hands.wire, hands.held = Way(), 1, threading.RLock(), (1, 1)
made["LET_GO"].append(hands.let_go)
made["LET_GO"].append(lambda: print(" ".join(said), flush=True))
made["finish"](7)
`;
  const run = spawnSync("python3", ["-B", "-c", code, fileURLToPath(new URL("./native/screenview-linux.py", import.meta.url))], { encoding: "utf8" });
  expect({ status: run.status, said: run.stdout.trim() }).toEqual({ status: 7, said: "sent sent answered" });
});

describe("a picture from the helper", () => {
  it("must match the wire exactly", () => {
    const good = picture(1, true, 5);
    expect(readPicture(good, 960)).toEqual({ sync: true, width: 960, height: 480, micros: 5n });
    const spoiled: [string, (bytes: Buffer) => Buffer][] = [
      ["magic", bytes => { bytes[0] = 0; return bytes; }], ["flags", bytes => { bytes[4] = 3; return bytes; }], ["sets", bytes => { bytes[5] = 1; return bytes; }],
      ["odd size", bytes => { bytes.writeUInt16BE(481, 8); return bytes; }], ["reserved", bytes => { bytes[11] = 1; return bytes; }], ["sequence", bytes => { bytes[15] = 1; return bytes; }],
      ["cut off", bytes => bytes.subarray(0, -1)], ["no unit", bytes => bytes.subarray(0, 32)], ["set order", bytes => { bytes[26] = 0x68; return bytes; }],
      ["too long", () => picture(1, true, 5, SCREEN_MAX_MESSAGE)],
    ];
    for (const [name, spoil] of spoiled) expect(() => readPicture(spoil(Buffer.from(good)), 960), name).toThrow();
  });
});

describe("the helper's source", () => {
  const file = path.join(import.meta.dirname, "native", "screenview.swift");
  it("never asks macOS for a permission", async () => {
    expect(await readFile(file, "utf8")).not.toMatch(/CGRequest\w*Access|AXIsProcessTrusted|tccutil/);
  });
  it("reads the switch where the command stores it", async () => {
    expect(await readFile(file, "utf8")).toContain(`let policyFolder = "${path.posix.dirname(policyPlace(501, "darwin").file)}"`);
    expect(await readFile(path.join(path.dirname(file), "screenview-linux.py"), "utf8")).toContain(`POLICY_FOLDER = "${path.posix.dirname(policyPlace(1000, "linux").file)}"`);
  });
  it("says the same to the Hook on Linux: records, limits and exit codes, keys", async () => {
    const linux = await readFile(path.join(path.dirname(file), "screenview-linux.py"), "utf8"), mac = await readFile(file, "utf8");
    expect(linux).toContain("USAGE, PERMISSION, FAILURE, DISPLAY_GONE, OFF, SIGN, STOP, LOCKED, NO_INPUT = 2, 3, 4, 5, 6, 9, 10, 11, 12");
    expect(mac).toContain("usage: Int32 = 2, permission: Int32 = 3, failure: Int32 = 4, displayGone: Int32 = 5, off: Int32 = 6, sign: Int32 = 9, stop: Int32 = 10, locked: Int32 = 11, noInput: Int32 = 12");
    const tiers = [...linux.matchAll(/\((\d+), (\d+), ([\d_]+)\)/g)].slice(0, 4).map(row => [Number(row[1]), Number(row[2]), row[3]]);
    expect(tiers).toEqual([...mac.matchAll(/Tier\(size: (\d+), fps: (\d+), bitrate: ([\d_]+)\)/g)].map(row => [Number(row[1]), Number(row[2]), row[3]]));
    expect(tiers.map(([size, fps]) => ({ size, fps }))).toEqual([...SCREEN_TIERS]);
    // One way in for input each, behind the checks; no other program is started for it.
    expect(linux).not.toMatch(/uinput|wtype|ydotool|dispatch/);
    for (const key of SCREEN_KEYS.filter(key => !/^f\d/.test(key))) { expect(linux, key).toContain(`"${key}": `); expect(mac, key).toContain(`"${key}": `); }
  });
  it.runIf(process.platform === "darwin")("passes the compiler's type check, which builds and runs nothing", () => { execFileSync("/usr/bin/swiftc", ["-typecheck", file], { stdio: "pipe" }); }, 180_000);
});

describe("only the owner's paired phone gets in", () => {
  let home: string, root: string;
  const restores: (() => void)[] = [];
  const device = () => { const pair = generateKeyPairSync("ed25519"); return { key: pair.privateKey, raw: pair.publicKey.export({ format: "der", type: "spki" }).subarray(12) }; };
  const phone = device();
  const line = (raw: Buffer) => `restrict,pty,command="sh ~/.local/share/phren/bridge/dispatch" ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), raw]).toString("base64")} phren-iphone\n`;
  function signed(method: string, pathname: string, body = "", by: { key: KeyObject; raw: Buffer } = phone, at = Date.now()): Record<string, string> {
    const payload = Buffer.from(JSON.stringify({ domain: "phren-owner-request-v1", nonce: randomUUID(), at: new Date(at).toISOString(), method, path: pathname, body: createHash("sha256").update(body).digest("hex") }));
    return { [OWNER_PROOF_HEADER]: Buffer.from(JSON.stringify({ payload: payload.toString("base64"), signature: sign(null, payload, by.key).toString("base64"), publicKey: by.raw.toString("base64") })).toString("base64url") };
  }
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "phren-sr-")); home = await mkdtemp(path.join(tmpdir(), "phren-sh-"));
    vi.stubEnv("PHREN_BRIDGE_HOME", root); vi.stubEnv("HOME", home); vi.stubEnv("USERPROFILE", home);
    await mkdir(path.join(home, ".ssh"), { recursive: true });
    await writeFile(path.join(home, ".ssh", "authorized_keys"), line(phone.raw));
    const policy = newScreenPolicy([{ key: phone.raw.toString("base64"), name: "Sample phone" }]);
    restores.push(setScreenDeps({ supported: () => true, policy: async () => policy, helper: async () => "/unused", probe: async () => ({ screenRecording: true, input: true, locked: false, displays: MONITORS }),
      spawn: (_binary, display, phoneName) => new FakeHelper(display, phoneName) as unknown as ChildProcess }));
  });
  afterEach(async () => { resetScreenViews(); while (restores.length) restores.pop()!(); vi.unstubAllEnvs(); for (const folder of [root, home]) await rm(folder, { recursive: true, force: true }); });

  const modules = { has: () => true, modules: BUILTIN_MODULES };
  async function request(url: string, headers: Record<string, string> = {}, body = "{}", method = "POST"): Promise<{ status: number; body: Json }> {
    const handler = createRouteHandler({ modules, info: { computer: { id: "00000000-0000-4000-8000-0000000000aa", name: "self" } }, streams: {} } as never);
    const req = Readable.from(body ? [Buffer.from(body)] : []) as IncomingMessage;
    Object.assign(req, { method, url, headers });
    let payload = "";
    const res = { statusCode: 200, setHeader() {}, end(value: string) { payload = value; } };
    await handler(req, res as unknown as ServerResponse);
    return { status: res.statusCode, body: payload ? JSON.parse(payload) as Json : {} };
  }
  const status = "/v1/screen/status";

  it("announces the function on every system", () => {
    expect(capabilitiesForModules(modules as never).screenView).toBe(1);
  });

  it("needs a signature for the very first status, and takes each only once", async () => {
    expect(await request(status)).toMatchObject({ status: 403, body: { code: "owner-proof-required" } });
    expect(await request(status, { "x-phren-owner-confirm": "wait" })).toMatchObject({ status: 403, body: { code: "owner-proof-required" } });
    const headers = signed("POST", status, "{}");
    expect(await request(status, headers)).toMatchObject({ status: 200, body: { state: "ready" } });
    expect(await request(status, headers)).toMatchObject({ status: 403, body: { code: "owner-proof-invalid" } });
    expect(await request(status, signed("POST", status, "{}", device()))).toMatchObject({ status: 403, body: { code: "owner-proof-invalid" } });
    expect(await request(status, signed("POST", status, "{}", phone, Date.now() - 600_000))).toMatchObject({ status: 403, body: { code: "owner-proof-invalid" } });
  });

  it("refuses agents and peers, a query, other fields and every other path", async () => {
    for (const origin of ["agent", "peer"]) expect(await request(status, { ...signed("POST", status, "{}"), "x-phren-origin": origin })).toMatchObject({ status: 403, body: { code: "screen-owner-only" } });
    for (const query of ["?", "?mode=control"]) expect(await request(status + query, signed("POST", status, "{}"))).toMatchObject({ status: 400, body: { code: "screen-bad-request" } });
    expect(await request(status, signed("POST", status, '{"mode":"control"}'), '{"mode":"control"}')).toMatchObject({ status: 400, body: { code: "screen-bad-request" } });
    for (const other of ["/v1/screen/view/1", "/v1/screen/control/1", "/v1/screen/input", "/v1/screen/on"]) expect((await request(other, signed("POST", other, "{}"))).status).toBe(404);
    expect((await request(status, signed("GET", status), "", "GET")).status).toBe(405);
  });

  describe.skipIf(process.platform === "win32")("on a running Hook", () => {
    let serving: Promise<void>, stop: NodeJS.SignalsListener | undefined, umask: number;
    const clients: WebSocket[] = [];
    const connect = (url: string, headers: Record<string, string> = {}) => {
      const client = new WebSocket(`ws+unix:${root}/hook.sock:${url}`, { headers });
      client.on("error", () => {}); clients.push(client);
      return client;
    };
    const answer = (url: string, headers: Record<string, string> = {}) => new Promise<number | string | undefined>(resolve => {
      const client = connect(url, headers);
      client.once("unexpected-response", (_request, response) => { response.resume(); resolve(response.statusCode); });
      client.once("open", () => resolve("open")); client.once("error", () => resolve("cut"));
    });
    beforeEach(async () => {
      vi.stubEnv("PHREN_PATH", path.join(home, "store")); vi.stubEnv("PHREN_HERDR_HOME", path.join(home, "herdr"));
      umask = process.umask();
      const before = process.listeners("SIGTERM");
      serving = serve("test"); void serving.catch(() => {});
      await vi.waitFor(() => { stop = process.listeners("SIGTERM").find(listener => !before.includes(listener)); expect(stop).toBeDefined(); }, 10_000);
    });
    afterEach(async () => { try { stop?.("SIGTERM"); for (const client of clients.splice(0)) client.terminate(); await serving; } finally { process.umask(umask); } });

    it("opens a view only with a fresh signature for that very monitor", async () => {
      const one = "/v1/screen/view/1";
      expect(await answer(one)).toBe(403);
      expect(await answer(one, signed("GET", "/v1/screen/view/4"))).toBe(403);
      // A signature for looking never opens control, nor the other way round.
      expect(await answer("/v1/screen/control/1", signed("GET", one))).toBe(403);
      expect(await answer(one, signed("GET", "/v1/screen/control/1"))).toBe(403);
      expect(await answer(one, signed("POST", one))).toBe(403);
      expect(await answer(one, signed("GET", one, "", device()))).toBe(403);
      for (const origin of ["agent", "peer"]) expect(await answer(one, { ...signed("GET", one), "x-phren-origin": origin })).toBe(403);
      expect(await answer(`${one}?display=4`, signed("GET", one))).toBe(400);
      for (const other of ["/v1/screen/input/1", "/v1/screen/view", "/v1/screen/view/1/2", "/v1/screen/view/a.b"]) expect(await answer(other, signed("GET", other))).toBe("cut");
      const headers = signed("GET", one);
      expect(await answer(one, headers)).toBe("open");
      expect(await answer(one, headers)).toBe(403);
    });

    it("takes a status and a view right after each other from a phone whose clock is ahead, each once and not after a restart", async () => {
      const view = "/v1/screen/view/1", ahead = Date.now() + 60_000;
      const first = signed("POST", status, "{}", phone, ahead), second = signed("GET", view, "", phone, ahead + 500);
      expect((await request(status, first)).status).toBe(200);
      expect(await answer(view, second)).toBe("open");
      expect((await request(status, first)).status).toBe(403);
      expect(await answer(view, second)).toBe(403);
      // A new Hook has only what the last one wrote down.
      const restarted = new OwnerProof(), empty = createHash("sha256").digest("hex");
      await expect(restarted.signer({ method: "GET", headers: second }, view, {}, empty)).rejects.toMatchObject({ details: { code: "owner-proof-invalid" } });
      await expect(restarted.signer({ method: "GET", headers: signed("GET", view, "", phone, ahead + 5_000) }, view, {}, empty)).resolves.toBe(phone.raw.toString("base64"));
    });

    it("closes an open view with the Hook", async () => {
      const client = connect("/v1/screen/view/1", signed("GET", "/v1/screen/view/1"));
      await once(client, "open");
      const closed = once(client, "close");
      stop!("SIGTERM"); stop = undefined;
      const [code, reason] = await closed;
      expect([code, String(reason)]).toEqual([1001, "shutdown"]);
    });
  });
});
