import { claudeQuestionResolutions, NO_QUESTION_RESOLUTIONS, projectClaudeQuestionResolutions } from "./claude-question-lifecycle.js";
import { open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { codexHome } from "../home-paths.js";
import { claudeAccountRef, claudeHomeOfPath, claudeHomes, type AccountRef } from "./claude-accounts.js";
import { paneAccount, paneAccountKey } from "./pane-accounts.js";
import path from "node:path";
import { withTranscriptIndex } from "./transcript-index.js";
import { clampRows, DELTA_BYTES, PAGE_BYTES } from "./transcript-budget.js";
import { BridgeError, object, objects, sessionId, type Json, type Provider, type Target } from "./protocol.js";
import { materializeCodexThread, materializedRoot } from "./codex-threads.js";
import { materializeOpencodeSession, opencodeSessionsRoot } from "./opencode-service.js";
import { namedPaths, SHELL_TOOLS, outputCallIds, type ChangeLookup } from "./changes.js";
import { fanoutChildren, workerTickets, ticketWorker } from "./fanouts.js";
import { claudeChildAgents, claudePromptIdentity, visibleClaudeEvent, type ClaudeQueueState } from "./transcript-claude.js";
import { childTranscriptBelongsTo, codeModeOutputCall, directChildAgents, findCodeModeCall, projectCodeModeOutput, projectCodexRow,
  rewriteProjectedOutput, visibleCodexEvent } from "./transcript-codex.js";
import { visibleCopilotEvent } from "./transcript-copilot.js";
import { visibleOpencodeEvent } from "./transcript-opencode.js";
import type { TurnRecord } from "./turn-records.js";

export { isNarration, unwrapPastedContent } from "./transcript-claude.js";
export { codeToolCalls, projectCodexRow, type CodeToolCall } from "./transcript-codex.js";

export interface Entry { line: number; raw: Json; promptEntryId?: string }
export interface ChildAgentRelation {
  /** `id` is a parent-scoped public reference; local session and transcript details never leave Hook. */
  id: string; session?: string; transcript?: string; provider: Provider; path: string; callId: string; state: "running" | "completed" | "failed" | "gone" | "unavailable";
  /** Why a fan-out worker did not finish: `blocked: <type> <pattern>`. */
  reason?: string;
  /** Present only when a source supplies a validated worker launch time. */
  startedAt?: string;
  finishedAt?: string;
  /** A fan-out worker waiting for this computer's worker budget: `state` is
   * `running` for older phones, which have no queued state. */
  queued?: true;
  queuedAt?: string;
  position?: number;
  starting?: true;
  /** Fan-out manifests and Claude child transcripts can name a model. */
  model?: string;
  fanout?: { resumable: boolean };
  /** Public checkout labels for fan-outs; full paths remain private. */
  worktreeName?: string;
  branch?: string;
  /** The checkout a fan-out worker owns; parent-checkout children omit it. */
  cwd?: string;
  /** Earlier public ids of this worker: the id it was listed under while it
   * waited for a worker slot. Never sent to the phone. */
  aliases?: string[];
  /** Remote rows carry only routing identities, never a local path. */
  computer?: { id: string; name: string };
  remote?: { target: Target; child?: string };
  children: ChildAgentRelation[];
}
export interface LocalChildAgentRelation extends ChildAgentRelation {
  session: string;
  transcript: string;
  remote?: undefined;
}

/** Provider-neutral child-agent discovery. Codex currently supplies explicit
 * SubAgentActivity links; other providers return no children until their
 * public transcript format exposes an equivalent relationship. */
export async function childAgentTree(source: Provider, session: string, depth = 0, seen = new Set<string>(), computer = "local",
  stop?: TurnRecord["stop"]): Promise<ChildAgentRelation[]> {
  const identity = `${computer}\0${source}\0${session}`;
  if (depth >= 4 || seen.size >= 128 || seen.has(identity)) return [];
  seen.add(identity);
  const [started, tickets] = await Promise.all([
    fanoutChildren(source, session, process.env, computer === "local" ? undefined : computer),
    depth === 0 ? workerTickets(source, session) : { waiting: [], started: [] },
  ]);
  const fanouts: ChildAgentRelation[] = started.map(child => ({ ...child, session: child.session ?? child.id }));
  for (const ticket of tickets.started) {
    const worker = ticketWorker(ticket, fanouts.filter(child => child.fanout && !child.aliases));
    if (worker) {
      worker.aliases = [ticket.id];
      worker.model ??= ticket.model;
    } else {
      fanouts.push({ id: ticket.id, provider: ticket.provider ?? "phren", model: ticket.model, path: ticket.label,
        callId: `fanout:${ticket.id}`, state: "running", starting: true, children: [] });
    }
  }
  for (const job of tickets.waiting) {
    fanouts.push({ id: job.id, provider: job.provider ?? "phren", model: job.model, path: job.label, callId: `fanout:${job.id}`,
      state: "running", queued: true, queuedAt: job.queuedAt, position: job.position, children: [] });
  }
  if (!["codex", "claude"].includes(source)) return fanouts;
  // A lead whose transcript is not found still has its workers (#909).
  const file = await transcriptPath(source, session).catch(error => { if (fanouts.length) return undefined; throw error; });
  if (!file) return fanouts;
  if (source === "claude") return [...await claudeChildAgents(file, session, stop), ...fanouts];
  const relations = await directChildAgents(file), verified: ChildAgentRelation[] = [];
  for (const relation of relations) {
    const childFile = await transcriptPath(source, relation.session).catch(() => undefined);
    if (!childFile || !await childTranscriptBelongsTo(childFile, session)) continue;
    verified.push({ ...relation, transcript: childFile, provider: source,
      id: createHash("sha256").update(`${source}\0${session}\0${relation.session}`).digest("hex").slice(0, 32),
      children: await childAgentTree(source, relation.session, depth + 1, seen, computer).catch(() => []) });
  }
  return [...verified, ...fanouts];
}

/** Explicit wire projection prevents a provider's private transcript identity
 * from being returned if relation internals grow later. */
export function publicChildAgents(tree: ChildAgentRelation[]): Json[] {
  return tree.map(({ id, provider, path: agentPath, callId, state, reason, startedAt, finishedAt, queued, queuedAt, position, starting, model, worktreeName, branch, computer, remote, fanout, children }) =>
    // A blocked worker is finished; the phone's relation contract has no failed
    // state, so the reason carries what happened without breaking old clients.
    // A queued one is likewise `running` with `queued: true`.
    ({ id, provider, path: agentPath, callId, state: state === "failed" || state === "gone" ? "completed" : state,
      ...(state === "failed" || state === "gone" ? { failed: true } : {}),
      ...(queued && state === "running" ? { queued: true, ...(queuedAt ? { queuedAt } : {}), ...(position ? { position } : {}) } : {}),
      ...(starting ? { starting } : {}),
      ...(startedAt ? { startedAt } : {}), ...(finishedAt ? { finishedAt } : {}),
      ...(reason !== undefined ? { reason } : {}), ...(model !== undefined ? { model } : {}),
      ...(worktreeName !== undefined ? { worktreeName } : {}), ...(branch !== undefined ? { branch } : {}),
      ...(computer !== undefined ? { computer: { id: computer.id, name: computer.name } } : {}),
      ...(remote !== undefined ? { remote: { target: remote.target, ...(remote.child !== undefined ? { child: remote.child } : {}) } } : {}),
      ...(fanout ? { fanout } : {}),
      children: publicChildAgents(children) }));
}

export function childAgent(tree: ChildAgentRelation[], id: string): LocalChildAgentRelation | undefined {
  const found = listedChildAgent(tree, id);
  return found && "relation" in found ? found.relation : undefined;
}

/** What a child id from `/v1/subagents` opens: its transcript, or a worker
 * still waiting for a slot, which has none yet. Every local id the listing
 * sends resolves here, so the transcript routes never refuse a listed row; a
 * queued id keeps resolving once its worker starts. */
export function listedChildAgent(tree: ChildAgentRelation[], id: string):
  { relation: LocalChildAgentRelation } | { waiting: ChildAgentRelation } | undefined {
  for (const node of tree) {
    if (node.remote !== undefined) continue;
    if (node.id === id || node.aliases?.includes(id)) {
      if (node.queued || node.starting) return { waiting: node };
      if (node.session !== undefined && node.transcript !== undefined) return { relation: node as LocalChildAgentRelation };
    }
    const nested = listedChildAgent(node.children, id); if (nested) return nested;
  }
}

/** Those of `runningChildAgents` that work now: a worker queued for a slot does not. */
export function workingChildAgents(tree: ChildAgentRelation[]): ChildAgentRelation[] {
  return runningChildAgents(tree).filter(child => !child.queued);
}

/** The tree with a `finishedAt` on every ended child, so a client can drop it
 * after a while: where nothing recorded one, its transcript's last write. */
export async function withFinishTimes(tree: ChildAgentRelation[]): Promise<ChildAgentRelation[]> {
  return Promise.all(tree.map(async child => {
    const ended = child.state === "completed" || child.state === "failed" || child.state === "gone";
    const finishedAt = child.finishedAt ?? (ended && child.transcript ? (await stat(child.transcript).catch(() => undefined))?.mtime.toISOString() : undefined);
    return { ...child, ...(finishedAt ? { finishedAt } : {}), children: await withFinishTimes(child.children) };
  }));
}

/** The running children of a child-agent tree, at any depth: the sub-agents,
 * teammates, workflow agents and fan-out jobs a finished turn still waits on,
 * those queued for a worker slot included. */
export function runningChildAgents(tree: ChildAgentRelation[]): ChildAgentRelation[] {
  return tree.flatMap(function visit(child): ChildAgentRelation[] {
    return [child, ...child.children.flatMap(visit)];
  }).filter(child => child.state === "running");
}

/** Preserve content positions and image types; original bytes stay in the
 * transcript for the separate image route. Only provider content blocks are
 * interpreted, never text strings or arbitrary tool arguments. */
function imageReferences(content: unknown, toolResults = false): unknown {
  if (!Array.isArray(content)) return content;
  return content.map(value => {
    const block = object(value);
    if (["image", "input_image"].includes(String(block.type))) return { type: block.type };
    if (toolResults && block.type === "tool_result") return { ...block, content: toolOutputReferences(block.content) };
    return value;
  });
}

function toolOutputReferences(output: unknown): unknown {
  if (Array.isArray(output)) return imageReferences(output);
  const result = object(output);
  return Array.isArray(result.content) ? { ...result, content: imageReferences(result.content) } : output;
}

/**
 * The phren store whose `.sessions` holds phren-agent event logs (and
 * `.runtime/sessions` OpenCode's plugin logs).
 * `PHREN_PATH` or the shared `~/.phren` root — the two resolutions the CLI's
 * `findPhrenPath` makes without a working directory, which a service has none
 * of. Kept inline rather than importing phren-paths: that module drags in
 * yaml and the data layer, and this bundle is budgeted for cold start.
 */
export function phrenStoreRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PHREN_PATH?.trim();
  if (!configured) return path.join(homedir(), ".phren");
  const expanded = configured === "~" ? homedir() : configured.startsWith("~/") ? path.join(homedir(), configured.slice(2)) : configured;
  return path.resolve(expanded);
}

function chatFrame(raw: Json, source: Provider): Json {
  if (source === "phren" || source === "opencode") {
    const data = object(raw.data), message = object(data.message);
    return Array.isArray(message.content)
      ? { ...raw, data: { ...data, message: { ...message, content: imageReferences(message.content, true) } } } : raw;
  }
  if (source === "copilot") {
    const data = object(raw.data);
    return { ...raw, data: { ...data,
      ...(Array.isArray(data.content) ? { content: imageReferences(data.content) } : {}),
      ...(data.result !== undefined ? { result: toolOutputReferences(data.result) } : {}),
    } };
  }
  const key = source === "codex" ? "payload" : "message";
  const message = object(raw[key]);
  if (source === "codex" && ["function_call_output", "custom_tool_call_output"].includes(String(message.type))) {
    return { ...raw, [key]: { ...message, output: toolOutputReferences(message.output) } };
  }
  return Array.isArray(message.content)
    ? { ...raw, [key]: { ...message, content: imageReferences(message.content, source === "claude") } } : raw;
}
/** Compile one path segment to a regexp: `*` and `?` are the only wildcards,
 * neither crosses `/`. */
function segmentRegExp(segment: string): RegExp {
  const source = segment.split(/([*?])/).map(part => {
    if (part === "*") return "[^/]*";
    if (part === "?") return "[^/]";
    return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }).join("");
  return new RegExp(`^${source}$`);
}

/** The fixed transcript layouts globbed for: `*` within a single segment, no
 * `**`, dotfiles skipped, symlinked directories not followed. Kept native so
 * the Hook bundle does not carry the `glob` package. */
async function findPatternMatches(root: string, pattern: string): Promise<string[]> {
  const segments = pattern.split("/");
  const expressions = segments.map(segmentRegExp);
  const matches: string[] = [];
  const walk = async (dir: string, index: number): Promise<void> => {
    const segment = segments[index];
    const last = index === segments.length - 1;
    if (!segment.includes("*") && !segment.includes("?")) {
      const next = path.join(dir, segment);
      // A Claude session is looked for in every project folder, and nearly all
      // miss: a throwing lstat built an error for each one, the Hook's top cost.
      let info;
      try { info = lstatSync(next, { throwIfNoEntry: false }); } catch { /* no match */ }
      if (!info) return;
      if (last) {
        // glob returns a symlink to a file here too; the caller's realpath
        // check is what rejects one pointing outside the provider folder.
        if (info.isFile() || info.isSymbolicLink()) matches.push(next);
      } else if (info.isDirectory()) {
        await walk(next, index + 1);
      }
      return;
    }
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || !expressions[index].test(entry.name)) continue;
      const next = path.join(dir, entry.name);
      if (last) {
        if (entry.isFile() || entry.isSymbolicLink()) matches.push(next);
      } else if (entry.isDirectory()) {
        await walk(next, index + 1);
      }
    }
  };
  await walk(root, 0);
  return matches;
}

/** The account a resolved Claude transcript belongs to, by the home holding it. */
export function transcriptAccount(file: string): AccountRef | undefined {
  const home = claudeHomeOfPath(file);
  return home ? claudeAccountRef(home) : undefined;
}

/** A pane's transcript: the pane's known Claude account settles a session id found in more than one home. */
export function targetTranscriptPath(target: { server: string; pane: string; source: Provider; session: string }): Promise<string> {
  const account = target.source === "claude" ? paneAccount(paneAccountKey(target.server, target.pane))?.id : undefined;
  return transcriptPath(target.source, target.session, account);
}

/** Shared ambiguity rule for chat reads and the search index. A session ID
 * alone cannot select between Claude account copies. Codex's caller falls
 * back to its materialized store when no unique rollout can be chosen. */
export function selectTranscriptMatch<T extends { id?: string | undefined }>(source: Provider, found: T[], account?: string): T | undefined {
  let chosen = found;
  if (source === "claude" && found.length > 1 && account) {
    const preferred = found.filter(item => item.id === account);
    if (preferred.length) chosen = preferred;
  }
  return chosen.length === 1 ? chosen[0] : undefined;
}

/** `account` (a Claude home id) settles a session id found in more than one home. */
export async function transcriptPath(source: Provider, session: string, account?: string): Promise<string> {
  if (!sessionId.safeParse(session).success) throw new BridgeError(400, "Invalid conversation identity.");
  const bases: { id?: string; base: string }[] = source === "codex" ? [{ base: path.join(codexHome(), "sessions") }]
    : source === "claude" ? claudeHomes().map(home => ({ id: home.id, base: path.join(home.dir, "projects") }))
    // phren-agent keeps its event logs in the store's `.sessions` (the CLI's
    // sessionsDir); OpenCode's plugin writes under `.runtime/sessions`.
    : source === "phren" ? [{ base: path.join(phrenStoreRoot(), ".sessions") }, { base: path.join(phrenStoreRoot(), ".runtime", "sessions") }]
    : source === "opencode" ? [{ base: path.join(phrenStoreRoot(), ".runtime", "sessions") }]
    : [{ base: path.join(process.env.COPILOT_HOME || path.join(homedir(), ".copilot"), "session-state") }];
  const pattern = source === "codex" ? `*/*/*/rollout-*-${session}.jsonl` : source === "claude" ? `*/${session}.jsonl`
    : source === "phren" ? `session-${session}.events.jsonl` : source === "opencode" ? `opencode-${session}.events.jsonl` : `${session}/events.jsonl`;
  const found: { id?: string; root: string; match: string }[] = [];
  for (const entry of bases) {
    const root = await realpath(entry.base).catch(() => entry.base);
    const matches = await findPatternMatches(root, pattern).catch(() => [] as string[]);
    for (const match of matches) found.push({ id: entry.id, root, match });
  }
  const chosen = selectTranscriptMatch(source, found, account);
  if (!chosen) {
    // Codex 0.155 keeps new threads only in its sqlite store; the Hook
    // materializes those into a rollout-shaped file of its own.
    // OpenCode 2 keeps its sessions in its service; the Hook writes them
    // out in the shape the 1.x plugin wrote.
    const materialized = source === "codex" ? await materializeCodexThread(session)
      : source === "opencode" ? await materializeOpencodeSession(session) : undefined;
    if (materialized) return materialized;
    throw new BridgeError(404, "The transcript is not available for this conversation.", { code: "transcript-unavailable" });
  }
  const file = await realpath(chosen.match);
  if (!file.startsWith(chosen.root + path.sep)) throw new BridgeError(403, "The transcript points outside its agent folder.");
  return file;
}

/** Keeps a materialized Codex thread or OpenCode 2 session current before a
 * read; a no-op for transcripts the agent writes itself. */
export async function refreshTranscript(file: string, source: Provider, session: string): Promise<void> {
  if (source === "codex" && file.startsWith(materializedRoot() + path.sep)) await materializeCodexThread(session);
  if (source === "opencode" && file.startsWith(opencodeSessionsRoot() + path.sep)) await materializeOpencodeSession(session);
}

/** Public conversation/tool events and real usage only. Never export private reasoning. */
export function visibleEvent(raw: Json, source: Provider, includeSidechain = false, cwd?: string, queue?: ClaudeQueueState): Json | undefined {
  if (source === "phren" || source === "opencode") return visibleOpencodeEvent(raw, source, cwd);
  if (source === "codex") return visibleCodexEvent(raw);
  if (source === "claude") return visibleClaudeEvent(raw, includeSidechain, queue);
  return visibleCopilotEvent(raw);
}

/** Apply the code-mode wrapper projection used by both stream pages and
 * completion lookup. Covered script status rows never become public entries. */
async function projectTranscriptEvent(raw: Json | undefined, source: Provider, line: number,
  rows: (before: number, after: number) => AsyncIterable<{ line: number; bytes?: Buffer }>): Promise<Json | undefined> {
  const call = raw && source === "codex" ? codeModeOutputCall(raw) : undefined;
  return raw && call ? projectCodeModeOutput(raw, await findCodeModeCall(rows, line, call)) : raw;
}

function projectTranscriptRows(raw: Json, source: Provider): { rows: Json[]; base?: string } {
  return source === "codex" ? projectCodexRow(raw) : { rows: [raw] };
}

/** Prompt ids seen on eligible user rows across the whole conversation, kept
 * per file revision and extended by appends so every page and reader applies
 * the same ambiguity rule. */
const promptIdentityCounts = new Map<string, { revision: string; lines: number; counts: Map<string, number> }>();
/** A first count over more than this runs beside the reader instead of before
 * its page, so opening a conversation does not wait on its whole history. */
const INLINE_IDENTITY_SCAN_BYTES = 8_388_608;
const identityScans = new Set<string>();

/** Only a user row carrying a promptId can hold a prompt identity, and a tool
 * result never does: these keys appear unescaped in a row's bytes, so other
 * rows, and the large outputs and pictures of a long conversation, are never parsed. */
function promptIdentityCandidate(bytes: Buffer): boolean {
  return bytes.includes('"promptId"') && bytes.includes('"user"') && !bytes.includes('"tool_use_id"');
}

function countPromptIdentity(counts: Map<string, number>, bytes: Buffer, includeSidechain: boolean, queue: ClaudeQueueState) {
  if (!promptIdentityCandidate(bytes)) return;
  try {
    const original = object(JSON.parse(bytes.toString()));
    const id = claudePromptIdentity(original, visibleClaudeEvent(original, includeSidechain, queue));
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  } catch { /* A malformed row cannot make another prompt ambiguous. */ }
}

function publishPromptIdentities(key: string, revision: string, lines: number, counts: Map<string, number>) {
  promptIdentityCounts.delete(key);
  promptIdentityCounts.set(key, { revision, lines, counts });
  while (promptIdentityCounts.size > 64) promptIdentityCounts.delete(promptIdentityCounts.keys().next().value!);
}

/** Count a large conversation's prompt identities from its start, reading
 * forward on a handle of its own outside the index's queue, and publish them
 * for `revision` once every line before `lines` is counted. Not tied to any
 * socket: a phone that gives up does not throw the work away. */
function countPromptIdentitiesInBackground(key: string, own: FileHandle, revision: string, lines: number, size: number, includeSidechain: boolean) {
  const scan = `${key}\0${revision}`;
  if (identityScans.has(scan)) { void own.close(); return; }
  identityScans.add(scan);
  void (async () => {
    const counts = new Map<string, number>(), buffer = Buffer.alloc(1_048_576);
    let position = 0, line = 0, carry: Buffer[] = [], carried = 0;
    while (position < size) {
      const { bytesRead } = await own.read(buffer, 0, Math.min(buffer.length, size - position), position);
      if (!bytesRead) return;
      let begin = 0;
      for (let newline = buffer.indexOf(10); newline >= 0 && newline < bytesRead; newline = buffer.indexOf(10, begin)) {
        const piece = buffer.subarray(begin, newline);
        // A row longer than the reader's limit is skipped as the reader skips it.
        if (carried + piece.length <= 67_108_864) countPromptIdentity(counts, carry.length ? Buffer.concat([...carry, piece]) : piece, includeSidechain, {});
        carry = []; carried = 0; line++; begin = newline + 1;
      }
      if (begin < bytesRead) {
        carried += bytesRead - begin;
        if (carried <= 67_108_864) carry.push(Buffer.from(buffer.subarray(begin, bytesRead)));
      }
      position += bytesRead;
      // Let the Hook's other work run between blocks.
      await new Promise(resolve => setImmediate(resolve));
    }
    const current = promptIdentityCounts.get(key);
    if (line !== lines || (current?.revision === revision && current.lines >= lines)) return;
    publishPromptIdentities(key, revision, lines, counts);
  })().catch(() => { /* The next page asks again. */ })
    .finally(() => { identityScans.delete(scan); void own.close().catch(() => {}); });
}

/** Prompt ids on several eligible user rows, or undefined while a large
 * conversation's first count is still running: then none is known unique. */
export async function ambiguousPromptIdentities(file: string, handle: FileHandle,
  index: { revision: string; lines: number; size?: number; rows: (handle: FileHandle, before: number, after: number, signal?: AbortSignal) => AsyncIterable<{ line: number; bytes?: Buffer }> },
  source: Provider, includeSidechain: boolean, signal?: AbortSignal): Promise<Set<string> | undefined> {
  if (source !== "claude") return new Set();
  const key = `${file}\0${source}\0${includeSidechain ? 1 : 0}`;
  const current = promptIdentityCounts.get(key);
  const reset = !current || current.revision !== index.revision || current.lines > index.lines;
  const ambiguous = (counts: Map<string, number>) => {
    const ids = new Set<string>();
    for (const [id, count] of counts) if (count > 1) ids.add(id);
    return ids;
  };
  if (!reset && current && current.lines === index.lines) return ambiguous(current.counts);
  if (reset && (index.size ?? 0) > INLINE_IDENTITY_SCAN_BYTES) {
    // Open the handle while the index still holds this file, so the count
    // reads the same file the revision describes.
    const own = await open(file, "r");
    const [mine, theirs] = await Promise.all([own.stat(), handle.stat()]).catch(() => [undefined, undefined]);
    if (!mine || !theirs || mine.ino !== theirs.ino || mine.dev !== theirs.dev) { await own.close(); return undefined; }
    countPromptIdentitiesInBackground(key, own, index.revision, index.lines, index.size!, includeSidechain);
    return undefined;
  }
  // Work on a private copy. Nothing is published until the whole scan succeeds,
  // so an aborted or failed read leaves the previous counts and position intact.
  const counts = new Map<string, number>(reset || !current ? [] : current.counts), start = reset || !current ? 0 : current.lines;
  if (start < index.lines) {
    const queue: ClaudeQueueState = {};
    for await (const row of index.rows(handle, index.lines, start, signal)) {
      signal?.throwIfAborted();
      if (row.bytes) countPromptIdentity(counts, row.bytes, includeSidechain, queue);
    }
  }
  publishPromptIdentities(key, index.revision, index.lines, counts);
  return ambiguous(counts);
}

const completionEntries = new Map<string, { signature: string; entry?: string }>();

/** A finished turn's last public row, using the same absolute line key as
 * stream frames and history pages. Reuse their incremental byte index and
 * inspect at most 256 recent rows / 1 MiB, never scan the full history for a
 * completion. Missing timestamps or an unresolved tail leave it manual. */
export async function completionEntry(file: string, source: Provider, promptAt: string, stopAt: string, finalReply?: { reply?: string; truncated?: boolean }): Promise<string | undefined> {
  const since = Date.parse(promptAt), until = Date.parse(stopAt);
  if (!Number.isFinite(since) || !Number.isFinite(until) || until < since || (source === "claude" && finalReply?.truncated)) return undefined;
  return withTranscriptIndex(file, async (handle, index) => {
    const key = `${file}\0${source}`, signature = JSON.stringify([index.revision, index.lines, promptAt, stopAt, finalReply?.reply, finalReply?.truncated]);
    const cached = completionEntries.get(key);
    if (cached?.signature === signature) return cached.entry;
    let entry: string | undefined, bytes = 0;
    for await (const row of index.rows(handle, index.lines, Math.max(0, index.lines - 256))) {
      if (!row.bytes || (bytes += row.bytes.length) > 1_048_576) break;
      try {
        const raw = await projectTranscriptEvent(visibleEvent(object(JSON.parse(row.bytes.toString())), source), source, row.line,
          (before, after) => index.rows(handle, before, after));
        if (!raw || raw.isSidechain === true) continue;
        const projected = projectTranscriptRows(raw, source).rows.map(value => chatFrame(value, source));
        // A line the reader leaves out of every page cannot be the last row.
        if (!projected.length || clampRows(projected).size > PAGE_BYTES) continue;
        // Progress can repeat the final reply verbatim. Require terminal
        // evidence even when the text matches the Stop's complete reply.
        if (source === "claude") {
          if (raw.type !== "assistant") continue;
          const message = object(raw.message), content = message.content;
          if (message.stop_reason !== "end_turn") continue;
          const blocks = objects(content);
          if (!(typeof content === "string" ? content.trim() : blocks.some(block =>
            ["text", "image", "tool_use", "tool_result"].includes(String(block.type))))) continue;
          const text = typeof content === "string" ? content.trim()
            : blocks.filter(block => block.type === "text").map(block => String(block.text ?? "")).join("\n").trim();
          if (finalReply?.reply && text) {
            if (text !== finalReply.reply.trim()) continue;
          }
        }
        const stamp = raw.timestamp ?? raw.time;
        const at = typeof stamp === "string" ? Date.parse(stamp) : NaN;
        // An undated candidate could be the final row: falling back to an
        // earlier answer would let the phone mark an unseen reply seen.
        if (!Number.isFinite(at)) break;
        if (at < since || at > until) continue;
        entry = String(row.line);
        break;
      } catch { /* Malformed rows do not identify a completion. */ }
    }
    completionEntries.delete(key);
    completionEntries.set(key, { signature, entry });
    while (completionEntries.size > 128) completionEntries.delete(completionEntries.keys().next().value!);
    return entry;
  });
}

export interface TranscriptPage { entries: Entry[]; totalLines: number; startLine: number; hasMore: boolean; reset: boolean; revision?: string }

/** Parse only the requested page; shared byte indexes make reopening and
 * backward pagination independent of the amount of already-read history. */
export class TranscriptReader {
  private revision?: string;
  private nextLine = 0;
  private pendingReset = false;
  private ambiguous = new Set<string>();
  private questionBoundary?: number;
  private resolvedQuestionIds = "";
  resolveClaudeQuestionsThrough(at: number | undefined): void { this.questionBoundary = at; }
  constructor(readonly file: string, readonly source: Provider, private readonly imageLine?: number, private readonly changes?: ChangeLookup,
              private readonly includeSidechain = false, private readonly cwd?: string,
              /** The phone delivery bound to each Claude queue row, by byte offset (PromptDeliveries). */
              private readonly queueBindings?: () => Promise<Map<number, string> | undefined>) {}
  /** Prompt ids the latest page found ambiguous across the conversation. */
  get ambiguousPromptIds(): ReadonlySet<string> { return this.ambiguous; }
  /** A fresh opening page with the same reader options, for a reset after an
   * identity already delivered by this stream became ambiguous. */
  snapshot(signal?: AbortSignal): Promise<TranscriptPage> {
    const reader = new TranscriptReader(this.file, this.source, this.imageLine, this.changes, this.includeSidechain, this.cwd, this.queueBindings);
    reader.resolveClaudeQuestionsThrough(this.questionBoundary);
    return reader.read(undefined, signal);
  }
  async read(before?: number, signal?: AbortSignal): Promise<TranscriptPage> {
    return this.readPage(before, undefined, signal);
  }
  /** A socket passes its revision query, null for a legacy phone. Local
   * callers can still request a raw line range without a client cursor. */
  async readAfter(afterLine: number, signal?: AbortSignal, revision?: string | null): Promise<TranscriptPage> {
    if (!Number.isSafeInteger(afterLine) || afterLine < 0) throw new BridgeError(400, "Invalid transcript cursor.");
    return this.readPage(undefined, afterLine, signal, revision);
  }
  private async readPage(before?: number, afterLine?: number, signal?: AbortSignal, revision?: string | null): Promise<TranscriptPage> {
    const resolvedQuestions = this.source === "claude" && !this.includeSidechain
      ? await claudeQuestionResolutions(this.file, this.questionBoundary, signal) : NO_QUESTION_RESOLUTIONS;
    const identities = JSON.stringify([...resolvedQuestions.resolved]);
    if (identities !== this.resolvedQuestionIds) {
      // A question can resolve without a transcript append (Stop/owner hook).
      // Replace the tail so a client that already saw its call sees its resolution.
      if (this.resolvedQuestionIds) this.revision = undefined;
      this.resolvedQuestionIds = identities;
    }
    return withTranscriptIndex(this.file, async (handle, index) => {
      if (before === undefined) await index.restoreCursor(handle).catch(() => {});
      const reset = this.revision !== index.revision;
      const end = Math.min(before ?? index.lines, index.lines);
      const resuming = before === undefined && afterLine !== undefined && this.revision === undefined;
      // A legacy cursor can belong to any revision the index has seen.
      // A revision-aware client can resume unambiguously even after a rewrite.
      const replace = resuming && (afterLine >= index.lines
        || (revision === null && !index.canResume(afterLine + 1))
        || (typeof revision === "string" ? revision !== index.revision : afterLine < index.replacedLines));
      const lower = this.imageLine ?? (replace ? 0
        : resuming ? Math.min(afterLine + 1, index.lines)
        : reset || before !== undefined ? 0 : this.nextLine);
      const entries: Entry[] = [];
      // The first page of a conversation is what the phone parses and lays
      // out before anything shows; keep it light and let scrolling fetch the
      // rest in fuller pages. A live tail (nextLine known) stays small too.
      const opening = before === undefined && (replace || (!resuming && (reset || this.nextLine === 0)));
      const entryBudget = opening ? 60 : 200;
      // A delta continues what the phone holds (a reconnect from its cursor,
      // the live tail). It is collected up to DELTA_BYTES so that one larger
      // than a page can still be sent whole, a page per read.
      const delta = before === undefined && !opening && this.imageLine === undefined;
      const byteBudget = delta ? DELTA_BYTES : PAGE_BYTES;
      let bytes = 0, cursor = end, held: number | undefined;
      // One per transcript line, newest first like `entries`.
      const groups: { line: number; count: number; size: number }[] = [];
      // Claude's queue pairing: the row scan is newest-first, so a prompt turn
      // is seen before the content-free dequeue that delivered it. The bindings
      // name the phone message behind each queue occurrence when the Hook has
      // tracked the send, so the queue row and its consumption share one id.
      const bindings = this.imageLine === undefined && this.source === "claude" && this.queueBindings
        ? await this.queueBindings().catch(() => undefined) : undefined;
      const queue: ClaudeQueueState = bindings
        ? { deliveryFor: (_raw, offset) => offset === undefined ? undefined : bindings.get(offset) } : {};
      for await (const row of index.rows(handle, end, lower, signal)) {
        signal?.throwIfAborted();
        queue.offset = row.offset;
        let rows: Json[] = [];
        let promptEntryId: string | undefined;
        try {
          // Read the native identity from the original row before visibility
          // filtering removes harness metadata from the projected entry.
          const original = row.bytes ? object(JSON.parse(row.bytes.toString())) : undefined;
          let raw = original && visibleEvent(original, this.source, this.includeSidechain, this.cwd, queue);
          // A child agent's transcript is the sidechain. Its rows are that
          // conversation's own turns, not something for the reader to skip.
          if (raw && this.includeSidechain && raw.isSidechain === true) { const { isSidechain: _sidechain, ...own } = raw; raw = own; }
          // A code-mode script's result follows from the script it answers,
          // a few rows earlier: hidden when its items carry the actions.
          raw = await projectTranscriptEvent(raw, this.source, row.line,
            (upper, lower) => index.rows(handle, upper, lower, signal));
          if (raw) {
            if (this.changes && this.imageLine === undefined) {
              // A shell call's output carries what it changed on disk. While
              // that diff is still being computed on the live tail, the row
              // (and the newer rows already collected) waits for the next read.
              const ids = outputCallIds(raw, this.source);
              if (before === undefined && ids.some(id => this.changes!.pending(id))) { held = row.line; entries.length = 0; groups.length = 0; bytes = 0; cursor = row.line; continue; }
              const attached: Json = {};
              const failures: Json = {};
              for (const id of ids) {
                try { const files = await this.changes.changes(id); if (files) attached[id] = files; }
                catch (error) {
                  // Keep the tool output visible; the outer malformed-row guard
                  // must never hide it just because Git could not collect changes.
                  failures[id] = { error: error instanceof BridgeError ? error.message : "Git change capture failed.",
                    code: error instanceof BridgeError ? error.details?.code ?? "git-capture-failed" : "git-capture-failed" };
                }
              }
              if (Object.keys(failures).length) raw = { ...raw, phren_change_errors: failures };
              // A row that already carries a worker's own diff (OpenCode edit,
              // write or patch) keeps it; the shell lookup only fills in the rest.
              if (Object.keys(attached).length) raw = { ...raw, phren_changes: { ...attached, ...object(raw.phren_changes) } };
            }
            if (this.source === "claude") raw = projectClaudeQuestionResolutions(raw, resolvedQuestions, row.line);
            const projected = projectTranscriptRows(raw, this.source);
            rows = this.imageLine === row.line ? projected.rows : projected.rows.map(r => chatFrame(r, this.source));
            if (projected.base) rewriteProjectedOutput(entries, projected.base);
            if (this.source === "claude" && original) promptEntryId = claudePromptIdentity(original, raw);
          }
        } catch { /* A malformed old row cannot block the next readable page. */ }
        if (rows.length) {
          // An image read keeps its bytes; every other line is shortened to
          // fit a page. One that still cannot fit (one object of thousands
          // of short values) is left out rather than sent as a larger frame.
          const fitted = this.imageLine === undefined ? clampRows(rows) : { rows, size: 0 };
          if (fitted.size <= PAGE_BYTES) {
            // Leave a line that doesn't fit for the following page.
            if (this.imageLine === undefined && bytes + fitted.size > byteBudget) break;
            // Rows arrive newest first; reverse a row's blocks so the page
            // lists several calls from one source in the order they were written.
            entries.push(...fitted.rows.slice().reverse().map(raw => ({ line: row.line, raw, ...(promptEntryId ? { promptEntryId } : {}) })));
            groups.push({ line: row.line, count: fitted.rows.length, size: fitted.size });
            bytes += fitted.size;
          }
        }
        cursor = row.line;
        if (entries.length >= entryBudget) break;
      }
      if (delta && bytes > PAGE_BYTES) {
        if (cursor > lower) {
          // More than a delta's worth is new: keep the newest page of it.
          // The page is marked a replacement below, as any that stops short.
          while (groups.length > 1 && bytes > PAGE_BYTES) {
            const oldest = groups.pop()!;
            entries.length -= oldest.count; bytes -= oldest.size;
          }
          cursor = groups.at(-1)!.line;
        } else {
          // The whole delta is here. Send its oldest page now and hold the
          // rest for the next reads, so the phone gets every row in order
          // and a dropped socket resumes after the last page it received.
          while (groups.length > 1 && bytes > PAGE_BYTES) {
            const newest = groups.shift()!;
            entries.splice(0, newest.count); bytes -= newest.size; held = newest.line;
          }
        }
      }
      // Live reads run newest first. After a long disconnect or a burst of
      // output, a bounded page can stop before the phone's cursor. Mark that
      // page as a replacement so its start becomes a usable older-page cursor
      // instead of silently merging two disjoint windows. Rows held for a
      // later read (a pending diff, the rest of a delta) are not skipped:
      // the scan still reached the phone's cursor.
      const skippedLiveLines = before === undefined && cursor > lower;
      // One prompt identity on several displayed prompts is ambiguous, so
      // none of them may claim it, whichever page or reader sees it.
      // A cursor resume must also invalidate identities retained by the phone,
      // even when the resumed page contains no prompt rows at all.
      if (resuming || entries.some(entry => entry.promptEntryId)) {
        // Until a large conversation's first count is done, no identity on the
        // page is known to be unique, so none is claimed yet.
        this.ambiguous = await ambiguousPromptIdentities(this.file, handle, index, this.source, this.includeSidechain, signal)
          ?? new Set(entries.flatMap(entry => entry.promptEntryId ? [entry.promptEntryId] : []));
        for (const entry of entries) if (entry.promptEntryId && this.ambiguous.has(entry.promptEntryId)) delete entry.promptEntryId;
      } else if (reset) this.ambiguous.clear();
      // Only a completed read (including the fallible identity scan) advances
      // the live cursor, so a retry rereads the same rows.
      let replacePage = (resuming && !replace ? false : reset) || skippedLiveLines;
      if (before === undefined) {
        this.revision = index.revision;
        this.nextLine = held ?? index.lines;
        // Older apps keep their messages through an empty placeholder.
        // Repeat the reset once there is a real backlog to replace them.
        if (this.nextLine > 0) {
          replacePage ||= this.pendingReset;
          this.pendingReset = false;
          await index.recordCursor(this.nextLine).catch(() => {});
        } else if (replacePage) this.pendingReset = true;
      }
      // The phone resumes after `totalLines - 1`, so a live page does not
      // count a held row or what follows it: those are still owed. An older
      // page is never a replacement. The history route reads with a fresh
      // reader, and a reset there made the phone drop every recent row it
      // held and keep only the older page.
      return { entries: entries.reverse(), totalLines: held ?? index.lines, revision: index.revision,
        startLine: cursor, hasMore: cursor > 0,
        reset: before === undefined && replacePage };
    }, signal);
  }
}

/** One embedded image: block `block` of the row's content — or, with
 * `inner`, image `inner` inside that block's tool_result content (what a
 * Read of a PNG returns). For Codex, an output row's array is the content. */
export async function historicalImage(file: string, line: number, block: number, source: Provider, inner?: number): Promise<Buffer> {
  if (!Number.isSafeInteger(line) || line < 0 || !Number.isSafeInteger(block) || block < 0 || block > 2000) throw new BridgeError(400, "Invalid image reference.");
  if (inner !== undefined && (!Number.isSafeInteger(inner) || inner < 0 || inner > 2000)) throw new BridgeError(400, "Invalid image reference.");
  const reader = new TranscriptReader(file, source, line);
  const page = await reader.read(line + 1);
  const row = page.entries.find(e => e.line === line)?.raw;
  if (!row) throw new BridgeError(404, "This image is no longer in the transcript.");
  const payload = source === "codex" ? object(row.payload) : source === "phren" || source === "opencode" ? object(object(row.data).message) : object(row.message);
  const content = objects(source === "codex" && Array.isArray(payload.output) ? payload.output : payload.content);
  let image = content[block];
  if (inner !== undefined) image = objects(image?.content)[inner];
  const encoded = image?.image_url || object(image?.source).data;
  const base64 = typeof encoded === "string" ? encoded.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "") : "";
  if (!base64 || !/^[A-Za-z0-9+/=\s]+$/.test(base64) || base64.length > 11_184_812) throw new BridgeError(404, "This image is not embedded in the transcript.");
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > 8_388_608) throw new BridgeError(413, "This image is too large.");
  return bytes;
}

function shellInputs(raw: Json, source: Provider): Json[] {
  const payload = object(raw.payload), data = object(raw.data);
  const calls = source === "codex" ? (["function_call", "custom_tool_call"].includes(String(payload.type)) ? [payload] : [])
    : source === "copilot" ? (raw.type === "tool.execution_start" ? [data] : [])
    : objects(object(source === "phren" || source === "opencode" ? data.message : raw.message).content).filter(b => b.type === "tool_use");
  return calls.filter(call => SHELL_TOOLS.has(String(call.name ?? call.toolName))).flatMap(call => {
    const args = call.arguments ?? call.input;
    try { return [typeof args === "string" ? object(JSON.parse(args)) : object(args)]; }
    catch { return []; }
  });
}

/** Derive optional diff scope from local tool-call rows, never phone commands. */
export async function conversationNamedPaths(file: string, source: Provider, cwd: string, signal?: AbortSignal): Promise<string[]> {
  return withTranscriptIndex(file, async (handle, index) => {
    const paths = new Set<string>();
    for await (const row of index.rows(handle, index.lines, 0, signal)) {
      signal?.throwIfAborted();
      try {
        const raw = row.bytes && visibleEvent(object(JSON.parse(row.bytes.toString())), source);
        if (!raw) continue;
        for (const input of shellInputs(raw, source)) {
          const command = input.command ?? input.cmd;
          if (typeof command !== "string") continue;
          const base = [input.workdir, input.cwd, raw.cwd, cwd].find(v => typeof v === "string" && path.isAbsolute(v)) as string;
          for (const named of namedPaths(command)) paths.add(named.startsWith("~/") ? path.join(homedir(), named.slice(2)) : path.resolve(base, named));
        }
      } catch { /* Malformed or private rows grant no additional scope. */ }
    }
    return [...paths];
  }, signal);
}
