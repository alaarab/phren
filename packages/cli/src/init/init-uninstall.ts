/**
 * Uninstall logic for phren: removes MCP configs, hooks, symlinks, and data.
 */
import * as fs from "fs";
import * as path from "path";
import { execFileSync, spawnSync } from "child_process";
import {
  atomicWriteText,
  debugLog,
  isRecord,
  hookConfigPath,
  homeDir,
  homePath,
  findPhrenPath,
  getProjectDirs,
  readRootManifest,
} from "../shared.js";
import { errorMessage } from "../utils.js";
import { FINDINGS_FILENAME } from "../data/access.js";
import {
  codexJsonCandidates,
  copilotMcpCandidates,
  cursorMcpCandidates,
  vscodeMcpCandidates,
} from "../provider-adapters.js";
import {
  removeMcpServerAtPath,
  removeTomlMcpServer,
  isPhrenCommand,
  removeClaudeLifecycleHooks,
  upsertCustomPrePromptSiblings,
  patchJsonFile,
} from "./config.js";
import type { HookMap } from "./config.js";
import { removeStoreFiles } from "./store-ownership.js";
import { isPhrenMcpServer } from "./managed-config.js";
import { DEFAULT_PHREN_PATH, log } from "./shared.js";
import { removeGeneratedHomeFiles, removePhrenHomeSymlinks, removePhrenWrappers, sweepAgentSkillSymlinks, sweepProjectMirrors } from "./teardown.js";

const PHREN_NPM_PACKAGE_NAME = "@phren/cli";

interface SyncCommandResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
}

function getNpmCommand(): string {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function runSyncCommand(command: string, args: string[]): SyncCommandResult {
  try {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
    return {
      ok: result.status === 0,
      status: result.status,
      stdout: typeof result.stdout === "string" ? result.stdout : "",
      stderr: typeof result.stderr === "string" ? result.stderr : "",
    };
  } catch (err: unknown) {
    return {
      ok: false,
      status: null,
      stdout: "",
      stderr: errorMessage(err),
    };
  }
}

export function shouldUninstallCurrentGlobalPackage(): boolean {
  // `npm uninstall -g` resolves against the machine's real npm prefix, which
  // no amount of PHREN_PATH/HOME redirection sandboxes. A test that spawns
  // `phren uninstall` against temp directories would therefore delete the
  // developer's actual global install — it did, repeatedly, before this
  // guard. The test helpers set this for every spawned CLI.
  if (process.env.PHREN_SKIP_GLOBAL_NPM_UNINSTALL === "1") {
    log(`  Skipped global npm package removal (PHREN_SKIP_GLOBAL_NPM_UNINSTALL=1)`);
    return false;
  }
  // Otherwise always attempt to remove the global package if it exists,
  // regardless of whether the uninstaller was invoked from the global install
  // or a local repo.
  const npmRootResult = runSyncCommand(getNpmCommand(), ["root", "-g"]);
  if (!npmRootResult.ok) return false;
  const npmRoot = npmRootResult.stdout.trim();
  if (!npmRoot) return false;
  const globalPkgPath = path.join(npmRoot, PHREN_NPM_PACKAGE_NAME);
  return fs.existsSync(globalPkgPath);
}

function uninstallCurrentGlobalPackage(): void {
  const result = runSyncCommand(getNpmCommand(), ["uninstall", "-g", PHREN_NPM_PACKAGE_NAME]);
  if (result.ok) {
    log(`  Removed global npm package (${PHREN_NPM_PACKAGE_NAME})`);
    return;
  }

  const detail = result.stderr.trim() || result.stdout.trim() || (result.status === null ? "failed to start command" : `exit code ${result.status}`);
  log(`  Warning: could not remove global npm package (${PHREN_NPM_PACKAGE_NAME})`);
  debugLog(`uninstall: global npm cleanup failed: ${detail}`);
}

// Filter phren hook entries from an agent hooks file. Returns true if the file was changed.
// Deletes the file if no hooks remain. `commandField` is the JSON key holding the command
// string in each hook entry (e.g. "bash" for Copilot, "command" for Codex).
function filterAgentHooks(filePath: string, commandField: string): boolean {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile()) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!isRecord(raw) || !isRecord(raw.hooks)) return false;
    const hooks = raw.hooks as Record<string, unknown>;
    let changed = false;
    for (const event of Object.keys(hooks)) {
      const entries = hooks[event];
      if (!Array.isArray(entries)) continue;
      const filtered = entries.filter(
        (e: unknown) => !(isRecord(e) && typeof e[commandField] === "string" && isPhrenCommand(e[commandField] as string))
      );
      if (filtered.length !== entries.length) {
        hooks[event] = filtered;
        changed = true;
      }
    }
    if (!changed) return false;
    // Remove empty hook event keys
    for (const event of Object.keys(hooks)) {
      if (Array.isArray(hooks[event]) && (hooks[event] as unknown[]).length === 0) {
        delete hooks[event];
      }
    }
    if (Object.keys(hooks).length === 0 && Object.keys(raw).every(key => key === "hooks" || key === "version")) {
      fs.unlinkSync(filePath);
    } else {
      atomicWriteText(filePath, JSON.stringify(raw, null, 2), { mode: stat.mode & 0o777 });
    }
    return true;
  } catch (err: unknown) {
    debugLog(`filterAgentHooks: failed for ${filePath}: ${errorMessage(err)}`);
    return false;
  }
}

async function promptUninstallConfirm(phrenPath: string): Promise<boolean> {
  // No TTY is not consent: agent shells, CI steps and pipes all lack one, and
  // they are exactly where an accidental `phren uninstall` must not delete the
  // store. --yes is the explicit opt-in.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    log(`\n  Refusing to delete ${phrenPath} without confirmation.`);
    log("  This session is non-interactive; re-run with --yes to confirm.");
    return false;
  }

  // Show summary of what will be deleted
  try {
    const projectDirs = getProjectDirs(phrenPath);
    const projectCount = projectDirs.length;
    let findingCount = 0;
    for (const dir of projectDirs) {
      const findingsFile = path.join(dir, FINDINGS_FILENAME);
      if (fs.existsSync(findingsFile)) {
        const content = fs.readFileSync(findingsFile, "utf8");
        findingCount += content.split("\n").filter((l) => l.startsWith("- ")).length;
      }
    }
    log(`\n  Will remove Phren files from ${phrenPath}`);
    log(`  Contains: ${projectCount} project(s), ~${findingCount} finding(s)`);
  } catch (err: unknown) {
    debugLog(`promptUninstallConfirm: summary failed: ${errorMessage(err)}`);
    log(`\n  Will remove Phren files from ${phrenPath}`);
  }

  const readline = await import("readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`\nThis will permanently delete Phren data in ${phrenPath}. Type 'yes' to confirm: `, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === "yes");
    });
  });
}

export function phrenExtensionIds(list: string): string[] {
  return list.split("\n").map(id => id.trim()).filter(id => id.toLowerCase() === "alaarab.phren-vscode");
}

// Discovery also accepts partial installs. Recursive removal needs stronger proof.
function canRemoveStore(root: string): boolean {
  try {
    const real = fs.realpathSync.native(root);
    if (real === path.parse(real).root || !fs.lstatSync(root).isDirectory()) return false;
    const home = homeDir();
    if (fs.existsSync(home) && !path.relative(real, fs.realpathSync.native(home))) return false;
    const file = (name: string) => fs.lstatSync(path.join(root, name), { throwIfNoEntry: false })?.isFile();
    if (file("phren.root.yaml")) return Boolean(readRootManifest(root));
    return Boolean(file("machines.yaml") && (file("global/AGENTS.md") || file("global/CLAUDE.md")) && file(".runtime/install-preferences.json"));
  } catch {
    return false;
  }
}

export async function runUninstall(opts: { yes?: boolean } = {}) {
  const phrenPath = findPhrenPath();
  if (phrenPath && !canRemoveStore(phrenPath)) {
    log(`  Refusing to remove ${phrenPath}. Cannot verify a safe phren store.`);
    return;
  }
  const manifest = phrenPath ? readRootManifest(phrenPath) : null;
  if (manifest?.installMode === "project-local" && phrenPath) {
    log("\nUninstalling project-local phren...\n");
    const workspaceRoot = manifest.workspaceRoot || path.dirname(phrenPath);
    const workspaceMcp = path.join(workspaceRoot, ".vscode", "mcp.json");
    try {
      if (removeMcpServerAtPath(workspaceMcp, "${workspaceFolder}/.phren")) {
        log(`  Removed phren from VS Code workspace MCP config (${workspaceMcp})`);
      }
    } catch (err: unknown) {
      debugLog(`uninstall local vscode cleanup failed: ${errorMessage(err)}`);
    }
    removeStoreFiles(phrenPath);
    log("\nProject-local phren uninstalled.");
    return;
  }

  log("\nUninstalling phren...\n");
  const shouldRemoveGlobalPackage = shouldUninstallCurrentGlobalPackage();

  // Confirmation prompt (shared-mode only — project-local is low-stakes)
  if (!opts.yes) {
    const confirmed = phrenPath
      ? await promptUninstallConfirm(phrenPath)
      : (process.stdin.isTTY && process.stdout.isTTY
        ? await (async () => {
          const readline = await import("readline");
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          return new Promise<boolean>((resolve) => {
            rl.question("This will remove all phren config and hooks. Type 'yes' to confirm: ", (answer) => {
              rl.close();
              resolve(answer.trim().toLowerCase() === "yes");
            });
          });
        })()
        : (() => {
          log("\n  Refusing to remove phren config without confirmation.");
          log("  This session is non-interactive; re-run with --yes to confirm.");
          return false;
        })());
    if (!confirmed) {
      log("Uninstall cancelled.");
      return;
    }
  }

  const home = homeDir();
  const machineFile = (await import("../machine-identity.js")).machineFilePath();
  const settingsPath = hookConfigPath("claude");

  // Remove from Claude Code ~/.claude.json (where MCP servers are actually read)
  const claudeJsonPath = homePath(".claude.json");
  if (fs.existsSync(claudeJsonPath)) {
    try {
      if (removeMcpServerAtPath(claudeJsonPath, phrenPath ?? DEFAULT_PHREN_PATH)) {
        log(`  Removed phren MCP server from ~/.claude.json`);
      }
    } catch (e) {
      log(`  Warning: could not update ~/.claude.json (${e})`);
    }
  }

  // Remove from Claude Code settings.json
  if (fs.existsSync(settingsPath)) {
    try {
      patchJsonFile(settingsPath, (data) => {
        const hooksMap = isRecord(data.hooks) ? data.hooks as HookMap : {};
        // Remove MCP server
        for (const servers of [data.mcpServers, data.servers]) {
          if (servers && isPhrenMcpServer(servers.phren, phrenPath ?? DEFAULT_PHREN_PATH)) {
            delete servers.phren;
            log("  Removed phren MCP server from Claude Code settings");
          }
        }

        removeClaudeLifecycleHooks(hooksMap);
        if (phrenPath) upsertCustomPrePromptSiblings(hooksMap, phrenPath, false);
      });
    } catch (e) {
      log(`  Warning: could not update Claude Code settings (${e})`);
    }
  } else {
    log(`  Claude Code settings not found at ${settingsPath} — skipping`);
  }

  // Remove from VS Code mcp.json
  const vsCandidates = vscodeMcpCandidates().map((dir) => path.join(dir, "mcp.json"));
  for (const mcpFile of vsCandidates) {
    try {
      if (removeMcpServerAtPath(mcpFile, phrenPath ?? DEFAULT_PHREN_PATH)) {
        log(`  Removed phren from VS Code MCP config (${mcpFile})`);
      }
    } catch (err: unknown) { debugLog(`uninstall: cleanup failed for ${mcpFile}: ${errorMessage(err)}`); }
  }

  // Remove from Cursor MCP config
  const cursorCandidates = cursorMcpCandidates();
  for (const mcpFile of cursorCandidates) {
    try {
      if (removeMcpServerAtPath(mcpFile, phrenPath ?? DEFAULT_PHREN_PATH)) {
        log(`  Removed phren from Cursor MCP config (${mcpFile})`);
      }
    } catch (err: unknown) { debugLog(`uninstall: cleanup failed for ${mcpFile}: ${errorMessage(err)}`); }
  }

  // Remove from Copilot CLI MCP config
  const copilotCandidates = copilotMcpCandidates();
  for (const mcpFile of copilotCandidates) {
    try {
      if (removeMcpServerAtPath(mcpFile, phrenPath ?? DEFAULT_PHREN_PATH)) {
        log(`  Removed phren from Copilot CLI MCP config (${mcpFile})`);
      }
    } catch (err: unknown) { debugLog(`uninstall: cleanup failed for ${mcpFile}: ${errorMessage(err)}`); }
  }

  // Remove from Codex MCP config (TOML + JSON)
  const codexToml = path.join(home, ".codex", "config.toml");
  try {
    if (removeTomlMcpServer(codexToml)) {
      log(`  Removed phren from Codex MCP config (${codexToml})`);
    }
  } catch (err: unknown) { debugLog(`uninstall: cleanup failed for ${codexToml}: ${errorMessage(err)}`); }

  const codexCandidates = codexJsonCandidates((process.env.PHREN_PATH) || DEFAULT_PHREN_PATH);
  for (const mcpFile of codexCandidates) {
    try {
      if (removeMcpServerAtPath(mcpFile, phrenPath ?? DEFAULT_PHREN_PATH)) {
        log(`  Removed phren from Codex MCP config (${mcpFile})`);
      }
    } catch (err: unknown) { debugLog(`uninstall: cleanup failed for ${mcpFile}: ${errorMessage(err)}`); }
  }

  // Remove phren entries from Copilot hooks file (filter, don't bulk-delete)
  const copilotHooksFile = hookConfigPath("copilot", (process.env.PHREN_PATH) || DEFAULT_PHREN_PATH);
  try {
    if (filterAgentHooks(copilotHooksFile, "bash")) {
      log(`  Removed phren entries from Copilot hooks (${copilotHooksFile})`);
    }
  } catch (err: unknown) { debugLog(`uninstall: cleanup failed for ${copilotHooksFile}: ${errorMessage(err)}`); }

  // Remove phren entries from Cursor hooks file (may contain non-phren entries)
  const cursorHooksFile = hookConfigPath("cursor", (process.env.PHREN_PATH) || DEFAULT_PHREN_PATH);
  try {
    const stat = fs.lstatSync(cursorHooksFile, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      const raw = JSON.parse(fs.readFileSync(cursorHooksFile, "utf8"));
      let changed = false;
      for (const key of ["sessionStart", "beforeSubmitPrompt", "stop"]) {
        if (raw[key]?.command && typeof raw[key].command === "string" && isPhrenCommand(raw[key].command)) {
          delete raw[key];
          changed = true;
        }
      }
      if (changed) {
        atomicWriteText(cursorHooksFile, JSON.stringify(raw, null, 2), { mode: stat.mode & 0o777 });
        log(`  Removed phren entries from Cursor hooks (${cursorHooksFile})`);
      }
    }
  } catch (err: unknown) { debugLog(`uninstall: cleanup failed for ${cursorHooksFile}: ${errorMessage(err)}`); }

  // Remove phren entries from Codex hooks file (filter, don't bulk-delete)
  const uninstallPhrenPath = (process.env.PHREN_PATH) || DEFAULT_PHREN_PATH;
  const codexHooksFile = hookConfigPath("codex", uninstallPhrenPath);
  try {
    if (filterAgentHooks(codexHooksFile, "command")) {
      log(`  Removed phren entries from Codex hooks (${codexHooksFile})`);
    }
  } catch (err: unknown) { debugLog(`uninstall: cleanup failed for ${codexHooksFile}: ${errorMessage(err)}`); }

  removePhrenWrappers();

  try {
    if (fs.existsSync(machineFile)) {
      fs.unlinkSync(machineFile);
      log(`  Removed machine alias (${machineFile})`);
    }
  } catch (err: unknown) { debugLog(`uninstall: cleanup failed for ${machineFile}: ${errorMessage(err)}`); }

  removeGeneratedHomeFiles();

  if (phrenPath) removePhrenHomeSymlinks(phrenPath);

  // Sweep agent skill directories for symlinks pointing into the phren store
  if (phrenPath) {
    try {
      sweepAgentSkillSymlinks(phrenPath);
    } catch (err: unknown) {
      debugLog(`uninstall: skill symlink sweep failed: ${errorMessage(err)}`);
    }
    // Remove per-project repo mirror symlinks + phren-managed .git/info/exclude
    // lines BEFORE deleting the store (this reads project config from the store).
    try {
      sweepProjectMirrors(phrenPath);
    } catch (err: unknown) {
      debugLog(`uninstall: project mirror sweep failed: ${errorMessage(err)}`);
    }
  }

  if (phrenPath && fs.existsSync(phrenPath)) {
    try {
      removeStoreFiles(phrenPath);
    } catch (err: unknown) {
      debugLog(`uninstall: cleanup failed for ${phrenPath}: ${errorMessage(err)}`);
      log(`  Warning: could not remove phren root (${phrenPath})`);
    }
  }

  if (shouldRemoveGlobalPackage) {
    uninstallCurrentGlobalPackage();
  }

  // Remove VS Code extension if installed
  try {
    const codeResult = execFileSync("code", ["--list-extensions"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    });
    for (const trimmed of phrenExtensionIds(codeResult)) {
      try {
        execFileSync("code", ["--uninstall-extension", trimmed], {
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 15_000,
        });
        log(`  Removed VS Code extension (${trimmed})`);
      } catch (err: unknown) {
        debugLog(`uninstall: VS Code extension removal failed for ${trimmed}: ${errorMessage(err)}`);
      }
    }
  } catch {
    // code CLI not available — skip
  }

  log(`\nPhren config, hooks, and installed data removed.`);
  log(`Restart your agent(s) to apply changes.\n`);
}
