import * as fs from "fs";
import { homedir } from "node:os";
import * as path from "path";
import * as yaml from "js-yaml";
import { loadYamlDocument } from "./phren-core.js";
import { readInstallPreferences } from "./init/preferences.js";
import { debugLog } from "./shared.js";
import { errorMessage } from "./utils.js";
import { storeAwareProjectPath } from "./store-routing.js";
import { withFileLock } from "./governance/locks.js";
import { isValidRetentionDays, RETENTION_DAYS_ERROR } from "./governance/policy-constants.js";
import { atomicWriteText } from "./phren-paths.js";
import { getMachineName } from "./machine-identity.js";
import type { RetentionPolicyPatch } from "./governance/policy.js";
import type { DreamingConfig } from "./config/dreaming.js";

export const PROJECT_OWNERSHIP_MODES = ["phren-managed", "detached", "repo-managed"] as const;
export type ProjectOwnershipMode = typeof PROJECT_OWNERSHIP_MODES[number];

export interface ProjectMcpServerEntry {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface ProjectConfigOverrides {
  findingSensitivity?: "minimal" | "conservative" | "balanced" | "aggressive";
  proactivity?: "high" | "medium" | "low";
  proactivityFindings?: "high" | "medium" | "low";
  retentionPolicy?: RetentionPolicyPatch;
  workflowPolicy?: {
    lowConfidenceThreshold?: number;
    riskySections?: Array<"Review" | "Stale" | "Conflicts">;
  };
  /** Per-project overrides of the `dreaming` domain (config/dreaming.ts). */
  dreaming?: Partial<DreamingConfig>;
}

export interface ProjectAccessControl {
  admins?: string[];
  contributors?: string[];
  readers?: string[];
}

export interface ProjectConfig {
  ownership?: ProjectOwnershipMode;
  /**
   * The folder the project was last added from, on whichever machine that was.
   * Kept for older CLIs; a synced store shares it across every computer, so
   * it is only authoritative on the machine that wrote it.
   */
  sourcePath?: string;
  /** Per-machine source folders, keyed by `getMachineName()`. Wins over `sourcePath`. */
  sourcePaths?: Record<string, string>;
  /**
   * The repository's clone URL on any host (`https://…`, `ssh://…`,
   * `git@host:owner/repo.git`). Lets a Git server such as gitboy match one of
   * its repositories to this project. Optional; never used to fetch.
   */
  remote?: string;
  /** The forge repository that holds this project's issues. */
  issues?: string;
  skills?: boolean;
  hooks?: {
    enabled?: boolean;
    UserPromptSubmit?: boolean;
    Stop?: boolean;
    SessionStart?: boolean;
    PostToolUse?: boolean;
  };
  mcpServers?: Record<string, ProjectMcpServerEntry>;
  config?: ProjectConfigOverrides;
  access?: ProjectAccessControl;
  /** The account pools whose Claude accounts may do this project's work (bridge/account-pools.ts); none: any. */
  allowedPools?: string[];
  /** The Claude account and model the `helper` MCP tool runs this project's helper tasks with (bridge/helper.ts). */
  helper?: { account?: string; model?: string };
}

export const PROJECT_HOOK_EVENTS = ["UserPromptSubmit", "Stop", "SessionStart", "PostToolUse"] as const;
export type ProjectHookEvent = typeof PROJECT_HOOK_EVENTS[number];

type ProjectHookConfig = NonNullable<ProjectConfig["hooks"]>;

export function parseProjectOwnershipMode(raw: string | undefined | null): ProjectOwnershipMode | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "phren" || normalized === "managed") return "phren-managed";
  if (normalized === "repo" || normalized === "external") return "repo-managed";
  if (PROJECT_OWNERSHIP_MODES.includes(normalized as ProjectOwnershipMode)) {
    return normalized as ProjectOwnershipMode;
  }
  return undefined;
}

export function projectConfigPath(phrenPath: string, project: string): string {
  return path.join(phrenPath, project, "phren.project.yaml");
}

/** A project's `phren.project.yaml`, in the primary store or the team store that holds it; null when it escapes. */
export function resolveProjectConfigPath(phrenPath: string, project: string): string | null {
  return storeAwareProjectPath(phrenPath, project, "phren.project.yaml");
}

function writeProjectConfigFile(configPath: string, next: ProjectConfig): void {
  const days = next.config?.retentionPolicy?.retentionDays;
  if (days !== undefined && !isValidRetentionDays(days)) throw new Error(RETENTION_DAYS_ERROR);
  atomicWriteText(configPath, yaml.dump(next, { lineWidth: 1000 }));
  _projectConfigCache.delete(configPath);
}

function normalizeProjectOverrides(raw: unknown): ProjectConfigOverrides {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as ProjectConfigOverrides : {};
}

// ── mtime-based config cache ─────────────────────────────────────────────────
const _projectConfigCache = new Map<string, { mtimeMs: number; config: ProjectConfig }>();

export function clearProjectConfigCache(): void {
  _projectConfigCache.clear();
}

export function readProjectConfig(phrenPath: string, project: string): ProjectConfig {
  const configPath = resolveProjectConfigPath(phrenPath, project);
  if (!configPath) {
    debugLog(`readProjectConfig: rejected path for project "${project}"`);
    return {};
  }
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(configPath).mtimeMs;
  } catch {
    // File doesn't exist or can't be stat'd
    _projectConfigCache.delete(configPath);
    return {};
  }
  const cached = _projectConfigCache.get(configPath);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.config;
  }
  try {
    const parsed = loadYamlDocument(fs.readFileSync(configPath, "utf8"), (text) => yaml.load(text, { schema: yaml.CORE_SCHEMA }));
    const config = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as ProjectConfig : {};
    _projectConfigCache.set(configPath, { mtimeMs, config });
    return config;
  } catch (err: unknown) {
    debugLog(`readProjectConfig: failed to parse ${configPath}: ${errorMessage(err)}`);
    _projectConfigCache.delete(configPath);
    return {};
  }
}

export function writeProjectConfig(phrenPath: string, project: string, patch: Partial<ProjectConfig>): ProjectConfig {
  const configPath = resolveProjectConfigPath(phrenPath, project);
  if (!configPath) {
    throw new Error(`Project config path escapes phren store`);
  }
  return withFileLock(configPath, () => {
    const current = readProjectConfig(phrenPath, project);
    const next: ProjectConfig = {
      ...current,
      ...patch,
    };
    writeProjectConfigFile(configPath, next);
    return next;
  });
}

/** Read a fresh copy for operations that cannot safely fall back to defaults on a read error. */
export function readProjectConfigStrict(phrenPath: string, project: string): ProjectConfig {
  const configPath = resolveProjectConfigPath(phrenPath, project);
  if (!configPath) throw new Error("Project config path escapes phren store");
  let text: string;
  try { text = fs.readFileSync(configPath, "utf8"); } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = loadYamlDocument(text, (raw) => yaml.load(raw, { schema: yaml.CORE_SCHEMA }));
  } catch (err: unknown) {
    throw new Error(`${configPath} can't be read (${errorMessage(err)}); fix it first.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${configPath} is not a mapping; fix it first.`);
  return parsed as ProjectConfig;
}

/** Set or update one field under the file lock. An undefined value removes it. */
export function setProjectConfigField<K extends keyof ProjectConfig>(
  phrenPath: string, project: string, key: K,
  patch: ProjectConfig[K] | undefined | ((current: ProjectConfig[K]) => ProjectConfig[K]),
): ProjectConfig {
  const configPath = resolveProjectConfigPath(phrenPath, project);
  if (!configPath) throw new Error("Project config path escapes phren store");
  return withFileLock(configPath, () => {
    const next = readProjectConfigStrict(phrenPath, project);
    const value = typeof patch === "function" ? patch(next[key]) : patch;
    if (value === undefined) delete next[key]; else next[key] = value;
    writeProjectConfigFile(configPath, next);
    return next;
  });
}

export function updateProjectConfigOverrides(
  phrenPath: string,
  project: string,
  updater: (current: ProjectConfigOverrides) => ProjectConfigOverrides,
): ProjectConfig {
  const configPath = resolveProjectConfigPath(phrenPath, project);
  if (!configPath) {
    throw new Error(`Project config path escapes phren store`);
  }
  return withFileLock(configPath, () => {
    const current = readProjectConfig(phrenPath, project);
    const currentConfig = normalizeProjectOverrides(current.config);
    const nextOverrides = normalizeProjectOverrides(updater(currentConfig));
    const next: ProjectConfig = {
      ...current,
      config: nextOverrides,
    };
    writeProjectConfigFile(configPath, next);
    return next;
  });
}

/**
 * Where this project's source lives on this machine. The store syncs between
 * computers, so the shared `sourcePath` is often another machine's folder:
 * this machine's `sourcePaths` entry wins, and the shared value is only used
 * when nothing more specific was recorded.
 */
export function getProjectSourcePath(
  phrenPath: string,
  project: string,
  config?: ProjectConfig,
  machine: string = getMachineName(),
): string | undefined {
  const resolved = config ?? readProjectConfig(phrenPath, project);
  const perMachine = resolved.sourcePaths && typeof resolved.sourcePaths === "object" && !Array.isArray(resolved.sourcePaths)
    ? resolved.sourcePaths[machine]
    : undefined;
  const raw = typeof perMachine === "string" && perMachine.trim() ? perMachine : resolved.sourcePath;
  return typeof raw === "string" && raw.trim() ? path.resolve(raw) : undefined;
}

const PROJECT_SEARCH_ROOTS = ["", "Sites", "Projects", "projects", "Code", "code", "dev", "src", "repos", "workspace"];

/** Local folders for a project, in the order the code index checks them. */
export function projectCheckoutCandidates(project: string, sourcePath: string | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = [...(env.PROJECTS_DIR ? [env.PROJECTS_DIR] : []), ...PROJECT_SEARCH_ROOTS.map(root => path.join(homedir(), root))];
  const paths = [...(sourcePath ? [sourcePath] : []), ...roots.map(root => path.join(root, project))];
  return [...new Set(paths.map(directory => path.resolve(directory)))].filter(directory => fs.existsSync(directory));
}

export function isGitRepository(directory: string): boolean {
  return fs.existsSync(path.join(directory, ".git"));
}

/**
 * The project's `remote:` clone URL, safe to hand to another program: a
 * string of a known clone form, with any password (and, for http(s), the user
 * name) removed. Anything else, including local paths, reads as null.
 */
export function getProjectRemote(phrenPath: string, project: string, config?: ProjectConfig): string | null {
  const raw = (config ?? readProjectConfig(phrenPath, project)).remote;
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || value.length > 2048 || /[\s\x00-\x1f\x7f]/.test(value)) return null;
  // scp form: [user@]host:path, where host is not a single drive letter.
  if (!/^file:/i.test(value) && /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]{2,}:(?!\/\/)[^:]+$/.test(value)) return value;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol) || !url.hostname || url.search || url.hash) return null;
  url.password = "";
  if (url.protocol === "https:" || url.protocol === "http:") url.username = "";
  return url.toString();
}

/**
 * Record `sourceRoot` as this machine's folder for the project, alongside the
 * legacy shared `sourcePath` older CLIs read.
 */
export function recordProjectSourcePath(
  phrenPath: string,
  project: string,
  sourceRoot: string,
  patch: Partial<ProjectConfig> = {},
  machine: string = getMachineName(),
): ProjectConfig {
  const current = readProjectConfig(phrenPath, project);
  const existing = current.sourcePaths && typeof current.sourcePaths === "object" && !Array.isArray(current.sourcePaths)
    ? current.sourcePaths
    : {};
  return writeProjectConfig(phrenPath, project, {
    ...patch,
    sourcePath: sourceRoot,
    sourcePaths: { ...existing, [machine]: sourceRoot },
  });
}

export function getProjectOwnershipDefault(phrenPath: string): ProjectOwnershipMode {
  return parseProjectOwnershipMode(readInstallPreferences(phrenPath).projectOwnershipDefault) ?? "phren-managed";
}

export function getProjectOwnershipMode(phrenPath: string, project: string, config?: ProjectConfig): ProjectOwnershipMode {
  return parseProjectOwnershipMode((config ?? readProjectConfig(phrenPath, project)).ownership) ?? "phren-managed";
}

function normalizeHookConfig(config?: ProjectConfig): ProjectHookConfig {
  const hooks = config?.hooks;
  return hooks && typeof hooks === "object" ? hooks : {};
}

export function isProjectHookEnabled(
  phrenPath: string,
  project: string | null | undefined,
  event: ProjectHookEvent,
  config?: ProjectConfig,
): boolean {
  if (!project) return true;
  const hooks = normalizeHookConfig(config ?? readProjectConfig(phrenPath, project));
  const eventValue = hooks[event];
  if (typeof eventValue === "boolean") return eventValue;
  if (typeof hooks.enabled === "boolean") return hooks.enabled;
  return true;
}

/**
 * Remove a per-project hook override, restoring inheritance from global config.
 * Pass event to clear a specific event override; omit to clear the whole hooks block.
 */
export function clearProjectHookOverride(
  phrenPath: string,
  project: string,
  event?: string,
): ProjectConfig {
  const configPath = resolveProjectConfigPath(phrenPath, project);
  if (!configPath) throw new Error("Project config path escapes phren store");
  return withFileLock(configPath, () => {
    const current = readProjectConfig(phrenPath, project);
    const existingHooks = normalizeHookConfig(current);
    let nextHooks: ProjectHookConfig;
    if (event && PROJECT_HOOK_EVENTS.includes(event as ProjectHookEvent)) {
      // Delete just this event key
      const { [event as ProjectHookEvent]: _removed, ...rest } = existingHooks;
      nextHooks = rest as ProjectHookConfig;
    } else {
      // Clear all overrides
      nextHooks = {};
    }
    const next: ProjectConfig = { ...current, hooks: nextHooks };
    writeProjectConfigFile(configPath, next);
    return next;
  });
}

export function writeProjectHookConfig(
  phrenPath: string,
  project: string,
  patch: Partial<ProjectHookConfig>,
): ProjectConfig {
  // Move read+merge inside the lock so concurrent writers cannot clobber each other.
  const configPath = resolveProjectConfigPath(phrenPath, project);
  if (!configPath) {
    throw new Error(`Project config path escapes phren store`);
  }
  return withFileLock(configPath, () => {
    const current = readProjectConfig(phrenPath, project);
    const next: ProjectConfig = {
      ...current,
      hooks: {
        ...normalizeHookConfig(current),
        ...patch,
      },
    };
    writeProjectConfigFile(configPath, next);
    return next;
  });
}
