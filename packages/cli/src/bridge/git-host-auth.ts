import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { load } from "js-yaml";
import { tryFileLock } from "../governance/locks.js";
import { homeDir } from "../home-paths.js";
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
export interface Credential extends HostToken { kind: HostKind; domain: string; origin: string; id: string }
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

// Keep the original hosts map readable and take it over in place on the next
// mutation. Other accounts never overwrite a legacy entry for another user.
async function readStore(file = gitHostsFile()): Promise<Saved[] | "unsafe"> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || (process.platform !== "win32" && ((info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())))) return "unsafe";
    const parsed = JSON.parse(await readFile(file, "utf8")) as { hosts: Record<string, StoredHost>; others?: Saved[] };
    const rows = [...Object.entries(parsed.hosts).map(([domain, entry]) => ({ ...entry, domain })), ...(parsed.others ?? [])];
    for (const row of rows) {
      row.domain = normalDomain(row.domain);
      if (row.origin && new URL(row.origin).origin !== row.origin) return "unsafe";
      if (row.user && typeof row.user === "string") row.user = row.user.replaceAll(row.token, "[redacted]");
      if (!clean(row.token) || !["github", "gitlab", "gitboy"].includes(row.kind)) return "unsafe";
    }
    return rows;
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : "unsafe"; }
}

let writing = Promise.resolve();
function update(file: string, change: (rows: Saved[]) => Saved[]) {
  const task = writing.then(async () => {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const release = tryFileLock(file);
    if (!release) throw new BridgeError(409, "Accounts are being updated. Try again.");
    try { await save(); } finally { release(); }
  });
  writing = task.catch(() => {});
  return task;

  async function save() {
    const previous = await readStore(file);
    if (previous === "unsafe") throw new BridgeError(409, "Check git-hosts.json and its permissions.");
    const hosts: Record<string, StoredHost> = Object.create(null);
    const others: Saved[] = [];
    for (const row of change(previous)) {
      const { domain, ...entry } = row;
      if (hosts[domain]) others.push(row);
      else hosts[domain] = entry;
    }
    await atomic(file, JSON.stringify({ hosts, others }, null, 2) + "\n", 0o600);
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
    const same = (row: Saved) => row.domain === domain && row.kind === kind
      && (row.origin ?? "https://" + domain) === (origin ?? "https://" + domain)
      && (row.token === entry.token || (user && row.user === user && !!agent === !!row.agent));
    const index = rows.findIndex(same);
    if (index < 0) rows.push(entry);
    else rows[index] = entry;
    return rows;
  });
  invalidatePullsForDomain(domain);
  return credential(entry, "file");
}

export async function removeSaved(account: Credential) {
  await update(gitHostsFile(), rows => rows.filter(row => credential(row, "file").id !== account.id));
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

export interface TokenLookup { includeDisconnected?: boolean; env?: NodeJS.ProcessEnv; file?: string; cli?: boolean; origin?: string }

export async function credentials(kind: HostKind, domain: string, options: TokenLookup = {}): Promise<Credential[]> {
  domain = normalDomain(domain);
  const origin = options.origin ?? "https://" + domain;
  const env = options.env ?? process.env;
  const rows: Credential[] = [];
  const token = fromEnv(kind, new URL(origin).host, env);
  if (token) rows.push(credential({ domain, kind, token, origin }, "environment"));
  const stored = await readStore(options.file);
  if (stored !== "unsafe") for (const row of stored) {
    if (row.domain === domain && row.kind === kind && (row.origin ?? "https://" + domain) === origin) rows.push(credential(row, "file"));
  }
  if (options.cli !== false && origin === "https://" + domain) {
    if (kind === "github") {
      const login = (await logins(ghFile()))[domain];
      const users = new Set([login?.user, ...Object.keys(login?.users ?? {})]);
      for (const user of users) {
        if (!user || !/^[a-z0-9_.-]+$/i.test(user)) continue;
        const token = clean(login?.users?.[user]?.oauth_token) ?? (user === login?.user ? clean(login.oauth_token) : undefined) ?? await cliToken(kind, domain, user);
        if (token) rows.push(credential({ kind, domain, token, user }, "cli"));
      }
    } else if (kind === "gitlab") {
      const token = await cliToken(kind, domain);
      if (token) rows.push(credential({ kind, domain, token }, "cli"));
    }
  }
  const unique = rows.filter((row, i) => rows.findIndex(other => other.token === row.token) === i);
  if (options.includeDisconnected) return unique;
  const active = await Promise.all(unique.map(async row => row.source === "file" ||
    !await lstat(disabledFile(row)).catch(() => null)));
  return unique.filter((_, index) => active[index]);
}

export async function allCredentials(includeDisconnected = false) {
  const saved = await readStore();
  if (saved === "unsafe") throw new BridgeError(409, "Check git-hosts.json and its permissions.");
  const result = saved.map(row => credential(row, "file"));
  for (const kind of ["github", "gitlab", "gitboy"] as const) {
    const domains = new Set([envHost(kind, process.env), ...Object.keys(kind === "github" ? await logins(ghFile()) : kind === "gitlab" ? await logins(glabFile(), true) : {})]);
    if (kind === "github" && process.env.GH_HOST) domains.add(process.env.GH_HOST.toLowerCase());
    for (const domain of domains) {
      if (!domain) continue;
      try { address(domain); } catch { continue; }
      for (const row of await credentials(kind, domain, { includeDisconnected })) if (!result.some(item => item.id === row.id)) result.push(row);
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
    hash.update(JSON.stringify([fromEnv(host.kind, host.apiHost ?? domain, process.env),
      store === "unsafe" ? store : store.filter(row => row.domain === domain),
      host.kind === "gitlab" ? await cliToken("gitlab", domain) : null]));
  }
  return hash.digest("hex");
}

/** A login scoped to this exact address is already an explicit choice. */
export async function configuredKind(domain: string): Promise<HostKind | null> {
  const rows = await readStore();
  const saved = rows !== "unsafe" && rows.find(row => row.domain === domain);
  if (saved) return saved.kind;
  if (fromEnv("github", domain, process.env)) return "github";
  if (fromEnv("gitlab", domain, process.env)) return "gitlab";
  if (fromEnv("gitboy", domain, process.env)) return "gitboy";
  if (Object.hasOwn(await logins(ghFile()), domain)) return "github";
  if (Object.hasOwn(await logins(glabFile(), true), domain)) return "gitlab";
  return null;
}
