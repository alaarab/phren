import { readTurnFault } from "./turn-fault.js";
import { stat } from "node:fs/promises";
import { WebSocket } from "ws";
import { z } from "zod";
import { logger } from "../logger.js";
import type { AgentHooks } from "./agent-hooks.js";
import { queuedQuestion, threadHealth } from "./codex-threads.js";
import { openingPane, SNAPSHOT_SHARE_MS, trustedDirectory, validateTarget } from "./herdr.js";
import { repositoryBranch } from "./projects.js";
import { BridgeError, type Json, MAX_FRAME, object, type Provider, type Target, targetFromURL } from "./protocol.js";
import type { CodexQuestions } from "./questions.js";
import type { HookInfo } from "./server-routes.js";
import type { SideQuestions } from "./side-questions.js";
import { claudeInputState } from "./claude-input-state.js";
import { availablePaneEvidence, effectivePaneEvidence } from "./session-evidence.js";
import { paneRecord, resolveEffectiveStatus } from "./session-activity.js";
import { turnPhase } from "./turn-records.js";
import { TranscriptPreviewStream } from "./transcript-preview.js";
import { childAgentTree, listedChildAgent, refreshTranscript, targetTranscriptPath, TranscriptReader } from "./transcripts.js";
import type { ModuleSnapshot } from "../modules/runtime.js";
import { countTick } from "./metrics.js";
import { approvalSummary } from "./approval-summary.js";
import { codexServers } from "./codex-servers.js";
import { settingsCapabilities, type SettingsSwitcher } from "./settings-switch.js";

/** The WebSocket transcript and status streams: the backlog, appended rows and
 * previews on a tick loop, older pages on request, and the pane's status. */

export interface StreamContext {
  modules: ModuleSnapshot;
  agentHooks: AgentHooks;
  codexQuestions: CodexQuestions;
  sideQuestions?: SideQuestions;
  settingsSwitcher?: SettingsSwitcher;
  info: HookInfo;
  activeCapabilities: Record<string, unknown>;
}

export type TranscriptStreams = ReturnType<typeof transcriptStreams>;

function send(socket: WebSocket, frame: unknown) {
  if (socket.readyState !== WebSocket.OPEN) return;
  const data = JSON.stringify(frame);
  if (Buffer.byteLength(data) > MAX_FRAME || socket.bufferedAmount > MAX_FRAME) { socket.close(1009, "Reconnect to resume the conversation"); return; }
  socket.send(data);
}

/**
 * Why a transcript or status stream closed. Only a real target change (the
 * 409 validation) says the conversation changed; I/O, parse and git failures
 * keep their own words, with absolute paths cut to their last component and
 * the reason bounded to WebSocket's 123-byte close limit.
 */
export function streamCloseReason(error: unknown): string {
  if (error instanceof BridgeError && error.status === 409) return "The conversation changed; refresh";
  const code = (error as NodeJS.ErrnoException)?.code;
  const first = (error instanceof Error ? error.message : String(error)).split("\n")[0]
    .replace(/[\x00-\x1f\x7f]/g, " ").replace(/(?:~|\/)[^\s'",:]*\/([^\s'",:/]+)/g, "$1").trim();
  let reason = error instanceof BridgeError ? first
    : `Stream failed: ${typeof code === "string" && !first.startsWith(code) ? `${code} ` : ""}${first || "unknown error"}`;
  while (Buffer.byteLength(reason) > 123) reason = reason.slice(0, -1);
  return reason;
}

export function transcriptStreams(ctx: StreamContext) {
  const { modules, agentHooks, codexQuestions, sideQuestions, settingsSwitcher, info, activeCapabilities } = ctx;
  /** A conversation the agent has identified but not written yet (Claude
   * Code creates its file on the first turn) is an empty transcript, not a
   * missing one: `reader` stays undefined until the file appears. */
  async function conversationReader(target: Target): Promise<{ reader?: TranscriptReader; source: Provider; session: string }> {
    try {
      const file = await targetTranscriptPath(target);
      // A Claude queue row crosses with the phone id the Hook bound to it, so a
      // sent message and its queued transcript copy join by identity, not text.
      const reader = new TranscriptReader(file, target.source, undefined, modules.has("git") ? agentHooks.changes.view(`${target.source}:${target.session}`) : undefined,
        false, undefined, target.source === "claude" ? () => agentHooks.deliveries.claudeQueueBindings(target, file) : undefined);
      return { reader, source: target.source, session: target.session };
    } catch (error) {
      if (error instanceof BridgeError && error.status === 404) return { source: target.source, session: target.session };
      throw error;
    }
  }
  const emptyPage = { entries: [], totalLines: 0, startLine: 0, hasMore: false, reset: true };
  /** The transcript of an agent the conversation spawned. The child is a
   * parent-scoped id from `/v1/subagents`; the file is only ever reached
   * through the relation, never by a path or session the phone names. */
  async function childConversationReader(target: Target, child: string) {
    const found = listedChildAgent(await childAgentTree(target.source, target.session), child);
    if (!found) throw new BridgeError(404, "This child agent does not belong to the selected conversation.");
    // A worker waiting for a slot: an empty transcript the stream keeps
    // looking behind, under the id the phone opened it with.
    if ("waiting" in found) return { source: found.waiting.provider, session: child };
    const { relation } = found;
    // A verified child can be listed before its first transcript write.
    // Keep its public identity while waiting, rather than reading the parent.
    try { await stat(relation.transcript); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { source: relation.provider, session: relation.id };
      throw error;
    }
    const reader = new TranscriptReader(relation.transcript, relation.provider, undefined, undefined, relation.provider === "claude", relation.cwd);
    return { reader, source: relation.provider, session: relation.id };
  }
  async function stream(client: WebSocket, url: URL) {
    const abort = new AbortController();
    let reader: TranscriptReader | undefined, timer: ReturnType<typeof setInterval> | undefined;
    let unwatch: (() => void) | undefined;
    let busy = false, ready = false, first = true, fromMemory = false;
    let awaitingTranscript = false, lastTranscriptLookup = 0;
    let initialPane: Json;
    let busyAt = 0, statusSentAt = 0, statusKey = "";
    const pending: number[] = [];
    const stop = () => { abort.abort(); clearInterval(timer); unwatch?.(); pending.length = 0; };
    client.once("close", stop); client.once("error", stop);
    // Even rejected upgrades may already contain invalid WebSocket frames.
    // Handle their errors before parsing any untrusted destination fields.
    const target = targetFromURL(url);
    const previews = new TranscriptPreviewStream(target);
    // A child agent's transcript streams through the same socket, bound to
    // the parent conversation: the parent target is what gets revalidated
    // each tick, and the frames name the child by its parent-scoped id.
    const child = url.pathname === "/v1/transcripts" ? url.searchParams.get("child") : null;
    const cursor = url.pathname === "/v1/transcripts" ? url.searchParams.get("afterLine") : null;
    // Side answers (Claude's `/btw`) ride the parent conversation's stream
    // for a phone that asked for them; an older phone rejects unknown frames.
    const sideAnswers = url.pathname === "/v1/transcripts" && child === null && url.searchParams.get("sideAnswers") === "1";
    const sentSide = new Map<string, number>();
    // A phone message's outcome by its delivery id (`/v1/prompt/status`),
    // pushed as it changes to a stream opened with `deliveries=1`.
    const deliveryFrames = url.pathname === "/v1/transcripts" && child === null && url.searchParams.get("deliveries") === "1";
    const sentDelivery = new Map<string, string>();
    // Prompt identities this stream already delivered. A later duplicate makes
    // one or more of them ambiguous, which needs a replacement backlog so the
    // client cannot keep matching its checkpoint.
    const sentPromptIds = new Set<string>();
    // The first frame stays a backlog for protocol compatibility, but a
    // reconnect normally reads rows beyond the phone's retained raw-line cursor.
    let resumeAfterLine = cursor === null ? undefined : z.coerce.number().int().nonnegative().max(4_294_967_295).parse(cursor);
    let conversation = { source: target.source, session: target.session };
    // The transcript file of a fresh conversation appears with its first
    // turn; until then the socket carries an empty backlog and keeps looking.
    const findTranscript = async () => {
      if (Date.now() - lastTranscriptLookup < 2_000) return;
      lastTranscriptLookup = Date.now();
      const opened = child === null ? await conversationReader(target) : await childConversationReader(target, child);
      if (opened.reader) { reader = opened.reader; conversation = { source: opened.source, session: opened.session }; awaitingTranscript = false; }
    };
    const tick = async () => {
      if (busy || !ready || abort.signal.aborted) return; busy = true;
      try {
        if (first || pending.length === 0) {
          const pane = first ? initialPane : await validateTarget(target, false, false, SNAPSHOT_SHARE_MS);
          // One resolved status for every surface on this tick. A notification
          // or a stale idle snapshot cannot end an unanswered foreground turn.
          if (child === null) void agentHooks.reconcileSubmissions?.(target);
          // A page opened from memory waits for nothing but its own file: what the
          // Hook already knows decides its boundary, and the tick right after it reads the rest.
          const opening = first && fromMemory && child === null && !!reader;
          const evidence = opening ? availablePaneEvidence(target.server, pane, conversation.session, await paneRecord(target.server, pane, conversation.session).catch(() => undefined), agentHooks)
            : child === null ? await effectivePaneEvidence(target.server, pane, conversation.session, agentHooks, codexQuestions) : { paneStatus: pane.agent_status, record: undefined };
          const effective = resolveEffectiveStatus(evidence);
          // Claude sends no Stop for a turn that broke off; its chat must not go on reading as working.
          const broke = effective === "working" && !evidence.activeCodexTurn && !evidence.runningChildren ? await readTurnFault(target.source, target.session, evidence.record?.prompt?.at) : undefined;
          const resolvedStatus = broke ? "idle" : effective;
          if (awaitingTranscript) await findTranscript();
          if (awaitingTranscript) {
            if (first) send(client, { ...emptyPage, type: "backlog", ...conversation });
          } else if (reader) {
            if (child === null && target.source === "claude") {
              const boundary = Math.max(agentHooks.questionResolution?.(target) ?? 0,
                Date.parse(evidence.record?.prompt?.at ?? "") || 0, Date.parse(evidence.record?.stop?.at ?? "") || 0);
              reader.resolveClaudeQuestionsThrough(boundary || undefined);
            }
            await refreshTranscript(reader.file, conversation.source, conversation.session);
            const resumingClaude = first && conversation.source === "claude" && resumeAfterLine !== undefined;
            let page = resumeAfterLine === undefined
              ? await reader.read(undefined, abort.signal)
              : await reader.readAfter(resumeAfterLine, abort.signal, url.searchParams.get("revision"));
            resumeAfterLine = undefined;
            const ambiguous = reader.ambiguousPromptIds;
            if (!page.reset && ambiguous.size && (resumingClaude || [...sentPromptIds].some(id => ambiguous.has(id)))) {
              // A reconnect cannot know which identities the phone retains:
              // the fresh tail already omits any that became ambiguous offline.
              // Replace its backlog on any ambiguity, or when a live append
              // invalidates an identity this stream delivered.
              page = await reader.snapshot(abort.signal);
              sentPromptIds.clear();
            }
            if (child === null) {
              if (page.reset) previews.observe([], true);
              if ((first || page.reset) && target.source === "claude") {
                const recovered = await claudeInputState(reader.file).catch(() => undefined);
                if (recovered?.owner) {
                  previews.seedTurn(recovered.owner.at, recovered.owner.text);
                  previews.observe(recovered.recovery);
                }
                // Cursor reconnects also need landed/final evidence omitted by
                // the cursor. This reader uses the same normalization path.
                if (cursor !== null) previews.observe((await new TranscriptReader(reader.file, conversation.source).read(undefined, abort.signal)).entries);
              }
              previews.observe(page.entries);
            }
            const preview = child === null && !opening
              ? await previews.update(resolvedStatus, reader.file, undefined, { ended: evidence.record ? turnPhase(evidence.record).phase === "ended" : false })
              : undefined;
            // `activityVerb` stays for phones that predate `activity`.
            const activity = previews.activity ? { activityVerb: previews.activity.verb, activity: { ...previews.activity } }
              : previews.verb ? { activityVerb: previews.verb } : {};
            if (first || page.entries.length || page.reset) {
              if (page.reset) sentPromptIds.clear();
              for (const entry of page.entries) if (entry.promptEntryId) sentPromptIds.add(entry.promptEntryId);
              send(client, { ...page, ...preview, ...activity, type: first || page.reset ? "backlog" : "append", ...conversation });
            } else if (preview) send(client, { type: "preview", ...conversation, ...preview, ...activity });
          } else {
            const pendingApproval = agentHooks.approval(target);
            const pendingQuestions = target.source === "codex" ? await codexQuestions.pending(target).catch(() => undefined) : undefined;
            const cwd = await trustedDirectory(pane).catch(() => undefined);
            const branch = modules.has("git") && cwd ? await repositoryBranch(cwd) : undefined;
            const waiting = !pendingApproval && ["blocked", "waiting"].includes(String(resolvedStatus));
            // effectivePaneEvidence already reconciled this tick's dialog.
            // Reusing that observation keeps status and prompt in agreement.
            // A served OpenCode pane's question comes from its own API, whatever
            // status its terminal reports.
            const servedQuestion = agentHooks.servedQuestion(target);
            const hookPrompt = servedQuestion ?? (waiting ? agentHooks.terminalPrompt(target) : undefined);
            // Codex 0.155's queued follow-up question never becomes a held
            // PermissionRequest: it lives as a thread item the terminal shows
            // under "Queued follow-up inputs". With nothing else to ask, read
            // its text and options and publish them as the same choice shape
            // the phone already answers with keys (alt+up, then the option).
            const terminalPrompt = hookPrompt
              ?? (waiting && target.source === "codex" && !pendingQuestions?.length
                  ? await queuedQuestion(target.session).then(queued => queued ? {
                    toolName: "Question", message: queued.title, request: approvalSummary({ tool: "Question", message: queued.title, question: true }).request, queued: true,
                    choice: { title: queued.title, options: queued.options },
                  } : undefined).catch(() => undefined)
                : undefined);
            // Claude's own state comes from its footer, which leads the transcript.
            const codexServed = target.source === "codex" && !!codexServers.forTarget(target);
            const { settings, settingsState, suggestion, permissionMode, permissionModes } = settingsSwitcher ? await settingsSwitcher.streamSettings(target, pane.terminal_id, codexServed)
              : { settings: settingsCapabilities(target.source, codexServed), settingsState: undefined, suggestion: undefined, permissionMode: undefined, permissionModes: undefined };
            // Claude's suggested next prompt, only between turns. The footer
            // read can be a throttle old, so one from before a turn this
            // stream saw start is stale: the turn cleared it.
            const between = ["idle", "done"].includes(String(resolvedStatus)) && !pendingApproval && !servedQuestion;
            if (!between) busyAt = Date.now();
            const nextPrompt = between && suggestion && suggestion.readAt > busyAt ? suggestion.text : undefined;
            const historyHealth = target.source === "codex" ? await threadHealth(target.session, pane.agent_status) : { stalled: false };
            const promptId = agentHooks.promptId(target, { approval: pendingApproval, questions: pendingQuestions, prompt: terminalPrompt,
              password: waiting && agentHooks.passwordPrompt(target) });
            const frame = { agentStatus: { source: target.source, session: target.session,
              status: pendingApproval || servedQuestion ? "waiting" : resolvedStatus, pendingApproval, pendingQuestions, terminalPrompt,
              ...(waiting && agentHooks.passwordPrompt(target) ? { passwordPrompt: true } : {}),
              ...(promptId ? { promptId } : {}),
              compacting: agentHooks.compacting(target),
              ...(nextPrompt ? { suggestion: nextPrompt } : {}),
              // The mode Claude's footer shows and the cycle its picker offers,
              // only from a confident read (a Claude pane's readable footer).
              ...(permissionMode ? { permissionMode, permissionModes } : {}),
              ...(historyHealth.stalled ? { historyStalled: true, historyStalledSince: historyHealth.since } : {}),
              modules: info.modules, store: info.store, profile: info.profile, generation: info.generation,
              capabilities: { ...activeCapabilities, asyncQuestions: codexQuestions.availableFor(target),
                // Answers to Codex questions may carry the phone's uploads.
                ...(codexQuestions.availableFor(target) ? { questionAttachments: true } : {}),
                // Claude's AskUserQuestion is answered in its terminal dialog
                // through /v1/questions/answer, whether or not a hold caught it.
                ...(target.source === "claude" || servedQuestion ? { questions: true } : {}),
                // What the composer's permission, plan and fast chips can change here.
                ...(settings ? { settings } : {}) }, ...(settingsState ? { settingsState } : {}), branch } };
            // Keep polling for dialogs at 500 ms, but send idle sockets only
            // a periodic full status refresh (also usable by older phones).
            const key = JSON.stringify(frame), at = Date.now();
            if (key !== statusKey || at - statusSentAt >= 20_000) {
              send(client, frame);
              statusKey = key; statusSentAt = at;
            }
          }
          if (sideAnswers && sideQuestions) {
            for (const { revision, ...side } of sideQuestions.list(target)) {
              if (sentSide.get(side.id) === revision) continue;
              sentSide.set(side.id, revision);
              send(client, { type: "side-answer", ...conversation, ...side });
            }
          }
          if (deliveryFrames) {
            // Every message typed into this pane, also those sent while an
            // earlier conversation was showing there.
            // A delivered message is sent again once the row it landed as is known (`landed`).
            for (const { deliveryId, state, reason, landed } of agentHooks.deliveries.forPane(target)) {
              const key = landed ? `${state}:${landed.line}` : state;
              if (sentDelivery.get(deliveryId) === key) continue;
              sentDelivery.set(deliveryId, key);
              send(client, { type: "delivery", ...conversation, deliveryId, state, ...(reason ? { reason } : {}), ...(landed ? { landed } : {}) });
            }
          }
          first = false;
        }
        while (pending.length && reader && !abort.signal.aborted) {
          const before = pending.shift()!;
          await validateTarget(target, false, false, SNAPSHOT_SHARE_MS);
          const page = await reader.read(before, abort.signal);
          for (const entry of page.entries) if (entry.promptEntryId) sentPromptIds.add(entry.promptEntryId);
          send(client, { ...page, type: "older", ...conversation });
        }
        // A transcript the agent has not written yet has no older pages; a
        // queued request must not keep rescheduling the tick.
        if (!reader) pending.length = 0;
      } catch (error) {
        const reason = streamCloseReason(error);
        // A client that left mid-read aborts it: no fault of the stream.
        if (!abort.signal.aborted && !(error instanceof BridgeError && error.status === 409)) logger.warn("stream", `${url.pathname} closed: ${reason}`);
        stop(); client.close(1011, reason);
      }
      finally { busy = false; if (pending.length) void tick(); }
    };
    client.on("message", bytes => {
      try {
        const message = object(JSON.parse(bytes.toString()));
        if (message.type !== "older" || url.pathname !== "/v1/transcripts" || abort.signal.aborted) return;
        const before = z.number().int().positive().parse(message.beforeLine);
        if (pending.length >= 8) throw new Error("History queue is full");
        if (!pending.includes(before)) pending.push(before);
        void tick();
      } catch { stop(); client.close(1008, "Invalid history request"); }
    });
    try {
      // Only a chat's page opens from memory. A status stream's first frame says
      // what the pane shows now: a dialog that has gone must not come back.
      const known = url.pathname === "/v1/transcripts" ? openingPane(target) : undefined;
      fromMemory = !!known;
      initialPane = known ?? await validateTarget(target);
      if (abort.signal.aborted) return;
      unwatch = agentHooks.watch(target);
      if (url.pathname === "/v1/transcripts") {
        const opened = child === null ? await conversationReader(target) : await childConversationReader(target, child);
        reader = opened.reader; conversation = { source: opened.source, session: opened.session };
        awaitingTranscript = !reader; lastTranscriptLookup = Date.now();
      }
      if (abort.signal.aborted) { stop(); return; }
      ready = true;
      timer = setInterval(() => { countTick(url.pathname === "/v1/transcripts" ? "stream-transcripts" : "stream-status"); void tick(); }, 500);
      await tick();
      if (fromMemory) void tick();
    } catch (error) { stop(); throw error; }
  }
  return { conversationReader, childConversationReader, emptyPage, stream };
}
