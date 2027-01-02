import { BrowserRegistry } from "./browser-registry.js";
import { BrowserHost } from "./browser-host.js";
import { OwnerBrowser } from "./browser-owner.js";
import { MAX_BROWSER_SOCKET_MESSAGE, streamBrowser } from "./browser-stream.js";
import { continuationPlacement } from "./continuation-launch.js";
import { ConductorSuccessionService, preflightConductorWorkers } from "./conductor-succession.js";
import { StorePulls } from "./store-pull.js";
import { GitboyWebhooks } from "./gitboy-webhooks.js";
import { setChoiceReaders } from "./account-choice.js";
import { AccountFailover } from "./account-failover.js";
import { rowApprovable } from "./inbox-question.js";
import { liveSession, ownerInboxSources, storeSyncInboxSources } from "./owner-inbox-sources.js";
import { OwnerInbox } from "./owner-inbox.js";
import { InboxActions } from "./owner-inbox-actions.js";
import { OwnerInboxPushSweep } from "./owner-inbox-push.js";
import { ownerInboxDone } from "./owner-inbox-done.js";
import { boundedBadge, Housekeeper, SCAN_MS as HOUSEKEEPING_SCAN_MS, TICK_MS as HOUSEKEEPING_TICK_MS } from "./housekeeping/housekeeper.js";
import { liveProcessCwds } from "./housekeeping/safety.js";
import { dockerUsage, listSimulators, sessionRowsFromOverview, xcodebuildRunning } from "./housekeeping/inventory.js";
import { closeFinishedWorker } from "./worker-close.js";
import { cleanupIdempotencyLocks, markHookServerProcess } from "./dispatch-idempotency.js";
import { isLocalComputer } from "./dispatch-hosts.js";
import { hookPeers, optionalHookPeers, peerRequest } from "./peers.js";
import { warmPeerReach } from "./peer-reads.js";
import { handOff } from "./hand-off.js";
import { sessionStalls } from "./stalls.js";
import { TurnQueue } from "./turn-queue.js";
import { turnQueuePaneReader } from "./turn-queue-pane.js";
import { CONTINUE_TICK_MS, LimitContinues } from "./limit-continue.js";
import { HandOffQueue } from "./hand-off-queue.js";
import { allPaneSessions, deliveryReply, interruptTurn, paneRouteOnce, promptGuards } from "./server-pane-routes.js";
import { FanoutMessages } from "./fanout-messages.js";
import { activateModules as moduleSnapshot } from "../modules/runtime.js";
import { disabledHint } from "../modules/registry.js";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { cpus, hostname, loadavg } from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { relayLiveSpeech } from "./speech-live.js";
import { streamSimulator } from "./simulator-stream.js";
import { logMacWindowStreamRefusal, macWindowStreamSupported, stopMacWindows } from "./mac-windows.js";
import { announceScreenPolicy, closeScreenViews, screenTarget, viewScreen } from "./screen-view.js";
import { closeMacWindowStreams, streamMacWindow } from "./mac-window-stream.js";
import { bodyDigest } from "./owner-proof.js";
import { ownerRequest } from "./request-origin.js";
import { failRelay, relayTranscription } from "./speech-transcribe.js";
import { ActivityJournal } from "./activity.js";
import { countTick } from "./metrics.js";
import { AgentHooks } from "./agent-hooks.js";
import { approvalPushCapability } from "./push.js";
import { Studio } from "./studio.js";
import { PrivateChats } from "./private-chat.js";
import { startChangeRetention } from "./changes.js";
import { CodeReindexer, CodeRoutes } from "./code-routes.js";
import { WorkspaceContextUsage } from "./context.js";
import { DispatchService, dispatchStatusStrict, reconcileInterruptedDispatches } from "./dispatch.js";
import { DispatchReturns, hookWorkers } from "./dispatch-returns.js";
import { findPane, paneChatState, paneIdentity, recentServers, sharedSnapshot, snapshot, validateTarget } from "./herdr.js";
import { LaunchLimiter } from "./limits.js";
import { locateProject } from "./locate.js";
import { paneProject } from "./approval-summary.js";
import { BridgeError, bridgeRoot, objects, PROTOCOL, provider, socketPath, targetSchema, type Target } from "./protocol.js";
import { CodexQuestions } from "./questions.js";
import { TabActivityStore } from "./tab-activity.js";
import { childAgentTree } from "./transcripts.js";
import { ModelCatalog } from "./models.js";
import { ModelSwitcher } from "./model-switch.js";
import { SettingsSwitcher } from "./settings-switch.js";
import { PermissionModeSwitcher } from "./permission-mode.js";
import { SideQuestions } from "./side-questions.js";
import { AccountUsageReader } from "./usage.js";
import { paneOwners, processTable, ResourceMonitor } from "./resources.js";
import { HISTORY_EVERY_MS } from "./resource-history.js";
import { ALERT_CHECK_MS, HealthAlerts } from "./machine-health-alerts.js";
import { ownerFindings } from "./machine-health.js";
import { createScheduleLauncher, Scheduler, scheduleRunsFile } from "./schedules.js";
import { DREAM_TICK_MS, DreamScheduler, dreamProjectOf, effectiveDreamSessions, dreamStoreProjects, dreamTickerEnabled, readLastRun, runDreamChild } from "./dream-schedule.js";
import { getDreamingConfig } from "../config/dreaming.js";
import { dailyCanaryDue, runCanary } from "./canary.js";
import { defaultPhrenPath } from "../shared.js";
import { capabilitiesForModules, createRouteHandler, effectiveStatusRows, type HookInfo, ownerProof, requireRoute, selectedServer, workspacesReader } from "./server-routes.js";
import { typedMuxRequest } from "./mux-wire.js";
import { OverviewMemory, overviewEvidence } from "./overview-memory.js";
import { overviewStream } from "./server-overview.js";
import { GitWatch } from "./git-watch.js";
import { PullWatches, WATCH_TICK_MS } from "./pull-watch.js";
import { RequestReviews } from "./request-review.js";
import { OwnerPresses } from "./owner-press.js";
import { OwnerProof } from "./owner-proof.js";
import { PhoneAdmission, PhoneKeys } from "./phone-keys.js";
import { transcriptStreams } from "./server-stream.js";
import { launchSession } from "./server-launch.js";
import { copyClaudeConversation, SessionMover, transcriptTail } from "./session-move.js";
import { harnessInventoryWithin, launchCheckOff } from "./harnesses.js";
import { paneAccount, paneAccountKey } from "./pane-accounts.js";
import { readTurn } from "./turn-records.js";
import { codexPromptReady, codexScreen, paneRecord, recordTitle, takesHandOff, takesPrompt } from "./session-activity.js";
import { freshHousekeepingSession } from "./housekeeping/session.js";
import { readLaunchBrief } from "./launch-brief.js";
import { conductorPane, readRoleState } from "./conductor-role.js";
import { terminalKind, terminalProvider } from "./terminal.js";
import { targetTranscriptPath } from "./transcripts.js";
import { codexAppServerEnabled, codexServers } from "./codex-servers.js";
import { CodexAuthKeeper, codexAuthRefreshEnabled } from "./codex-auth-refresh.js";
import { localNames } from "./computer-names.js";
import { startStoreSyncLoop } from "../sync/store-sync.js";
import { closeGracefully, SocketBudget, socketIdentity, socketKind, terminateClosing } from "./socket-budget.js";
import { stopProbes } from "./probe-processes.js";
import { logger } from "../logger.js";

export { capabilities, capabilitiesForModules, requireRoute } from "./server-routes.js";
export { streamCloseReason } from "./server-stream.js";
export { herdrAgentName, launchSession } from "./server-launch.js";

export async function serve(version: string, options: { modelCatalog?: ModelCatalog; accountUsage?: AccountUsageReader } = {}): Promise<void> {
  process.umask(0o077);
  markHookServerProcess();
  await cleanupIdempotencyLocks().catch(error => logger.warn("dispatch", `Could not clean leftover idempotency locks: ${error instanceof Error ? error.message : String(error)}`));
  const modules = moduleSnapshot(defaultPhrenPath(), undefined, true);
  if (!modules.has("hook")) throw new BridgeError(404, disabledHint("hook"));
  const activeCapabilities = capabilitiesForModules(modules);
  const root = bridgeRoot();
  await mkdir(root, { recursive: true, mode: 0o700 }); await chmod(root, 0o700);
  let computerID: string;
  const identityFile = path.join(root, "computer-id");
  try { computerID = (await readFile(identityFile, "utf8")).trim(); }
  catch { computerID = randomUUID(); await writeFile(identityFile, computerID, { flag: "wx", mode: 0o600 }); }
  const launches = new LaunchLimiter();
  const dispatches = modules.has("conductor")
    ? new DispatchService({ computerID, validateParentTarget: target => validateTarget(target, false, true),
      originAgent: async origin => {
        const state = (await readRoleState())?.succession;
        if (state?.side === "origin" && state.phase === "committed" && state.from.server === origin.server && state.from.pane === origin.pane && state.previous.terminal && state.previous.source) return { agent: state.previous.source, terminal: state.previous.terminal };
        const pane = findPane(await snapshot(origin.server), origin);
        const agent = provider.safeParse(pane?.agent);
        return agent.success && typeof pane?.terminal_id === "string" ? { agent: agent.data, terminal: pane.terminal_id } : undefined;
      } })
    : undefined;
  const locatedDirectories = new Set<string>();
  const journal = new ActivityJournal();
  const agentHooks = new AgentHooks(undefined, modules, path.join(bridgeRoot(), "deliveries.json"));
  // Follows what dispatched workers do and tells the dispatching agent.
  let succession: ConductorSuccessionService | undefined;
  const returns: DispatchReturns | undefined = dispatches ? new DispatchReturns({
    takesPrompt: (target, pane) => takesPrompt(target.server, pane, target.session, promptGuards(agentHooks, target)),
    localComputer: { id: computerID, name: hostname() },
    forward: (origin, text, deliveryId) => succession?.forward(origin, text, deliveryId) ?? Promise.resolve(undefined),
    // Continue on another signed-in account when a Claude worker stops at its usage limit: opt-in, `phren config account-failover on`.
    failover: new AccountFailover({ rooms: context => dispatches.claudeRooms(context), dispatch: (input, origin, continues) => succession ? succession.automatic("dispatch", { ...input, continues }, origin, () => dispatches.dispatch(input, origin, continues)) : dispatches.dispatch(input, origin, continues) }),
    localWorkers: hookWorkers(agentHooks),
    close: async (receipt, verifiedPeer) => {
      const data = { target: receipt.target, dispatch: receipt.moves?.slice().reverse().find(move => move.to.computer)?.id ?? receipt.id, turn: receipt.closePending!.turn };
      // Keyed dispatches are local-only: close on this Hook, never over a peer.
      if (receipt.idempotencyKey) return closeFinishedWorker(data, handOffs, turnQueue);
      if (receipt.computerId === computerID) return closeFinishedWorker(data, handOffs, turnQueue);
      const peer = verifiedPeer ?? (await hookPeers().catch(() => [])).find(peer => peer.name === receipt.computer);
      if (peer) return peerRequest(peer, "/v1/dispatch/close", data);
      if (!receipt.moves?.some(move => move.to.computer) && isLocalComputer(receipt.computer)) return closeFinishedWorker(data, handOffs, turnQueue);
      throw new BridgeError(503, "The worker's verified computer is offline.");
    },
    localAnswer: (target, actionId, decision) => agentHooks.answer(target, actionId, decision),
    // A worker's request the worker's own Hook did not push reaches this Hook's phone.
    onApproval: (receipt, approval) => {
      if (approval.questions || approval.pushed || !agentHooks.push.available) return;
      agentHooks.pushForwarded({ provider: receipt.harness, computer: receipt.computer, project: receipt.project,
        request: approval.request ?? approval.title ?? approval.tool, ...(approval.requestKind ? { requestKind: approval.requestKind } : {}) },
      decision => returns!.answerApproval(receipt.id, decision, approval.actionId));
      return true;
    },
  }) : undefined;
  // Push is offered only once an APNs sender loaded; phones may still register.
  if ("approvalPush" in activeCapabilities) {
    Object.defineProperty(activeCapabilities, "approvalPush", { enumerable: true, get: () => approvalPushCapability(agentHooks.push.status) });
  }
  // Assigned once resources exist below; the inbox only reads it on its ticks.
  let housekeeper: Housekeeper | undefined;
  const inbox = dispatches || modules.has("schedules") ? new OwnerInbox(async () => {
    const observed = dispatches ? await ownerInboxSources(agentHooks, codexQuestions) : { sources: [] };
    return { ...observed, sources: [...observed.sources, ...storeSyncInboxSources(scheduleStore), ...housekeeper?.inboxSources() ?? [],
      ...scheduler?.approvalInboxSources() ?? []] };
  }, path.join(root, "owner-inbox.json"), items => ownerInboxDone(items)) : undefined;
  // Inbox alerts ride the inbox's own reconciliation: the sweep sees the same
  // open snapshot regardless of whether the phone ever reads the list.
  const inboxPush = inbox ? new OwnerInboxPushSweep(agentHooks.push,
    { file: path.join(root, "owner-inbox-push.json"), isOpenForPush: id => inbox.isOpenForPush(id) }) : undefined;
  const modelCatalog = options.modelCatalog ?? new ModelCatalog();
  const modelSwitcher = new ModelSwitcher(agentHooks, modelCatalog);
  const settingsSwitcher = new SettingsSwitcher(agentHooks);
  const permissionModeSwitcher = new PermissionModeSwitcher(agentHooks);
  const sideQuestions = new SideQuestions();
  const sendPrompt = async (target: Target, text: string, deliveryId: string, typing: () => Promise<void>, sessionTerminal?: string, handOff = false) => await paneRouteOnce({ agentHooks, modelSwitcher, settingsSwitcher, permissionModeSwitcher, codexQuestions, sideQuestions },
    new URL("http://phren.local/v1/prompt"), { target, text, deliveryId, hookQueued: true }, {} as never, typing, {}, sessionTerminal, handOff) as Record<string, unknown>;
  // A tap on a row's action (owner-inbox-actions.ts): an answer goes in as the owner's own message from the phone would.
  const inboxActions = inbox ? new InboxActions(inbox, {
    replyTarget: liveSession,
    delivery: (id, target, text) => deliveryReply(agentHooks, id, target, text)
      ?? (agentHooks.deliveries.pending(target, text, id) ? { state: "queued" } : undefined),
    reply: async (_session, text, deliveryId, target) => {
      if (!target) return false;
      const known = deliveryReply(agentHooks, deliveryId, target, text);
      if (known) return known;
      const sent = await sendPrompt(target, text, deliveryId, async () => {}).catch(error => {
        if (!agentHooks.deliveries.pending(target, text, deliveryId)) throw error;
        agentHooks.deliveries.queue(deliveryId, target);
        return { deliveryUncertain: true };
      });
      await agentHooks.deliveries.flush();
      return sent;
    },
    approve: async row => {
      const schedule = /^schedule-approval:(.+):([a-f0-9]{8})$/.exec(row.source ?? "");
      if (schedule) { await scheduler!.approveSchedule(schedule[1], schedule[2], row.actionId!); return; }
      await agentHooks.answer(row.target as Target, row.actionId!, "approve");
    },
  }) : undefined;
  if (inbox) {
    inbox.approvable = row => row.source?.startsWith("schedule-approval:") ? !!scheduler : rowApprovable(agentHooks, row);
  }
  const turnQueue = new TurnQueue(path.join(root, "turn-queue.json"), {
    current: turnQueuePaneReader(agentHooks),
    holding: (target, exceptId) => agentHooks.deliveries.holding(target, exceptId),
    send: sendPrompt,
    delivery: (target, id) => agentHooks.deliveries.status(id, target),
  });
  // Never send while the Stop callback is held: the harness must first resume.
  agentHooks.onTurnStopped = () => { setImmediate(() => { void turnQueue.tick().catch(() => {}); }); };
  const handOffs = dispatches ? new HandOffQueue({
    forward: (target, text, deliveryId) => succession?.forward(target, text, deliveryId) ?? Promise.resolve(undefined),
    interrupt: async (target, terminal) => {
      const pane = await validateTarget(target, true, true);
      if (pane.terminal_id !== terminal) throw new BridgeError(409, "The terminal changed before interruption.");
      if (pane.agent_status !== "working") return false;
      await interruptTurn(agentHooks, target);
      return true;
    },
    validate: target => validateTarget(target, false, true),
    current: async target => {
      const pane = findPane(await snapshot(target.server), target);
      const session = pane ? await paneIdentity(target.server, pane, true) : undefined;
      return pane && session ? { session, terminal: pane.terminal_id } : undefined;
    },
    notify: (target, text, deliveryId, computer) => handOff({ computer, target, text, deliveryId }, { notifySender: false, bypassConductor: true }),
    send: (target, text, id, typing, terminal) => sendPrompt(target, text, id, typing, terminal, !terminal),
    delivery: (target, deliveryId) => agentHooks.deliveries.status(deliveryId, target),
    arrived: (target, deliveryId, text) => agentHooks.deliveries.reached(deliveryId, target, text, true),
    confirmCodex: (target, id, terminal) => agentHooks.deliveries.confirmCodexHandOff(target, id, terminal),
    inFlight: target => agentHooks.deliveries.holding(target),
    held: (target, deliveryId) => agentHooks.deliveries.held(deliveryId, target),
    label: async (target, pane) => {
      const view = await snapshot(target.server);
      const named = (rows: unknown, key: string, id: string) => objects(rows).find(row => row[key] === id)?.label;
      return await recordTitle(await paneRecord(target.server, pane, target.session), { paneLabel: pane.label, harnessTitle: pane.title || pane.terminal_title_stripped,
        tabLabel: named(view.tabs, "tab_id", target.tab), workspaceLabel: named(view.workspaces, "workspace_id", target.workspace), source: target.source, session: target.session })
        ?? paneProject(typeof pane.cwd === "string" ? pane.cwd : undefined);
    },
    ready: async (target, pane, immediate, midTurn) => {
      // The prompt route checks the exact turn or visible composer immediately before sending.
      // Let it report why steering is unavailable instead of silently waiting for idle.
      if (midTurn && target.source === "codex" && pane.agent_status === "working") return true;
      if (!await (midTurn ? takesHandOff : takesPrompt)(target.server, pane, target.session, promptGuards(agentHooks, target))) return false;
      if (!immediate || target.source !== "codex" || codexServers.forTarget(target)) return true;
      // A stale idle snapshot may precede Codex dropping the mid-turn Tab hint.
      const screen = await codexScreen(target.server, pane);
      return codexPromptReady(screen);
    },
  }) : undefined;
  // Moving a session to another agent (session-move.ts): its hand-off request
  // takes the hand_off path, and the new agent starts through the launch path.
  succession = dispatches ? new ConductorSuccessionService({ root, computer: { id: computerID, name: hostname() }, snapshot, validate: target => validateTarget(target, false, true),
    isSuccessor: async (origin, id) => (await readTurn(origin.server, origin.pane))?.dispatch === id,
    deliver: (target, text, deliveryId) => handOffs!.enqueue({ target, text, deliveryId }, { followPane: true }),
    checkWorkers: from => preflightConductorWorkers(from, computerID),
  }) : undefined;
  const mover = new SessionMover({
    succession,
    snapshot: server => snapshot(server),
    identity: (server, pane) => paneIdentity(server, pane, true),
    terminal: terminalProvider(),
    deliver: (target, text, deliveryId) => handOffs ? handOffs.enqueue({ target, text, deliveryId }) : sendPrompt(target, text, deliveryId, async () => {}),
    withdraw: async (target, deliveryId, reason) => handOffs?.withdraw(deliveryId, target, reason),
    // The new agent starts in the folder an agent already ran in, so it is trusted for the new harness too.
    launch: (server, data, options) => launches.run(() => launchSession(server, data, { trustFolder: true, models: modelCatalog, ...options })),
    inventory: () => launchCheckOff() ? Promise.resolve(undefined) : harnessInventoryWithin(2_500),
    transcript: async target => transcriptTail(await targetTranscriptPath(target)),
    usage: () => accountUsage.limits(true),
    copyConversation: async (target, home, check) => copyClaudeConversation(await targetTranscriptPath(target), home, process.env, check),
    paneAccount: (server, pane) => paneAccount(paneAccountKey(server, pane.pane_id), typeof pane.terminal_id === "string" ? pane.terminal_id : undefined)?.id,
    paneDispatch: async (server, pane) => {
      const dispatch = (await readTurn(server, String(pane.pane_id)))?.dispatch;
      if (!dispatch) return undefined;
      const continuation = await continuationPlacement(dispatch);
      if (continuation) return continuation.worker ? dispatch : undefined;
      const localMove = await (await import("./session-move.js")).readMove(dispatch);
      return localMove && !localMove.dispatch ? undefined : dispatch;
    },
    brief: readLaunchBrief,
    isConductor: async (server, pane) => (await conductorPane(server, await snapshot(server)))?.pane_id === pane.pane_id,
    envAtStart: server => terminalKind(server) === "tmux",
    afterExit: async (server, pane) => { const entry = codexServers.forPane(server, pane); if (entry) await codexServers.stop(entry); },
  });
  const contextUsage = new WorkspaceContextUsage();
  const accountUsage = options.accountUsage ?? new AccountUsageReader();
  // A Claude launch that names no account runs under the one with the most room (account-choice.ts).
  setChoiceReaders({ usage: () => accountUsage.limits(true) });
  const scheduleStore = defaultPhrenPath();
  const resources = new ResourceMonitor({ primaryStore: scheduleStore });
  // Housekeeping (housekeeping/): a report every 15 minutes and on a fresh low-disk or stressed edge.
  housekeeper = new Housekeeper({ computer: hostname(), resources: () => resources.read(), processes: () => liveProcessCwds(),
    panes: async () => (await allPaneSessions()).map(session => ({ pane: session.pane, cwd: session.cwd, title: session.title })),
    inventory: {
      sessions: async () => (await Promise.all((await recentServers()).map(async server => {
        const name = String(server.session);
        const current = await sharedSnapshot(name, 4000);
        return sessionRowsFromOverview(await readWorkspaces(name, current, false, undefined, "cached"), Date.now(), objects(current.panes));
      }))).flat(),
      freshSession: (server, id) => freshHousekeepingSession(server, id, agentHooks, codexQuestions),
      dispatches: async () => (await dispatchStatusStrict()).flatMap(receipt => receipt.target ? [{ id: receipt.id, server: receipt.target.server, pane: receipt.target.pane,
        ...(receipt.returned ? { returned: { read: receipt.returned.read } } : {}), ...(receipt.closedAt ? { closedAt: receipt.closedAt } : {}) }] : []),
      ...(process.platform === "darwin" ? { simulators: () => listSimulators(), xcodebuildRunning } : {}),
      docker: dockerUsage,
    },
    closePane: (server, pane, live) => {
      if (!live.guard) throw new BridgeError(409, "Could not verify the session.");
      return terminalProvider().closePane(server, pane, live.guard);
    },
    // The Processes list: the live process table, the panes that started each process, and the conductor, which is never ended there.
    processSources: { rows: processTable, owners: () => paneOwners("complete", conductorPane) } });
  const tabActivity = new TabActivityStore();
  const codexQuestions = new CodexQuestions(undefined, codexServers);
  const scheduler = modules.has("schedules") ? new Scheduler({ now: () => new Date(), store: scheduleStore, runsFile: scheduleRunsFile(),
    aliases: [computerID],
    // A schedule starts in its project's folder, which the Hook resolved itself.
    launch: createScheduleLauncher((server, data) => launchSession(server, data, { trustFolder: true, models: modelCatalog }), scheduleStore,
      // `session: reuse` continues a session through the same queue a hand-off takes.
      (target, text, deliveryId) => handOffs ? handOffs.enqueue({ target, text, deliveryId }) : sendPrompt(target, text, deliveryId, async () => {}),
      handOffs ?? undefined, (target, id) => agentHooks.deliveries.status(id, target).state === "delivered"),
    push: { notify: value => agentHooks.push.notifySchedule(value) },
    // Schedule admission already captured the approved configured source. Only
    // local discovery can supply a fallback once it has checked that snapshot.
    locateProject: async project => (await locateProject(project, await journal.recent())).find(folder => folder.source !== "phren")?.directory }) : undefined;
  const fanoutMessages = new FanoutMessages({ ...process.env, PHREN_PATH: scheduleStore }, {
    validate: target => validateTarget(target, false, true),
    tree: target => childAgentTree(target.source, target.session, 0, new Set(), computerID),
  });
  fanoutMessages.start();
  const codeRoutes = modules.has("code") ? new CodeRoutes(scheduleStore) : undefined;
  // The code module follows the git module's recorded file changes: an
  // incremental re-index after a save, a full one after a branch switch.
  const codeReindexer = codeRoutes ? new CodeReindexer({ store: scheduleStore }) : undefined;
  if (codeReindexer) agentHooks.changes.onRecord = files => codeReindexer.record(files);
  // The node gateway writes its own cost after the first response byte, so a
  // health read reflects the most recent node-path connection, if any.
  function gatewayTiming(): number | undefined {
    try {
      const parsed = JSON.parse(readFileSync(path.join(root, "gateway.json"), "utf8")) as { ms?: unknown };
      if (typeof parsed.ms === "number" && Number.isFinite(parsed.ms) && parsed.ms >= 0) return Math.round(parsed.ms);
    } catch { /* the node gateway has not answered yet */ }
    return undefined;
  }
  if (inbox) inbox.computer = { id: computerID, name: hostname() };
  const info: HookInfo = { product: "phren-hook", protocol: PROTOCOL, version, computer: { id: computerID, name: hostname(), aliases: localNames() }, capabilities: activeCapabilities,
    modules: Object.fromEntries(modules.modules.map(module => [module.name, module.version])),
    store: modules.store, profile: modules.profile, generation: modules.generation,
    get load() { return { average: Number(loadavg()[0].toFixed(2)), cpus: cpus().length }; },
    get gatewayMs() { return gatewayTiming(); } };
  // The canary launches through the same serialized launch path as the phone.
  const canary = (trigger: "manual" | "daily") => runCanary({ trigger, store: scheduleStore,
    launch: (server, data) => launches.run(() => launchSession(server, data, { canary: true, models: modelCatalog })), scheduler });
  const old = await lstat(socketPath()).catch(() => null);
  if (old) {
    if (!old.isSocket() || (process.getuid && old.uid !== process.getuid())) throw new Error("Refusing to replace an unexpected hook socket.");
    // The service manager owns process lifetime. Only remove a stale socket.
    const { connect } = await import("node:net");
    const live = await new Promise<boolean>(resolve => { const s = connect(socketPath()); s.on("connect", () => { s.destroy(); resolve(true); }); s.on("error", () => resolve(false)); });
    if (live) throw new Error("Phren Hook is already running.");
    await unlink(socketPath());
  }
  // Only the Hook that owns the socket reconciles dispatch state: a second
  // `bridge serve` stops above before touching any receipt or key record.
  if (dispatches) await reconcileInterruptedDispatches().catch(error => logger.warn("dispatch", `Could not reconcile interrupted dispatches: ${error instanceof Error ? error.message : String(error)}`));

  const storePulls = new StorePulls(scheduleStore);
  const gitboyWebhooks = new GitboyWebhooks(root, storeId => storePulls.request(storeId), undefined,
    scheduler ? event => scheduler.ingestEvent(event) : undefined);
  const browsers = new BrowserRegistry(root);
  await browsers.start();
  // The Hook's own browser (docs/browser-agent.md), started on first use.
  const browserHost = modules.has("browser") ? new BrowserHost() : undefined;
  const ownerBrowser = new OwnerBrowser({ module: () => ({ active: modules.has("browser"), enabled: moduleSnapshot(modules.store, modules.profile, true).has("browser") }) });
  // Off until this computer has a studio.json (docs/studio.md); the capability follows the file.
  const studio = modules.has("hook") ? new Studio() : undefined;
  const privateChats = modules.has("hook") ? new PrivateChats() : undefined;
  if (studio) Object.defineProperty(activeCapabilities, "studio", { enumerable: true, get: () => studio.available() });
  const stopRetention = modules.has("git") ? await startChangeRetention() : () => {};
  if (modules.has("git")) await rm(path.join(root, "changes-scratch"), { recursive: true, force: true });
  const streams = transcriptStreams({ modules, agentHooks, codexQuestions, sideQuestions, settingsSwitcher, info, activeCapabilities });
  const { stream } = streams;
  // Wakes the agent of a watched pull request; each one is off until its owner turns it on.
  const pullWatches = modules.has("git") ? new PullWatches({
    takesPrompt: (target, pane) => takesPrompt(target.server, pane, target.session, promptGuards(agentHooks, target)) }) : undefined;
  const limitContinues = new LimitContinues({ guards: target => promptGuards(agentHooks, target) });
  // One workspaces reader for the overview stream and the housekeeping inventory's sessions.
  const phoneAdmission = new PhoneAdmission({ keys: new PhoneKeys(), hold: (card, route) => agentHooks.ownerConfirms.hold(card, route) });
  // The phones paired so far count; each later one waits for a yes.
  void phoneAdmission.look();
  const ownerPresses = new OwnerPresses({ phones: () => new OwnerProof().phones(), hold: (card, route, closed) => agentHooks.ownerConfirms.hold(card, route, closed) });
  const requestReviews = modules.has("git") ? new RequestReviews({ press: ownerPresses }) : undefined;
  const overviewMemory = new OverviewMemory(workspacesReader({ modules, info, agentHooks, journal, tabActivity, contextUsage, turnQueue, pullWatches, limitContinues }), overviewEvidence(agentHooks));
  const readWorkspaces = overviewMemory.read;
  // The overview's badge: one read at a time, bounded so a slow housekeeping read cannot hold up resources.
  const overviewBadge = boundedBadge(() => housekeeper ? housekeeper.badge() : Promise.resolve(undefined));
  // The phone's overview, pushed over a WebSocket when it changes.
  const overview = overviewStream({
    read: readWorkspaces,
    held: server => overviewMemory.recent(server),
    info: () => ({ ...info, capabilities: info.capabilities }),
    renew: server => agentHooks.overview.renew(server),
    // The overview's resources frame carries the housekeeping badge; the phone re-fetches /v1/housekeeping when its revision changes.
    resources: async () => { const value = await resources.watched(); const badge = await overviewBadge(); return badge ? { ...value, housekeeping: badge } : value; },
    sudo: agentHooks.sudo,
    secrets: agentHooks.secrets,
    // A phone that can show a card is there: the moment to ask about another one.
    ownerConfirms: { list: () => agentHooks.ownerConfirms.list(), subscribe: listener => { void phoneAdmission.look(); return agentHooks.ownerConfirms.subscribe(listener); } },
    ...(inboxActions ? { inboxActions } : {}),
  });
  const gitWatch = new GitWatch();
  // 256 KiB: gitboy's /memory/files asks about up to 500 paths in one query string.
  const http = createServer({ maxHeaderSize: 256 * 1024 }, createRouteHandler({ version, modules, info, computerID, scheduleStore, scheduler, dispatches, agentHooks,
    journal, tabActivity, contextUsage, modelCatalog, modelSwitcher, settingsSwitcher, permissionModeSwitcher, sideQuestions, accountUsage, overviewMemory, resources, housekeeper, codexQuestions, launches, locatedDirectories,
    fanoutMessages, canary, streams, returns, handOffs, inbox, inboxActions, mover, succession, storePulls, gitboyWebhooks, turnQueue, browsers, browserHost, ownerBrowser, studio, privateChats, pullWatches, limitContinues, requestReviews, ownerPresses, phoneAdmission }));
  http.requestTimeout = 20_000; http.headersTimeout = 10_000; http.maxHeadersCount = 32;
  // The desktop sends its next request on the connection it has: a new one costs an SSH channel and a process.
  http.keepAliveTimeout = 20_000;
  const ws = new WebSocketServer({ noServer: true, maxPayload: 65_536, perMessageDeflate: false });
  // A paste into a watched browser arrives as one message.
  const browserWs = new WebSocketServer({ noServer: true, maxPayload: MAX_BROWSER_SOCKET_MESSAGE, perMessageDeflate: false });
  const socketPools = new SocketBudget<WebSocket>();
  let stopping = false;
  http.on("upgrade", async (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    try {
      const url = new URL(request.url || "/", "http://phren.local");
      if (!["/v1/transcripts", "/v1/status", "/v1/overview", "/v1/git/watch", "/v1/speech/transcribe", "/v1/speech/live", "/v1/simulators/stream", "/v1/browsers/stream", "/v1/browser/owner/stream", "/v1/mac/windows/stream"].includes(url.pathname) && !screenTarget(url.pathname) || url.origin !== "http://phren.local") { socket.destroy(); return; }
      // The monitor and "view" or "control" are part of the signed path; the signature leaves out a query.
      const screen = screenTarget(url.pathname);
      requireRoute(modules, "WS", screen ? `/v1/screen/${screen.mode}/:display` : url.pathname);
      const macWindow = url.pathname === "/v1/mac/windows/stream";
      const ownBrowser = url.pathname === "/v1/browser/owner/stream";
      if (macWindow || ownBrowser) {
        // Verify the actual GET before sending 101 or admitting it to the socket budget.
        try {
          if (request.method !== "GET" || !ownerRequest(request, {})) throw new Error("Owner upgrade required");
          await ownerProof.check(request, url.pathname, {}, bodyDigest(Buffer.alloc(0)));
        } catch {
          if (macWindow) await logMacWindowStreamRefusal("mac-windows-owner-only");
          if (!socket.destroyed) socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          return;
        }
      }
      let screenPhone: string | undefined;
      if (screen) {
        const refuse = (status: string) => { if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
        if (request.method === "GET" && ownerRequest(request, {})) screenPhone = await ownerProof.signer(request, url.pathname, {}, bodyDigest(Buffer.alloc(0))).catch(() => undefined);
        if (screenPhone === undefined) { refuse("403 Forbidden"); return; }
        if (request.url?.includes("?")) { refuse("400 Bad Request"); return; }
      }
      if (stopping || socket.destroyed) { socket.destroy(); return; }
      const unsupportedMacWindow = macWindow && !macWindowStreamSupported();
      // Parsed before the upgrade: an invalid server name is refused as the other routes refuse it.
      const overviewServer = url.pathname === "/v1/overview" ? selectedServer(url) : undefined;
      // Sockets are budgeted per authenticated identity (socket-budget.ts); the
      // x-phren-client header only picks a sub-pool inside that budget.
      const identity = socketIdentity(request), kind = socketKind(request);
      const sockets = ownBrowser || url.pathname === "/v1/browsers/stream" ? browserWs : ws;
      sockets.handleUpgrade(request, socket, head, client => {
        client.on("error", () => { /* ws handles protocol closes; a route may add its own cleanup. */ });
        if (unsupportedMacWindow) {
          void logMacWindowStreamRefusal("unsupported-platform");
          closeGracefully(client, 1008, "unsupported-platform");
          return;
        }
        client.once("close", () => socketPools.remove(client));
        for (const oldest of socketPools.add(client, identity, kind)) {
          // The close frame goes first so the phone learns it was evicted, not that SSH died.
          closeGracefully(oldest, 1008, "Too many connections; reconnect"); ws.clients.delete(oldest); browserWs.clients.delete(oldest);
        }
        if (overviewServer !== undefined) { overview(client, overviewServer, url.searchParams.get("watchApprovals") === "1", url.searchParams.get("resources") === "1", typedMuxRequest(url), url.searchParams.get("sudo") === "1", url.searchParams.get("secrets") === "1", url.searchParams.get("confirms") === "1", url.searchParams.get("inboxActions") === "1"); return; }
        if (url.pathname === "/v1/git/watch") { void gitWatch.stream(client, url); return; }
        if (url.pathname === "/v1/speech/transcribe") { void relayTranscription(client, url.searchParams).catch(() => failRelay(client)); return; }
        if (url.pathname === "/v1/browsers/stream") { streamBrowser(client, url.searchParams, browsers); return; }
        if (ownBrowser) { ownerBrowser.stream(client, url.searchParams); return; }
        if (url.pathname === "/v1/simulators/stream") { void streamSimulator(client, url.searchParams).catch(() => client.close(1011, "Simulator stream unavailable")); return; }
        if (macWindow) { void streamMacWindow(client, url.searchParams, true).catch(() => client.close(1011, "capture-failed")); return; }
        if (screen && screenPhone !== undefined) { void viewScreen(client, screen, screenPhone).catch(() => client.close(1011, "capture-failed")); return; }
        if (url.pathname === "/v1/speech/live") { void relayLiveSpeech(client, url.searchParams).catch(() => client.close(1011, "Spoken replies unavailable")); return; }
        void stream(client, url).catch(() => client.close(1011, "Conversation unavailable; refresh"));
      });
    } catch { socket.destroy(); }
  });
  await new Promise<void>((resolve, reject) => { http.once("error", reject); http.listen(socketPath(), () => resolve()); });
  await chmod(socketPath(), 0o600);
  // Which peers are off, before the first read waits out ssh's timeout on one (peer-reach.ts).
  void optionalHookPeers().then(({ peers }) => warmPeerReach(peers)).catch(() => undefined);
  await gitboyWebhooks.start();
  await agentHooks.start();
  // Codex panes on the Hook's own app-servers: their requests become
  // approval cards, and servers a previous Hook started are rejoined.
  codexServers.setSink({ request: (target, request, answer) => agentHooks.codexRequest(target, request, answer),
    resolved: (target, requestId) => agentHooks.codexResolved(target, requestId),
    threadChanged: previous => agentHooks.deliveries.threadChanged(previous) });
  await codexServers.adopt().catch(() => {});
  void scheduler?.tick().catch(() => {});
  const scheduleTimer = scheduler ? setInterval(() => { countTick("schedules"); void scheduler.tick().catch(() => {}); }, 30_000) : undefined;
  // Dreaming (bridge/dream-schedule.ts): each project's `dreaming` config decides; off by default.
  const dreamProject = dreamProjectOf(scheduleStore, modules.profile);
  const dreams = dreamTickerEnabled() ? new DreamScheduler({ now: () => new Date(),
    projects: () => dreamStoreProjects(scheduleStore, modules.profile),
    config: project => getDreamingConfig(scheduleStore, project),
    lastRun: project => readLastRun(scheduleStore, project),
    liveSessions: async () => (await Promise.all((await recentServers()).map(async server =>
      effectiveDreamSessions(String(server.session), await sharedSnapshot(String(server.session), 4000), dreamProject, agentHooks, codexQuestions)))).flat(),
    run: project => runDreamChild(scheduleStore, project) }) : undefined;
  const dreamTimer = dreams ? setInterval(() => { countTick("dreams"); void dreams.tick().catch(() => {}); }, DREAM_TICK_MS) : undefined;
  // Off unless PHREN_CANARY_DAILY=1 or `phren canary --daily on`.
  // Refresh the shared Codex sign-in before its workers each try to at once.
  const codexAuth = codexAppServerEnabled() && codexAuthRefreshEnabled() ? new CodexAuthKeeper(codexServers) : undefined;
  const codexAuthTimer = codexAuth ? setInterval(() => { void codexAuth.tick().catch(() => {}); }, 60 * 60_000) : undefined;
  if (codexAuth) setTimeout(() => { void codexAuth.tick().catch(() => {}); }, 60_000).unref();
  // Every store converges with its remote even when no agent session runs here (store-sync.ts).
  const storeSync = startStoreSyncLoop(scheduleStore);
  // Repo cleanup can remove ignored links even when the store never changes.
  const linkTimer = setInterval(() => {
    void import("../link/link.js").then(({ repairMissingRepoLinks }) => repairMissingRepoLinks(scheduleStore)).catch(() => {});
  }, 15 * 60_000);
  const canaryTimer = setInterval(() => { countTick("canary"); void dailyCanaryDue().then(due => due ? canary("daily") : undefined).catch(() => {}); }, 10 * 60_000);
  // Only a finding that endangers the computer reaches the phone, once (machine-health.ts `ownerFindings`).
  const healthAlerts = new HealthAlerts(finding => agentHooks.push.notifyMachineHealth({ computer: hostname(), ...finding }));
  const healthTimer = setInterval(() => { countTick("health"); void resources.read().then(value => {
    healthAlerts.observe(ownerFindings(value.health, value.disk?.freeBytes), Date.now());
    void housekeeper?.observe(value)?.catch(() => {});
  }).catch(() => {}); }, ALERT_CHECK_MS);
  const pullWatchTimer = pullWatches ? setInterval(() => { countTick("pull-watch"); void pullWatches.tick(); }, WATCH_TICK_MS) : undefined;
  const continueTimer = setInterval(() => { countTick("limit-continue"); void limitContinues.tick(); }, CONTINUE_TICK_MS);
  // The last hour behind the phone's small lines (resource-history.ts), a point a minute.
  const historyTimer = setInterval(() => { countTick("resource-history"); void resources.note().catch(() => {}); }, HISTORY_EVERY_MS);
  void resources.note().catch(() => {});
  const housekeepingTimer = setInterval(() => { countTick("housekeeping"); void housekeeper?.run().catch(() => {}); }, HOUSEKEEPING_TICK_MS);
  setTimeout(() => { void housekeeper?.run().catch(() => {}); }, 60_000).unref();
  // The inventory (sizes are slow, niced): hourly, the first a few minutes after start.
  const inventoryTimer = setInterval(() => { countTick("housekeeping-scan"); void housekeeper?.scan().catch(() => {}); }, HOUSEKEEPING_SCAN_MS);
  setTimeout(() => { void housekeeper?.scan().catch(() => {}); }, 3 * 60_000).unref();
  let recording = false;
  const activityTimer = setInterval(() => {
    countTick("activity");
    // Served OpenCode panes: follow new ones, drop those whose process is gone.
    agentHooks.paneServers.tick();
    overviewMemory.keepWarm();
    if (recording) return;
    recording = true;
    void (async () => {
      // The server list is reused for SERVER_LIST_REUSE_MS instead of pinging
      // every Herdr directory each tick, and a snapshot an open chat or the
      // overview fetched in the last four seconds is reused; otherwise each
      // tick still takes its own, so activity keeps its 5 s resolution.
      const live = await recentServers();
      await tabActivity.pruneServers(live.map(server => String(server.session)));
      for (const server of live) {
        try {
          const name = String(server.session), current = await sharedSnapshot(name, 4000);
          const { generation } = await tabActivity.observe(name, current);
          await journal.record(name, objects(current.panes));
          // Phone messages a pane still holds: fail loudly when it closed,
          // restarted or finished without them.
          await agentHooks.deliveries.observe(name, objects(current.panes)).catch(() => {});
          // A Codex app-server whose pane closed is stopped; a dead one forgotten.
          await codexServers.reap(name, current).catch(() => {});
          // Approvals drawn in a terminal reach a phone with phren closed.
          await agentHooks.observeWaitingPanes(name, objects(current.panes), async pane => {
            const state = await paneChatState(name, pane, { tokenWhenIdentified: false });
            const parsed = targetSchema.safeParse({ server: name, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id,
              source: pane.agent, session: state.sessionId });
            if (parsed.success) await sessionStalls.observe(parsed.data, pane);
            return parsed.success ? parsed.data : undefined;
          });
          await tabActivity.recordStatus(name, await effectiveStatusRows(name, current, undefined, agentHooks), generation);
        }
        catch { /* A disconnected computer keeps its previous local activity. */ }
      }
      await codexServers.sweep(live.map(server => String(server.session))).catch(() => {});
      // Dispatch returns ride this tick and its shared snapshots. The returns
      // loop throttles its own peer polls and never holds up activity.
      void turnQueue.tick().catch(() => {});
      void handOffs?.tick().catch(() => {});
      void mover.reconcile().catch(() => {});
      void succession?.reconcile().catch(() => {});
      void returns?.tick();
      void announceScreenPolicy((phones, control) => agentHooks.push.notifyMachineHealth({ computer: hostname(), id: "screen-view", title: control ? "Screen control was switched on" : "Screen view was switched on",
        detail: `These phones may now ${control ? "view its screen and use its mouse and keyboard" : "view its screen"}: ${phones}.`, fix: "Not you? Run `phren screen off` there." })).catch(() => {});
      void inbox?.tick().then(items => inboxPush?.observe(items)).catch(() => {});
    })().finally(() => { recording = false; }).catch(() => {});
  }, 5000);
  await new Promise<void>(resolve => {
    const stop = () => {
      process.off("SIGTERM", stop); process.off("SIGINT", stop);
      stopping = true;
      // Active leases close through their session callback before badge cleanup.
      // Also close streams whose admission has not reached the lease yet.
      const macWindowsStopped = stopMacWindows();
      closeMacWindowStreams();
      closeScreenViews();
      browsers.close(); void browserHost?.stop(); void ownerBrowser.stop(); studio?.close(); privateChats?.close(); gitboyWebhooks.stop(); storePulls.stop(); storeSync.stop(); fanoutMessages.close(); stopRetention();
      for (const timer of [linkTimer, scheduleTimer, dreamTimer, canaryTimer, healthTimer, pullWatchTimer, continueTimer, historyTimer, housekeepingTimer, inventoryTimer, codexAuthTimer, activityTimer]) clearInterval(timer);
      scheduler?.close(); codeReindexer?.close(); codexServers.close(); gitWatch.close(); agentHooks.close();
      for (const server of [ws, browserWs]) server.clients.forEach(c => c.terminate());
      terminateClosing(); ws.close(); browserWs.close(); http.close(() => resolve(macWindowsStopped)); http.closeAllConnections();
      stopProbes();
    };
    process.once("SIGTERM", stop); process.once("SIGINT", stop);
  });
  await unlink(socketPath()).catch(() => {});
}
