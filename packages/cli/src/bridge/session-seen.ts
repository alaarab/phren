// Which finished turn of a pane a person last marked seen, on the phone or on
// the desktop. One tiny file per pane beside its turn record (turn-records.ts),
// written atomically, so the mark survives a Hook restart and every client
// reads the same one. A session row carries it as `seenCompletion`; the phone
// calls it unread while the row's own `completion.id` differs.
import { createHash } from "node:crypto";
import { lstat, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { execProbe } from "./probe-processes.js";
import { paneChatState, snapshot } from "./herdr.js";
import { paneTurnRecord, turnCompletion } from "./session-activity.js";
import { readCompletedTurn, rememberCompletedTurn, type TurnRecord } from "./turn-records.js";
import { atomicInPrivateDir, BridgeError, bridgeRoot, id, type Json, object, objects, serverName } from "./protocol.js";

const completion = z.string().min(1).max(256).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const seenSchema = z.object({ completion, unread: z.literal(true).optional() });
const MAX_SEEN_BYTES = 4_096;

/** `{ server, pane, completion }` marks a finished turn seen; `unread: true`
 * clears the stored `seenCompletion` again, but only when it equals the
 * completion the client sent. */
export const seenRequest = z.object({ server: serverName, pane: id, completion, unread: z.literal(true).optional() });

export function seenPath(server: string, pane: string): string {
  return path.join(bridgeRoot(), "turns", encodeURIComponent(serverName.parse(server)), encodeURIComponent(pane) + ".seen.json");
}

/** The completion a client last marked seen for `pane`, absent when none was. */
async function readMark(file: string): Promise<z.infer<typeof seenSchema> | undefined> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > MAX_SEEN_BYTES) return undefined;
    const parsed = seenSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }

function conversationPath(completionId: string): string | undefined {
  const match = /^tmux:([a-f0-9]{64}):[0-9]+:[0-9]+$/.exec(completionId);
  return match && path.join(bridgeRoot(), "turns", "conversations", match[1] + ".json") || undefined;
}

export function tmuxCompletion(source: string, session: string, at: string, seq: number): string {
  return `tmux:${digest(JSON.stringify([source, session]))}:${Date.parse(at)}:${seq}`;
}

export async function tmuxCompletedTurn(source: string, session: string, record?: TurnRecord): Promise<TurnRecord | undefined> {
  if (record && turnCompletion(record)) return rememberCompletedTurn(record);
  return readCompletedTurn(source, session);
}

export async function readSessionSeen(server: string, pane: string, current?: string, previousId?: string): Promise<string | undefined> {
  const scoped = current && conversationPath(current);
  if (scoped) {
    const mark = await readMark(scoped);
    if (mark !== undefined) return mark.unread ? undefined : mark.completion;
  }
  const legacy = (await readMark(seenPath(server, pane)))?.completion;
  return legacy && legacy === previousId ? current : legacy ?? undefined;
}

/** Records `completion` as the pane's seen turn, or clears the mark when
 * `unread` names it. Last writer wins; each pane's read/compare/delete or
 * write runs whole, so a stale clear never removes a concurrent write. */
let writes: Promise<unknown> = Promise.resolve();

export function setSessionSeen(server: string, pane: string, completionId: string, unread = false): Promise<void> {
  const run = writes.then(async () => {
    const scoped = conversationPath(completionId);
    const file = scoped ?? seenPath(server, pane);
    if (scoped) {
      const previous = (await readMark(file))?.completion;
      if (previous && unread && previous !== completionId) return;
      if (previous) {
        const [at, seq] = completionId.split(":").slice(-2).map(Number);
        const [oldAt, oldSeq] = previous.split(":").slice(-2).map(Number);
        if (oldAt > at || (oldAt === at && oldSeq > seq)) return;
      }
      await atomicInPrivateDir(file, { completion: completionId, ...(unread ? { unread: true } : {}) });
      return;
    }
    if (unread) {
      if (await readSessionSeen(server, pane) !== completionId) return;
      try { await unlink(file); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      return;
    }
    await atomicInPrivateDir(file, { completion: completionId });
  });
  writes = run.catch(() => undefined);
  return run;
}

/** Everything the route touches outside this file; tests pass their own. */
export interface SeenDeps {
  snapshot(server: string): Promise<Json>;
}

// All Phren clients of this Core go through the Hook. Keep the fresh
// turn check inside the same queue as the label mutation.
let coreSeenWrites: Promise<unknown> = Promise.resolve();

async function markCoreSeen(server: string, pane: string, completionId: string, unread: boolean, deps: SeenDeps): Promise<Json> {
  const run = coreSeenWrites.then(async () => {
    const target = objects((await deps.snapshot(server)).panes).find(value => value.pane_id === pane);
    const state = target && herdrTurn(target);
    if (!target || state?.id !== completionId) throw new BridgeError(409, "The Herdr turn changed. Refresh before marking the reply.");
    await setHerdrLabel(String(target.terminal_id), "herdr.seen", String(state.turn - (unread ? 1 : 0)));
    return { ok: true };
  });
  coreSeenWrites = run.catch(() => undefined);
  return run;
}

/** `POST /v1/sessions/seen`: stores what the client sent (last writer wins),
 * or clears `seenCompletion` when `unread: true` and the stored mark equals
 * the completion sent. */
export async function markSessionSeen(data: Json, deps: SeenDeps = { snapshot }): Promise<Json> {
  const { server, pane, completion: completionId, unread } = seenRequest.parse(data);
  if (completionId.startsWith("herdr:")) return markCoreSeen(server, pane, completionId, unread === true, deps);
  const s = await deps.snapshot(server);
  const target = objects(s.panes).find(value => value.pane_id === pane);
  if (!target) throw new BridgeError(404, "No pane with that id on this computer.");
  if (conversationPath(completionId)) {
    const chat = s.kind === "tmux" ? await paneChatState(server, target, { tokenWhenIdentified: false }) : undefined;
    const record = typeof chat?.sessionId === "string" && typeof target.agent === "string"
      ? await tmuxCompletedTurn(target.agent, chat.sessionId, await paneTurnRecord(server, target, chat.sessionId))
      : undefined;
    if (record?.stop && turnCompletion(record) && tmuxCompletion(record.source, record.session, record.stop.at, record.stop.seq) === completionId) {
      await setSessionSeen(server, pane, completionId, unread === true);
    }
  } else {
    await setSessionSeen(server, pane, completionId, unread === true);
  }
  return { ok: true };
}


// Herdr Core addresses use a 30-symbol alphabet after the first digit.
const coreTerminal = /^(?:[A-Za-z0-9_.-]+\/)?t[1-9][0-9bcdfghjkmnpqrstvwxyz]*$/;

function coreAddress(pane: Json): string | undefined {
  return typeof pane.terminal_id === "string" && coreTerminal.test(pane.terminal_id)
    && typeof pane.turn === "number" && Number.isSafeInteger(pane.turn) && pane.turn >= 0
    ? pane.terminal_id : undefined;
}

export function herdrTurn(pane: Json): { id: string; turn: number; seen: boolean | undefined } | undefined {
  const terminal = coreAddress(pane);
  if (!terminal || typeof pane.turn !== "number" || pane.turn < 1) return undefined;
  const seen = object(pane.labels)["herdr.seen"];
  return { id: `herdr:${digest(terminal)}:${pane.turn}`, turn: pane.turn,
    seen: typeof seen === "string" && /^\d+$/.test(seen) ? Number(seen) >= pane.turn : undefined };
}

async function setHerdrLabel(terminal: string, label: "herdr.seen" | "herdr.pinned", value: string): Promise<void> {
  await execProbe("hc", ["label", terminal, `${label}=${value}`], { timeout: 3_000, maxBuffer: 16_384 })
    .catch(() => { throw new BridgeError(503, "Herdr did not confirm the session update."); });
}

const pinRequest = z.object({ server: serverName, pane: id, terminal: z.string().min(1).max(200), pinned: z.boolean() });
const pinPath = (server: string, terminal: string) =>
  path.join(bridgeRoot(), "session-pins", digest(JSON.stringify([server, terminal])) + ".json");

export async function sessionPin(server: string, pane: Json): Promise<Json | undefined> {
  const terminal = pane.terminal_id;
  if (typeof terminal !== "string" || !terminal || typeof pane.pane_id !== "string") return undefined;
  const label = object(pane.labels)["herdr.pinned"];
  const pinned = coreAddress(pane) ? typeof label === "string" && label.length > 0
    : await lstat(pinPath(server, terminal)).then(info => info.isFile(), () => false);
  return { pane: pane.pane_id, terminal, pinned };
}

export async function setSessionPin(data: Json, deps: SeenDeps = { snapshot }): Promise<Json> {
  const { server, pane, terminal, pinned } = pinRequest.parse(data);
  const current = await deps.snapshot(server);
  const target = objects(current.panes).find(value => value.pane_id === pane && value.terminal_id === terminal && value.agent);
  if (!target || current.kind === "tmux") throw new BridgeError(409, "Refresh the Herdr session before changing its pin.");
  if (coreAddress(target)) {
    await setHerdrLabel(terminal, "herdr.pinned", pinned ? "1" : "");
  } else if (pinned) {
    await atomicInPrivateDir(pinPath(server, terminal), { pinned: true });
  } else {
    await unlink(pinPath(server, terminal)).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
  return { ok: true };
}
