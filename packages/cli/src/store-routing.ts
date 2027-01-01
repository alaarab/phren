import * as fs from "fs";
import * as path from "path";
import { checkoutLocation, containsFolder, realFolder } from "./git-worktree.js";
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

interface ProjectPlace {
  /** Preserve bare names for ordinary, unpinned projects. */
  project?: string;
  /** A launch can pin even a unique project. */
  qualified?: string;
  ambiguity?: string;
  pinned?: boolean;
  claim?: StoreEntry;
}

interface PlaceOptions {
  cwd?: string;
  profile?: string;
  /** A launch supplies its own hint, never the Hook process's environment. */
  pin?: string | null;
  /** A tool can explicitly name a project outside the current folder. */
  requested?: string;
  write?: boolean;
}

interface Copy {
  store: StoreEntry;
  name: string;
  ref: string;
}

/** One decision for launches, detection, reads and writes. A pin breaks a
 * tie between actual folder matches. A subscription only chooses a write
 * destination in the absence of any matching folder. */
export function projectPlace(root: string, options: PlaceOptions = {}): ProjectPlace {
  const { requested, profile, write } = options;
  const pin = options.pin === undefined ? process.env.PHREN_LAUNCH_PROJECT : options.pin;
  const stores = resolveAllStores(root, { requireComplete: write });
  if (requested?.includes("/")) return { project: requested, qualified: requested };
  // Every store has a global folder; without a store's name the owner's own is meant.
  if (requested === "global" || (requested && stores.length === 1)) return { project: requested };
  const { folder, boundary } = checkoutLocation(options.cwd ?? process.cwd());
  const copies: Copy[] = [];
  const best: Copy[] = [];
  let longest = -1;
  for (const store of stores) {
    if (store.available === false) continue;
    const dirs = store.role === "primary" && !pin ? getProjectDirs(store.path, profile) : getStoreProjectDirs(store);
    for (const dir of dirs) {
      const name = path.basename(dir);
      const copy = { store, name, ref: store.name + "/" + name };
      copies.push(copy);
      const source = getProjectSourcePath(store.path, name);
      let match = source;
      if (source && !containsFolder(source, folder)) {
        // Never probe a different machine's /home automount on macOS.
        match = process.platform === "darwin" && source.startsWith("/home/") ? undefined : realFolder(source);
      }
      // A nested repository is no part of the repository around it. A plain folder that holds repositories is still their project.
      if (!match || !containsFolder(match, folder) || (boundary && !containsFolder(boundary, match) && checkoutLocation(match).boundary)) {
        // This fallback matches a project name, not two paths. Only probe a source for that name.
        if (!boundary || path.basename(boundary).toLowerCase() !== name.toLowerCase() || (source && fs.existsSync(source))) continue;
        match = boundary;
      }
      if (match.length < longest) continue;
      if (match.length > longest) best.length = 0;
      longest = match.length;
      best.push(copy);
    }
  }

  const hinted = best.find(copy => copy.ref === pin);
  const name = requested ?? hinted?.name ?? best[0]?.name;
  if (!name) return {};
  const matching = best.filter(copy => copy.name === name);
  const named = copies.filter(copy => copy.name === name);
  const chosen = (hinted?.name === name ? hinted : undefined) ?? (matching.length === 1 ? matching[0] : undefined);
  if (!matching.length && requested) {
    const claims = stores.filter(store => store.role === "team" && store.projects?.includes(name));
    if (claims.length === 1) return { project: name, claim: claims[0] };
  }
  if (named.length > 1 && (!chosen || !isValidStoreName(chosen.store.name))) {
    const ambiguity = `Project "${name}" exists in multiple stores. Choose ${named.map(copy => copy.ref).join(" or ")}.`;
    if (write) throw new Error(`${PhrenError.AMBIGUOUS_MATCH}: ${ambiguity}`);
    return { project: name, ambiguity };
  }
  const qualified = chosen && isValidStoreName(chosen.store.name) ? chosen.ref : undefined;
  const pinned = !!chosen && chosen === hinted;
  // A name only one store has stays as it is everywhere: the store is needed to tell copies apart.
  return { project: qualified && named.length > 1 ? qualified : name, qualified, pinned };
}

export function launchedProject(phrenPath: string, cwd?: string): string | undefined {
  const { project } = projectPlace(phrenPath, { cwd });
  return project?.includes("/") ? project : undefined;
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

/** Resolve a write once, before checking permissions or changing a file. */
export function resolveProjectForWrite(phrenPath: string, input: string): ResolvedProject {
  const place = projectPlace(phrenPath, { requested: input, write: true });
  if (place.claim && (place.claim.available === false || !getProjectDirs(place.claim.path).some(dir => path.basename(dir) === input))) {
    throw new Error(`${PhrenError.PERMISSION_DENIED}: Project "${input}" is unavailable in store "${place.claim.name}".`);
  }
  const target = place.claim ? place.claim.name + "/" + input : place.project ?? input;
  const primary = target === "global" ? resolveAllStores(phrenPath).find((store) => store.role === "primary") : undefined;
  const own = primary && path.join(primary.path, target);
  const resolved = own && fs.existsSync(own) ? { store: primary, projectName: target, projectDir: own }
    : resolveProject(phrenPath, target, undefined, { includeGlobal: true });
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
