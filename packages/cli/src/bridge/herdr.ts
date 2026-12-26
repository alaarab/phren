import { snapshotForeground } from "./pane-foreground.js";
import { paneBrowserWatch } from "./browser-watch.js";
import { createHmac, randomBytes } from "node:crypto";
import { paneAccount, paneAccountKey, notePaneTranscript } from "./pane-accounts.js";
import type { AccountRef } from "./claude-accounts.js";
import { connect } from "node:net";
import { homedir } from "node:os";
import { open, readdir, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { execProbe as exec } from "./probe-processes.js";
import { BridgeError, id, object, objects, requestID, serverName, provider, sessionId, type Json, type OfflineCode, type Target, type StartingTarget } from "./protocol.js";
import { logger } from "../logger.js";
import { recordedSession } from "./agent-hook-stores.js";
import { paneRecord, recordTitle } from "./session-activity.js";
import { panesByTab, tabActivityKey, type TabActivityStamp } from "./tab-activity.js";
import { intervalFromEnv } from "./limits.js";
import { countHerdr, countIdentity } from "./metrics.js";
import { phrenStoreRoot } from "./transcripts.js";
import { assignDaemonConversation, daemonRollouts, processTable, resumedConversation, sameDirectory, startedAt, START_SLACK_MS, type CodexPaneStart } from "./codex-daemon.js";
import { codexServers } from "./codex-servers.js";
import { opencodeServiceSession, unresolvedServiceTitle } from "./opencode-service.js";

// terminal.ts and terminal-tmux.ts import this module, so it reaches them at
// call time; a static import back would be an import cycle.
const terminal = () => import("./terminal.js");

export function herdrRoot(): string { return process.env.PHREN_HERDR_HOME || path.join(homedir(), ".config/herdr"); }
/** Where Herdr's socket for `server` lives. */
export function herdrSocketPath(server: string): string { return herdrSocket(server); }
function herdrSocket(server: string): string {
  serverName.parse(server);
  return path.join(herdrRoot(), ...(server === "default" ? [] : ["sessions", server]), "herdr.sock");
}

/** The Herdr pane this process runs in, from the variables Herdr sets for
 * every pane: the server its socket belongs to plus the pane's ids. */
export function herdrPaneFromEnv(env: NodeJS.ProcessEnv = process.env): { server: string; workspace: string; tab: string; pane: string } | undefined {
  if (env.HERDR_ENV !== "1" || !env.HERDR_SOCKET_PATH) return undefined;
  const socket = path.resolve(env.HERDR_SOCKET_PATH), root = path.resolve(herdrRoot());
  const server = socket === path.join(root, "herdr.sock") ? "default"
    : socket.startsWith(path.join(root, "sessions") + path.sep) ? path.basename(path.dirname(socket)) : undefined;
  const { HERDR_WORKSPACE_ID: workspace, HERDR_TAB_ID: tab, HERDR_PANE_ID: pane } = env;
  if (!server || !workspace || !tab || !pane) return undefined;
  return { server, workspace, tab, pane };
}

/** A socket failure keeps its errno so "not running", "stale socket" and "permissions" stay distinct. */
export function herdrSocketError(error: Error): BridgeError {
  const code = (error as NodeJS.ErrnoException).code;
  const reason = code === "ENOENT" ? "Herdr is not running"
    : code === "ECONNREFUSED" ? "stale socket, Herdr is not listening"
    : code === "EACCES" || code === "EPERM" ? "this user may not open Herdr's socket"
    : undefined;
  const tag = code && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "unknown error";
  const offline: OfflineCode = code === "ENOENT" ? "herdr-not-running" : code === "ECONNREFUSED" ? "herdr-stale-socket"
    : code === "EACCES" || code === "EPERM" ? "herdr-permission" : "herdr-unreachable";
  return new BridgeError(503, `Herdr is not reachable on this computer (${tag}${reason ? `: ${reason}` : ""}).`, { code: offline });
}

const optionalReadFailures = new Map<string, string>();
/**
 * For pane reads whose callers treat text as optional: the caller still gets
 * nothing, but the reason is logged once per target (again only if it changes).
 */
export function noteOptionalReadFailure(what: string, key: string, error: unknown): void {
  const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 200);
  if (optionalReadFailures.get(key) === reason) return;
  if (optionalReadFailures.size >= 256) optionalReadFailures.clear();
  optionalReadFailures.set(key, reason);
  logger.warn("herdr", `${what} for ${key} failed: ${reason}`);
}

/** Herdr's documented newline JSON socket API. No shell, UI focus, or inherited caller context. */
export async function rpc(server: string, method: string, params: Json = {}, signal?: AbortSignal, timeoutMs = 10_000): Promise<Json> {
  const socket = herdrSocket(server);
  countHerdr(method);
  const metadata = await stat(socket).catch(error => { throw herdrSocketError(error); });
  if (!metadata.isSocket() || (process.getuid && metadata.uid !== process.getuid())) throw new BridgeError(503, "The Herdr socket is unavailable.", { code: "herdr-permission" });
  return new Promise((resolve, reject) => {
    const client = connect(socket);
    const key = requestID();
    let pending = Buffer.alloc(0);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error, result?: Json) => {
      if (deadline) clearTimeout(deadline);
      signal?.removeEventListener("abort", abort);
      client.destroy();
      if (error) reject(error); else resolve(result!);
    };
    const abort = () => finish(new BridgeError(499, "Request cancelled."));
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener("abort", abort, { once: true });
    deadline = setTimeout(() => finish(new BridgeError(504, "Herdr did not answer. Refresh before trying again.", { code: "herdr-timeout" })), timeoutMs);
    client.on("error", error => finish(herdrSocketError(error)));
    client.on("end", () => finish(new BridgeError(503, "Herdr closed the request before confirming it.")));
    client.on("connect", () => client.write(JSON.stringify({ id: key, method, params }) + "\n"));
    client.on("data", bytes => {
      pending = Buffer.concat([pending, typeof bytes === "string" ? Buffer.from(bytes) : bytes]);
      if (pending.length > 4_194_304) { finish(new BridgeError(413, "Herdr response is too large.")); return; }
      const end = pending.indexOf(10);
      if (end < 0) return;
      try {
        const value = object(JSON.parse(pending.subarray(0, end).toString()));
        if (value.id !== key) throw new Error("Mismatched response");
        if (value.error) {
          const code = typeof object(value.error).code === "string" ? String(object(value.error).code).slice(0, 64) : undefined;
          // Herdr's own words say what went wrong; keep them, bounded and plain.
          const said = String(object(value.error).message ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 200);
          throw new BridgeError(409, said ? `Herdr: ${said}` : "Herdr could not perform this action. Refresh the session before trying again.", code ? { herdrCode: code } : undefined);
        }
        finish(undefined, object(value.result));
      } catch (error) { finish(error instanceof Error ? error : new Error("Invalid Herdr response")); }
    });
  });
}

/** How long the activity timer reuses the list of running Herdr servers
 * before pinging every server directory again. */
export const SERVER_LIST_REUSE_MS = intervalFromEnv("PHREN_SERVER_LIST_REUSE_MS", 30_000, 0, 600_000);
let serverList: { at: number; value: Promise<Json[]> } | undefined;
/** The names the last `servers()` found running. */
let knownServers: string[] | undefined;
/** The running servers, reusing a list at most `maxAgeMs` old. For
 * background work only: a route that answers the phone calls `servers()`. */
export async function recentServers(maxAgeMs = SERVER_LIST_REUSE_MS): Promise<Json[]> {
  if (serverList && Date.now() - serverList.at < maxAgeMs) return serverList.value;
  const value = servers();
  serverList = { at: Date.now(), value };
  value.catch(() => { if (serverList?.value === value) serverList = undefined; });
  return value;
}

export async function servers(): Promise<Json[]> {
  const names = ["default", ...(await readdir(path.join(herdrRoot(), "sessions")).catch(() => [])).filter(n => serverName.safeParse(n).success)].slice(0, 64);
  const results = await Promise.all(names.map(async name => {
    try { await rpc(name, "ping"); return { id: `herdr:${name}`, kind: "herdr", session: name, running: true }; }
    catch { return null; }
  }));
  const running: Json[] = results.filter((v): v is NonNullable<typeof v> => v !== null);
  // The owner's own tmux servers always: agents started with `tmux` beside a
  // running Herdr show up too, including an already-running hidden server.
  // Without Herdr, also offer the hidden server before its first launch.
  running.push(...await import("./terminal-tmux.js").then(tmux => tmux.tmuxServers({ hidden: !running.length })).catch(() => []));
  knownServers = running.map(server => String(server.session));
  return running;
}

/** The running terminal servers for a safety check. Unlike `servers()`, a
 * server that cannot be read (timeout, permission, unreachable) or a discovery
 * failure fails the call; only a server that is actually stopped is left out. */
export async function serversStrict(): Promise<Json[]> {
  const folder = path.join(herdrRoot(), "sessions");
  let sessions: string[];
  try { sessions = (await readdir(folder)).filter(name => serverName.safeParse(name).success); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") sessions = [];
    else throw new BridgeError(503, "Could not list this computer's Herdr servers.", { code: "herdr-discovery-failed" });
  }
  const names = ["default", ...sessions];
  const results = await Promise.all(names.map(async name => {
    try { await rpc(name, "ping"); return { id: `herdr:${name}`, kind: "herdr", session: name, running: true } as Json; }
    catch (error) {
      const code = error instanceof BridgeError ? error.details?.code : undefined;
      if (code === "herdr-not-running" || code === "herdr-stale-socket") return null;
      throw error;
    }
  }));
  const running = results.filter((value): value is Json => value !== null);
  running.push(...await import("./terminal-tmux.js").then(tmux => tmux.tmuxServersStrict()));
  knownServers = running.map(server => String(server.session));
  return running;
}

/** How old a shared `session.snapshot` may be for readers that poll: open
 * chat and status streams and the activity timer. The overview and every
 * action take a fresh one, which the pollers then reuse. */
export const SNAPSHOT_SHARE_MS = intervalFromEnv("PHREN_SNAPSHOT_SHARE_MS", 2_500, 0, 10_000);
/** A request this old is not coming back; the next caller starts fresh so a reconnect can recover. */
export const SNAPSHOT_RETIRE_MS = 30_000;
const sharedSnapshots = new Map<string, { at: number; value: Json }>();
type InFlightSnapshot = { at: number; generation: number; promise: Promise<Json>; reject: (error: Error) => void };
const inFlightSnapshots = new Map<string, InFlightSnapshot>();
const snapshotGenerations = new Map<string, number>();

function publishSnapshot(server: string, started: number, value: Json): void {
  const current = sharedSnapshots.get(server);
  // A slower request that started before the current answer never replaces it.
  if (!current || current.at <= started) {
    if (!current && sharedSnapshots.size >= 64) sharedSnapshots.delete(sharedSnapshots.keys().next().value!);
    sharedSnapshots.set(server, { at: Date.now(), value });
  }
}

async function readSnapshot(server: string): Promise<Json> {
  return (await terminal()).terminalProvider().snapshot(server);
}

/** A fresh snapshot. Its answer also becomes the shared one, so pollers reuse it. */
export async function snapshot(server: string): Promise<Json> {
  const started = Date.now();
  const value = await readSnapshot(server);
  publishSnapshot(server, started, value);
  return value;
}

/** The last snapshot anyone took of this server, however old. */
export function latestSnapshot(server: string): Json | undefined { return sharedSnapshots.get(server)?.value; }

function retireSnapshot(server: string, entry: InFlightSnapshot): void {
  if (inFlightSnapshots.get(server) !== entry) return;
  inFlightSnapshots.delete(server);
  // Bumped so a retired attempt can never publish its late answer.
  if ((snapshotGenerations.get(server) ?? 0) === entry.generation) snapshotGenerations.set(server, entry.generation + 1);
  entry.reject(new BridgeError(503, "Herdr did not answer the snapshot in time; retry.", { code: "herdr-snapshot-stalled" }));
}

/**
 * One `session.snapshot` per server shared by every poller: an answer less
 * than `maxAgeMs` old is reused and concurrent callers join the request in
 * flight, so N open chats cost one snapshot per window, not one each, and
 * reuse the overview's when it is recent enough. A pane that disappears or changes identity shows in the next
 * snapshot, at most `maxAgeMs` after the change. Failures are never kept.
 * Anything about to act on a pane (a send, a key, a launch) calls `snapshot`.
 */
export async function sharedSnapshot(server: string, maxAgeMs = SNAPSHOT_SHARE_MS): Promise<Json> {
  const cached = sharedSnapshots.get(server);
  if (cached && Date.now() - cached.at < maxAgeMs) return cached.value;
  const pending = inFlightSnapshots.get(server);
  if (pending) {
    if (Date.now() - pending.at < SNAPSHOT_RETIRE_MS) return pending.promise;
    // Too old to answer: unblock its waiters and let the next caller start fresh.
    retireSnapshot(server, pending);
  }
  const started = Date.now();
  const generation = (snapshotGenerations.get(server) ?? 0) + 1;
  snapshotGenerations.set(server, generation);
  let entry: InFlightSnapshot | undefined;
  let rejectStalled!: (error: Error) => void;
  const stalled = new Promise<never>((_, reject) => { rejectStalled = reject; });
  let timer: NodeJS.Timeout | undefined;
  const result = readSnapshot(server).then(value => {
    if (snapshotGenerations.get(server) === generation) publishSnapshot(server, started, value);
    return value;
  }).finally(() => {
    clearTimeout(timer);
    if (inFlightSnapshots.get(server) === entry) inFlightSnapshots.delete(server);
  });
  const promise = Promise.race([result, stalled]);
  entry = { at: started, generation, promise, reject: rejectStalled };
  inFlightSnapshots.set(server, entry);
  timer = setTimeout(() => retireSnapshot(server, entry!), SNAPSHOT_RETIRE_MS);
  timer.unref();
  return promise;
}

/**
 * Every pane on the running servers, from snapshots already held and no older
 * than `maxAgeMs`, without asking Herdr; undefined unless the server list is
 * known and every listed server has such a snapshot.
 */
export function knownPanes(maxAgeMs: number): Json[] | undefined {
  if (!knownServers) return undefined;
  const panes: Json[] = [];
  for (const name of knownServers) {
    const held = sharedSnapshots.get(name);
    if (!held || Date.now() - held.at >= maxAgeMs) return undefined;
    panes.push(...objects(held.value.panes));
  }
  return panes;
}

/** For tests: forget every shared snapshot and the server list. */
export function resetSharedHerdrState(): void { remembered.clear(); sharedSnapshots.clear(); inFlightSnapshots.clear(); snapshotGenerations.clear(); serverList = undefined; knownServers = undefined; }
/** The agent's Herdr name. Newer Herdr keeps it in `agents[].name` rather
 * than on the pane (`agent_name`); read either. */
export function paneAgentName(s: Json, pane: Json | undefined): string | undefined {
  if (!pane) return undefined;
  if (typeof pane.agent_name === "string") return pane.agent_name;
  const named = objects(s.agents).find(agent => agent.pane_id === pane.pane_id);
  return typeof named?.name === "string" ? named.name : undefined;
}

/** Every agent name in use on a server, in either Herdr shape. */
export function agentNames(s: Json): Set<string> {
  return new Set([...objects(s.panes), ...objects(s.agents)].map(item => String(item.agent_name ?? item.name ?? "")));
}

/** A pane's place in a snapshot, and optionally the agent that must be running in it. */
export interface PaneAddress { workspace: string; tab: string; pane: string; source?: string }

/** The snapshot's pane at `address`; with a `source`, only while that agent runs there. */
export function findPane(s: Json, address: PaneAddress): Json | undefined {
  return objects(s.panes).find(p => p.pane_id === address.pane && p.tab_id === address.tab && p.workspace_id === address.workspace
    && (address.source === undefined || p.agent === address.source));
}

/** A conductor's Herdr name: "conductor", or "conductor-" plus its label. Only
 * a label since the Hook records the role (conductor-role.ts): read to migrate
 * a conductor from before that record, and kept off workers' names. */
export function isConductorName(name: string | undefined): boolean {
  return name === "conductor" || !!name?.startsWith("conductor-");
}

/** `conductorPane` is the pane the Hook records as the conductor (null for
 * none); left out, the agent's name decides, as before the record. */
export function workspaceSnapshot(s: Json, contextUsedPercent?: ReadonlyMap<Json, number>, approvalPanes?: ReadonlySet<string>, lastChanged?: ReadonlyMap<string, TabActivityStamp>,
  conductorPane?: string | null): Json {
  const grouped = panesByTab(s);
  const tabsByWorkspace = new Map<unknown, Json[]>();
  for (const tab of objects(s.tabs)) {
    const tabs = tabsByWorkspace.get(tab.workspace_id);
    if (tabs) tabs.push(tab); else tabsByWorkspace.set(tab.workspace_id, [tab]);
  }
  const focusedPane = objects(s.panes).find(p => p.pane_id === s.focused_pane_id
    && p.tab_id === s.focused_tab_id && p.workspace_id === s.focused_workspace_id);
  const focus = focusedPane && id.safeParse(s.focused_workspace_id).success
    && id.safeParse(s.focused_tab_id).success && id.safeParse(s.focused_pane_id).success
    && objects(s.tabs).some(t => t.tab_id === s.focused_tab_id && t.workspace_id === s.focused_workspace_id)
    && objects(s.workspaces).some(w => w.workspace_id === s.focused_workspace_id)
    ? { workspaceID: s.focused_workspace_id, tabID: s.focused_tab_id, paneID: s.focused_pane_id } : undefined;
  // Focus identifies a pane to inspect. Its conversation is still resolved and
  // validated independently through panes(), never inferred from a directory.
  return { kind: "herdr", focus, groups: objects(s.workspaces).map(w => ({ id: w.workspace_id, label: w.label,
    children: (tabsByWorkspace.get(w.workspace_id) ?? []).map(t => {
      const panes = grouped.get(tabActivityKey(t.workspace_id, t.tab_id)) ?? [];
      const agents = panes.filter(p => p.agent), agent = agents[0];
      const activity = lastChanged?.get(tabActivityKey(t.workspace_id, t.tab_id));
      // Herdr's per-pane state_change_seq climbs with every agent status
      // change; the phone orders "just finished" ahead of "finished an hour ago" by it.
      const changed = Math.max(0, ...panes.map(p => Number.isSafeInteger(p.state_change_seq) ? Number(p.state_change_seq) : 0));
      return { id: t.tab_id, label: t.label, paneLabel: agent?.label || undefined, title: agent?.title || agent?.terminal_title_stripped,
        agent: agent?.agent, agentStatus: t.agent_status, cwd: agent?.foreground_cwd || agent?.cwd,
        role: (conductorPane === undefined ? isConductorName(paneAgentName(s, agent)) : !!agent && agent.pane_id === conductorPane) ? "conductor" : undefined,
        changedSeq: changed || undefined,
        lastChangedAt: activity?.lastChangedAt,
        statusSince: activity?.statusSince,
        approvalPending: panes.some(p => approvalPanes?.has(String(p.pane_id))) || undefined,
        contextUsedPercent: agent && agents.length === 1 ? contextUsedPercent?.get(agent) : undefined,
        agentPaneCount: agents.length, paneCount: panes.length };
    }) })) };
}

/** Only file descriptors held by this pane's foreground processes establish identity.
 * A directory match, latest log, or focused tab must never select a conversation. */
async function foregroundPids(server: string, pane: Json): Promise<number[]> {
  const pids = (await (await terminal()).terminalProvider().processes(server, String(pane.pane_id))).foregroundPids.filter(p => Number.isSafeInteger(p) && p > 0).slice(0, 16);
  return pids.sort((a, b) => a - b);
}
async function processLogs(pids: number[]): Promise<string[]> {
  if (!pids.length) return [];
  let paths: string[];
  if (process.platform === "linux") {
    paths = (await Promise.all(pids.map(async pid => {
      countIdentity("proc");
      const base = `/proc/${pid}/fd`;
      return Promise.all((await readdir(base).catch(() => [])).slice(0, 4096).map(fd => readlink(path.join(base, fd)).catch(() => "")));
    }))).flat();
  } else {
    // One lsof for all of the pane's foreground processes: one per PID was ~120 spawns a minute on the Mini.
    // lsof exits 1 when any listed PID is gone and still prints the others.
    countIdentity("lsof");
    const result = await exec("/usr/sbin/lsof", ["-a", "-p", pids.join(","), "-Fn"], { timeout: 3000, maxBuffer: 4 * 1_048_576 })
      .catch((error: { stdout?: unknown }) => ({ stdout: typeof error?.stdout === "string" ? error.stdout : "" }));
    paths = result.stdout.split("\n").filter(n => n.startsWith("n/")).map(n => n.slice(1));
  }
  return [...new Set(paths)].filter(p => p.endsWith(".jsonl") || p.endsWith(".lock"));
}

interface PaneIdentity { sessionId?: string; noTranscriptLogs: boolean; unclear?: boolean }
const unclearConversation = "This pane's conversation is not clear. Refresh and try again.";
/** How long a pane's process-based identity probe is reused. */
const IDENTITY_CACHE_MS = intervalFromEnv("PHREN_IDENTITY_CACHE_MS", 2_000);
const identities = new Map<string, { at: number; result: Promise<PaneIdentity> }>();
const identityKey = (server: string, pane: Json, pids: number[]) => JSON.stringify([server, pane.pane_id, pane.terminal_id, pids, pane.agent, pane.agent_pid]);
/** The pane's identity and, when it had to look, the foreground PIDs it read,
 * so a caller that also needs them does not ask Herdr a second time. */
async function resolveIdentity(server: string, pane: Json, fresh: boolean): Promise<PaneIdentity & { pids?: number[] }> {
  const identity = await lookUpIdentity(server, pane, fresh);
  const key = rememberedKey(server, pane);
  remembered.delete(key);
  if (identity.sessionId) remembered.set(key, { at: Date.now(), session: identity.sessionId });
  while (remembered.size > 256) remembered.delete(remembered.keys().next().value!);
  return identity;
}

/** How old a pane's conversation, and the snapshot listing the pane, may be to
 * open a chat for reading. The activity timer looks at every pane every five
 * seconds, so an open chat starts from what it found instead of asking the
 * terminal server and lsof again; the stream checks for real right after. */
export const OPENING_MS = 12_000;
const remembered = new Map<string, { at: number; session: string }>();
const rememberedKey = (server: string, pane: Json) => JSON.stringify([server, pane.pane_id, pane.terminal_id, pane.agent]);

/** The target's pane for a reader that is about to open it, from memory: when
 * the last look, at most OPENING_MS ago, found the target's conversation there.
 * Otherwise `validateTarget` decides. Never for anything that acts on the pane. */
export function openingPane(target: Target): Json | undefined {
  const s = sharedSnapshots.get(target.server);
  const pane = s && Date.now() - s.at < OPENING_MS ? findPane(s.value, target) : undefined;
  const known = pane && remembered.get(rememberedKey(target.server, pane));
  return known && known.session === target.session && Date.now() - known.at < OPENING_MS ? pane : undefined;
}

async function lookUpIdentity(server: string, pane: Json, fresh: boolean): Promise<PaneIdentity & { pids?: number[] }> {
  // A tmux snapshot read every pane's foreground with the panes. A poller
  // resolves from it, as old as the pane it asks about, and looks again only
  // when that names no conversation; each look runs tmux and ps.
  const seen = fresh ? undefined : snapshotForeground(pane);
  if (seen?.length) {
    const identity = await identityWith(server, pane, false, seen.slice(0, 16));
    if (identity.sessionId) return identity;
  }
  return identityWith(server, pane, fresh);
}
async function identityWith(server: string, pane: Json, fresh: boolean, known?: number[]): Promise<PaneIdentity & { pids?: number[] }> {
  const reported = object(pane.agent_session);
  // Copilot's report lags a conversation switch (see copilotForegroundSession);
  // its own process log is read first and the report is the fallback.
  // A Codex pane on the Hook's own app-server: the registry follows `/new`
  // and `/resume` as they happen, while Herdr's report waits for a hook.
  const owned = pane.agent === "codex" && !!codexServers.forPane(server, String(pane.pane_id))?.threadId;
  // Claude's report and binding can both lag a conversation switch in the
  // same process, or name a finished nested `claude -p`. The cached foreground
  // probe decides even when the report and binding agree.
  if (pane.agent !== "copilot" && pane.agent !== "claude" && !owned && reported.kind === "id" && reported.agent === pane.agent && typeof reported.value === "string" && sessionId.safeParse(reported.value).success) { countIdentity("reported"); return { sessionId: reported.value, noTranscriptLogs: false }; }
  const pids = known ?? await foregroundPids(server, pane);
  const key = identityKey(server, pane, pids);
  const cached = identities.get(key);
  // Cache process evidence, not the fallback report: a new snapshot can carry
  // a different report while the terminal and foreground PIDs stay the same.
  const resolved = (identity: PaneIdentity) => {
    if (pane.agent === "claude" && !identity.sessionId && identity.noTranscriptLogs
      && reported.kind === "id" && reported.agent === "claude" && typeof reported.value === "string" && sessionId.safeParse(reported.value).success) {
      return { sessionId: reported.value, noTranscriptLogs: false, pids };
    }
    return { ...identity, pids };
  };
  if (!fresh && cached && Date.now() - cached.at < IDENTITY_CACHE_MS) { countIdentity("cached"); return resolved(await cached.result); }
  countIdentity(fresh ? "probe-fresh" : "probe");
  const result = identityFromProcesses(server, pane, pids);
  if (identities.size >= 128) identities.delete(identities.keys().next().value!);
  const entry = { at: Date.now(), result };
  // The evidence is as old as its answer, not its question: lsof on a busy
  // Mac can outlast the cache window, and a probe stamped when it started
  // would already be stale to paneChatState, which then never reports the
  // brand-new conversation it just proved as starting.
  void result.then(() => { entry.at = Date.now(); }, () => {});
  identities.set(key, entry);
  return resolved(await result);
}
export async function paneIdentity(server: string, pane: Json, fresh = false): Promise<string | undefined> {
  return (await resolveIdentity(server, pane, fresh)).sessionId;
}
const copilotHome = () => process.env.COPILOT_HOME || path.join(homedir(), ".copilot");
/** Copilot CLI changes conversation inside one process (/new, /clear,
 * /resume) and runs its sessionStart hook only once that conversation's first
 * prompt is submitted. Until then Herdr's reported session and the recorded
 * binding still name the previous conversation, so a phone send aimed there
 * lands in the new one and its UserPromptSubmit check refuses it, every time.
 * The process log Copilot names by PID records each switch as it happens. */
export async function copilotForegroundSession(pids: number[], home = copilotHome()): Promise<string | undefined> {
  if (!pids.length) return undefined;
  const folder = path.join(home, "logs");
  const names = await readdir(folder).catch(() => [] as string[]);
  const logs = names.filter(name => pids.some(pid => name.startsWith("process-") && name.endsWith(`-${pid}.log`)));
  let current: string | undefined, latest = -1;
  for (const name of logs) {
    const file = await open(path.join(folder, name), "r").catch(() => undefined);
    if (!file) continue;
    try {
      // The switch lines are short and rare; the log's tail holds the last one.
      const { size } = await file.stat(), length = Math.min(size, 262_144);
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
      const lines = [...buffer.subarray(0, bytesRead).toString("utf8").matchAll(/^(\S+) \[INFO\] (Registering|Unregistering) foreground session: ([0-9a-f-]{36})\s*$/gim)];
      const last = lines.at(-1);
      if (!last) continue;
      const at = Date.parse(last[1]);
      if (at <= latest) continue;
      latest = at;
      current = last[2] === "Registering" && sessionId.safeParse(last[3]).success ? last[3] : undefined;
    } finally { await file.close(); }
  }
  return current;
}
/** The conversation phren's OpenCode plugin says this process shows (it
 * records it by PID on each prompt), when its transcript exists. Herdr's own
 * OpenCode integration may be missing; this does not depend on it. */
export async function opencodePidSession(pids: number[], root = phrenStoreRoot()): Promise<string | undefined> {
  const folder = path.join(root, ".runtime", "sessions");
  let current: string | undefined, latest = -Infinity;
  for (const pid of pids) {
    const file = await open(path.join(folder, `opencode-pid-${pid}.json`), "r").catch(() => undefined);
    if (!file) continue;
    try {
      const { size } = await file.stat();
      if (size > 4_096) continue;
      const value = object(JSON.parse((await file.readFile()).toString("utf8")));
      const session = typeof value.session === "string" && /^ses_[0-9A-Za-z]{1,64}$/.test(value.session) ? value.session : undefined;
      const at = Date.parse(String(value.at));
      if (!session || !(at > latest)) continue;
      if (!(await stat(path.join(folder, `opencode-${session}.events.jsonl`)).catch(() => undefined))) continue;
      current = session; latest = at;
    } catch { continue; } finally { await file.close(); }
  }
  return current;
}
function usesCodexSocket(rows: Awaited<ReturnType<typeof processTable>>, pids: number[], socket: string): boolean {
  const address = `unix://${socket}`;
  return rows.some(row => pids.includes(row.pid) && row.command.split(/\s+/).some((arg, i, args) =>
    (arg === address && args[i - 1] === "--remote") || arg === `--remote=${address}`));
}

async function identityFromProcesses(server: string, pane: Json, pids: number[]): Promise<PaneIdentity> {
  if (pane.agent === "opencode") {
    // 1.x: the plugin in the pane's own process. 2.x: the shared service.
    const bound = await opencodePidSession(pids).catch(() => undefined)
      ?? await opencodeServiceSession(server, { ...pane, agent_pid: pane.agent_pid ?? pids[0] },
        async () => (await processTable()).filter(row => pids.includes(row.pid)).map(row => row.command)).catch(() => undefined);
    if (bound) return { sessionId: bound, noTranscriptLogs: false };
    if (unresolvedServiceTitle(pane)) return { noTranscriptLogs: false, unclear: true };
  }
  if (pane.agent === "copilot") {
    const current = await copilotForegroundSession(pids).catch(() => undefined);
    // A conversation nothing was sent to yet has no transcript: the pane is
    // starting, and its first prompt goes through the starting binding.
    if (current) return await stat(path.join(copilotHome(), "session-state", current, "events.jsonl"))
      .then(() => ({ sessionId: current, noTranscriptLogs: false }), () => ({ noTranscriptLogs: true }));
    const reported = object(pane.agent_session);
    if (reported.kind === "id" && reported.agent === "copilot" && typeof reported.value === "string" && sessionId.safeParse(reported.value).success) return { sessionId: reported.value, noTranscriptLogs: false };
  }
  if (pane.agent === "codex") {
    // A pane the Hook launched on its own app-server shows the thread the
    // Hook started, while its TUI still runs against that server's socket.
    const owned = codexServers.forPane(server, String(pane.pane_id));
    if (owned?.threadId) {
      const rows = await processTable();
      if (usesCodexSocket(rows, pids, owned.socket)) return { sessionId: owned.threadId, noTranscriptLogs: false };
    }
  }
  const files = await processLogs(pids);
  const candidates = files.flatMap(file => {
    const match = pane.agent === "codex" ? (/rollout-.*-([a-f0-9-]{36})\.jsonl$/i.exec(file) ?? /thread-writer-locks\/([a-f0-9-]{36})\.lock$/i.exec(file))
      : pane.agent === "claude" ? /\/([a-f0-9-]{36})\.jsonl$/i.exec(file)
      // phren-agent appends and closes per event, so its log is rarely open;
      // the lifecycle binding below is the usual path for it.
      : pane.agent === "phren" ? /\/session-([a-f0-9-]{36})\.events\.jsonl$/i.exec(file)
      : /\/session-state\/([a-f0-9-]{36})\/events\.jsonl$/i.exec(file);
    return match ? [match[1]] : [];
  });
  if (new Set(candidates).size === 1) {
    if (pane.agent === "claude") {
      const open = files.find(file => file.endsWith(`/${candidates[0]}.jsonl`));
      if (open) notePaneTranscript(paneAccountKey(server, pane.pane_id), open, String(pane.terminal_id ?? ""));
    }
    return { sessionId: candidates[0], noTranscriptLogs: false };
  }
  if (pane.agent === "codex" && candidates.length === 0) {
    const daemon = await codexDaemonIdentity(server, pane, pids).catch(() => undefined);
    if (!daemon || daemon.unclear) return { noTranscriptLogs: false, unclear: true };
    if (daemon.sessionId) return { sessionId: daemon.sessionId, noTranscriptLogs: false };
    const recorded = await recordedSession(server, pane, pids);
    // A binding naming a conversation the daemon runs came from a hook inside
    // the daemon, which carries the pane that started the daemon, not this one.
    return { sessionId: recorded && !daemon.known.has(recorded) ? recorded : undefined, noTranscriptLogs: true };
  }
  // A lifecycle callback is bound to the process and terminal, never just cwd.
  // Codex can hold its parent and subagent transcripts in the same process.
  // Use the verified binding to disambiguate only if its log is still open;
  // a stale binding must not override evidence of other conversations.
  const recorded = await recordedSession(server, pane, pids);
  return { sessionId: candidates.length === 0 || (recorded && candidates.includes(recorded)) ? recorded : undefined, noTranscriptLogs: candidates.length === 0 };
}

const rolloutIds = (files: string[]) => files.flatMap(file => /rollout-.*-([a-f0-9-]{36})\.jsonl$/i.exec(file)?.[1] ?? []);
const paneCwd = (pane: Json) => pane.foreground_cwd || pane.cwd;
/** A Codex 0.157 pane whose TUI holds no rollout: the conversation a Codex
 * app-server daemon runs for it, matched by the pane's folder and its TUI's
 * start time (codex-daemon.ts). `known` names every conversation the daemon
 * holds, so a binding written from inside the daemon can be refused. */
async function codexDaemonIdentity(server: string, pane: Json, pids: number[]): Promise<{ sessionId?: string; known: Set<string>; unclear?: boolean }> {
  const all = await daemonRollouts(processLogs);
  const known = new Set(all.map(r => r.id));
  const cwd = paneCwd(pane);
  const here: typeof all = [];
  for (const r of all) if (await sameDirectory(r.cwd, cwd)) here.push(r);
  if (!here.length) return { known };
  const rows = await processTable(), start = startedAt(rows, pids);
  if (start === undefined) return { known, unclear: true };
  // Other Codex panes in the same folder: a conversation their own processes
  // hold is theirs; otherwise they compete for daemon conversations by start
  // time. Their bindings are not trusted here: before this fix the daemon's
  // hooks wrote them for the pane that started the daemon.
  // The daemon is shared by every terminal server. A missing snapshot could
  // hide a rival even if this server has only one pane.
  const names = new Set([server, ...(await serversStrict()).map(row => String(row.session))]);
  // Threads the Hook's own app-servers run belong to their own panes.
  const claimed = new Set<string>(codexServers.entries().flatMap(entry => entry.threadId ? [entry.threadId] : [])), rivals: CodexPaneStart[] = [];
  let checked = 0;
  for (const name of names) {
    const s = await (await terminal()).terminalProvider().snapshot(name);
    if (!Array.isArray(s.panes)) return { known, unclear: true };
    for (const peer of objects(s.panes)) {
      if (peer.agent !== "codex" || (name === server && peer.pane_id === pane.pane_id)) continue;
      if (!await sameDirectory(paneCwd(peer), cwd)) continue;
      if (++checked > 16) return { known, unclear: true };
      const peerPids = await foregroundPids(name, peer);
      const owned = codexServers.forPane(name, String(peer.pane_id));
      if (owned && usesCodexSocket(rows, peerPids, owned.socket)) continue;
      const own = rolloutIds(await processLogs(peerPids));
      if (own.length) { for (const id of own) claimed.add(id); continue; }
      const peerStart = startedAt(rows, peerPids);
      if (peerStart === undefined) return { known, unclear: true };
      rivals.push({ key: JSON.stringify([name, peer.pane_id]), start: peerStart });
    }
  }
  const self = { key: JSON.stringify([server, pane.pane_id]), start, resumed: resumedConversation(rows, pids) };
  const sessionId = assignDaemonConversation(here, self, claimed, rivals);
  if (sessionId) return { sessionId, known };
  // A conversation already placed on a rival is no evidence against a
  // genuinely fresh pane. Leave an unplaced candidate unclear on both.
  const placed = new Set(rivals.map(peer => assignDaemonConversation(here, peer, claimed, [self, ...rivals.filter(other => other !== peer)])));
  return { known, unclear: here.some(r => !claimed.has(r.id) && !placed.has(r.id) && r.startedAt >= start - START_SLACK_MS) };
}

/** The Codex pane that shows `session`, for a lifecycle callback that ran
 * inside a Codex daemon and so cannot name its pane. Falls back to the only
 * Codex pane in the callback's folder while that pane shows no conversation. */
export async function paneForCodexSession(server: string, session: string, cwd?: string): Promise<Json | undefined> {
  // The inherited server may already have exited.
  const names = new Set((await serversStrict()).map(row => String(row.session)));
  if (!names.size) names.add(server);
  let match: Json | undefined, fallback: Json | undefined, inFolder = 0;
  for (const name of names) {
    const s = await snapshot(name);
    if (!Array.isArray(s.panes)) return undefined;
    const codex = objects(s.panes).filter(p => p.agent === "codex");
    const identities = await Promise.all(codex.map(p => resolveIdentity(name, p, true)));
    for (const [i, pane] of codex.entries()) {
      const identity = identities[i];
      if (identity.sessionId === session) {
        if (match) return undefined;
        match = { ...pane, server: name };
      }
      if (cwd && await sameDirectory(paneCwd(pane), cwd)) {
        inFolder++;
        if (identity.noTranscriptLogs && !identity.sessionId) fallback = { ...pane, server: name };
      }
    }
  }
  return match ?? (inFolder === 1 ? fallback : undefined);
}

const startingKey = randomBytes(32);
interface StartingBinding { process: string; token: string; wasStarting: boolean; sessionId?: string; identifiedAt?: number }
const startingBindings = new Map<string, StartingBinding>();
const startingPaneKey = (server: string, pane: Json) => JSON.stringify([server, pane.workspace_id, pane.tab_id, pane.pane_id, pane.terminal_id, pane.agent]);
const seededPaneKey = (server: string, pane: Json) => JSON.stringify([server, pane.workspace_id, pane.tab_id, pane.pane_id]);
/** Tokens supplied by a launch, keyed by pane coordinates, so an ambiguous
 * launch can be resolved by finding the pane that carries its token. */
const seededStartingTokens = new Map<string, string>();
export function seedStartingToken(server: string, pane: Json, token: string): void {
  if (!/^[a-f0-9]{64}$/.test(token)) return;
  seededStartingTokens.set(seededPaneKey(server, pane), token);
  const binding = startingBindings.get(startingPaneKey(server, pane));
  if (binding) binding.token = token;
}
export function paneStartingToken(server: string, pane: Json): string | undefined {
  return seededStartingTokens.get(seededPaneKey(server, pane));
}
export function clearStartingToken(server: string, pane: Json): void {
  seededStartingTokens.delete(seededPaneKey(server, pane));
}
export function clearStartingTokenByToken(token: string): void {
  for (const [key, value] of seededStartingTokens) if (value === token) seededStartingTokens.delete(key);
}
const startingToken = (process: string) => createHmac("sha256", startingKey).update(process).update(randomBytes(32)).digest("hex");
/** Remember the first identified conversation even when an overview skips the
 * PID probe. A later conversation in the same process retires its old token. */
function identifyStartingBinding(key: string, session: string): void {
  const binding = startingBindings.get(key);
  if (!binding || binding.sessionId === session) return;
  if (binding.sessionId) { binding.wasStarting = false; binding.token = startingToken(binding.process); }
  binding.sessionId = session; binding.identifiedAt = Date.now();
}
/** Bind first-send permission to the actual terminal/process, never a cwd or
 * a guessed conversation. Tokens expire naturally when the Hook/process restarts. */
export async function paneChatState(server: string, pane: Json, options: { tokenWhenIdentified?: boolean; fresh?: boolean } = {}): Promise<Json> {
  if (!provider.safeParse(pane.agent).success) return {};
  const identity = await resolveIdentity(server, pane, options.fresh ?? false);
  const sessionId = identity.sessionId;
  const watch = paneBrowserWatch(server, pane, sessionId, identity.pids?.[0] ?? (typeof pane.agent_pid === "number" ? pane.agent_pid : undefined));
  const key = startingPaneKey(server, pane);
  if (identity.unclear) {
    startingBindings.delete(key);
    return { browserWatch: watch, identityError: unclearConversation };
  }
  if (sessionId) identifyStartingBinding(key, sessionId);
  // A pane whose conversation is known is not starting, so a caller that
  // reads only `sessionId` and `starting` (the overview) needs no PIDs.
  if (sessionId && options.tokenWhenIdentified === false) return { sessionId, browserWatch: watch };
  const pids = identity.pids ?? await foregroundPids(server, pane);
  // The token binds to the agent's own process, the oldest in the pane's
  // foreground group. Helpers it spawns while starting up (Codex forks
  // several in its first seconds) must not turn the phone's first send away.
  const process = typeof pane.terminal_id === "string" && pids.length ? JSON.stringify([key, pids[0]]) : undefined;
  // An ambiguous set of open logs is not a brand-new conversation.
  // Reuse the same two-second identity probe as context/overview polling;
  // discovering a new chat must not run lsof again for every list refresh.
  // Carry the evidence returned by this probe. A concurrent lookup may replace
  // its cache entry, or a busy event loop may advance past the reuse window.
  const starting = !sessionId && !!process && identity.noTranscriptLogs;
  let binding = startingBindings.get(key);
  if (process) {
    // Lost identity, changed process, or newly ambiguous evidence requires a
    // new token. Never revive a previous conversation's first-send permission.
    if (!binding || binding.process !== process || (!sessionId && (!!binding.sessionId || binding.wasStarting !== starting))) {
      const seeded = seededStartingTokens.get(seededPaneKey(server, pane));
      binding = { process, token: seeded ?? startingToken(process), wasStarting: starting,
        ...(sessionId ? { sessionId, identifiedAt: Date.now() } : {}) };
      if (startingBindings.size >= 256) startingBindings.delete(startingBindings.keys().next().value!);
      startingBindings.set(key, binding);
    }
  }
  return { sessionId, browserWatch: paneBrowserWatch(server, pane, sessionId, pids[0]), ...(process && binding ? { startingToken: binding.token } : {}), ...(starting ? { starting: true } : {}) };
}

/** `{ account }` for a Claude pane whose account is known, else nothing. */
export function paneAccountField(server: string, pane: Json): { account?: AccountRef } {
  if (pane.agent !== "claude") return {};
  const account = paneAccount(paneAccountKey(server, pane.pane_id), String(pane.terminal_id ?? ""));
  return account ? { account } : {};
}

export async function panes(server: string, workspace: string, tab: string): Promise<Json> {
  id.parse(workspace); id.parse(tab);
  const s = await snapshot(server);
  if (!objects(s.tabs).some(t => t.tab_id === tab && t.workspace_id === workspace)) throw new BridgeError(409, "This terminal tab has changed. Refresh the computer.");
  const mux = (await terminal()).terminalMux(server);
  // Loaded lazily: session-move imports this module, and a static import back makes a cycle.
  const { listMoves, moveSessionFields } = await import("./session-move.js");
  const moves = await listMoves();
  return { kind: mux.kind, mux, groupId: workspace, childId: tab, panes: await Promise.all(objects(s.panes)
    .filter(p => p.workspace_id === workspace && p.tab_id === tab).map(async p => {
      const chat = await paneChatState(server, p);
      const record = await paneRecord(server, p, typeof chat.sessionId === "string" ? chat.sessionId : undefined);
      const t = objects(s.tabs).find(candidate => candidate.tab_id === tab && candidate.workspace_id === workspace);
      const w = objects(s.workspaces).find(candidate => candidate.workspace_id === workspace);
      const title = await recordTitle(record, { paneLabel: p.label, harnessTitle: p.title || p.terminal_title_stripped, tabLabel: t?.label, workspaceLabel: w?.label, fallbackLabel: p.label || p.pane_id, source: p.agent, session: chat.sessionId });
      const moveFields = typeof chat.sessionId === "string" && provider.safeParse(p.agent).success
        ? moveSessionFields(moves, { server, workspace, tab, pane: String(p.pane_id), source: p.agent as Target["source"], session: chat.sessionId }, title) : {};
      return { id: p.pane_id, label: p.label || p.pane_id, agent: p.agent, agentStatus: p.agent_status,
        title, ...moveFields,
        cwd: p.foreground_cwd || p.cwd, ...chat, ...paneAccountField(server, p) };
    })) };
}

/** The pane a starting target names, if its terminal/process binding still
 * holds. Status is not checked here: a starting agent's first prompt (folder
 * trust, a login) is exactly what the phone answers with a key. */
export async function startingPane(target: StartingTarget): Promise<Json> {
  const s = await snapshot(target.server);
  const pane = findPane(s, target);
  if (!pane) throw new BridgeError(409, "This agent pane changed. Reopen the chat.");
  const state = await paneChatState(target.server, pane, { fresh: true });
  if (state.identityError) throw new BridgeError(409, unclearConversation);
  if (state.sessionId || state.startingToken !== target.startingToken) throw new BridgeError(409, "This starting agent changed. Reopen the chat.");
  return pane;
}

export async function validateStartingTarget(target: StartingTarget): Promise<Json> {
  const s = await snapshot(target.server);
  const pane = findPane(s, target);
  if (!pane) throw new BridgeError(409, "This agent pane changed. Reopen the chat.");
  // Force fresh process/log evidence before a mutation.
  const state = await paneChatState(target.server, pane, { fresh: true });
  const binding = startingBindings.get(startingPaneKey(target.server, pane));
  if (state.identityError) throw new BridgeError(409, unclearConversation);
  // Only a token issued while proven new may follow its first identified
  // conversation, for one minute. Tokens read from mature/ambiguous panes
  // grant nothing; a process/terminal/conversation change retires the token.
  const transitioned = !!state.sessionId && binding?.wasStarting && binding.sessionId === state.sessionId
    && binding.identifiedAt !== undefined && Date.now() - binding.identifiedAt <= 60_000;
  if ((!state.starting && !transitioned) || state.startingToken !== target.startingToken) throw new BridgeError(409, "This starting agent changed. Reopen the chat.");
  if (["blocked", "waiting", "unknown"].includes(String(pane.agent_status))) throw new BridgeError(409, "This agent needs input in the terminal first.");
  return transitioned ? { ...pane, startingSession: state.sessionId } : pane;
}

/** Identities already resolved for a shared snapshot's pane objects, so every
 * stream reading the same snapshot resolves a pane once. */
const sharedIdentities = new WeakMap<Json, Promise<string | undefined>>();
/**
 * The target's pane, only while it still runs the target's conversation.
 * `sharedWithinMs` lets a poller (a stream tick) accept a shared snapshot up
 * to that old; sends, keys and every other mutation keep a fresh one.
 */
export async function validateTarget(target: Target, sending = false, refreshIdentity = sending, sharedWithinMs = 0): Promise<Json> {
  const shared = sharedWithinMs > 0 && !sending && !refreshIdentity;
  const s = shared ? await sharedSnapshot(target.server, sharedWithinMs) : await snapshot(target.server);
  const pane = findPane(s, target);
  let identity: Promise<string | undefined> | undefined;
  if (pane && shared) {
    identity = sharedIdentities.get(pane);
    if (!identity) {
      identity = paneIdentity(target.server, pane);
      sharedIdentities.set(pane, identity);
      identity.catch(() => sharedIdentities.delete(pane));
    }
  } else if (pane) {
    const current = await resolveIdentity(target.server, pane, refreshIdentity);
    if (current.unclear) throw new BridgeError(409, unclearConversation, { promptNotSent: true });
    identity = Promise.resolve(current.sessionId);
  }
  if (!pane || await identity !== target.session) throw new BridgeError(409, "This pane's conversation changed. Reopen the chat.");
  if (sending && ["blocked", "waiting", "unknown"].includes(String(pane.agent_status))) throw new BridgeError(409, "This agent needs input in the terminal first.");
  return pane;
}

export async function trustedDirectory(pane: Json): Promise<string> {
  const cwd = pane.foreground_cwd || pane.cwd;
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new BridgeError(409, "This pane has no project folder.");
  try { return await realpath(cwd); }
  catch { throw new BridgeError(409, "This pane's project folder is no longer available. Reopen the chat from its current checkout."); }
}
