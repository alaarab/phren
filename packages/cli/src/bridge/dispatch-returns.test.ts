import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DispatchService, dispatchPhase, dispatchReceipt, dispatchStatus, reconcileInterruptedDispatches, updateReceipt, type Receipt } from "./dispatch.js";
import { recordBriefArrival, writeLaunchBrief } from "./launch-brief.js";
import { BACKGROUND_WAIT_MS, CLOSE_CONFIRM_MS, GONE_POLL_MS, LAUNCH_GRACE_MS, DispatchReturns, hookWorkers, NOTICE_MS, noticeLine, observe, POLL_MS, REPLY_LIMIT, returnRow, WAITING_NOTICE_MS, WATCH_MS, workerStates, type WorkerReaders } from "./dispatch-returns.js";
import { waitForDispatch } from "./dispatch-wait.js";
import { repointDispatchOrigins } from "./dispatch.js";
import { findPane } from "./herdr.js";
import { codexServers, LOST_TURN } from "./codex-servers.js";
import { localHost } from "./dispatch-hosts.js";
import { hookPeers, peerRequest } from "./peers.js";
import { object, objects, provider, type Json } from "./protocol.js";

vi.mock("./peers.js", () => ({ hookPeers: vi.fn(), peerRequest: vi.fn() }));

// The fake Herdr answers only with the recorded 0.9.1 snapshot. A test may
// move a pane to another status, but only to one the recorded schema allows.
const HERDR = "0.9.1";
const recorded = (file: string) => JSON.parse(readFileSync(new URL(`./fixtures/herdr/${HERDR}/${file}`, import.meta.url), "utf8"));
const statuses: string[] = recorded("schema.json").schemas.success_response.$defs.AgentStatus.enum;
function herdrSnapshot(overrides: Record<string, string> = {}, without: string[] = []): Json {
  const snapshot = structuredClone(recorded("snapshot.json").result.snapshot) as Json;
  snapshot.panes = objects(snapshot.panes).filter(pane => !without.includes(String(pane.pane_id))).map(pane => {
    const status = overrides[String(pane.pane_id)];
    if (status === undefined) return pane;
    if (!statuses.includes(status)) throw new Error(`Herdr ${HERDR} has no agent status ${status}`);
    return { ...pane, agent_status: status };
  });
  return snapshot;
}
/** Herdr's explicit session id, as the recorded panes carry it. */
const recordedIdentity = async (_server: string, pane: Json) => {
  const session = object(pane.agent_session);
  return session.kind === "id" && typeof session.value === "string" ? session.value : undefined;
};

const conductorPane = { server: "default", workspace: "w1P", tab: "w1P:t1", pane: "w1P:p1" };
const workerTarget = { server: "default", workspace: "w1P", tab: "w1P:t2", pane: "w1P:p2", source: "claude" as const,
  session: "00000003-1111-4111-8111-111111111111" };
const workingTarget = { server: "default", workspace: "w13", tab: "w13:t2", pane: "w13:p2", source: "claude" as const,
  session: "00000001-1111-4111-8111-111111111111" };
const remoteID = "30000000-0000-4000-8000-000000000001";
const brief = { computer: "Devbox", project: "phren", harness: "claude", prompt: "Run the parser checks", label: "parser checks" };

function readers(snapshot: () => Json, reply?: { completed: boolean; lastAssistant?: string; background?: number; awaited?: number }): WorkerReaders {
  return { snapshot: async () => snapshot(), identity: recordedIdentity, finalTurn: async () => reply };
}

function receipt(overrides: Partial<Receipt> = {}): Receipt {
  const at = new Date(0).toISOString();
  return { id: "40000000-0000-4000-8000-000000000001", computer: "Devbox", project: "phren", harness: "claude", label: "parser checks",
    createdAt: at, updatedAt: at, state: "accepted", target: workerTarget, ...overrides } as Receipt;
}

describe("the receiving Hook's worker states", () => {
  it("keeps the closing question when the reply is cut for transport", async () => {
    const question = "Which branch should I use?";
    const lastAssistant = "é".repeat(REPLY_LIMIT) + "\n\n" + question;
    const { workers } = await workerStates({ targets: [workerTarget] }, {
      ...readers(() => herdrSnapshot(), { completed: true, lastAssistant }), moves: async () => [],
    });
    const value = receipt();
    observe(value, JSON.parse(JSON.stringify(workers[0])), 1);
    expect(value.returned).toMatchObject({ state: "needs-you", question, truncated: true });
    expect(Buffer.byteLength(value.returned!.reply!)).toBeLessThanOrEqual(REPLY_LIMIT);
  });
  it("defers dirty checkout warnings while background tasks still run", async () => {
    const snapshot = herdrSnapshot();
    findPane(snapshot, workerTarget)!.cwd = "/repo";
    const result = await workerStates({ targets: [workerTarget] }, {
      ...readers(() => snapshot, { completed: true, lastAssistant: "Checks started.", background: 1 }), uncommitted: async () => 1,
    });
    expect(result.workers[0].unfinished).toBeUndefined();
  });
  it("recovers a Codex completion despite stale working status, respecting the live interrupt line", async () => {
    const target = { ...workingTarget, source: "codex" as const };
    const snapshot = herdrSnapshot();
    const pane = findPane(snapshot, workingTarget)!;
    pane.agent = "codex";
    const read = (screen: string) => workerStates({ targets: [target] }, {
      ...readers(() => snapshot, { completed: true, lastAssistant: "Passed." }),
      screen: async () => screen,
    });
    expect((await read("› Ask Codex to do anything\n GPT-6.3-Astra")).workers[0]).toMatchObject({ state: "done", reply: "Passed." });
    expect((await read("• Working (2m • esc to interrupt)\n› Ask Codex to do anything\n GPT-6.3-Astra")).workers[0].state).toBe("working");
  });
  it("reads working, finished, blocked and gone panes from the shared Herdr snapshot", async () => {
    const long = "é".repeat(REPLY_LIMIT);
    const answer = await workerStates({ targets: [workingTarget, workerTarget,
      { ...workerTarget, pane: "w1P:p9" }, { ...workerTarget, session: "00000009-1111-4111-8111-111111111111" }] },
    readers(() => herdrSnapshot(), { completed: true, lastAssistant: long }));
    expect(answer.workers[0]).toEqual({ state: "working", session: workingTarget.session });
    expect(answer.workers[1]).toMatchObject({ state: "done", session: workerTarget.session, completed: true, truncated: true });
    expect(Buffer.byteLength(answer.workers[1].reply!)).toBeLessThanOrEqual(REPLY_LIMIT);
    // A missing pane, or another conversation in it, is a gone worker.
    expect(answer.workers[2]).toEqual({ state: "gone" });
    expect(answer.workers[3]).toEqual({ state: "gone" });
    const blocked = await workerStates({ targets: [workerTarget] }, readers(() => herdrSnapshot({ "w1P:p2": "blocked" })));
    expect(blocked.workers[0]).toEqual({ state: "blocked", session: workerTarget.session });
  });

  it("checks a cached conversation mismatch against the live pane", async () => {
    const cached = herdrSnapshot();
    findPane(cached, workerTarget)!.agent_session = { kind: "id", agent: "claude", value: workingTarget.session };
    const freshSnapshot = vi.fn(async () => herdrSnapshot());
    const { workers } = await workerStates({ targets: [workerTarget] }, { ...readers(() => cached), freshSnapshot });
    expect(workers[0].state).toBe("done");
    expect(freshSnapshot).toHaveBeenCalledTimes(1);
    expect((await workerStates({ targets: [workerTarget] }, {
      ...readers(() => cached), freshSnapshot: async () => cached,
    })).workers[0].state).toBe("gone");
  });

  it("keeps the visible Codex worker active over a previous final reply", async () => {
    const owned = vi.spyOn(codexServers, "forTarget").mockReturnValue({
      threadId: workerTarget.session, activeTurn: "next", dispatchId: remoteID,
    } as never);
    try {
      const target = { ...workerTarget, source: "codex", dispatch: remoteID };
      const snapshot = herdrSnapshot();
      findPane(snapshot, workerTarget)!.agent = "codex";
      const { workers } = await workerStates({ targets: [target] }, readers(() => snapshot, { completed: true, lastAssistant: "Earlier" }));
      expect(workers[0].state).toBe("working");
    } finally { owned.mockRestore(); }
  });

  it("keeps a detached active turn working despite an earlier final reply", async () => {
    const owned = vi.spyOn(codexServers, "forTarget").mockReturnValue({
      threadId: workerTarget.session, activeTurn: "next", dispatchId: remoteID,
    } as never);
    try {
      const target = { ...workerTarget, source: "codex", dispatch: remoteID };
      const { workers } = await workerStates({ targets: [target] }, readers(() => ({ panes: [] }), { completed: true, lastAssistant: "Earlier" }));
      expect(workers[0].state).toBe("working");
    } finally { owned.mockRestore(); }
  });

  it("refreshes a cached snapshot once before calling a new Codex pane gone", async () => {
    const freshSnapshot = vi.fn(async () => herdrSnapshot());
    const answer = await workerStates({ targets: [workerTarget, workingTarget] }, {
      ...readers(() => ({ panes: [] })), freshSnapshot,
    });
    expect(answer.workers.map(row => row.state)).toEqual(["done", "working"]);
    expect(freshSnapshot).toHaveBeenCalledTimes(1);
    freshSnapshot.mockRejectedValueOnce(new Error("offline"));
    expect((await workerStates({ targets: [workerTarget] }, { ...readers(() => ({ panes: [] })), freshSnapshot })).workers[0].state).toBe("unavailable");
  });

  it("allows a new Codex launch to appear, but reports a missing established worker immediately", () => {
    const fresh = receipt({ brief: "launch", harness: "codex", target: { ...workerTarget, source: "codex" } });
    expect(observe(fresh, { state: "gone" }, LAUNCH_GRACE_MS - 1)).toBe(false);
    expect(fresh.returned).toBeUndefined();
    expect(observe(fresh, { state: "gone" }, LAUNCH_GRACE_MS)).toBe(true);
    expect(fresh.returned?.state).toBe("gone");
    const established = receipt(); observe(established, { state: "working" }, 1);
    observe(established, { state: "gone" }, 2); expect(established.returned?.state).toBe("gone");
    established.closedAt = new Date(3).toISOString();
    expect(observe(established, { state: "gone" }, 4)).toBe(false);
  });

  it("keeps an idle pane with no turn record working while its finished turn still awaits shells", async () => {
    const answer = await workerStates({ targets: [workerTarget] }, readers(() => herdrSnapshot(), { completed: true, lastAssistant: "Started.", awaited: 4 }));
    expect(answer.workers[0]).toEqual({ state: "working", session: workerTarget.session, completed: true, background: 4, ended: true, reply: "Started." });
    const settled = await workerStates({ targets: [workerTarget] }, readers(() => herdrSnapshot(), { completed: true, lastAssistant: "Done." }));
    expect(settled.workers[0]).toMatchObject({ state: "done", completed: true });
  });

  it("returns a worker whose only running task is an idle leftover shell done promptly", async () => {
    // The Mini's tabs, 2026-09-29: a finished turn that left a log tail or a
    // dev server running. The raw count names it, but no one awaits it, so it
    // must not hold the return for BACKGROUND_WAIT_MS.
    const answer = await workerStates({ targets: [workerTarget] }, readers(() => herdrSnapshot(), { completed: true, lastAssistant: "Left the server running.", background: 6, endless: 6 }));
    expect(answer.workers[0]).toEqual({ state: "done", session: workerTarget.session, completed: true, reply: "Left the server running." });
    // A leftover build is not awaited either, but its pane is not closed on it.
    const build = await workerStates({ targets: [workerTarget] }, readers(() => herdrSnapshot(), { completed: true, lastAssistant: "Tests pass.", background: 1 }));
    expect(build.workers[0]).toEqual({ state: "done", session: workerTarget.session, completed: true, background: 1, reply: "Tests pass." });
  });

  it("keeps a worker working while a sub-agent it started still runs", async () => {
    const answer = await workerStates({ targets: [workerTarget] }, {
      ...readers(() => herdrSnapshot(), { completed: true, lastAssistant: "Sub-agent started." }),
      children: async () => 1,
    });
    expect(answer.workers[0]).toEqual({ state: "working", session: workerTarget.session, completed: true, background: 1, ended: true, reply: "Sub-agent started." });
  });

  it("carries what the worker waits on from the approval reader, for a full target only", async () => {
    const card = { actionId: "act-1", tool: "Bash", request: "Run: rm -rf build" };
    const approval = vi.fn((_target: unknown) => card);
    const answer = await workerStates({ targets: [workingTarget, { ...workerTarget, pane: "w1P:p9" }] },
      { ...readers(() => herdrSnapshot()), approval });
    expect(answer.workers[0]).toEqual({ state: "working", session: workingTarget.session, approval: card });
    expect(answer.workers[1]).toEqual({ state: "gone" });
    // The reader gets the plain target, without the dispatch id.
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval).toHaveBeenCalledWith(workingTarget);
    const starting = { server: "default", workspace: "w13", tab: "w13:t2", pane: "w13:p2", source: "claude" as const, starting: true, startingToken: "a".repeat(64) };
    expect((await workerStates({ targets: [starting] }, { ...readers(() => herdrSnapshot()), approval })).workers[0]).not.toHaveProperty("approval");
    expect(approval).toHaveBeenCalledTimes(1);
  });

  it("leases the panes and reads approvals through the Hook's own methods", async () => {
    const hooks = { leaseDispatch: vi.fn(), workerApproval: vi.fn() };
    const seen = hookWorkers(hooks);
    await seen({ targets: [{ ...workingTarget, dispatch: remoteID }] }).catch(() => undefined);
    expect(hooks.leaseDispatch).toHaveBeenCalledWith([expect.objectContaining({ pane: workingTarget.pane, server: "default" })]);
  });

  it("returns a Codex worker whose app-server ended mid-turn as failed, not working forever", async () => {
    const codex = { ...workingTarget, source: "codex" as const };
    const at = new Date(5_000).toISOString();
    const lost = vi.fn((_server: string, _pane: string, session?: string) => session === codex.session ? { threadId: codex.session, turn: "turn-1", at } : undefined);
    // The recorded pane, running Codex.
    const snapshot = () => { const value = herdrSnapshot(); value.panes = objects(value.panes).map(pane => pane.pane_id === codex.pane ? { ...pane, agent: "codex" } : pane); return value; };
    const answer = await workerStates({ targets: [codex, { ...workerTarget }] }, { ...readers(snapshot), lost });
    expect(answer.workers[0]).toEqual({ state: "done", session: codex.session, completed: true, endedAt: at, error: LOST_TURN });
    // Only a Codex pane can lose its app-server.
    expect(answer.workers[1]).toMatchObject({ state: "done", session: workerTarget.session });
    expect(lost).toHaveBeenCalledTimes(1);
    const value = receipt({ target: codex });
    observe(value, { state: "working", session: codex.session }, 1_000);
    expect(observe(value, answer.workers[0], 6_000)).toBe(true);
    expect(value.returned).toMatchObject({ state: "failed", error: LOST_TURN });
  });

  it("returns a failed start to the lead even after the worker dropped to a shell", async () => {
    const codex = { ...workingTarget, source: "codex" as const };
    const lost = () => ({ threadId: codex.session, turn: "startup", dispatchId: remoteID, at: new Date(5000).toISOString(), reason: "socket disappeared" });
    const result = await workerStates({ targets: [{ ...codex, dispatch: remoteID }] }, { ...readers(() => ({ panes: [] })), lost });
    const value = receipt({ target: codex });
    observe(value, result.workers[0], 6000);
    expect(value.returned?.state).toBe("failed");
    expect(noticeLine([value])).toContain(`Worker ${value.label} on ${value.computer} failed to start: socket disappeared. Re-dispatch.`);
  });

  it("reports an unreachable Herdr as unavailable and refuses malformed requests", async () => {
    const failing: WorkerReaders = { ...readers(() => ({})), snapshot: async () => { throw new Error("no socket"); } };
    expect((await workerStates({ targets: [workerTarget] }, failing)).workers).toEqual([{ state: "unavailable" }]);
    await expect(workerStates({ targets: [] })).rejects.toThrow();
    await expect(workerStates({ targets: [workerTarget], extra: true })).rejects.toThrow();
  });
});

describe("recording transitions", () => {
  it("records done with the final reply once, and a later finished turn as a new return", () => {
    const value = receipt();
    expect(observe(value, { state: "working", session: workerTarget.session }, 1000)).toBe(true);
    expect(value.worker).toMatchObject({ state: "working", sawWorking: true });
    expect(value.returned).toBeUndefined();
    expect(observe(value, { state: "done", completed: true, reply: "Parser checks done, tests passed." }, 2000)).toBe(true);
    expect(value.returned).toMatchObject({ state: "done", reply: "Parser checks done, tests passed.", read: false });
    const first = value.returned!.turn;
    // Herdr turns done into idle once someone looks; the same reply is no new return.
    expect(observe(value, { state: "idle", completed: true, reply: "Parser checks done, tests passed." }, 3000)).toBe(false);
    expect(observe(value, { state: "idle", completed: true, reply: "Follow-up done." }, 4000)).toBe(true);
    expect(value.returned!.turn).not.toBe(first);
  });

  it("records a turn the harness ended on an error as failed, never done", () => {
    const limit = "You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Sep 26th, 2026 6:12 AM.";
    const value = receipt();
    observe(value, { state: "working" }, 1000);
    expect(observe(value, { state: "done", completed: true, error: limit }, 2000)).toBe(true);
    expect(value.worker!.state).toBe("failed");
    expect(value.returned).toMatchObject({ state: "failed", error: limit, read: false });
    expect(value.returned!.reply).toBeUndefined();
    expect(noticeLine([value])).toContain("failed, You’ve hit your usage limit.");
    // Herdr turning done into idle is no new return.
    expect(observe(value, { state: "idle", completed: true, error: limit }, 3000)).toBe(false);
  });

  it("names a question, a blocked pane and a gone worker, and ignores silence", () => {
    const value = receipt();
    observe(value, { state: "working" }, 1000);
    observe(value, { state: "done", completed: true, reply: "Two ways to fix it:\n1. Patch the parser\n2. Rewrite the lexer\nWhich do you prefer?" }, 2000);
    expect(value.returned).toMatchObject({ state: "needs-you", question: "Which do you prefer?" });
    observe(value, { state: "blocked" }, 3000);
    expect(value.returned).toMatchObject({ state: "blocked", read: false });
    expect(value.returned!.reply).toBeUndefined();
    expect(observe(value, { state: "unavailable" }, 4000)).toBe(false);
    observe(value, { state: "gone" }, 5000);
    expect(value.worker!.state).toBe("gone");
  });

  it("closes a finished worker whose pane ended later, and still reports one that had work left", () => {
    const value = receipt();
    observe(value, { state: "working" }, 1000);
    observe(value, { state: "done", completed: true, reply: "Merged." }, 2000);
    value.returned!.read = true;
    expect(observe(value, { state: "gone" }, 3000)).toBe(true);
    expect(value).toMatchObject({ closedAt: new Date(3000).toISOString(), returned: { state: "done", read: true, reply: "Merged." } });
    const busy = receipt();
    observe(busy, { state: "done", completed: true, reply: "Merged.", background: 1 }, 2000);
    observe(busy, { state: "gone" }, 3000);
    expect(busy.returned).toMatchObject({ state: "gone", read: false });
    // Closing would delete its clone, unpushed commits included.
    const cloned = receipt({ cloneDir: "/tmp/clone" });
    observe(cloned, { state: "done", completed: true, reply: "Merged." }, 2000);
    observe(cloned, { state: "gone" }, 3000);
    expect(cloned.closedAt).toBeUndefined();
    expect(cloned.returned).toMatchObject({ state: "gone" });
    // It had taken more work.
    const again = receipt();
    observe(again, { state: "done", completed: true, reply: "Merged." }, 2000);
    observe(again, { state: "working" }, 2500);
    observe(again, { state: "gone" }, 3000);
    expect(again.returned).toMatchObject({ state: "gone", read: false });
  });

  it("waits for an idle worker that never started, however long, and upgrades a starting target", () => {
    const starting = { server: "default", workspace: "w1P", tab: "w1P:t2", pane: "w1P:p2", source: "claude" as const, starting: true as const, startingToken: "a".repeat(64) };
    const value = receipt({ target: starting, createdAt: new Date(0).toISOString() });
    observe(value, { state: "idle", session: workerTarget.session, completed: false }, 1000);
    expect(value.worker!.state).toBe("working");
    expect(value.target).toEqual(workerTarget);
    // No idle guess: a worker never seen working with no finished turn has not returned.
    observe(value, { state: "idle", completed: false }, 10 * 60 * 1000);
    expect(value.returned).toBeUndefined();
    // Seen working, then idle with no turn in the transcript, is the old sign it stopped.
    observe(value, { state: "working" }, 11 * 60 * 1000);
    observe(value, { state: "idle", completed: false }, 12 * 60 * 1000);
    expect(value.returned).toMatchObject({ state: "done" });
  });

  it("remembers the most background work seen and says what the worker waited on", () => {
    const value = receipt();
    expect(observe(value, { state: "working", background: 3 }, 1000)).toBe(true);
    // The same state with more work is a change to the receipt, not a new return.
    expect(observe(value, { state: "working", background: 7 }, 2000)).toBe(true);
    expect(observe(value, { state: "working", background: 2 }, 3000)).toBe(false);
    expect(observe(value, { state: "working", background: 7 }, 3500)).toBe(false);
    expect(value.worker).toMatchObject({ state: "working", background: 7 });
    expect(value.returned).toBeUndefined();
    expect(observe(value, { state: "done", completed: true, reply: "Suite passed." }, 4000)).toBe(true);
    expect(value.returned).toMatchObject({ state: "done", waited: 7 });
    expect(value.returned!.background).toBeUndefined();
    expect(noticeLine([value])).toContain("parser checks done (after 7 background tasks finished), Suite passed.");
    expect(returnRow(value)).toMatchObject({ state: "done", waited: 7 });
    // Work still running after the wait keeps the still-running wording, not both.
    const late = receipt();
    observe(late, { state: "working", background: 1 }, 1000);
    observe(late, { state: "done", completed: true, reply: "Left a server.", background: 1 }, 2000);
    expect(late.returned).toMatchObject({ background: 1 });
    expect(late.returned!.waited).toBeUndefined();
    expect(noticeLine([late])).toContain("parser checks done (1 background task still running)");
    expect(noticeLine([late])).not.toContain("after");
    expect(returnRow(late)).not.toHaveProperty("waited");
    // A worker that never had background work says nothing about it.
    const plain = receipt();
    observe(plain, { state: "working" }, 1000); observe(plain, { state: "done", completed: true, reply: "Ok." }, 2000);
    expect(plain.returned).not.toHaveProperty("waited");
  });

  it("bounds a record-less finished turn's background wait from when it was first seen", () => {
    const waiting = { state: "working", completed: true, background: 2, reply: "Started the server.", session: "s" } as const;
    const value = receipt();
    expect(observe(value, waiting, 1000)).toBe(true);
    expect(value.worker).toMatchObject({ state: "working", background: 2, waitingSince: new Date(1000).toISOString() });
    // Still waiting just short of the bound: the start does not move.
    expect(observe(value, { ...waiting, background: 3 }, 1000 + BACKGROUND_WAIT_MS - 1)).toBe(true);
    expect(value.worker).toMatchObject({ state: "working", background: 3, waitingSince: new Date(1000).toISOString() });
    expect(value.returned).toBeUndefined();
    // Exactly at the bound it is a finished turn, with what still runs and its reply.
    expect(observe(value, { ...waiting, background: 3 }, 1000 + BACKGROUND_WAIT_MS)).toBe(true);
    expect(value.worker).toMatchObject({ state: "done" });
    expect(value.worker).not.toHaveProperty("waitingSince");
    expect(value.returned).toMatchObject({ state: "done", background: 3, reply: "Started the server." });
    expect(noticeLine([value])).toContain("done (3 background tasks still running)");
    // An error or a question in the reply is judged as for any finished turn.
    const failed = receipt();
    observe(failed, { ...waiting, error: "usage limit" }, 0);
    observe(failed, { ...waiting, error: "usage limit" }, BACKGROUND_WAIT_MS);
    expect(failed.returned).toMatchObject({ state: "failed", error: "usage limit" });
  });

  it("starts the background wait again once the worker is plainly working", () => {
    const waiting = { state: "working", completed: true, background: 1, reply: "Started." } as const;
    const value = receipt();
    observe(value, waiting, 1000);
    expect(observe(value, { state: "working" }, 2000)).toBe(true);
    expect(value.worker).not.toHaveProperty("waitingSince");
    observe(value, waiting, 3000);
    expect(value.worker!.waitingSince).toBe(new Date(3000).toISOString());
    observe(value, waiting, 3000 + BACKGROUND_WAIT_MS - 1);
    expect(value.returned).toBeUndefined();
  });

  it("never force-finishes an observation from the worker's own hooks", () => {
    const value = receipt();
    observe(value, { state: "working", hook: true, completed: true, background: 2 }, 0);
    observe(value, { state: "working", hook: true, completed: true, background: 2 }, BACKGROUND_WAIT_MS * 3);
    expect(value.worker).toMatchObject({ state: "working" });
    expect(value.worker).not.toHaveProperty("waitingSince");
    expect(value.returned).toBeUndefined();
  });

  it("writes one plain line per notice", () => {
    const done = receipt(); observe(done, { state: "working" }, 1); observe(done, { state: "done", completed: true, reply: "**Parser checks done**, tests passed.\nDetails follow." }, 2);
    expect(noticeLine([done])).toBe(`Return: Devbox parser checks done, Parser checks done, tests passed. Pane w1P:p2 (dispatch ${done.id}). Call dispatch_returns.`);
    const gone = receipt({ id: "40000000-0000-4000-8000-000000000002", computer: "Desk", label: "nav checks" }); observe(gone, { state: "gone" }, 3);
    const line = noticeLine([done, gone]);
    expect(line).toMatch(/^Returns: 2 dispatches \(Devbox parser checks done, .*; Desk nav checks gone\)\. Call dispatch_returns\.$/);
    expect(line).not.toMatch(/[\x00-\x1f]/);
  });

  it("records a turn whose reply waits on CI as waiting, and rereads it once across waiting and done", () => {
    const value = receipt();
    observe(value, { state: "working" }, 1000);
    expect(observe(value, { state: "done", completed: true, reply: "PR #12 is open. Now waiting on CI.", waiting: "Now waiting on CI." }, 2000)).toBe(true);
    expect(value.returned).toMatchObject({ state: "waiting", waitingOn: "ci", waitingFor: "Now waiting on CI.",
      reply: "PR #12 is open. Now waiting on CI.", read: false });
    expect(value.returned!.question).toBeUndefined();
    expect(value.worker).toMatchObject({ state: "waiting", waitingOn: "ci" });
    // The same turn read done on a later poll (CI answered, the wait was noticed late) is not a second return.
    expect(observe(value, { state: "done", completed: true, reply: "PR #12 is open. Now waiting on CI." }, 3000)).toBe(false);
    expect(value.returned!.state).toBe("waiting");
  });

  it("lets an owner question beat the wait the same reply names", () => {
    const value = receipt();
    observe(value, { state: "working" }, 1000);
    expect(observe(value, { state: "done", completed: true, reply: "I'll push once the rerun passes.\nWhich changelog section should I use?",
      waiting: "I'll push once the rerun passes." }, 2000)).toBe(true);
    expect(value.returned).toMatchObject({ state: "needs-you", question: "I'll push once the rerun passes." });
    expect(value.returned!.waitingFor).toBeUndefined();
  });

  it("returns an owner question though a background task still runs, and no other reason", () => {
    const value = receipt();
    observe(value, { state: "working" }, 1000);
    observe(value, { state: "done", completed: true, background: 1, reply: "The branch is ready.\n\nShould I merge it now?" }, 2000);
    expect(value.returned).toMatchObject({ state: "needs-you", question: "Should I merge it now?", background: 1 });
    expect(noticeLine([value])).toContain("needs you (1 background task still running), Should I merge it now?");
    const busy = receipt();
    observe(busy, { state: "done", completed: true, background: 1, reply: "Checks started.", unfinished: "Stopped with 1 uncommitted file and no PR." }, 1000);
    expect(busy.returned).toMatchObject({ state: "done" });
  });

  it("reads an older peer's folded wait as waiting, never as an unfinished reason", () => {
    const value = receipt();
    observe(value, { state: "working" }, 1000);
    expect(observe(value, { state: "done", completed: true, reply: "PR #12 is open. Now waiting on CI.",
      unfinished: "Stopped waiting: Now waiting on CI." }, 2000)).toBe(true);
    expect(value.returned).toMatchObject({ state: "waiting", waitingOn: "ci", waitingFor: "Now waiting on CI." });
    expect(value.returned!.question).toBeUndefined();
  });

  it("says on the worker row what a turn whose end left background work is waiting on, with no return", () => {
    const value = receipt();
    expect(observe(value, { state: "working", completed: true, ended: true, background: 2 }, 1000)).toBe(true);
    expect(value.worker).toMatchObject({ state: "working", waitingOn: "background" });
    expect(value.returned).toBeUndefined();
    // The same observation again writes nothing.
    expect(observe(value, { state: "working", completed: true, ended: true, background: 2 }, 2000)).toBe(false);
    // The wait ended, or the worker took new work: cleared.
    expect(observe(value, { state: "working" }, 3000)).toBe(true);
    expect(value.worker).not.toHaveProperty("waitingOn");
  });

  it("words a waiting return for the notice and carries the phase in the row", () => {
    for (const [sentence, kind, word] of [["Now waiting on CI.", "ci", "CI"], ["Waiting on a background task.", "background", "background work"],
      ["Waiting for my turn on the slot.", "queue", "the queue"], ["I'll wait for the results to arrive.", "other", "work"]] as const) {
      const value = receipt();
      observe(value, { state: "working" }, 1000);
      expect(observe(value, { state: "done", completed: true, reply: sentence, waiting: sentence }, 2000)).toBe(true);
      expect(noticeLine([value])).toBe(`Return: Devbox parser checks waiting on ${word}, ${sentence} (dispatch ${value.id}). Call dispatch_returns.`);
      expect(returnRow(value)).toMatchObject({ state: "waiting", waitingOn: kind, waitingFor: sentence, phase: "waiting" });
    }
  });
});

describe("the dispatching Hook's returns loop", () => {
  let root: string;
  let clock: number;
  let remote: Json;
  let local: Json;
  let finalTurn: { completed: boolean; lastAssistant?: string; background?: number; awaited?: number } | undefined;
  const deliver = vi.fn(async (_target: unknown, _text: string, _id: string) => ({ delivered: true }));

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "phren-returns-")); vi.stubEnv("PHREN_BRIDGE_HOME", root);
    clock = Date.parse("2026-09-23T12:00:00Z");
    remote = herdrSnapshot({ "w1P:p2": "working" }); local = herdrSnapshot();
    finalTurn = undefined;
    deliver.mockClear();
    vi.mocked(hookPeers).mockResolvedValue([{ name: "Devbox", address: "devbox.example", username: "sam", port: 22, hostKey: "unused", server: "default" }]);
    // The peer answers placement like dispatch.test.ts, and worker states with
    // the receiving Hook's own code over the recorded Herdr snapshot.
    vi.mocked(peerRequest).mockImplementation(async (_peer, route, data) => {
      if (route === "/v1/dispatch/capacity") return { product: "phren-hook", protocol: 1, computer: { id: remoteID }, servers: ["default"], working: 0 };
      if (route.startsWith("/v1/workspaces/launch")) return { ok: true, target: workerTarget };
      if (route === "/v1/dispatch/workers") return { ...await workerStates(data, readers(() => remote, finalTurn)) };
      return { ok: true };
    });
  });
  afterEach(async () => { vi.unstubAllEnvs(); vi.resetAllMocks(); await rm(root, { recursive: true, force: true }); });

  const service = () => new DispatchService({ computerID: "10000000-0000-4000-8000-000000000001", validateParentTarget: async () => ({}),
    originAgent: async origin => {
      const pane = findPane(local, origin);
      const agent = provider.safeParse(pane?.agent);
      return agent.success ? { agent: agent.data, terminal: String(pane!.terminal_id) } : undefined;
    } });
  const loop = () => new DispatchReturns({ snapshot: async () => local, identity: recordedIdentity, deliver, now: () => clock });
  const { session: _session, ...workerPane } = workerTarget;
  const starting = { ...workerPane, starting: true as const, startingToken: "a".repeat(64) };

  it("does not adopt a replacement Claude conversation while waiting for the worker's first session", async () => {
    const value = receipt({ target: starting });
    await writeLaunchBrief({ id: value.id, text: brief.prompt });
    await recordBriefArrival(value.id, "UserPromptSubmit", workerTarget);
    const input = { targets: [{ ...starting, dispatch: value.id }] };
    const snapshot = herdrSnapshot();
    const pane = findPane(snapshot, workerTarget)!;
    pane.agent_session = { kind: "id", value: workingTarget.session };
    const final = vi.fn(async () => ({ completed: true, lastAssistant: "Replacement finished." }));
    const read = { ...readers(() => snapshot), finalTurn: final };
    const [replacement] = (await workerStates(input, read)).workers;
    observe(value, replacement, clock);
    expect(value.target).toEqual(starting);
    expect(value.returned).toBeUndefined();
    expect(final).not.toHaveBeenCalled();

    // A move of the replacement at the same coordinates is not this worker's move.
    const at = new Date(clock).toISOString();
    const moving = await workerStates(input, { ...read, moves: async () => [{
      id: remoteID, state: "handing-off", createdAt: at, updatedAt: at, cwd: "/work/repo",
      from: { target: { ...workerTarget, session: workingTarget.session } }, to: { harness: "codex" },
    }] });
    expect(moving.workers[0]).not.toHaveProperty("moving");

    expect((await workerStates(input, read)).workers[0]).not.toHaveProperty("session");
    pane.agent_session = { kind: "id", value: workerTarget.session };
    expect((await workerStates(input, read)).workers[0]).toMatchObject({ session: workerTarget.session, completed: true });
  });

  it("returns a typed Copilot worker's first conversation without start or prompt hooks", async () => {
    const target = { ...starting, source: "copilot" as const };
    const value = receipt({ harness: "copilot", target, brief: "typed" });
    const input = { targets: [{ ...target, dispatch: value.id }] };
    const snapshot = herdrSnapshot({ [target.pane]: "working" });
    const pane = findPane(snapshot, workerTarget)!;
    pane.agent = "copilot";
    delete pane.agent_session;
    observe(value, (await workerStates(input, readers(() => snapshot))).workers[0], clock);
    expect(value.worker?.state).toBe("working");
    pane.agent_status = "done";
    pane.agent_session = { kind: "id", value: workerTarget.session };
    const read = readers(() => snapshot, { completed: true, lastAssistant: "Checks passed." });
    observe(value, (await workerStates(input, read)).workers[0], clock + POLL_MS);
    expect(value.target).toMatchObject({ session: workerTarget.session });
    expect(value.returned).toMatchObject({ state: "done", reply: "Checks passed." });
  });

  it("checks a starting worker's own turn record without an arrival", async () => {
    const snapshot = herdrSnapshot();
    const value = receipt({ target: starting });
    const input = { targets: [{ ...starting, dispatch: value.id }] };
    const record = { terminal: String(findPane(snapshot, workerTarget)!.terminal_id), source: workerTarget.source,
      session: workerTarget.session, seq: 0, at: new Date(clock).toISOString() };
    const read = async (dispatch?: string) => (await workerStates(input, {
      ...readers(() => snapshot), turn: async () => ({ ...record, dispatch }),
    })).workers[0];
    expect(await read(value.id)).toMatchObject({ session: workerTarget.session, hook: true });
    record.session = workingTarget.session;
    expect(await read(value.id)).not.toHaveProperty("session");
    await writeLaunchBrief({ id: value.id, text: brief.prompt });
    await recordBriefArrival(value.id, "SessionStart", { ...workerTarget, session: workingTarget.session });
    expect(await read()).not.toHaveProperty("session");
    expect(await read(remoteID)).not.toHaveProperty("session");
  });

  it("finds a remote launch by dispatch id after a restart before the launch response", async () => {
    const at = new Date(clock).toISOString();
    const value = receipt({ state: "launching", createdAt: at, updatedAt: at, target: undefined,
      launchOutcome: "ambiguous", launchServer: "default" });
    await mkdir(path.join(root, "dispatches"), { recursive: true });
    await writeFile(path.join(root, "dispatches", `${value.id}.json`), JSON.stringify(value));
    await reconcileInterruptedDispatches();
    const returns = loop();
    const answer = vi.mocked(peerRequest).getMockImplementation()!;
    let confirmed = false;
    vi.mocked(peerRequest).mockImplementation(async (peer, route, data) => route === `/v1/dispatch/arrival?id=${value.id}`
      ? { arrival: confirmed ? { accepted: { at, target: workerTarget } } : null } : answer(peer, route, data));
    await returns.poll();
    expect(await dispatchReceipt(value.id)).toMatchObject({ state: "uncertain", error: expect.stringContaining("not confirmed") });
    confirmed = true;
    remote = herdrSnapshot();
    finalTurn = { completed: true, lastAssistant: "Checks passed." };
    await returns.poll();
    const saved = await dispatchReceipt(value.id);
    expect(saved).toMatchObject({ state: "accepted", target: workerTarget, launchOutcome: "started",
      returned: { state: "done", reply: "Checks passed." } });
    expect(saved?.error).toBeUndefined();
  });

  it.each(["launching", "sending"] as const)("recovers an unkeyed %s receipt before recording its arrival and return", async state => {
    const at = new Date(clock).toISOString();
    const value = receipt({ state, createdAt: at, updatedAt: at, target: starting, brief: "launch" });
    await mkdir(path.join(root, "dispatches"), { recursive: true });
    await writeFile(path.join(root, "dispatches", `${value.id}.json`), JSON.stringify(value));
    await reconcileInterruptedDispatches();
    expect(await dispatchReceipt(value.id)).toMatchObject({ state: "uncertain", target: starting });

    const answer = vi.mocked(peerRequest).getMockImplementation()!;
    vi.mocked(peerRequest).mockImplementation(async (peer, route, data) => route === `/v1/dispatch/arrival?id=${value.id}`
      ? { arrival: { accepted: { at, target: workerTarget } } } : answer(peer, route, data));
    const returns = loop();
    await returns.confirmArrivals(await hookPeers());
    expect(await dispatchReceipt(value.id)).toMatchObject({ state: "accepted", target: workerTarget });
    remote = herdrSnapshot();
    finalTurn = { completed: true, lastAssistant: "Checks passed." };
    await returns.poll();
    expect(await dispatchReceipt(value.id)).toMatchObject({ returned: { state: "done", reply: "Checks passed." } });
  });

  it("takes nothing about a worker from another computer that has its computer's name now", async () => {
    await service().dispatch(brief, conductorPane);
    const answer = vi.mocked(peerRequest).getMockImplementation()!;
    let id = "30000000-0000-4000-8000-000000000099";
    remote = herdrSnapshot({}, ["w1P:p2"]);
    vi.mocked(peerRequest).mockImplementation(async (peer, route, data) => route === "/v1/health" ? { computer: { id } } : answer(peer, route, data));
    clock += LAUNCH_GRACE_MS;
    await loop().tick();
    let [saved] = await dispatchStatus();
    expect(saved.returned).toBeUndefined();
    expect(saved.error).toContain("Another computer");
    id = remoteID;
    await loop().tick();
    [saved] = await dispatchStatus();
    expect(saved.returned).toMatchObject({ state: "gone" });
    expect(saved.error ?? "").not.toContain("Another computer");
  });

  it("reads the other computers' workers while one that sleeps is asked for its arrivals", async () => {
    await service().dispatch(brief, conductorPane);
    remote = herdrSnapshot(); finalTurn = { completed: true, lastAssistant: "Passed." };
    const asleep = await service().dispatch(brief, conductorPane), second = await service().dispatch(brief, conductorPane);
    for (const id of [asleep.id, second.id]) await updateReceipt(String(id), value => { value.computer = "Sleeper"; value.state = "uncertain"; value.brief = "launch"; delete value.target; delete value.computerId; return true; });
    const [awake] = await vi.mocked(hookPeers)();
    vi.mocked(hookPeers).mockResolvedValue([awake, { ...awake, name: "Sleeper" }]);
    const answer = vi.mocked(peerRequest).getMockImplementation()!;
    let asked = 0, wake!: (error: Error) => void;
    vi.mocked(peerRequest).mockImplementation(async (peer, route, data) => {
      if (peer.name !== "Sleeper") return answer(peer, route, data);
      asked++; return new Promise((_resolve, reject) => { wake = reject; });
    });
    const returns = loop();
    await returns.tick();
    expect(await returns.take(false)).toMatchObject([{ state: "done" }]);
    // One that does not answer is not asked about its other workers in the same round.
    wake(new Error("offline")); await new Promise(resolve => setTimeout(resolve, 20));
    expect(asked).toBe(1);
  });

  it("keeps silent dispatches readable without notifying the origin", async () => {
    remote = herdrSnapshot();
    finalTurn = { completed: true, lastAssistant: "Passed." };
    await service().dispatch({ ...brief, notify: false }, conductorPane);
    const returns = loop();
    await returns.tick();
    expect(deliver).not.toHaveBeenCalled();
    expect(await returns.take(false)).toMatchObject([{ state: "done" }]);
  });

  it("another lead cannot drain this origin's notice before it becomes idle", async () => {
    local = herdrSnapshot({ [conductorPane.pane]: "working" });
    remote = herdrSnapshot();
    finalTurn = { completed: true, lastAssistant: "Passed." };
    await service().dispatch(brief, conductorPane);
    const returns = loop();
    await returns.tick();
    expect(await returns.take(true, workingTarget)).toEqual([]);
    local = herdrSnapshot();
    await returns.notify();
    await returns.notify();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][1]).toContain("Pane w1P:p2");
    expect(await returns.take(true, conductorPane)).toMatchObject([{ state: "done" }]);
  });

  it("carries the background work the worker waited on through the receipt file into the return", async () => {
    remote = herdrSnapshot();
    finalTurn = { completed: true, lastAssistant: "Started the gate.", awaited: 5 };
    const placed = await service().dispatch(brief, conductorPane);
    const returns = loop();
    await returns.tick();
    expect((await dispatchStatus())[0].worker).toMatchObject({ state: "working", background: 5, waitingSince: new Date(clock).toISOString() });
    finalTurn = { completed: true, lastAssistant: "Gate passed." };
    clock += POLL_MS;
    await returns.tick();
    const [saved] = await dispatchStatus();
    expect(saved.returned).toMatchObject({ state: "done", waited: 5 });
    expect(deliver).toHaveBeenCalledWith(expect.anything(), `Return: Devbox parser checks done (after 5 background tasks finished), Gate passed. Pane w1P:p2 (dispatch ${placed.id}). Call dispatch_returns.`, expect.any(String));
  });

  it("ends dispatch wait with watch expiry when a parked worker finishes at the cutoff", async () => {
    const placed = await service().dispatch(brief, conductorPane);
    const id = String(placed.id);
    clock = Date.parse(String(placed.createdAt));
    remote = herdrSnapshot();
    finalTurn = { completed: true, lastAssistant: "PR #12 is open. Now waiting on CI." };
    const returns = loop();
    await returns.poll();
    // dispatch wait sleeps at most 10 s, so the worker finishes just after the cutoff.
    clock += WATCH_MS - 5_000;
    const lines: Json[] = [];
    const code = await waitForDispatch(id, {
      now: () => clock, intervalMs: POLL_MS, jitter: false, timeoutMs: 2 * POLL_MS, out: line => lines.push(line),
      sleep: async ms => {
        clock += ms;
        finalTurn = { completed: true, lastAssistant: "CI passed. Pushed." };
        await returns.poll();
      },
      request: async (route, data) => {
        if (route === `/v1/dispatch?id=${id}`) return { dispatches: await dispatchStatus() };
        if (route === "/v1/dispatch/returns?peek=1") return { returns: await returns.take(false) };
        if (route === "/v1/dispatch/workers") return workerStates(data, readers(() => remote, finalTurn));
        throw new Error(`Unexpected route ${route}`);
      },
    });
    expect(code).toBe(1);
    expect(lines).toMatchObject([{ dispatch: id, state: "waiting", waitingOn: "ci" },
      { dispatch: id, state: "failed", final: true, error: expect.stringContaining("dispatch watch expired") }]);
    expect((await dispatchStatus())[0].returned).toMatchObject({ state: "waiting", read: false });
  });

  it("keeps reporting a worker that takes hand-offs for days", async () => {
    await service().dispatch(brief, conductorPane);
    const returns = loop();
    for (let day = 0; day < 9; day++) {
      remote = herdrSnapshot(); finalTurn = { completed: true, lastAssistant: `Day ${day} done.` };
      await returns.tick();
      expect(await returns.take(true, conductorPane)).toMatchObject([{ state: "done", reply: `Day ${day} done.` }]);
      clock += 26 * 60 * 60_000;
    }
  });

  it("follows a worker again whose pane was missing while its terminal restarted", async () => {
    await service().dispatch(brief, conductorPane);
    const returns = loop();
    remote = herdrSnapshot({ "w1P:p2": "working" }); finalTurn = {};
    await returns.tick();
    const alive = remote;
    remote = herdrSnapshot({}, ["w1P:p2"]);
    clock += POLL_MS; await returns.tick();
    expect((await dispatchStatus())[0]).toMatchObject({ worker: { state: "gone" }, returned: { state: "gone" } });
    remote = alive;
    clock += GONE_POLL_MS; await returns.tick();
    const [back] = await dispatchStatus();
    expect(back.worker?.state).toBe("working");
    expect(back.returned).toBeUndefined();
    remote = herdrSnapshot(); finalTurn = { completed: true, lastAssistant: "Finished after the restart." };
    clock += POLL_MS; await returns.tick();
    expect(await returns.take(true, conductorPane)).toMatchObject([{ state: "done", reply: "Finished after the restart." }]);
  });

  it.each([false, true])("does not report a finished turn again after its pane was missing for a while (restart %s)", async restart => {
    await service().dispatch(brief, conductorPane);
    let returns = loop();
    remote = herdrSnapshot(); finalTurn = { completed: true, lastAssistant: "Which branch should I use?" };
    await returns.tick();
    expect(await returns.take(true, conductorPane)).toMatchObject([{ state: "needs-you" }]);
    const alive = remote, asked = (await dispatchStatus())[0].returned;
    remote = herdrSnapshot({}, ["w1P:p2"]); clock += POLL_MS; await returns.tick();
    expect((await dispatchStatus())[0].returned).toMatchObject({ state: "gone", read: false });
    const [missing] = await dispatchStatus();
    const file = path.join(root, "dispatches", `${missing.id}.json`);
    const snapshot = path.join(root, "dispatches", `${missing.id}.before-gone`);
    expect(JSON.parse(await readFile(file, "utf8"))).not.toHaveProperty("beforeGone");
    expect(missing).not.toHaveProperty("beforeGone");
    const saved = JSON.parse(await readFile(snapshot, "utf8"));
    if (restart) returns = loop();
    remote = alive; clock += GONE_POLL_MS; await returns.tick();
    expect((await dispatchStatus())[0]).toMatchObject({ worker: { state: "needs-you" }, returned: asked });
    expect(saved?.returned).toEqual(asked);
    expect((await dispatchStatus())[0]).not.toHaveProperty("beforeGone");
    await expect(readFile(snapshot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await returns.take(true, conductorPane)).toEqual([]);
  });

  it.each(["closed", "pruned"])("drops the missing worker's snapshot when its receipt is %s", async action => {
    const id = String((await service().dispatch(brief, conductorPane)).id);
    const returns = loop();
    await returns.poll();
    remote = herdrSnapshot({}, [workerTarget.pane]);
    clock += POLL_MS;
    await returns.poll();
    const snapshot = path.join(root, "dispatches", `${id}.before-gone`);
    expect(JSON.parse(await readFile(snapshot, "utf8"))).toMatchObject({ worker: { state: "working" } });
    if (action === "closed") await updateReceipt(id, value => { value.closedAt = new Date(clock).toISOString(); return true; });
    else {
      await rm(path.join(root, "dispatches", `${id}.json`));
      await dispatchStatus();
    }
    await expect(readFile(snapshot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not take a pane whose conversation is unknown for a worker that is gone", () => {
    const at = new Date(clock).toISOString();
    const receipt = { id: "x", worker: { state: "gone", since: at, checkedAt: at, sawWorking: true }, returned: { state: "gone", at, read: true } } as unknown as Parameters<typeof observe>[0];
    expect(observe(receipt, { state: "done", session: "s", completed: true, reply: "Old reply.", unidentified: true }, clock)).toBe(false);
    expect(receipt.returned?.state).toBe("gone");
    expect(observe(receipt, { state: "done", session: "s", completed: true, reply: "Old reply." }, clock)).toBe(true);
    expect(receipt.returned?.state).toBe("done");
  });

  it("acknowledges only the return that was seen", async () => {
    const placed = await service().dispatch(brief, conductorPane), id = String(placed.id);
    const returns = loop();
    remote = herdrSnapshot(); finalTurn = { completed: true, lastAssistant: "Done." };
    await returns.tick();
    const { at } = (await dispatchStatus())[0].returned!;
    expect(await returns.acknowledgeOne(id, new Date(clock - 60_000).toISOString())).toMatchObject({ acknowledged: false });
    expect(await returns.acknowledgeOne(id, at)).toMatchObject({ acknowledged: true });
  });

  it("closes a done worker only once its pane stays missing", async () => {
    await service().dispatch(brief, conductorPane);
    const returns = loop();
    remote = herdrSnapshot(); finalTurn = { completed: true, lastAssistant: "First job done." };
    await returns.tick();
    const alive = remote, missing = herdrSnapshot({}, ["w1P:p2"]);
    remote = missing; clock += POLL_MS; await returns.tick();
    expect((await dispatchStatus())[0].closedAt).toBeUndefined();
    remote = alive; finalTurn = { completed: true, lastAssistant: "Second job done." };
    clock += POLL_MS; await returns.tick();
    expect((await dispatchStatus())[0].returned).toMatchObject({ state: "done", reply: "Second job done." });
    remote = missing; clock += POLL_MS; await returns.tick();
    clock += CLOSE_CONFIRM_MS; await returns.tick();
    expect((await dispatchStatus())[0].closedAt).toBeDefined();
  });

  it("does not let an in-flight old-chat notice acknowledge the new conductor's return", async () => {
    const placed = await service().dispatch(brief, conductorPane);
    remote = herdrSnapshot();
    finalTurn = { completed: true, lastAssistant: "Done." };
    const next = { ...conductorPane, tab: "w1P:t9", pane: "w1P:p9", agent: "codex" as const, terminal: "term-new" };
    const destination = { ...next, source: "codex", session: "00000009-1111-4111-8111-111111111111" };
    deliver.mockImplementationOnce(async () => {
      await repointDispatchOrigins({ ...conductorPane, terminal: "term_65bfee7e1f1752" }, next, async () => {});
      (local.panes as Json[]).push({ pane_id: next.pane, tab_id: next.tab, workspace_id: next.workspace,
        agent: next.agent, terminal_id: next.terminal, agent_status: "idle",
        agent_session: { kind: "id", value: destination.session } });
      return { delivered: true };
    });
    const returns = loop();
    await returns.tick();
    expect((await dispatchStatus())[0].returned?.notifiedAt).toBeUndefined();
    await returns.tick();
    expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ pane: next.pane, source: "codex", session: destination.session }),
      expect.stringContaining(String(placed.id)), expect.any(String));
    expect((await dispatchStatus())[0].returned?.notifiedAt).toBeDefined();
    expect(deliver.mock.calls[1][2]).not.toBe(deliver.mock.calls[0][2]);
  });

  it("keeps the dispatching pane, follows the worker to done and tells an idle conductor once", async () => {
    const placed = await service().dispatch(brief, conductorPane);
    expect(placed).toMatchObject({ state: "accepted", origin: { ...conductorPane, agent: "claude", terminal: "term_65bfee7e1f1752" } });
    const returns = loop();
    await returns.tick();
    expect((await dispatchStatus())[0].worker).toMatchObject({ state: "working", sawWorking: true });
    expect(deliver).not.toHaveBeenCalled();

    remote = herdrSnapshot();
    finalTurn = { completed: true, lastAssistant: "Parser checks done, tests passed." };
    clock += POLL_MS;
    await returns.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith({ ...conductorPane, source: "claude", session: "00000002-1111-4111-8111-111111111111" },
      `Return: Devbox parser checks done, Parser checks done, tests passed. Pane w1P:p2 (dispatch ${placed.id}). Call dispatch_returns.`, expect.stringMatching(/^notice-[a-f0-9]{32}$/));
    expect((await dispatchStatus())[0].returned).toMatchObject({ state: "done", read: false, notifiedAt: expect.any(String) });

    clock += POLL_MS;
    await returns.tick();
    expect(deliver).toHaveBeenCalledTimes(1);

    const rows = await returns.take();
    expect(rows).toEqual([{ id: placed.id, computer: "Devbox", project: "phren", label: "parser checks", harness: "claude",
      state: "done", at: expect.any(String), reply: "Parser checks done, tests passed.", phase: "done", target: workerTarget }]);
    expect(await returns.take()).toEqual([]);
    const stored = await readFile(path.join(root, `dispatches/${placed.id}.json`), "utf8");
    expect(stored).not.toContain(brief.prompt);
  });

  it("never interrupts a working conductor and rate-limits notices per pane", async () => {
    const placed = await service().dispatch(brief, conductorPane);
    remote = herdrSnapshot({ "w1P:p2": "blocked" });
    local = herdrSnapshot({ "w1P:p1": "working" });
    const returns = loop();
    await returns.tick();
    expect((await dispatchStatus())[0].returned).toMatchObject({ state: "blocked" });
    expect(deliver).not.toHaveBeenCalled();

    local = herdrSnapshot();
    clock += POLL_MS;
    deliver.mockResolvedValueOnce({ delivered: false });
    await returns.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
    // A failed delivery waits out the notice window before trying again.
    clock += POLL_MS;
    await returns.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
    clock += NOTICE_MS;
    await returns.tick();
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver).toHaveBeenLastCalledWith(expect.anything(), `Return: Devbox parser checks blocked (dispatch ${placed.id}). Call dispatch_returns.`, expect.any(String));
    // The retry names the same notice, so a first attempt that did type is not typed again.
    const ids = (deliver.mock.calls as unknown as [unknown, string, string][]).map(call => call[2]);
    expect(ids.at(-1)).toBe(ids.at(-2));
  });

  it("skips a replaced conductor, records a gone worker and stops watching it", async () => {
    await service().dispatch(brief, conductorPane);
    await service().dispatch(brief);
    // Another terminal now sits in the conductor's pane.
    local = herdrSnapshot();
    local.panes = objects(local.panes).map(pane => pane.pane_id === conductorPane.pane ? { ...pane, terminal_id: "term_other" } : pane);
    remote = herdrSnapshot({}, ["w1P:p2"]);
    const returns = loop();
    await returns.tick();
    const receipts = await dispatchStatus();
    expect(receipts.map(value => value.returned?.state)).toEqual(["gone", "gone"]);
    expect(receipts.some(value => value.origin)).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
    vi.mocked(peerRequest).mockClear();
    clock += POLL_MS;
    await returns.tick();
    expect(vi.mocked(peerRequest)).not.toHaveBeenCalled();
  });

  it("follows a dispatch placed on this computer through its own Hook, never over SSH", async () => {
    // This computer's Hook answers placement; its worker states come from
    // the same code, called in-process by the returns loop.
    const localHook = vi.fn(async (route: string) => route === "/v1/dispatch/capacity"
      ? { product: "phren-hook", protocol: 1, computer: { id: remoteID }, servers: ["default"], working: 0 }
      : route.startsWith("/v1/workspaces/launch") ? { ok: true, target: workerTarget } : { ok: true });
    const here = new DispatchService(undefined, () => localHost("default", ["Laptop"], localHook as never));
    const placed = await here.dispatch({ ...brief, computer: "Laptop" });
    expect(placed).toMatchObject({ ok: true, computer: "Laptop" });
    const localWorkers = vi.fn(async (input: Json) => ({ ...await workerStates(input, readers(() => remote, finalTurn)) }));
    const watching = new DispatchReturns({ snapshot: async () => local, identity: recordedIdentity, deliver, now: () => clock,
      isLocal: computer => computer === "Laptop", localWorkers });
    await watching.tick();
    expect(localWorkers).toHaveBeenCalledWith({ targets: [expect.objectContaining({ pane: workerTarget.pane })] });
    expect(vi.mocked(peerRequest)).not.toHaveBeenCalled();
    expect((await dispatchStatus())[0].worker).toBeDefined();
  });

  it("records nothing while a peer is unreachable and leaves placing receipts alone", async () => {
    const placed = await service().dispatch(brief);
    vi.mocked(peerRequest).mockRejectedValue(new Error("offline"));
    await loop().tick();
    expect((await dispatchStatus())[0].worker).toBeUndefined();
    const file = path.join(root, `dispatches/${placed.id}.json`);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), state: "sending" }));
    expect(await updateReceipt(String(placed.id), () => true)).toBeUndefined();
  });
});

describe("worker approvals", () => {
  const ask = { actionId: "action-1", tool: "Bash", request: "Run: rm -rf build", requestKind: "command" };
  const withAsk = (extra: Json = {}) => ({ state: "blocked", hook: true, approval: { ...ask, ...extra } });

  it("records a new approval as an unread blocked return with its question, once", () => {
    const value = receipt();
    expect(observe(value, withAsk(), 1000)).toBe(true);
    expect(value.approval).toEqual({ ...ask, at: new Date(1000).toISOString() });
    expect(value.returned).toEqual({ state: "blocked", at: new Date(1000).toISOString(), read: false, question: "Approval: Run: rm -rf build" });
    value.returned!.read = true;
    expect(observe(value, withAsk(), 2000)).toBe(false);
    expect(value.returned!.read).toBe(true);
    // A different request is a new return.
    expect(observe(value, withAsk({ actionId: "action-2", request: undefined, title: "Trust this folder?" }), 3000)).toBe(true);
    expect(value.returned).toMatchObject({ read: false, question: "Approval: Trust this folder?", at: new Date(3000).toISOString() });
  });

  it("clears the approval when the worker no longer waits, and ignores an invalid one", () => {
    const value = receipt();
    observe(value, withAsk(), 1000);
    expect(observe(value, { state: "blocked", hook: true, approval: { tool: 3 } }, 2000)).toBe(false);
    expect(value.approval).toBeDefined();
    expect(observe(value, { state: "working", hook: true }, 3000)).toBe(true);
    expect(value.approval).toBeUndefined();
    expect(observe(value, { state: "working", hook: true }, 4000)).toBe(false);
  });

  it("says who needs approval in the notice and the row, and the notice still reads as a return", () => {
    const value = receipt();
    observe(value, withAsk({ terminal: true }), 1000);
    const line = noticeLine([value]);
    expect(line).toBe(`Return: Devbox parser checks needs approval, Run: rm -rf build (dispatch ${value.id}; answer with dispatch_approve). Call dispatch_returns.`);
    expect(line).toMatch(/^\s*returns?:\s+[^\n]+\bCall dispatch_returns\.\s*$/i);
    expect(noticeLine([value, receipt({ id: "40000000-0000-4000-8000-000000000002" })].map(item => { if (!item.returned) observe(item, { state: "gone" }, 2000); return item; })))
      .toMatch(/^Returns: 2 dispatches \(Devbox parser checks needs approval, Run: rm -rf build; .*\)\. Call dispatch_returns\.$/);
    expect(returnRow(value)).toMatchObject({ state: "needs-you", questions: [{ title: "Run: rm -rf build", options: ["approve", "deny"] }] });
    expect(returnRow(value)).toMatchObject({ state: "needs-you", approval: { actionId: "action-1", tool: "Bash", request: "Run: rm -rf build", terminal: true } });
    expect(returnRow(value).approval).not.toHaveProperty("expiresAt");
  });

  describe("through the returns loop", () => {
    let root: string;
    let clock: number;
    let observed: Json;
    let owner: Record<string, unknown> | undefined;
    const answers: Json[] = [];
    const peer = { name: "Devbox", address: "devbox.example", username: "sam", port: 22, hostKey: "unused", server: "default" };
    const request = vi.fn(async (_peer: unknown, route: string, data?: Json) => {
      if (route === "/v1/dispatch/workers") return { workers: [observed] };
      if (route === "/v1/approvals/answer") { answers.push(data!); if (owner) throw owner; }
      return { ok: true };
    });
    const onApproval = vi.fn((_receipt: Receipt, _approval: unknown): boolean | void => undefined);
    const grants = vi.fn(async (_query: unknown) => undefined as { scope: string } | undefined);
    const loop = (extra: Record<string, unknown> = {}) => new DispatchReturns({ peers: async () => [peer], request: request as never, now: () => clock, findGrant: grants as never,
      snapshot: async () => ({}), identity: recordedIdentity, deliver: async () => ({ delivered: true }), onApproval, ...extra });
    const seed = async (overrides: Partial<Receipt> = {}) => {
      const value = receipt({ createdAt: new Date(clock).toISOString(), updatedAt: new Date(clock).toISOString(), ...overrides });
      const { writeFile, mkdir } = await import("node:fs/promises");
      await mkdir(path.join(root, "dispatches"), { recursive: true });
      await writeFile(path.join(root, "dispatches", `${value.id}.json`), JSON.stringify(value));
      return value;
    };

    beforeEach(async () => {
      root = await mkdtemp(path.join(tmpdir(), "phren-approvals-")); vi.stubEnv("PHREN_BRIDGE_HOME", root);
      clock = Date.parse("2026-09-23T12:00:00Z"); answers.length = 0; owner = undefined;
      observed = { state: "blocked", session: workerTarget.session, hook: true, approval: ask };
      request.mockClear(); onApproval.mockReset(); grants.mockReset().mockResolvedValue(undefined);
    });
    afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

    it("calls onApproval once per new approval, and never for a poll that sees the same one", async () => {
      await seed();
      const returns = loop();
      await returns.poll();
      expect(onApproval).toHaveBeenCalledTimes(1);
      expect(onApproval).toHaveBeenCalledWith(expect.objectContaining({ computer: "Devbox" }), expect.objectContaining({ actionId: "action-1" }));
      await returns.poll();
      expect(onApproval).toHaveBeenCalledTimes(1);
      const [saved] = await dispatchStatus();
      expect(saved.approval).toMatchObject({ actionId: "action-1", tool: "Bash" });
      expect(saved.approval).not.toHaveProperty("pushed");
      expect(saved.returned).toMatchObject({ state: "blocked", read: false, question: "Approval: Run: rm -rf build" });
    });

    it("records that this Hook pushed it, and skips what the worker's Hook already pushed", async () => {
      await seed();
      onApproval.mockReturnValue(true);
      await loop().poll();
      expect((await dispatchStatus())[0].approval).toMatchObject({ pushed: true });
      onApproval.mockClear();
      observed = { ...observed, approval: { ...ask, actionId: "action-2", pushed: true } };
      await loop().poll();
      expect(onApproval).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ actionId: "action-2", pushed: true }));
    });

    it("answers a conductor call under a standing grant, and it never becomes a return", async () => {
      await seed();
      const conductor = { action: "dispatch", project: "phren", computer: "Devbox" };
      observed = { state: "blocked", session: workerTarget.session, hook: true, approval: { ...ask, tool: "mcp__phren__dispatch", conductor } };
      grants.mockResolvedValue({ scope: "global" });
      await loop().poll();
      expect(grants).toHaveBeenCalledWith({ action: "dispatch", project: "phren", computer: "Devbox" });
      expect(answers).toEqual([{ target: workerTarget, actionId: "action-1", decision: "approve" }]);
      expect(request.mock.calls.find(call => call[1] === "/v1/approvals/answer")![0]).toBe(peer);
      const [saved] = await dispatchStatus();
      expect(saved.approval).toBeUndefined();
      expect(saved.returned?.question).toBeUndefined();
      expect(onApproval).not.toHaveBeenCalled();
    });

    it("leaves a conductor call with no grant, or whose answer failed, for the owner", async () => {
      await seed();
      const conductor = { action: "hand_off", computer: "Devbox" };
      observed = { state: "blocked", session: workerTarget.session, hook: true, approval: { ...ask, conductor } };
      await loop().poll();
      expect(answers).toEqual([]);
      expect((await dispatchStatus())[0].approval).toMatchObject({ actionId: "action-1", conductor });
      await rm(path.join(root, "dispatches"), { recursive: true }); await seed();
      grants.mockResolvedValue({ scope: "global" }); owner = { message: "offline" };
      await loop().poll();
      expect(answers).toHaveLength(1);
      expect((await dispatchStatus())[0].approval).toBeDefined();
    });

    it("reloads and answers large Codex questions without overflowing the receipt", async () => {
      const target = { ...workerTarget, source: "codex" as const };
      const value = await seed({ target, harness: "codex" });
      const questions = ["First?", "Second?"].map(title => ({ title, options: Array.from({ length: 10 }, (_, i) => String(i).repeat(3500)) }));
      const actionId = "request:8";
      observed = { state: "blocked", approval: { actionId, tool: "request_user_input", requestKind: "question", questions } };
      await loop().poll();
      const file = await readFile(path.join(root, "dispatches", `${value.id}.json`));
      expect(file.length).toBeLessThanOrEqual(65_536);
      expect(JSON.parse(file.toString()).approval).not.toHaveProperty("questions");
      const restarted = loop();
      expect(await dispatchStatus()).toMatchObject([{ worker: { state: "blocked" }, approval: { actionId, questions } }]);
      expect(await restarted.take(false)).toMatchObject([{ state: "needs-you", questions }]);
      await restarted.answerApproval(value.id, ["one", "two"], actionId);
      expect(request).toHaveBeenCalledWith(peer, "/v1/questions/answer", { target, toolUseId: actionId,
        answers: [{ optionIndexes: [], text: "one" }, { optionIndexes: [], text: "two" }] });
      expect((await dispatchStatus())[0].approval).toBeUndefined();
    });

    it("routes a parked question answer to the peer RPC without typing a prompt", async () => {
      const target = { ...workerTarget, source: "codex" as const };
      const value = await seed({ target, harness: "codex" });
      const questions = [{ title: "Start runner?", options: ["Yes", "No"] }];
      observed = { state: "working", stalled: true, approval: { actionId: "request:7", tool: "request_user_input", questions } };
      const returns = loop();
      await returns.poll();
      expect(await returns.take(false)).toMatchObject([{ state: "needs-you", question: "Start runner?", questions }]);
      await returns.answerApproval(value.id, ["Yes"], "request:7");
      expect(request).toHaveBeenCalledWith(peer, "/v1/questions/answer", { target, toolUseId: "request:7", answers: [{ optionIndexes: [], text: "Yes" }] });
    });

    it("sends the decision to the worker's peer and clears the approval", async () => {
      const value = await seed();
      const returns = loop();
      await returns.poll();
      await returns.answerApproval(value.id, "deny", "action-1");
      expect(answers).toEqual([{ target: workerTarget, actionId: "action-1", decision: "deny" }]);
      const [saved] = await dispatchStatus();
      expect(saved.approval).toBeUndefined();
      // The return stays for the conductor to read.
      expect(saved.returned).toMatchObject({ state: "blocked", read: false });
      await expect(returns.answerApproval(value.id, "approve", "action-1")).rejects.toMatchObject({ status: 409, message: "This worker is not waiting on an approval." });
    });

    it("refuses a different action id, and clears an approval its Hook says is no longer pending", async () => {
      const value = await seed();
      const returns = loop();
      await returns.poll();
      await expect(returns.answerApproval(value.id, "approve", "action-9")).rejects.toMatchObject({ status: 409 });
      expect(answers).toEqual([]);
      const { BridgeError } = await import("./protocol.js");
      owner = new BridgeError(409, "This approval is no longer pending.") as never;
      await expect(returns.answerApproval(value.id, "approve", "action-1")).rejects.toMatchObject({ status: 409, message: "This approval is no longer pending." });
      expect((await dispatchStatus())[0].approval).toBeUndefined();
    });

    it("lets only the dispatching agent answer, never the worker itself, and anyone with no pane", async () => {
      const origin = { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", agent: "claude" as const, terminal: "term-1" };
      const value = await seed({ origin });
      const returns = loop({ peers: async () => [], isLocal: (computer: string) => computer === "Devbox", localWorkers: async () => ({ workers: [observed] }), localAnswer: async (target: unknown, actionId: string, decision: string) => { answers.push({ target, actionId, decision } as never); } });
      await returns.poll();
      const pane = (over: object) => ({ server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", ...over });
      await expect(returns.answerApproval(value.id, "approve", "action-1", pane({ pane: "w9:p9" }))).rejects.toMatchObject({ status: 403 });
      await expect(returns.answerApproval(value.id, "approve", "action-1", pane({ workspace: "w1P", tab: "w1P:t2", pane: workerTarget.pane, server: workerTarget.server }))).rejects.toMatchObject({ status: 403 });
      expect(answers).toEqual([]);
      await returns.answerApproval(value.id, "approve", "action-1", pane({}));
      expect(answers).toHaveLength(1);
    });

    it("lets no agent pane answer a dispatch with no recorded origin, only the owner without a pane", async () => {
      const value = await seed();
      const returns = loop({ peers: async () => [], isLocal: (computer: string) => computer === "Devbox", localWorkers: async () => ({ workers: [observed] }), localAnswer: async () => {} });
      await returns.poll();
      await expect(returns.answerApproval(value.id, "approve", "action-1", { server: workerTarget.server, workspace: workerTarget.workspace, tab: workerTarget.tab, pane: workerTarget.pane })).rejects.toMatchObject({ status: 403 });
      await expect(returns.answerApproval(value.id, "approve", "action-1", { server: "default", workspace: "w3", tab: "w3:t1", pane: "w3:p1" })).rejects.toMatchObject({ status: 403 });
      await expect(returns.answerApproval(value.id, "approve", "action-1")).resolves.toBeUndefined();
    });

    it("answers a dispatch placed on this computer without SSH", async () => {
      const value = await seed({ computer: "Laptop" });
      const localAnswer = vi.fn(async () => {});
      const returns = loop({ peers: async () => [], isLocal: (computer: string) => computer === "Laptop", localWorkers: async () => ({ workers: [observed] }), localAnswer });
      await returns.poll();
      await returns.answerApproval(value.id, "approve", "action-1");
      expect(localAnswer).toHaveBeenCalledWith(workerTarget, "action-1", "approve");
      expect(request).not.toHaveBeenCalled();
    });
  });
});


it("reads a parked Codex question and replies without an attached pane", async () => {
  const target = { ...workerTarget, source: "codex" as const };
  const entry = { ...target, threadId: target.session } as never;
  const owned = vi.spyOn(codexServers, "forTarget").mockReturnValue(entry);
  const parked = vi.spyOn(codexServers, "questions").mockReturnValue([{ requestId: 7, method: "item/tool/requestUserInput",
    params: { questions: [{ id: "runner", question: "Start runner?", options: [{ label: "Yes" }, { label: "No" }] }] } }]);
  const answer = vi.spyOn(codexServers, "answerQuestion").mockReturnValue(true);
  try {
    const { workers } = await workerStates({ targets: [target] }, readers(() => { throw new Error("detached"); }));
    const current = receipt({ target, harness: "codex" });
    observe(current, workers[0], 1000);
    expect(returnRow(current)).toMatchObject({ state: "needs-you", approval: { actionId: "request:7" },
      questions: [{ title: "Start runner?", options: ["Yes", "No"] }] });
    const { paneRouteOnce } = await import("./server-pane-routes.js");
    const { CodexQuestions } = await import("./questions.js");
    await paneRouteOnce({ codexQuestions: new CodexQuestions(undefined, codexServers) } as never,
      new URL("http://localhost/v1/questions/answer"), { target, toolUseId: "request:7", answers: [{ optionIndexes: [1] }] }, {} as never, () => {});
    expect(answer).toHaveBeenCalledWith(entry, 7, { answers: { runner: { answers: ["No"] } } });
  } finally { owned.mockRestore(); parked.mockRestore(); answer.mockRestore(); }
});

it("shows a running command as a waiting row with no return, until the notice window", () => {
  const current = receipt();
  const stalled = { state: "working", stalled: true, commandId: "call1", waitingFor: "gh run watch", stallFor: 301 };
  // A command the worker ran that is still going (here, waiting on CI) is a
  // wait, not a stall: shown on the worker row, with no return and so no notice.
  expect(observe(current, stalled, 301000)).toBe(true);
  expect(current.returned).toBeUndefined();
  expect(current.worker).toMatchObject({ state: "working", waitingFor: "gh run watch", waitingOn: "ci" });
  expect(dispatchPhase(current)).toBe("waiting");
  // A different command updates the row in place, still with no return.
  expect(observe(current, { ...stalled, commandId: "call2", waitingFor: "pnpm build", stallFor: 601 }, 601000)).toBe(true);
  expect(current.returned).toBeUndefined();
  expect(current.worker).toMatchObject({ state: "working", waitingFor: "pnpm build" });
  expect(dispatchPhase(current)).toBe("waiting");
});

it("returns a running command as a stall once it runs past the notice window", () => {
  const current = receipt();
  const past = Math.floor(WAITING_NOTICE_MS / 1000) + 5;
  const stalled = { state: "working", stalled: true, commandId: "call1", waitingFor: "pnpm build",
    stalledSince: new Date(0).toISOString(), stallFor: past };
  // A build silent past the window may be wedged: it returns as a stall, once.
  expect(observe(current, stalled, past * 1000)).toBe(true);
  expect(returnRow(current)).toMatchObject({ state: "stalled", stalled: true, waitingFor: "pnpm build" });
  expect(noticeLine([current])).toContain("pnpm build");
});

it("returns a stalled command with a real question as needs-you, not a silent wait", () => {
  const current = receipt();
  const asking = { state: "working", stalled: true, commandId: "call1", waitingFor: "approve deploy?",
    questions: [{ title: "approve deploy?", options: ["yes", "no"] }], stallFor: 301 };
  expect(observe(current, asking, 301000)).toBe(true);
  expect(returnRow(current)).toMatchObject({ state: "needs-you", question: "approve deploy?" });
});

it("returns a stall once, then watches progress without claiming completion", () => {
  const current = receipt();
  const seen = { state: "working", stalled: true, stalledSince: new Date(0).toISOString(), stallFor: 301 };
  expect(observe(current, seen, 301000)).toBe(true);
  expect(returnRow(current)).toMatchObject({ state: "stalled", stalled: true, stallFor: 301 });
  current.returned!.read = true;
  observe(current, seen, 302000);
  expect(current.returned!.read).toBe(true);
  observe(current, { state: "working" }, 303000);
  expect(current.worker!.state).toBe("working");
  observe(current, { state: "done", completed: true, reply: "Checks passed" }, 304000);
  expect(returnRow(current)).toMatchObject({ state: "done", reply: "Checks passed" });
});
