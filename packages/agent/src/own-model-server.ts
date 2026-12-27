import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** What the Phren Hook last saw of the owner's own model server, and this
 * computer's key for it (packages/cli/src/bridge/model-server.ts writes both). */
export interface OwnModelServer { url: string; apiKey?: string; models: { id: string; contextWindow?: number }[] }

/** The Hook's assumption when a server does not say how much its model holds. */
export const UNKNOWN_CONTEXT = 32_768;

export function ownModelServer(env: NodeJS.ProcessEnv = process.env): OwnModelServer | undefined {
  const root = env.PHREN_BRIDGE_HOME || path.join(homedir(), ".local/share/phren/bridge");
  let state: { url?: unknown; models?: unknown };
  try { state = JSON.parse(readFileSync(path.join(root, "model-server-state.json"), "utf8")) as typeof state; } catch { return undefined; }
  if (typeof state?.url !== "string" || !Array.isArray(state.models)) return undefined;
  const models = (state.models as { id?: unknown; contextWindow?: unknown }[]).filter(row => typeof row?.id === "string")
    .map(row => ({ id: row.id as string, ...(Number.isInteger(row.contextWindow) ? { contextWindow: row.contextWindow as number } : {}) }));
  let apiKey: string | undefined;
  try {
    const file = path.join(root, "model-server-key.json");
    if (process.platform === "win32" || (statSync(file).mode & 0o077) === 0) {
      const stored = JSON.parse(readFileSync(file, "utf8")) as { url?: unknown; apiKey?: unknown };
      if (stored.url === state.url && typeof stored.apiKey === "string") apiKey = stored.apiKey;
    }
  } catch { /* A server may need no key. */ }
  return { url: state.url, models, ...(apiKey ? { apiKey } : {}) };
}
