import { codexServers } from "./codex-servers.js";
import { idleDialog } from "./pane-status.js";
import { terminalProvider } from "./terminal.js";
import { liveWorkers, type LiveWorker } from "./live-workers.js";
import type { AgentHooks } from "./agent-hooks.js";
import type { CodexQuestions } from "./questions.js";
import { type Json, type Provider, type Target, provider, bridgeRoot } from "./protocol.js";
import { liveCommands } from "./background-commands.js";
import { childAgentTree, runningChildAgents, workingChildAgents } from "./transcripts.js";
import { readFinalTurn } from "./schedule-watch.js";
import { codexScreen, recoverCodexEnd, paneRecord, type EffectiveStatusInput } from "./session-activity.js";
import { turnPhase, type TurnRecord } from "./turn-records.js";
const CHILD_ACTIVITY_CACHE_MS = 5_000;
const CHILD_ACTIVITY_PENDING_MS = 30_000;
// The visible pane read alone can take 500 ms before the rollout is consulted.
export const OVERVIEW_CODEX_RECOVERY_MS = 1_500;
/** `runningChildren`: the agents working now. `openChildren` adds the workers
 * queued for a slot, which keep their lead's row working; it stays here. */
export interface ChildActivity { workers?: LiveWorker[]; runningChildren: number; openChildren: number; childProviders: Provider[] }
/** What a session row carries of it. */
export function childFields({ openChildren: _, ...fields }: ChildActivity): Omit<ChildActivity, "openChildren"> { return fields; }
const childActivityCache = new Map<string, { at: number; startedAt: number; stopKey: string; pending: boolean; result: Promise<ChildActivity> }>();

export async function childActivity(source: Provider, session: string, record?: TurnRecord): Promise<ChildActivity> {
  const key = `${bridgeRoot()}\0${source}\0${session}`, now = Date.now(), cached = childActivityCache.get(key);
  const stop = record?.stop;
  const stopKey = stop ? JSON.stringify([record?.terminal, stop.seq, stop.at, !!stop.tasks]) : "";
  // Share pending or settled evidence only for the same Stop. A newer Stop
  // can arrive in the same millisecond or while a prior lookup is in flight.
  if (cached && cached.stopKey === stopKey && (cached.pending ? now - cached.startedAt < CHILD_ACTIVITY_PENDING_MS : now - cached.at < CHILD_ACTIVITY_CACHE_MS)) return cached.result;
  const result = childAgentTree(source, session, 0, new Set(), "local", stop).then(tree => {
    const open = runningChildAgents(tree), running = workingChildAgents(tree);
    const workers = liveWorkers(tree);
    return { ...(workers.length ? { workers } : {}), runningChildren: running.length, openChildren: open.length, childProviders: [...new Set(running.map(child => child.provider))].sort() };
  });
  const entry = { at: now, startedAt: now, stopKey, pending: true, result };
  // A failure is held for 5 s like an answer, as a backoff, so a missing transcript is not rescanned every tick.
  const settle = () => { entry.at = Date.now(); entry.pending = false; };
  void result.then(settle, settle);
  childActivityCache.set(key, entry);
  while (childActivityCache.size > 128) childActivityCache.delete(childActivityCache.keys().next().value!);
  return result;
}

/** Wait for optional enrichment without holding transcript delivery indefinitely. */
async function bounded<T>(work: Promise<T>, ms = 100): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work.catch(() => undefined), new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); })]); }
  finally { clearTimeout(timer); }
}

/** Only an overview request starts a probe. Even a stuck provider cannot
 * hold up a response or keep the observation alive past its deadline. */
export function overviewDialog(server: string, pane: Json): boolean {
  return idleDialog(server, pane, async () => bounded(terminalProvider().readScreen(server, String(pane.pane_id),
    { scope: "pane", source: "visible", lines: 40, format: "ansi", timeoutMs: 2_000 }), 2_000));
}

/** Evidence already in memory must not wait on children, transcripts or dialogs. */
export function availablePaneEvidence(server: string, pane: Json, session: string, record?: TurnRecord, hooks?: AgentHooks): EffectiveStatusInput {
  const target: Target = { server, pane: String(pane.pane_id), workspace: String(pane.workspace_id), tab: String(pane.tab_id), source: pane.agent as Provider, session };
  const held = !!(hooks?.approval?.(target) || hooks?.servedQuestion?.(target));
  const activeCodexTurn = target.source === "codex" && codexServers.forTarget(target)?.activeTurn;
  return { paneStatus: pane.agent_status, record, held, ...(activeCodexTurn ? { activeCodexTurn: true } : {}), dialog: idleDialog(server, pane) || !!hooks?.confirmedTerminalDialog?.(target) };
}

const finalReads = new Map<string, ReturnType<typeof readFinalTurn>>();
function finalEvidence(record: TurnRecord): ReturnType<typeof readFinalTurn> {
  if (record.source === "phren") return Promise.resolve(undefined);
  const key = `${bridgeRoot()}:${record.source}:${record.session}:${record.stop?.seq}`, cached = finalReads.get(key);
  if (cached) return cached;
  const result = readFinalTurn(record.source, record.session).catch(() => undefined);
  finalReads.set(key, result);
  void result.then(() => { if (finalReads.get(key) === result) finalReads.delete(key); });
  while (finalReads.size > 128) finalReads.delete(finalReads.keys().next().value!);
  return result;
}

/** Every caller gets the same guarded foreground evidence, with whatever
 * enrichment is ready inside one bounded window. Late work never mutates it. */
export async function effectivePaneEvidence(server: string, pane: Json, session: string,
  hooks?: AgentHooks, questions?: CodexQuestions, knownRecord?: TurnRecord | null, codexRecoveryMs = 100): Promise<EffectiveStatusInput & { children?: ChildActivity; childrenPending: boolean }> {
  const record = knownRecord === undefined ? await bounded(paneRecord(server, pane, session)) : knownRecord ?? undefined;
  const phase = record ? turnPhase(record) : undefined;
  const target: Target = { server, pane: String(pane.pane_id), workspace: String(pane.workspace_id), tab: String(pane.tab_id), source: pane.agent as Provider, session };
  let children: ChildActivity | undefined, final: Awaited<ReturnType<typeof readFinalTurn>>;
  const source = provider.safeParse(pane.agent);
  let question = false, commands: number | undefined;
  const recover = pane.agent === "codex" && phase?.phase !== "ended" && (phase?.phase === "working" || pane.agent_status === "working");
  await bounded(Promise.all([
    recover ? recoverCodexEnd(record, () => readFinalTurn("codex", session), () => codexScreen(server, pane)).then(value => { final = value; }) :
    record && phase?.phase === "ended" ? finalEvidence(record).then(value => { final = value; }) : undefined,
    // A failed lookup leaves children pending without cutting the other reads short.
    source.success ? childActivity(source.data, session, record).then(value => { children = value; }, () => undefined) : undefined,
    phase?.phase === "ended" ? liveCommands(server, pane, record).then(value => { commands = value; }) : undefined,
    hooks?.syncTerminalDialog?.(target, ["blocked", "waiting"].includes(String(pane.agent_status)) || phase?.phase === "working", String(pane.agent_status)),
    pane.agent === "codex" ? questions?.pending(target).then(value => { question = !!value?.length; }) : undefined,
  ]), recover ? codexRecoveryMs : undefined);
  const available = availablePaneEvidence(server, pane, session, record, hooks);
  return { ...available, ...(recover && final && !record ? { paneStatus: "done" } : {}), final, children, childrenPending: source.success && children === undefined, runningChildren: children?.openChildren, ...(commands !== undefined ? { commands } : {}), held: available.held || question };
}
