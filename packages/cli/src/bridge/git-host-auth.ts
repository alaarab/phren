import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { load } from "js-yaml";
import { tryFileLock } from "../governance/locks.js";
import { homeDir } from "../home-paths.js";
import { apiRoot } from "./git-host-http.js";
import { address } from "./git-discovery.js";
import { invalidatePullsForDomain } from "./git.js";
import type { GitHost, HostKind } from "./git-hosts.js";
import { execProbe as exec } from "./probe-processes.js";
import { atomic, bridgeRoot, BridgeError } from "./protocol.js";

export type TokenHostKind = HostKind;
export type TokenSource = "environment" | "file" | "cli";
export interface HostToken { token: string; source: TokenSource; user?: string; agent?: true; oauth?: boolean }
interface StoredHost extends Omit<HostToken, "source"> { kind: HostKind; savedAt?: string; origin?: string }
interface Saved extends StoredHost { domain: string }
export interface Credential extends HostToken { kind: HostKind; domain: string; origin: string; id: string; useActiveGh?: boolean }
export const currentAccount = new AsyncLocalStorage<Credential>();

export function gitHostsFile(): string { return path.join(bridgeRoot(), "git-hosts.json"); }

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalDomain(domain: string): string {
  return address(domain.trim().replace(/\.$/, ""));
}

function credential(row: Saved, source: TokenSource): Credential {
  const origin = row.origin ?? "https://" + row.domain;
  // Opaque identity also changes on replacement of an anonymous/environment credential.
  const id = createHash("sha256").update(JSON.stringify([row.kind, row.domain, origin, source, row.user, row.token])).digest("hex");
  return { ...row, origin, source, id };
}

// The old writer reconstructs hosts and discards everything else. Only put
// entries it understands in that file. Preserve unrecognized data on edits.
interface StoreFile { hosts: Record<string, unknown>; others?: unknown[]; removed?: string[] }
async function readPrivate(file: string): Promise<StoreFile | "unsafe"> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || (process.platform !== "win32" && ((info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())))) return "unsafe";
    const parsed = JSON.parse(await readFile(file, "utf8"));
    if (!parsed?.hosts || typeof parsed.hosts !== "object" || Array.isArray(parsed.hosts) ||
        (parsed.others !== undefined && !Array.isArray(parsed.others)) ||
        (parsed.removed !== undefined && !Array.isArray(parsed.removed))) return "unsafe";
    return parsed;
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { hosts: {} } : "unsafe"; }
}

function saved(raw: unknown, domain?: string): Saved | undefined {
  if (!raw || typeof raw !== "object") return;
  const row = raw as Saved;
  if (!clean(row.token) || !["github", "gitlab", "gitboy"].includes(row.kind)) return;
  try {
    if (row.origin !== undefined && new URL(row.origin).origin !== row.origin) return;
    const user = clean(row.user)?.replaceAll(row.token, "[redacted]");
    return { ...row, domain: normalDomain(domain ?? row.domain), user };
  } catch { return; }
}

function sameAccount(a: Saved, b: Saved) {
  return a.kind === b.kind && (a.origin ?? "https://" + a.domain) === (b.origin ?? "https://" + b.domain)
    && (a.user && b.user ? a.user === b.user : a.token === b.token);
}

async function loadStore(file: string) {
  const [legacy, extra] = await Promise.all([readPrivate(file), readPrivate(file + ".accounts")]);
  if (legacy === "unsafe" || extra === "unsafe") return "unsafe" as const;
  const rows: Saved[] = [];
  const removed = new Set(extra.removed);
  const legacyRows: Saved[] = [];
  const secondary: Saved[] = [];
  const unknownHosts: Record<string, unknown> = Object.create(null);
  const unknownRows: unknown[] = [];

  // A replacement may have committed before the old copy was retired.
  // Read in precedence order and keep the original position in the list.
  function add(row: Saved, privateFile: boolean) {
    if (!privateFile) {
      legacyRows.push(row);
      if (removed.has(credential(row, "file").id)) {
        // A new sign-in must replace the removal marker in the same rename.
        secondary.push(row);
        return;
      }
    }
    const index = rows.findIndex(other => sameAccount(other, row));
    if (index < 0) rows.push(row);
    else rows[index] = row;
  }
  for (const [domain, entry] of Object.entries(legacy.hosts)) {
    const row = saved(entry, domain);
    if (row) add(row, false);
    else unknownHosts[domain] = entry;
  }
  for (const source of [legacy, extra]) {
    for (const entry of source.others ?? []) {
      const row = saved(entry);
      if (!row) unknownRows.push(entry);
      else {
        secondary.push(row);
        add(row, source === extra);
      }
    }
  }
  return { rows, legacy, extra, legacyRows, secondary, unknownHosts, unknownRows };
}

async function readStore(file = gitHostsFile()): Promise<Saved[] | "unsafe"> {
  const store = await loadStore(file);
  return store === "unsafe" ? store : store.rows;
}

let writing = Promise.resolve();
function update(file: string, change: (rows: Saved[]) => Saved[]) {
  const task = writing.then(async () => {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 100; attempt++) {
      const release = tryFileLock(file);
      if (release) {
        try { return await save(); } finally { release(); }
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new BridgeError(409, "Accounts are being updated. Try again.");
  });
  writing = task.catch(() => {});
  return task;

  async function save() {
    const store = await loadStore(file);
    if (store === "unsafe") throw new BridgeError(409, "Check git-hosts.json and its permissions.");
    const { legacy, extra, unknownHosts: hosts, unknownRows: others } = store;
    const rows = change(store.rows);
    for (const row of rows) {
      const { domain, ...entry } = row;
      // Keep private accounts there even when switching back to a token.
      if (row.kind === "github" || row.oauth || store.secondary.some(old => sameAccount(old, row)) || Object.hasOwn(hosts, domain)) others.push(row);
      else hosts[domain] = entry;
    }
    // If removal also retires a stale legacy copy, suppress that exact copy
    // in the same rename. Its ID drops out once the legacy cleanup is visible.
    const removed = store.legacyRows.filter(old => !rows.some(row => sameAccount(old, row)))
      .map(old => credential(old, "file").id);
    if (JSON.stringify(others) !== JSON.stringify(extra.others ?? []) || extra.removed?.length) {
      await atomic(file + ".accounts", { ...extra, others, removed: removed.length ? removed : undefined }, 0o600);
    }
    const next = { ...legacy, hosts, others: undefined };
    if (JSON.stringify(next) !== JSON.stringify(legacy)) await atomic(file, JSON.stringify(next, null, 2) + "\n", 0o600);
  }
}

export async function writeHostToken(domain: string, kind: HostKind, token: string, user?: string, file = gitHostsFile(), agent?: boolean, origin?: string, oauth?: boolean) {
  domain = normalDomain(domain);
  const entry: Saved = { domain, kind, token: token.trim(), user, savedAt: new Date().toISOString(), origin, oauth, ...(agent ? { agent: true } : {}) };
  await update(file, rows => {
    if (!entry.token) {
      if (rows.filter(row => row.domain === domain).length > 1) throw new BridgeError(409, "Choose one account to remove.");
      return rows.filter(row => row.domain !== domain);
    }
    const index = rows.findIndex(row => sameAccount(row, entry));
    if (index < 0) rows.push(entry);
    else rows[index] = entry;
    return rows;
  });
  invalidatePullsForDomain(domain);
  return credential(entry, "file");
}

export async function removeSaved(account: Credential) {
  await update(gitHostsFile(), rows => rows.filter(row => credential({ ...row, origin: row.origin ?? account.origin }, "file").id !== account.id));
  invalidatePullsForDomain(account.domain);
}

function envHost(kind: HostKind, env: NodeJS.ProcessEnv) {
  try {
    if (kind === "github") return "github.com";
    if (kind === "gitlab") return normalDomain(env.GITLAB_HOST || "gitlab.com");
    return env.GITBOY_HOST ? normalDomain(env.GITBOY_HOST) : undefined;
  } catch { return undefined; }
}

function fromEnv(kind: HostKind, domain: string, env: NodeJS.ProcessEnv) {
  if (kind === "github" && domain !== "github.com" && env.GH_HOST?.toLowerCase() === domain) {
    return clean(env.GH_ENTERPRISE_TOKEN) ?? clean(env.GITHUB_ENTERPRISE_TOKEN);
  }
  if (envHost(kind, env) !== domain) return undefined;
  return kind === "gitlab" ? clean(env.GITLAB_TOKEN) ?? clean(env.GL_TOKEN)
    : kind === "github" ? clean(env.GH_TOKEN) ?? clean(env.GITHUB_TOKEN) : clean(env.GITBOY_TOKEN);
}

const configDir = () => process.env.XDG_CONFIG_HOME || path.join(homeDir(), ".config");
const ghFile = () => path.join(process.env.GH_CONFIG_DIR || path.join(configDir(), "gh"), "hosts.yml");
const glabFile = () => path.join(process.env.GLAB_CONFIG_DIR || path.join(configDir(), "glab-cli"), "config.yml");

interface Login { user?: string; oauth_token?: string; users?: Record<string, { oauth_token?: string } | null> }
async function logins(file: string, nested = false): Promise<Record<string, Login>> {
  try {
    const data = load(await readFile(file, "utf8")) as Record<string, Login>;
    return (nested ? data?.hosts as Record<string, Login> : data) ?? {};
  } catch { return {}; }
}

async function cliToken(kind: HostKind, domain: string, user?: string) {
  if (kind === "gitboy") return undefined;
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1", GH_PROMPT_DISABLED: "1", GLAB_NO_PROMPT: "1" };
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GL_TOKEN", "GITLAB_TOKEN"]) delete env[key];
  try {
    const result = kind === "github"
      ? await exec("gh", ["auth", "token", "--hostname", domain, "--user", user!], { timeout: 5000, env })
      : await exec("glab", ["config", "get", "token", "--host", domain], { timeout: 5000, env });
    return clean(result.stdout);
  } catch { return undefined; }
}

// Disconnect a CLI or environment account from this Hook without logging
// other programs out. The marker is specific to the credential generation.
function disabledFile(row: Credential) {
  return path.join(bridgeRoot(), "git-disconnected", row.id);
}

export async function setConnected(row: Credential, connected: boolean) {
  const file = disabledFile(row);
  if (connected) await rm(file, { force: true });
  else {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await atomic(file, "disabled", 0o600);
  }
  invalidatePullsForDomain(row.domain);
}

// A keyring login has a stable identity in hosts.yml. Only retrieve a key
// when this login actually needs one (including every pinned write).
export async function materialize(row: Credential, read = false): Promise<Credential> {
  if (row.token || (read && row.useActiveGh)) return row;
  const token = await cliToken("github", row.domain, row.user);
  if (!token) throw new BridgeError(409, "Reconnect the account before continuing.", { code: "git-account-changed" });
  return { ...row, token };
}

export interface TokenLookup { lazyGh?: boolean; includeDisconnected?: boolean; env?: NodeJS.ProcessEnv; file?: string; cli?: boolean; origin?: string }

// Before explicit origin pins, HTTP providers sent a domain's credentials
// to its owner-configured global API. Never infer that destination from a
// caller-supplied origin, a repository setting or a remote's port.
async function legacyOrigin(kind: HostKind, domain: string) {
  const fallback = "https://" + domain;
  return kind === "github" ? fallback : new URL(await apiRoot(process.cwd(), domain, fallback)).origin;
}

export async function credentials(kind: HostKind, domain: string, options: TokenLookup = {}): Promise<Credential[]> {
  domain = normalDomain(domain);
  const legacy = await legacyOrigin(kind, domain);
  const origin = options.origin ?? legacy;
  const env = options.env ?? process.env;
  const rows: Credential[] = [];
  const token = origin === legacy ? fromEnv(kind, domain, env) ?? fromEnv(kind, new URL(origin).host, env) : undefined;
  if (token) rows.push(credential({ domain, kind, token, origin }, "environment"));
  const stored = await readStore(options.file);
  if (stored !== "unsafe") for (const row of stored) {
    if (row.domain === domain && row.kind === kind && (row.origin ?? legacy) === origin) rows.push(credential({ ...row, origin }, "file"));
  }
  if (options.cli !== false && origin === legacy) {
    if (kind === "github") {
      const login = (await logins(ghFile()))[domain];
      const users = new Set([login?.user, ...Object.keys(login?.users ?? {})]);
      for (const user of users) {
        if (!user || !/^[a-z0-9_.-]+$/i.test(user)) continue;
        const token = clean(login?.users?.[user]?.oauth_token) ?? (user === login?.user ? clean(login.oauth_token) : undefined) ?? (options.lazyGh ? "" : await cliToken(kind, domain, user));
        if (token !== undefined) {
          const row = credential({ kind, domain, token, user }, "cli");
          if (!token && login.user === user && users.size === 1 && !rows.length) row.useActiveGh = true;
          rows.push(row);
        }
      }
    } else if (kind === "gitlab") {
      const token = await cliToken(kind, domain);
      if (token) rows.push(credential({ kind, domain, origin, token }, "cli"));
    }
  }
  const unique = rows.filter((row, i) => !row.token || rows.findIndex(other => other.token === row.token) === i);
  if (options.includeDisconnected) return unique;
  const active = await Promise.all(unique.map(async row => row.source === "file" ||
    !await lstat(disabledFile(row)).catch(() => null)));
  return unique.filter((_, index) => active[index]);
}

export async function allCredentials(includeDisconnected = false) {
  const saved = await readStore();
  if (saved === "unsafe") throw new BridgeError(409, "Check git-hosts.json and its permissions.");
  const result = await Promise.all(saved.map(async row => credential({ ...row, origin: row.origin ?? await legacyOrigin(row.kind, row.domain) }, "file")));
  for (const kind of ["github", "gitlab", "gitboy"] as const) {
    const domains = new Set([envHost(kind, process.env), ...Object.keys(kind === "github" ? await logins(ghFile()) : kind === "gitlab" ? await logins(glabFile(), true) : {})]);
    if (kind === "github" && process.env.GH_HOST) domains.add(process.env.GH_HOST.toLowerCase());
    for (const domain of domains) {
      if (!domain) continue;
      try { address(domain); } catch { continue; }
      for (const row of await credentials(kind, domain, { includeDisconnected, lazyGh: true })) if (!result.some(item => item.id === row.id)) result.push(row);
    }
  }
  return result;
}

export async function resolveHostToken(kind: HostKind, domain: string, options: TokenLookup = {}): Promise<HostToken | undefined> {
  const selected = currentAccount.getStore();
  if (selected) return selected.domain === domain && selected.kind === kind && selected.origin === (options.origin ?? "https://" + domain) ? selected : undefined;
  const account = (await credentials(kind, domain, options))[0];
  if (!account) return undefined;
  const { token, source, user, agent, oauth } = account;
  return { token, source, ...(user ? { user } : {}), ...(agent ? { agent } : {}), ...(oauth ? { oauth } : {}) };
}

export async function resolveAgentToken(domain: string, file = gitHostsFile()): Promise<HostToken | undefined> {
  const rows = await credentials("gitboy", domain, { file, env: {}, cli: false });
  const entry = rows.find(row => row.agent && row.token.startsWith("gba_"));
  if (entry) return { token: entry.token, source: "file", agent: true, ...(entry.user ? { user: entry.user } : {}) };
}

export async function listHostTokens(file = gitHostsFile()) {
  const rows = await readStore(file);
  if (rows === "unsafe") return "unsafe" as const;
  return rows.map(({ domain, kind, user, savedAt, agent }) => ({ domain, kind, ...(user ? { user } : {}), ...(savedAt ? { savedAt } : {}), ...(agent ? { agent } : {}) }));
}

export function ghHostBlock(hostsYml: string, domain: string): string {
  const want = domain.trim().toLowerCase().replace(/\.$/, "");
  const out: string[] = [];
  let inside = false;
  for (const line of hostsYml.split(/\r?\n/)) {
    const top = /^(\S[^:]*):\s*$/.exec(line);
    if (top) { inside = top[1].trim().replace(/^["']|["']$/g, "").toLowerCase() === want; if (inside) out.push(line); continue; }
    if (inside && (line.startsWith(" ") || line.startsWith("\t") || line.trim() === "")) out.push(line);
    else if (line.trim()) inside = false;
  }
  return out.join("\n").trimEnd();
}

export async function hostCredentialIdentity(host: GitHost) {
  const domain = host.domain;
  const hash = createHash("sha256");
  if (host.kind && domain) {
    if (host.kind === "github") hash.update(ghHostBlock(await readFile(ghFile(), "utf8").catch(() => ""), domain));
    const store = await readStore();
    hash.update(JSON.stringify([fromEnv(host.kind, domain, process.env) ?? fromEnv(host.kind, host.apiHost ?? domain, process.env),
      store === "unsafe" ? store : store.filter(row => row.domain === domain),
      host.kind === "gitlab" ? await cliToken("gitlab", domain) : null]));
  }
  return hash.digest("hex");
}

/** A login scoped to this exact address is already an explicit choice. */
export async function configuredKind(domain: string, legacyOnly = false): Promise<HostKind | null> {
  const rows = await readStore();
  const saved = rows !== "unsafe" && rows.find(row => row.domain === domain && (!legacyOnly || !row.origin));
  if (saved) return saved.kind;
  if (fromEnv("github", domain, process.env)) return "github";
  if (fromEnv("gitlab", domain, process.env)) return "gitlab";
  if (fromEnv("gitboy", domain, process.env)) return "gitboy";
  if (Object.hasOwn(await logins(ghFile()), domain)) return "github";
  if (Object.hasOwn(await logins(glabFile(), true), domain)) return "gitlab";
  return null;
}
