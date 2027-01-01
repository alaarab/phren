import type { Asker } from "./git-account-change.js";
import { checkpointRoute } from "./checkpoints.js";
import { turnQueueRoute, type TurnQueue } from "./turn-queue.js";
import type { LimitContinues } from "./limit-continue.js";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { checkpointAction, isGitWriteRoute, requireGitCheckout, requireGitWrite, type GitWriteDiagnostics } from "./git-write-policy.js";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { AgentHooks } from "./agent-hooks.js";
import { TURN_ENDED_WITHOUT_IT, UNVERIFIED, type DeliveryOutcome } from "./prompt-deliveries.js";
import { screenDialog } from "./pane-status.js";
import { claudeHoldsText } from "./claude-composer.js";
import { claudeInputMatches, claudeSubagentView } from "./claude-suggestion.js";
import type { DialogAnswer, DialogQuestion } from "./claude-question-dialog.js";
import { claudeQuestionLeft } from "./claude-question-lifecycle.js";
import { gitBranchDiff, gitBranches, gitDiscard, gitLog, gitPulls, gitShow, gitStage, gitStatus, gitTree, gitUnstage } from "./git.js";
import { fanoutWorktrees } from "./fanouts.js";
import { gitWorktrees, resolveWorktree, type WorktreeWorker } from "./git-worktrees.js";
import { previewWorktreeRemoval, removeWorktree, type WorktreeRemovalLiveSession } from "./git-worktree-remove.js";
import { gitCommit, gitHostToken, gitMergeRequest, gitPullRequest, gitPush, publishExpectation, requestFields } from "./git-publish.js";
import { automaticMergeAllowed } from "./git-merge-rule.js";
import type { PullWatches } from "./pull-watch.js";
import { gitCheckout, gitFetch, gitPull } from "./git-sync.js";
import { gitApply, gitFile, lastTurn, sessionChanges } from "./git-review.js";
import { findPane, paneAgentName, paneChatState, paneIdentity, serversStrict, snapshot, startingPane, trustedDirectory, validateStartingTarget, validateTarget } from "./herdr.js";
import { agentNotReady, terminalKind, terminalProvider } from "./terminal.js";
import { AppServerRpcError } from "./codex-app-server.js";
import { CodexServerUnavailable, codexServers } from "./codex-servers.js";
import { assertComposerReady, refuseWorkingSlash, type ModelSwitcher } from "./model-switch.js";
import { PERMISSION_MODE_VALUES, refuseAgentOrigin, type PermissionModeSwitcher } from "./permission-mode.js";
import { ownerRequest } from "./request-origin.js";
import type { SettingsSwitcher } from "./settings-switch.js";
import { sessionWebServers } from "./session-servers.js";
import { codexQueueReady, idleClaudeDialog, paneTurnRecord, type PromptGuards, takesHandOff, takesPrompt } from "./session-activity.js";
import { gitRoot, repositoryDiff, withGitReadDeadline } from "./projects.js";
import { BridgeError, type Json, MAX_FRAME, object, objects, serverName, type StartingTarget, startingTargetSchema, type Target, targetSchema } from "./protocol.js";
import type { CodexQuestions } from "./questions.js";
import { childAgent, childAgentTree, conversationNamedPaths, targetTranscriptPath, type ChildAgentRelation } from "./transcripts.js";
import { sideQuestionText, type SideQuestions } from "./side-questions.js";
import { PART_BYTES, saveUpload, saveUploadPart, type UploadPart } from "./uploads.js";
import { writeRepoFile } from "./file-write.js";
import { fileSearchSchema, listRepositoryFiles, searchRepository } from "./file-search.js";
import { automaticHandOff, deliveryIdSchema, PromptOnce, promptScope } from "./prompt-once.js";
import { promptWithStartupRetry } from "./prompt-startup.js";
import { sendServedPrompt, servedPane } from "./opencode-panes.js";
import { claudeSuggestionShown } from "./claude-suggestion.js";
import { claudeQueueAction, transcriptTail } from "./claude-queue.js";

/** Routes that act on one pane's conversation: prompts, answer keys, typed
 * secrets, uploads, diffs, git, approvals and questions. A starting pane (no
 * conversation yet) takes keys, a secret or a first prompt. */

export interface PaneRouteContext {
  turnQueue?: TurnQueue;
  pullWatches?: PullWatches;
  limitContinues?: LimitContinues;
  gitWrites?: GitWriteDiagnostics;
  agentHooks: AgentHooks;
  modelSwitcher: ModelSwitcher;
  settingsSwitcher: SettingsSwitcher;
  permissionModeSwitcher: PermissionModeSwitcher;
  codexQuestions: CodexQuestions;
  sideQuestions: SideQuestions;
}

const uploadName = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_ .()-]{0,199}$/).refine(n => !n.includes(".."));

export /** A file from the phone: a plain name and base64 bytes, bounded. */
function uploadBody(data: Json): { name: string; bytes: Buffer } {
  const name = uploadName.parse(data.name);
  const encoded = z.string().max(11_184_812).regex(/^[A-Za-z0-9+/]*={0,2}$/).parse(data.data);
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > MAX_FRAME) throw new BridgeError(413, "The file is empty or too large.");
  return { name, bytes };
}

/** One part of a video from the phone (`/v1/upload/part`); the counts are
 * checked against each other in `saveUploadPart`. */
function uploadPartBody(data: Json): UploadPart {
  const fields = z.object({
    upload: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    index: z.number().int().min(0),
    count: z.number().int().min(1),
    size: z.number().int().min(1),
    name: uploadName,
    data: z.string().max(Math.ceil(PART_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]*={0,2}$/),
  }).parse(data);
  return { upload: fields.upload, index: fields.index, count: fields.count, size: fields.size, name: fields.name, bytes: Buffer.from(fields.data, "base64") };
}

/** Stop a served turn through its API or send Escape to the terminal. */
export async function interruptTurn(agentHooks: AgentHooks, target: Target): Promise<void> {
  if (await agentHooks.servedKeys(target, ["Escape"], "working", { abortTurn: true })) return;
  agentHooks.cancelHeldQuestion(target);
  const owned = codexServers.forTarget(target);
  if (owned && await codexServers.interrupt(owned).catch(() => false)) { agentHooks.clearTerminalPrompt(target); return; }
  await terminalProvider().sendKeys(target.server, target.pane, ["esc"]);
}

/** The repository a git route acts on: the pane's trusted directory, a
 * spawned child's own worktree exactly as /v1/diff resolves it, or one of the
 * pane repository's other worktrees as `/v1/git/worktrees` lists it. */
export async function gitRepository(pane: Json, target: Target, child: unknown, worktree?: unknown): Promise<string> {
  const id = z.string().regex(/^[a-f0-9]{32}$/).optional().parse(child);
  if (worktree !== undefined && worktree !== null) {
    if (id !== undefined) throw new BridgeError(400, "Choose a child agent or a worktree, not both.");
    return resolveWorktree(await trustedDirectory(pane), worktree);
  }
  if (id !== undefined) {
    const relation = childAgent(await childAgentTree(target.source, target.session), id);
    if (!relation) throw new BridgeError(404, "That agent is not part of this conversation.");
    if (!relation.cwd) throw new BridgeError(409, "This agent has no recorded checkout. Its parent repository cannot be substituted.");
    return trustedDirectory({ cwd: relation.cwd });
  }
  return trustedDirectory(pane);
}

/** Who might be editing each worktree: this conversation's agents with a
 * checkout of their own (so the phone can open that agent), then every
 * fan-out manifest by its recorded worktree. Best effort; a missing
 * transcript or manifest only leaves a worktree unlabelled. */
async function worktreeWorkers(target: Target): Promise<WorktreeWorker[]> {
  const workers: WorktreeWorker[] = [];
  const visit = (nodes: ChildAgentRelation[]) => {
    for (const node of nodes) {
      if (node.remote === undefined && node.cwd) workers.push({ cwd: node.cwd, label: node.path, provider: node.provider, child: node.id, state: node.state });
      visit(node.children);
    }
  };
  visit(await childAgentTree(target.source, target.session).catch(() => []));
  for (const job of await fanoutWorktrees().catch(() => [])) workers.push({ cwd: job.worktree, label: job.label, provider: job.provider, state: job.state });
  workers.push(...herdrWorktreeWorkers(await snapshot(target.server).catch((): Json => ({}))));
  return workers;
}

/** Agents running in this Herdr server's panes, by the folder each works in:
 * an agent launched into a new worktree from the phone is named here. Listed
 * last, so a sub-agent or fan-out manifest for the same folder wins a tie. */
export function herdrWorktreeWorkers(s: Json): WorktreeWorker[] {
  const workers: WorktreeWorker[] = [];
  for (const pane of objects(s.panes)) {
    const cwd = pane.foreground_cwd || pane.cwd;
    if (typeof pane.agent !== "string" || typeof cwd !== "string" || !path.isAbsolute(cwd)) continue;
    const name = paneAgentName(s, pane);
    workers.push({ cwd, label: name || pane.agent, provider: pane.agent,
      ...(typeof pane.agent_status === "string" ? { state: pane.agent_status } : {}) });
  }
  return workers;
}

/** Every live pane on a server with the folder it is running in, for a
 * worktree-removal preview's session check. */
function paneSessions(s: Json): WorktreeRemovalLiveSession[] {
  const sessions: WorktreeRemovalLiveSession[] = [];
  for (const pane of objects(s.panes)) {
    const cwd = typeof pane.foreground_cwd === "string" ? pane.foreground_cwd : pane.cwd;
    if (typeof cwd !== "string" || !cwd) {
      throw new BridgeError(503, "Could not determine a live pane's directory.", { code: "worktree-session-check-failed" });
    }
    const label = [pane.title, pane.label, paneAgentName(s, pane)].find(value => typeof value === "string" && value) as string | undefined;
    sessions.push({ pane: String(pane.pane_id), title: label || String(pane.pane_id), cwd });
  }
  return sessions;
}

/** A snapshot of a server that has stopped since discovery has no panes; any
 * other failure leaves session discovery incomplete and must fail the request. */
function stoppedServer(error: unknown): boolean {
  if (!(error instanceof BridgeError)) return false;
  const code = String(error.details?.code ?? "");
  return code === "herdr-not-running" || code === "herdr-stale-socket" || code === "not_running";
}

/** Every live pane on every running terminal server, including the requesting
 * one even when discovery left it out. A server that cannot be read, or any
 * discovery failure, fails the request: removal is never allowed on an
 * incomplete session check. */
export async function allPaneSessions(requested: string[] = []): Promise<WorktreeRemovalLiveSession[]> {
  const running = await serversStrict();
  const names = [...new Set([...requested, ...running.map(server => String(server.session)).filter(Boolean)])];
  const snapshots = await Promise.all(names.map(async (name): Promise<Json> => {
    try { return await snapshot(name); }
    catch (error) { if (stoppedServer(error)) return { panes: [] }; throw error; }
  }));
  return snapshots.flatMap(paneSessions);
}

/** The pane a worktree-removal request names: the full target when the app
 * sends one, else the contract's optional server/pane pair. With no pane the
 * Hook's own folder stands in. */
async function worktreeRemovalContext(data: Json): Promise<{ cwd: string; paneRoot?: string; sessions: WorktreeRemovalLiveSession[] }> {
  const target = targetSchema.safeParse(data.target);
  if (target.success) {
    const pane = await validateTarget(target.data);
    const cwd = await trustedDirectory(pane);
    return { cwd, paneRoot: await gitRoot(cwd), sessions: await allPaneSessions([target.data.server]) };
  }
  const server = serverName.parse(typeof data.server === "string" && data.server ? data.server : "default");
  const paneId = z.string().min(1).max(200).optional().parse(data.pane);
  if (paneId === undefined) {
    // No pane names the repository, so the Hook's own folder does; every
    // session on every running server is still checked for one inside it.
    const cwd = process.cwd();
    return { cwd, paneRoot: await gitRoot(cwd), sessions: await allPaneSessions([server]) };
  }
  const s = await snapshot(server);
  const pane = objects(s.panes).find(item => item.pane_id === paneId);
  if (!pane) throw new BridgeError(404, "That pane is not running on this computer.");
  const cwd = await trustedDirectory(pane);
  return { cwd, paneRoot: await gitRoot(cwd), sessions: await allPaneSessions([server]) };
}

/** The phone can press these and nothing else; never a typed string.
 * `AltUp` is Codex's "edit/answer the last queued follow-up": it opens the
 * queue, after which the option key (or typed text) is the answer. */
const ANSWER_KEYS = ["Escape", "Enter", "Up", "Down", "Tab", "AltUp", "y", "n", "p", "1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;
const HERDR_KEYS: Partial<Record<(typeof ANSWER_KEYS)[number], string>> = { Escape: "esc", Enter: "enter", Up: "up", Down: "down", Tab: "tab", AltUp: "alt+Up" };

// A question or label may wrap onto several lines; the pane shows them joined.
const questionText = z.string().trim().min(1).max(4000).refine(t => !/[\x00-\x08\x0b-\x1f\x7f]/.test(t));
const claudeQuestionBody = z.object({
  questions: z.array(z.object({ question: questionText, multiSelect: z.boolean().optional(), options: z.array(questionText).min(1).max(12) })).min(1).max(8),
  answers: z.array(z.object({ optionIndexes: z.array(z.number().int().nonnegative()).max(8),
    text: z.string().max(1000).refine(t => !/[\x00-\x1f\x7f]/.test(t)).optional() })).min(1).max(8),
});
/** The phone's answer to Claude's AskUserQuestion: one answer per question,
 * a single option or a typed answer for a single-select question, any
 * options plus an optional typed answer for a multi-select one. */
function claudeQuestionAnswer(data: unknown): { questions: DialogQuestion[]; answers: DialogAnswer[] } {
  const body = claudeQuestionBody.parse(data);
  if (body.answers.length !== body.questions.length) throw new BridgeError(400, "Answer every question.");
  const answers = body.answers.map((answer, index) => {
    const question = body.questions[index], options = [...new Set(answer.optionIndexes)], text = answer.text?.trim() ?? "";
    if (options.some(option => option >= question.options.length)) throw new BridgeError(400, "Choose an available answer.");
    if (question.multiSelect ? !options.length && !text : options.length + (text ? 1 : 0) !== 1) {
      throw new BridgeError(400, question.multiSelect ? "Choose at least one answer." : "Choose one answer for each question.");
    }
    return { options, ...(text ? { text } : {}) };
  });
  return { questions: body.questions.map(q => ({ question: q.question, multiSelect: q.multiSelect, options: q.options.map(label => ({ label })) })), answers };
}

/** The `agentStatus.promptId` an answer is for. Older phones send none. */
const promptIdSchema = z.string().min(1).max(200).optional();
async function sameTerminalPrompt(agentHooks: AgentHooks, target: Target, promptId: unknown): Promise<void> {
  const id = promptIdSchema.parse(promptId);
  if (id !== undefined) await agentHooks.requirePrompt(target, id);
}

/** A secret typed into a terminal prompt: printable, bounded, never logged. */
const secretText = z.string().min(1).max(256).refine(t => !/[\x00-\x1f\x7f]/.test(t));

async function promptScreen(target: Pick<Target, "server" | "pane">): Promise<string> {
  return terminalProvider().readScreen(target.server, target.pane, { scope: "pane", source: "visible", lines: 40, format: "ansi", timeoutMs: 2_000 });
}

async function checkPromptDialog(target: Pick<Target, "server" | "pane">, pane: Json, queued = false): Promise<void> {
  if (!await idleClaudeDialog(target.server, pane, () => promptScreen(target))) return;
  if (queued) throw new BridgeError(409, "The worker is busy; the hand-off remains queued.", { code: "hand-off-busy" });
  throw new BridgeError(409, "Claude is showing a dialog. Dismiss it in the terminal before sending a message.");
}

/** What `takesPrompt` checks before typing into a Claude pane: nothing structured
 * pending there and no dialog on its screen. */
export function promptGuards(agentHooks: Pick<AgentHooks, "approval" | "terminalPrompt" | "servedQuestion">, target: Target): Required<PromptGuards> {
  return { held: () => !!(agentHooks.approval(target) || agentHooks.terminalPrompt(target) || agentHooks.servedQuestion(target)),
    screen: () => promptScreen(target) };
}

/** Whether a hand-off would relay the Claude pane's own prompt suggestion: the dim guess at the owner's next message
 * that Claude draws in its empty input box. Read as plain text it looks like an owner message left unsent, Enter does
 * not submit it, and a conductor watching panes relayed three of them as the owner's words, one a merge instruction
 * the owner never gave (2026-10-18). An unreadable screen does not refuse. */
function relaysSuggestion(screen: string, text: string): boolean {
  const shown = claudeSuggestionShown(screen);
  // Case is kept (file and branch names differ by it); a leading voice marker says nothing about who wrote the words.
  const plain = (value: string) => value.replace(/\s+/g, " ").trim().replace(/^\[voice\]\s*/i, "");
  if (shown === undefined) return false;
  // A narrow pane cuts a long suggestion with "…": its visible part, with or without the mark, is all a screen read shows.
  const words = plain(text), cut = shown.endsWith("…") ? plain(shown.slice(0, -1)) : undefined;
  return words === plain(shown) || (cut !== undefined && (words === cut || words === `${cut}…` || words === `${cut} …`));
}

/** Herdr answered the request with a refusal (a 409 carrying its own error code): it performed nothing. */
const herdrRefused = (error: unknown) => error instanceof BridgeError && error.status === 409 && typeof error.details?.herdrCode === "string";

/** Fresh terminal and conversation evidence for a delivery follow-up. Failure
 * ends recovery; a later valid submission can still settle the failed receipt. */
async function deliveryPane(target: Target, terminal: unknown): Promise<Json> {
  const pane = findPane(await snapshot(target.server), target);
  if (!pane || typeof terminal !== "string" || pane.terminal_id !== terminal || pane.agent !== target.source) throw new Error("The terminal instance changed or could not be verified.");
  if (await paneIdentity(target.server, pane, true) !== target.session) throw new Error("The conversation changed or could not be verified.");
  return pane;
}

/** Screen reads cannot authorize a later key write: neither tmux nor Herdr
 * exposes an atomic Claude composer/identity/held-state check-and-submit.
 * Observe the receipt and report what can be verified, without writing keys.
 * In particular, expanding a collapsed paste with keys would have the same
 * race and still would not expose authoritative full composer text. */
async function observeIdleDelivery(agentHooks: AgentHooks, target: Target, terminal: unknown, text: string, id?: string, intervalMs?: number): Promise<DeliveryOutcome | "unsubmitted"> {
  // The input box is empty once a message was taken: only the transcript tells that from one that was lost.
  const fail = async (reason: string) => await agentHooks.deliveries.failUnlessTaken(id, target, reason, text) ? "delivered" as const : "unsubmitted" as const;
  const guards = promptGuards(agentHooks, target);
  try {
    if (!id) return await fail("No delivery identity is available; check the terminal.");
    const pane = await deliveryPane(target, terminal);
    if (pane.agent_status === "working" && !guards.held()) {
      const outcome = await agentHooks.deliveries.awaitLate(target, text);
      // Work resumed between snapshots. Give the next idle spell its own acknowledgement window.
      if (outcome === "pending") followQueuedDelivery(agentHooks, target, terminal, text, id, intervalMs);
      return outcome;
    }
    if (!["idle", "done"].includes(String(pane.agent_status))) return await fail(UNVERIFIED.notIdle);
    if (guards.held()) return await fail(UNVERIFIED.held);
    const screen = await guards.screen();
    // These are observations only. The owner or harness may change the input
    // even before readScreen resolves; no screen result permits an Enter.
    if (!agentHooks.deliveries.pending(target, text, id)) return agentHooks.deliveries.status(id, target).state === "delivered" ? "delivered" : "unsubmitted";
    if (screenDialog(target.source, screen) || !claudeInputMatches(screen, text)) return await fail(UNVERIFIED.inputBox);
    return await fail("The message is visible but cannot be safely resubmitted; check and submit it in the terminal.");
  } catch (error) {
    return await fail(error instanceof Error ? error.message : "The delivery checks failed; check the terminal.");
  }
}

/** A Claude pane showing a subagent's view (its empty input reads "Message
 * @<agent>…") takes typed text for that subagent, so a phone message never
 * reached the turn and failed when it ended (owner, 2026-10-21). Escape returns
 * to the main view. It is pressed once, only while that view shows: in the main
 * view Escape would interrupt the turn, so a view still showing after it is left
 * as it is and logged. True when the view was left. */
export async function leaveClaudeSubagentView(agentHooks: Pick<AgentHooks, "paneAnsi">, target: Target, waitMs = 250): Promise<boolean> {
  if (target.source !== "claude") return false;
  const shows = async () => {
    let screen: string | undefined;
    try { screen = await agentHooks.paneAnsi?.(target); } catch { screen = undefined; }
    return screen !== undefined && claudeSubagentView(screen);
  };
  if (!await shows()) return false;
  process.stderr.write(`phren hook: ${target.server}:${target.pane} shows a subagent view; Escape back to the conversation before typing\n`);
  await terminalProvider().sendKeys(target.server, target.pane, ["esc"]);
  await sleep(waitMs);
  if (!await shows()) return true;
  process.stderr.write(`phren hook: ${target.server}:${target.pane} still shows a subagent view after Escape; not pressing it again\n`);
  return false;
}

/** A phone message the turn ended without, in a Claude pane that now shows a
 * subagent's view (opened while the message waited): leave the view and type
 * it again under the same delivery id, once. Any other outcome, a changed
 * pane, or ten minutes end the watch. */
export function retryAfterSubagentView(agentHooks: AgentHooks, target: Target, terminal: unknown, text: string, id: string,
  intervalMs = 2_000, limitMs = 600_000, escapeWaitMs = 250): void {
  const started = Date.now();
  const look = async () => {
    if (Date.now() - started > limitMs) return;
    const status = agentHooks.deliveries.status(id, target);
    if (status.state !== "failed") { if (status.state !== "delivered") schedule(); return; }
    if (status.reason !== TURN_ENDED_WITHOUT_IT) return;
    // The same conversation, as the route checks it: a /clear or /resume in the
    // same terminal is another conversation, never given the old message.
    // A refusal (409: the conversation changed or the pane went) ends the watch;
    // a look that failed for now (a timeout) or an agent busy again waits.
    let pane: Json | undefined;
    try { pane = await validateTarget(target, true, true); } catch (error) {
      if (error instanceof BridgeError && error.status === 409) return;
      schedule(); return;
    }
    if (!pane || pane.terminal_id !== terminal) return;
    if (!["idle", "done"].includes(String(pane.agent_status))) { schedule(); return; }
    if (!await leaveClaudeSubagentView(agentHooks, target, escapeWaitMs)) return;
    await checkPromptDialog(target, pane);
    // Checked again with nothing awaited before the record is replaced: a retry
    // from the phone may have delivered it meanwhile.
    const now = agentHooks.deliveries.status(id, target);
    if (now.state !== "failed" || now.reason !== TURN_ENDED_WITHOUT_IT) return;
    process.stderr.write(`phren hook: retrying phone message ${id} in the conversation after leaving the subagent view\n`);
    const refused = new AbortController();
    const expected = agentHooks.deliveries.expect(target, text, 1_500, refused.signal, id, typeof terminal === "string" ? terminal : undefined);
    await agentHooks.deliveries.requireReservation(refused);
    try { await promptPane(target, terminal, text); }
    catch (error) {
      if (error instanceof BridgeError && error.details?.promptNotSent === true) refused.abort();
      throw error;
    }
    if (await expected === "pending") await observeIdleDelivery(agentHooks, target, terminal, text, id);
  };
  const schedule = () => { const timer = setTimeout(() => void look().catch(() => undefined), intervalMs); timer.unref?.(); };
  schedule();
}

const ENTER_NOT_TAKEN = "Enter did not submit the message; it is still in Claude's input box. Check the terminal.";

/** Whether a message typed into a working Claude still sits in its input box, on two looks apart: the
 * Enter was lost, and calling it typed would leave the sender waiting for hours. No key is sent. A
 * message taken after all still turns delivered. */
async function leftInInputBox(agentHooks: AgentHooks, target: Target, text: string, apartMs = 1_500): Promise<boolean> {
  const { screen } = promptGuards(agentHooks, target);
  const holds = async () => claudeHoldsText(await screen().catch(() => ""), text) === true;
  if (!await holds()) return false;
  await sleep(apartMs);
  return await holds();
}

/** Observe while the original conversation works, then allow 30 seconds for
 * its submission acknowledgement after it finishes. A new legitimate turn
 * resets that window. No observation sends input to the terminal. */
export function followQueuedDelivery(agentHooks: AgentHooks, target: Target, terminal: unknown, text: string, id?: string, intervalMs = 2_000): void {
  let finishedAt: number | undefined;
  const fail = (reason: string) => agentHooks.deliveries.failUnlessTaken(id, target, reason, text);
  const look = async () => {
    if (!id || !agentHooks.deliveries.pending(target, text, id)) return;
    try {
      const pane = await deliveryPane(target, terminal);
      const status = String(pane.agent_status);
      if (promptGuards(agentHooks, target).held() || !["working", "idle", "done"].includes(status)) {
        await fail(UNVERIFIED.needsInput); return;
      }
      if (status === "working") finishedAt = undefined;
      else {
        finishedAt ??= Date.now();
        if (Date.now() - finishedAt >= 30_000) { await observeIdleDelivery(agentHooks, target, terminal, text, id, intervalMs); return; }
      }
      schedule();
    } catch { await fail(UNVERIFIED.terminal).catch(() => undefined); }
  };
  const schedule = () => { const timer = setTimeout(() => void look(), intervalMs); timer.unref?.(); };
  schedule();
}

/** A starting pane has no verified conversation/delivery binding yet, so
 * observe its initial submission without sending delayed keys. */
async function submitStartingPrompt(server: string, target: { workspace: string; tab: string; pane: string }, terminal: unknown, looks = 4, intervalMs = 500): Promise<boolean> {
  for (let look = 0; look < looks; look++) {
    await sleep(intervalMs);
    try {
      const pane = findPane(await snapshot(server), target);
      if (!pane || pane.terminal_id !== terminal) return false;
      if (pane.agent_status === "working") return true;
      if (!["idle", "done"].includes(String(pane.agent_status))) return false;
    } catch { return false; }
  }
  return false;
}

/** One key per character; Herdr's send_keys takes single characters and named
 * keys only, and a tty password read is corrupted by a bracketed paste. */
function secretKeys(text: string): string[] {
  return [...text].map(character => character === " " ? "space" : character);
}

/** Type a secret, then submit it. A chunk that may already have reached the
 * terminal is never resent; the phone is told to check it by hand. */
async function typeSecret(server: string, pane: string, text: string, stillAsked?: () => Promise<void>): Promise<void> {
  const keys = secretKeys(text);
  await stillAsked?.();
  let sent = false;
  for (let index = 0; index < keys.length; index += 32) {
    try {
      await terminalProvider().sendKeys(server, pane, keys.slice(index, index + 32));
      sent = true;
    } catch (error) {
      if (sent) throw new BridgeError(502, "The password may have been typed only partly; check the terminal.");
      throw error;
    }
  }
  try {
    await terminalProvider().sendKeys(server, pane, ["enter"]);
  } catch (error) {
    if (sent) throw new BridgeError(502, "The password may have been typed only partly; check the terminal.");
    throw error;
  }
}

/** A tmux send can spend time behind another paste. Validate again at the
 * front of that queue, after loading the buffer and before touching the pane. */
function promptPane(target: Target | StartingTarget, terminal: unknown, text: string, submit?: "Enter" | "Tab", startingSession?: unknown): Promise<void> {
  const provider = terminalProvider();
  if (terminalKind(target.server) !== "tmux") return submit ? provider.prompt(target.server, target.pane, text, undefined, submit)
    : provider.prompt(target.server, target.pane, text);
  return provider.prompt(target.server, target.pane, text, undefined, submit, async () => {
    const current = "starting" in target ? await validateStartingTarget(target) : await validateTarget(target, false, true);
    if (current.terminal_id !== terminal || ("starting" in target && current.startingSession !== startingSession)) {
      throw new BridgeError(409, "This pane changed. Refresh and try again.", { promptNotSent: true });
    }
  });
}

/** The message's record, on disk before OpenCode gets it: an answer that never comes, or a Hook restart, must not
 * make a retry send the work twice. */
interface ServedReservation { reserve(): Promise<void>; cancel(): void }

/** A prompt for an OpenCode pane the Hook started with its own server: sent
 * over that API into the conversation the TUI shows (a new one, shown first,
 * when it has none) and confirmed by the user turn appearing there. Undefined
 * when the pane has no server entry, the text is a slash command (the TUI's
 * own menus), or nothing reached OpenCode; the caller then types it. */
async function servedPrompt(target: { server: string; pane: string; source: string }, session: string | undefined, text: string, typing: () => void | Promise<void>, sessionBound = false,
  reservation?: ServedReservation): Promise<Json | undefined> {
  if (target.source !== "opencode") return undefined;
  const entry = servedPane(target.server, target.pane);
  if (!entry) return undefined;
  if (entry.api === 2 && (!session || entry.session !== session)) {
    throw new BridgeError(409, "This pane's conversation is not clear. Refresh and try again.", { promptNotSent: true });
  }
  if (text.trim().startsWith("/")) return undefined;
  await typing();
  await reservation?.reserve();
  const sent = await sendServedPrompt(entry, session, text);
  if (!sent.sent) {
    reservation?.cancel();
    if (sent.identityMismatch) throw new BridgeError(409, sent.reason, { promptNotSent: true });
    if (sessionBound) throw new BridgeError(409, "The OpenCode session could not accept the CI hand-off yet.", { code: "hand-off-busy" });
    return undefined;
  }
  return sent.delivered ? { ok: true, delivered: true } : { ok: true, deliveryUncertain: true };
}

/** A known message's reply by its id: `state` plus the legacy flags. */
export function deliveryReply(agentHooks: AgentHooks, id: string, target: Json, text: string): Json | undefined {
  const parsed = z.union([targetSchema, startingTargetSchema]).safeParse(target);
  if (!parsed.success) return undefined;
  if (!agentHooks.deliveries.sameMessage(id, parsed.data, text)) throw new BridgeError(409, "This message id was already used for a different message.");
  const status = agentHooks.deliveries.status(id, parsed.data);
  if (status.state === "unknown") return undefined;
  return { ok: status.state !== "failed", state: status.state, ...(status.state === "delivered" ? { delivered: true } : {}),
    ...(status.state === "queued" ? { queued: true } : {}), ...(status.reason ? { reason: status.reason } : {}) };
}

export async function paneRoute(ctx: PaneRouteContext, url: URL, data: Json, response: ServerResponse, headers: IncomingHttpHeaders = {}, asker: Asker = { signed: false }): Promise<unknown> {
  if (url.pathname === "/v1/prompt/after-turn" || url.pathname.startsWith("/v1/prompt/after-turn/")) {
    if (!ctx.turnQueue) throw new BridgeError(404, "This Hook has no after-turn queue.");
    return turnQueueRoute(ctx.turnQueue, url.pathname, data);
  }
  if (url.pathname === "/v1/prompt/when-back") {
    if (!ctx.limitContinues) throw new BridgeError(404, "This Hook cannot let an agent continue later.");
    // It goes out later in the owner's name, so neither another computer nor an agent may ask for it.
    if (!ownerRequest({ headers }, data)) throw new BridgeError(403, "Only the owner lets an agent continue later.");
    return ctx.limitContinues.set(data);
  }
  // A linked computer reaches this Hook through its peer key, and no Hook-to-Hook
  // flow changes Git or removes worktrees here. Refusing them keeps a peer from
  // discarding or force-removing work directly, past the agents' permission modes.
  // Keep the checkpoint list owner-only as well.
  const gitWrite = isGitWriteRoute(url.pathname);
  if (url.pathname === "/v1/git/host-token" && (headers["x-phren-origin"] !== undefined || data.origin !== undefined)) throw new BridgeError(403, "Only the owner can perform this Git action.");
  if (gitWrite) requireGitWrite(url.pathname, data.expectedRepository, headers, ctx.gitWrites);
  if (headers["x-phren-origin"] === "peer" && checkpointAction(url.pathname) === "list")
    throw new BridgeError(403, "Another computer can't read checkpoints here.");
  if (["/v1/diff", "/v1/git/status", "/v1/git/worktrees"].includes(url.pathname)) {
    return withGitReadDeadline(() => paneRouteOnce(ctx, url, data, response, () => {}, headers));
  }
  if (url.pathname !== "/v1/prompt") return paneRouteOnce(ctx, url, data, response, () => {}, headers, undefined, false, asker);
  // A retried send carries its first attempt's id; the Hook answers it with
  // that attempt's reply instead of typing the message a second time.
  const id = deliveryIdSchema.parse(data.deliveryId);
  if (!id) return paneRouteOnce(ctx, url, data, response, () => {}, headers);
  const scope = promptScope(object(data.target), String(data.text ?? ""));
  // The Hook keeps each message's state by its id (prompt-deliveries.ts), so
  // a retry, even after a Hook restart, answers with where the message is
  // now. Only a failed one is typed again, under the same id.
  const known = deliveryReply(ctx.agentHooks, id, object(data.target), String(data.text ?? ""));
  const once = PromptOnce.forStore(ctx.agentHooks.deliveries);
  if (known && known.state !== "failed") return once.startingReply(id, scope) ?? { ...known, replayed: true };
  return once.run(id, scope, async typing => object(await paneRouteOnce(ctx, url, data, response, typing, headers)),
    () => known?.state === "failed", object(data.target).starting === true);
}

export async function paneRouteOnce(ctx: PaneRouteContext, url: URL, data: Json, response: ServerResponse, typing: () => void | Promise<void>, headers: IncomingHttpHeaders = {}, sessionTerminal?: string, handOff = false, asker: Asker = { signed: false }): Promise<unknown> {
  const { agentHooks, modelSwitcher, settingsSwitcher, permissionModeSwitcher, codexQuestions, sideQuestions } = ctx;
  let result: unknown;
  if (url.pathname === "/v1/git/worktrees/remove/preview" || url.pathname === "/v1/git/worktrees/remove") {
    const worktree = z.string().max(64).parse(data.worktree);
    const { cwd, paneRoot, sessions } = await worktreeRemovalContext(data);
    if (url.pathname.endsWith("/preview")) result = await previewWorktreeRemoval(cwd, worktree, { paneRoot, sessions });
    else result = await removeWorktree(cwd, worktree, z.string().min(1).max(128).parse(data.token), data.expectedRepository, { paneRoot, sessions });
  } else if (url.pathname === "/v1/keys" && object(data.target).starting === true) {
    // A folder-trust or login prompt comes before the agent has a
    // conversation; the phone answers it on the starting binding.
    const target = startingTargetSchema.parse(data.target);
    const pane = await startingPane(target);
    const keys = z.array(z.enum(ANSWER_KEYS)).min(1).max(4).parse(data.keys);
    if (!["blocked", "waiting", "unknown"].includes(String(pane.agent_status)) && !await idleClaudeDialog(target.server, pane, () => promptScreen(target))) throw new BridgeError(409, "This agent is not waiting for an answer.");
    await terminalProvider().sendKeys(target.server, target.pane, keys.map(key => HERDR_KEYS[key] ?? key));
    result = { ok: true };
  } else if (url.pathname === "/v1/secret" && object(data.target).starting === true) {
    // A password the terminal is reading before the agent has a
    // conversation is typed the same way as one after it.
    const target = startingTargetSchema.parse(data.target);
    const pane = await startingPane(target);
    const text = secretText.parse(data.text);
    if (!["blocked", "waiting", "unknown"].includes(String(pane.agent_status))) throw new BridgeError(409, "This agent is not waiting for an answer.");
    await typeSecret(target.server, target.pane, text);
    result = { ok: true };
  } else if (url.pathname === "/v1/prompt/status" && object(data.target).starting === true) {
    const id = deliveryIdSchema.parse(data.deliveryId);
    if (!id) throw new BridgeError(400, "Name the message by its deliveryId.");
    return { ok: true, ...agentHooks.deliveries.status(id, startingTargetSchema.parse(data.target)) };
  } else if (url.pathname === "/v1/prompt" && object(data.target).starting === true) {
    const target = startingTargetSchema.parse(data.target);
    const pane = await validateStartingTarget(target);
    if (typeof pane.startingSession === "string") {
      const resolved = { ...target, session: pane.startingSession };
      modelSwitcher.assertAvailable(resolved); settingsSwitcher.assertAvailable(resolved); sideQuestions.assertAvailable(resolved);
    }
    const text = z.string().min(1).max(32768).refine(t => !/[\x00-\x08\x0b-\x1f\x7f]/.test(t)).parse(data.text);
    refuseWorkingSlash(pane, text);
    await checkPromptDialog(target, pane);
    const id = deliveryIdSchema.parse(data.deliveryId);
    const session = typeof pane.startingSession === "string" ? pane.startingSession : undefined;
    const destination = { ...target, session: session ?? "" };
    const refused = new AbortController();
    // Reserve before either transport can write. A lost reply leaves the
    // reservation intact, including across the transition to a session id.
    if (id) {
      void agentHooks.deliveries.expect(destination, text, 0, refused.signal, id,
        typeof pane.terminal_id === "string" ? pane.terminal_id : undefined, false, promptScope(target, text));
      await agentHooks.deliveries.requireReservation(refused);
    }
    let writing = false;
    const begin = async () => { await typing(); writing = true; };
    try {
      const served = await servedPrompt(target, session, text, begin);
      if (served) {
        if (id) {
          if (served.delivered === true) agentHooks.deliveries.confirmStarting(id, destination);
          else agentHooks.deliveries.queue(id, destination);
          await agentHooks.deliveries.flushForPrompt();
        }
        return served;
      }
      await promptWithStartupRetry(async () => {
        await begin();
        await promptPane(target, pane.terminal_id, text, undefined, pane.startingSession);
      }, async () => {
        writing = false;
        const current = await validateStartingTarget(target);
        if (current.terminal_id !== pane.terminal_id) throw new BridgeError(409, "This agent pane changed. Reopen the chat.");
        if (typeof current.startingSession === "string") {
          const resolved = { ...target, session: current.startingSession };
          modelSwitcher.assertAvailable(resolved); settingsSwitcher.assertAvailable(resolved); sideQuestions.assertAvailable(resolved);
        }
        refuseWorkingSlash(current, text);
        await checkPromptDialog(target, current);
      });
    } catch (error) {
      const unsent = !writing || agentNotReady(error) || herdrRefused(error) || (error instanceof BridgeError && error.details?.promptNotSent === true);
      if (id) {
        if (unsent) refused.abort();
        else agentHooks.deliveries.queue(id, destination);
        await agentHooks.deliveries.flushForPrompt();
      }
      if (unsent && error instanceof BridgeError) throw new BridgeError(error.status, error.message, { ...error.details, promptNotSent: true });
      throw error;
    }
    if (id) agentHooks.deliveries.queue(id, destination);
    // Observe a fresh Claude pane without adding keys to its initial send;
    // a slash command opens a menu and needs no submission observation.
    const submitted = target.source !== "claude" || text.trim().startsWith("/")
      || await submitStartingPrompt(target.server, target, pane.terminal_id);
    if (!submitted) result = { ok: true, deliveryUncertain: true, unsubmitted: true };
    else {
      // A first prompt may create its transcript immediately. Recheck the
      // terminal/process binding, not the absence of a session. Never retry.
      let confirmed = false;
      try {
        const current = findPane(await snapshot(target.server), target);
        confirmed = !!current && current.terminal_id === pane.terminal_id && (await paneChatState(target.server, current)).startingToken === target.startingToken;
      } catch { /* Already delivered; an uncertain reply must not resend. */ }
      result = { ok: true, ...(!confirmed ? { deliveryUncertain: true } : {}) };
    }
  } else {
  const target = targetSchema.parse(data.target);
  // These handlers verify the request against the complete target themselves.
  // A Codex app-server may be waiting before its TUI has even attached.
  if (target.source === "codex" && url.pathname === "/v1/questions/answer" && String(data.toolUseId).startsWith("request:")) {
    await codexQuestions.answer(target, data);
    return { ok: true };
  }
  if (target.source === "codex" && url.pathname === "/v1/approvals/answer" && z.string().uuid().safeParse(data.actionId).success) {
    await agentHooks.answer(target, String(data.actionId), data.decision, data.updatedInput);
    return { ok: true };
  }
  // Uploads store bytes without answering or interrupting the agent.
  // They still require fresh identity, just like prompt mutations.
  const sendsInput = ["/v1/prompt", "/v1/prompt/queue", "/v1/keys", "/v1/secret", "/v1/model", "/v1/settings", "/v1/agents/permission-mode"].includes(url.pathname);
  const assertAvailable = () => {
    modelSwitcher.assertAvailable(target); settingsSwitcher.assertAvailable(target); permissionModeSwitcher.assertAvailable(target); sideQuestions.assertAvailable(target);
  };
  if (sendsInput) assertAvailable();
  // A key press is how a prompt the agent draws in its terminal gets
  // answered, so keys are the one input allowed while the agent is
  // blocked or waiting; the status check below is theirs alone.
  const pane = await validateTarget(target, false, sendsInput || url.pathname === "/v1/upload" || url.pathname === "/v1/upload/part");
  if (sendsInput) assertAvailable();
  const codexHandOff = handOff && target.source === "codex" && typeof data.text === "string"
    && !data.text.trimStart().startsWith("/") && !String(data.deliveryId).startsWith("move-");
  const server = codexHandOff ? codexServers.forTarget(target) : undefined;
  const activeTurn = server?.activeTurn;
  const steering = codexHandOff && (pane.agent_status === "working" || !!activeTurn);
  const automatic = codexHandOff && automaticHandOff(data.deliveryId);
  const busyHandOff = (message: string) => new BridgeError(409, message, { code: "hand-off-busy" });
  if (steering || automatic) {
    const guards = promptGuards(agentHooks, target);
    if (guards.held()) throw busyHandOff("Codex is waiting for an approval or answer before it can take a hand-off.");
    if (steering && server && !activeTurn) throw busyHandOff("Codex is busy but has not reported an active turn id.");
    if (!server) {
      // No input has been written. Retry on a later queue sweep if the pane
      // is still drawing, the screen read failed or a dialog appeared.
      const screen = await guards.screen().catch(() => undefined);
      if (!screen || guards.held() || (steering && !codexQueueReady(screen))) {
        throw busyHandOff("Cannot verify that the busy Codex composer is ready for input.");
      }
      try { assertComposerReady(screen, "send the hand-off"); }
      catch (error) {
        // A person can act on a draft refusal. System notices must wait for
        // the draft to clear, including if the turn ends in the meantime.
        if (!(error instanceof BridgeError) || (!automatic && error.details?.code === "terminal-draft")) throw error;
        throw busyHandOff(error.message);
      }
    }
  }
  const prepareAddressed = sessionTerminal === undefined ? typing : async () => {
    await typing();
    try {
      const current = await validateTarget(target, false, true);
      if (current.terminal_id !== sessionTerminal) throw new BridgeError(409, "This agent's terminal changed before the CI hand-off.");
      assertAvailable();
      if (!await takesPrompt(target.server, current, target.session, promptGuards(agentHooks, target))) {
        throw new BridgeError(409, "The worker is busy; the hand-off remains queued.", { code: "hand-off-busy" });
      }
    } catch (error) {
      if (error instanceof BridgeError) throw new BridgeError(error.status, error.message, { ...error.details, promptNotSent: true });
      throw error;
    }
  };
  if (url.pathname === "/v1/prompt") {
    // A waiting agent takes typed text only when nothing structured
    // is pending there: an approval the Hook holds or saw, or a
    // status Herdr cannot read. Otherwise the answer keys are the way.
    const status = String(pane.agent_status);
    // A Claude lead waiting on its background agents takes a prompt though Herdr reads it working (`takesPrompt`);
    // a hand-off may also go into Claude's own queue mid-turn (`takesHandOff`).
    const takes = handOff && !String(data.text).trimStart().startsWith("/") ? takesHandOff : takesPrompt;
    if (data.hookQueued === true) {
      const guards = promptGuards(agentHooks, target);
      // Check the suggestion and dialog against the same pre-paste screen.
      let visible: Promise<string> | undefined;
      const screen = () => visible ??= guards.screen();
      if (!steering && !await takes(target.server, pane, target.session, { ...guards, screen })) {
        throw new BridgeError(409, "The worker is busy; the hand-off remains queued.", { code: "hand-off-busy" });
      }
      if (target.source === "claude" && typeof data.text === "string" && relaysSuggestion(await screen().catch(() => ""), data.text)) {
        throw new BridgeError(409, "That text is Claude's own suggested next prompt, drawn dim in the agent's empty input box. The owner did not send it, so it was not typed.", { code: "prompt-suggestion" });
      }
    } else await checkPromptDialog(target, pane);
    if (status === "unknown" || (["blocked", "waiting"].includes(status) && (agentHooks.approval(target) || agentHooks.terminalPrompt(target) || agentHooks.servedQuestion(target)))) {
      throw new BridgeError(409, "This agent needs input in the terminal first.");
    }
    const text = typeof data.text === "string" && data.text && data.text.length <= 32768 && !/[\x00-\x08\x0b-\x1f\x7f]/.test(data.text) ? data.text : undefined;
    const servedId = deliveryIdSchema.parse(data.deliveryId), notSent = new AbortController();
    const served = text === undefined ? undefined : await servedPrompt(target, target.session, text, prepareAddressed, sessionTerminal !== undefined, {
      async reserve() {
        if (!servedId || !text) return;
        void agentHooks.deliveries.expect(target, text, 0, notSent.signal, servedId, typeof pane.terminal_id === "string" ? pane.terminal_id : undefined, sessionTerminal !== undefined);
        await agentHooks.deliveries.requireReservation(notSent);
      },
      cancel: () => notSent.abort(),
    });
    if (served && !served.delivered && servedId) {
      if (agentHooks.deliveries.status(servedId, target).state === "delivered") return { ok: true, delivered: true, state: "delivered" };
      agentHooks.deliveries.queue(servedId, target);
      return { ...served, state: "queued" };
    }
    if (served?.delivered && text) {
      const id = servedId;
      if (sessionTerminal === undefined) agentHooks.deliveries.delivered(id, target, text);
      else agentHooks.deliveries.delivered(id, target, text, true);
    }
    if (served) return served;
  }
  if (url.pathname === "/v1/prompt") {
    const text = z.string().min(1).max(32768).refine(t => !/[\x00-\x08\x0b-\x1f\x7f]/.test(t)).parse(data.text);
    // Herdr types into the pane; the agent that receives the text
    // confirms or refuses it through its UserPromptSubmit hook, by
    // conversation. That is the binding Herdr's own API lacks.
    // A working agent queues typed text and submits it when its turn
    // ends, which can be minutes away; waiting for that only delays
    // the phone. The record still guards the paste for ten minutes.
    // Claude Code is the exception: it takes a message typed mid-turn at
    // once and runs UserPromptSubmit about a third of a second later, so a
    // busy Claude gets the idle wait and the phone a confirmed delivery.
    refuseWorkingSlash(pane, text, target.source);
    if (sideQuestionText(target.source, text) !== undefined) {
      // Claude's `/btw` runs beside the turn and never reaches the transcript:
      // the Hook reads its panel and the answer arrives as a side-answer frame.
      await typing();
      return { ok: true, delivered: true, sideQuestion: await sideQuestions.ask(target, pane, text) };
    }
    if (target.source === "codex" && /^\s*\/model\s+\S/i.test(text)) throw new BridgeError(422, "Use the model picker to switch Codex models.");
    // A Codex pane on the Hook's own app-server takes the prompt on its
    // thread, as the TUI takes Enter: steered into a running turn, else a new
    // turn; nothing is typed. The turn id only says Codex has it: the model
    // reads it at its next step, possibly after a long tool call, and Codex's
    // UserPromptSubmit says when. Until then it is queued, like typed text. A slash
    // command is the TUI's own and is still typed. An unreachable server
    // sent nothing, so the pane is typed into instead; a request that may
    // have reached it is reported uncertain and never retried.
    const owned = codexHandOff ? server : text.trim().startsWith("/") ? undefined : codexServers.forTarget(target);
    if (owned) {
      await prepareAddressed();
      const id = deliveryIdSchema.parse(data.deliveryId), refused = new AbortController();
      // An idle thread starts the turn and confirms in about two seconds; a
      // running one takes the text only after its current step.
      const delivery = [target, text, owned.activeTurn ? 300 : 4_000, refused.signal, id, typeof pane.terminal_id === "string" ? pane.terminal_id : undefined] as const;
      const taken = sessionTerminal === undefined ? agentHooks.deliveries.expect(...delivery) : agentHooks.deliveries.expect(...delivery, true);
      if (id) await agentHooks.deliveries.requireReservation(refused);
      try {
        const { turnId } = activeTurn ? await codexServers.steerActive(owned, target.session, activeTurn, text)
          : sessionTerminal === undefined && !handOff ? await codexServers.send(owned, text) : await codexServers.send(owned, text, target.session);
        if (await taken === "delivered") return { ok: true, delivered: true, state: "delivered", turnId };
        if (id) agentHooks.deliveries.queue(id, target);
        return { ok: true, queued: true, ...(id ? { state: "queued" } : {}), turnId };
      } catch (error) {
        if (error instanceof AppServerRpcError) {
          refused.abort();
          // The turn can end between lookup and steer. An explicit refusal
          // confirms no input was accepted, so an automatic report can wait.
          if (automatic) throw busyHandOff(error.message);
          throw new BridgeError(409, `Codex refused the message: ${error.message}`, { promptNotSent: true });
        }
        if (error instanceof CodexServerUnavailable) {
          refused.abort();
          if (automatic) throw busyHandOff(error.message);
          if (steering) throw new BridgeError(409, error.message, { promptNotSent: true });
        }
        else { if (id) agentHooks.deliveries.queue(id, target); return { ok: true, deliveryUncertain: true, ...(id ? { state: "queued" } : {}) }; }
      }
    }
    if (sessionTerminal !== undefined) {
      if (owned) throw new BridgeError(409, "The Codex session could not accept the CI hand-off yet.", { code: "hand-off-busy" });
      throw new BridgeError(422, "This agent has no session-addressed transport for CI hand-offs.");
    }
    const deliveryId = deliveryIdSchema.parse(data.deliveryId);
    let busy = String(pane.agent_status) === "working";
    let outcome: DeliveryOutcome | "unsubmitted" = await promptWithStartupRetry(async () => {
      const refused = new AbortController();
      const expected = agentHooks.deliveries.expect(target, text, busy && target.source !== "claude" ? 300 : 1_500, refused.signal, deliveryId,
        typeof pane.terminal_id === "string" ? pane.terminal_id : undefined);
      if (deliveryId) await agentHooks.deliveries.requireReservation(refused);
      let typed = false;
      try {
        await typing();
        if (steering || automatic) {
          // A screen read and the durable reservation both yield to pane changes.
          const current = await validateTarget(target, true, true).catch(() => undefined);
          if (!current && automatic) throw busyHandOff("Cannot verify the Codex terminal for the hand-off yet.");
          if (!current || current.terminal_id !== pane.terminal_id) {
            throw new BridgeError(409, "Cannot confirm the same Codex terminal is ready for the hand-off.", { promptNotSent: true });
          }
          if (promptGuards(agentHooks, target).held()) throw busyHandOff("Codex is waiting for an approval or answer.");
        }
        if (await leaveClaudeSubagentView(agentHooks, target)) await checkPromptDialog(target, pane, data.hookQueued === true);
        typed = true;
        // The normal terminal submit is Enter, which steers Codex. Tab defers until the turn ends.
        const submit = handOff && target.source === "claude" && !text.trim().startsWith("/") ? "Enter" : undefined;
        await promptPane(target, pane.terminal_id, text, submit);
      } catch (error) {
        // Nothing reached the pane: the reservation failed first, the agent was not ready, or Herdr refused the
        // request (its `agent.prompt` is one call). The record goes, or it would hold the pane's hand-offs.
        if (!typed || agentNotReady(error) || herdrRefused(error) || (error instanceof BridgeError && error.details?.promptNotSent === true)) refused.abort();
        if (agentNotReady(error) || herdrRefused(error)) {
          const refusal = error as BridgeError;
          throw new BridgeError(refusal.status, refusal.message, { ...refusal.details, promptNotSent: true });
        }
        throw error;
      }
      return expected;
    }, async () => {
      // The same conversation can move to another terminal instance. A
      // retry must retain both bindings and all input reservations.
      const current = await validateTarget(target, true, true);
      if (current.terminal_id !== pane.terminal_id) throw new BridgeError(409, "This agent pane changed. Reopen the chat.");
      modelSwitcher.assertAvailable(target); settingsSwitcher.assertAvailable(target); sideQuestions.assertAvailable(target);
      refuseWorkingSlash(current, text, target.source);
      await checkPromptDialog(target, current);
      busy = String(current.agent_status) === "working";
    }, data.hookQueued === true ? 0 : 20_000);
    // Only Claude confirms plain prompts through its hook, and a slash
    // command opens a menu that a second Enter would answer.
    if (outcome === "pending" && target.source === "claude" && !text.trim().startsWith("/")) {
      if (!busy) outcome = await observeIdleDelivery(agentHooks, target, pane.terminal_id, text, deliveryId);
      // A working Claude moves a submitted message out of its input box at once. One still there was never sent.
      else if (handOff && deliveryId && await leftInInputBox(agentHooks, target, text)) {
        outcome = await agentHooks.deliveries.failUnlessTaken(deliveryId, target, ENTER_NOT_TAKEN) ? "delivered" : "unsubmitted";
      } else followQueuedDelivery(agentHooks, target, pane.terminal_id, text, deliveryId);
    }
    if (deliveryId && target.source === "claude" && outcome !== "delivered") retryAfterSubagentView(agentHooks, target, pane.terminal_id, text, deliveryId);
    // A bare slash command opens the agent's own menu; the phone may
    // walk it with keys for the next half minute. The command rides
    // along so a Codex /permissions walk can find its confirmation.
    if (/^\/[a-z][a-z0-9_-]*$/i.test(text.trim())) agentHooks.menuOpened(target, text.trim());
    if (outcome === "delivered") result = { ok: true, delivered: true, state: "delivered" };
    else if (outcome === "unsubmitted") {
      const failed = deliveryId ? agentHooks.deliveries.status(deliveryId, target) : undefined;
      const reason = failed?.state === "failed" && failed.reason ? failed.reason : "The agent did not take the message; it may still be in its input line.";
      if (deliveryId) agentHooks.deliveries.fail(deliveryId, target, reason);
      result = { ok: true, deliveryUncertain: true, unsubmitted: true, ...(deliveryId ? { state: "failed", reason } : {}) };
    } else {
      // The agent has not submitted it yet: a busy agent holds typed input
      // until its turn ends. The record is bound to the pane, so whichever
      // conversation is there then takes it, and the Hook fails it loudly if
      // the agent closes, restarts or ends its turn without it. A failed
      // identity probe still says deliveryUncertain to phones without
      // `paneDeliveries`. Never retried here.
      let confirmed = false;
      try {
        const current = findPane(await snapshot(target.server), target);
        confirmed = !!current && current.terminal_id === pane.terminal_id && await paneIdentity(target.server, current, true) === target.session;
      } catch { /* No reliable post-delivery identity. */ }
      // The hook can take it while the identity probe runs.
      const late = deliveryId ? agentHooks.deliveries.status(deliveryId, target).state : "unknown";
      if (late === "delivered") result = { ok: true, delivered: true, state: "delivered" };
      else {
        if (deliveryId) agentHooks.deliveries.queue(deliveryId, target);
        result = { ok: true, ...(!confirmed ? { deliveryUncertain: true } : { queued: true }), ...(deliveryId ? { state: "queued" } : {}) };
      }
    }
  } else if (url.pathname === "/v1/prompt/status") {
    // Asked by the phone's own delivery id, so no text is matched again.
    const id = deliveryIdSchema.parse(data.deliveryId);
    if (!id) throw new BridgeError(400, "Name the message by its deliveryId.");
    // Bound to the pane: the conversation that took it may be a newer one.
    result = { ok: true, ...agentHooks.deliveries.status(id, target) };
  } else if (url.pathname === "/v1/prompt/queue") {
    // The messages a busy agent holds in its own queue: sent to the running
    // turn now, or withdrawn unsent. Only Claude Code's queue can be reached;
    // a pane the Hook types into for any other harness has none it can act on.
    // The owner's words: neither an agent nor a peer computer may send or
    // discard a pane's queue.
    if (!ownerRequest({ headers }, data)) throw new BridgeError(403, "Only the owner sends or cancels queued messages, from the phone.");
    const action = z.enum(["send-now", "withdraw"]).parse(data.action);
    if (target.source !== "claude") throw new BridgeError(409, "Only Claude Code's queued messages can be sent now or withdrawn.", { code: "queue-unsupported" });
    const guards = promptGuards(agentHooks, target);
    const transcript = await targetTranscriptPath(target);
    result = await claudeQueueAction(action, String(pane.agent_status), { held: guards.held!, screen: guards.screen!,
      transcript: () => transcriptTail(transcript), sendKeys: keys => terminalProvider().sendKeys(target.server, target.pane, keys), sleep: ms => sleep(ms) });
  } else if (url.pathname === "/v1/side-question/dismiss") {
    result = sideQuestions.dismiss(target, z.string().uuid().parse(data.id));
  } else if (url.pathname === "/v1/model") {
    result = await modelSwitcher.switch(target, data);
  } else if (url.pathname === "/v1/settings") {
    result = await settingsSwitcher.switch(target, data);
  } else if (url.pathname === "/v1/agents/permission-mode") {
    // The owner's own choice from the phone: no authority ceiling applies.
    // An agent's call carries its pane as `origin`, a peer computer's
    // arrives through its key's scope, and both are refused, so neither can
    // raise a pane's mode past its ceiling.
    refuseAgentOrigin(ownerRequest({ headers }, data) ? undefined : data.origin ?? "peer");
    result = await permissionModeSwitcher.set(target, z.enum(PERMISSION_MODE_VALUES).parse(data.mode));
  } else if (url.pathname === "/v1/keys" && (await sameTerminalPrompt(agentHooks, target, data.promptId), await agentHooks.servedKeys(target,
    z.array(z.enum(ANSWER_KEYS)).min(1).max(4).parse(data.keys), String(pane.agent_status), { promptId: promptIdSchema.parse(data.promptId) }))) {
    // A served OpenCode pane: Esc aborts its turn or declines its question,
    // a digit answers its question, over its own API.
    result = { ok: true };
  } else if (url.pathname === "/v1/keys") {
    const keys = z.array(z.enum(ANSWER_KEYS)).min(1).max(4).parse(data.keys);
    const status = String(pane.agent_status), menu = agentHooks.menuOpen(target);
    // A prompt the Hook itself saw go by (a permission request it could
    // not hold) is being answered even when Herdr reads the pane as
    // working or idle; Herdr's status lags the agent's own dialog.
    const holding = menu || !!agentHooks.terminalPrompt(target) || await idleClaudeDialog(target.server, pane, () => promptScreen(target));
    // Esc on a question the Hook still holds declines it at once, whatever
    // Herdr reads the pane as: an esc typed into the held pane does nothing.
    const cancelled = keys.every(key => key === "Escape") && agentHooks.cancelHeldQuestion(target);
    // Escape interrupts a working agent. Everything else answers a
    // prompt the agent is holding: a menu, a y/n, a trust question.
    if (!cancelled && !holding && (keys.every(key => key === "Escape") ? !["working", "blocked", "waiting", "unknown"].includes(status)
      : !["blocked", "waiting", "unknown"].includes(status))) throw new BridgeError(409, keys.every(key => key === "Escape") ? "This agent is no longer working." : "This agent is not waiting for an answer.");
    // Esc on a working Codex pane the Hook runs on its own app-server:
    // decline the thread's parked requests, then interrupt the turn.
    const owned = !cancelled && !holding && keys.every(key => key === "Escape") ? codexServers.forTarget(target) : undefined;
    if (cancelled) {
      result = { ok: true };
    } else if (owned && await codexServers.interrupt(owned).catch(() => false)) {
      agentHooks.clearTerminalPrompt(target);
      result = { ok: true, interrupted: true };
    // An older phone answers a released AskUserQuestion one question at
    // a time with its digits; the Hook walks that question in the pane
    // and submits the set after the last.
    } else if (await agentHooks.answerReleasedQuestion(target, keys)) {
      result = { ok: true };
    } else {
      // Keyless choices move and verify the highlight before Enter;
      // the phone sends the option identifier through the same route.
      const answerKeys = await agentHooks.dialogAnswerKeys(target, keys);
      // Reaching a keyless row takes a moment: look once more right before the key that answers.
      await sameTerminalPrompt(agentHooks, target, data.promptId);
      await terminalProvider().sendKeys(target.server, target.pane, answerKeys.map(key => HERDR_KEYS[key] ?? key));
      // A remembered prompt is answered by any key but a cursor move; the
      // menu window stays open through Enter because some choices (Codex
      // full access) open a second confirmation the Hook now walks itself.
      if (keys.some(key => key !== "Up" && key !== "Down" && key !== "Tab")) { agentHooks.promptAnswered(target); agentHooks.clearTerminalPrompt(target); agentHooks.releaseChoice(target); }
      if (keys.includes("Escape")) agentHooks.menuClosed(target);
      // Enter on Codex's /permissions menu may open "Enable full access?".
      // Watch the pane's lines for it, answer its visible option, and only
      // then close the window; a prompt that never arrives is reported as
      // still waiting with the visible text for the phone's question card.
      if (answerKeys.includes("Enter") && menu && target.source === "codex"
        && (agentHooks.menuCommand(target) ?? "").toLowerCase() === "/permissions") {
        const walk = await agentHooks.walkMenuConfirmation(target);
        result = { ok: true, ...(walk.menuClosed ? { menuClosed: true } : {}),
          ...(walk.waiting ? { waiting: walk.waiting } : {}) };
      } else result = { ok: true };
    }
  } else if (url.pathname === "/v1/secret") {
    // A password the terminal is reading (sudo, a login) cannot be
    // pasted: bracketed paste corrupts a tty read, so it is typed a
    // character at a time. The Hook never logs, echoes or stores it.
    const text = secretText.parse(data.text);
    if (!["blocked", "waiting", "unknown"].includes(String(pane.agent_status))) throw new BridgeError(409, "This agent is not waiting for an answer.");
    const promptId = promptIdSchema.parse(data.promptId);
    await typeSecret(target.server, target.pane, text, () => sameTerminalPrompt(agentHooks, target, promptId));
    agentHooks.promptAnswered(target);
    agentHooks.clearTerminalPrompt(target);
    result = { ok: true };
  } else if (url.pathname === "/v1/upload") {
    const { name, bytes } = uploadBody(data);
    result = { ok: true, path: await saveUpload(target.session, name, bytes) };
  } else if (url.pathname === "/v1/upload/part") {
    result = await saveUploadPart(target.session, uploadPartBody(data));
  } else if (url.pathname === "/v1/web-servers/session") {
    // This session's own servers only; the machine-wide list is /v1/web-servers.
    result = await sessionWebServers(target, pane);
  } else if (url.pathname === "/v1/diff") {
    const child = z.string().regex(/^[a-f0-9]{32}$/).optional().parse(data.child);
    if (data.worktree !== undefined) {
      // Another worktree of the pane's repository: the whole checkout.
      result = await repositoryDiff(await gitRepository(pane, target, data.child, data.worktree), [], []);
    } else if (child !== undefined) {
      result = await repositoryDiff(await gitRepository(pane, target, child), [], []);
    } else {
      const cwd = await trustedDirectory(pane), paths = z.array(z.string().max(4096)).max(24).optional().parse(data.paths) ?? [];
      const abort = new AbortController();
      response.once("close", () => { if (!response.writableEnded) abort.abort(); });
      const allowed = paths.length ? await agentHooks.changes.recordedPaths(`${target.source}:${target.session}`) : [];
      if (paths.length) {
        try { allowed.push(...await conversationNamedPaths(await targetTranscriptPath(target), target.source, cwd, abort.signal)); }
        catch { abort.signal.throwIfAborted(); /* Missing transcripts grant no extra paths; recorded scope still works. */ }
      }
      result = await repositoryDiff(cwd, paths, allowed);
    }
  }
  else if (url.pathname === "/v1/files/write") {
    // The desktop editor's save, inside the pane's repository (or a child's worktree).
    const cwd = await gitRepository(pane, target, data.child, data.worktree);
    const repository = await gitRoot(cwd);
    if (!repository) throw new BridgeError(409, "This pane is not in a project repository.");
    result = await writeRepoFile(repository, z.string().max(4096).parse(data.path), z.string().parse(data.content),
      data.version === undefined ? undefined : z.string().max(200).parse(data.version));
  }
  else if (url.pathname === "/v1/files/list") {
    // Every file path in the repository, for the desktop editor's quick open.
    const repository = await gitRoot(await gitRepository(pane, target, data.child, data.worktree));
    if (!repository) throw new BridgeError(409, "This pane is not in a project repository.");
    result = await listRepositoryFiles(repository);
  }
  else if (url.pathname === "/v1/files/search") {
    // The desktop editor's find in files, over the same repository.
    const repository = await gitRoot(await gitRepository(pane, target, data.child, data.worktree));
    if (!repository) throw new BridgeError(409, "This pane is not in a project repository.");
    result = await searchRepository(repository, fileSearchSchema.parse({
      query: data.query, versions: data.versions, regex: data.regex, caseSensitive: data.caseSensitive, wholeWord: data.wholeWord, include: data.include, limit: data.limit,
    }));
  }
  else if (url.pathname.startsWith("/v1/git/")) {
    // Git routes read the pane's repository, or a spawned child's own
    // worktree, exactly as /v1/diff resolves it.
    const checkpoint = checkpointAction(url.pathname);
    if (checkpoint && (data.child !== undefined || data.worktree !== undefined)) throw new BridgeError(400, "Checkpoints belong to the pane checkout; child and worktree selectors are unsupported.");
    let cwd = await gitRepository(pane, target, data.child, data.worktree);
    if (isGitWriteRoute(url.pathname)) cwd = requireGitCheckout(await gitRoot(cwd), data.expectedRepository);
    if (checkpoint) result = await checkpointRoute(cwd, target, checkpoint, data,
      async () => {
        const current = await validateTarget(target, false, true);
        if (await gitRoot(await trustedDirectory(current)) !== await gitRoot(cwd)) throw new BridgeError(409, "This pane’s checkout changed. Refresh Changes before writing.", { code: "git-checkout-changed" });
        return current;
      });
    else if (url.pathname === "/v1/git/status") result = await gitStatus(cwd, z.string().min(1).max(4096).optional().parse(data.untrackedPath));
    else if (url.pathname === "/v1/git/worktrees") result = await gitWorktrees(cwd, await worktreeWorkers(target));
    else if (url.pathname === "/v1/git/log") result = await gitLog(cwd, z.coerce.number().int().min(1).max(200).optional().parse(data.limit) ?? 60, z.string().min(1).max(512).optional().parse(data.ref));
    else if (url.pathname === "/v1/git/branches") result = await gitBranches(cwd);
    else if (url.pathname === "/v1/git/pulls") {
      const own = await gitPulls(cwd), current = own.current as Json | null;
      const pulls = ctx.pullWatches && current ? { ...own, watch: await ctx.pullWatches.view(own.remote, current.number, target).catch(() => undefined) } : own;
      result = data.mergeRule === true ? { ...pulls, mergeAllowed: await automaticMergeAllowed(pulls.remote) } : pulls;
    }
    else if (url.pathname === "/v1/git/tree") result = await gitTree(cwd, z.string().max(4096).optional().parse(data.path) ?? "", z.boolean().optional().parse(data.ignored) ?? false);
    else if (url.pathname === "/v1/git/stage") result = await gitStage(cwd, data.paths, z.boolean().optional().parse(data.confirmBulk) ?? false);
    else if (url.pathname === "/v1/git/unstage") result = await gitUnstage(cwd, data.paths);
    else if (url.pathname === "/v1/git/discard") result = await gitDiscard(cwd, data.paths, data.fingerprints);
    else if (url.pathname === "/v1/git/commit") result = await gitCommit(cwd, data.message, data.indexTree);
    else if (url.pathname === "/v1/git/push") result = await gitPush(cwd, data.confirmDefault, data.pushReview, publishExpectation(data));
    else if (url.pathname === "/v1/git/pr") result = await gitPullRequest(cwd, data.draft, publishExpectation(data), requestFields(data), data.expectedAccount);
    else if (url.pathname === "/v1/git/pr/merge") result = await gitMergeRequest(cwd, data);
    else if (url.pathname === "/v1/git/pr/watch") {
      if (!ctx.pullWatches) throw new BridgeError(404, "Watch is not available on this computer.");
      const asked = z.object({ number: z.number().int().positive(), on: z.boolean(), expectedRemote: z.string().min(1).max(1024) }).parse({ number: data.number, on: data.on, expectedRemote: data.expectedRemote });
      result = { ok: true, watch: await ctx.pullWatches.set(cwd, target, pane.terminal_id, { number: asked.number, on: asked.on, remote: asked.expectedRemote }) };
    }
    else if (url.pathname === "/v1/git/host-token") result = await gitHostToken(cwd, data, asker);
    else if (url.pathname === "/v1/git/show") result = await gitShow(cwd, data.sha);
    else if (url.pathname === "/v1/git/branch-diff") result = await gitBranchDiff(cwd);
    else if (url.pathname === "/v1/git/checkout") result = await gitCheckout(cwd, data);
    else if (url.pathname === "/v1/git/fetch") result = await gitFetch(cwd);
    else if (url.pathname === "/v1/git/pull") result = await gitPull(cwd);
    else if (url.pathname === "/v1/git/file") result = await gitFile(cwd, data.ref, data.path);
    else if (url.pathname === "/v1/git/apply") result = await gitApply(cwd, data.patch, data.reverse);
    else if (url.pathname === "/v1/git/session-changes") {
      // This conversation's own recorded edits, in the repository the route resolved.
      const root = await gitRoot(cwd);
      if (!root) throw new BridgeError(409, "This pane is not in a Git repository.", { code: "git-not-repository" });
      const history = await agentHooks.changes.history(`${target.source}:${target.session}`);
      if (data.lastTurn === true) {
        const record = await paneTurnRecord(target.server, pane, target.session), rows = lastTurn(history, record?.prompt?.at);
        result = { ...sessionChanges(root, rows ?? []), turnStartedAt: rows ? record!.prompt!.at : null };
      } else result = sessionChanges(root, history);
    }
    else throw new BridgeError(404, "Unknown Phren Hook route.");
  }
  else if (url.pathname === "/v1/approvals/answer") {
    const actionId = target.source === "opencode"
      ? z.string().regex(/^[A-Za-z0-9_]{1,200}$/).parse(data.actionId)
      : z.union([z.string().uuid(), z.string().regex(/^dialog-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)]).parse(data.actionId);
    await agentHooks.answer(target, actionId, data.decision, data.updatedInput); result = { ok: true };
  } else if (url.pathname === "/v1/questions/answer") {
    // Only a Codex answer can carry the phone's uploads (codex-questions).
    await sameTerminalPrompt(agentHooks, target, data.promptId);
    if (target.source !== "codex" && Array.isArray(data.attachments) && data.attachments.length) throw new BridgeError(400, "This question takes no attachments.");
    if (target.source === "claude") {
      // Claude's AskUserQuestion, answered in its terminal dialog: the
      // phone names the questions it shows, and the Hook answers only a
      // pane that is drawing exactly those.
      const { questions, answers } = claudeQuestionAnswer(data);
      // A phone that does not know the call's id sends a fixed name, which says nothing.
      if (typeof data.toolUseId === "string" && data.toolUseId.startsWith("toolu_")) {
        const left = await targetTranscriptPath(target).then(file => claudeQuestionLeft(file, data.toolUseId as string)).catch(() => false);
        if (left) throw new BridgeError(409, "Claude has moved on from this question. Nothing was sent; check what it asks now.", { code: "question-not-shown" });
      }
      await agentHooks.answerClaudeQuestions(target, questions, answers);
    } else if (target.source === "opencode") {
      // A served OpenCode pane's question, answered over its own API.
      const { questions, answers } = claudeQuestionAnswer(data);
      await agentHooks.answerServedQuestion(target, questions, answers, typeof data.toolUseId === "string" ? data.toolUseId : undefined);
    } else await codexQuestions.answer(target, data);
    result = { ok: true };
  }
  else throw new BridgeError(404, "Unknown Phren Hook route.");
  }
  return result;
}
