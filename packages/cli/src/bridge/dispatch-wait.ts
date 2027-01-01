import { peekReturns } from "./dispatch-peek.js";
import { setTimeout as sleepTimer } from "node:timers/promises";
import { hookRequest } from "./client.js";
import { workingAfterReturn } from "./dispatch.js";
import { watched, workerTurnKey, WAIT_UNFINISHED_PREFIX } from "./dispatch-returns.js";
import type { Json } from "./protocol.js";

/**
 * `phren dispatch wait`: follow one local dispatch to its end. It peeks at the
 * Hook's returns (never taking them), filters to this dispatch, and reads the
 * worker's live state to tell a gone pane from one still working. The output
 * is NDJSON: one line per state change, then one final line. Only the final
 * dispatch's own return is acknowledged, so a conductor's returns on the same
 * Hook stay unread.
 */

/** How long an id the Hook does not know gets before it is "unknown dispatch". */
export const WAIT_GRACE_MS = 30_000;
/** Continuous Hook unavailability before the wait ends failed. */
export const WAIT_UNAVAILABLE_MS = 5 * 60_000;
/** Longest wait a caller may ask for. */
export const WAIT_MAX_MS = 7 * 24 * 60 * 60 * 1000;

export interface DispatchWaitOptions {
  /** Defaults to seven days, also the maximum. */
  timeoutMs?: number;
  request?: typeof hookRequest;
  out?: (line: Json) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** First poll interval; it backs off to 10 s. */
  intervalMs?: number;
  jitter?: boolean;
  graceMs?: number;
  unavailableMs?: number;
}

function objects(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter((item): item is Json => !!item && typeof item === "object" && !Array.isArray(item)) : [];
}
function object(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}
function completedTurn(worker: Json | undefined): string | undefined {
  if (!worker) return;
  if (worker.state !== "done" && !(worker.state === "idle" && worker.completed === true)) return;
  return workerTurnKey({ endedAt: typeof worker.endedAt === "string" ? worker.endedAt : undefined,
    reply: typeof worker.reply === "string" ? worker.reply : undefined, stopSeq: typeof worker.stopSeq === "number" ? worker.stopSeq : undefined },
    typeof worker.error === "string" ? worker.error : undefined);
}
function reason(error: unknown): string {
  const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
  return message.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 200);
}
function questionOf(value: Json | undefined): string | undefined {
  if (!value) return undefined;
  if (typeof value.question === "string" && value.question) return value.question;
  const approval = object(value.approval);
  for (const key of ["request", "title", "tool"]) if (typeof approval[key] === "string" && approval[key]) return String(approval[key]);
  return undefined;
}
/** About 2 s at first, backing off to 10 s, with jitter. */
export function waitDelay(attempt: number, baseMs = 2_000, jitter = true): number {
  const target = Math.min(10_000, baseMs * 1.5 ** Math.max(0, attempt - 1));
  return Math.max(1, Math.round(target * (jitter ? 0.8 + Math.random() * 0.4 : 1)));
}

export async function waitForDispatch(id: string, options: DispatchWaitOptions = {}): Promise<number> {
  const send = options.request ?? hookRequest;
  const out = options.out ?? ((line: Json) => console.log(JSON.stringify(line)));
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => sleepTimer(ms));
  const base = options.intervalMs ?? 2_000;
  const jitter = options.jitter ?? true;
  const grace = options.graceMs ?? WAIT_GRACE_MS;
  const unavailableLimit = options.unavailableMs ?? WAIT_UNAVAILABLE_MS;
  const timeoutMs = Math.min(Math.max(0, options.timeoutMs ?? WAIT_MAX_MS), WAIT_MAX_MS);
  const started = now();
  const deadline = started + timeoutMs;
  const remaining = () => Math.max(0, deadline - now());
  const request = async (route: string, data?: Json) => {
    const budget = remaining();
    if (!budget) throw new Error("Dispatch wait timed out.");
    return send(route, data, undefined, Math.min(budget, 75_000));
  };
  let lastState: string | undefined;
  let unknownSince: number | undefined;
  let failingSince: number | undefined;
  let lastWorkingAt: number | undefined;
  let unmatchedSince: number | undefined;
  let displaced: { at: string; turn?: string; since?: string } | undefined;
  let attempt = 0;

  const emit = (state: string, extra: Json = {}) => {
    if (state === lastState) return;
    lastState = state;
    out({ dispatch: id, state, ...extra, at: new Date(now()).toISOString() });
  };
  const final = (state: string, extra: Json = {}) => out({ dispatch: id, state, final: true, ...extra });

  while (remaining() > 0) {
    let receipt: Json | undefined, returned: Json | undefined, worker: Json | undefined, peeked: Json | undefined;
    let localId: unknown;
    let listError: unknown, peekError: unknown, workerError: unknown;
    try {
      // The list is bounded to the newest activity; ask for this receipt by
      // id. A Hook that predates `id` answers with every receipt.
      const list = await request(`/v1/dispatch?id=${encodeURIComponent(id)}`);
      localId = list.computerId;
      receipt = objects(list.dispatches).find(row => row.id === id);
    } catch (error) { listError = error; }
    try {
      peeked = (await peekReturns(request, {}, id)).find(row => row.id === id);
    } catch (error) { peekError = error; }
    if (!listError) {
      if (receipt) unknownSince = undefined;
      else if (unknownSince === undefined) unknownSince = now();
    }
    const fromReceipt = receipt?.returned ? object(receipt.returned) : undefined;
    // A return the conductor already read is still this dispatch's latest;
    // use whichever of the peek and the receipt names the newer one.
    returned = fromReceipt && String(fromReceipt.at ?? "") > String(peeked?.at ?? "") ? fromReceipt : peeked ?? fromReceipt;
    // The workers route sees local panes only. For peers use the returns loop's
    // observation on the receipt. A historical needs-you return must not mask
    // a worker that has resumed.
    const probe = receipt?.target && !receipt.closedAt;
    if (probe && receipt?.computerId && !localId) {
      try {
        localId = object((await request("/v1/health")).computer).id;
        if (!localId) throw new Error("Missing Hook computer identity.");
      } catch (error) { workerError = error; }
    }
    const local = !receipt?.computerId || receipt.computerId === localId;
    if (probe && local) {
      try {
        const answer = await request("/v1/dispatch/workers", { targets: [{ ...object(receipt?.target), dispatch: id }] });
        worker = objects(answer.workers)[0];
      } catch (error) { workerError = error; }
    }
    if (!remaining()) break;
    if (listError || peekError || workerError) {
      if (failingSince === undefined) failingSince = now();
      else if (now() - failingSince >= unavailableLimit) {
        final("failed", { error: `Phren Hook unavailable: ${reason(workerError ?? peekError ?? listError)}` });
        return 1;
      }
    } else failingSince = undefined;
    if (!listError && !receipt && !returned && unknownSince !== undefined && now() - unknownSince >= grace) {
      final("failed", { error: "unknown dispatch" });
      return 1;
    }
    // A placement that failed before any worker existed has no return of its own.
    if (!returned && receipt?.state === "failed") {
      final("failed", { ...(typeof receipt.error === "string" ? { error: receipt.error } : {}) });
      return 1;
    }
    const state = typeof returned?.state === "string" ? returned.state : undefined;
    const terminal = state === "done" || state === "failed" || state === "gone";
    // A live turn can start and finish before its return reaches the ledger.
    // Remember the displaced timestamp even when the next probe sees idle.
    const returnedAt = Date.parse(String(returned?.at ?? ""));
    const liveSince = typeof worker?.since === "string" ? Date.parse(worker.since) : lastWorkingAt;
    const observed = object(receipt?.worker);
    const resumed = workingAfterReturn(observed, returned?.at)
      || (worker?.state === "working" && (liveSince === undefined || returnedAt < liveSince));
    // Peek rows omit the turn key. A repeated Stop updates only the worker
    // row on the peer, while a local probe can identify the Stop directly.
    const turn = returned?.turn ?? (fromReceipt?.at === returned?.at ? fromReceipt?.turn : undefined);
    if (terminal && resumed && typeof returned?.at === "string") {
      displaced = { at: returned.at, turn: typeof turn === "string" ? turn : undefined,
        since: typeof observed.since === "string" ? observed.since : undefined };
    }
    // A peek can beat the receipt. Fill in its missing key only for that timestamp.
    if (displaced && displaced.at === returned?.at && typeof turn === "string") displaced.turn ??= turn;
    const reread = displaced?.turn && displaced.at === returned?.at && displaced.turn === turn
      && (local ? completedTurn(worker) === turn
        : observed.state === state && displaced.since && typeof observed.since === "string" && observed.since > displaced.since);
    if (terminal && !workerError && !resumed && (!displaced || String(returned?.at) > displaced.at || reread)) {
      // An older Hook may refuse the timestamp. An id-only retry could read a different turn.
      if ((peeked || fromReceipt?.read === false) && typeof returned?.at === "string") {
        await request("/v1/dispatch/returns/ack", { dispatch: id, at: returned.at }).catch(() => undefined);
      }
      if (!remaining()) break;
      if (state === "done") {
        final("done", { ...(typeof returned!.reply === "string" ? { final_reply: returned!.reply } : {}), ...(returned!.prs ? { prs: returned!.prs } : {}) });
        return 0;
      }
      final(state, state === "failed" && typeof returned!.error === "string" ? { error: returned!.error } : {});
      return 1;
    }
    const workerState = typeof worker?.state === "string" ? worker.state : typeof object(receipt?.worker).state === "string" ? String(object(receipt?.worker).state) : undefined;
    if (receipt?.closedAt || workerState === "gone" || workerState === "closed") {
      final("gone");
      return 1;
    }
    // Allow the collector a grace period to publish the next turn. Never
    // acknowledge a displaced result we cannot tie to the completed worker.
    if (terminal && displaced && workerState !== "working" && !workerError) {
      unmatchedSince ??= now();
      if (now() - unmatchedSince >= grace) {
        final("failed", { error: "Could not match the worker to its last return.", lastReturn: { state, at: returned?.at }, workerState });
        return 1;
      }
    } else unmatchedSince = undefined;
    // A live read can see the worker resume after the Hook stops collecting its returns.
    const legacyWait = state === "needs-you" && questionOf(returned)?.startsWith(WAIT_UNFINISHED_PREFIX);
    if ((state === "waiting" || legacyWait) && typeof receipt?.createdAt === "string" && !watched(receipt, now())) {
      final("failed", { error: "The Hook's dispatch watch expired: nothing changed for 7 days after the worker parked." });
      return 1;
    }
    if (workerState === "working") lastWorkingAt = now();
    // A needs-you return from before the worker was last seen working is historical.
    const needsYou = (state === "needs-you" || state === "blocked")
      && (lastWorkingAt === undefined || !Number.isFinite(returnedAt) || returnedAt >= lastWorkingAt);
    // So is a waiting one: the worker took new work after it parked.
    const waitingNow = state === "waiting"
      && (lastWorkingAt === undefined || !Number.isFinite(returnedAt) || returnedAt >= lastWorkingAt);
    if (workerState === "working") {
      emit("running");
    } else if (waitingNow) {
      // Parked on CI, background work or a queue is not finished: say what it
      // waits on and keep following, as for needs-you, so `wait && merge`
      // never treats a CI wait as done.
      const waiting = object(returned);
      emit("waiting", { ...(typeof waiting.waitingOn === "string" ? { waitingOn: waiting.waitingOn } : {}),
        ...(typeof waiting.waitingFor === "string" && waiting.waitingFor ? { waitingFor: waiting.waitingFor } : {}) });
    } else if (needsYou) {
      const question = questionOf(returned);
      emit("needs_you", question ? { question } : {});
    } else if (workerState === "needs-you" || workerState === "blocked") {
      const question = questionOf(worker);
      emit("needs_you", question ? { question } : {});
    } else {
      emit("running");
    }
    attempt++;
    const delay = Math.min(waitDelay(attempt, base, jitter), remaining());
    if (delay) await sleep(delay);
  }
  final("timeout");
  return 124;
}
