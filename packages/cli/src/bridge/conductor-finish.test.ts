import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeError, type Json, type Target, atomicInPrivateDir } from "./protocol.js";
import { snapshot, sharedSnapshot, paneIdentity, recentServers, validateTarget } from "./herdr.js";
import { closeFinishedWorker, closeOwnPane, markWorkerClosed } from "./worker-close.js";
import { reportWorker } from "./worker-reports.js";
import { DispatchReturns, hookWorkers, observe, PR_RETRY_MAX_MS, PR_RETRY_MS, workerStates } from "./dispatch-returns.js";
import { dispatchStatus, type Receipt } from "./dispatch.js";
import { TurnQueue } from "./turn-queue.js";
import { noteTurn, readTurn, turnPath } from "./turn-records.js";
import { recordBriefArrival } from "./launch-brief.js";
import { handOff } from "./hand-off.js";
import { HandOffQueue } from "./hand-off-queue.js";
import { readFinalTurn } from "./schedule-watch.js";
import { recentUncommitted } from "./worker-unfinished.js";
import { dispatchClonePaths, removeDispatchClone } from "./dispatch-clone.js";
import * as safety from "./housekeeping/safety.js";
import * as paneRoutes from "./server-pane-routes.js";
import { freshHousekeepingSession } from "./housekeeping/session.js";
import { paneCloseAction } from "./housekeeping/inventory.js";
import * as processes from "./process-tree.js";
import * as transcripts from "./transcripts.js";
import { logger } from "../logger.js";
import { git } from "./projects.js";
import { setWorkerProcessScan } from "./worker-identity.js";
import { setTerminalProvider, terminalProvider, type TerminalProvider } from "./terminal.js";
import { stripTerminal } from "../terminal-text.js";
import { ownerInboxSources, remoteSource } from "./owner-inbox-sources.js";
import type { AgentHooks } from "./agent-hooks.js";
import { sessionStalls } from "./stalls.js";

vi.mock("./herdr.js", async original => ({ ...await original<object>(), snapshot: vi.fn(), sharedSnapshot: vi.fn(), paneIdentity: vi.fn(), recentServers: vi.fn(), validateTarget: vi.fn() }));
vi.mock("./schedule-watch.js", async original => ({ ...await original<object>(), readFinalTurn: vi.fn() }));
vi.mock("./hand-off.js", async original => ({ ...await original<object>(), handOff: vi.fn() }));
vi.mock("./worker-unfinished.js", async original => ({ ...await original<object>(), recentUncommitted: vi.fn() }));
const target: Target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "claude", session: "11111111-1111-4111-8111-111111111111" };
const dispatch = "22222222-2222-4222-8222-222222222222";
const prs = [{ url: "https://github.com/alaarab/phren/pull/999", repo: "alaarab/phren", branch: "feat/checks", tests: "12 passed", notes: "Review the behavior" }];
let root: string, pane: Json, panes: Json[], restore: () => void;
const closePane = vi.fn();
const readScreen = vi.fn<TerminalProvider["readScreen"]>();
const recorded = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const claudeScreen = (file: string) => recorded(`./fixtures/claude/${file}`);
const emptyComposer = claudeScreen("2.1.284/empty-prompt-herdr.ansi");
const draftReason = "stopped with unsent text in its input box";
const event = (event: string) => noteTurn(target.server, target.pane, { event, terminal: String(pane.terminal_id), source: target.source, session: target.session, dispatch, reply: event === "Stop" ? "Checks passed" : undefined });
// A lead's own turn events: no dispatch id, so close-self defers on its own.
const leadEvent = (event: string, stop: { background?: number } = {}) => noteTurn(target.server, target.pane,
  { event, terminal: String(pane.terminal_id), source: target.source, session: target.session, reply: event === "Stop" ? "Checks passed" : undefined, ...stop });
const receipt = (): Receipt => ({ id: dispatch, computer: "Desk", project: "phren", harness: "claude", label: "checks", state: "accepted", target, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
const save = (value: Receipt) => atomicInPrivateDir(path.join(root, "dispatches", `${value.id}.json`), value);
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "phren-finish-")); vi.stubEnv("PHREN_BRIDGE_HOME", root);
  pane = { pane_id: target.pane, workspace_id: target.workspace, tab_id: target.tab, terminal_id: "term1", agent: "claude", agent_status: "idle" }; panes = [pane];
  vi.mocked(snapshot).mockImplementation(async () => ({ panes })); vi.mocked(sharedSnapshot).mockImplementation(async () => ({ panes }));
  vi.mocked(paneIdentity).mockResolvedValue(target.session); vi.mocked(validateTarget).mockImplementation(async () => ({ ...pane }));
  readScreen.mockReset().mockResolvedValue(emptyComposer);
  closePane.mockReset().mockImplementation(async () => { panes = []; }); restore = setTerminalProvider({ closePane, readScreen, processes: async () => ({ foregroundPids: pane.agent === "opencode" ? [41] : [] }) } as unknown as TerminalProvider);
  vi.mocked(readFinalTurn).mockReset().mockResolvedValue({ completed: true, lastAssistant: "Checks passed" });
  vi.mocked(handOff).mockReset().mockResolvedValue({ ok: true, delivered: false, queued: true, target });
  vi.mocked(recentUncommitted).mockReset().mockResolvedValue(0);
  await event("UserPromptSubmit"); await event("Stop");
});
afterEach(async () => { vi.clearAllTimers(); vi.useRealTimers(); restore(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

const STALL_MS = 300_000;
async function startStallClock(status: "idle" | "working" = "working") {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("PHREN_STALL_MS", String(STALL_MS));
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(root, "claude"));
  const folder = path.join(root, "claude", "projects", "fixture");
  await mkdir(folder, { recursive: true });
  const transcript = path.join(folder, `${target.session}.jsonl`);
  await writeFile(transcript, '{"type":"user","message":{"role":"user","content":"Run the checks"}}\n');
  pane.terminal_id = path.basename(root);
  pane.agent_status = status;
  await event("UserPromptSubmit");
  return transcript;
}

describe("a stalled Claude dispatch", () => {
  it("returns an unsent draft once through the worker, receipt and notice, even after a stall clock reset", async () => {
    const transcript = await startStallClock();
    const old: Receipt = JSON.parse(recorded("./fixtures/dispatch/legacy-stalled-receipt.json"));
    vi.setSystemTime(new Date(old.updatedAt));
    await save(old);
    expect(await dispatchStatus()).toMatchObject([{ id: dispatch, returned: { state: "stalled", read: true } }]);
    const drafts = ["Check the blue fixture before publishing.", "Check the green fixture before publishing."];
    let screen = claudeScreen("2.1.332/unsent-draft-tmux.ansi"), approval: Json | undefined;
    readScreen.mockImplementation(async (_server, _pane, options) => options.format === "ansi" ? screen : stripTerminal(screen));
    const styledReads = () => readScreen.mock.calls.filter(([, , options]) => options.format === "ansi").length;
    const observations: unknown[] = [];
    const forward = vi.fn(async () => ({ delivered: true }));
    const observeWorker = hookWorkers({ leaseDispatch: () => {}, workerApproval: () => approval });
    const returns = new DispatchReturns({ peers: async () => [], isLocal: () => true, forward, localWorkers: async input => {
      const answer = await observeWorker(input);
      observations.push(answer);
      return answer;
    } });
    const tick = async (elapsed: number) => { vi.setSystemTime(Date.now() + elapsed); await returns.poll(); await returns.notify(); };
    await tick(0);
    expect(styledReads()).toBe(0);
    await tick(STALL_MS);
    const [first] = await dispatchStatus();
    expect(first.returned).toMatchObject({ state: "needs-you", question: draftReason, read: false });
    expect(styledReads()).toBe(1);
    expect(forward.mock.calls).toHaveLength(1);
    expect(remoteSource(first)).toBeUndefined();
    // The local inbox re-observes the actual pane instead of using the receipt.
    expect(first.computer).toBe("local");
    vi.mocked(recentServers).mockResolvedValue([]);
    const hooks = { workerApproval: () => undefined } as unknown as AgentHooks;
    expect(await ownerInboxSources(hooks)).toEqual({ sources: [], unavailableDispatches: [] });
    expect(await returns.take()).toMatchObject([{ state: "needs-you", question: draftReason }]);
    await tick(STALL_MS);
    expect(styledReads()).toBe(1);
    await writeFile(transcript, "{}\n", { flag: "a" });
    await tick(1);
    await tick(STALL_MS);
    expect((await dispatchStatus())[0].returned).toMatchObject({ at: first.returned!.at, read: true });
    expect(styledReads()).toBe(2);
    expect(forward.mock.calls).toHaveLength(1);

    screen = claudeScreen("2.1.332/changed-unsent-draft-tmux.ansi");
    await tick(1);
    await tick(STALL_MS);
    await tick(STALL_MS);
    const [second] = await dispatchStatus();
    expect(second.returned).toMatchObject({ state: "needs-you", question: draftReason, read: false });
    expect(second.returned!.at).not.toBe(first.returned!.at);
    expect(styledReads()).toBe(3);
    expect(forward.mock.calls).toHaveLength(2);
    expect(JSON.stringify(forward.mock.calls)).toContain(draftReason);
    const persisted = await readFile(path.join(root, "dispatches", `${dispatch}.json`), "utf8");
    const output = JSON.stringify({ observations, persisted, notices: forward.mock.calls, rows: await returns.take() });
    for (const draft of drafts) {
      expect(output).not.toContain(draft);
      expect(output).not.toContain(createHash("sha256").update(draft).digest("hex").slice(0, 16));
    }
    approval = { actionId: "approve-fixture", tool: "Read" };
    await tick(STALL_MS);
    expect(remoteSource((await dispatchStatus())[0])).toMatchObject({ kind: "blocked", actionId: "approve-fixture" });
    expect(await returns.take()).toMatchObject([{ state: "needs-you", approval: { actionId: "approve-fixture" } }]);
    approval = undefined;
    await tick(STALL_MS);
    expect(await returns.take()).toEqual([]);
    const [cleared] = await dispatchStatus();
    expect(cleared).toMatchObject({ worker: { state: "needs-you" }, returned: { state: "blocked", read: true } });
    expect(remoteSource(cleared)).toBeUndefined();

    // Reset the clock while the acknowledged approval is still the last
    // return. Seeing the same draft again updates the worker's state alone.
    await writeFile(transcript, "{}\n", { flag: "a" });
    await tick(1);
    expect((await dispatchStatus())[0].worker?.state).toBe("working");
    await tick(STALL_MS);
    const [deduped] = await dispatchStatus();
    expect(deduped).toMatchObject({ worker: { state: "needs-you" }, returned: cleared.returned });
    expect(remoteSource(deduped)).toBeUndefined();
  });

  it("reports a draft in an idle pane with an unfinished turn despite the activity tick", async () => {
    await startStallClock("idle");
    vi.mocked(readFinalTurn).mockResolvedValue({ completed: false });
    readScreen.mockResolvedValue(claudeScreen("2.1.332/unsent-draft-tmux.ansi"));
    await save(receipt());
    const returns = new DispatchReturns({ peers: async () => [], isLocal: () => true });
    await returns.poll();
    vi.setSystemTime(Date.now() + 5_000);
    await sessionStalls.observe(target, pane);
    vi.setSystemTime(Date.now() + STALL_MS - 5_000);
    await returns.poll();
    expect(await returns.take()).toMatchObject([{ state: "needs-you", question: draftReason }]);
  });

  it.each([
    ["the bare prompt after a question", () => recorded("./__fixtures__/claude-questions/answered.txt")],
    ["a dim suggestion", () => claudeScreen("2.1.284/next-suggestion-herdr.ansi")],
    ["a styled placeholder", () => claudeScreen("2.1.284/fresh-placeholder-tmux.ansi")],
    ["an unstyled placeholder", () => stripTerminal(claudeScreen("2.1.284/fresh-placeholder-tmux.ansi"))],
    ["a permission dialog", () => claudeScreen("permission-narrow.txt")],
    ["a question form", () => recorded("./__fixtures__/claude-questions/q2-other.txt")],
  ] as const)("still reports an ordinary stall when the screen shows %s", async (_label, capture) => {
    await startStallClock();
    const screen = capture();
    readScreen.mockImplementation(async (_server, _pane, options) => options.format === "ansi" ? screen : stripTerminal(screen));
    await save(receipt());
    const returns = new DispatchReturns({ peers: async () => [], isLocal: () => true });
    await returns.poll();
    vi.setSystemTime(Date.now() + STALL_MS);
    await returns.poll();
    expect(await returns.take()).toMatchObject([{ state: "stalled", stalled: true }]);
  });
});

describe("an agent closing its own pane", () => {
  const origin = { server: target.server, workspace: target.workspace, tab: target.tab, pane: target.pane };
  it("answers first, then closes that pane only once its turn has ended", async () => {
    vi.useFakeTimers();
    await rm(turnPath(target.server, target.pane));
    await leadEvent("UserPromptSubmit"); pane.agent_status = "working";
    const result = await closeOwnPane({ origin }, 20);
    expect(result).toMatchObject({ ok: true, closed: false, pending: true, pane: target.pane });
    expect(closePane).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20); await sleep(50);
    expect(closePane).not.toHaveBeenCalled();
    await leadEvent("Stop"); pane.agent_status = "idle";
    await vi.advanceTimersByTimeAsync(20);
    await vi.waitFor(() => expect(closePane).toHaveBeenCalledExactlyOnceWith(target.server, target.pane));
  });
  it("keeps the last turn alive until its done return reaches the conductor", async () => {
    vi.useFakeTimers();
    await save(receipt()); await event("UserPromptSubmit"); pane.agent_status = "working";
    const returns = new DispatchReturns({ peers: async () => [], isLocal: () => true,
      close: current => closeFinishedWorker({ target, dispatch, turn: current.closePending!.turn }) });
    const result = await closeOwnPane({ origin });
    await vi.advanceTimersByTimeAsync(500);
    expect(closePane).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, closed: false, pending: true, dispatch });
    await returns.poll();
    expect((await dispatchStatus())[0].returned).toBeUndefined();
    await event("Stop"); pane.agent_status = "idle";
    await returns.poll();
    expect((await dispatchStatus())[0].returned).toMatchObject({ state: "done", reply: "Checks passed", read: false });
    expect(closePane).not.toHaveBeenCalled();
    expect(await returns.take()).toMatchObject([{ id: dispatch, state: "done", reply: "Checks passed" }]);
    expect(closePane).toHaveBeenCalledExactlyOnceWith(target.server, target.pane);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(closePane).toHaveBeenCalledTimes(1);
  });
  it.each(["working", "stopped", "CLI dispatch without turn hooks", "local receipt without turn hooks"])("leaves an unrecorded return open beyond ten minutes: %s", async state => {
    vi.useFakeTimers();
    const value = receipt();
    observe(value, (await workerStates({ targets: [target] })).workers[0], Date.now());
    await event("UserPromptSubmit"); pane.agent_status = "working";
    if (state.includes("without turn hooks")) await rm(turnPath(target.server, target.pane));
    if (state !== "CLI dispatch without turn hooks") await save(state === "stopped" ? value : receipt());
    const result = await closeOwnPane({ origin, ...(state === "CLI dispatch without turn hooks" ? { dispatch } : {}) });
    expect(result).toMatchObject({ closed: false, pending: true, dispatch });
    if (state === "stopped") { await event("Stop"); pane.agent_status = "idle"; }
    await vi.advanceTimersByTimeAsync(600_000);
    await sleep(50);
    expect(closePane).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600_000);
    await sleep(50);
    expect(closePane).not.toHaveBeenCalled();
  });
  it.each(["same turn", "identity probe unavailable", "new turn", "replacement terminal"])("closes only after this turn's return is recorded: %s", async state => {
    vi.useFakeTimers();
    await save(receipt()); await event("UserPromptSubmit"); pane.agent_status = "working";
    if (state === "identity probe unavailable") vi.mocked(paneIdentity).mockResolvedValueOnce(undefined);
    expect(await closeOwnPane({ origin })).toMatchObject({ closed: false, pending: true, dispatch });
    await event("Stop"); pane.agent_status = "idle";
    await vi.advanceTimersByTimeAsync(15_000);
    await sleep(50);
    expect(closePane).not.toHaveBeenCalled();
    const returns = new DispatchReturns({ peers: async () => [], isLocal: () => true });
    await returns.poll();
    expect((await dispatchStatus())[0].returned).toMatchObject({ state: "done", read: false });
    if (state === "new turn") await event("UserPromptSubmit");
    if (state === "replacement terminal") pane.terminal_id = "term2";
    await vi.advanceTimersByTimeAsync(15_000);
    if (!["new turn", "replacement terminal"].includes(state)) await vi.waitFor(() => expect(closePane).toHaveBeenCalledExactlyOnceWith(target.server, target.pane));
    else {
      await sleep(50);
      expect(closePane).not.toHaveBeenCalled();
    }
  });
  it("never closes a lead's pane over background work, and closes once it ends", async () => {
    vi.useFakeTimers();
    await rm(turnPath(target.server, target.pane));
    await leadEvent("UserPromptSubmit"); pane.agent_status = "working";
    await closeOwnPane({ origin }, 20);
    await leadEvent("Stop", { background: 2 }); pane.agent_status = "idle";
    await vi.advanceTimersByTimeAsync(20); await sleep(50);
    expect(closePane).not.toHaveBeenCalled();
    // The two tasks finished; this turn's later Stop reports none still running.
    await leadEvent("Stop", { background: 0 });
    await vi.advanceTimersByTimeAsync(20);
    await vi.waitFor(() => expect(closePane).toHaveBeenCalledExactlyOnceWith(target.server, target.pane));
  });
  it("cancels a lead's close when the pane takes new work", async () => {
    vi.useFakeTimers();
    await rm(turnPath(target.server, target.pane));
    await leadEvent("UserPromptSubmit"); pane.agent_status = "working";
    await closeOwnPane({ origin }, 20);
    await leadEvent("Stop"); pane.agent_status = "idle";
    await leadEvent("UserPromptSubmit"); pane.agent_status = "working";
    vi.mocked(validateTarget).mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    await vi.waitFor(() => expect(validateTarget).toHaveBeenCalled());
    await sleep(50);
    expect(closePane).not.toHaveBeenCalled();
    // The close was cancelled, not kept waiting: exactly one recheck ran.
    expect(validateTarget).toHaveBeenCalledTimes(1);
  });
  it.each(["a new conversation discovered later", "a known conversation without a prompt record"])("leaves the pane open with %s", async reason => {
    vi.useFakeTimers();
    await rm(turnPath(target.server, target.pane));
    pane.agent_status = "working";
    const replacement = reason === "a new conversation discovered later";
    let session = replacement ? undefined : target.session;
    vi.mocked(paneIdentity).mockImplementation(async () => session);
    const result = await closeOwnPane({ origin }, 20);
    if (replacement) session = "33333333-3333-4333-8333-333333333333";
    pane.agent_status = "idle";
    await vi.advanceTimersByTimeAsync(20); await sleep(50);
    expect(closePane).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, closed: false });
    expect(result).not.toHaveProperty("pending");
  });
  it.each(["new prompt", "resumed terminal"])("keeps a lead's pane open when evidence gathering overlaps a %s", async change => {
    vi.useFakeTimers();
    await rm(turnPath(target.server, target.pane));
    await leadEvent("UserPromptSubmit"); pane.agent_status = "working";
    expect(await closeOwnPane({ origin }, 20)).toMatchObject({ pending: true });
    await leadEvent("Stop"); pane.agent_status = "idle";
    vi.mocked(readFinalTurn).mockImplementationOnce(async () => {
      if (change === "new prompt") await leadEvent("UserPromptSubmit");
      else pane.agent_status = "working";
      return { completed: true, lastAssistant: "Checks passed" };
    });
    await vi.advanceTimersByTimeAsync(20);
    await vi.waitFor(() => expect(readFinalTurn).toHaveBeenCalled());
    await sleep(50);
    expect(closePane).not.toHaveBeenCalled();
  });
  it.each(["lead", "dispatch"])("keeps a %s pane open for a queued hand-off", async kind => {
    vi.useFakeTimers();
    const dispatched = kind === "dispatch";
    if (!dispatched) await rm(turnPath(target.server, target.pane));
    const turn = dispatched ? event : leadEvent;
    await turn("UserPromptSubmit"); pane.agent_status = "working";
    const queue = new HandOffQueue({ validate: async () => ({ ...pane }), send: async () => ({ delivered: true }) });
    const deliveryId = "handoff-close-self";
    expect(await queue.enqueue({ target, deliveryId, text: "Review the follow-up" })).toMatchObject({ queued: true });
    expect(await closeOwnPane({ origin }, 20, queue)).toMatchObject({ pending: true });
    await turn("Stop"); pane.agent_status = "idle";
    if (dispatched) {
      const value = receipt();
      observe(value, (await workerStates({ targets: [target] })).workers[0], Date.now());
      expect(value.returned?.state).toBe("done");
      await save(value);
    }
    vi.mocked(readFinalTurn).mockClear();
    await vi.advanceTimersByTimeAsync(20);
    await vi.waitFor(() => expect(readFinalTurn).toHaveBeenCalled());
    await sleep(50);
    expect(closePane).not.toHaveBeenCalled();
    await queue.withdraw(deliveryId, target, "Follow-up withdrawn");
    await vi.advanceTimersByTimeAsync(20);
    await vi.waitFor(() => expect(closePane).toHaveBeenCalledExactlyOnceWith(target.server, target.pane));
  });
  it("closes OpenCode after its second turn with the same busy timestamp", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PHREN_PATH", root);
    const opencode = { ...target, source: "opencode", session: "ses_closeSelf" };
    pane.agent = opencode.source;
    vi.mocked(paneIdentity).mockResolvedValue(opencode.session);
    const folder = path.join(root, ".runtime", "sessions");
    await mkdir(folder, { recursive: true });
    const stamp = (busyAt: string, idleAt: string) => writeFile(path.join(folder, "opencode-status-41.json"),
      JSON.stringify({ status: pane.agent_status, session: opencode.session, at: busyAt > idleAt ? busyAt : idleAt, busyAt, idleAt }));
    const firstIdle = "2026-11-26T12:00:02.000Z", secondBusy = "2026-11-26T12:00:03.000Z";
    await stamp("2026-11-26T12:00:01.000Z", firstIdle);
    expect((await workerStates({ targets: [opencode] })).workers[0]).toMatchObject({ completed: true, stopSeq: 2 });
    pane.agent_status = "working";
    await stamp(secondBusy, firstIdle);
    expect(await closeOwnPane({ origin }, 20)).toMatchObject({ pending: true });
    pane.agent_status = "idle";
    await stamp(secondBusy, "2026-11-26T12:00:04.000Z");
    await vi.advanceTimersByTimeAsync(20);
    await vi.waitFor(() => expect(closePane).toHaveBeenCalledExactlyOnceWith(target.server, target.pane));
  });
  it("retries every refused dispatched close until the worker reads clean", async () => {
    vi.useFakeTimers();
    const value = receipt(); await save(value);
    await noteTurn(target.server, target.pane, { event: "Stop", terminal: String(pane.terminal_id), source: target.source,
      session: target.session, dispatch, background: 2, reply: "Checks passed" });
    pane.agent_status = "idle";
    observe(value, (await workerStates({ targets: [{ ...target, dispatch }] })).workers[0], Date.now());
    expect(value.returned).toMatchObject({ state: "done", background: 2 });
    await save(value);
    expect(await closeOwnPane({ origin }, 20)).toMatchObject({ closed: false, pending: true, dispatch });
    await vi.advanceTimersByTimeAsync(20); await sleep(50);
    expect(closePane).not.toHaveBeenCalled();
    // The tasks finished; the same turn's later Stop reports none still running.
    await noteTurn(target.server, target.pane, { event: "Stop", terminal: String(pane.terminal_id), source: target.source,
      session: target.session, dispatch, background: 0, reply: "Checks passed" });
    observe(value, (await workerStates({ targets: [{ ...target, dispatch }] })).workers[0], Date.now());
    expect(value.returned).not.toHaveProperty("background");
    await save(value);
    // The worker stopped over uncommitted work: the close itself refuses.
    pane.cwd = "/work/phren-wt";
    vi.mocked(recentUncommitted).mockResolvedValue(3);
    await vi.advanceTimersByTimeAsync(20); await sleep(50);
    expect(closePane).not.toHaveBeenCalled();
    vi.mocked(recentUncommitted).mockResolvedValue(0);
    await vi.advanceTimersByTimeAsync(20);
    await vi.waitFor(() => expect(closePane).toHaveBeenCalledExactlyOnceWith(target.server, target.pane));
  });
  it("does nothing for a pane that is already gone and refuses a body naming anything else", async () => {
    panes = [];
    expect(await closeOwnPane({ origin }, 20)).toMatchObject({ ok: true, closed: false });
    await expect(closeOwnPane({ origin, pane: "p2" }, 20)).rejects.toThrow();
    expect(closePane).not.toHaveBeenCalled();
  });
});

describe("finished worker lifecycle", () => {
  beforeEach(() => {
    vi.spyOn(safety, "liveProcessCwds").mockResolvedValue([]);
    vi.spyOn(paneRoutes, "allPaneSessions").mockResolvedValue([]);
  });
  afterEach(() => {
    vi.mocked(safety.liveProcessCwds).mockRestore();
    vi.mocked(paneRoutes.allPaneSessions).mockRestore();
  });

  it("checks Claude's composer and then the turn when housekeeping is about to close", async () => {
    const table = vi.spyOn(processes, "processTable").mockResolvedValue(new Map([[42, { parent: 1, command: "claude", start: "before" }]]));
    const foreground = vi.spyOn(terminalProvider(), "processes").mockResolvedValue({ foregroundPids: [42] });
    const children = vi.spyOn(transcripts, "childAgentTree").mockResolvedValue([]);
    try {
      const row = await freshHousekeepingSession(target.server, target.pane);
      expect(await row!.guard!.verifyTurn()).toBe(true);
      readScreen.mockResolvedValueOnce(claudeScreen("2.1.332/unsent-draft-tmux.ansi"));
      expect(await row!.guard!.verifyTurn()).toBe(false);
      readScreen.mockRejectedValueOnce(new Error("screen unavailable"));
      expect(await row!.guard!.verifyTurn()).toBe(false);
      readScreen.mockImplementationOnce(async () => { await event("UserPromptSubmit"); return emptyComposer; });
      expect(await row!.guard!.verifyTurn()).toBe(false);
    } finally { table.mockRestore(); foreground.mockRestore(); children.mockRestore(); }
  });

  it("keeps PR evidence bound to the submitted turn and carries it through the done return", async () => {
    await reportWorker({ origin: { server: target.server, workspace: target.workspace, tab: target.tab, pane: target.pane }, prs });
    const observation = (await workerStates({ targets: [{ ...target, dispatch }] })).workers[0];
    expect(observation).toMatchObject({ state: "done", prs });
    const value = receipt(); observe(value, observation, Date.now()); expect(value.returned).toMatchObject({ state: "done", prs });
    await event("UserPromptSubmit"); await event("Stop");
    expect((await workerStates({ targets: [target] })).workers[0]).not.toHaveProperty("prs");
  });
  it("accepts PR evidence from a dispatched worker whose turn a nested agent in its pane replaced", async () => {
    // A `claude -p` the worker ran from its own shell inherits the pane's variables: its hooks replace the
    // pane's turn record with its own conversation, so the worker's submitted turn is no longer recorded.
    const nested = (event: string) => noteTurn(target.server, target.pane, { event, terminal: "term1", source: "claude", session: "33333333-3333-4333-8333-333333333333" });
    const origin = { server: target.server, workspace: target.workspace, tab: target.tab, pane: target.pane };
    await event("UserPromptSubmit"); await nested("SessionStart"); await nested("UserPromptSubmit"); await nested("Stop");
    await expect(reportWorker({ origin, prs, dispatch })).rejects.toThrow(/not recorded/);
    await mkdir(path.join(root, "briefs", dispatch), { recursive: true }); await recordBriefArrival(dispatch, "UserPromptSubmit", target);
    await expect(reportWorker({ origin, prs, dispatch: "44444444-4444-4444-8444-444444444444" })).rejects.toThrow(/not recorded/);
    await reportWorker({ origin, prs, dispatch });
    await event("Stop");
    expect((await workerStates({ targets: [{ ...target, dispatch }] })).workers[0]).toMatchObject({ state: "done", prs });
    // Times are kept to the millisecond: the next turn starts later than the report.
    const reported = Date.now(); while (Date.now() <= reported) await new Promise(resolve => setTimeout(resolve, 1));
    await event("UserPromptSubmit"); await event("Stop");
    expect((await workerStates({ targets: [target] })).workers[0]).not.toHaveProperty("prs");
  });
  it("closes only after reading done, persists closure, and suppresses gone returns", async () => {
    const value = receipt(); observe(value, (await workerStates({ targets: [target] })).workers[0], Date.now()); await save(value);
    const close = vi.fn(current => closeFinishedWorker({ target: current.target, dispatch: current.id, turn: current.closePending.turn }));
    const returns = new DispatchReturns({ peers: async () => [], close });
    await returns.cleanup(); expect(close).not.toHaveBeenCalled();
    expect(await returns.take()).toMatchObject([{ state: "done" }]); expect(closePane).toHaveBeenCalledExactlyOnceWith(target.server, target.pane);
    expect((await dispatchStatus())[0]).toHaveProperty("closedAt");
    const closed = (await workerStates({ targets: [target] })).workers[0]; expect(closed.state).toBe("closed");
    const current = (await dispatchStatus())[0]; observe(current, closed, Date.now()); expect(current.returned!.state).toBe("done");
    await returns.take(); await returns.cleanup(); expect(closePane).toHaveBeenCalledTimes(1);
  });
  it.each(["empty", "occupied", "unreadable", "unrecognized", "blank first line of a multiline draft", "prompt submitted during read"])("only auto-closes a finished Claude pane with a verified empty composer: %s", async composer => {
    await save(receipt());
    const returns = new DispatchReturns({ peers: async () => [], isLocal: () => true,
      close: current => closeFinishedWorker({ target, dispatch, turn: current.closePending!.turn }) });
    await returns.poll();
    expect((await dispatchStatus())[0].returned).toMatchObject({ state: "done", read: false });
    expect(readScreen).not.toHaveBeenCalled();
    if (composer === "occupied") {
      // The owner types after the done return, during the final binding check.
      vi.mocked(validateTarget).mockResolvedValueOnce({ ...pane }).mockImplementationOnce(async () => {
        readScreen.mockResolvedValue(claudeScreen("2.1.332/unsent-draft-tmux.ansi"));
        return { ...pane };
      });
    }
    if (composer === "unreadable") readScreen.mockRejectedValue(new Error("screen read timed out"));
    if (composer === "unrecognized") readScreen.mockResolvedValue(claudeScreen("permission-narrow.txt"));
    if (composer === "blank first line of a multiline draft") readScreen.mockResolvedValue(claudeScreen("2.1.332/multiline-unsent-draft-tmux.ansi"));
    if (composer === "prompt submitted during read") readScreen.mockImplementationOnce(async () => {
      await event("UserPromptSubmit");
      return emptyComposer;
    });
    expect(await returns.take()).toMatchObject([{ state: "done" }]);
    expect(readScreen).toHaveBeenCalledTimes(1);
    expect(closePane).toHaveBeenCalledTimes(composer === "empty" ? 1 : 0);
    expect(Boolean((await dispatchStatus())[0].closedAt)).toBe(composer === "empty");
  });
  it("preserves a recorded PR report when a later draft would replace a stall return", async () => {
    await save(receipt());
    const returns = new DispatchReturns({ peers: async () => [], isLocal: () => true });
    const { server, workspace, tab, pane } = target;
    await reportWorker({ origin: { server, workspace, tab, pane }, prs, dispatch });
    await returns.poll();
    expect((await dispatchStatus())[0].returned).toMatchObject({ state: "done", prs });
    expect(readScreen).not.toHaveBeenCalled();
    await startStallClock();
    readScreen.mockResolvedValue(claudeScreen("2.1.332/unsent-draft-tmux.ansi"));
    await returns.poll();
    vi.setSystemTime(Date.now() + STALL_MS);
    await returns.poll();
    await writeFile(path.join(root, "integrator.json"), JSON.stringify({ target: { ...target, pane: "integrator" } }));
    await returns.forwardPrs();
    expect((await dispatchStatus())[0].returned).toMatchObject({ state: "done", prs, integratorDelivery: { state: "queued" } });
    expect(vi.mocked(handOff).mock.calls[0][0]).toMatchObject({ text: expect.stringContaining(JSON.stringify(prs)) });
  });
  it("keeps a genuine gone return after the terminal refuses an automatic close", async () => {
    const value = receipt(); observe(value, (await workerStates({ targets: [target] })).workers[0], Date.now()); await save(value);
    closePane.mockRejectedValueOnce(new Error("close refused"));
    const returns = new DispatchReturns({ peers: async () => [], close: current => closeFinishedWorker({ target, dispatch, turn: current.closePending!.turn }) });
    await returns.take(); panes = [];
    expect((await workerStates({ targets: [target] })).workers[0].state).toBe("gone");
  });
  it("suppresses gone for a deliberate conductor close without requiring a done return", async () => {
    await markWorkerClosed(target, "term1"); panes = [];
    expect((await workerStates({ targets: [target] })).workers[0].state).toBe("closed");
    const value = receipt(); observe(value, { state: "closed" }, Date.now()); expect(value.returned).toBeUndefined();
  });
  it.each(["a newer completed turn", "a missing record"])("keeps a worker open when the final binding check finds %s", async change => {
    const value = receipt(); observe(value, (await workerStates({ targets: [target] })).workers[0], Date.now()); await save(value);
    vi.mocked(validateTarget).mockResolvedValueOnce({ ...pane }).mockImplementationOnce(async () => {
      if (change === "a missing record") await rm(turnPath(target.server, target.pane));
      else { await event("UserPromptSubmit"); await event("Stop"); }
      return { ...pane };
    });
    const returns = new DispatchReturns({ peers: async () => [], close: current => closeFinishedWorker({ target, dispatch, turn: current.closePending!.turn }) });
    await returns.take(); expect(closePane).not.toHaveBeenCalled();
  });
  it("retains the original integrator target across an offline retry and configuration change", async () => {
    const value = receipt(); observe(value, { state: "done", completed: true, reply: "Checks passed", prs }, Date.now()); await save(value);
    const original = { target: { ...target, pane: "integrator" } };
    await writeFile(path.join(root, "integrator.json"), JSON.stringify(original));
    vi.mocked(handOff).mockRejectedValueOnce(new Error("lost reply"));
    let now = Date.now();
    const returns = new DispatchReturns({ peers: async () => [], now: () => now }); await returns.forwardPrs();
    expect((await dispatchStatus())[0].returned!.integratorDelivery).toMatchObject({ state: "pending", integrator: original });
    await writeFile(path.join(root, "integrator.json"), JSON.stringify({ target: { ...target, pane: "replacement" } }));
    now += PR_RETRY_MS; await returns.forwardPrs();
    expect(vi.mocked(handOff).mock.calls[1][0]).toMatchObject({ target: original.target, deliveryId: (vi.mocked(handOff).mock.calls[0][0] as Json).deliveryId });
  });
  it("backs off a PR report the integrator keeps refusing instead of resending it every tick", async () => {
    const value = receipt(); observe(value, { state: "done", completed: true, reply: "Checks passed", prs }, Date.now()); await save(value);
    await writeFile(path.join(root, "integrator.json"), JSON.stringify({ target: { ...target, pane: "closed" } }));
    vi.mocked(handOff).mockRejectedValue(new BridgeError(409, "This pane's conversation changed. Reopen the chat."));
    let now = Date.now();
    const returns = new DispatchReturns({ peers: async () => [], now: () => now });
    const sends = () => vi.mocked(handOff).mock.calls.length;
    for (let tick = 0; tick < 5; tick++) await returns.forwardPrs();
    expect(sends()).toBe(1);
    now += PR_RETRY_MS; await returns.forwardPrs(); await returns.forwardPrs();
    expect(sends()).toBe(2);
    // The wait doubled: half of it is not enough, the full doubled wait is.
    now += PR_RETRY_MS; await returns.forwardPrs(); expect(sends()).toBe(2);
    now += PR_RETRY_MS; await returns.forwardPrs(); expect(sends()).toBe(3);
    now += PR_RETRY_MAX_MS * 4; vi.mocked(handOff).mockResolvedValue({ ok: true, delivered: false, queued: true, target });
    await returns.forwardPrs(); expect(sends()).toBe(4);
    expect((await dispatchStatus())[0].returned!.integratorDelivery).toHaveProperty("state", "queued");
  });
  it.each(["working", "new turn", "queued message", "opt out"])("preserves a finished pane with %s", async reason => {
    const value = receipt(); observe(value, (await workerStates({ targets: [target] })).workers[0], Date.now());
    if (reason === "working") pane.agent_status = "working";
    if (reason === "new turn") { await event("UserPromptSubmit"); await event("Stop"); }
    if (reason === "opt out") value.closeOnFinish = false;
    await save(value);
    const queue = { whenNoPending: async (_target: Target, close: () => Promise<Json>) => reason === "queued message" ? { ok: true, closed: false } : close() };
    const returns = new DispatchReturns({ peers: async () => [], close: current => closeFinishedWorker({ target, dispatch, turn: current.closePending!.turn }, queue as never) });
    await returns.take(); expect(closePane).not.toHaveBeenCalled();
  });
  it.each(["before close", "during validation"])("keeps the worker open for an after-turn message queued %s", async timing => {
    const value = receipt();
    observe(value, (await workerStates({ targets: [target] })).workers[0], Date.now());
    await save(value);
    const received: string[] = [];
    let held = true;
    const turns = new TurnQueue(path.join(root, "turn-queue.json"), {
      current: async () => panes.length ? { terminal: String(pane.terminal_id), source: target.source, session: target.session,
        record: await readTurn(target.server, target.pane), background: 0, held, ready: true } : undefined,
      holding: () => false,
      delivery: () => ({ state: "unknown" }),
      send: async (_, text, _id, typing) => {
        await typing();
        received.push(text);
        await event("UserPromptSubmit");
        return { delivered: true };
      },
    });
    const enqueue = () => turns.enqueue(target, "follow-up", "Check the result");
    if (timing === "before close") {
      await enqueue();
      await turns.tick();
    } else {
      vi.mocked(validateTarget).mockImplementationOnce(async () => {
        await enqueue();
        return { ...pane };
      });
    }
    const close = () => closeFinishedWorker({ target, dispatch, turn: value.returned!.turn }, undefined, turns);
    expect(await close()).toEqual({ ok: true, closed: false });
    expect(closePane).not.toHaveBeenCalled();
    expect(turns.list(target)[0].state).toBe("queued");
    expect(received).toEqual([]);
    held = false;
    await turns.tick();
    expect(turns.list(target)[0].state).toBe("delivered");
    expect(received).toEqual(["Check the result"]);
    expect(await close()).toHaveProperty("closed", false);
    expect(closePane).not.toHaveBeenCalled();
  });
  it("queues structured PRs to the integrator once and retains uncertain forwarding", async () => {
    const value = receipt(); observe(value, { state: "done", completed: true, reply: "Checks passed", prs }, Date.now()); await save(value);
    await writeFile(path.join(root, "integrator.json"), JSON.stringify({ target: { ...target, pane: "integrator" } }));
    const returns = new DispatchReturns({ peers: async () => [] });
    await returns.forwardPrs(); await new DispatchReturns({ peers: async () => [] }).forwardPrs();
    expect(vi.mocked(handOff).mock.calls.filter(([input]) => !(input as Json).status)).toHaveLength(1);
    expect(vi.mocked(handOff).mock.calls[0][0]).toMatchObject({ deliveryId: expect.stringMatching(/^pr-/), text: expect.stringContaining('"prs":') });
    expect((await dispatchStatus())[0].returned!.integratorDelivery).toHaveProperty("state", "queued");
    value.returned!.at = new Date(Date.now() + 1000).toISOString(); await save(value);
    vi.mocked(handOff).mockResolvedValue({ ok: false, delivered: false, deliveryUncertain: true, target });
    await returns.forwardPrs(); await returns.forwardPrs(); expect(vi.mocked(handOff).mock.calls.filter(([input]) => !(input as Json).status)).toHaveLength(2);
    expect((await dispatchStatus())[0].returned!.integratorDelivery).toHaveProperty("state", "uncertain");
  });
  it("retries a failed close through the persisted pending marker after restart", async () => {
    const value = receipt(); observe(value, { state: "done", completed: true, reply: "Checks passed" }, Date.now()); await save(value);
    const broken = new DispatchReturns({ peers: async () => [], close: async () => { throw new Error("peer offline"); } });
    await broken.take(); expect((await dispatchStatus())[0]).toHaveProperty("closePending");
    const restarted = new DispatchReturns({ peers: async () => [], close: async () => ({ closed: true }) });
    await restarted.cleanup(); expect((await dispatchStatus())[0]).toHaveProperty("closedAt");
  });
  // Review of #283: the close recheck must not close a turn that left work
  // behind, nor one whose checkout git could not read in time.
  it.each([["uncommitted work", 3], ["an unreadable checkout", "unknown"]] as const)("keeps a done worker's pane open over %s", async (_name, files) => {
    pane.cwd = "/work/phren-wt";
    const value = receipt(); observe(value, (await workerStates({ targets: [target] })).workers[0], Date.now()); await save(value);
    expect(value.returned).toMatchObject({ state: "done" });
    expect(recentUncommitted).toHaveBeenCalledWith("/work/phren-wt");
    vi.mocked(recentUncommitted).mockResolvedValue(files);
    expect(await closeFinishedWorker({ target, dispatch, turn: value.returned!.turn })).toEqual({ ok: true, closed: false });
    expect(closePane).not.toHaveBeenCalled();
    // Read clean, the same turn closes.
    vi.mocked(recentUncommitted).mockResolvedValue(0);
    expect(await closeFinishedWorker({ target, dispatch, turn: value.returned!.turn })).toEqual({ ok: true, closed: true });
  });
  async function pushedClone() {
    const paths = dispatchClonePaths(dispatch);
    await mkdir(paths.cloneDir, { recursive: true });
    await git(paths.cloneDir, "init", "-q", "-b", "main");
    const file = path.join(paths.cloneDir, "work.txt");
    await writeFile(file, "original\n");
    await git(paths.cloneDir, "add", "work.txt");
    await git(paths.cloneDir, "-c", "user.name=Sample", "-c", "user.email=sample@example.com", "commit", "-qm", "start");
    await git(paths.cloneDir, "update-ref", "refs/remotes/origin/main", "HEAD");
    return { paths, file };
  }
  it.each(["tracked edit", "ignored nested repository"])("keeps a keyed clone after a cached clean return, through acknowledgment and later cleanup: %s", async change => {
    const { paths, file } = await pushedClone();
    await writeFile(paths.agentTokenFile, "token\n");
    pane.cwd = paths.cloneDir;
    const actual = await vi.importActual<typeof import("./worker-unfinished.js")>("./worker-unfinished.js");
    vi.mocked(recentUncommitted).mockImplementation(actual.recentUncommitted);
    const value: Receipt = { ...receipt(), ...paths, computer: "local", idempotencyKey: "gitboy:host:finished",
      submittedAt: new Date().toISOString() };
    const observeWorker = async () => (await workerStates({ targets: [{ ...target, dispatch }] })).workers[0];
    observe(value, await observeWorker(), Date.now());
    expect(value.returned).toMatchObject({ state: "done", read: false });
    expect(vi.mocked(recentUncommitted).mock.lastCall?.[0]).toBe(paths.cloneDir);
    await save(value);
    let work = file;
    if (change === "tracked edit") {
      await writeFile(file, "owner edit\n");
      expect(await actual.uncommittedFiles(paths.cloneDir)).toBe(1);
    } else {
      await mkdir(path.join(paths.cloneDir, ".git", "info"), { recursive: true });
      await writeFile(path.join(paths.cloneDir, ".git", "info", "exclude"), "node_modules/\n");
      const lib = path.join(paths.cloneDir, "node_modules", "lib");
      await mkdir(lib, { recursive: true });
      await git(lib, "init", "-q", "-b", "main");
      work = path.join(lib, "work.txt");
      await writeFile(work, "owner edit\n");
      await git(lib, "add", "work.txt");
      await git(lib, "-c", "user.name=Sample", "-c", "user.email=sample@example.com", "commit", "-qm", "private");
      expect(await git(paths.cloneDir, "status", "--porcelain")).toBe("");
    }
    expect((await observeWorker()).unfinished).toBeUndefined();
    const returns = new DispatchReturns({ peers: async () => [], isLocal: () => true,
      close: current => closeFinishedWorker({ target, dispatch, turn: current.closePending!.turn }) });
    setWorkerProcessScan(async () => ({ ok: true }));
    try {
      expect(await returns.acknowledgeOne(dispatch, value.returned!.at)).toMatchObject({ acknowledged: true });
      expect(closePane).toHaveBeenCalledExactlyOnceWith(target.server, target.pane);
      await expect(stat(paths.agentTokenFile)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(work, "utf8")).toBe("owner edit\n");
      await returns.cleanup();
      expect(await readFile(work, "utf8")).toBe("owner edit\n");
      if (change === "ignored nested repository") expect(await git(path.dirname(work), "show", "HEAD:work.txt")).toBe("owner edit\n");
    } finally { setWorkerProcessScan(undefined); }
  });
  it.each(["live process", "bound pane", "late edit", "inspection failure"])("restores a retired clone on %s", async reason => {
    const { paths, file } = await pushedClone();
    const recovery = path.join(path.dirname(paths.cloneDir), `.${dispatch}.recovery`);
    if (reason === "live process") vi.mocked(safety.liveProcessCwds).mockResolvedValue([{ pid: process.pid + 1, cwd: recovery }]);
    if (reason === "bound pane") vi.mocked(paneRoutes.allPaneSessions).mockResolvedValue([{ pane: "p2", title: "shell", cwd: paths.cloneDir }]);
    if (reason === "inspection failure") vi.mocked(paneRoutes.allPaneSessions).mockRejectedValue(new Error("unavailable"));
    const inspect = safety.checkoutsInside;
    const scan = vi.spyOn(safety, "checkoutsInside").mockImplementationOnce(async (...args) => {
      const result = await inspect(...args);
      if (reason === "late edit") await writeFile(path.join(args[0], "work.txt"), "late edit\n");
      return result;
    });
    try {
      await removeDispatchClone(paths);
      expect(await readFile(file, "utf8")).toBe(reason === "late edit" ? "late edit\n" : "original\n");
    } finally { scan.mockRestore(); }
  });

  it.each(["original", "recovery"])("removes the token from the %s folder even when recovery is locked", async state => {
    const paths = dispatchClonePaths(dispatch);
    const recovery = path.join(path.dirname(paths.cloneDir), `.${dispatch}.recovery`);
    const dir = state === "original" ? paths.cloneDir : recovery;
    await mkdir(path.join(dir, ".git"), { recursive: true });
    const token = path.join(dir, ".git", "phren-agent-token");
    await writeFile(token, "token\n");
    await writeFile(`${recovery}.lock`, `${process.pid}\n${Date.now()}\n0`);
    await removeDispatchClone(paths);
    await expect(stat(token)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(dir)).isDirectory()).toBe(true);
  });

  it.each([true, false])("resumes partial deletion only for the inspected directory (same identity %s)", async same => {
    const paths = dispatchClonePaths(dispatch);
    const deleting = path.join(path.dirname(paths.cloneDir), `.${dispatch}.deleting`);
    await mkdir(paths.cloneDir, { recursive: true });
    await git(paths.cloneDir, "init", "-q");
    const { dev, ino } = await stat(paths.cloneDir);
    await atomicInPrivateDir(`${deleting}.json`, { dev, ino });
    if (same) await rename(paths.cloneDir, deleting);
    else await mkdir(deleting);
    await rm(path.join(deleting, ".git"), { recursive: true, force: true });
    await writeFile(path.join(deleting, "file"), "contents");
    await removeDispatchClone(paths);
    if (same) await expect(stat(deleting)).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(path.join(deleting, "file"), "utf8")).toBe("contents");
  });

  it("inspects a hidden sibling and keeps both folders if the original path is reused", async () => {
    const paths = dispatchClonePaths(dispatch);
    const recovery = path.join(path.dirname(paths.cloneDir), `.${dispatch}.recovery`);
    await mkdir(paths.cloneDir, { recursive: true });
    await git(paths.cloneDir, "init", "-q");
    await writeFile(path.join(paths.cloneDir, "draft"), "original");
    const inspect = safety.checkoutsInside;
    const scan = vi.spyOn(safety, "checkoutsInside").mockImplementationOnce(async (...args) => {
      await mkdir(paths.cloneDir);
      await writeFile(path.join(paths.cloneDir, "draft"), "replacement");
      return inspect(...args);
    });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await removeDispatchClone(paths);
      const actual = await realpath(recovery);
      expect(scan.mock.calls[0]?.[0]).toBe(actual);
      expect(warn).toHaveBeenCalledWith("dispatch", expect.stringContaining(actual));
      await removeDispatchClone(paths);
      expect(await readFile(path.join(recovery, "draft"), "utf8")).toBe("original");
      expect(await readFile(path.join(paths.cloneDir, "draft"), "utf8")).toBe("replacement");
    } finally { scan.mockRestore(); warn.mockRestore(); }
  });
  it.each(["clean", "dirty", "unreadable"])("resumes a %s clone left between rename and inspection", async state => {
    const paths = dispatchClonePaths(dispatch);
    const recovery = path.join(path.dirname(paths.cloneDir), `.${dispatch}.recovery`);
    await mkdir(paths.cloneDir, { recursive: true });
    await git(paths.cloneDir, "init", "-q");
    if (state === "dirty") await writeFile(path.join(paths.cloneDir, "draft"), "keep");
    if (state === "unreadable") await writeFile(path.join(paths.cloneDir, ".git", "config"), "[broken");
    await rename(paths.cloneDir, recovery);
    await removeDispatchClone(paths);
    await expect(stat(recovery)).rejects.toMatchObject({ code: "ENOENT" });
    if (state === "clean") await expect(stat(paths.cloneDir)).rejects.toMatchObject({ code: "ENOENT" });
    else if (state === "dirty") expect(await readFile(path.join(paths.cloneDir, "draft"), "utf8")).toBe("keep");
    else expect(await readFile(path.join(paths.cloneDir, ".git", "config"), "utf8")).toBe("[broken");
  });
  it("removes the clone and token on the Hook that launched the worker", async () => {
    const value = receipt(); observe(value, (await workerStates({ targets: [target] })).workers[0], Date.now()); await save(value);
    const paths = dispatchClonePaths(dispatch);
    await mkdir(paths.cloneDir, { recursive: true });
    await git(paths.cloneDir, "init", "-q");
    await writeFile(paths.gitConfigFile, "managed config\n");
    await writeFile(paths.agentTokenFile, "token\n");
    expect(await closeFinishedWorker({ target, dispatch, turn: value.returned!.turn })).toEqual({ ok: true, closed: true });
    expect(await stat(paths.cloneDir).catch(() => undefined)).toBeUndefined();
    expect(await stat(paths.gitConfigFile).catch(() => undefined)).toBeUndefined();
    expect(await stat(paths.agentTokenFile).catch(() => undefined)).toBeUndefined();
  });
  it("keeps a worker's pane open while its finished turn waits on CI", async () => {
    const turn = (event: string, reply?: string) => noteTurn(target.server, target.pane,
      { event, terminal: String(pane.terminal_id), source: target.source, session: target.session, dispatch, ...(reply ? { reply } : {}) });
    await turn("UserPromptSubmit"); await turn("Stop", "PR #940 is up. Waiting on CI for #940.");
    const seen = (await workerStates({ targets: [target] })).workers[0];
    expect(seen).toMatchObject({ state: "done", completed: true, waiting: "Waiting on CI for #940." });
    const value = receipt(); observe(value, seen, Date.now());
    expect(value.returned).toMatchObject({ state: "waiting", waitingOn: "ci", waitingFor: "Waiting on CI for #940." });
    expect(await closeFinishedWorker({ target, dispatch, turn: value.returned!.turn })).toEqual({ ok: true, closed: false });
    expect(closePane).not.toHaveBeenCalled();
  });
  it("refuses to close a different completed turn", async () => {
    const wrong = createHash("sha256").update("wrong turn").digest("hex").slice(0, 16);
    expect(await closeFinishedWorker({ target, dispatch, turn: wrong })).toHaveProperty("closed", false); expect(closePane).not.toHaveBeenCalled();
  });
});

describe("remote Codex pane lifecycle", () => {
  const codex = { ...target, source: "codex" as const };
  const origin = { server: target.server, workspace: target.workspace, tab: target.tab, pane: target.pane };
  const peer = { name: "Desk", server: "default" } as never;
  beforeEach(async () => {
    pane.agent = "codex";
    pane.agent_status = "working";
    await rm(turnPath(target.server, target.pane));
    await noteTurn(target.server, target.pane, { event: "UserPromptSubmit", terminal: "term1", source: "codex", session: target.session, dispatch });
    readScreen.mockResolvedValue("› Ask Codex to do anything");
    vi.mocked(readFinalTurn).mockResolvedValue({ completed: true, completedAt: Date.now() + 1,
      lastAssistant: "Close requested successfully. The pane will close when this turn ends." });
  });
  it("approves a recovered Codex completion only while the original prompt is current", async () => {
    const table = vi.spyOn(processes, "processTable").mockResolvedValue(new Map([[42, { parent: 1, command: "codex", start: "before" }]]));
    const foreground = vi.spyOn(terminalProvider(), "processes").mockResolvedValue({ foregroundPids: [42] });
    // The sample conversation has no rollout file to look for children in.
    const children = vi.spyOn(transcripts, "childAgentTree").mockResolvedValue([]);
    try {
      const row = await freshHousekeepingSession(target.server, target.pane);
      expect(row?.status).toBe("done");
      expect(paneCloseAction(row!, []).allowed).toBe(true);
      expect(await row!.guard!.verifyTurn()).toBe(true);
      await noteTurn(target.server, target.pane, { event: "UserPromptSubmit", terminal: "term1", source: "codex", session: target.session, dispatch });
      expect(await row!.guard!.verifyTurn()).toBe(false);
    } finally { table.mockRestore(); foreground.mockRestore(); children.mockRestore(); }
  });
  it("closes a recovered task_complete over the peer link after delivery, preserving the unread return", async () => {
    await save({ ...receipt(), harness: "codex", target: codex, origin: { ...origin, agent: "claude", terminal: "lead" } });
    const returns = new DispatchReturns({ peers: async () => [peer], forward: async () => ({ delivered: true }),
      request: async (_, route, data) => route === "/v1/dispatch/workers" ? workerStates(data) : closeFinishedWorker(data) });
    await returns.poll(); await returns.cleanup();
    expect(closePane).not.toHaveBeenCalled();
    await returns.notify(); await returns.cleanup();
    expect(closePane).toHaveBeenCalledExactlyOnceWith(target.server, target.pane);
    expect(await returns.take()).toMatchObject([{ state: "done", id: dispatch }]);
  });
  it("binds close-self to one Codex prompt even without full Herdr variables", async () => {
    vi.mocked(recentServers).mockResolvedValue([{ session: target.server }]);
    await expect(closeOwnPane({ thread: codex.session, pane: "other" })).rejects.toThrow(/unique pane/);
    expect(await closeOwnPane({ origin, thread: dispatch })).toMatchObject({ closed: false, reason: expect.stringContaining("left open") });
    expect(await closeOwnPane({ thread: codex.session, pane: codex.pane })).toMatchObject({ pending: true, dispatch });
    const read = async () => (await workerStates({ targets: [{ ...codex, dispatch }] })).workers[0];
    const seen = await read();
    expect(seen.closeSelf).toBe(true);
    const value = { ...receipt(), harness: "codex" as const, target: codex, closeOnFinish: false };
    observe(value, seen, Date.now());
    await save(value);
    await noteTurn(target.server, target.pane, { event: "UserPromptSubmit", terminal: "term1", source: "codex", session: target.session, dispatch });
    expect((await read()).closeSelf).toBeUndefined();
    vi.mocked(readFinalTurn).mockResolvedValue({ completed: true, completedAt: Date.now() + 1000, lastAssistant: seen.reply });
    const close = vi.fn((current: Receipt) => closeFinishedWorker({ target: codex, dispatch, turn: current.closePending!.turn }));
    await new DispatchReturns({ peers: async () => [peer], close }).take();
    expect(close).toHaveBeenCalledOnce();
    expect(closePane).not.toHaveBeenCalled();
  });
  it("requires the target Hook's recorded dispatch and exact conversation for cancellation", async () => {
    const { closeRemoteDispatch } = await import("./worker-close.js");
    const input = { cancel: true, dispatch, target: codex };
    await expect(closeRemoteDispatch(input)).rejects.toThrow(/does not own/);
    await mkdir(path.join(root, "briefs", dispatch), { recursive: true });
    await recordBriefArrival(dispatch, "UserPromptSubmit", codex);
    await expect(closeRemoteDispatch({ ...input, target: { ...codex, session: dispatch } })).rejects.toThrow(/does not own/);
    expect(closePane).not.toHaveBeenCalled();
    expect(await closeRemoteDispatch(input)).toMatchObject({ closed: true });
    expect(closePane).toHaveBeenCalledExactlyOnceWith(target.server, target.pane);
  });
  it("routes explicit close to the receipt's peer without touching a same-address local pane", async () => {
    const { cancelDispatch } = await import("./worker-close.js");
    const peers = await import("./peers.js");
    const list = vi.spyOn(peers, "hookPeers").mockResolvedValue([peer]);
    const send = vi.spyOn(peers, "peerRequest").mockResolvedValue({ ok: true, closed: true });
    try {
      await save({ ...receipt(), harness: "codex", target: codex });
      expect(await cancelDispatch({ dispatch })).toMatchObject({ closed: true });
      expect(send).toHaveBeenCalledWith(peer, "/v1/dispatch/close", { dispatch, target: codex, cancel: true });
      expect(closePane).not.toHaveBeenCalled();
      expect((await dispatchStatus())[0].closedAt).toBeTruthy();
    } finally { list.mockRestore(); send.mockRestore(); }
  });
});
