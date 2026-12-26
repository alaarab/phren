// What this computer can launch: each harness's install state and, for Claude and Codex, its accounts.
// `phren` is phren's own agent, run as `phren agent`; it needs no account here.
// Served as GET /v1/harnesses and as `harnesses` on /v1/dispatch/capacity. See docs/accounts.md.
import { existsSync } from "node:fs";
import path from "node:path";
import { codexHome } from "../home-paths.js";
import { claudeAccountRef, claudeAuthStatus, claudeHomes, claudeLoginFingerprint, CODEX_ACCOUNT, type AccountRef, type AuthRunner } from "./claude-accounts.js";
import { toolVersion, type ToolVersion } from "./health.js";
import { accountPolicy, accountSettings, computerAllowedPools, type AccountRole } from "./account-pools.js";
import { rememberLogin, rememberPolicy } from "./account-last-known.js";

export type HarnessSource = "claude" | "codex" | "opencode" | "copilot" | "phren";
export interface HarnessAccount extends AccountRef {
  signedIn: boolean; usable: boolean; plan?: string; reason?: string; signInAvailable?: boolean;
  /** The account's pool and role, when the owner set them (account-pools.ts). */
  pool?: string; role?: AccountRole;
  /** Signed in with a Console (API billing) login: with no role it is never chosen automatically. */
  console?: true;
}
export interface HarnessEntry {
  source: HarnessSource; installed: boolean; version?: string; usable: boolean; reason?: string; accounts?: HarnessAccount[];
  /** Claude's entry: this computer's allowed pools, as on the inventory, or that accounts.yaml can't be read. */
  allowedPools?: string[];
  poolsUnreadable?: true;
}
/** `allowedPools`: the pools this computer's accounts may do work for, when the owner set them; none means any. */
export interface HarnessInventory { harnesses: HarnessEntry[]; allowedPools?: string[] }
export interface HarnessDeps {
  toolVersion?: (tool: string) => Promise<ToolVersion>;
  authRunner?: AuthRunner;
  env?: NodeJS.ProcessEnv;
}

const SOURCES: HarnessSource[] = ["claude", "codex", "opencode", "copilot", "phren"];

/** The binary is `phren`; the agent answers `phren agent --version` from the separate @phren/agent package. */
const probeSource = (source: string) => source === "phren" ? toolVersion("phren agent", "phren", ["agent"]) : toolVersion(source);

export async function harnessInventory(deps: HarnessDeps = {}): Promise<HarnessInventory> {
  const env = deps.env ?? process.env;
  const probe = deps.toolVersion ?? probeSource;
  const harnesses = await Promise.all(SOURCES.map(async (source): Promise<HarnessEntry> => {
    const found = await probe(source);
    // Only a missing binary is definite; a slow or failing --version (a loaded computer) stays usable.
    if (found.status === "missing") return { source, installed: false, usable: false, reason: "Not installed" };
    // `phren agent` without @phren/agent prints an install hint and no version.
    if (source === "phren" && found.status === "error" && found.detail?.startsWith("--version exited")) {
      return { source, installed: false, usable: false, reason: "Not installed: npm install -g @phren/agent" };
    }
    const base = { source, installed: true, ...(found.version ? { version: found.version } : {}) };
    if (source === "claude") {
      const settings = accountSettings();
      const accounts = await Promise.all(claudeHomes(env).map(async (home): Promise<HarnessAccount> => {
        const fingerprint = claudeLoginFingerprint(home);
        const auth = await claudeAuthStatus(home, deps.authRunner);
        // Keep the login type for a launch whose own probe is slow or unanswered. The saved answer is
        // bound to the login seen before the probe, so a re-login in between is not recorded.
        if (auth.unknown !== true && auth.signedIn) void rememberLogin(home, fingerprint, auth.console ? "console" : "subscription");
        // An unanswered sign-in check stays usable: only Claude saying "logged out" hides an account.
        const usable = auth.signedIn || auth.unknown === true;
        return { ...claudeAccountRef(home), ...settings[home.id], signedIn: auth.signedIn, usable,
          ...(auth.plan ? { plan: auth.plan } : {}), ...(auth.console ? { console: true } : {}), ...(auth.signedIn ? {} : { reason: auth.reason ?? "Not signed in" }),
          // Claude said it is signed out: the phone offers Sign in (POST /v1/accounts/claude/add {slug, mode: "sign-in"}).
          ...(!auth.signedIn && !auth.unknown ? { signInAvailable: true } : {}) };
      }));
      const usable = accounts.some(account => account.usable);
      // On the entry too, so a dispatch's capacity probe (which carries only the entries) knows this computer's pools,
      // and that they can't be known when accounts.yaml can't be read (an automatic choice then takes no account here).
      const allowedPools = computerAllowedPools();
      let poolsUnreadable = false;
      try { void rememberPolicy(accountPolicy()); } catch { poolsUnreadable = true; }
      return { ...base, usable, ...(usable ? {} : { reason: "No signed-in Claude account" }), accounts, ...(allowedPools ? { allowedPools } : {}),
        ...(poolsUnreadable ? { poolsUnreadable: true as const } : {}) };
    }
    if (source === "codex") {
      const signedIn = existsSync(path.join(codexHome(env), "auth.json"));
      return { ...base, usable: signedIn, ...(signedIn ? {} : { reason: "Not signed in" }),
        accounts: [{ ...CODEX_ACCOUNT, signedIn, usable: signedIn, ...(signedIn ? {} : { reason: "Not signed in" }) }] };
    }
    return { ...base, usable: true };
  }));
  const allowedPools = computerAllowedPools();
  return { harnesses, ...(allowedPools ? { allowedPools } : {}) };
}

/** The inventory, or undefined when it is not ready within `ms` (a cold `claude auth status` can take seconds). */
export function harnessInventoryWithin(ms: number, deps: HarnessDeps = {}): Promise<HarnessInventory | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); });
  return Promise.race([harnessInventory(deps).catch(() => undefined), late]).finally(() => clearTimeout(timer));
}

/** What the dispatch capacity answer says of an inventory that may not have been ready: a missing one is
 * pending. The empty list beside it is for Hooks up to 0.4.12, which would send `anywhere` work here without it. */
export const capacityHarnesses = (inventory: HarnessInventory | undefined): { harnesses: HarnessEntry[]; harnessesPending?: true } =>
  inventory ? { harnesses: inventory.harnesses } : { harnesses: [], harnessesPending: true };

/** `PHREN_LAUNCH_CHECK=off`: no early launch refusal and no `harnesses` advertised to dispatch (tests, or a misreporting computer). */
export function launchCheckOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(off|0|false|no)$/i.test(env.PHREN_LAUNCH_CHECK?.trim() ?? "");
}

export type Availability = { ok: true } | { ok: false; code: "harness_unavailable" | "account_unavailable"; reason: string };

/** Whether a launch of `source` (and `accountId`) should work on a computer with this inventory. */
export function hasUsable(inventory: HarnessInventory, source: string, accountId?: string): Availability {
  const entry = inventory.harnesses.find(item => item.source === source);
  if (!entry || !entry.installed) return { ok: false, code: "harness_unavailable", reason: entry?.reason ?? "Not installed" };
  if (!entry.accounts) {
    return accountId && accountId !== "default"
      ? { ok: false, code: "account_unavailable", reason: `${source} has no accounts` }
      : entry.usable ? { ok: true } : { ok: false, code: "harness_unavailable", reason: entry.reason ?? "Unavailable" };
  }
  const id = accountId?.trim() || "default";
  const account = entry.accounts.find(item => item.id === id);
  if (!account) return { ok: false, code: "account_unavailable", reason: `No ${source} account "${id}"` };
  if (!account.usable) return { ok: false, code: "account_unavailable", reason: account.reason ?? "Not signed in" };
  return { ok: true };
}
