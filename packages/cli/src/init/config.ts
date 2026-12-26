import { isPhrenCommand, isPhrenMcpServer, lifecycleName } from "./managed-config.js";
/**
 * Provider-specific MCP configuration backends.
 * Handles IDE/tool config files for Claude, VS Code, Cursor, Copilot CLI, and Codex.
 */
import * as fs from "fs";
import * as path from "path";
import { buildLifecycleCommands, commandExists, phrenPackageSpec, readCustomHooks } from "../hooks.js";
import {
  isRecord,
  hookConfigPath,
  homePath,
  readRootManifest,
  atomicWriteText,
} from "../shared.js";
import { isFeatureEnabled, errorMessage } from "../utils.js";
import {
  probeVsCodeConfig,
  resolveCodexMcpConfig,
  resolveCopilotMcpConfig,
  resolveCursorMcpConfig,
} from "../provider-adapters.js";

import { getMcpEnabledPreference, getHooksEnabledPreference, readInstallPreferences, updateInstallPreferences } from "./preferences.js";
import { resolveEntryScript, log } from "./shared.js";
import { resolveManagementCapabilities } from "./management-preset.js";

export type McpConfigStatus = "installed" | "already_configured" | "disabled" | "already_disabled";
export type McpRootKey = "mcpServers" | "servers";
export type ToolStatus = McpConfigStatus | "no_settings" | "no_vscode" | "no_cursor" | "no_copilot" | "no_codex";

export interface HookEntry {
  matcher?: string;
  hooks?: Array<{ type?: string; command?: string; timeout?: number }>;
}

export type HookEventName = "UserPromptSubmit" | "Stop" | "SessionStart" | "PostToolUse";
export type HookMap = Partial<Record<HookEventName, HookEntry[]>> & Record<string, unknown>;
type JsonObject = Record<string, unknown> & {
  hooks?: HookMap;
  mcpServers?: Record<string, unknown>;
  servers?: Record<string, unknown>;
};

function getObjectProp(value: JsonObject, key: string): JsonObject | undefined {
  const candidate = value[key];
  return isRecord(candidate) ? candidate : undefined;
}

export function patchJsonFile(filePath: string, patch: (data: JsonObject) => void) {
  let data: JsonObject = {};
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) {
    console.warn(`Kept non-file configuration: ${filePath}`);
    return;
  }
  if (stat) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      if (!isRecord(parsed)) throw new Error("top-level JSON value must be an object");
      data = parsed;
    } catch (err) {
      throw new Error(`Malformed JSON in ${filePath}: ${errorMessage(err)}`);
    }
  } else {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }
  const before = JSON.stringify(data);
  patch(data);
  if (JSON.stringify(data) === before) return;
  atomicWriteText(filePath, JSON.stringify(data, null, 2) + "\n", { mode: stat ? stat.mode & 0o777 : undefined });
}

/**
 * True when the running copy of phren lives in npm's npx cache. That cache is
 * npm's to evict, so a path into it is not something to write into anyone's
 * settings: it works until the day it silently does not.
 */
export function isEphemeralInstall(entryScript: string): boolean {
  return /[\\/]_npx[\\/]/.test(entryScript);
}

export interface McpServerConfig { command: string; args: string[] }

/**
 * How Claude (and the other MCP hosts) should start the phren server.
 *
 * A real install points straight at its own `dist/index.js`. An `npx` install
 * does not: the file it would name sits in the npx cache, and the day npm
 * evicts it the MCP server stops starting with no error anyone sees — which
 * is exactly how `npx @phren/cli init` ends up "not working" a week later.
 * That case goes through the CLI wrapper init writes to `~/.local/bin`, which
 * knows how to find or fetch phren. Wrapper-free presets use npx. Windows has
 * no shell wrapper to lean on, so it runs npm's npx entrypoint through Node.
 */
export function buildMcpServerConfig(
  phrenPath: string,
  opts: { entryScript?: string; platform?: NodeJS.Platform; wrapperPath?: string; npmExecPath?: string; installWrappers?: boolean } = {},
): McpServerConfig {
  const entryScript = opts.entryScript ?? resolveEntryScript();
  const platform = opts.platform ?? process.platform;
  if (entryScript && !isEphemeralInstall(entryScript) && fs.existsSync(entryScript)) {
    return { command: "node", args: [entryScript, phrenPath] };
  }
  if (platform !== "win32" && (opts.installWrappers ?? resolveManagementCapabilities(phrenPath).installWrappers)) {
    return { command: opts.wrapperPath ?? homePath(".local", "bin", "phren"), args: [phrenPath] };
  }
  if (platform !== "win32") return { command: "npx", args: ["-y", phrenPackageSpec(), phrenPath] };
  // npm sets npm_execpath while running npx. Prefer its sibling entrypoint
  // over the copy bundled with Node when npm was upgraded separately.
  const npm = opts.npmExecPath ?? process.env.npm_execpath;
  const sibling = npm && path.join(path.dirname(npm), "npx-cli.js");
  const npx = sibling && !isEphemeralInstall(sibling) && fs.existsSync(sibling) ? sibling
    : path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js");
  return { command: process.execPath, args: [npx, "-y", phrenPackageSpec(), phrenPath] };
}

function upsertMcpServer(
  data: JsonObject,
  mcpEnabled: boolean,
  preferredRoot: McpRootKey,
  phrenPath: string,
  installWrappers?: boolean,
): McpConfigStatus {
  const knownRoots = ["mcpServers", "servers"] as const;
  const hadMcp = knownRoots.some(key => isPhrenMcpServer(getObjectProp(data, key)?.phren, phrenPath));
  if (mcpEnabled) {
    const root = data[preferredRoot];
    if (root !== undefined && (!isRecord(root) || ("phren" in root && !isPhrenMcpServer(root.phren, phrenPath)))) {
      console.warn(`Kept personal ${preferredRoot}.phren configuration.`);
      return "already_configured";
    }
    let preferredRootValue = getObjectProp(data, preferredRoot);
    if (!preferredRootValue) {
      preferredRootValue = {};
      data[preferredRoot] = preferredRootValue;
    }
    preferredRootValue.phren = buildMcpServerConfig(phrenPath, { installWrappers });
    return hadMcp ? "already_configured" : "installed";
  }

  for (const key of knownRoots) {
    const root = getObjectProp(data, key);
    if (root && isPhrenMcpServer(root.phren, phrenPath)) delete root.phren;
  }
  return hadMcp ? "disabled" : "already_disabled";
}

function configureMcpAtPath(
  filePath: string,
  mcpEnabled: boolean,
  preferredRoot: McpRootKey,
  phrenPath: string
): McpConfigStatus {
  if (!mcpEnabled && !fs.existsSync(filePath)) return "already_disabled";
  let status: McpConfigStatus = "already_disabled";
  patchJsonFile(filePath, (data) => {
    status = upsertMcpServer(data, mcpEnabled, preferredRoot, phrenPath);
  });
  return status;
}

// Preserve the original bytes outside this table. A line starting with '['
// inside a multiline string or an array is data, even if it looks like a header.
function phrenTomlSection(text: string): { start: number; end: number } | null {
  let start = -1;
  let end = 0;
  let offset = 0;
  let depth = 0;
  let quote = "";
  for (const line of text.split("\n")) {
    if (!quote && depth === 0 && /^\s*\[/.test(line)) {
      if (start >= 0) return { start, end };
      if (/^\s*\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:phren|"phren"|'phren')\s*\]\s*(?:#.*)?$/.test(line.trimEnd())) {
        start = offset;
      }
    } else {
      for (let i = 0; i < line.length; i++) {
        const char = line[i];
        if (quote) {
          if (char === "\\" && quote[0] === '"') i++;
          else if (line.startsWith(quote, i)) {
            i += quote.length - 1;
            // Up to two trailing quotes can be part of a multiline value.
            if (quote.length === 3) {
              for (let n = 0; n < 2 && line[i + 1] === quote[0]; n++) i++;
            }
            quote = "";
          }
        } else if (char === "#") break;
        else if (char === '"' || char === "'") {
          quote = line.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
          i += quote.length - 1;
        } else if (char === "[") depth++;
        else if (char === "]") depth--;
      }
    }
    offset += line.length + 1;
    if (start >= 0 && !/^\s*(?:#|$)/.test(line)) end = Math.min(offset, text.length);
  }
  if (depth || quote) throw new Error("Incomplete Codex TOML. Left unchanged.");
  return start < 0 ? null : { start, end };
}

// The generated TOML uses JSON-compatible strings and a single-line array.
// Do not infer ownership from a table name, or from text inside a string.
function generatedTomlServer(section: string): boolean {
  const server: Record<string, unknown> = {};
  for (const line of section.split("\n").slice(1)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    const field = /^\s*(command|args|startup_timeout_sec)\s*=\s*(.+)$/.exec(line.trimEnd());
    if (!field || field[1] in server) return false;
    try { server[field[1]] = JSON.parse(field[2]); } catch { return false; }
  }
  if ("startup_timeout_sec" in server && server.startup_timeout_sec !== 30) return false;
  delete server.startup_timeout_sec;
  return isPhrenMcpServer(server);
}

/**
 * Read/write a TOML config file to upsert or remove [mcp_servers.phren].
 * Lightweight: preserves all other content, only touches the phren section.
 */
function patchTomlMcpServer(
  filePath: string,
  mcpEnabled: boolean,
  phrenPath: string
): McpConfigStatus {
  let content = "";
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) {
    console.warn(`Kept non-file configuration: ${filePath}`);
    return "already_disabled";
  }
  const existed = Boolean(stat);
  if (existed) {
    content = fs.readFileSync(filePath, "utf8");
  } else if (!mcpEnabled) {
    return "already_disabled";
  }

  const cfg = buildMcpServerConfig(phrenPath);
  const escToml = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const argsToml = "[" + cfg.args.map((a: string) => `"${escToml(a)}"`).join(", ") + "]";
  const newSection = `[mcp_servers.phren]\ncommand = "${escToml(cfg.command)}"\nargs = ${argsToml}\nstartup_timeout_sec = 30`;

  const section = phrenTomlSection(content);
  if (section) {
    if (!generatedTomlServer(content.slice(section.start, section.end))) {
      console.warn(`Kept personal MCP server in ${filePath}`);
      return mcpEnabled ? "already_configured" : "already_disabled";
    }
    const replacement = mcpEnabled ? newSection + "\n" : "";
    const suffix = content.slice(section.end);
    let prefix = content.slice(0, section.start);
    if (!mcpEnabled && suffix.startsWith("\n") && prefix.endsWith("\n\n")) prefix = prefix.slice(0, -1);
    const next = prefix + replacement + suffix;
    if (next !== content) atomicWriteText(filePath, next, { mode: stat ? stat.mode & 0o777 : undefined });
    return mcpEnabled ? "already_configured" : "disabled";
  }

  if (mcpEnabled) {
    if (!existed) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    }
    const sep = content.length > 0 && !content.endsWith("\n\n") ? (content.endsWith("\n") ? "\n" : "\n\n") : "";
    content += sep + newSection + "\n";
    atomicWriteText(filePath, content, { mode: stat ? stat.mode & 0o777 : undefined });
    return "installed";
  }

  return "already_disabled";
}

export function removeTomlMcpServer(filePath: string): boolean {
  return patchTomlMcpServer(filePath, false, "") === "disabled";
}

export function removeMcpServerAtPath(filePath: string, phrenPath?: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  let removed = false;
  patchJsonFile(filePath, (data) => {
    for (const key of ["mcpServers", "servers"] as const) {
      const root = data[key];
      if (isRecord(root) && isPhrenMcpServer(root.phren, phrenPath)) {
        delete root.phren;
        removed = true;
      }
    }
  });
  return removed;
}

export { isPhrenCommand } from "./managed-config.js";

export function removeClaudeLifecycleHooks(map: HookMap): void {
  for (const event of Object.keys(lifecycleName) as HookEventName[]) {
    const entries = map[event];
    if (!Array.isArray(entries)) continue;
    map[event] = entries.filter(entry => {
      if (!Array.isArray(entry?.hooks) || !entry.hooks.length) return true;
      entry.hooks = entry.hooks.filter(hook =>
        typeof hook?.command !== "string" || !isPhrenCommand(hook.command, event)
      );
      return entry.hooks.length > 0;
    });
  }
}

/**
 * Reconcile the set of pre-prompt custom hook commands in `customHooks` with
 * sibling `UserPromptSubmit` entries in Claude Code's settings.json hooks map.
 *
 * Why: phren's chained `runPrePromptHooks` runs custom hooks sequentially
 * inside its own UserPromptSubmit handler, so a slow custom hook (e.g. one
 * that does an `ls` against a OneDrive-backed WSL mount) eats phren's whole
 * response budget and times out before injecting anything. Registering each
 * pre-prompt custom hook as a peer `UserPromptSubmit` entry lets Claude Code
 * dispatch it in parallel with phren's own hook — they get independent
 * timeout budgets and one cannot block the other.
 *
 * Identification: phren tracks "managed" sibling commands in
 * `prefs.managedPrePromptSiblingCommands`. On each sync we (a) append a new
 * sibling for each pre-prompt command not already in settings.json, (b)
 * remove sibling entries whose command was previously managed but is no
 * longer in `customHooks`, and (c) leave any user-authored hook entries
 * (entries whose command never appeared in the managed list) untouched.
 *
 * Webhook custom hooks are not affected — they're already async/fire-and-
 * forget and don't compete for hook event time.
 *
 * Idempotent.
 */
export function upsertCustomPrePromptSiblings(hooksMap: HookMap, phrenPath: string, enabled = true): { added: number; removed: number } {
  const customHooks = enabled ? readCustomHooks(phrenPath) : [];
  const desired: Array<{ command: string; timeoutSec: number }> = [];
  for (const h of customHooks) {
    if (h.event !== "pre-prompt") continue;
    if (!("command" in h)) continue;
    const cmd = h.command.trim();
    if (!cmd) continue;
    const timeoutSec = h.timeout != null ? Math.max(1, Math.ceil(h.timeout / 1000)) : 15;
    desired.push({ command: cmd, timeoutSec });
  }
  const desiredCommands = new Set(desired.map((d) => d.command));

  const prefs = readInstallPreferences(phrenPath);
  const previouslyManaged = new Set(Array.isArray(prefs.managedPrePromptSiblingCommands) ? prefs.managedPrePromptSiblingCommands : []);

  const oldManaged = [...previouslyManaged].sort();
  if (!enabled && !previouslyManaged.size) return { added: 0, removed: 0 };
  const managed = new Set<string>();
  if (!Array.isArray(hooksMap.UserPromptSubmit)) hooksMap.UserPromptSubmit = [];
  const eventHooks = hooksMap.UserPromptSubmit as HookEntry[];

  // Remove stale siblings: previously managed but no longer desired
  let removed = 0;
  for (let i = eventHooks.length - 1; i >= 0; i--) {
    const entry = eventHooks[i];
    const inner = entry?.hooks;
    if (!Array.isArray(inner) || inner.length !== 1) continue;
    const cmd = typeof inner[0]?.command === "string" ? inner[0].command : "";
    if (!previouslyManaged.has(cmd) || entry.matcher !== "" || inner[0].type !== "command" ||
        typeof inner[0].timeout !== "number" || Object.keys(entry).length !== 2 || Object.keys(inner[0]).length !== 3) continue;
    previouslyManaged.delete(cmd);
    if (desiredCommands.has(cmd)) managed.add(cmd);
    else {
      eventHooks.splice(i, 1);
      removed++;
    }
  }

  // Compute set of commands currently present in settings.json (any entry)
  const presentCommands = new Set<string>();
  for (const entry of eventHooks) {
    const inner = entry?.hooks;
    if (!Array.isArray(inner)) continue;
    for (const h of inner) {
      if (typeof h?.command === "string") presentCommands.add(h.command);
    }
  }

  // Append new siblings for each desired command not already present
  let added = 0;
  for (const d of desired) {
    if (presentCommands.has(d.command)) continue;
    eventHooks.push({
      matcher: "",
      hooks: [{ type: "command", command: d.command, timeout: d.timeoutSec }],
    });
    presentCommands.add(d.command);
    managed.add(d.command);
    added++;
  }

  const newManaged = Array.from(managed).sort();
  if (newManaged.length !== oldManaged.length || newManaged.some((c, i) => c !== oldManaged[i])) {
    updateInstallPreferences(phrenPath, () => ({ managedPrePromptSiblingCommands: newManaged }));
  }

  return { added, removed };
}

export function configureClaude(phrenPath: string, opts: { mcpEnabled?: boolean; hooksEnabled?: boolean } = {}): McpConfigStatus {
  const settingsPath = hookConfigPath("claude");
  const claudeJsonPath = homePath(".claude.json");
  const entryScript = resolveEntryScript();
  const mcpEnabled = opts.mcpEnabled ?? getMcpEnabledPreference(phrenPath);
  const hooksEnabled = opts.hooksEnabled ?? getHooksEnabledPreference(phrenPath);
  // During a downgrade the old wrapper still exists until teardown.
  const { installWrappers } = resolveManagementCapabilities(phrenPath);
  const lifecycle = buildLifecycleCommands(phrenPath, { installWrappers });
  let status: McpConfigStatus = "already_disabled";

  if (fs.existsSync(claudeJsonPath)) {
    patchJsonFile(claudeJsonPath, (data) => {
      status = upsertMcpServer(data, mcpEnabled, "mcpServers", phrenPath, installWrappers);
    });
  }

  patchJsonFile(settingsPath, (data) => {
    const settingsStatus = upsertMcpServer(data, mcpEnabled, "mcpServers", phrenPath, installWrappers);
    if (status === "already_disabled") status = settingsStatus;

    const hooksMap = isRecord(data.hooks) ? data.hooks as HookMap : (data.hooks = {} as HookMap);

    const upsertPhrenHook = (eventName: HookEventName, hookBody: { type: string; command: string; timeout?: number }) => {
      if (!Array.isArray(hooksMap[eventName])) hooksMap[eventName] = [];
      const eventHooks = hooksMap[eventName] as HookEntry[];
      for (const entry of eventHooks) {
        if (!Array.isArray(entry?.hooks)) continue;
        const index = entry.hooks.findIndex(hook =>
          typeof hook?.command === "string" && isPhrenCommand(hook.command, eventName)
        );
        if (index < 0) continue;
        entry.hooks[index] = hookBody;
        return;
      }
      eventHooks.push({ matcher: "", hooks: [hookBody] });
    };

    const toolHookEnabled = hooksEnabled && isFeatureEnabled("PHREN_FEATURE_TOOL_HOOK", true);

    if (hooksEnabled) {
      upsertPhrenHook("UserPromptSubmit", {
        type: "command",
        command: lifecycle.userPromptSubmit || `node "${entryScript}" hook-prompt`,
        timeout: 10,
      });

      // Mirror pre-prompt custom hooks into Claude's settings.json as
      // peer UserPromptSubmit entries so they run in parallel with phren
      // and don't share its timeout budget. See
      // upsertCustomPrePromptSiblings docstring for details.
      try {
        upsertCustomPrePromptSiblings(hooksMap, phrenPath);
      } catch (err: unknown) {
        // Sync is best-effort: a malformed prefs file should not break
        // the rest of configureClaude. Surface a warning and continue.
        console.warn(`configureClaude: pre-prompt sibling sync failed: ${errorMessage(err)}`);
      }

      upsertPhrenHook("Stop", {
        type: "command",
        command: lifecycle.stop,
      });

      upsertPhrenHook("SessionStart", {
        type: "command",
        command: lifecycle.sessionStart,
      });

      if (toolHookEnabled) {
        upsertPhrenHook("PostToolUse", {
          type: "command",
          command: lifecycle.hookTool,
        });
      }
    } else {
      removeClaudeLifecycleHooks(hooksMap);
      upsertCustomPrePromptSiblings(hooksMap, phrenPath, false);
    }
  });
  return status;
}

let _vscodeProbeCache: { targetDir: string | null; installed: boolean } | null = null;

/** Reset the VS Code path probe cache (for testing). */
export function resetVSCodeProbeCache() { _vscodeProbeCache = null; }

function probeVSCodePath(): { targetDir: string | null; installed: boolean } {
  if (_vscodeProbeCache) return _vscodeProbeCache;
  _vscodeProbeCache = probeVsCodeConfig(commandExists);
  return _vscodeProbeCache;
}

export function configureVSCode(
  phrenPath: string,
  opts: { mcpEnabled?: boolean; scope?: "user" | "workspace" } = {}
): McpConfigStatus | "no_vscode" {
  const mcpEnabled = opts.mcpEnabled ?? getMcpEnabledPreference(phrenPath);
  if (opts.scope === "workspace") {
    const manifest = readRootManifest(phrenPath);
    if (manifest?.installMode !== "project-local" || !manifest.workspaceRoot) return "no_vscode";
    const mcpFile = path.join(manifest.workspaceRoot, ".vscode", "mcp.json");
    return configureMcpAtPath(mcpFile, mcpEnabled, "servers", "${workspaceFolder}/.phren");
  }
  const probe = probeVSCodePath();
  if (!probe.installed || !probe.targetDir) return "no_vscode";
  const mcpFile = path.join(probe.targetDir, "mcp.json");
  return configureMcpAtPath(mcpFile, mcpEnabled, "servers", phrenPath);
}

export function configureCursorMcp(phrenPath: string, opts: { mcpEnabled?: boolean } = {}): ToolStatus {
  const mcpEnabled = opts.mcpEnabled ?? getMcpEnabledPreference(phrenPath);
  const resolved = resolveCursorMcpConfig(commandExists);
  if (!resolved.installed) return "no_cursor";
  return configureMcpAtPath(resolved.target, mcpEnabled, "mcpServers", phrenPath);
}

export function configureCopilotMcp(phrenPath: string, opts: { mcpEnabled?: boolean } = {}): ToolStatus {
  const mcpEnabled = opts.mcpEnabled ?? getMcpEnabledPreference(phrenPath);
  const resolved = resolveCopilotMcpConfig(commandExists);
  if (!resolved.installed) return "no_copilot";
  let status: McpConfigStatus = "already_disabled";
  if (resolved.hasCliDir) {
    status = configureMcpAtPath(resolved.cliConfig, mcpEnabled, "mcpServers", phrenPath);
  }
  if (resolved.existing && resolved.existing !== resolved.cliConfig) {
    status = configureMcpAtPath(resolved.existing, mcpEnabled, "mcpServers", phrenPath);
  }
  if (!resolved.hasCliDir && !resolved.existing) {
    status = configureMcpAtPath(resolved.cliConfig, mcpEnabled, "mcpServers", phrenPath);
  }
  return status;
}

export function configureCodexMcp(phrenPath: string, opts: { mcpEnabled?: boolean } = {}): ToolStatus {
  const mcpEnabled = opts.mcpEnabled ?? getMcpEnabledPreference(phrenPath);
  const resolved = resolveCodexMcpConfig(phrenPath, commandExists);
  if (!resolved.installed) return "no_codex";

  if (resolved.preferToml) {
    return patchTomlMcpServer(resolved.tomlPath, mcpEnabled, phrenPath);
  }
  return configureMcpAtPath(resolved.existingJson!, mcpEnabled, "mcpServers", phrenPath);
}

export function logMcpTargetStatus(tool: string, status: string, phase: "Configured" | "Updated" = "Configured") {
  const text: Record<string, string> = {
    installed: `${phase} ${tool} MCP`,
    already_configured: `${tool} MCP already configured`,
    disabled: `${tool} MCP disabled`,
    already_disabled: `${tool} MCP already disabled`,
    no_settings: `${tool} settings not found`,
    no_vscode: `${tool} not detected`,
    no_cursor: `${tool} not detected`,
    no_copilot: `${tool} not detected`,
    no_codex: `${tool} not detected`,
  };
  if (text[status]) log(`  ${text[status]}`);
}
