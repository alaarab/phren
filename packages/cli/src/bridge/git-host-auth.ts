import { createHash } from "node:crypto";
import { homeDir } from "../home-paths.js";
import type { GitHost } from "./git-hosts.js";
import { invalidatePullsForDomain } from "./git.js";
import { mkdir, readFile, stat } from "node:fs/promises";
import { load } from "js-yaml";
import path from "node:path";
import { execProbe as exec } from "./probe-processes.js";
import { atomic, bridgeRoot } from "./protocol.js";


/** Tokens for the git hosts the Hook reads over HTTP (GitLab, gitboy). GitHub
 * goes through gh, which keeps its own sign-in.
 *
 * A token comes from, in order: the host's own environment variable, the
 * Hook's git-hosts.json (machine config like elevenlabs.json: mode 600, never
 * in the synced store), then the host's CLI where it has one (glab). The Hook
 * runs as a service that doesn't see shell env, so the file is the durable
 * source, written by `phren bridge git-host set` or the desktop's Connect. */

export type TokenHostKind = "gitlab" | "gitboy";
export type TokenSource = "environment" | "file" | "cli";

export interface HostToken { token: string; source: TokenSource; user?: string; agent?: true }

export function gitHostsFile(): string {
  return path.join(bridgeRoot(), "git-hosts.json");
}

interface StoredHost { kind: TokenHostKind; token: string; user?: string; savedAt?: string; agent?: true }
type StoredFile = { hosts: Record<string, StoredHost> };

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.$/, "");
}

/** The stored tokens. A file other users can read is ignored, as apns.json is. */
async function readStore(file = gitHostsFile()): Promise<StoredFile | "unsafe" | null> {
  let info;
  try { info = await stat(file); } catch { return null; }
  if (!info.isFile()) return null;
  if (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid()))) return "unsafe";
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as { hosts?: unknown };
    const hosts: Record<string, StoredHost> = {};
    if (parsed.hosts && typeof parsed.hosts === "object") {
      for (const [domain, raw] of Object.entries(parsed.hosts as Record<string, unknown>)) {
        const entry = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
        const token = clean(entry.token);
        const kind = entry.kind === "gitlab" || entry.kind === "gitboy" ? entry.kind : null;
        if (token && kind) hosts[normalDomain(domain)] = { kind, token, ...(clean(entry.user) ? { user: clean(entry.user) } : {}), ...(clean(entry.savedAt) ? { savedAt: clean(entry.savedAt) } : {}), ...(entry.agent === true ? { agent: true as const } : {}) };
      }
    }
    return { hosts };
  } catch { return null; }
}

/** Store (or, with an empty token, forget) one domain's token. */
export async function writeHostToken(domain: string, kind: TokenHostKind, token: string, user?: string, file = gitHostsFile(), agent?: boolean): Promise<void> {
  const key = normalDomain(domain);
  if (!key || /[\s/]/.test(key)) throw new Error("That is not a host name.");
  const current = await readStore(file);
  const hosts = current && current !== "unsafe" ? { ...current.hosts } : {};
  const value = clean(token);
  if (value) hosts[key] = { kind, token: value, ...(user ? { user } : {}), savedAt: new Date().toISOString(), ...(agent ? { agent: true as const } : {}) };
  else delete hosts[key];
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await atomic(file, JSON.stringify({ hosts }, null, 2) + "\n", 0o600);
  invalidatePullsForDomain(key);
}

/** The environment variables each host's own tools read. GITLAB_TOKEN is
 * glab's; it applies to gitlab.com, or to the domain GITLAB_HOST names.
 * GITBOY_TOKEN applies only to the domain GITBOY_HOST names. */
function fromEnv(kind: TokenHostKind, domain: string, env: NodeJS.ProcessEnv): string | undefined {
  if (kind === "gitlab") {
    const named = clean(env.GITLAB_HOST)?.replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
    if (domain === "gitlab.com" ? !named || named === "gitlab.com" : named === domain) return clean(env.GITLAB_TOKEN) ?? clean(env.GL_TOKEN);
    return undefined;
  }
  // gitboy runs on any domain, so its token goes only to the one GITBOY_HOST names.
  const named = clean(env.GITBOY_HOST)?.replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
  return named && named === domain ? clean(env.GITBOY_TOKEN) : undefined;
}

/** Where glab keeps its config: GLAB_CONFIG_DIR alone when set, else its old folder, the system's config folder, and the one for all users. */
function glabConfigFiles(): string[] {
  const { GLAB_CONFIG_DIR, XDG_CONFIG_HOME, XDG_CONFIG_DIRS, LOCALAPPDATA } = process.env, home = homeDir();
  if (GLAB_CONFIG_DIR) return [path.join(GLAB_CONFIG_DIR, "config.yml")];
  return [path.join(home, ".config"), XDG_CONFIG_HOME, process.platform === "darwin" ? path.join(home, "Library", "Application Support") : undefined,
    process.platform === "win32" ? LOCALAPPDATA : undefined, ...(XDG_CONFIG_DIRS || "/etc/xdg").split(path.delimiter)]
    .flatMap(dir => dir ? [path.join(dir, "glab-cli", "config.yml")] : []);
}

/** Whether glab's own config names this host. */
async function glabKnows(domain: string): Promise<boolean> {
  for (const file of glabConfigFiles()) {
    try {
      const { hosts } = (load(await readFile(file, "utf8")) ?? {}) as { hosts?: unknown };
      if (hosts && typeof hosts === "object" && Object.keys(hosts).some(host => normalDomain(host) === domain)) return true;
    } catch { /* missing or unreadable: glab has no sign-in there */ }
  }
  return false;
}

/** glab's stored token for a domain, when glab is installed and signed in to it.
 * What the environment holds is `fromEnv`'s to read. */
async function fromCli(kind: TokenHostKind, domain: string): Promise<string | undefined> {
  if (kind !== "gitlab" || !await glabKnows(domain)) return undefined;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/TOKEN|^GLAB_ENABLE_CI_AUTOLOGIN$/i.test(name)));
  try {
    const { stdout } = await exec("glab", ["config", "get", "token", "--host", domain], { timeout: 5_000, env: { ...env, NO_COLOR: "1", GLAB_NO_PROMPT: "1" } });
    return clean(stdout);
  } catch { return undefined; }
}

export interface TokenLookup { env?: NodeJS.ProcessEnv; file?: string; cli?: boolean }

export async function resolveHostToken(kind: TokenHostKind, domain: string, options: TokenLookup = {}): Promise<HostToken | undefined> {
  const key = normalDomain(domain);
  const env = fromEnv(kind, key, options.env ?? process.env);
  if (env) return { token: env, source: "environment" };
  const store = await readStore(options.file);
  const stored = store && store !== "unsafe" ? store.hosts[key] : undefined;
  if (stored && stored.kind === kind) return { token: stored.token, source: "file", ...(stored.user ? { user: stored.user } : {}), ...(stored.agent ? { agent: true as const } : {}) };
  if (options.cli !== false) {
    const cli = await fromCli(kind, key);
    if (cli) return { token: cli, source: "cli" };
  }
  return undefined;
}

/**
 * The gitboy agent token for a domain: only a token `phren bridge git-host set`
 * marked `agent: true` and that carries the `gba_` prefix. Keyed dispatches
 * use this and nothing else.
 */
export async function resolveAgentToken(domain: string, file = gitHostsFile()): Promise<HostToken | undefined> {
  const key = normalDomain(domain);
  const store = await readStore(file);
  const stored = store && store !== "unsafe" ? store.hosts[key] : undefined;
  if (!stored || stored.kind !== "gitboy" || stored.agent !== true || !stored.token.startsWith("gba_")) return undefined;
  return { token: stored.token, source: "file", agent: true, ...(stored.user ? { user: stored.user } : {}) };
}

/** Each stored domain with its kind and who it signs in as. Never a token. */
export async function listHostTokens(file = gitHostsFile()): Promise<{ domain: string; kind: TokenHostKind; user?: string; savedAt?: string; agent?: true }[] | "unsafe"> {
  const store = await readStore(file);
  if (store === "unsafe") return "unsafe";
  return Object.entries(store?.hosts ?? {}).map(([domain, { kind, user, savedAt, agent }]) => ({ domain, kind, ...(user ? { user } : {}), ...(savedAt ? { savedAt } : {}), ...(agent ? { agent: true as const } : {}) }));
}

/** Credential fingerprint only: raw credentials never enter lookup keys.
 * gh logout/switch-user rewrites hosts.yml even when its token is in a keychain. */
/** The lines of gh's hosts.yml under one host key (its user, protocol and any plain token). */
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

export async function hostCredentialIdentity(host: GitHost): Promise<string> {
  let state: unknown = null;
  if (host.kind === "github") {
    const dir = process.env.GH_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(homeDir(), ".config"), "gh");
    // Only this host's block of gh's hosts.yml: signing into another host must not change it.
    const hosts = await readFile(path.join(dir, "hosts.yml"), "utf8").catch(() => "");
    state = [
      process.env.GH_TOKEN, process.env.GITHUB_TOKEN,
      process.env.GH_ENTERPRISE_TOKEN, process.env.GITHUB_ENTERPRISE_TOKEN,
      ghHostBlock(hosts, host.domain ?? "github.com"),
    ];
  } else if (host.kind && host.domain) {
    const store = await readStore();
    state = [await resolveHostToken(host.kind, host.domain),
      store && store !== "unsafe" ? store.hosts[normalDomain(host.domain)] : store];
  }
  return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}
