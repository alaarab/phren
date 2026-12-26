import { lstat, mkdir, readFile, realpath, rmdir, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import { tryFileLock } from "../governance/locks.js";
import { claudeConfigDir, codexHome, copilotHome, homeDir } from "../home-paths.js";
import { logger } from "../logger.js";
import { atomic } from "./protocol.js";

/**
 * Marking a folder the Hook chose as trusted, so a Claude, Codex or Copilot launched
 * there starts without its folder-trust screen. Claude's default on that
 * screen is "No, exit", so a dispatched worker would otherwise sit there
 * until the owner answers it (the brief is never sent; see dispatch.ts).
 *
 * The Hook uses this for folders it picks or creates, and for a folder the
 * owner explicitly selects for Claude or Codex. Trust is scoped to the launch
 * directory and excludes the home directory and filesystem roots. A briefed
 * Claude launch also trusts the Hook's briefs folder, which Claude is given
 * with `--add-dir` and asks about the same way (server-launch.ts):
 *
 * - Claude: `projects[<dir>].hasTrustDialogAccepted = true` in its global
 *   config (`$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`; a
 *   legacy `<config dir>/.config.json` wins when it exists). Claude checks
 *   that key for the working folder and each parent up to its git root.
 * - Codex: `[projects."<dir>"]` `trust_level = "trusted"` in
 *   `$CODEX_HOME/config.toml`, the table Codex itself writes on "Yes".
 * - Copilot: the folder added to `trustedFolders` in
 *   `$COPILOT_HOME/settings.json` (else `~/.copilot/settings.json`), the list
 *   its "Yes, and remember this folder" answer keeps.
 *
 * Claude and Codex were checked against Claude Code 2.1.280 and codex-cli
 * 0.155.1, Copilot against Copilot CLI 1.0.89.
 * `PHREN_PRETRUST=off` turns all of it off.
 */

export type TrustHarness = "claude" | "codex" | "copilot";
export type TrustResult = "trusted" | "already" | "skipped";

export function pretrustEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(off|0|false|no)$/i.test(env.PHREN_PRETRUST?.trim() ?? "");
}

/** Claude Code's global config file, resolved the way Claude resolves it. */
export async function claudeGlobalConfigFile(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const legacy = path.join(claudeConfigDir(env), ".config.json");
  if (await stat(legacy).then(info => info.isFile(), () => false)) return legacy;
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  return path.join(configured ? path.resolve(configured) : homeDir(env), ".claude.json");
}

/**
 * The `projects` key Claude reads for `dir`: the normalized path, with
 * forward slashes on Windows (`C:/Users/me/repo`). Claude 2.1.280 builds
 * every lookup and write key this way (`normalize`, then
 * `replaceAll("\\", "/")` when the platform is Windows) and looks the key up
 * exactly, so a backslash key is never read there.
 */
export function claudeProjectKey(dir: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? path.win32.normalize(dir).replaceAll("\\", "/") : path.posix.normalize(dir);
}

/** Claude takes `<file>.lock` (a proper-lockfile directory) around each config write; so does this. */
const LOCK_WAIT_MS = 3_000, LOCK_STALE_MS = 10_000;

async function sameLock(lock: string, held: Stats): Promise<boolean> {
  const current = await lstat(lock).catch(() => undefined);
  return !!current && current.dev === held.dev && current.ino === held.ino
    && current.birthtimeMs === held.birthtimeMs && current.mtimeMs === held.mtimeMs;
}

async function acquireClaudeLock(lock: string, deadline: number): Promise<Stats> {
  for (; Date.now() < deadline;) {
    try { await mkdir(lock); return await lstat(lock); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const held = await lstat(lock).catch(() => undefined);
      // A lock nobody refreshed for LOCK_STALE_MS belongs to a process that
      // died holding it; proper-lockfile takes it over the same way.
      if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS && await sameLock(lock, held)) {
        await rmdir(lock).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
        continue;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  throw new Error(`${path.basename(lock)} is held by another process`);
}

async function withClaudeLock<T>(file: string, work: (owns: () => Promise<boolean>) => Promise<T>): Promise<T> {
  const lock = `${file}.lock`, deadline = Date.now() + LOCK_WAIT_MS;
  // Serialize Phren writers before inspecting Claude's lock, including
  // stale takeover. Both locks share the same wait budget.
  for (; Date.now() < deadline;) {
    const release = tryFileLock(`${file}.phren`);
    if (!release) { await new Promise(resolve => setTimeout(resolve, 50)); continue; }
    try {
      const held = await acquireClaudeLock(lock, deadline);
      const owns = () => sameLock(lock, held);
      try { return await work(owns); } finally {
        if (await owns()) await rmdir(lock).catch(() => undefined);
      }
    } finally { release(); }
  }
  throw new Error(`${path.basename(lock)} is held by another process`);
}

/**
 * Sets `projects[dir].hasTrustDialogAccepted` and nothing else. Claude
 * rewrites this file all the time, so the write happens under Claude's own
 * lock, from a fresh read, and is retried when the file changed between the
 * read and the rename. A missing or unparsable file is left alone: that is
 * a Claude that has not finished its own first run, which needs the owner.
 */
export async function ensureClaudeFolderTrusted(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<TrustResult> {
  const configured = await claudeGlobalConfigFile(env);
  // Write through a symlinked config to its target, never over the link.
  const file = await realpath(configured).catch(() => configured);
  const key = claudeProjectKey(dir);
  return withClaudeLock(file, async owns => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await stat(file).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (!before) return "skipped";
      const text = await readFile(file, "utf8");
      const config: unknown = JSON.parse(text);
      if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`${path.basename(file)} is not a JSON object`);
      const record = config as Record<string, unknown>;
      const projects = record.projects && typeof record.projects === "object" && !Array.isArray(record.projects)
        ? record.projects as Record<string, unknown> : {};
      const current = projects[key];
      const entry = current && typeof current === "object" && !Array.isArray(current) ? current as Record<string, unknown> : {};
      if (entry.hasTrustDialogAccepted === true) return "already";
      const next = { ...record, projects: { ...projects, [key]: { ...entry, hasTrustDialogAccepted: true } } };
      const now = await stat(file);
      if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) continue;
      if (!await owns()) throw new Error("Claude's config lock changed.");
      await atomic(file, JSON.stringify(next, null, 2), before.mode & 0o777);
      return "trusted";
    }
    throw new Error(`${path.basename(file)} kept changing while it was being updated`);
  });
}

function tomlQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** The config text with `[projects."<dir>"]` trusted, or undefined when it already is. */
export function codexTrustedText(text: string, dir: string): string | undefined {
  const header = `[projects.${tomlQuote(dir)}]`;
  const trustLine = 'trust_level = "trusted"';
  const at = text.indexOf(header);
  if (at < 0) {
    const separator = text && !text.endsWith("\n") ? "\n\n" : text ? "\n" : "";
    return text + `${separator}${header}\n${trustLine}\n`;
  }
  const bodyStart = at + header.length;
  const rest = text.slice(bodyStart);
  const nextTable = rest.search(/^\s*\[/m);
  const section = nextTable >= 0 ? rest.slice(0, nextTable) : rest;
  if (/^[ \t]*trust_level\s*=\s*"trusted"/m.test(section)) return undefined;
  const existing = /^[ \t]*trust_level\s*=.*$/m.exec(section);
  if (existing) {
    const replaced = section.replace(existing[0], existing[0].match(/^[ \t]*/)![0] + trustLine);
    return text.slice(0, bodyStart) + replaced + rest.slice(section.length);
  }
  const startsWithNewline = section.startsWith("\n") || section.startsWith("\r\n");
  // The table exists without the key: it goes on its own line under the header.
  return text.slice(0, bodyStart) + "\n" + trustLine + (startsWithNewline ? section : "\n" + section) + rest.slice(section.length);
}

/**
 * Adds or flips the one `trust_level` line for `dir` in Codex's
 * `config.toml`, appending the table when it is absent. The rest of the
 * file is kept byte for byte. An unreadable config is left untouched.
 */
export async function ensureCodexDirTrusted(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<TrustResult> {
  const directory = codexHome(env);
  const configured = path.join(directory, "config.toml");
  const file = await realpath(configured).catch(() => configured);
  for (let attempt = 0; attempt < 3; attempt++) {
    let text = "";
    try { text = await readFile(file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const next = codexTrustedText(text, dir);
    if (next === undefined) return "already";
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const metadata = await lstat(file).catch(() => undefined);
    // Codex may have rewritten the file meanwhile; start over from its text.
    if (await readFile(file, "utf8").catch(() => "") !== text) continue;
    await atomic(file, next, metadata ? metadata.mode & 0o777 : 0o600);
    return "trusted";
  }
  throw new Error("config.toml kept changing while it was being updated");
}

/**
 * Adds `dir` to `trustedFolders` in Copilot's `settings.json`, creating the
 * file when Copilot has none yet. Other settings are kept; a file that is not
 * a JSON object is left alone (the launch then meets the trust screen).
 */
export async function ensureCopilotFolderTrusted(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<TrustResult> {
  const directory = copilotHome(env);
  const configured = path.join(directory, "settings.json");
  const file = await realpath(configured).catch(() => configured);
  for (let attempt = 0; attempt < 3; attempt++) {
    let text = "";
    try { text = await readFile(file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const settings: unknown = text.trim() ? JSON.parse(text) : {};
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("settings.json is not a JSON object");
    const record = settings as Record<string, unknown>;
    if (record.trustedFolders !== undefined && !Array.isArray(record.trustedFolders)) throw new Error("trustedFolders in settings.json is not a list");
    const trusted = (record.trustedFolders ?? []) as unknown[];
    if (trusted.includes(dir)) return "already";
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const metadata = await lstat(file).catch(() => undefined);
    // Copilot may have rewritten the file meanwhile; start over from its text.
    if (await readFile(file, "utf8").catch(() => "") !== text) continue;
    await atomic(file, JSON.stringify({ ...record, trustedFolders: [...trusted, dir] }, null, 2) + "\n", metadata ? metadata.mode & 0o777 : 0o600);
    return "trusted";
  }
  throw new Error("settings.json kept changing while it was being updated");
}

/**
 * Trusts `dir` for `harness` before a launch, when the harness has a trust
 * screen and pre-trust is on. Never throws: a failure is logged and the
 * launch goes on to meet the screen, which dispatch then reports.
 */
export async function pretrustFolder(harness: string, dir: string, why: string, env: NodeJS.ProcessEnv = process.env): Promise<TrustResult> {
  if (harness !== "claude" && harness !== "codex" && harness !== "copilot") return "skipped";
  if (!pretrustEnabled(env)) return "skipped";
  if (!path.isAbsolute(dir)) return "skipped";
  const name = harness === "claude" ? "Claude" : harness === "codex" ? "Codex" : "Copilot";
  // The same folder by the path the Hook was given and by its real path: the
  // harness keys trust by whichever one its working directory reports.
  const real = await realpath(dir).catch(() => undefined);
  if (!real || !(await stat(real).then(info => info.isDirectory(), () => false))) return "skipped";
  if (real === path.parse(real).root || real === await realpath(homeDir(env)).catch(() => undefined)) return "skipped";
  let outcome: TrustResult = "already";
  for (const folder of [...new Set([dir, real])]) {
    try {
      const result = harness === "claude" ? await ensureClaudeFolderTrusted(folder, env)
        : harness === "codex" ? await ensureCodexDirTrusted(folder, env) : await ensureCopilotFolderTrusted(folder, env);
      if (result === "trusted") logger.info("launch", `Marked ${folder} trusted for ${name} (${why}).`);
      else if (result === "already") logger.debug("launch", `${folder} is already trusted for ${name} (${why}).`);
      else if (result === "skipped") logger.warn("launch", `Did not mark ${folder} trusted for ${name}: its config file does not exist yet.`);
      if (result === "trusted" || (result === "skipped" && outcome === "already")) outcome = result;
    } catch (error) {
      logger.warn("launch", `Could not mark ${folder} trusted for ${name} (${why}): ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      if (outcome === "already") outcome = "skipped";
    }
  }
  return outcome;
}
