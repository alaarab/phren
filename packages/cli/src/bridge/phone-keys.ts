import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { homeDir } from "../home-paths.js";
import type { OwnerCard } from "./owner-confirm.js";
import { atomicInPrivateDir, BridgeError, bridgeRoot } from "./protocol.js";

/**
 * Which paired phones may sign for the owner. The first phone counts at once.
 * One that is added while another is paired counts after a yes on a phone that
 * already does; until then it connects and reads like any phone, and its
 * signature is refused. Phones paired before this was kept all count. A no
 * stands until that phone is unpaired, also when no other phone is left.
 */
export interface PhoneKey { raw: string; device: "iPhone" | "Android phone"; fingerprint: string }

/** Paired phone keys (iPhone and Android) on the restricted dispatch command, in file order. Scoped, computer and plain keys cannot sign. */
export function phoneKeyLines(authorizedKeys: string): PhoneKey[] {
  const result: PhoneKey[] = [];
  for (const line of authorizedKeys.split("\n")) {
    const match = /^restrict,pty,command="sh ~\/\.local\/share\/phren\/bridge\/dispatch" ssh-ed25519 ([A-Za-z0-9+/]+={0,2}) phren-(iphone|android)\s*$/.exec(line);
    if (!match) continue;
    const wire = Buffer.from(match[1], "base64");
    // SSH string("ssh-ed25519"), string(32-byte key).
    if (wire.length !== 51 || wire.readUInt32BE(0) !== 11 || wire.subarray(4, 15).toString() !== "ssh-ed25519" || wire.readUInt32BE(15) !== 32) continue;
    const raw = wire.subarray(19).toString("base64");
    if (!result.some(key => key.raw === raw)) result.push({ raw, device: match[2] === "android" ? "Android phone" : "iPhone",
      fingerprint: `SHA256:${createHash("sha256").update(wire).digest("base64").replace(/=+$/, "")}` });
  }
  return result;
}

const listSchema = z.object({ v: z.literal(1), keys: z.array(z.string().max(64)).max(256), refused: z.array(z.string().max(64)).max(256).default([]) }).strict();
type List = z.infer<typeof listSchema>;

const queues = new Map<string, Promise<unknown>>();

export class PhoneKeys {
  constructor(private readonly options: { root?: string; authorizedKeys?: string } = {}) {}
  private get file() { return path.join(this.options.root ?? bridgeRoot(), "phone-keys.json"); }

  /** The phones that may sign, and the ones that wait for a yes. */
  read(): Promise<{ trusted: PhoneKey[]; waiting: PhoneKey[] }> {
    return this.queued(async () => {
      const paired = await this.paired(), list = await this.list(paired);
      return { trusted: paired.filter(key => list.keys.includes(key.raw)), waiting: paired.filter(key => !list.keys.includes(key.raw) && !list.refused.includes(key.raw)) };
    });
  }

  /** The owner's word on a waiting phone. A key that was removed meanwhile gets none. */
  decide(raw: string, yes: boolean): Promise<void> {
    return this.queued(async () => {
      const paired = await this.paired(), list = await this.list(paired);
      if (!paired.some(key => key.raw === raw) || list.keys.includes(raw)) return;
      await this.write(yes ? { ...list, keys: [...list.keys, raw], refused: list.refused.filter(key => key !== raw) } : { ...list, refused: [...list.refused.filter(key => key !== raw), raw] });
    });
  }

  /** Phones the owner just unpaired: what was said about them is over, so that the same phone can be paired anew. */
  forget(raws: string[]): Promise<void> {
    return this.queued(async () => {
      const list = await readFile(this.file, "utf8").then(text => listSchema.parse(JSON.parse(text))).catch(() => undefined);
      if (list && [...list.keys, ...list.refused].some(key => raws.includes(key))) await this.write({ v: 1, keys: list.keys.filter(key => !raws.includes(key)), refused: list.refused.filter(key => !raws.includes(key)) });
    });
  }

  private async paired(): Promise<PhoneKey[]> {
    const file = this.options.authorizedKeys ?? path.join(homeDir(), ".ssh", "authorized_keys");
    return phoneKeyLines(await readFile(file, "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; }));
  }

  private async list(paired: PhoneKey[]): Promise<List> {
    const text = await readFile(this.file, "utf8").catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
    let list: List | undefined;
    if (text !== undefined) {
      try { list = listSchema.parse(JSON.parse(text)); }
      catch {
        if (!paired.length) return this.write({ v: 1, keys: [], refused: [] });
        throw new BridgeError(409, "The list of paired phones cannot be read. Run phren unpair --all on this computer, then pair your phone again.", { code: "phone-keys-unreadable" });
      }
    }
    const here = new Set(paired.map(key => key.raw));
    if (!paired.length) return list ?? { v: 1, keys: [], refused: [] };
    // No list yet: every phone paired so far.
    if (!list) return this.write({ v: 1, keys: [...here], refused: [] });
    const keys = list.keys.filter(key => here.has(key)), refused = list.refused.filter(key => here.has(key));
    // None that counted is left: the next one is the first again, but never one the owner said no to.
    if (!keys.length) { const next = paired.find(key => !refused.includes(key.raw)); if (next) keys.push(next.raw); }
    // A removed phone that is paired again is a new one.
    return keys.join() === list.keys.join() && refused.length === list.refused.length ? list : this.write({ v: 1, keys, refused });
  }

  private async write(list: List): Promise<List> { await atomicInPrivateDir(this.file, JSON.stringify(list), 0o600); return list; }

  private async queued<T>(work: () => Promise<T>): Promise<T> {
    const before = queues.get(this.file) ?? Promise.resolve(), next = before.catch(() => undefined).then(work);
    queues.set(this.file, next);
    try { return await next; } finally { if (queues.get(this.file) === next) queues.delete(this.file); }
  }
}

/** After a card ran out unanswered, the same phone is asked about again this much later, or as soon as it signs something. */
const AGAIN_MS = 10 * 60_000;

/** Puts one card at a time on the phones that count, for a phone that does not yet. */
export class PhoneAdmission {
  private asking = false;
  private readonly asked = new Map<string, number>();
  constructor(private readonly options: { keys: PhoneKeys; hold: (card: OwnerCard, route: string) => Promise<void>; now?: () => number }) {}

  /** Look for a new phone. `signed` names one that just tried to sign. Never throws: nothing waits for it. */
  async look(signed?: string): Promise<void> {
    if (this.asking) return;
    this.asking = true;
    try {
      const now = (this.options.now ?? Date.now)(), { waiting } = await this.options.keys.read();
      const next = waiting.find(key => key.raw === signed) ?? waiting.find(key => now - (this.asked.get(key.raw) ?? -Infinity) >= AGAIN_MS);
      if (!next) return;
      this.asked.set(next.raw, now);
      const answer = await this.options.hold({ title: `Let another ${next.device} say yes for you on this computer`,
        detail: `Key ${next.fingerprint}\nSay no if you did not pair a phone just now.` }, "POST /v1/phone-keys").then(() => true, error => error instanceof BridgeError && error.details?.code === "owner-confirm-denied" ? false : undefined);
      if (answer !== undefined) await this.options.keys.decide(next.raw, answer);
    } catch { /* read again at the next look */ }
    finally { this.asking = false; }
  }
}
