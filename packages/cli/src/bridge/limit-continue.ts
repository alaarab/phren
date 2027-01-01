import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { handOff } from "./hand-off.js";
import { findPane, paneIdentity, sharedSnapshot } from "./herdr.js";
import { atomicInPrivateDir, BridgeError, bridgeRoot, targetSchema, type Json, type Target } from "./protocol.js";
import { takesHandOff, type PromptGuards } from "./session-activity.js";
import { readTurnFault, type TurnFault } from "./turn-fault.js";

/**
 * "Continue at 8:32" on an agent that ran into its usage limit: the owner
 * presses once, and the agent gets one "continue" when the limit has ended.
 * Kept here so that it also goes out with every app closed. It belongs to
 * that one fault: if anybody wrote to the agent meanwhile, or it went on, or
 * its chat is gone, nothing is sent. What decides is saved before the message
 * goes out and its delivery id is fixed, so a restart never sends it twice.
 */
export const CONTINUE_TICK_MS = 30_000;
/** A little after the time the limit names, so the first call is not refused again. */
export const CONTINUE_AFTER_MS = 60_000;
/** A computer that slept this long past the time leaves the decision to the owner again. */
export const CONTINUE_LATE_MS = 24 * 3_600_000;
export const CONTINUE_TEXT = "continue";
const MAX_WAITING = 50;

const itemSchema = z.object({ target: targetSchema, terminal: z.string().min(1).max(200), fault: z.string().datetime(), until: z.string().datetime() }).strict();
type Item = z.infer<typeof itemSchema>;
const fileSchema = z.object({ version: z.literal(1), items: z.array(itemSchema).max(MAX_WAITING) }).strict();
const askSchema = z.object({ target: targetSchema, at: z.string().datetime(), on: z.boolean() });
const same = (a: Target, b: Target) => a.server === b.server && a.pane === b.pane && a.source === b.source && a.session === b.session;

export interface LimitContinuesOptions {
  file?: string;
  now?: () => number;
  guards?: (target: Target) => Required<PromptGuards>;
  snapshot?: (server: string) => Promise<Json>;
  identity?: (server: string, pane: Json) => Promise<string | undefined>;
  fault?: (target: Target) => Promise<TurnFault | undefined>;
  takes?: (target: Target, pane: Json) => Promise<boolean>;
  deliver?: (target: Target, deliveryId: string) => Promise<unknown>;
}

export class LimitContinues {
  private readonly file: string;
  private readonly now: () => number;
  private readonly options: Required<Omit<LimitContinuesOptions, "file" | "now" | "guards">>;
  private loaded?: Promise<Item[]>;
  private writing: Promise<unknown> = Promise.resolve();
  private running?: Promise<void>;

  constructor(options: LimitContinuesOptions = {}) {
    this.file = options.file ?? path.join(bridgeRoot(), "limit-continue.json");
    this.now = options.now ?? Date.now;
    this.options = {
      snapshot: options.snapshot ?? (server => sharedSnapshot(server, 5_000)),
      identity: options.identity ?? ((server, pane) => paneIdentity(server, pane)),
      fault: options.fault ?? (target => readTurnFault(target.source, target.session)),
      takes: options.takes ?? (async (target, pane) => !!options.guards && takesHandOff(target.server, pane, target.session, options.guards(target))),
      deliver: options.deliver ?? ((target, deliveryId) => handOff({ target, text: CONTINUE_TEXT }, { deliveryId, notifySender: false, bypassConductor: true })),
    };
  }

  private load(): Promise<Item[]> {
    return this.loaded ??= readFile(this.file, "utf8").then(text => fileSchema.parse(JSON.parse(text)).items, error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }).catch(() => { this.loaded = undefined; throw new BridgeError(500, "Phren cannot read which agents should continue later."); });
  }

  private update(change: (items: Item[]) => Item[]): Promise<void> {
    const run = this.writing.then(async () => {
      const next = change(structuredClone(await this.load()));
      await atomicInPrivateDir(this.file, fileSchema.parse({ version: 1, items: next }));
      this.loaded = Promise.resolve(next);
    });
    this.writing = run.catch(() => undefined);
    return run;
  }
  private drop(item: Item) { return this.update(items => items.filter(other => !(same(other.target, item.target) && other.fault === item.fault))); }

  private async pane(target: Target): Promise<Json | undefined> {
    const pane = findPane(await this.options.snapshot(target.server), target);
    return pane && await this.options.identity(target.server, pane) === target.session ? pane : undefined;
  }

  /** The owner's press, for the fault whose time (`at`) the row showed. The time to go on comes from the agent's record, never from the caller. */
  async set(input: unknown): Promise<Json> {
    const { target, at, on } = askSchema.parse(input);
    if (!on) { await this.update(items => items.filter(item => !(same(item.target, target) && item.fault === at))); return { ok: true }; }
    const [pane, fault] = [await this.pane(target), await this.options.fault(target)];
    if (!pane || typeof pane.terminal_id !== "string") throw new BridgeError(409, "This chat is not open any more.");
    if (fault?.at !== at || fault.reason !== "usage-limit") throw new BridgeError(409, "This agent has moved on since. Look at it again.", { code: "moved-on" });
    if (!fault.until) throw new BridgeError(409, "Its record does not say when the limit ends.");
    const item: Item = { target, terminal: pane.terminal_id, fault: at, until: fault.until };
    await this.update(items => {
      const others = items.filter(other => !same(other.target, target));
      if (others.length >= MAX_WAITING) throw new BridgeError(409, `At most ${MAX_WAITING} agents can wait to continue.`);
      return [...others, item];
    });
    return { ok: true, continueAt: fault.until };
  }

  /** When the agent of this row goes on by itself, if the owner asked for it. */
  async due(target: unknown, fault: TurnFault): Promise<string | undefined> {
    const wanted = targetSchema.safeParse(target);
    return wanted.success ? (await this.load()).find(item => same(item.target, wanted.data) && item.fault === fault.at)?.until : undefined;
  }

  tick(): Promise<void> {
    return this.running ??= (async () => {
      for (const item of await this.load()) {
        if (this.now() >= Date.parse(item.until) + CONTINUE_AFTER_MS) await this.go(item).catch(() => undefined); // a server that is away is asked again
      }
    })().catch(() => undefined).finally(() => { this.running = undefined; });
  }

  private async go(item: Item): Promise<void> {
    if (this.now() > Date.parse(item.until) + CONTINUE_LATE_MS) return this.drop(item);
    const pane = await this.pane(item.target);
    if (!pane || pane.terminal_id !== item.terminal || (await this.options.fault(item.target))?.at !== item.fault) return this.drop(item);
    if (!await this.options.takes(item.target, pane)) return; // a dialog is open
    // Taken back while this was looking.
    if (!(await this.load()).some(other => same(other.target, item.target) && other.fault === item.fault)) return;
    const id = `limit-${createHash("sha256").update(JSON.stringify([item.target, item.fault])).digest("hex").slice(0, 32)}`;
    // Delivered, held by the queue or refused by it: the queue has answered, and the same id gets the same answer.
    // After a refusal the row asks the owner again. Only a Hook that could not be asked is asked once more.
    try { await this.options.deliver(item.target, id); }
    catch (error) { if (!(error instanceof BridgeError) || ![400, 403, 404, 409, 422].includes(error.status)) throw error; }
    await this.drop(item);
  }
}
