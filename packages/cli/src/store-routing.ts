import * as fs from "fs";
import * as path from "path";
import { resolveRepoRootForPath } from "./git-worktree.js";
import { getProjectSourcePath } from "./project-config.js";
import { getProjectDirs } from "./phren-paths.js";
import { PhrenError } from "./phren-core.js";
import { isValidProjectName, safeProjectPath } from "./utils.js";
import { canPushStore, getStoreProjectDirs, resolveAllStores, type StoreEntry } from "./store-registry.js";

// ── Types ────────────────────────────────────────────────────────────────────

export interface ResolvedProject {
  store: StoreEntry;
  projectName: string;
  projectDir: string;
}

export interface ParsedProjectRef {
  storeName?: string;
  projectName: string;
}

// ── Parsing ──────────────────────────────────────────────────────────────────

/**
 * Parse a project reference that may be store-qualified.
 *
 * "forge"          → { projectName: "forge" }
 * "forge-team/forge" → { storeName: "forge-team", projectName: "forge" }
 */
export function parseStoreQualified(input: string): ParsedProjectRef {
  const trimmed = input.trim();
  const slashIdx = trimmed.indexOf("/");

  if (slashIdx === -1) {
    return { projectName: trimmed };
  }

  const storeName = trimmed.slice(0, slashIdx);
  const projectName = trimmed.slice(slashIdx + 1);

  // Only treat as store-qualified if both parts are valid names
  if (storeName && projectName && !projectName.includes("/")) {
    return { storeName, projectName };
  }

  // Malformed — treat whole thing as project name (will fail validation later)
  return { projectName: trimmed };
}

/** Bare names remain valid before creation. A qualified read must resolve to a registered project. */
export function isProjectReference(root: string, ref: string): boolean {
  return isValidProjectName(ref) || (ref.includes("/") && storeAwareProjectPath(root, ref) !== null);
}

/** A child process inherits the launch environment even when it starts in
 * another checkout. Only the selected store's registered folder and its
 * worktrees may use the pin. Never infer ownership from a bare name. */
export function launchedProject(phrenPath: string, cwd?: string): string | undefined {
  const ref = process.env.PHREN_LAUNCH_PROJECT;
  if (!ref || !parseStoreQualified(ref).storeName) return undefined;
  try {
    const { store, projectName } = resolveProject(phrenPath, ref, undefined, { subscribedOnly: true });
    const source = getProjectSourcePath(store.path, projectName);
    if (!source) return undefined;
    const root = fs.realpathSync.native(source);
    const belongs = (folder: string) => {
      const actual = fs.realpathSync.native(folder);
      return actual === root || actual.startsWith(root + path.sep) || resolveRepoRootForPath(actual) === root;
    };
    const current = process.cwd();
    if (!belongs(current) || (cwd && cwd !== current && !belongs(cwd))) return undefined;
    return ref;
  } catch {
    // The store or checkout may have disappeared since launch.
    return undefined;
  }
}

// ── Resolution ───────────────────────────────────────────────────────────────

/**
 * Resolve a project reference to a specific store + directory.
 *
 * Resolution rules:
 * 1. If store-qualified ("store/project"), find that store and project within it
 * 2. If bare ("project"), scan all readable stores for a matching project dir
 * 3. Exactly one match → return it
 * 4. Zero matches → throw NOT_FOUND
 * 5. Multiple matches → throw VALIDATION_ERROR with disambiguation message
 */
export function resolveProject(
  phrenPath: string,
  input: string,
  profile?: string,
  options: { subscribedOnly?: boolean; includeGlobal?: boolean } = {},
): ResolvedProject {
  const ref = input.trim();
  if (/^\.{1,2}[\\/]/.test(ref)) {
    throw new Error(`${PhrenError.VALIDATION_ERROR}: Invalid project name: "${ref}"`);
  }
  const { storeName, projectName } = parseStoreQualified(ref);

  if (!isValidProjectName(projectName)) {
    throw new Error(`${PhrenError.VALIDATION_ERROR}: Invalid project name: "${projectName}"`);
  }

  if (storeName && !isValidStoreName(storeName)) {
    throw new Error(`${PhrenError.VALIDATION_ERROR}: Invalid store name: "${storeName}"`);
  }

  const stores = resolveAllStores(phrenPath);

  // Store-qualified: find exact store
  if (storeName) {
    const store = stores.find((s) => s.name === storeName);
    if (!store) {
      const available = stores.map((s) => s.name).join(", ");
      throw new Error(`${PhrenError.NOT_FOUND}: Store "${storeName}" not found. Available: ${available}`);
    }

    const projectDir = findProjectInStore(store, projectName, profile, options);
    if (!projectDir) {
      throw new Error(`${PhrenError.NOT_FOUND}: Project "${projectName}" not found in store "${storeName}"`);
    }

    return { store, projectName, projectDir };
  }

  // Bare project: scan all stores
  const matches: ResolvedProject[] = [];
  for (const store of stores) {
    const projectDir = findProjectInStore(store, projectName, profile, options);
    if (projectDir) {
      matches.push({ store, projectName, projectDir });
    }
  }

  if (matches.length === 1) return matches[0];

  if (matches.length === 0) {
    throw new Error(`${PhrenError.NOT_FOUND}: Project "${projectName}" not found in any store`);
  }

  // Ambiguous — multiple stores have this project
  const storeNames = matches.map((m) => `${m.store.name}/${projectName}`).join(", ");
  throw new Error(
    `${PhrenError.VALIDATION_ERROR}: Project "${projectName}" exists in multiple stores. ` +
    `Use store-qualified name to disambiguate: ${storeNames}`,
  );
}

/**
 * Where a change to a project goes: the primary store's copy of a bare name, as reads prefer, else the one
 * store that has the project. Throws when that store only receives changes, and when the list of stores
 * cannot be fully read, so a change never lands in the wrong store.
 */
export function resolveProjectForWrite(phrenPath: string, input: string): ResolvedProject {
  const stores = resolveAllStores(phrenPath, { requireComplete: true });
  const { storeName, projectName } = parseStoreQualified(input);
  const primary = storeName ? undefined : stores.find((s) => s.role === "primary");
  const primaryDir = primary && safeProjectPath(primary.path, projectName);
  const resolved = primaryDir && isValidProjectName(projectName) && fs.existsSync(primaryDir)
    ? { store: primary, projectName, projectDir: primaryDir }
    : resolveProject(phrenPath, input);
  if (!canPushStore(resolved.store)) throw new Error(`${PhrenError.PERMISSION_DENIED}: Store "${resolved.store.name}" is read-only.`);
  return resolved;
}

/**
 * List all projects across all readable stores.
 * Returns entries with store context for display.
 */
export function listAllProjects(
  phrenPath: string,
  profile?: string,
  options: { includeGlobal?: boolean } = {},
): Array<{ store: StoreEntry; projectName: string; projectDir: string }> {
  const stores = resolveAllStores(phrenPath);
  const results: Array<{ store: StoreEntry; projectName: string; projectDir: string }> = [];

  for (const store of stores) {
    const dirs = getProjectDirs(store.path, store.role === "primary" ? profile : undefined);
    const global = options.includeGlobal ? globalDirectory(store) : null;
    if (global && !dirs.includes(global)) dirs.unshift(global);
    for (const dir of dirs) {
      const projectName = path.basename(dir);
      results.push({ store, projectName, projectDir: dir });
    }
  }

  return results;
}

/**
 * Store-aware variant of safeProjectPath for callers holding the primary store
 * root: when the project directory does not exist in `phrenPath`, resolve the
 * owning store from the registry and build the path under it instead. Falls
 * back to the (nonexistent) primary-store path when the project is in no store
 * or is ambiguous, so callers' existing not-found handling fires unchanged.
 */
export function storeAwareProjectPath(phrenPath: string, project: string, ...segments: string[]): string | null {
  if (project.includes("/")) {
    try {
      const target = resolveProject(phrenPath, project, undefined, { subscribedOnly: true });
      return safeProjectPath(target.store.path, target.projectName, ...segments);
    } catch { return null; }
  }
  let root = phrenPath;
  const primaryDir = safeProjectPath(phrenPath, project);
  if (!primaryDir) return null;
  if (!fs.existsSync(primaryDir)) {
    try {
      root = resolveProject(phrenPath, project).store.path;
    } catch {
      // keep the primary root
    }
  }
  return safeProjectPath(root, project, ...segments);
}

// ── Internal helpers ─────────────────────────────────────────────────────────

const STORE_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

export function isValidStoreName(name: string): boolean {
  return STORE_NAME_PATTERN.test(name);
}

function findProjectInStore(
  store: StoreEntry,
  projectName: string,
  profile: string | undefined,
  options: { subscribedOnly?: boolean; includeGlobal?: boolean },
): string | null {
  if (!fs.existsSync(store.path)) return null;
  if (projectName === "global" && options.includeGlobal) return globalDirectory(store);

  const dirs = options.subscribedOnly && store.role !== "primary"
    ? getStoreProjectDirs(store)
    : getProjectDirs(store.path, store.role === "primary" ? profile : undefined);
  for (const dir of dirs) {
    if (path.basename(dir) === projectName) return dir;
  }

  return null;
}

function globalDirectory(store: StoreEntry): string | null {
  const dir = safeProjectPath(store.path, "global");
  return dir && fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? dir : null;
}
