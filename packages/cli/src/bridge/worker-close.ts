import { codexServers } from "./codex-servers.js";
import { createHash } from "node:crypto";
import { lstat, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { atomicInPrivateDir, BridgeError, bridgeRoot, id, object, sessionId, objects, provider, type Json, type Target, type StartingTarget, targetSchema, startingTargetSchema } from "./protocol.js";
import { validateTarget, paneIdentity, paneChatState, paneStartingToken, clearStartingToken, clearStartingTokenByToken } from "./herdr.js";
import { terminalProvider } from "./terminal.js";
import { claudeComposerEmpty } from "./claude-suggestion.js";
import { hookPeers, peerRequest } from "./peers.js";
import { namedPeer } from "./peer-names.js";
import { isLocalComputer, peerFingerprint } from "./dispatch-hosts.js";
import { briefArrival, briefId } from "./launch-brief.js";
import { paneTurn, workerStates, workerTurnKey, type WorkerObservation } from "./dispatch-returns.js";
import type { TurnRecord } from "./turn-records.js";
import type { TurnQueue } from "./turn-queue.js";
import type { HandOffQueue } from "./hand-off-queue.js";
import { dispatchReceipt, dispatchStatus, originPaneSchema, reconcileIdempotencyKey, scanStartingToken, settleCancelledReservation, startingTargetFromPane, updateReceipt, type Receipt } from "./dispatch.js";
import { idempotencyKeySchema, withIdempotencyKeyLock, type IdempotencyRecord } from "./dispatch-idempotency.js";
import { dispatchClonePaths, removeDispatchClone, removeDispatchSecrets, type DispatchClonePaths } from "./dispatch-clone.js";
import { launchInProgress, removeWorkerFile, terminateWorker, workerAlive, workerPid } from "./worker-identity.js";
type ClosedTarget = Target | StartingTarget;
const closedTargetSchema = z.union([targetSchema, startingTargetSchema]);
const file = (target: ClosedTarget) => path.join(bridgeRoot(), "closed-workers", `${createHash("sha256").update(JSON.stringify([target.server, target.workspace, target.tab, target.pane, target.source, "session" in target ? target.session : target.startingToken])).digest("hex")}.json`);
export async function markWorkerClosed(target: ClosedTarget, terminal: string): Promise<void> {
  await atomicInPrivateDir(file(target), { target, terminal, at: new Date().toISOString() });
}
export async function intentionallyClosed(target: ClosedTarget): Promise<boolean> {
  try { const info = await lstat(file(target)); if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return false; const row = JSON.parse(await readFile(file(target), "utf8")); return closedTargetSchema.safeParse(row.target).success; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return false; }
}
export async function markPaneClosed(server: string, pane: Json): Promise<void> {
  const chat = await paneChatState(server, pane);
  const target = closedTargetSchema.safeParse({ server, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id, source: pane.agent,
    ...(chat.sessionId ? { session: chat.sessionId } : { starting: true, startingToken: chat.startingToken }) });
  if (target.success) await markWorkerClosed(target.data, String(pane.terminal_id));
  // A dispatch may still hold the launch token before its first identity poll.
  const starting = startingTargetSchema.safeParse({ server, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id,
    source: pane.agent, starting: true, startingToken: chat.startingToken });
  if (starting.success) await markWorkerClosed(starting.data, String(pane.terminal_id));
}

/** Whether this pane still runs the session (or starting binding) the dispatch recorded. */
export type PaneBinding = "match" | "different" | "unknown";

/** The exact recorded binding: the session id, or a starting target's starting token. */
export function paneBinding(target: Target | StartingTarget, pane: Json | undefined, chat: Json): PaneBinding {
  if (!pane || pane.agent !== target.source) return "different";
  const paneSession = typeof pane.sessionId === "string" ? pane.sessionId : typeof pane.session_id === "string" ? pane.session_id : undefined;
  if ("session" in target) {
    const actual = paneSession ?? (typeof chat.sessionId === "string" ? chat.sessionId : undefined);
    if (!actual) return "unknown";
    return actual === target.session ? "match" : "different";
  }
  const token = typeof pane.startingToken === "string" ? pane.startingToken
    : typeof chat.startingToken === "string" ? chat.startingToken : undefined;
  if (!token) return "unknown";
  return token === target.startingToken ? "match" : "different";
}

export function paneRunsTarget(target: Target | StartingTarget, pane: Json | undefined, chat: Json): boolean {
  return paneBinding(target, pane, chat) === "match";
}

async function retainCancelled(dispatchId: string, duringPlacement: boolean, paths: { cloneDir?: string; gitConfigFile?: string; agentTokenFile?: string }): Promise<void> {
  await finalizeCancelled(dispatchId, duringPlacement);
  await removeDispatchSecrets(paths);
  await updateReceipt(dispatchId, value => {
    const ended = value.endedAt ?? value.closedAt ?? new Date().toISOString();
    if (!value.endedAt) value.endedAt = ended;
    if (!value.retainedUntil) value.retainedUntil = new Date(Date.parse(ended) + 7 * 24 * 60 * 60_000).toISOString();
    return true;
  }).catch(() => undefined);
}

async function finalizeCancelled(dispatchId: string, duringPlacement = false): Promise<boolean> {
  const at = new Date().toISOString();
  let cancelled = false;
  await updateReceipt(dispatchId, value => {
    if (value.closedAt) return false;
    value.closedAt = at;
    value.state = "failed";
    value.error = "cancelled";
    value.returned = { state: "failed", at, error: "cancelled", read: false };
    cancelled = true;
    return true;
  }, { duringPlacement });
  return cancelled;
}

/**
 * Cancel a running dispatch by id or idempotency key. The intent is recorded
 * first; the pane is closed only while it still runs the recorded session, and
 * the terminal `cancelled` return is written only after the pane is confirmed
 * gone. A close that cannot be confirmed leaves the intent for a later retry.
 */
export async function cancelDispatch(input: unknown): Promise<Json> {
  const data = z.union([
    z.object({ dispatch: z.string().uuid() }).strict(),
    z.object({ idempotencyKey: idempotencyKeySchema }).strict(),
  ]).parse(input);
  let dispatchId: string | undefined;
  let record: Awaited<ReturnType<typeof reconcileIdempotencyKey>> = undefined;
  let placement = false;
  let receipt: Receipt | undefined;
  const mark = (value: Receipt, at: string) => {
    placement = value.state === "launching" || value.state === "sending";
    if (value.cancelRequestedAt) return false;
    value.cancelRequestedAt = at;
    return true;
  };
  if ("dispatch" in data) {
    dispatchId = data.dispatch;
    receipt = await updateReceipt(dispatchId, value => mark(value, new Date().toISOString()), { duringPlacement: true });
  } else {
    // The key lock serializes this marker with first-receipt creation.
    await withIdempotencyKeyLock(data.idempotencyKey, async (current, save) => {
      record = current;
      dispatchId = current?.dispatchId;
      if (!dispatchId) return;
      const at = new Date().toISOString();
      const updated = await updateReceipt(dispatchId, value => mark(value, at), { duringPlacement: true });
      if (updated) receipt = updated;
      else if (current && !current.cancelRequestedAt) { current.cancelRequestedAt = at; await save(current); }
    });
  }
  // An unknown key names no dispatch; a known one whose receipt is gone still
  // answers with the id it named.
  if (!dispatchId) return { ok: true, closed: false };
  if (!receipt) {
    // Assigned inside the lock callback, so read it through its declared type.
    const reserved = record as IdempotencyRecord | undefined;
    if (reserved && (reserved.phase === "reserved" || reserved.phase === "launching")) {
      if (await launchInProgress(reserved.dispatchId)) return { ok: true, dispatch: dispatchId, closed: false, pending: true };
      await settleCancelledReservation(reserved);
      return { ok: true, dispatch: dispatchId, closed: false };
    }
    return { ok: true, dispatch: dispatchId, closed: false };
  }
  if (receipt.closedAt) return { ok: true, dispatch: dispatchId, closed: false };
  // The launcher sees cancelRequestedAt and closes the pane it just created;
  // this call reports the intent as pending.
  if (placement) return { ok: true, dispatch: dispatchId, closed: false, pending: true };
  return closeVerifiedWorker(receipt);
}

/** Close the recorded pane only after the worker is gone and the pane is just its shell. */
async function closeIdlePane(server: string, target: Target | StartingTarget): Promise<void> {
  try {
    const snapshot = await terminalProvider().snapshot(server);
    const pane = objects(snapshot.panes).find(p => p.pane_id === target.pane && p.tab_id === target.tab && p.workspace_id === target.workspace);
    if (!pane || typeof pane.pane_id !== "string") return;
    const info = await terminalProvider().processes(server, pane.pane_id).catch(() => undefined);
    // A replacement session in this pane is running something other than the
    // shell; never close it. Only a bare shell prompt is safe to close.
    if (!info || info.shellPid === undefined || info.foregroundPids.length === 0) return;
    if (!info.foregroundPids.every(pid => pid === info.shellPid)) return;
    await terminalProvider().closePane(server, pane.pane_id).catch(() => undefined);
  } catch { /* leave the pane */ }
}

/** A keyed worker is closed by its durable process identity, never by a pane's inherited token. */
async function closeKeyedWorker(receipt: Receipt, duringPlacement: boolean, cleanupPaths: Partial<DispatchClonePaths>): Promise<Json> {
  const dispatchId = receipt.id;
  const finalize = async (closed: boolean): Promise<Json> => {
    await retainCancelled(dispatchId, duringPlacement, cleanupPaths);
    await removeWorkerFile(dispatchId);
    clearStartingTokenByToken(receipt.startingToken ?? "");
    return { ok: true, dispatch: dispatchId, closed, ...(closed ? {} : { gone: true }) };
  };
  const alive = await workerAlive(dispatchId, receipt.workerFile, receipt.submittedAt);
  if (alive === "unknown") return { ok: true, dispatch: dispatchId, closed: false, pending: true };
  const closePaneIfIdle = async () => {
    const server = receipt.launchServer ?? receipt.target?.server;
    if (server && receipt.target) await closeIdlePane(server, receipt.target);
  };
  if (alive === "gone") { await closePaneIfIdle(); return finalize(false); }
  const worker = await workerPid(dispatchId, receipt.workerFile);
  if (!worker) return { ok: true, dispatch: dispatchId, closed: false, pending: true };
  // Terminate through the recorded process identity first; never signal or
  // close based on a PID match alone.
  await terminateWorker(worker.pid, worker.start);
  if (await workerAlive(dispatchId, receipt.workerFile, receipt.submittedAt) !== "gone") {
    return { ok: true, dispatch: dispatchId, closed: false, pending: true };
  }
  await closePaneIfIdle();
  return finalize(true);
}

/** A peer may explicitly close only the conversation recorded on arrival
 * for this dispatch. Never accept a peer-supplied local receipt or file path. */
export async function closeRemoteDispatch(input: unknown): Promise<Json> {
  const { dispatch, target } = z.object({ cancel: z.literal(true), dispatch: z.string().uuid(), target: targetSchema }).strict().parse(input);
  if (await dispatchReceipt(dispatch)) throw new BridgeError(403, "Only the local dispatcher can cancel its own receipt.");
  const arrival = await briefArrival(dispatch);
  const bound = arrival?.accepted?.target ?? arrival?.started?.target;
  if (!bound || bound.server !== target.server || bound.workspace !== target.workspace || bound.tab !== target.tab
    || bound.pane !== target.pane || bound.source !== target.source || bound.session !== target.session) throw new BridgeError(409, "This dispatch does not own that conversation.");
  const { snapshot, findPane } = await import("./herdr.js");
  if (await stopDetached(dispatch, target.session)) return { ok: true, closed: true };
  if (!findPane(await snapshot(target.server), target)) return { ok: true, closed: false, gone: true };
  const pane = await validateTarget(target, false, true);
  await closeBoundPane(target, pane);
  const remaining = findPane(await snapshot(target.server), target);
  if (remaining?.terminal_id === pane.terminal_id) {
    await rm(file(target), { force: true });
    return { ok: true, closed: false, pending: true };
  }
  clearStartingToken(target.server, pane);
  return { ok: true, closed: true };
}

async function cancelOnPeer(receipt: Receipt, duringPlacement: boolean): Promise<Json> {
  const move = receipt.moves?.slice().reverse().find(row => row.to.computer);
  const peer = namedPeer(await hookPeers(), receipt.computer);
  if (!peer || (move && (move.computerFingerprint !== peerFingerprint(peer) || peer.server !== receipt.target?.server)))
    throw new BridgeError(503, "The worker's verified computer is unavailable.");
  const target = receipt.target;
  if (!target || !("session" in target)) return { ok: true, dispatch: receipt.id, closed: false, pending: true };
  const answer = await peerRequest(peer, "/v1/dispatch/close", { dispatch: move?.id ?? receipt.id, target, cancel: true });
  if (answer.closed === true || answer.gone === true) {
    if (receipt.returned && ["done", "waiting", "needs-you"].includes(receipt.returned.state)) await updateReceipt(receipt.id, current => {
      if (current.returned?.at !== receipt.returned?.at) return false;
      current.closedAt = new Date().toISOString();
      delete current.closePending;
      return true;
    }, { duringPlacement });
    else await finalizeCancelled(receipt.id, duringPlacement);
  }
  return { ...answer, dispatch: receipt.id };
}

/** The one close path: exact binding, confirmed snapshot, terminal return only after it is gone. */
export async function closeVerifiedWorker(receipt: Receipt): Promise<Json> {
  const dispatchId = receipt.id;
  const duringPlacement = receipt.state === "launching" || receipt.state === "sending";
  const cleanupPaths = receipt.idempotencyKey
    ? dispatchClonePaths(receipt.id)
    : { cloneDir: receipt.cloneDir, gitConfigFile: receipt.gitConfigFile, agentTokenFile: receipt.agentTokenFile };
  if (receipt.idempotencyKey) return closeKeyedWorker(receipt, duringPlacement, cleanupPaths);
  const localId = receipt.computerId ? (await readFile(path.join(bridgeRoot(), "computer-id"), "utf8").catch(() => "")).trim() : undefined;
  if (receipt.computerId && localId ? localId !== receipt.computerId : !isLocalComputer(receipt.computer)) return cancelOnPeer(receipt, duringPlacement);
  let target = receipt.target;
  if (await stopDetached(dispatchId, target && "session" in target ? target.session : undefined)) {
    await retainCancelled(dispatchId, duringPlacement, cleanupPaths);
    return { ok: true, dispatch: dispatchId, closed: true };
  }
  if (!target) {
    // A launch whose reply was lost may still have started its worker: take
    // the binding from the worker's own arrival record when there is one.
    const arrival = await briefArrival(dispatchId).catch(() => undefined);
    target = arrival?.accepted?.target ?? arrival?.started?.target;
    if (target) {
      receipt.target = target;
      receipt.launchOutcome = "started";
      await updateReceipt(dispatchId, value => {
        if (!value.target) value.target = target;
        value.launchOutcome = "started";
        return true;
      }, { duringPlacement: true }).catch(() => undefined);
    }
  }
  if (!target && receipt.launchOutcome === "not-started") {
    // The launch request was never sent (or was refused before creating
    // anything): no worker can be running, so finalize without a scan.
    await retainCancelled(dispatchId, duringPlacement, cleanupPaths);
    clearStartingTokenByToken(receipt.startingToken ?? "");
    return { ok: true, dispatch: dispatchId, closed: false, gone: true };
  }
  if (!target) {
    // The launch's own starting token is the proof: a successful snapshot
    // with no pane carrying it, and no recovered session, means no worker.
    const scan = await scanStartingToken(receipt);
    if (scan.ok && scan.pane) {
      const adopted = startingTargetFromPane(receipt, scan.pane);
      if (adopted) {
        target = adopted;
        receipt.target = adopted;
        receipt.launchOutcome = "started";
        await updateReceipt(dispatchId, value => {
          if (!value.target) value.target = adopted;
          value.launchOutcome = "started";
          return true;
        }, { duringPlacement: true }).catch(() => undefined);
      }
    } else if (scan.ok && !duringPlacement) {
      await retainCancelled(dispatchId, duringPlacement, cleanupPaths);
      clearStartingTokenByToken(receipt.startingToken ?? "");
      return { ok: true, dispatch: dispatchId, closed: false, gone: true };
    }
  }
  if (!target) return { ok: true, dispatch: dispatchId, closed: false, pending: true };
  const { snapshot, findPane } = await import("./herdr.js");
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, attempt === 1 ? 100 : 300));
    let before: Json;
    try { before = await snapshot(target.server); } catch { return { ok: true, dispatch: dispatchId, closed: false, pending: true }; }
    const pane = findPane(before, target);
    if (!pane) {
      // A successful snapshot with no pane is a vanished worker; a failed
      // snapshot above stays pending instead of claiming success.
      await retainCancelled(dispatchId, duringPlacement, cleanupPaths);
      clearStartingTokenByToken(receipt.startingToken ?? "");
      return { ok: true, dispatch: dispatchId, closed: false, gone: true };
    }
    const paneSession = typeof pane.sessionId === "string" ? pane.sessionId : typeof pane.session_id === "string" ? pane.session_id : undefined;
    const paneToken = typeof pane.startingToken === "string" ? pane.startingToken : paneStartingToken(target.server, pane);
    let chat: Json = {};
    if (!paneSession && !paneToken) {
      try { chat = await paneChatState(target.server, pane, { tokenWhenIdentified: false }); }
      catch { return { ok: true, dispatch: dispatchId, closed: false, pending: true }; }
    }
    const observed = paneToken && typeof pane.startingToken !== "string" ? { ...pane, startingToken: paneToken } : pane;
    const binding = paneBinding(target, observed, chat);
    if (binding === "different") {
      // A replacement session now owns the pane: never close it.
      return { ok: true, dispatch: dispatchId, closed: false };
    }
    if (binding === "unknown") {
      // Missing identity evidence: fail closed and retry later.
      return { ok: true, dispatch: dispatchId, closed: false, pending: true };
    }
    await markPaneClosed(target.server, pane).catch(() => undefined);
    await terminalProvider().closePane(target.server, target.pane).catch(() => undefined);
    let after: Json;
    try { after = await snapshot(target.server); } catch { return { ok: true, dispatch: dispatchId, closed: false, pending: true }; }
    if (!findPane(after, target)) {
      await retainCancelled(dispatchId, duringPlacement, cleanupPaths);
      clearStartingTokenByToken(receipt.startingToken ?? "");
      return { ok: true, dispatch: dispatchId, closed: true };
    }
  }
  // The intent stays recorded; a later close retries it.
  return { ok: true, dispatch: dispatchId, closed: false, pending: true };
}

/** The Hook that launched the worker owns its clone and token: a confirmed close removes both. */
async function releaseClosedFiles(dispatchId: string): Promise<void> {
  const paths = dispatchClonePaths(dispatchId);
  await removeDispatchSecrets(paths);
  await removeDispatchClone(paths);
}

async function closeBoundPane(target: Target, pane: Json): Promise<void> {
  await markWorkerClosed(target, String(pane.terminal_id));
  try { await terminalProvider().closePane(target.server, target.pane); }
  catch (error) {
    // A refused close must not suppress a later genuine disappearance.
    const { snapshot, findPane } = await import("./herdr.js");
    const remaining = await snapshot(target.server).catch(() => undefined);
    if (remaining && findPane(remaining, target)?.terminal_id === pane.terminal_id) await rm(file(target), { force: true });
    throw error;
  }
}

/** Called on the worker's computer after delivery or reading of the done return.
 * Recheck this exact ended turn and skip any new work, background work or inbox. */
export async function closeFinishedWorker(input: unknown, queue?: HandOffQueue, turns?: TurnQueue): Promise<Json> {
  const data = z.object({ target: targetSchema, turn: z.string().regex(/^[a-f0-9]{16}$/), dispatch: z.string().uuid() }).strict().parse(input);
  if (queue) return queue.whenNoPending(data.target, () => closeFinishedWorker(input, undefined, turns));
  const { snapshot, findPane } = await import("./herdr.js");
  if (await intentionallyClosed(data.target) && !findPane(await snapshot(data.target.server), data.target)) return { ok: true, closed: true, replayed: true };
  const pane = await validateTarget(data.target, false, true);
  const canCheck = (row: Json) => ["idle", "done"].includes(String(row.agent_status))
    || (data.target.source === "codex" && row.agent_status === "working");
  if (!canCheck(pane)) return { ok: true, closed: false };
  const seen = (await workerStates({ targets: [{ ...data.target, dispatch: data.dispatch }] })).workers[0];
  const turn = workerTurnKey(seen);
  // A turn still working, one that stopped mid-task, waits on CI or a queue,
  // has background work running, or whose checkout could not be read, keeps its pane.
  if ((seen.state !== "done" && seen.state !== "idle") || !seen.completed || seen.background || seen.error || seen.interrupted || seen.unfinished || seen.waiting || seen.unchecked || turn !== data.turn) return { ok: true, closed: false };
  const close = async () => {
    // One final fresh binding before the terminal mutation.
    const current = await validateTarget(data.target, false, true);
    if (current.terminal_id !== pane.terminal_id || !canCheck(current)) throw new BridgeError(409, "The worker resumed before it could close.");
    // The owner can type after the done observation without submitting a new
    // prompt or changing the Stop record. Check the composer, then the turn in
    // case the owner submitted a prompt during the screen read.
    if (data.target.source === "claude" && !await claudeComposerEmpty(data.target))
      return { ok: true, closed: false };
    const record = await paneTurn(data.target.server, current, data.target.source);
    if (data.target.source === "codex" && seen.stopSeq === undefined && record?.prompt) {
      if (!seen.endedAt || !await recoveredCompletion(data.target, current, record, seen)) return { ok: true, closed: false };
    } else if (current.agent_status === "working") return { ok: true, closed: false };
    else if ((seen.stopSeq !== undefined || record?.prompt) && (!record?.stop || (record.prompt && record.stop.seq <= record.prompt.seq) || record.terminal !== current.terminal_id
      || record.session !== data.target.session || workerTurnKey({ endedAt: record.stop.at, stopSeq: record.stop.seq }) !== data.turn)) return { ok: true, closed: false };
    await closeBoundPane(data.target, current);
    return { ok: true, closed: true };
  };
  const result = await (turns ? turns.whenNoPending(data.target, close) : close());
  if (!result.closed) return result;
  // Clean up files only for the dispatch durably bound to this exact pane and
  // session: a request naming another dispatch must never delete its clone.
  const owner = await updateReceipt(data.dispatch, () => false).catch(() => undefined);
  const bound = owner?.target && owner.target.server === data.target.server && owner.target.pane === data.target.pane
    && owner.target.workspace === data.target.workspace && owner.target.tab === data.target.tab
    // A starting target has no session yet: the binding can't be proven, so no cleanup.
    && "session" in owner.target && owner.target.session === data.target.session;
  if (bound) await releaseClosedFiles(data.dispatch);
  clearStartingToken(data.target.server, pane);
  return { ok: true, closed: true };
}

/** Herdr can still say working after Codex lost its Stop callback. Require
 * fresh task_complete evidence for the same prompt, never screen-only idle. */
async function recoveredCompletion(target: Target, pane: Json, record: TurnRecord, seen: WorkerObservation): Promise<boolean> {
  if (record.session !== target.session || record.terminal !== pane.terminal_id || record.source !== "codex" || !record.prompt
    || (record.stop && record.stop.seq >= record.prompt.seq) || !seen.endedAt) return false;
  const { recoverCodexEnd, codexScreen } = await import("./session-activity.js");
  const { readFinalTurn } = await import("./schedule-watch.js");
  const final = await recoverCodexEnd(record, () => readFinalTurn("codex", target.session), () => codexScreen(target.server, pane));
  if (!final?.completedAt || final.completedAt !== Date.parse(seen.endedAt) || final.error || final.interrupted) return false;
  const latest = await paneTurn(target.server, pane, target.source);
  return latest?.terminal === record.terminal && latest.session === record.session && latest.seq === record.seq && latest.prompt?.at === record.prompt.at;
}

/** A close-self settles only on a finished observation of the anchored prompt. */
function settledForClose(own: TurnRecord, turn: TurnRecord | undefined, seen: WorkerObservation):
  "cancel" | { endedAt: string; stopSeq: number } | undefined {
  if (!own.prompt || !turn?.prompt || turn.terminal !== own.terminal || turn.source !== own.source || turn.session !== own.session
    || turn.prompt.at !== own.prompt.at || (own.source !== "opencode" && turn.prompt.seq !== own.prompt.seq)) return "cancel";
  // OpenCode's synthetic prompt sequence changes at idle; its busy timestamp stays put.
  if (!turn.stop || turn.stop.seq <= turn.prompt.seq || seen.session !== turn.session || seen.endedAt !== turn.stop.at || seen.stopSeq !== turn.stop.seq) return undefined;
  if ((seen.state !== "done" && seen.state !== "idle") || !seen.completed || seen.background || seen.error || seen.unchecked) return undefined;
  return { endedAt: turn.stop.at, stopSeq: turn.stop.seq };
}

/** Injectable timing for the close-self tests: how often a deferred close
 * rechecks its pane, and how long it keeps rechecking before it leaves the
 * pane open. A bare number is the recheck interval; each path keeps its own
 * default (15 s for a dispatched pane, 10 s otherwise). */
export interface CloseSelfTiming { recheckMs?: number; deadlineMs?: number }

// Like the local deferred close, this request expires and belongs to one
// prompt. Its origin owns the receipt, even when this Hook has none.
const selfRequests = new Map<string, TurnRecord>();
export function requestedClose(dispatch: string, turn: TurnRecord): boolean {
  const own = selfRequests.get(dispatch);
  return !!own?.prompt && own.terminal === turn.terminal && own.session === turn.session
    && own.prompt.at === turn.prompt?.at && own.prompt.seq === turn.prompt.seq;
}

async function codexOrigin(thread: string, paneId?: string) {
  const { recentServers, snapshot } = await import("./herdr.js");
  const matches = [];
  for (const row of await recentServers()) {
    const server = String(row.session);
    for (const pane of objects((await snapshot(server)).panes)) {
      if (pane.agent !== "codex" || (paneId && pane.pane_id !== paneId)) continue;
      if (await paneIdentity(server, pane, true) === thread)
        matches.push(originPaneSchema.parse({ server, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id }));
    }
  }
  if (matches.length !== 1) throw new BridgeError(409, "Cannot identify a unique pane for this Codex thread.");
  return matches[0];
}

/** An agent closing the pane it runs in, once its work is committed and reported:
 * the sanctioned form of `herdr pane close`, which an agent's auto mode refuses.
 * Only the caller's own pane (named by its terminal variables) is ever closed,
 * and never on the spot: the reply returns first, and the pane closes only
 * after the turn that called has ended with nothing still running, so the
 * report the agent writes after this reply lands before the close. A dispatched
 * pane also waits for this turn's recorded return; either path stops the
 * moment the pane is gone, replaced, or has taken new work, and leaves the pane
 * open past its bound rather than force the close. */
export async function closeOwnPane(input: unknown, timing: number | CloseSelfTiming = {}, queue?: HandOffQueue, turns?: TurnQueue): Promise<Json> {
  const { recheckMs, deadlineMs } = typeof timing === "number" ? { recheckMs: timing } : timing;
  const data = z.object({ origin: originPaneSchema.optional(), dispatch: briefId.optional(), thread: z.string().uuid().optional(), pane: id.optional() })
    .strict().refine(row => !!(row.origin || row.thread) && (!row.pane || !!row.thread)).parse(input);
  const origin = data.origin ?? await codexOrigin(data.thread!, data.pane);
  const { snapshot, findPane } = await import("./herdr.js");
  const pane = findPane(await snapshot(origin.server), origin);
  if (!pane) return { ok: true, closed: false, reason: "The pane is already gone." };
  const source = provider.safeParse(pane.agent);
  const record = source.success ? await paneTurn(origin.server, pane, source.data) : undefined;
  const session = await paneIdentity(origin.server, pane, true).catch(() => undefined);
  const own = record && record.source === pane.agent && record.terminal === pane.terminal_id && (!session || record.session === session) ? record : undefined;
  const parsed = targetSchema.safeParse({ ...origin, source: pane.agent, session: session ?? own?.session });
  const unanchored = { ok: true, closed: false, reason: "Pane left open: the conversation and its current prompt could not be verified." };
  if (!parsed.success || (data.thread && (pane.agent !== "codex" || parsed.data.session !== data.thread || (data.pane && data.pane !== origin.pane)))) return unanchored;
  const target = parsed.data;
  const terminal = pane.terminal_id;
  const dispatch = data.dispatch ?? own?.dispatch ?? (await dispatchStatus()).find(value => value.target && paneRunsTarget(value.target, pane, { sessionId: target.session })
    && value.target.server === target.server && value.target.workspace === target.workspace && value.target.tab === target.tab && value.target.pane === target.pane)?.id;
  const deadline = Date.now() + (deadlineMs ?? 600_000);
  if (dispatch && z.string().uuid().safeParse(dispatch).success) {
    if (!own?.prompt) return { ok: true, closed: false, pending: true, dispatch, pane: target.pane,
      reason: "The conductor can close this pane after reading its done return. The Hook has no recorded prompt to recheck locally." };
    if (target.source === "codex") {
      selfRequests.set(dispatch, own);
      setTimeout(() => { if (selfRequests.get(dispatch) === own) selfRequests.delete(dispatch); }, deadlineMs ?? 600_000).unref();
      return { ok: true, closed: false, pending: true, dispatch, pane: target.pane,
        reason: "Finish this turn. The dispatching Hook will close this pane after delivery of its done return." };
    }
    // Retry for ten minutes, but never close without this turn's recorded return.
    const timer = setTimeout(() => { void (async () => {
      if (!findPane(await snapshot(target.server), target)) return;
      const current = await validateTarget(target, false, true);
      if (current.terminal_id !== terminal) return;
      const settled = settledForClose(own, await paneTurn(target.server, current, target.source),
        (await workerStates({ targets: [target] })).workers[0]);
      if (settled && settled !== "cancel") {
        const ended = workerTurnKey(settled);
        const returned = (await dispatchReceipt(dispatch))?.returned;
        if (returned?.state === "done" && returned.turn === ended) {
          if ((await closeFinishedWorker({ target, dispatch, turn: ended }, queue, turns)).closed !== true && Date.now() < deadline) timer.refresh();
          return;
        }
      }
      if (settled !== "cancel" && Date.now() < deadline) timer.refresh();
    })().catch(() => undefined); }, recheckMs ?? 15_000);
    timer.unref();
    return { ok: true, closed: false, pending: true, dispatch, pane: target.pane,
      reason: "Close pending on this turn's recorded return; finish this turn. Rechecks every 15 seconds for up to 10 minutes, then leaves the pane open if no return is recorded." };
  }
  if (!own?.prompt) return unanchored;
  // A lead has no dispatcher to close its pane, so recheck under the same queue guard here.
  const timer = setTimeout(() => { void (async () => {
    const seen = (await workerStates({ targets: [target] })).workers[0];
    const close = async () => {
      const current = await validateTarget(target, false, true).catch(() => undefined);
      if (!current || current.terminal_id !== terminal) return { closed: false, cancelled: true };
      const turn = await paneTurn(target.server, current, target.source);
      const settled = settledForClose(own, turn, seen);
      if (settled === "cancel") return { closed: false, cancelled: true };
      const recovered = target.source === "codex" && turn && seen.state === "done" && seen.completed && !seen.error
        && !seen.background && !seen.unchecked && !seen.unfinished && !seen.waiting && !seen.interrupted
        && ["working", "idle", "done"].includes(String(current.agent_status)) && await recoveredCompletion(target, current, turn, seen);
      if (!recovered && (!settled || !["idle", "done"].includes(String(current.agent_status)))) return { closed: false };
      await closeBoundPane(target, current);
      return { closed: true };
    };
    const guarded = () => turns ? turns.whenNoPending(target, close) : close();
    const result = await (queue ? queue.whenNoPending(target, guarded) : guarded());
    if (!result.closed && !("cancelled" in result && result.cancelled) && Date.now() < deadline) timer.refresh();
  })().catch(() => undefined); }, recheckMs ?? 10_000);
  timer.unref();
  return { ok: true, closed: false, pending: true, pane: target.pane,
    reason: "Close pending. Write your final report and end this turn. The Hook rechecks for up to 10 minutes and closes once the turn, background work and queued messages have cleared." };
}

/** An app-server can outlive its TUI or the entire multiplexer. In that
 * case the registry owns the process, never a replacement pane. */
async function stopDetached(dispatch: string, session?: string): Promise<boolean> {
  const entry = codexServers.entries().find(row => row.dispatchId === dispatch);
  if (!entry) return false;
  if (session && entry.threadId !== session) throw new BridgeError(409, "The dispatched server changed conversations.");
  const { snapshot, findPane } = await import("./herdr.js");
  const s = await snapshot(entry.server).catch(() => undefined);
  if (s && findPane(s, { ...entry, source: "codex" })) return false;
  await codexServers.stop(entry);
  return true;
}

export async function stopLocal(input: unknown, overview: () => Promise<Json>): Promise<Json> {
  const data = z.union([z.object({ dispatch: z.string().uuid() }).strict(), z.object({ session: sessionId }).strict()]).parse(input);
  if ("dispatch" in data) {
    if (!await dispatchReceipt(data.dispatch) && await stopDetached(data.dispatch)) return { ...data, closed: true };
    return cancelDispatch(data);
  }
  const rows = objects((await overview()).groups).flatMap(group => objects(group.children))
    .filter(row => row.session === data.session || object(row.target).session === data.session);
  if (rows.length !== 1) throw new BridgeError(409, "Expected one live local session. Refresh live_sessions.");
  const row = rows[0];
  if (row.headless && typeof row.dispatch === "string") {
    if (await stopDetached(row.dispatch, data.session)) return { ...data, closed: true };
    throw new BridgeError(409, "The server changed. Refresh live_sessions.");
  }
  if (row.headless && row.agent === "claude") {
    const { liveClaude } = await import("./claude-live.js");
    const { processTable, terminateTrees } = await import("./process-tree.js");
    const sessions = (await liveClaude(await processTable())).filter(item => item.tab.session === data.session);
    if (sessions.length !== 1) throw new BridgeError(409, "Claude session changed.");
    await terminateTrees(sessions);
    return { ...data, closed: true };
  }
  const target = targetSchema.parse(row.target);
  const pane = await validateTarget(target, false, true);
  await closeBoundPane(target, pane);
  return { ...data, closed: true };
}
