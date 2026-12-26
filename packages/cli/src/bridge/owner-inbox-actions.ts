import { execFile, spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { issueInTitle, type InboxItem, type OwnerInbox } from "./owner-inbox.js";
import { BridgeError, targetSchema, type Json, type Target } from "./protocol.js";

/**
 * The suggested action on an owner-inbox row: one tap on the phone does it and
 * the row is gone. Whoever adds a row says what they recommend and which
 * action that is. The Hook that owns the row carries it out, on its own
 * computer, and only on a request the owner's paired phone signed
 * (owner-proof.ts), for exactly the revision the phone showed, once per tap.
 *
 * Any agent can write a row, so its word on what is harmless is not taken: a
 * command this file cannot read as harmless asks once more, whatever the row says.
 */
const plain = (max: number) => z.string().trim().min(1).max(max).refine(text => !/[\x00-\x1f\x7f]/.test(text), "Use one line of plain text.");
export const recommendationSchema = plain(200);
const labelSchema = plain(24);
const confirm = z.boolean().optional();
const privateHost = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".local")
  || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)[\d.]+$/.test(host);
const link = z.string().max(2_000).refine(text => {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return !url.username && !url.password && (url.protocol === "https:" || url.protocol === "http:" && privateHost(url.hostname));
}, "Use an https address, or http for a computer's own address.");
/** What `phren owner-inbox add` stores. `run` runs the row's own `command`. */
export const inboxActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("reply"), label: labelSchema, text: z.string().trim().min(1).max(2_000).refine(text => !/[\x00-\x08\x0b-\x1f\x7f]/.test(text)),
    session: z.string().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/).optional(), confirm }).strict(),
  z.object({ kind: z.literal("open"), label: labelSchema, url: link, confirm }).strict(),
  z.object({ kind: z.literal("run"), label: labelSchema, folder: z.string().min(1).max(4_096).refine(text => text.startsWith("/") || text.startsWith("~/"), "Use a full path.").optional(), confirm }).strict(),
]);
export type InboxAction = z.infer<typeof inboxActionSchema>;
/** An automatic row's own action: allow what the agent waits on. Derived from the live approval, never stored. */
export type RowAction = InboxAction | { kind: "approve"; label: string; decision: "approve"; confirm?: boolean };
export const approveAction = (label: string, request: string): RowAction =>
  ({ kind: "approve", label, decision: "approve", ...(RISKY.test(request) ? { confirm: true } : {}) });
/** Words in a permission request that mean money, deleting or something that cannot be taken back. */
const RISKY = /\b(rm|rmdir|delete|drop|truncate|destroy|erase|format|wipe|purge|sudo|force|reset|publish|deploy|release|buy|purchase|pay|payment|order|refund|transfer)\b|--force|-rf?\b/i;
export type InboxActionState = "running" | "done" | "failed";
/** What the last tap on a row did. `pid` is the Hook that ran it: a command still "running" for another Hook was cut off. */
export const actedSchema = z.object({ tap: z.string().uuid(), state: z.enum(["running", "done", "failed"]), startedAt: z.string().datetime(),
  result: z.string().max(2_000).optional(), pid: z.number().int().optional(),
  deliveryId: z.string().optional(), target: targetSchema.optional(), ifUpdatedAt: z.string().datetime().optional(),
  reservedBy: z.string().uuid().optional() });
export type InboxActed = z.infer<typeof actedSchema>;

/** Commands read as harmless: one of these, alone, with plain arguments. Everything else asks once more. */
const HARMLESS = [
  // Only these options: --output writes a file and --upload-pack runs a program, also when shortened.
  /^git (status|log|fetch|diff|show)( (?!-)\S+| --(oneline|stat|short|all|prune))*$/, /^gh (pr|run|issue|release) (view|list|checks|status)\b/, /^phren (status|computers|usage|bridge (status|doctor)|heavy status|dispatch status|owner-inbox list)\b/,
  /^(ls|pwd|date|uptime|df|whoami|hostname)\b/, /^open https:\/\//, /^systemctl --user (status|restart|start) [\w@.-]+$/, /^brew services (list|restart [\w@.-]+)$/,
];
export function needsConfirm(command: string): boolean {
  const text = command.trim();
  return !/^[\w@%+=:,./ ~?&-]+$/.test(text) || text.includes("&") && !text.startsWith("open https://") || !HARMLESS.some(pattern => pattern.test(text));
}
export const actionConfirms = (action: RowAction, command?: string): boolean =>
  action.confirm === true || action.kind === "run" && (command === undefined || needsConfirm(command));

/** The action as the phone reads it. */
export function actionWire(row: Pick<InboxItem, "command">, action: RowAction, computer?: Json): Json {
  const { confirm: _, ...rest } = action as RowAction & { confirm?: boolean };
  return { ...rest, ...(actionConfirms(action, row.command) ? { confirm: true } : {}),
    ...(action.kind === "run" ? { command: row.command, folder: action.folder ?? "~", ...(computer ? { computer } : {}) } : {}) };
}

/** An answer goes to the agent that asked, unless it names another session. */
export function withSession<T extends { suggest?: InboxAction }>(input: T, env: NodeJS.ProcessEnv = process.env): T {
  const session = env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID || env.CODEX_SESSION_ID;
  return input.suggest?.kind === "reply" && !input.suggest.session && session ? { ...input, suggest: { ...input.suggest, session } } : input;
}

/** Characters that make a command read differently from what runs: a row with one gets no button. */
export const deceptive = (command: string) => /[\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202f\u205f-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0]|[\u{e0000}-\u{e0fff}]/u.test(command);
/** Whether two actions say exactly the same, whatever the order of their fields. */
export function sameAction(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return a === b;
  const left = Object.entries(a), right = b as Record<string, unknown>;
  return left.length === Object.keys(right).length && left.every(([key, value]) => Object.hasOwn(right, key) && sameAction(value, right[key]));
}

/** A row an agent adds says what it recommends and the action for it. */
export function requireAction(input: { recommendation?: string; suggest?: InboxAction; command?: string; computer?: string }): void {
  if (!input.recommendation || !input.suggest) {
    throw new BridgeError(400, "Say what you recommend and give the one-tap action for it: --recommend \"<one sentence>\" and --action reply|open|run --label \"<button>\" "
      + "(reply: --reply \"<the answer you want>\" [--session <id>], open: --url <https address>, run: --command \"<command>\" [--folder <path>]). "
      + "Add --confirm when it costs money, deletes something or cannot be undone.", { code: "inbox-action-required" });
  }
  if (input.suggest.kind === "reply" && input.computer && input.computer !== "local") {
    throw new BridgeError(400, "An answer goes to a session on the computer that holds the item. Add it there, without --computer; every computer's items show in one list.");
  }
  if (input.suggest.kind === "reply" && !input.suggest.session) throw new BridgeError(400, "Name the session that gets the answer: --session <id>.", { code: "inbox-action-required" });
  if (input.suggest.kind === "run" && !input.command) throw new BridgeError(400, "A run action needs --command.", { code: "inbox-action-required" });
}

export const inboxActSchema = z.object({ id: z.string().uuid(), ifUpdatedAt: z.string().min(1).max(64), tap: z.string().uuid(),
  /** The action exactly as the phone showed it, so its signature covers the text, the folder and the computer. */
  action: z.record(z.string(), z.unknown()), confirmed: z.boolean().optional() }).strict();

export interface InboxActionDeps {
  /** Types the owner's answer into the conversation, once per `deliveryId`; false when it has no pane here any more. */
  reply: (session: string, text: string, deliveryId: string, target?: Target) => Promise<boolean | Json>;
  replyTarget?: (session: string) => Promise<Target | undefined>;
  delivery?: (id: string, target: Target, text: string) => Json | undefined;
  /** Only an explicit approval-expired error confirms the wait has ended. */
  approve: (row: InboxItem) => Promise<void>;
  run?: (command: string, folder: string | undefined) => Promise<{ ok: boolean; output: string }>;
}

export const replyText = (row: InboxItem, text: string) => `Re: ${issueInTitle(row.title).title}\n${text}`;
export function replyState(sent: Json | undefined): InboxActionState {
  if (sent?.state === "failed" || sent?.unsubmitted) return "failed";
  return sent?.state === "delivered" || sent?.delivered === true ? "done" : "running";
}

const RUN_MS = 10 * 60_000, OUTPUT = 2_000;
/** The end of what a command printed, without terminal codes. */
const tidy = (text: string) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[^\S\n]+\n/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim().slice(-OUTPUT);

/** A positive result covers the original process group only. A descendant
 * that started another session can outlive the group. */
async function stopCommand(child: ChildProcess): Promise<boolean> {
  const pid = child.pid;
  if (!pid) return false;
  if (process.platform === "win32") {
    const root = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.windir || "C:\\Windows";
    const taskkill = path.win32.join(root, "System32", "taskkill.exe");
    return new Promise(resolve => {
      execFile(taskkill, ["/pid", String(pid), "/T", "/F"], { windowsHide: true, timeout: 2_000 }, error => resolve(!error));
    });
  }
  const gone = (signal: NodeJS.Signals | 0) => {
    try { process.kill(-pid, signal); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  if (gone("SIGTERM")) return true;
  await delay(400);
  if (gone("SIGKILL")) return true;
  for (let check = 0; check < 10; check++) {
    await delay(50);
    if (gone(0)) return true;
  }
  return false;
}

/** Runs a row's command as the owner would in a terminal: their login shell, their folder. */
export async function runCommand(command: string, folder: string | undefined, timeoutMs = RUN_MS): Promise<{ ok: boolean; output: string }> {
  const cwd = folder ? folder.replace(/^~(?=\/|$)/, homedir()) : homedir();
  if (!(await stat(cwd).catch(() => undefined))?.isDirectory()) return { ok: false, output: `The folder ${folder} is not there.` };
  return new Promise(resolve => {
    let output = "", settled = false, stopping = false;
    const windows = process.platform === "win32";
    const child = spawn(windows ? "cmd.exe" : process.env.SHELL || "/bin/sh", windows ? ["/d", "/s", "/c", `"${command}"`] : ["-lc", command],
      // cmd.exe drops the outer quotes itself; Node would escape the ones inside.
      { windowsVerbatimArguments: windows, cwd, stdio: ["ignore", "pipe", "pipe"], detached: !windows, windowsHide: true });
    const settle = (ok: boolean, note = "") => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      resolve({ ok, output: tidy(`${output}${note && output && !output.endsWith("\n") ? "\n" : ""}${note}`) });
    };
    const timer = setTimeout(async () => {
      stopping = true;
      const stopped = await stopCommand(child).catch(() => false);
      child.stdout.destroy(); child.stderr.destroy();
      child.unref();
      settle(false, stopped ? "Stopped after the time limit. Could not confirm that all child processes stopped."
        : "Timed out. Could not confirm the command stopped.");
    }, timeoutMs);
    timer.unref();
    const take = (bytes: Buffer) => { output = (output + bytes.toString("utf8")).slice(-4 * OUTPUT); };
    child.stdout.on("data", take); child.stderr.on("data", take);
    child.once("error", error => { if (!stopping) settle(false, error.message); });
    // A successful launch may intentionally leave a server running. Its
    // inherited pipes can keep 'close' pending long after the shell exits.
    child.once("exit", code => {
      if (code !== 0 || stopping || windows || !child.pid) return;
      try { process.kill(-child.pid, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
        settle(true, "Could not check for background processes.");
        return;
      }
      settle(true, "A process it started is still running.");
    });
    child.once("close", (code, signal) => {
      if (!stopping) settle(code === 0, code === 0 ? "" : signal ? `Ended by ${signal}.` : `Exit code ${code}.`);
    });
  });
}

/** What the last taps did, so the same tap sent again never acts twice. */
const KEEP_TAPS = 500;
export type InboxActResult = { ok: true; state: InboxActionState; result?: string };

export class InboxActions {
  private readonly taps = new Map<string, Promise<InboxActResult>>();
  private readonly busy = new Set<string>();
  private readonly listeners = new Set<(rows: unknown[]) => void>();
  constructor(private readonly inbox: OwnerInbox, private readonly deps: InboxActionDeps, private readonly quickMs = 2_000) {
    inbox.delivery = deps.delivery;
    inbox.replySettled = (id, acted) => this.announce(id, acted);
  }

  subscribe(listener: (rows: unknown[]) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  /** Rows a tap changed, for the overview stream. */
  private announce(id: string, acted: InboxActed): void {
    for (const listener of this.listeners) listener([{ id, actionState: acted.state, actionStartedAt: acted.startedAt, ...(acted.result ? { actionResult: acted.result } : {}) }]);
  }

  act(input: z.infer<typeof inboxActSchema>): Promise<InboxActResult> {
    const known = this.taps.get(input.tap);
    if (known) return known;
    const result = this.perform(input);
    this.taps.set(input.tap, result);
    while (this.taps.size > KEEP_TAPS) this.taps.delete(this.taps.keys().next().value!);
    // A running reply can settle between requests. A retry reads its durable receipt.
    const forget = () => { if (this.taps.get(input.tap) === result) this.taps.delete(input.tap); };
    void result.then(value => { if (value.state !== "done") forget(); }, forget);
    return result;
  }

  private async perform({ id, ifUpdatedAt, tap, action: shown, confirmed }: z.infer<typeof inboxActSchema>): Promise<InboxActResult> {
    const { row, action, acted } = await this.inbox.claim(id, ifUpdatedAt, tap);
    // After a Hook restart the store still knows the tap.
    if (acted?.tap === tap) return { ok: true, state: acted.state, ...(acted.result ? { result: acted.result } : {}) };
    if (!action) throw new BridgeError(409, "This row has no action.", { code: "no-action" });
    // Compared word for word with what runs next, not only by revision: the store is a file an agent can write.
    if (!sameAction(shown, actionWire(row, action, this.inbox.computer))) {
      throw new BridgeError(409, "This action changed after it was shown. Nothing was done; look at it again.", { code: "action-changed" });
    }
    if (actionConfirms(action, row.command) && confirmed !== true) {
      throw new BridgeError(409, "This cannot be undone, so it asks once more. Nothing was done.", { code: "confirm-required" });
    }
    if (this.busy.has(row.id) || acted?.state === "running") throw new BridgeError(409, "This is already running.", { code: "already-running" });
    this.busy.add(row.id);
    const startedAt = new Date().toISOString();
    const finish = async (state: "done" | "failed", result?: string): Promise<InboxActResult> => {
      const done: InboxActed = { tap, state, startedAt, ...(result ? { result: result.slice(-OUTPUT) } : {}) };
      const recorded = await this.inbox.acted(row.id, done, ifUpdatedAt, action.kind === "run" || action.kind === "reply" ? tap : acted?.tap);
      this.busy.delete(row.id);
      if (recorded) this.announce(row.id, done);
      return { ok: true, state, ...(done.result ? { result: done.result } : {}) };
    };
    /** Nothing waits for this any more: the row goes and nothing was sent. */
    const gone = async () => {
      await this.inbox.withdraw(row.id, "no longer waiting", ifUpdatedAt);
      return new BridgeError(409, "The agent no longer waits for this. Nothing was sent.", { code: "no-longer-waiting" });
    };
    try {
      if (action.kind === "open") return await finish("done");
      if (action.kind === "approve") {
        try { await this.deps.approve(row); }
        catch (error) { throw error instanceof BridgeError && error.details?.code === "approval-expired" ? await gone() : error; }
        return await finish("done");
      }
      if (action.kind === "reply" && !action.session) throw new BridgeError(409, "This answer needs a conversation.");
      const target = action.kind === "reply" ? await this.deps.replyTarget?.(action.session!) : undefined;
      if (action.kind === "reply" && this.deps.replyTarget && !target) throw await gone();
      const deliveryId = `inbox-${tap}`;
      const running: InboxActed = { tap, state: "running", startedAt, pid: process.pid,
        ...(action.kind === "reply" ? { deliveryId, target, ifUpdatedAt, reservedBy: this.inbox.instance } : {}) };
      if (!await this.inbox.acted(row.id, running, ifUpdatedAt, acted?.tap)) {
        throw new BridgeError(409, "This inbox item changed. Refresh it and try again.");
      }
      this.announce(row.id, running);
      if (action.kind === "reply") {
        const text = replyText(row, action.text);
        let sent: boolean | Json;
        try {
          sent = await this.deps.reply(action.session!, text, deliveryId, target);
        } catch (error) {
          const known = target && this.deps.delivery?.(deliveryId, target, text);
          if (!known) {
            await finish("failed", "The answer could not be confirmed. Check the conversation.");
            throw error;
          }
          sent = known;
        }
        if (!sent) throw await gone();
        const state = sent === true ? "done" : replyState(sent);
        if (state === "done") return await finish("done");
        if (state === "failed") {
          const reason = "The answer did not reach the agent. Try again.";
          await finish("failed", reason);
          throw new BridgeError(502, reason);
        }
        // The sender accepted the message. A missing tracker record after this
        // point is uncertain, unlike an abandoned pre-send reservation.
        delete running.reservedBy;
        await this.inbox.acted(row.id, running, ifUpdatedAt, tap);
        this.busy.delete(row.id);
        return { ok: true, state };
      }
      const work = (this.deps.run ?? runCommand)(row.command!, action.folder).then(({ ok, output }) => finish(ok ? "done" : "failed", output),
        (error: unknown) => finish("failed", error instanceof Error ? error.message : "It could not be started."));
      // The answer waits a moment, so a quick command ends in one step; a longer one is followed on the row.
      let timer: NodeJS.Timeout | undefined;
      const later = new Promise<InboxActResult>(resolve => { timer = setTimeout(() => resolve({ ok: true, state: "running" }), this.quickMs); });
      work.catch(() => { this.busy.delete(row.id); });
      try { return await Promise.race([work, later]); } finally { clearTimeout(timer); }
    } catch (error) { this.busy.delete(row.id); throw error; }
  }
}
