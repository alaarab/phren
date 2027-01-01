import { BridgeError, type Json } from "./protocol.js";
import type { OwnerCard } from "./owner-confirm.js";

/**
 * A press in the desktop that speaks for the person: sending a review, adding
 * or removing an account. The desktop cannot prove who pressed, since any
 * program of the same user can send what it sends, so the Hook asks the paired
 * phone. The card is written by the Hook from what it is about to do, and what
 * it does after the yes is checked against that card by the caller.
 *
 * The press outlives the connection: the desktop's calls end after a minute
 * and the phone has two. A call answers `{ ok: false, reason: "confirm" }` once
 * the phone is asked, `working` before that and once it said yes, and the desktop asks again with
 * the same `press` until there is a result.
 * A second press on the same thing joins the first and never makes a second card.
 */
export const PRESS_WAIT_MS = 20_000;
/** An answer that got lost on the way is given again for this long, to the press that asked. */
const KEPT_MS = 5 * 60_000;

export interface OwnerPressOptions {
  /** Paired phones on this computer. */
  phones: () => Promise<number>;
  /** Show the card and wait: returns on yes, throws on no or silence (OwnerConfirmBroker.hold). */
  hold: (card: OwnerCard, route: string, closed: Promise<void>) => Promise<void>;
  waitMs?: number; now?: () => number;
}
type Withdrawn = "cancelled" | "changed";
type Stage = "reading" | "asking" | "working";
/** `ids`: every press that joined, with the stage it was told last. */
interface Press { version: string; ids: Map<string, Stage>; stage: Stage; turn: { done: Promise<void>; next: () => void }; card?: OwnerCard; withdraw?: (why: Withdrawn) => void; withdrawn?: true; doneAt?: number; result: Promise<Json> }

function turn() { let next!: () => void; return { done: new Promise<void>(resolve => { next = resolve; }), next }; }

/** Thrown inside a press to end it with an answer instead of an error. */
class Ended extends Error { constructor(readonly answer: Json) { super("ended"); } }

export class OwnerPresses {
  private readonly presses = new Map<string, Press>();
  constructor(private readonly options: OwnerPressOptions) {}
  private now() { return (this.options.now ?? Date.now)(); }

  phones(): Promise<number> { return this.options.phones(); }

  /** The card that waits for `key`, for a page that was opened again meanwhile. */
  waiting(key: string): { card: OwnerCard } | undefined {
    const press = this.presses.get(key);
    return press?.withdraw && press.card ? { card: press.card } : undefined;
  }

  /** Take the card off the phone. False when none waits: it was answered already, or there is none. */
  withdraw(key: string, why: Withdrawn): boolean {
    const press = this.presses.get(key);
    if (!press?.withdraw) return false;
    press.withdraw(why);
    return true;
  }

  /** The same by the press itself, for a page that knows nothing else of it. */
  cancel(id: string): boolean {
    for (const [key, press] of this.presses) if (press.doneAt === undefined && press.ids.has(id)) return this.withdraw(key, "cancelled");
    return false;
  }

  /** Go on with a press by its id alone, also when what it was about is gone by now. Undefined when it is not known here. */
  async resume(id: string): Promise<Json | undefined> {
    for (const press of this.presses.values()) if (press.ids.has(id)) return this.follow(press, id);
    return undefined;
  }

  /** Make room for another version of the same thing: one that still waits is taken back. */
  replace(key: string, version: string): void {
    const press = this.presses.get(key);
    if (press?.doneAt === undefined && press && press.version !== version) this.withdraw(key, "changed");
  }

  /**
   * `version` is what the person saw when they pressed, `id` this one press,
   * `route` what the card says was asked.
   * `work` does all of it, and calls `confirm` with the card at the point where
   * the next step would go out.
   */
  async press(key: string, version: string, id: string, route: string, work: (confirm: (card: OwnerCard) => Promise<void>) => Promise<Json>): Promise<Json> {
    for (const [name, press] of this.presses) if (press.doneAt !== undefined && this.now() - press.doneAt > KEPT_MS) this.presses.delete(name);
    let press = this.presses.get(key);
    // Taken back a moment ago: a new press waits until that one is over.
    if (press?.withdrawn && !press.ids.has(id)) { await press.result.catch(() => undefined); press = this.presses.get(key); }
    if (press?.doneAt === undefined && press && press.version !== version) throw new BridgeError(409, "An earlier press is still waiting for the phone. Cancel it first.", { code: "press-waiting" });
    if (!press || (press.doneAt !== undefined && !press.ids.has(id))) press = this.start(key, version, route, work);
    return this.follow(press, id);
  }

  /** Go on waiting for a press that was made before, without ever making one. Undefined when none is under way. */
  async join(key: string, version: string, id: string): Promise<Json | undefined> {
    const press = this.presses.get(key);
    return press && press.version === version && (press.doneAt === undefined || press.ids.has(id)) ? this.follow(press, id) : undefined;
  }

  private async follow(current: Press, id: string): Promise<Json> {
    const told = current.ids.get(id) ?? "reading", until = this.now() + (this.options.waitMs ?? PRESS_WAIT_MS);
    current.ids.set(id, told);
    let timer: NodeJS.Timeout | undefined;
    const wait = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), Math.max(0, until - this.now())); });
    // A stage it was not told yet is told at once; else the answer is worth waiting for.
    const news = (async () => { while (current.stage === told) await current.turn.done; return undefined; })();
    try {
      const done = await Promise.race([current.result, wait, news]);
      if (done) return done;
      current.ids.set(id, current.stage);
      if (current.stage === "reading") return { ok: false, reason: "working", message: "Looking at what this changes. Your phone is asked next." };
      return current.stage === "asking" ? { ok: false, reason: "confirm", message: "Confirm this on your phone.", confirm: { ...current.card } } : { ok: false, reason: "working", message: "Your phone said yes. This is being done." };
    } finally { clearTimeout(timer); }
  }

  private start(key: string, version: string, route: string, work: (confirm: (card: OwnerCard) => Promise<void>) => Promise<Json>): Press {
    const press: Press = { version, ids: new Map(), stage: "reading", turn: turn(), result: Promise.resolve({}) };
    this.presses.set(key, press);
    press.result = Promise.resolve().then(() => work(card => this.ask(press, card, route)))
      .catch(error => { if (error instanceof Ended) return error.answer; throw error; })
      .finally(() => { press.doneAt = this.now(); });
    // Whoever asks next gets the error; with nobody asking it must not end the Hook.
    press.result.catch(() => undefined);
    return press;
  }

  private async ask(press: Press, card: OwnerCard, route: string): Promise<void> {
    if (!await this.options.phones()) throw new Ended(NO_PHONE);
    let why: Withdrawn | undefined, close!: () => void;
    const closed = new Promise<void>(resolve => { close = resolve; });
    press.card = card;
    press.withdraw = reason => { why ??= reason; press.withdrawn = true; close(); };
    this.stage(press, "asking");
    try { await this.options.hold(card, route, closed); }
    catch (error) {
      if (why === "cancelled") throw new Ended({ ok: false, reason: "cancelled", message: "Cancelled. Nothing was done." });
      if (why === "changed") throw new Ended({ ok: false, reason: "changed", message: "It was changed while your phone was asked, so nothing was done. Look again, then press once more." });
      if (error instanceof BridgeError && error.details?.code === "owner-confirm-timeout") throw new Ended({ ok: false, reason: "timeout", message: "No answer from your phone in two minutes. Nothing was done." });
      if (error instanceof BridgeError && error.details?.code === "owner-confirm-denied") throw new Ended({ ok: false, reason: "denied", message: "You said no on your phone. Nothing was done." });
      throw error;
    } finally { press.withdraw = undefined; }
    // A yes and a change in the same moment: the change wins.
    if (why) throw new Ended({ ok: false, reason: why, message: why === "cancelled" ? "Cancelled. Nothing was done." : "It was changed while your phone was asked, so nothing was done. Look again, then press once more." });
    this.stage(press, "working");
  }

  private stage(press: Press, stage: Stage): void { const { next } = press.turn; press.stage = stage; press.turn = turn(); next(); }
}

export const NO_PHONE: Json = { ok: false, reason: "no-phone", message: "Pair a phone with this computer in the Phren app, then press again. Your phone has to say yes to this." };

/** One line of a card: no control or direction characters, cut at `max`. */
export const cardLine = (value: string, max = 120): string => {
  const line = value.replace(/[\s\x00-\x1f\x7f-\x9f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
