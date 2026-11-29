import { execProbe } from "./probe-processes.js";
import { BridgeError, object, objects, type Json } from "./protocol.js";

// Core addresses have a leading nonzero digit and a consonant/digit suffix.
// A qualified address uses a machine already configured in Core.
const ADDRESS = /^(?:[a-z0-9][a-z0-9_.-]{0,31}\/)?t[1-9][0-9bcdfghjkmnpqrstvwxyz]{0,6}$/;

export function isCoreAddress(value: string | null | undefined): value is string {
  return !!value && ADDRESS.exec(value)?.[0] === value;
}

export function coreAddressMachine(address: string): string | undefined {
  const slash = address.indexOf("/");
  return slash < 0 ? undefined : address.slice(0, slash);
}

export async function liveCoreTerminal(address: string, env: NodeJS.ProcessEnv): Promise<Json> {
  let list: Json;
  try {
    const { stdout } = await execProbe("hc", ["ls", "--json"], { env, timeout: 4_000, maxBuffer: 4 * 1024 * 1024 });
    list = object(JSON.parse(stdout));
    if (!Array.isArray(list.terminals)) throw new Error("Invalid Core terminal list.");
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    throw new BridgeError(503, missing ? "Herdr Core (hc) is not installed on this computer." : "Herdr Core could not list its terminals.",
      { code: "terminal-core-unavailable" });
  }
  // Exact address, since Core also accepts names. A lost terminal waiting for
  // its shell to restart still appears live in Core's list.
  const terminal = objects(list.terminals).find(entry => entry.address === address && entry.state === "live"
    && (entry.reason == null || typeof entry.pid === "number"));
  if (!terminal) throw new BridgeError(404, "No live terminal matches that address.", { code: "terminal-not-found" });
  return terminal;
}
