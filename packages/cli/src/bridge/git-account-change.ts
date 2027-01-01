import { createHash, randomUUID } from "node:crypto";
import type { OwnerCard } from "./owner-confirm.js";
import type { OwnerPresses } from "./owner-press.js";
import { BridgeError, type Json } from "./protocol.js";

/** Who asks for a change of the accounts: the phone with its signature, or somebody the phone is asked about. */
export interface Asker { signed: boolean; presses?: OwnerPresses; /** This one press, for asking again (owner-press.ts). */ press?: string }

export const ACCOUNT_ROUTE = "POST /v1/git/accounts";

/**
 * Add or remove an account after the owner's yes. `read` finds out what would
 * happen, without changing anything; it runs again after the yes, and a result
 * that differs in anything `card` or `same` shows ends it. A new change of the
 * same thing takes the place of one that still waits.
 */
export async function changeAccount<T>(by: Asker, thing: string, asked: unknown, steps: {
  read: () => Promise<T>; card: (value: T) => OwnerCard; same: (value: T) => unknown; act: (value: T) => Promise<Json>;
}): Promise<Json> {
  if (by.signed) return steps.act(await steps.read());
  if (!by.presses) throw new BridgeError(403, "Accounts are changed by their owner, with a yes on the paired phone.", { code: "owner-proof-required" });
  // A key may be part of what was asked, so only its digest is kept.
  const key = `account ${thing}`, version = createHash("sha256").update(JSON.stringify(asked)).digest("hex");
  by.presses.replace(key, version);
  return by.presses.press(key, version, by.press ?? randomUUID(), ACCOUNT_ROUTE, async confirm => {
    const first = await steps.read(), card = steps.card(first), seal = (value: T) => JSON.stringify([steps.card(value), steps.same(value)]);
    await confirm(card);
    const now = await steps.read();
    if (seal(now) !== seal(first)) return { ok: false, reason: "changed", message: "It changed while your phone was asked, so nothing was done. Look again, then press once more." };
    return steps.act(now);
  });
}
