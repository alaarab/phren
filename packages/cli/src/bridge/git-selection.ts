import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { credentials, currentAccount, materialize, type Credential } from "./git-host-auth.js";
import { tokenDestination } from "./git-host-http.js";
import type { GitHost, RequestList } from "./git-hosts.js";
import { atomic, bridgeRoot, BridgeError } from "./protocol.js";

// Per hosted repository, shared by worktrees on this machine. Never put an
// account, even its opaque ID, into checkout-controlled config.
async function candidates(root: string, host: GitHost) {
  if (!host.kind || !host.domain || !host.webUrl) return { rows: [] };
  const { api } = await tokenDestination(root, host);
  const rows = await credentials(host.kind, host.domain, { lazyGh: true, origin: api ? new URL(api).origin : undefined });
  if (!rows.length && host.kind === "github" && (await credentials(host.kind, host.domain, { includeDisconnected: true, lazyGh: true })).length) {
    throw new BridgeError(409, "Reconnect the account before continuing.", { code: "git-account-changed" });
  }
  const key = createHash("sha256").update(host.kind + ":" + host.webUrl).digest("hex");
  const file = path.join(bridgeRoot(), "git-repositories", key);
  const previous = await readFile(file, "utf8").catch(() => "");
  const selected = rows.find(row => row.id === previous);
  return { rows, file, previous, selected };
}

export function accountRef(row: Credential) {
  return { id: row.id, source: row.source, ...(row.user ? { user: row.user } : {}) };
}

function accessDenied(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const failure = result as { reason?: string; code?: string };
  return ["auth", "not-found", "forbidden"].includes(failure.reason ?? failure.code ?? "");
}

export async function readWithAccount<T>(root: string, host: GitHost, read: () => Promise<T>, available: (value: T) => boolean) {
  const { rows, selected, file, previous } = await candidates(root, host);
  if (!rows.length) return { value: await read(), account: undefined };
  const choices = selected ? [selected] : rows;
  for (const [index, row] of choices.entries()) {
    let value: T;
    try { value = await currentAccount.run(await materialize(row, true), read); }
    catch (error) {
      if (!accessDenied(error) || index + 1 === choices.length) throw error;
      continue;
    }
    if (available(value)) {
      if (file && row.id !== previous) {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await atomic(file, row.id, 0o600);
      }
    } else if (accessDenied(value) && index + 1 < choices.length) continue;
    return { value, account: accountRef(row) };
  }
  throw new BridgeError(409, "No account available.");
}

export async function listWithAccount(root: string, host: GitHost, list: () => Promise<RequestList>): Promise<RequestList> {
  const { value, account } = await readWithAccount(root, host, list, result => result.available);
  return account ? { ...value, account } : value;
}

/** Never retry a mutation under another identity. A legacy client can only
 * use an unambiguous account, including a previous read's saved selection. */
export async function withWriteAccount<T>(root: string, host: GitHost, expected: unknown, run: () => Promise<T>) {
  const { rows, selected, previous } = await candidates(root, host);
  const row = expected !== undefined ? rows.find(item => item.id === expected) : selected ?? (!previous && rows.length === 1 ? rows[0] : undefined);
  // Merges and issue writes spend one extra gh auth token call to pin the displayed login.
  if (row) return currentAccount.run(await materialize(row), run);
  if (expected !== undefined || previous || rows.length) {
    throw new BridgeError(409, "The account changed. Refresh before writing.", { code: "git-account-changed" });
  }
  return run();
}
