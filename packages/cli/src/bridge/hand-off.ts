import { liveWorker, workingCount, type LiveWorker } from "./live-workers.js";
import { handOffSubmitted, redactPeerHandoff } from "./peer-handoff.js";
import { randomUUID } from "node:crypto";
import { deliveryIdSchema } from "./prompt-once.js";
import { terminalPaneFromEnv } from "./terminal.js";
import { z } from "zod";
import { computerName } from "./computers.js";
import { hookRequest } from "./client.js";
import { peersThroughHook } from "./peer-fanout.js";
import { moveToSchema, projectName, type OriginPane } from "./dispatch.js";
import { paneProject } from "./approval-summary.js";
import { isAccountSlug } from "./claude-accounts.js";
import { accountWindows, type WindowRoom } from "./account-choice.js";
import { resetsIn } from "../computers/read.js";
import type { AccountUsage } from "./usage.js";
import { grantLabel, findGrant } from "./grants.js";
import { hookPeers, peerRequest, type HookPeer } from "./peers.js";
import { BridgeError, errorCode, id, object, objects, sessionId, targetSchema, type Json, type Target } from "./protocol.js";
import { findPhrenPath } from "../phren-paths.js";
import { listMachines } from "../profile-store.js";
import { localNames } from "./computer-names.js";
import { computerLabel, foldComputers, linkedComputer, type PeerFacts } from "./computer-identity.js";

export { computerLabel };

const promptText = z.string().min(1).max(32768).refine(value => !/[\x00-\x08\x0b-\x1f\x7f]/.test(value));

export const handOffSchema = z.object({
  computer: computerName.optional().describe("Enrolled computer name. Omit for this computer."),
  target: targetSchema.optional().describe("Complete live target for the existing session."),
  session: sessionId.optional().describe("Session id to resolve through the Hook workspace overview."),
  project: projectName.optional().describe("Project slug this hand-off belongs to, for conductor grant matching."),
  account: z.string().refine(isAccountSlug, "Account must be default or a lowercase slug.").optional()
    .describe("Claude account id the session must run under (default, or a slug). A session of another account is refused; a row without an account counts as default."),
  mode: z.enum(["queue", "now"]).optional().describe("Queue without interrupting (default), or interrupt a working turn and send at the idle prompt."),
  replaceQueued: z.boolean().optional().describe("Withdraw this sender's older queued hand-offs to this session."),
  deliveryId: deliveryIdSchema.describe("Stable message id to keep on retries or to check status."),
  status: z.boolean().optional().describe("Read delivery status without sending; requires deliveryId."),
  text: promptText.optional().describe("Prompt to deliver to the existing session, at most 32768 characters."),
}).strict().superRefine((value, context) => {
  if (value.status ? !value.deliveryId || value.text !== undefined : !value.text) context.addIssue({ code: "custom", message: "A send requires text; a status query requires deliveryId and no text." });
  if ((value.target === undefined) === (value.session === undefined)) context.addIssue({ code: "custom", message: "Provide exactly one of target or session." });
});
export type HandOffInput = z.infer<typeof handOffSchema>;

type Request = (route: string, data?: Json) => Promise<Json>;

/** The pane's project (its folder) or workspace label, for the conductor's
 * card; never a reason to fail a delivery. */
function labelOf(group: Json, tab: Json): string | undefined {
  const folder = typeof tab.cwd === "string" && tab.role !== "conductor" ? tab.cwd.split("/").filter(Boolean).at(-1) : undefined;
  return folder || (typeof group.label === "string" && group.label ? group.label : undefined);
}

/** The account id an overview row runs under; a row without one is the default account. */
const accountOf = (tab: Json): string => typeof object(tab.account).id === "string" ? String(object(tab.account).id) : "default";

async function findInOverview(request: Request, match: (target: Target) => boolean, server?: string, includeSplits = false): Promise<{ target: Target; label?: string; account: string } | undefined> {
  const route = server ? `/v1/workspaces?server=${encodeURIComponent(server)}` : "/v1/workspaces";
  const overview = await request(route);
  let found: { target: Target; label?: string; account: string } | undefined;
  const consider = (candidate: unknown, group: Json, pane: Json) => {
    const parsed = targetSchema.safeParse(candidate);
    if (!parsed.success || !match(parsed.data)) return;
    if (found) throw new BridgeError(409, "Several live panes match. Specify the complete target.");
    found = { target: parsed.data, label: labelOf(group, pane), account: accountOf(pane) };
  };
  for (const group of objects(overview.groups)) for (const tab of objects(group.children)) {
    if (!includeSplits || !(Number(tab.agentPaneCount) > 1)) {
      consider(tab.target, group, tab);
      continue;
    }
    const name = server ?? "default";
    const query = new URLSearchParams({ server: name, groupId: String(group.id), childId: String(tab.id) });
    const split = await request(`/v1/workspaces/panes?${query}`);
    if (split.groupId !== group.id || split.childId !== tab.id) throw new BridgeError(409, "The split tab changed. Refresh and try again.");
    for (const pane of objects(split.panes)) {
      consider({ server: name, workspace: group.id, tab: tab.id, pane: pane.id, source: pane.agent, session: pane.sessionId }, group, pane);
    }
  }
  return found;
}

async function targetFromOverview(request: Request, wanted: string | Target, server?: string, account?: string): Promise<{ target: Target; label?: string }> {
  let found = await findInOverview(request, target => typeof wanted === "string" ? target.session === wanted
    : target.server === wanted.server && target.workspace === wanted.workspace && target.tab === wanted.tab
      && target.pane === wanted.pane && target.source === wanted.source && target.session === wanted.session, server, typeof wanted === "string");
  // A split tab has no single target in the overview. Its pane list has each conversation and account.
  if (!found && typeof wanted !== "string") {
    const query = new URLSearchParams({ server: wanted.server, groupId: wanted.workspace, childId: wanted.tab });
    const tab = await request(`/v1/workspaces/panes?${query}`);
    const pane = objects(tab.panes).find(item => item.id === wanted.pane && item.agent === wanted.source && item.sessionId === wanted.session);
    if (tab.groupId === wanted.workspace && tab.childId === wanted.tab && pane) {
      found = { target: wanted, label: labelOf(tab, pane), account: accountOf(pane) };
    }
  }
  if (!found) throw new BridgeError(404, "No live session with that id appears in the workspace overview.");
  if (account && found.account !== account) throw new BridgeError(409, `That session runs under account ${found.account}, not ${account}.`, { code: "account_mismatch" });
  return found;
}

/** A stable delivery id names a message on the receiving Hook. The Hook
 * queues busy targets and retains outcomes across restarts. */
/** The Hook of `computer` (this one when undefined): its request function, and its peer when it is another computer. */
async function hookFor(computer: string | undefined): Promise<{ request: Request; peer?: HookPeer }> {
  if (computer === undefined) return { request: (route, body) => hookRequest(route, body) };
  // No hooks.yaml only matters when the name turns out to be another computer.
  let peersError: unknown;
  const peers = await hookPeers().catch(error => { peersError = error; return [] as HookPeer[]; });
  // An alias or hostname (`Mac`, `Desk.local`) names the same computer as its hooks.yaml name.
  const named = peers.some(candidate => candidate.name === computer) ? undefined : await linkedComputer(computer).catch(() => undefined);
  if (named && "local" in named) return { request: (route, body) => hookRequest(route, body) };
  if (peersError) throw peersError;
  const found = peers.find(candidate => candidate.name === (named && "peer" in named ? named.peer : computer));
  if (!found) throw new BridgeError(404, "Unknown computer. Add its verified connection to hooks.yaml.");
  return { peer: found, request: (route, body) => peerRequest(found, route, body) };
}

export async function handOff(input: unknown, options: { deliveryId?: string; notifySender?: boolean; bypassConductor?: boolean; caller?: OriginPane; senderId?: string } = {}): Promise<{ ok: boolean; delivered: boolean; submitted?: boolean; target: Target; queued?: boolean; deliveryId?: string; state?: string; interrupted?: boolean; interruptedAt?: string; error?: string; deliveryUncertain?: boolean; unsubmitted?: boolean; label?: string; granted?: string }> {
  const data = handOffSchema.parse(input);
  if (!options.bypassConductor) {
    const here = await terminalPaneFromEnv();
    if (here) return await hookRequest("/v1/conductor/call", { action: "hand_off", data, origin: here }) as unknown as Awaited<ReturnType<typeof handOff>>;
  }
  const { request, peer } = await hookFor(data.computer);
  let resolved = data.target ? undefined : await targetFromOverview(request, data.session!, peer?.server, data.account);
  const target = data.target ?? resolved!.target;
  if (peer && target.server !== peer.server) throw new BridgeError(400, "The target belongs to a different Herdr server on that computer.");
  if (data.target && data.account && !data.status) resolved = await targetFromOverview(request, target, target.server, data.account);
  const grant = await findGrant({ action: "hand_off", project: data.project, computer: data.computer });
  let origin: Target | undefined;
  if (!data.status && options.notifySender !== false) {
    const here = options.caller ?? await terminalPaneFromEnv();
    if (here) origin = await findInOverview((route, body) => hookRequest(route, body), found => found.server === here.server && found.pane === here.pane, here.server).then(found => found?.target, () => undefined);
  }
  const originComputer = peer && origin ? await hookRequest("/v1/health").then(health => object(health.computer).name, () => undefined) : undefined;
  const senderId = !origin && !options.caller ? options.senderId : undefined;
  if (!data.status && data.replaceQueued && (!origin && !senderId || origin && peer && typeof originComputer !== "string")) {
    throw new BridgeError(409, "Cannot replace messages without identifying the sender.");
  }
  const deliveryId = data.deliveryId ?? options.deliveryId ?? randomUUID().replaceAll("-", "");
  const result = await request(data.status ? "/v1/hand-off/status" : "/v1/hand-off", { target, deliveryId,
    ...(!data.status ? {
      ...(data.mode === "now" ? { mode: data.mode } : {}),
      ...(data.replaceQueued ? { replaceQueued: true } : {}),
      ...(senderId ? { senderId } : {}),
      text: peer ? redactPeerHandoff(data.text!) : data.text, ...(origin ? { origin, ...(typeof originComputer === "string" ? { originComputer } : {}) } : {}) } : {}) });
  // A bare ok only acknowledges typing. Even an unchanged, busy Codex pane
  // may have kept the text in its composer instead of submitting a turn.
  const delivered = handOffSubmitted(result);
  // Reuse the label from session resolution or the account check when available.
  const label = resolved ? resolved.label
    : await findInOverview(request, found => found.pane === target.pane && found.session === target.session, peer?.server)
      .then(found => found?.label, () => undefined);
  const queued = result.queued === true && result.deliveryUncertain !== true;
  // The Hook answers with the conversation that has the message.
  const accepted = targetSchema.safeParse(result.target);
  return { ok: delivered || queued, delivered, target: accepted.success ? accepted.data : target,
    ...(typeof result.submitted === "boolean" ? { submitted: delivered } : {}),
    ...(result.interrupted === true ? { interrupted: true } : {}),
    ...(typeof result.interruptedAt === "string" ? { interruptedAt: result.interruptedAt } : {}),
    ...(typeof result.error === "string" ? { error: result.error } : {}),
    ...(queued ? { queued: true } : {}),
    ...(typeof result.deliveryId === "string" ? { deliveryId: result.deliveryId } : {}),
    ...(typeof result.state === "string" ? { state: result.state } : {}),
    ...(!delivered && !queued && (result.ok === true || result.deliveryUncertain === true) ? { deliveryUncertain: true } : {}),
    ...(result.unsubmitted === true ? { unsubmitted: true } : {}),
    ...(label ? { label } : {}), ...(grant ? { granted: grantLabel(grant) } : {}) };
}

export const moveSessionSchema = z.object({
  computer: computerName.optional().describe("Enrolled computer the session runs on. Omit for this computer."),
  target: targetSchema.optional().describe("Complete live target of the session to move."),
  session: sessionId.optional().describe("Session id to resolve through the Hook workspace overview."),
  pane: id.optional().describe("Pane id (as Herdr or tmux shows it, e.g. wC9:p1) of the session to move, resolved through the Hook workspace overview."),
  harness: moveToSchema.shape.harness,
  account: moveToSchema.shape.account,
  model: moveToSchema.shape.model,
  effort: moveToSchema.shape.effort,
  resume: z.boolean().optional().describe("Switch a Claude conversation to another Claude account on this computer without a hand-off: the old agent exits, its transcript is copied into that account's home and the same conversation resumes there, so an account at its usage limit can still switch. Needs harness claude and account."),
  id: z.string().uuid().optional().describe("Move id: keep it on a retry, or pass it with status:true to read where the move is."),
  status: z.boolean().optional().describe("Read the move's state without starting one; requires id."),
  wait: z.boolean().optional().describe("Wait (up to five minutes) until the move finished or failed. Defaults to true."),
}).strict().superRefine((value, context) => {
  if (!value.status && [value.target, value.session, value.pane].filter(item => item !== undefined).length !== 1) context.addIssue({ code: "custom", message: "Provide exactly one of target, session or pane." });
  if (value.status && !value.id) context.addIssue({ code: "custom", message: "A status query requires id." });
  if (value.resume && (value.harness !== "claude" || !value.account || value.computer)) context.addIssue({ code: "custom", message: "resume switches a Claude conversation on its own computer to another account: harness claude, an account, and no computer." });
});

const MOVE_WAIT_MS = 5 * 60_000;

/** The live session in a pane, by the pane id the terminal shows. */
async function paneTarget(request: Request, pane: string, server?: string): Promise<Target> {
  const found = await findInOverview(request, target => target.pane === pane, server, true);
  if (!found) throw new BridgeError(404, "No live session in that pane appears in the workspace overview.");
  return found.target;
}

/**
 * Moves a live session to another harness on its own computer (session-move.ts):
 * the agent writes a hand-off and exits, and the new agent starts in its pane
 * with it. Answers with the move record; a dispatched worker's receipt follows
 * the move on its next poll.
 */
export async function moveSession(input: unknown, options: { waitMs?: number; pollMs?: number; agent?: boolean } = {}): Promise<{ ok: boolean; move: Json; settled: boolean }> {
  const data = moveSessionSchema.parse(input);
  const { request, peer } = await hookFor(data.computer);
  const read = async (id: string) => object((await request(`/v1/sessions/move?id=${encodeURIComponent(id)}`)).move);
  const settled = (move: Json) => move.state === "moved" || move.state === "failed";
  let move: Json;
  if (data.status) move = await read(data.id!);
  else {
    const target = data.target ?? (data.session ? (await targetFromOverview(request, data.session, peer?.server)).target : await paneTarget(request, data.pane!, peer?.server));
    if (peer && target.server !== peer.server) throw new BridgeError(400, "The target belongs to a different Herdr server on that computer.");
    const to = { harness: data.harness, ...(data.account ? { account: data.account } : {}), ...(data.model ? { model: data.model } : {}), ...(data.effort ? { effort: data.effort } : {}) };
    move = object((await request("/v1/sessions/move", { target, to: moveToSchema.parse(to), ...(options.agent ? { origin: "agent" } : {}), ...(data.id ? { id: data.id } : {}),
      ...(data.resume ? { continuation: "resume" } : {}) })).move);
    if (data.wait !== false && typeof move.id === "string") {
      const until = Date.now() + (options.waitMs ?? MOVE_WAIT_MS);
      while (!settled(move) && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 3_000));
        move = await read(String(move.id)).catch(() => move);
      }
    }
  }
  return { ok: move.state !== "failed", move, settled: settled(move) };
}

/** One live agent pane, on this computer or an enrolled one. */
export interface LiveSession {
  dispatch?: string; headless?: boolean; session?: string;
  workers?: (LiveWorker & { computer: string })[];
  computer: string; local: boolean; project?: string; label?: string; title?: string; agent?: string;
  status?: string; role?: string; branch?: string; model?: string; target?: Target;
  /** Claude account id, when the Hook knows it; absent means the default account or an unknown one. */
  account?: string;
  /** Seconds since the tab last changed, when the Hook has seen it change. */
  idleFor?: number;
  /** Set when the main turn ended and this many background tasks keep the session `working`. */
  backgroundTasks?: number;
  stalled?: boolean; stallFor?: number; stalledSince?: string;
  /** A Claude session's account room: its 5-hour and weekly windows. */
  quota?: ClaudeQuota;
}

/** One window's room as live_sessions shows it. */
export type QuotaWindow = WindowRoom & { resetsIn?: string };
export interface ClaudeQuota { fiveHour?: QuotaWindow; week?: QuotaWindow }
/** One signed-in Claude account on one computer, with its room. */
export interface ClaudeAccountRoom extends ClaudeQuota { computer: string; account: string; label?: string; email?: string }

const CLAUDE_USAGE_ROUTE = "/v1/usage?sources=claude&accounts=all";

/** Each Claude account's room in one computer's usage answer. */
export function claudeAccountRooms(answer: Json, computer: string, now = Date.now()): ClaudeAccountRoom[] {
  const window = (room: WindowRoom | undefined): QuotaWindow | undefined => {
    if (!room) return undefined;
    const until = room.resetsAt ? resetsIn(room.resetsAt, now) : undefined;
    return { ...room, ...(until ? { resetsIn: until } : {}) };
  };
  return objects(answer.accounts).filter(row => row.source === "claude" && Array.isArray(row.windows)).map(row => {
    const usage = row as unknown as AccountUsage;
    const { fiveHour, week } = accountWindows(usage, now);
    const five = window(fiveHour), seven = window(week);
    return { computer, account: usage.account?.id ?? "default", ...(usage.account?.label ? { label: usage.account.label } : {}),
      ...(usage.account?.email ? { email: usage.account.email } : {}), ...(five ? { fiveHour: five } : {}), ...(seven ? { week: seven } : {}) };
  });
}

/** Owner-visible login metadata and remaining allowance for continuation.
 * Config paths, identity hashes and provider credentials stay on the Hook. */
export function claudeMoveAccounts(answer: Json): Array<{ id: string; email?: string; plan?: string; fiveHourLeft?: number; weekLeft?: number; resetsAt?: string; fiveHourResetsAt?: string; weekResetsAt?: string }> {
  return claudeAccountRooms(answer, "local").map(room => ({ id: room.account,
    ...(room.email ? { email: room.email } : {}),
    ...(typeof object(objects(answer.accounts).find(row => row.source === "claude" && object(row.account).id === room.account)?.subscription).plan === "string" ? { plan: String(object(objects(answer.accounts).find(row => row.source === "claude" && object(row.account).id === room.account)?.subscription).plan) } : {}),
    ...(room.fiveHour?.resetsAt ? { fiveHourResetsAt: room.fiveHour.resetsAt } : {}),
    ...(room.week?.resetsAt ? { weekResetsAt: room.week.resetsAt } : {}),
    ...(room.fiveHour?.leftPercent !== undefined ? { fiveHourLeft: room.fiveHour.leftPercent } : {}),
    ...(room.week?.leftPercent !== undefined ? { weekLeft: room.week.leftPercent } : {}),
    ...(room.fiveHour?.resetsAt ?? room.week?.resetsAt ? { resetsAt: room.fiveHour?.resetsAt ?? room.week?.resetsAt } : {}),
  }));
}

function sessionsFrom(overview: Json, computer: string, local: boolean, usage: Json | undefined, accounts: ClaudeAccountRoom[], now = Date.now()): LiveSession[] {
  const rooms = usage ? claudeAccountRooms(usage, computer, now) : [];
  accounts.push(...rooms);
  // Usage can merge several homes for one login. A cached overview can also
  // name the previous login in a home. Keep login keys out of the public rows.
  const logins = new Map(objects(usage?.accounts).filter(row => row.source === "claude")
    .map(row => [object(row.account).id ?? "default", object(row.account).key]));
  const roomFor = (account: Json) => rooms.find(room => {
    const key = logins.get(room.account);
    return key && account.key ? key === account.key : room.account === (account.id ?? "default");
  });
  const sessions: LiveSession[] = [];
  for (const group of objects(overview.groups)) for (const tab of objects(group.children)) {
    if (typeof tab.agent !== "string" || !tab.agent) continue;
    // A worker opened as a tab in the conductor's workspace is named by its
    // tab (Herdr's bare tab numbers do not count), never as the conductor.
    const inConductorWorkspace = tab.role !== "conductor" && objects(group.children).some(other => other.role === "conductor");
    const label = inConductorWorkspace ? (typeof tab.label === "string" && !/^\d+$/.test(tab.label) ? tab.label : undefined) : group.label;
    const target = targetSchema.safeParse(tab.target);
    const cwd = typeof tab.cwd === "string" ? tab.cwd : "";
    const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
    const changedAt = typeof tab.lastChangedAt === "string" ? Date.parse(tab.lastChangedAt) : NaN;
    const workers = objects(tab.workers).flatMap(row => {
      const parsed = liveWorker.safeParse(row);
      return parsed.success ? [{ ...parsed.data, computer }] : [];
    });
    const room = tab.agent === "claude" ? roomFor(object(tab.account)) : undefined;
    const quota = room?.fiveHour || room?.week ? { ...(room.fiveHour ? { fiveHour: room.fiveHour } : {}), ...(room.week ? { week: room.week } : {}) } : undefined;
    // A conductor sits in the store, not a project.
    sessions.push({ computer, local, ...(quota ? { quota } : {}), ...(workers.length ? { workers } : {}), project: tab.role === "conductor" ? undefined : text(tab.project) ?? text(paneProject(cwd)), label: text(label) ?? (tab.headless ? text(tab.label) : undefined),
      ...(tab.headless ? { headless: true, session: text(tab.session) } : {}), ...(text(tab.dispatch) ? { dispatch: text(tab.dispatch) } : {}),
      title: text(tab.title), agent: tab.agent, status: text(tab.agentStatus), role: text(tab.role),
      branch: text(tab.branch), model: text(tab.model), ...(typeof object(tab.account).id === "string" ? { account: String(object(tab.account).id) } : {}), ...(target.success ? { target: target.data } : {}),
      ...(typeof tab.backgroundTasks === "number" && tab.backgroundTasks > 0 ? { backgroundTasks: tab.backgroundTasks } : {}),
      ...(tab.stalled === true ? { stalled: true, stallFor: Number(tab.stallFor), stalledSince: String(tab.stalledSince) } : {}),
      ...(Number.isFinite(changedAt) ? { idleFor: Math.max(0, Math.floor((now - changedAt) / 1000)) } : {}) });
  }
  return sessions;
}

/** A registered computer this Hook cannot see, with the other names the store
 * registers it under. */
export interface NotLinkedComputer { name: string; aliases?: string[] }

/** Computers the store registers (machines.yaml) that this Hook has no
 * verified connection to, so their sessions cannot be listed from here: the
 * unlinked rows of `foldComputers`, which folds names by first label and by
 * shared profile into the computers it can see. */
export function notLinkedFrom(store: string | null, here: string, peers: readonly PeerFacts[]): NotLinkedComputer[] {
  if (!store) return [];
  const machines = listMachines(store);
  if (!machines.ok) return [];
  return foldComputers({ local: { names: [here, ...localNames()] }, peers, machines: machines.data })
    .filter(row => !row.linked).map(row => row.aliases.length ? { name: row.name, aliases: row.aliases } : { name: row.name });
}

/** As `notLinkedFrom` for a flat list of names the linked computers answer
 * to, each standing for its own computer. */
export function notLinkedComputers(store: string | null, here: string, linked: readonly string[]): NotLinkedComputer[] {
  return notLinkedFrom(store, here, linked.map(name => ({ name, address: name })));
}

export interface LiveSessions {
  working: number;
  sessions: LiveSession[];
  unreachable: { computer: string; error: string; code?: string }[];
  /** Registered in the store but not linked in hooks.yaml: unknown, not idle. */
  notLinked: NotLinkedComputer[];
  enrolled: number;
  /** Every signed-in Claude account on each computer that answered, with its 5-hour and weekly room. */
  claudeAccounts?: ClaudeAccountRoom[];
  peerError?: string;
}

/** Every live agent the conductor could hand work to: this computer's Herdr
 * overview plus each enrolled computer's, read through its verified Hook.
 * An unreachable computer is reported, never silently dropped. */
export async function listLiveSessions(options: { store?: string | null } = {}): Promise<LiveSessions> {
  const health = await hookRequest("/v1/health");
  const [overview, localUsage] = await Promise.all([hookRequest("/v1/workspaces?fleet=1"), hookRequest(CLAUDE_USAGE_ROUTE, undefined, undefined, 10_000).catch(() => undefined)]);
  // Through the Hook, which knows which peers are off: a process of its own would wait out each one's SSH timeout.
  const { peers, peerError, ask, localName } = await peersThroughHook(["/v1/workspaces?fleet=1", "/v1/health", CLAUDE_USAGE_ROUTE]);
  const host = object(health.computer).name;
  const here = localName ?? (typeof host === "string" ? host : "this computer");
  const claudeAccounts: ClaudeAccountRoom[] = [];
  const sessions = sessionsFrom(overview, here, true, localUsage, claudeAccounts);
  const unreachable: LiveSessions["unreachable"] = [];
  // Names each peer answers to (its hostname, Bonjour name), so a computer
  // registered under another of its names is not reported as unlinked.
  const peerNames = new Map<string, string[]>();
  await Promise.all(peers.map(async peer => {
    try {
      const [overview, health, usage] = await Promise.all([ask(peer, "/v1/workspaces?fleet=1"), ask(peer, "/v1/health").catch(() => ({})),
        ask(peer, CLAUDE_USAGE_ROUTE).catch(() => undefined)]);
      sessions.push(...sessionsFrom(overview, peer.name, false, usage, claudeAccounts));
      const computer = object(object(health).computer);
      peerNames.set(peer.name, [computer.name, ...(Array.isArray(computer.aliases) ? computer.aliases : [])].filter((name): name is string => typeof name === "string"));
    } catch (error) {
      const code = errorCode(error);
      unreachable.push({ computer: peer.name, error: error instanceof Error ? error.message : "Unreachable.", ...(code ? { code } : {}) });
    }
  }));
  const store = options.store !== undefined ? options.store : findPhrenPath();
  const notLinked = notLinkedFrom(store, here, peers.map(peer => ({ name: peer.name, address: peer.address, names: peerNames.get(peer.name) })));
  claudeAccounts.sort((a, b) => a.computer.localeCompare(b.computer) || a.account.localeCompare(b.account));
  return { sessions, working: workingCount(sessions), unreachable, notLinked, enrolled: peers.length, ...(claudeAccounts.length ? { claudeAccounts } : {}), ...(peerError ? { peerError } : {}) };
}
