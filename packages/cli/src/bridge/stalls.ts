import { redactSecretsForLog } from "../content/secrets.js";
import { questionSet, serverQuestion } from "./questions.js";
import type { z } from "zod";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { claudeDraft, readClaudeComposerScreen } from "./claude-suggestion.js";
import { targetTranscriptPath } from "./transcripts.js";
import { terminalProvider } from "./terminal.js";
import { object, objects, type Json, type Target } from "./protocol.js";
import { BACKGROUND_STALE_MS } from "./session-activity.js";

interface CommandWait { commandId: string; waitingFor: string; questions?: z.infer<typeof questionSet> }

/** Only an unmatched call in the current turn is evidence of a live command.
 * Keep the call identity even when two commands have identical text. */
export function pendingCommand(tail: string): CommandWait | undefined {
  const calls = new Map<string, string>();
  const questions = new Map<string, z.infer<typeof questionSet>>();
  const sessions = new Map<string, string>();
  const polling = new Map<string, string>();
  for (const line of tail.split("\n")) {
    let row: Json;
    try { row = object(JSON.parse(line)); } catch { continue; }
    const item = object(row.payload);
    if (row.type === "turn_context" || item.type === "task_complete" || item.type === "turn_aborted") { calls.clear(); questions.clear(); }
    if (row.type === "response_item" && typeof item.call_id === "string") {
      if (item.type === "function_call_output") {
        const session = /running with session ID (\d+)/i.exec(String(item.output))?.[1];
        const command = calls.get(item.call_id);
        if (session && command) sessions.set(session, command);
        calls.delete(item.call_id);
        questions.delete(item.call_id);
      } else if (item.type === "function_call") {
        let args: Json;
        try { args = object(JSON.parse(String(item.arguments))); } catch { continue; }
        const name = String(item.name).split(".").pop();
        if (name === "request_user_input" && !objects(args.questions).some(q => q.isSecret || q.is_secret)) {
          const simple = questionSet.safeParse(args.questions);
          const shown = simple.success ? simple.data : serverQuestion({ method: "item/tool/requestUserInput", requestId: item.call_id, params: args })?.questions;
          if (shown) questions.set(item.call_id, shown);
        }
        if (name === "exec_command" && typeof args.cmd === "string") calls.set(item.call_id, args.cmd);
        if (name === "write_stdin" && typeof args.session_id === "number") {
          polling.set(item.call_id, `session:${args.session_id}`);
          calls.set(item.call_id, sessions.get(String(args.session_id)) ?? `command session ${args.session_id}`);
        }
      }
    }
    for (const part of objects(object(row.message).content)) {
      const command = object(part.input).command;
      if (part.type === "tool_use" && part.name === "Bash" && typeof command === "string" && typeof part.id === "string") calls.set(part.id, command);
      if (part.type === "tool_result") calls.delete(String(part.tool_use_id));
    }
  }
  // A rollout call id is not an RPC id. Show the question, but only the
  // app-server reader can offer an answerable action.
  const ask = [...questions].at(-1);
  if (ask) return { commandId: ask[0], waitingFor: ask[1][0].title.slice(0, 200), questions: ask[1] };
  const last = [...calls].at(-1);
  if (last) return { commandId: polling.get(last[0]) ?? last[0], waitingFor: redactSecretsForLog(last[1]).replace(/[\x00-\x20]+/g, " ").trim().slice(0, 200) };
}

async function commandWait(target: Target): Promise<CommandWait | undefined> {
  const file = await open(await targetTranscriptPath(target), "r");
  try {
    const { size } = await file.stat(), start = Math.max(0, size - 131072);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start);
    return pendingCommand(buffer.toString("utf8", 0, bytesRead));
  } finally { await file.close(); }
}

export interface Stall extends Partial<CommandWait> { stalled: true; stalledSince: string; stallFor: number }
interface StallEntry {
  signature: string;
  since: number;
  liveSince?: number;
  command?: Promise<CommandWait | undefined>;
  draft?: Promise<string | undefined>;
}
interface DraftStall { draftSince: string }
export interface StallReaders {
  screen: (target: Target) => Promise<string>;
  transcript: (target: Target) => Promise<string>;
  now: () => number;
  threshold: () => number;
}
export function stallThreshold(): number {
  const value = Number(process.env.PHREN_STALL_MS ?? 300_000);
  return Number.isFinite(value) && value >= 0 ? value : 300_000;
}
async function transcriptStamp(target: Target): Promise<string> {
  const file = await open(await targetTranscriptPath(target), "r");
  try {
    const info = await file.stat(), start = Math.max(0, info.size - 8192), buffer = Buffer.alloc(info.size - start);
    await file.read(buffer, 0, buffer.length, start);
    return `${info.size}:${createHash("sha256").update(buffer).digest("hex")}`;
  } finally { await file.close(); }
}
/** Requires successful observations of both sources. Identity, terminal, work
 * status and either source changing all reset the clock. Missing data is unknown.
 * `live` reads the awaited work the pane's turn still waits on (`liveWork`:
 * awaited background shells and monitors, running children). A worker that
 * ended its turn on purpose while a build runs sits still on screen and in its
 * transcript, so once the clock runs out `live` is asked, and any live work
 * starts the clock over instead of reporting a stall, for at most
 * BACKGROUND_STALE_MS: work that never ends (a build deadlocked on a lock, a
 * child that died without its completion record) does not hide a stall forever. */
export class StallDetector {
  private entries = new Map<string, StallEntry>();
  // Keep the last draft identity across resets of the activity clock. Only
  // its first stall's timestamp can leave this detector.
  private drafts = new Map<string, { fingerprint: string; since: string }>();
  constructor(private readers: StallReaders = {
    screen: target => terminalProvider().readScreen(target.server, target.pane, { scope: "pane", source: "visible", lines: 120, stripAnsi: true, timeoutMs: 1000 }),
    transcript: transcriptStamp, now: () => Date.now(), threshold: stallThreshold,
  }) {}
  reset({ server, pane }: Pick<Target, "server" | "pane">): void {
    this.entries.delete(JSON.stringify([server, pane]));
  }

  async observe(target: Target, pane: Json, live?: () => Promise<number | undefined>): Promise<Stall | undefined> {
    return (await this.track(target, pane, live))?.stall;
  }

  async observeWorker(target: Target, pane: Json, live?: () => Promise<number | undefined>): Promise<Stall | DraftStall | undefined> {
    const tracked = await this.track(target, pane, live);
    if (!tracked) return;
    const wait = await (tracked.entry.command ??= commandWait(target).catch(() => undefined));
    if (wait) return { ...tracked.stall, ...wait };
    if (target.source !== "claude") return tracked.stall;
    const { entry, stall, binding } = tracked;
    // Share the styled read across concurrent polls of the same stall.
    const draftSince = await (entry.draft ??= this.draftSince(target, binding, stall.stalledSince));
    return draftSince ? { draftSince } : stall;
  }

  private async draftSince(target: Target, binding: string, since: string): Promise<string | undefined> {
    const screen = await readClaudeComposerScreen(target);
    const draft = screen === undefined ? undefined : claudeDraft(screen);
    if (draft === undefined) return undefined;
    const fingerprint = createHash("sha256").update(draft).digest("hex").slice(0, 16);
    const prior = this.drafts.get(binding);
    const first = prior?.fingerprint === fingerprint ? prior.since : since;
    this.drafts.delete(binding);
    this.drafts.set(binding, { fingerprint, since: first });
    if (this.drafts.size > 1024) this.drafts.delete(this.drafts.keys().next().value!);
    return first;
  }

  private async track(target: Target, pane: Json, live?: () => Promise<number | undefined>): Promise<{ entry: StallEntry; stall: Stall; binding: string } | undefined> {
    const key = JSON.stringify([target.server, target.pane]);
    if (pane.agent_status !== "working" || this.readers.threshold() === 0) { this.entries.delete(key); return undefined; }
    let screen: string, transcript: string;
    try { [screen, transcript] = await Promise.all([this.readers.screen(target), this.readers.transcript(target)]); }
    catch { this.entries.delete(key); return undefined; }
    const binding = JSON.stringify([target, pane.terminal_id]);
    const signature = createHash("sha256").update(JSON.stringify([binding, screen, transcript])).digest("hex");
    const now = this.readers.now(), prior = this.entries.get(key);
    if (!prior || prior.signature !== signature) { this.entries.delete(key); this.entries.set(key, { signature, since: now }); }
    while (this.entries.size > 1024) this.entries.delete(this.entries.keys().next().value!);
    const entry = this.entries.get(key)!, since = entry.since;
    if (now - since < this.readers.threshold()) return undefined;
    const held = entry.liveSince === undefined || now - entry.liveSince < BACKGROUND_STALE_MS;
    if (live && held && await live().catch(() => undefined)) {
      entry.since = now;
      entry.liveSince ??= since;
      delete entry.draft;
      return undefined;
    }
    return { entry, binding, stall: { stalled: true, stalledSince: new Date(since).toISOString(), stallFor: Math.floor((now - since) / 1000) } };
  }
}
export const sessionStalls = new StallDetector();
