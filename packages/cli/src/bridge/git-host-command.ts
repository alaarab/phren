import { randomUUID } from "node:crypto";
import { accountRoute } from "./git-accounts.js";
import { hookRequest } from "./client.js";
import { OwnerProof } from "./owner-proof.js";
import { socketPath, type Json } from "./protocol.js";

/** Said after a change that no phone said yes to, because none is paired. */
export const NOT_ASKED = "No phone is paired with this computer, so nobody confirmed this on a phone.";

interface Ways { phones: () => Promise<number>; hook: (action: string, data: Json) => Promise<Json>; here: (action: string, data: Json) => Promise<Json>; notice: (line: string) => void }
const ways: Ways = {
  phones: () => new OwnerProof().phones(),
  hook: (action, data) => hookRequest(`/v1/git/accounts/${action}`, data, { socketPath: socketPath() }, 60_000),
  here: (action, data) => accountRoute(action, data, { signed: true }),
  notice: line => { process.stderr.write(`${line}\n`); },
};

/**
 * `phren bridge git-host set` and `remove`. With a paired phone the Hook does it
 * after the phone's yes, as for the desktop. Without one it is done here, and
 * `asked` tells the command to say so.
 */
export async function changeHostAccount(action: "add" | "forget", data: Json, { phones, hook, here, notice } = ways): Promise<Json & { asked: boolean }> {
  if (!await phones()) return { ...await here(action, data), asked: false };
  const press = randomUUID();
  // Leaving with Ctrl-C takes the question off the phone again.
  const leave = () => { void hook("cancel", { press }).catch(() => undefined).finally(() => process.exit(130)); };
  process.once("SIGINT", leave);
  try {
    for (let told = false;;) {
      const answer = await hook(action, { ...data, press });
      if (answer.ok) return { ...answer, asked: true };
      if (answer.reason !== "confirm" && answer.reason !== "working") throw new Error(String(answer.message ?? "Nothing was done."));
      if (!told && answer.reason === "confirm") { notice("Confirm this on your phone, in Phren (2 minutes)."); told = true; }
    }
  } finally { process.off("SIGINT", leave); }
}
