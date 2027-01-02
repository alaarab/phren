import { groupRemaining, processIdentity, processStart, type ProcessIdentity } from "../process-group.js";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { FileLockBusyError, withFileLock } from "../governance/locks.js";
import { type Budget, type Pressure, pressureReason } from "./budget.js";

/**
 * A computer-wide counting semaphore in a directory: one small JSON ticket per
 * waiting or running job, ordered by priority and then arrival. Any shell on
 * the computer joins it through `phren heavy`, and `phren fanout run` through
 * its `workers` pool, so agents in different panes, harnesses and stores share
 * one count. Surviving children can retain it only for CHILD_LIMIT_MS.
 */
export const PRIORITIES = { release: 2, normal: 1, low: 0 } as const;
export type PriorityName = keyof typeof PRIORITIES;

/** What a `workers` ticket says about the fan-out worker it holds a place for,
 * so the Hook can show a queued worker under the agent that launched it before
 * the worker has a manifest. `provider` is absent until a picker chooses it. */
export interface WorkerTag {
  parent: { provider: "codex" | "claude"; session: string };
  provider?: "codex" | "opencode" | "claude";
  model?: string;
}
export interface Ticket { idle?: boolean; id: string; pid: number; priority: number; createdAt: number; label: string; state: "waiting" | "running"; startedAt?: number; worker?: WorkerTag; slots?: number }

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVIDERS = new Set(["codex", "opencode", "claude"]);

export function wrapperProvider(command: readonly string[]): string | undefined {
  const script = command[command.indexOf("--supervise") + 1];
  return /^(codex|opencode|claude)\.sh$/.exec(path.basename(script ?? ""))?.[1];
}

/** The worker a queued command will start, read from the launcher's own
 * environment and command line the way the fan-out wrappers and `phren fanout
 * run` choose a manifest's parent: Codex's thread id unless the nearest agent
 * process above is Claude, then Claude's session id. The provider comes from
 * `--provider` or a wrapper named `<provider>.sh`, the model from `--model`. */
export function workerTag(command: readonly string[], env: NodeJS.ProcessEnv, nearest: () => "codex" | "claude" | undefined,
  known: { provider?: string; model?: string } = {}): WorkerTag | undefined {
  const codex = [env.CODEX_THREAD_ID, env.CODEX_SESSION_ID].find(value => value && SESSION_UUID.test(value));
  const claude = env.CLAUDE_CODE_SESSION_ID && SESSION_UUID.test(env.CLAUDE_CODE_SESSION_ID) ? env.CLAUDE_CODE_SESSION_ID : undefined;
  const parent = codex && !(claude && nearest() === "claude") ? { provider: "codex" as const, session: codex.toLowerCase() }
    : claude ? { provider: "claude" as const, session: claude.toLowerCase() } : undefined;
  if (!parent) return undefined;
  const flag = (name: string) => { const at = command.indexOf(name); return at >= 0 ? command[at + 1] : undefined; };
  const script = wrapperProvider(command);
  const provider = [known.provider, flag("--provider"), script].find(value => value && PROVIDERS.has(value)) as WorkerTag["provider"];
  const model = (known.model ?? flag("--model"))?.trim().slice(0, 200);
  return { parent, ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
}

export function slotsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.PHREN_SLOTS_DIR || path.join(env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"), "phren", "slots");
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
  if (process.platform === "linux") {
    try {
      const row = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return row[row.lastIndexOf(") ") + 2] !== "Z";
    } catch { /* Retain a holder we cannot inspect. */ }
  }
  return true;
}

export function priorityName(priority: number): PriorityName {
  return (Object.keys(PRIORITIES) as PriorityName[]).find(name => PRIORITIES[name] === priority) ?? "normal";
}

const CHILD_LIMIT_MS = 10 * 60_000;
let self: ProcessIdentity | undefined, selfAsked = 0;
/** This process's own identity never changes, so it is read once. An answer
 * that did not come is asked again a minute later, not kept for good. */
function identity(pid: number) {
  if (pid !== process.pid) return processIdentity(pid);
  if (!self || ((!self.boot || !self.start) && performance.now() - selfAsked >= 60_000)) {
    self = processIdentity(pid, 10_000);
    selfAsked = performance.now();
  }
  return self;
}
type QueueTicket = Ticket & ProcessIdentity & { pgid?: number; groupStart?: string; endedAt?: number; groupOnly?: boolean; lease?: { token: string; until: number; budget: Budget; pool: string } };

function heldByOwner(ticket: QueueTicket, file: string, isAlive: (pid: number) => boolean): boolean {
  if (!Number.isSafeInteger(ticket.pid) || ticket.pid <= 0) return false;
  const present = isAlive(ticket.pid);
  const owner = identity(present ? ticket.pid : process.pid);
  if (ticket.boot && owner.boot && ticket.boot !== owner.boot) return false;
  // A reused wrapper PID leaves the original command group orphaned.
  const live = present && !(ticket.start && owner.start && ticket.start !== owner.start);
  if (live && !ticket.groupOnly && ticket.start && owner.start && ticket.boot && owner.boot) return true;

  // A killed wrapper cannot record exit. Its last heartbeat bounds both
  // orphaned work and legacy tickets whose identity cannot be verified.
  if ((!live || ticket.groupOnly) && (ticket.state !== "running" || !ticket.pgid)) return false;
  const since = ticket.endedAt ?? fs.statSync(file).mtimeMs;
  if (Date.now() - since >= CHILD_LIMIT_MS) {
    console.error(`phren heavy: released ${ticket.label} (pid ${ticket.pid}) after 10 minutes without a verified wrapper`);
    return false;
  }
  if (live && !ticket.groupOnly) return true;
  return groupRemaining(ticket.pgid!, !ticket.groupOnly, ticket.groupStart, ticket.startedAt) !== false;
}

/** Tickets of a pool, with dead holders' and waiters' tickets removed. */
export function readTickets(dir: string, isAlive: (pid: number) => boolean = alive): QueueTicket[] {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const tickets: QueueTicket[] = [];
  for (const name of names.filter(n => n.endsWith(".json"))) {
    const file = path.join(dir, name);
    try {
      const ticket = JSON.parse(fs.readFileSync(file, "utf8")) as QueueTicket;
      if ((ticket.lease && ticket.lease.until <= Date.now()) || !heldByOwner(ticket, file, isAlive)) {
        fs.rmSync(file, { force: true });
        continue;
      }
      tickets.push(ticket);
    } catch { /* Partly written or removed meanwhile. */ }
  }
  return tickets;
}

export function compareTickets(a: Pick<Ticket, "priority" | "createdAt" | "id">, b: Pick<Ticket, "priority" | "createdAt" | "id">): number {
  return b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

/** Waiters in the order they will start: release work first, then by arrival. */
export function queueOrder(tickets: readonly Ticket[]): Ticket[] {
  return tickets.filter(t => t.state === "waiting").sort(compareTickets);
}

/** How long a job that asked for fewer slots than others lets them pass. After that it keeps its place, so it does get its turn. */
const PASS_MS = 30 * 60_000;

type Decision = { start: true; warning?: string } | { start: false; reason: string };

/**
 * Whether ticket `id` may start now. The pressure gate holds only while
 * another job in the pool runs: with the pool empty the first job always
 * starts (with a warning), so pressure from outside the pool can slow work
 * but never stop it for good. A waiter held back only by its own smaller
 * `--slots` does not hold back those behind it, for the first half hour.
 */
function decide(tickets: readonly Ticket[], id: string, slots: number, pressure: Pressure | undefined, budget: Budget, now = Date.now()): Decision {
  const running = tickets.filter(t => t.state === "running");
  const passable = (t: Ticket) => t.id !== id && t.slots !== undefined && t.slots < slots && running.length >= t.slots && now - t.createdAt < PASS_MS;
  const order = queueOrder(tickets).filter(t => !passable(t)), position = order.findIndex(t => t.id === id);
  const busy = running.map(t => `${t.label} (pid ${t.pid}, ${minutes(now - (t.startedAt ?? t.createdAt))})`).join(", ");
  if (slots < 1) return { start: false, reason: "this computer's budget allows no jobs in this pool now" };
  if (running.length >= slots) return { start: false, reason: `all ${slots} slot${slots === 1 ? "" : "s"} busy: ${busy}` };
  if (position > 0) return { start: false, reason: `${position} job${position === 1 ? "" : "s"} ahead (${order.slice(0, position).map(t => `${t.label}, ${priorityName(t.priority)}`).join("; ")})` };
  const pressed = pressure && pressureReason(pressure, budget);
  if (pressed && running.length) return { start: false, reason: `${pressed}; ${running.length} running: ${busy}` };
  return pressed ? { start: true, warning: `${pressed}; starting anyway because nothing else in this pool is running` } : { start: true };
}

export function minutes(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`;
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export interface AcquireOptions {
  fleet?: boolean; reserve?: string; redeem?: string;
  pool: string; slots: number; priority: number; label: string; budget: Budget;
  pressure: () => Promise<Pressure | undefined>;
  /** The budget as it is now, read again at every poll, so a job already waiting follows a changed budget.yaml. */
  limits?: () => Pick<AcquireOptions, "slots" | "budget">;
  /** Called each time the reason for waiting changes, and once on start. */
  report: (message: string) => void;
  pollMs?: number; timeoutMs?: number; root?: string; pid?: number; now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The fan-out worker this ticket holds a place for (the `workers` pool). */
  worker?: WorkerTag;
}

export interface Held { setGroup: (pid: number) => () => void; setIdle: (idle: boolean) => void; id: string; release: () => void; waitedMs: number }

/** Waits for a slot. Throws `QueueTimeout` after `timeoutMs`; the ticket is removed either way. */
export async function acquire(options: AcquireOptions): Promise<Held> {
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(options.pool)) throw new Error("Pool names are lowercase letters, digits and dashes.");
  options = { ...options };
  const dir = path.join(options.root ?? slotsRoot(), options.pool), now = options.now ?? Date.now;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = `${now()}-${randomBytes(6).toString("hex")}`, file = path.join(dir, `${id}.json`), began = now();
  const pid = options.pid ?? process.pid;
  const ticket: QueueTicket = { id, pid, ...identity(pid), priority: options.priority, createdAt: began, label: options.label.slice(0, 120), state: "waiting", slots: options.slots,
    ...(options.worker ? { worker: options.worker } : {}) };
  const workers = path.join(options.root ?? slotsRoot(), "workers");
  const paired = (options.fleet || options.redeem) && options.pool === "heavy";
  const mirror = path.join(workers, path.basename(file));
  if (paired) fs.mkdirSync(workers, { recursive: true, mode: 0o700 });
  const targets = () => paired && ticket.state === "running" ? [file, mirror] : [file];
  const write = () => {
    for (const target of targets()) {
      const tmp = target + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(ticket), { mode: 0o600 });
      fs.renameSync(tmp, target);
    }
  };
  const heartbeat = options.reserve ? undefined : setInterval(() => {
    const stamp = new Date();
    for (const target of targets()) {
      try { fs.utimesSync(target, stamp, stamp); } catch { /* Never recreate a removed ticket. */ }
    }
  }, 60_000).unref();
  const exited = () => {
    clearInterval(heartbeat);
    ticket.groupOnly = true;
    ticket.endedAt ??= Date.now();
    write();
  };
  const setGroup = (pid: number) => {
    ticket.pgid = pid;
    // Persist the PID before a slow process lookup can race a wrapper kill.
    write();
    ticket.groupStart = processStart(pid);
    if (ticket.groupStart) write();
    return exited;
  };
  const release = () => {
    clearInterval(heartbeat);
    if (ticket.pgid && groupRemaining(ticket.pgid, false, ticket.groupStart, ticket.startedAt) !== false) {
      if (!ticket.groupOnly) exited();
      return;
    }
    for (const target of targets()) fs.rmSync(target, { force: true });
  };
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  // Others kept the lock for the whole wait: not an error, this job asks again with the same ticket.
  type Busy = { lockFile: string };
  const locked = (target: string, decideNow: () => Decision | Busy): Decision | Busy => {
    try { return withFileLock<Decision | Busy>(target, decideNow); }
    catch (error) {
      if (error instanceof FileLockBusyError) return { lockFile: target + ".lock" };
      throw error;
    }
  };
  const deadline = began + (options.timeoutMs ?? Infinity);
  const remaining = () => {
    const left = deadline - now();
    if (left <= 0) throw new QueueTimeout(`gave up after ${minutes(now() - began)} in the queue: ${said || "the queue is busy"}`);
    return left;
  };
  let queued = false;
  let said = "", busySaid = false, longSaid = false, busySince: number | undefined;
  try {
    if (!options.redeem) write();
    for (;;) {
      if (queued) remaining();
      const pressure = await options.pressure().catch(() => undefined);
      Object.assign(options, options.limits?.());
      const attempt = (): Decision => {
        if (queued) remaining();
        // Other waiters read this ticket's limit to decide whether they may pass it.
        if (ticket.slots !== options.slots) { ticket.slots = options.slots; if (!options.redeem) write(); }
        const tickets = readTickets(dir);
        const budget = options.budget;
        const fleet = options.fleet || options.redeem;
        if (options.reserve && tickets.some(t => t.lease?.token === options.reserve)) throw new QueueTimeout("Duplicate reservation");
        const prior = tickets.find(t => t.lease && t.lease.token === options.redeem && t.lease.pool === options.pool);
        if (options.redeem && !prior) throw new QueueTimeout("Fleet reservation expired or already used");
        if (prior?.lease) {
          const caps = prior.lease.budget;
          budget.workers = Math.min(budget.workers, caps.workers);
          budget.heavySlots = Math.min(budget.heavySlots, caps.heavySlots);
          budget.maxLoadPerCore = Math.min(budget.maxLoadPerCore, caps.maxLoadPerCore);
          budget.minFreeBytes = Math.max(budget.minFreeBytes, caps.minFreeBytes);
        }
        if (fleet) {
          const reason = !pressure ? "Unknown pressure" : pressureReason(pressure, budget);
          if (reason) return { start: false, reason };
          if (paired && budget.lightOnly) throw new QueueTimeout("Light-only computer");
          if (paired && readTickets(workers).filter(t => prior ? t.id !== prior.id && t.state === "running" : true).length >= budget.workers)
            return { start: false, reason: "worker budget full" };
        }
        const slots = fleet ? Math.min(options.slots, paired ? budget.heavySlots : budget.workers) : options.slots;
        const result = decide(tickets.filter(t => !prior || t.id !== prior.id), id, slots, pressure, budget, now());
        if (result.start) {
          if (options.reserve) ticket.lease = { token: options.reserve, until: now() + 300_000, budget, pool: options.pool };
          ticket.state = "running";
          ticket.startedAt = now();
          if (queued) remaining();
          write();
          if (prior) {
            const old = path.basename(prior.id) + ".json";
            fs.rmSync(path.join(dir, old), { force: true });
            if (paired) fs.rmSync(path.join(workers, old), { force: true });
          }
        }
        return result;
      };
      const decision = locked(path.join(dir, ".queue"), () => paired ? locked(path.join(workers, ".queue"), attempt) : attempt());
      if ("lockFile" in decision) {
        busySince ??= now();
        if (!busySaid) { busySaid = true; options.report("queued: the queue is busy, asking again"); }
        // withFileLock clears a dead process's lock after 30 s, but not one whose pid another program has now,
        // or that comes from another system. Nobody would ever free that one, so say where it is.
        if (!longSaid && now() - busySince >= 60_000) {
          let holder: string | undefined;
          try { holder = fs.readFileSync(decision.lockFile, "utf8").split("\n", 1)[0]; } catch { /* Released just now. */ }
          if (holder) {
            longSaid = true;
            options.report(`queued: the queue has been busy for ${minutes(now() - busySince)}: pid ${holder} holds ${decision.lockFile}. If that process is not a phren job, delete the file`);
          }
        }
      } else {
        busySince = undefined;
        longSaid = false;
        if (decision.start) {
          const waited = now() - began;
          options.report(`${decision.warning ? `warning: ${decision.warning}. ` : ""}started${waited >= 1_000 ? ` after waiting ${minutes(waited)}` : ""}`);
          return { id, release, setGroup, waitedMs: waited, setIdle(idle) { if (ticket.groupOnly) return; ticket.idle = idle || undefined; write(); } };
        }
        if (decision.reason !== said) { said = decision.reason; options.report(`queued: ${decision.reason}`); }
      }
      queued = true;
      await sleep(Math.min(options.pollMs ?? 5_000, remaining()));
    }
  } catch (error) { release(); throw error; }
}

export class QueueTimeout extends Error {}

export function poolStatus(pool: string, root = slotsRoot()): Ticket[] {
  const dir = path.join(root, pool);
  const tickets = readTickets(dir).map(({ lease: _lease, ...ticket }) => ticket);
  return [...tickets.filter(t => t.state === "running").sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)), ...queueOrder(tickets)];
}

export function pools(root = slotsRoot()): string[] {
  try { return fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort(); } catch { return []; }
}
