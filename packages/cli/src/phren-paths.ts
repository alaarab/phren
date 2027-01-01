import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";
import * as yaml from "js-yaml";
import { bootstrapPhrenDotEnv } from "./phren-dotenv.js";
import { homeDir } from "./home-paths.js";
import { PhrenError, isRecord, loadYamlDocument, RESERVED_PROJECT_DIR_NAMES } from "./phren-core.js";
import { errorMessage, isValidProjectName, safeProjectPath } from "./utils.js";
import { FINDINGS_FILENAME } from "./filenames.js";
import {
  findNearestPhrenPath,
  findWalkUpCandidate,
  isAcceptedWalkUpStore,
  readWalkUpAllowlist,
  ROOT_MANIFEST_FILENAME,
  walkUpAllowlistPath,
} from "./walk-up-store.js";
import { withFileLock } from "./governance/locks.js";

bootstrapPhrenDotEnv();

function stderrLog(msg: string) { try { process.stderr.write("[phren] " + msg + "\n"); } catch {} }

export type InstallMode = "shared" | "project-local";
export type SyncMode = "managed-git" | "workspace-git";

export interface PhrenRootManifest {
  version: 1;
  installMode: InstallMode;
  syncMode: SyncMode;
  workspaceRoot?: string;
  primaryProject?: string;
}

export interface InstallContext extends PhrenRootManifest {
  phrenPath: string;
}

export { findNearestPhrenPath, homeDir, ROOT_MANIFEST_FILENAME };

export function homePath(...parts: string[]): string {
  return path.join(homeDir(), ...parts);
}

export function expandHomePath(input: string): string {
  if (input === "~") return homeDir();
  if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(homeDir(), input.slice(2));
  return input;
}

export function defaultPhrenPath(): string {
  return expandHomePath(process.env.PHREN_PATH || homePath(".phren"));
}

export function rootManifestPath(phrenPath: string): string {
  return path.join(phrenPath, ROOT_MANIFEST_FILENAME);
}

export interface AtomicWriteOptions {
  /**
   * POSIX mode for the written file, applied to the temp file *before* the
   * rename. Callers writing secrets must pass this rather than chmod-ing after
   * the fact: a post-rename chmod leaves the file readable at the default
   * umask-derived mode (0644 on a stock install) for the whole write window,
   * which is exactly long enough for another local user to read it.
   */
  mode?: number;
}

/**
 * Windows refuses to replace a file another process holds open (an MCP server
 * or hook reading the same FINDINGS.md) with EPERM, EACCES or
 * EBUSY, where POSIX replaces it atomically. Readers hold it for
 * milliseconds, so retry briefly before giving up. bridge/protocol.ts does
 * the same for the Hook's async writes. `from` is a temp file: when the
 * rename fails for good it is removed, so no tmp file is left in the store.
 */
export function renameOverSync(from: string, to: string): void {
  const waiter = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try { return fs.renameSync(from, to); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (process.platform !== "win32" || attempt >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(code)) {
        try { fs.unlinkSync(from); } catch { /* never written, or already gone */ }
        throw error;
      }
      Atomics.wait(waiter, 0, 0, 5 * (attempt + 1));
    }
  }
}

export function atomicWriteText(filePath: string, content: string | Uint8Array, opts: AtomicWriteOptions = {}): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${crypto.randomUUID()}`;
  fs.writeFileSync(tmpPath, content, opts.mode !== undefined ? { mode: opts.mode } : undefined);
  try {
    // writeFileSync's mode is masked by umask, so re-assert it explicitly. The
    // temp name is unguessable and freshly created, so this happens before any
    // other process can have the file open under its final name.
    if (opts.mode !== undefined && process.platform !== "win32") fs.chmodSync(tmpPath, opts.mode);
    renameOverSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

/**
 * Create (or tighten) a directory that holds per-user private data — runtime
 * logs, session transcripts, credential stores.
 *
 * Plain `fs.mkdirSync(dir, { recursive: true })` yields 0755 under the stock
 * 0022 umask, which makes every file inside world-listable and world-readable
 * on a shared machine. Passing `mode` to mkdirSync is not enough on its own:
 * mkdirSync's mode applies only to directories it actually *creates*, so a
 * directory that some earlier code path already made at 0755 keeps that mode
 * forever. That is not hypothetical — `runtimeFile()` created `~/.phren/.runtime`
 * with no mode long before `auth/profiles.ts` ever asked for 0700, so the
 * credential directory shipped world-readable in practice.
 *
 * Only ever narrows: if the directory is already 0700 or tighter it is left
 * alone. Best-effort — a chmod failure (foreign filesystem, Windows) must not
 * break the caller, since the directory itself is usable either way.
 */
export function ensurePrivateDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") return dir;
  try {
    const current = fs.statSync(dir).mode & 0o777;
    if ((current & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  } catch {
    // best-effort hardening; the directory is still usable
  }
  return dir;
}

export function isInstallMode(value: unknown): value is InstallMode {
  return value === "shared" || value === "project-local";
}

function isSyncMode(value: unknown): value is SyncMode {
  return value === "managed-git" || value === "workspace-git";
}

function normalizeManifest(raw: unknown): PhrenRootManifest | null {
  if (!isRecord(raw)) return null;
  const version = Number(raw.version);
  const installMode = raw.installMode;
  const syncMode = raw.syncMode;
  if (version !== 1 || !isInstallMode(installMode) || !isSyncMode(syncMode)) return null;

  let workspaceRootRaw = typeof raw.workspaceRoot === "string" && raw.workspaceRoot.trim()
    ? raw.workspaceRoot.trim()
    : undefined;
  // Cross-platform path normalization: convert Windows backslashes to forward slashes
  // when reading on a non-Windows platform (e.g. manifest created on Windows, read on Linux).
  if (workspaceRootRaw && process.platform !== "win32") {
    workspaceRootRaw = workspaceRootRaw.replace(/\\/g, "/");
  }
  const workspaceRoot = workspaceRootRaw
    ? path.resolve(expandHomePath(workspaceRootRaw))
    : undefined;
  const primaryProject = typeof raw.primaryProject === "string" && raw.primaryProject.trim()
    ? raw.primaryProject.trim()
    : undefined;

  if (installMode === "project-local") {
    if (!workspaceRoot || !primaryProject || !isValidProjectName(primaryProject)) return null;
  }

  return {
    version: 1,
    installMode,
    syncMode,
    workspaceRoot,
    primaryProject,
  };
}

export function readRootManifest(phrenPath: string): PhrenRootManifest | null {
  const manifestFile = rootManifestPath(phrenPath);
  if (!fs.existsSync(manifestFile)) return null;
  try {
    const parsed = loadYamlDocument(fs.readFileSync(manifestFile, "utf8"), (text) => yaml.load(text, { schema: yaml.CORE_SCHEMA }));
    return normalizeManifest(parsed);
  } catch (err: unknown) {
    if ((process.env.PHREN_DEBUG)) stderrLog(`readRootManifest: ${errorMessage(err)}`);
    return null;
  }
}

export function writeRootManifest(phrenPath: string, manifest: PhrenRootManifest): void {
  const normalized = normalizeManifest(manifest);
  if (!normalized) {
    throw new Error(`${PhrenError.VALIDATION_ERROR}: invalid phren root manifest for ${phrenPath}`);
  }
  atomicWriteText(rootManifestPath(phrenPath), yaml.dump(normalized, { lineWidth: 1000 }));
}

export function resolveInstallContext(phrenPath: string): InstallContext {
  const resolvedPath = path.resolve(phrenPath);
  const manifest = readRootManifest(resolvedPath);
  if (!manifest) {
    throw new Error(`${PhrenError.NOT_FOUND}: phren root manifest not found: ${rootManifestPath(resolvedPath)}`);
  }
  return { phrenPath: resolvedPath, ...manifest };
}

function requireDirectory(resolved: string, label: string): string {
  if (!fs.existsSync(resolved)) {
    throw new Error(`${PhrenError.NOT_FOUND}: ${label} not found: ${resolved}`);
  }
  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error(`${PhrenError.VALIDATION_ERROR}: ${label} is not a directory: ${resolved}`);
  }
  return resolved;
}

function hasRootManifest(candidate: string): boolean {
  return fs.existsSync(rootManifestPath(candidate));
}

function hasInstallMarkers(candidate: string): boolean {
  return fs.existsSync(path.join(candidate, "machines.yaml"))
    || fs.existsSync(path.join(candidate, ".config"))
    || fs.existsSync(path.join(candidate, "global"));
}

function isPhrenRootCandidate(candidate: string): boolean {
  return hasRootManifest(candidate) || hasInstallMarkers(candidate);
}

export function acceptWalkUpStore(input?: string): string {
  const candidate = input === undefined ? findWalkUpCandidate() : path.resolve(expandHomePath(input));
  if (!candidate) throw new Error("No Phren store found above this folder.");
  const resolved = fs.realpathSync(candidate);
  if (!hasRootManifest(resolved)) throw new Error(`No Phren root manifest at ${resolved}`);
  updateWalkUpAllowlist(stores => {
    if (stores.has(resolved)) return false;
    stores.add(resolved);
    return true;
  });
  lazyPhrenPath = undefined;
  return resolved;
}

export function forgetWalkUpStore(input: string): boolean {
  const requested = path.resolve(expandHomePath(input));
  let resolved = requested;
  try { resolved = fs.realpathSync(requested); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const removed = updateWalkUpAllowlist(stores => stores.delete(requested) || stores.delete(resolved));
  lazyPhrenPath = undefined;
  return removed;
}

function updateWalkUpAllowlist(update: (stores: Set<string>) => boolean): boolean {
  const file = walkUpAllowlistPath();
  ensurePrivateDir(path.dirname(file));
  return withFileLock(file, () => {
    const stores = new Set(readWalkUpAllowlist(file));
    if (!update(stores)) return false;
    atomicWriteText(file, JSON.stringify([...stores].sort(), null, 2) + "\n", { mode: 0o600 });
    return true;
  });
}

function sharedRootCandidate(): string {
  return homePath(".phren");
}

export function findPhrenPath(): string | null {
  const envVal = process.env.PHREN_PATH?.trim();
  if (envVal) {
    const resolved = path.resolve(expandHomePath(envVal));
    // A registered team store may have only projects and its own stores.yaml.
    if (envVal === process.env.PHREN_LAUNCH_STORE && fs.existsSync(path.join(resolved, "stores.yaml"))) return resolved;
    return isPhrenRootCandidate(resolved) ? resolved : null;
  }
  const nearest = findNearestPhrenPath();
  if (nearest) return nearest;
  const shared = sharedRootCandidate();
  return isPhrenRootCandidate(shared) ? shared : null;
}

export function ensurePhrenPath(): string {
  const existing = findPhrenPath();
  if (existing) return existing;
  const defaultPath = sharedRootCandidate();
  fs.mkdirSync(defaultPath, { recursive: true });
  writeRootManifest(defaultPath, {
    version: 1,
    installMode: "shared",
    syncMode: "managed-git",
  });
  return defaultPath;
}

export function findPhrenPathWithArg(arg?: string): string {
  if (arg) {
    const resolved = requireDirectory(path.resolve(expandHomePath(arg)), "phren path");
    if (!hasRootManifest(resolved)) {
      throw new Error(`${PhrenError.NOT_FOUND}: phren root manifest not found: ${rootManifestPath(resolved)}`);
    }
    return resolved;
  }
  const existing = findPhrenPath();
  if (existing) return existing;
  throw new Error(`${PhrenError.NOT_FOUND}: phren root not found. Run 'phren init'.`);
}

export function isProjectLocalMode(phrenPath: string): boolean {
  try {
    return resolveInstallContext(phrenPath).installMode === "project-local";
  } catch {
    return false;
  }
}

// Centralized runtime path helpers. All ephemeral/runtime files go in
// subdirectories to keep the phren root clean.
export function runtimeDir(phrenPath: string): string {
  return path.join(phrenPath, ".runtime");
}

/** Unlink a file, ignoring ENOENT. Rethrows any other error. */
export function tryUnlink(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

export function sessionsDir(phrenPath: string): string {
  return path.join(phrenPath, ".sessions");
}

// `.runtime` holds debug.log, hook-errors.log, memory-usage.log,
// lookup-events.jsonl and the auth profile store — i.e. verbatim knowledge-base
// content plus plaintext API keys. It is per-user runtime state, never shared,
// so it gets 0700. Because ensurePrivateDir also tightens a directory that
// already exists, this repairs the 0755 `.runtime` that shipped installs have.
const runtimeDirsMade = new Set<string>();
export function runtimeFile(phrenPath: string, name: string): string {
  const dir = runtimeDir(phrenPath);
  if (!runtimeDirsMade.has(dir)) {
    ensurePrivateDir(dir);
    runtimeDirsMade.add(dir);
  }
  return path.join(dir, name);
}

/**
 * Per-user root for the FTS snapshot cache: `os.tmpdir()/phren-fts-<uid>`.
 *
 * Canonical definition of the path lives here, with every other phren path
 * helper. `shared/index.ts` currently has its own private copy — see
 * ensureFtsCacheRootPrivate() for why that matters and what still needs to
 * change there.
 */
export function ftsCacheRoot(): string {
  let userSuffix: string;
  try {
    userSuffix = String(os.userInfo().uid);
  } catch {
    userSuffix = crypto.createHash("sha1").update(homeDir()).digest("hex").slice(0, 12);
  }
  return path.join(os.tmpdir(), `phren-fts-${userSuffix}`);
}

/**
 * Make the FTS snapshot cache root private, creating it if needed.
 *
 * The snapshot is a SQLite export of the *entire* indexed store — the full
 * text of every finding, note, task and reference doc. It was being written
 * as an 0644 file inside an 0755 directory:
 *
 *   drwxr-xr-x  $TMPDIR/phren-fts-501
 *   -rw-r--r--  $TMPDIR/phren-fts-501/<storeKey>/<hash>.db
 *
 * On macOS `os.tmpdir()` is a per-user `/var/folders/…/T` at 0700, which is
 * the only reason this is not already a leak there. On Linux and WSL
 * `os.tmpdir()` is `/tmp` — mode 1777, world-readable — so any local account
 * can read another user's whole knowledge base. phren ships cross-platform on
 * npm, so that is a live exposure, not a theoretical one.
 *
 * A 0700 root closes it completely: POSIX denies traversal into the directory,
 * so the modes of the per-store subdirectory and the .db files inside it stop
 * being reachable at all. Called once per process from the CLI and MCP-server
 * entrypoints, which both creates it correctly on a clean machine and repairs
 * the 0755 root on machines that already have one.
 *
 * Still worth doing for defence in depth, in the file that actually writes
 * them: `shared/index.ts` should pass `{ recursive: true, mode: 0o700 }` to
 * the `fs.mkdirSync(cacheDir, …)` calls and `{ mode: 0o600 }` to the
 * `fs.writeFileSync(cacheFile, db.export())` calls. That file is owned by
 * another change in flight, so it is reported rather than edited here.
 */
export function ensureFtsCacheRootPrivate(): string {
  try {
    return ensurePrivateDir(ftsCacheRoot());
  } catch {
    // Never let cache hardening break startup; the cache itself is optional.
    return ftsCacheRoot();
  }
}

export function installPreferencesFile(phrenPath: string): string {
  return path.join(runtimeDir(phrenPath), "install-preferences.json");
}

export function runtimeHealthFile(phrenPath: string): string {
  return path.join(runtimeDir(phrenPath), "runtime-health.json");
}

export function shellStateFile(phrenPath: string): string {
  return path.join(runtimeDir(phrenPath), "shell-state.json");
}

export function sessionMetricsFile(phrenPath: string): string {
  return path.join(runtimeDir(phrenPath), "session-metrics.json");
}

export function memoryScoresFile(phrenPath: string): string {
  return path.join(runtimeDir(phrenPath), "memory-scores.json");
}

export function memoryUsageLogFile(phrenPath: string): string {
  return path.join(runtimeDir(phrenPath), "memory-usage.log");
}

/**
 * Live "lookup events" log: one JSONL entry per memory a search lands on.
 * Distinct from memory-usage.log (injection scoring) — this feed powers the
 * real-time activity surfaces in the web UI and the VS Code extension.
 */
export function lookupEventsLogFile(phrenPath: string): string {
  return path.join(runtimeDir(phrenPath), "lookup-events.jsonl");
}

// `.sessions` holds session transcripts and per-session message artifacts —
// raw conversation content. Same treatment as `.runtime`.
export function sessionMarker(phrenPath: string, name: string): string {
  const dir = ensurePrivateDir(sessionsDir(phrenPath));
  return path.join(dir, name);
}

// Debug logging is best-effort and only writes when a phren root already exists.
export function debugLog(msg: string): void {
  if (!(process.env.PHREN_DEBUG)) return;
  try {
    const phrenPath = findPhrenPath();
    if (!phrenPath) return;
    const logFile = runtimeFile(phrenPath, "debug.log");
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {
    // debug log is best-effort; logging errors about logging would recurse
  }
}

/** Always-on structured error log (no PHREN_DEBUG gate). */
export function errorLog(tool: string, msg: string): void {
  try {
    const phrenPath = findPhrenPath();
    if (!phrenPath) return;
    const logFile = runtimeFile(phrenPath, "debug.log");
    const line = JSON.stringify({ ts: new Date().toISOString(), level: "error", tool, message: msg });
    fs.appendFileSync(logFile, line + "\n");
  } catch {
    // Logging must never throw
  }
}

/**
 * Truncate an append-only .jsonl to its last `keepLines` lines once it exceeds
 * `maxBytes`. Best-effort: any IO error (including ENOENT) is ignored so callers
 * never fail on rotation.
 */
export function rotateJsonlIfLarge(filePath: string, maxBytes = 2_000_000, keepLines = 2000): void {
  try {
    if (fs.statSync(filePath).size <= maxBytes) return;
    const lines = fs.readFileSync(filePath, "utf-8").split("\n");
    fs.writeFileSync(filePath, lines.slice(-keepLines).join("\n"));
  } catch {
    // no file yet or IO error — nothing to rotate
  }
}

export function appendIndexEvent(phrenPath: string, event: Record<string, unknown>): void {
  try {
    const file = runtimeFile(phrenPath, "index-events.jsonl");
    rotateJsonlIfLarge(file);
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
  } catch (err: unknown) {
    if ((process.env.PHREN_DEBUG)) stderrLog(`appendIndexEvent: ${errorMessage(err)}`);
  }
}

/** Resolve the canonical findings file for a project directory. */
export function resolveFindingsPath(projectDir: string): string | undefined {
  const findingsPath = path.join(projectDir, FINDINGS_FILENAME);
  if (fs.existsSync(findingsPath)) return findingsPath;
  return undefined;
}

function isProjectDirEntry(entry: fs.Dirent): boolean {
  return entry.isDirectory()
    && !entry.name.startsWith(".")
    && !entry.name.endsWith(".archived")
    && !RESERVED_PROJECT_DIR_NAMES.has(entry.name);
}

// Like isProjectDirEntry, but also rejects names that would fail downstream
// validation (e.g. uppercase). These dirs exist on disk but can't be read by
// the UI or CLI read paths, so enumeration surfaces must skip them. Collision
// detection still uses isProjectDirEntry so we can *see* the stragglers.
function isIndexableProjectEntry(entry: fs.Dirent): boolean {
  return isProjectDirEntry(entry) && isValidProjectName(entry.name);
}

// Project directories whose names exist on disk but fail isValidProjectName.
// Used by `phren doctor` to surface silent half-working state.
export function listInvalidProjectDirs(phrenPath: string): string[] {
  try {
    return fs.readdirSync(phrenPath, { withFileTypes: true })
      .filter((entry) => isProjectDirEntry(entry) && !isValidProjectName(entry.name))
      .map((entry) => entry.name);
  } catch (err: unknown) {
    if ((process.env.PHREN_DEBUG)) stderrLog(`listInvalidProjectDirs: ${errorMessage(err)}`);
    return [];
  }
}

export function normalizeProjectNameForCreate(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * The single source of truth for turning a source directory into a project
 * slug. Previously copy-pasted at five call sites, which is how the same repo
 * could end up registered twice under near-identical names.
 *
 * Runs of non-slug characters collapse to one hyphen and leading/trailing
 * hyphens are trimmed, so `My.App`, `My..App` and `My App` all yield `my-app`
 * instead of the old `my-app` / `my--app` / `my-app` split.
 */
export function projectSlugFromPath(sourcePath: string): string {
  return path.basename(path.resolve(sourcePath))
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Collapse a project name to the key used for duplicate detection: lowercase
 * with every separator removed. `MyProject`, `myproject` and
 * `my-project` all map to `myproject`, so the second spelling of a
 * repo can be recognized as the project that already exists.
 */
export function canonicalProjectKey(name: string): string {
  return name.trim().toLowerCase().replace(/[\s_-]+/g, "");
}

export function findProjectNameCaseInsensitive(phrenPath: string, name: string): string | null {
  const needle = name.toLowerCase();
  try {
    for (const entry of fs.readdirSync(phrenPath, { withFileTypes: true })) {
      if (!isProjectDirEntry(entry)) continue;
      if (entry.name.toLowerCase() === needle) return entry.name;
    }
  } catch (err: unknown) {
    if ((process.env.PHREN_DEBUG)) stderrLog(`findProjectNameCaseInsensitive: ${errorMessage(err)}`);
  }
  return null;
}

/**
 * Existing project directories whose name canonicalizes to the same key as
 * `name` (see {@link canonicalProjectKey}). Exact matches are returned first so
 * callers can prefer them.
 */
export function findProjectNamesByCanonicalKey(phrenPath: string, name: string): string[] {
  const needle = canonicalProjectKey(name);
  if (!needle) return [];
  const matches: string[] = [];
  try {
    for (const entry of fs.readdirSync(phrenPath, { withFileTypes: true })) {
      if (!isProjectDirEntry(entry)) continue;
      if (canonicalProjectKey(entry.name) === needle) matches.push(entry.name);
    }
  } catch (err: unknown) {
    if ((process.env.PHREN_DEBUG)) stderrLog(`findProjectNamesByCanonicalKey: ${errorMessage(err)}`);
  }
  return matches.sort((a, b) => (a === name ? -1 : b === name ? 1 : a.localeCompare(b)));
}

export function findArchivedProjectNameCaseInsensitive(phrenPath: string, name: string): string | null {
  const needle = name.toLowerCase();
  try {
    for (const entry of fs.readdirSync(phrenPath, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.endsWith(".archived")) continue;
      const archivedName = entry.name.slice(0, -".archived".length);
      if (archivedName.toLowerCase() === needle) return archivedName;
    }
  } catch (err: unknown) {
    if ((process.env.PHREN_DEBUG)) stderrLog(`findArchivedProjectNameCaseInsensitive: ${errorMessage(err)}`);
  }
  return null;
}

function getLocalProjectDirs(phrenPath: string, manifest: PhrenRootManifest): string[] {
  const primaryProject = manifest.primaryProject;
  if (!primaryProject || !isValidProjectName(primaryProject)) return [];
  const projectPath = safeProjectPath(phrenPath, primaryProject);
  if (!projectPath || !fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) return [];
  const visible = fs.readdirSync(phrenPath, { withFileTypes: true }).filter(isIndexableProjectEntry).map((entry) => entry.name);
  if (visible.length !== 1 || visible[0] !== primaryProject) return [];
  return [projectPath];
}

// Figure out which project directories to index.
export function getProjectDirs(phrenPath: string, profile?: string, options?: { throwOnScanError?: boolean }): string[] {
  const manifest = readRootManifest(phrenPath);
  if (manifest?.installMode === "project-local") {
    return getLocalProjectDirs(phrenPath, manifest);
  }

  if (profile) {
    if (!isValidProjectName(profile)) {
      errorLog("getProjectDirs", `${PhrenError.VALIDATION_ERROR}: Invalid PHREN_PROFILE value: ${profile}`);
      return [];
    }
    const profilePath = path.join(phrenPath, "profiles", `${profile}.yaml`);
    if (!fs.existsSync(profilePath)) {
      errorLog("getProjectDirs", `${PhrenError.FILE_NOT_FOUND}: Profile file not found: ${profilePath}`);
      return [];
    }
    try {
      const data = loadYamlDocument(fs.readFileSync(profilePath, "utf-8"), (text) => yaml.load(text, { schema: yaml.CORE_SCHEMA }));
      const projects = isRecord(data) ? data.projects : undefined;
      if (!Array.isArray(projects)) {
        errorLog("getProjectDirs", `${PhrenError.MALFORMED_YAML}: Profile YAML missing valid "projects" array: ${profilePath}`);
        return [];
      }
      const listed = projects
        .map((p: unknown) => {
          const name = String(p);
          if (!isValidProjectName(name)) {
            errorLog("getProjectDirs", `${PhrenError.VALIDATION_ERROR}: Skipping invalid project name in profile: ${name}`);
            return null;
          }
          return safeProjectPath(phrenPath, name);
        })
        .filter((p): p is string => p !== null && fs.existsSync(p));

      const sharedDirs = ["shared", "org"]
        .map((name) => safeProjectPath(phrenPath, name))
        .filter((p): p is string => Boolean(p && fs.existsSync(p) && fs.statSync(p).isDirectory()));

      return [...new Set([...listed, ...sharedDirs])];
    } catch (err: unknown) {
      if ((process.env.PHREN_DEBUG)) stderrLog(`getProjectDirs yamlParse: ${errorMessage(err)}`);
      errorLog("getProjectDirs", `${PhrenError.MALFORMED_YAML}: Malformed profile YAML: ${profilePath}`);
      return [];
    }
  }

  try {
    return fs.readdirSync(phrenPath, { withFileTypes: true })
      .filter(isIndexableProjectEntry)
      .map((entry) => path.join(phrenPath, entry.name));
  } catch (err: unknown) {
    if (options?.throwOnScanError) throw err;
    if ((process.env.PHREN_DEBUG)) stderrLog(`getProjectDirs: ${errorMessage(err)}`);
    return [];
  }
}

/** Claude's own memory directory is indexed only when asked: by default phren indexes phren. */
export function nativeMemoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PHREN_FEATURE_NATIVE_MEMORY?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

// Collect MEMORY*.md files from native agent memory locations (~/.claude/projects/*/memory/)
export function collectNativeMemoryFiles(): Array<{ project: string; file: string; fullPath: string }> {
  const claudeProjectsDir = homePath(".claude", "projects");
  if (!fs.existsSync(claudeProjectsDir)) return [];

  const results: Array<{ project: string; file: string; fullPath: string }> = [];
  try {
    for (const entry of fs.readdirSync(claudeProjectsDir)) {
      const memDir = path.join(claudeProjectsDir, entry, "memory");
      if (!fs.existsSync(memDir)) continue;
      for (const file of fs.readdirSync(memDir)) {
        if (!file.endsWith(".md") || file === "MEMORY.md") continue;
        const fullPath = path.join(memDir, file);
        const match = file.match(/^MEMORY-(.+)\.md$/);
        const project = match ? match[1] : `native:${entry}`;
        results.push({ project, file, fullPath });
      }
    }
  } catch (err: unknown) {
    if ((process.env.PHREN_DEBUG)) stderrLog(`collectNativeMemoryFiles: ${errorMessage(err)}`);
  }
  return results;
}

function pushFileToken(parts: string[], filePath: string): void {
  try {
    const stat = fs.statSync(filePath);
    if (stat.isFile()) parts.push(`${filePath}:${stat.mtimeMs}:${stat.size}`);
  } catch {
    parts.push(`${filePath}:missing`);
  }
}

export function statFileOrDirectory(filePath: string, followSymlinks = true): fs.Stats | undefined {
  try {
    const entry = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!entry?.isSymbolicLink()) return entry?.isFile() || entry?.isDirectory() ? entry : undefined;
    const target = fs.statSync(filePath, { throwIfNoEntry: false });
    if (target?.isFile() || target?.isDirectory()) return followSymlinks ? target : undefined;
    debugLog(`Skipping symlink with no file or directory target: ${filePath}`);
  } catch (err: unknown) {
    debugLog(`Skipping unreadable scan path ${filePath}: ${errorMessage(err)}`);
  }
  return undefined;
}

function pushDirTokens(parts: string[], dirPath: string): void {
  if (!statFileOrDirectory(dirPath)?.isDirectory()) {
    parts.push(`${dirPath}:missing`);
    return;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      pushDirTokens(parts, fullPath);
      continue;
    }
    const stat = statFileOrDirectory(fullPath);
    if (stat) parts.push(`${fullPath}:${stat.mtimeMs}:${stat.size}`);
  }
}

export function computePhrenLiveStateToken(phrenPath: string, options: { projectDirs?: string[]; includeJournals?: boolean } = {}): string {
  const parts: string[] = [];
  const projectDirs = options.projectDirs ?? getProjectDirs(phrenPath);
  const manifest = readRootManifest(phrenPath);

  for (const projectDir of projectDirs) {
    const project = path.basename(projectDir);
    parts.push(`project:${project}`);
    for (const file of ["AGENTS.md", "summary.md", FINDINGS_FILENAME, "review.md", "truths.md", "topic-config.json", "phren.project.yaml"]) {
      pushFileToken(parts, path.join(projectDir, file));
    }
    if (options.includeJournals) pushDirTokens(parts, path.join(projectDir, "journal"));
    pushDirTokens(parts, path.join(projectDir, "reference"));
    pushDirTokens(parts, path.join(projectDir, "skills"));
    pushDirTokens(parts, path.join(projectDir, ".claude", "skills"));
  }

  if (manifest?.installMode === "shared") {
    pushDirTokens(parts, path.join(phrenPath, "profiles"));
  }
  pushDirTokens(parts, path.join(phrenPath, "global", "skills"));
  pushFileToken(parts, path.join(phrenPath, ".config", "access-control.json"));
  pushFileToken(parts, rootManifestPath(phrenPath));
  pushFileToken(parts, runtimeHealthFile(phrenPath));
  pushFileToken(parts, runtimeFile(phrenPath, "audit.log"));
  pushFileToken(parts, memoryUsageLogFile(phrenPath));
  pushFileToken(parts, installPreferencesFile(phrenPath));

  if (manifest?.installMode === "shared") {
    pushDirTokens(parts, homePath(".github", "hooks"));
    pushFileToken(parts, homePath(".cursor", "hooks.json"));
  }

  return parts.sort().join("|");
}

let lazyPhrenPath: { path: string; override: string | undefined; walkUp: boolean } | undefined;

export function getPhrenPath(): string {
  const override = process.env.PHREN_PATH;
  if (!lazyPhrenPath || lazyPhrenPath.override !== override
      || (lazyPhrenPath.walkUp && !isAcceptedWalkUpStore(lazyPhrenPath.path))) {
    const existing = findPhrenPath();
    if (!existing) throw new Error(`${PhrenError.NOT_FOUND}: phren root not found. Run 'phren init'.`);
    lazyPhrenPath = { path: existing, override, walkUp: !override?.trim() && existing !== sharedRootCandidate() };
  }
  return lazyPhrenPath.path;
}

export function qualityMarkers(phrenPathLocal: string): { done: string; lock: string } {
  const today = new Date().toISOString().slice(0, 10);
  return {
    done: runtimeFile(phrenPathLocal, `quality-${today}`),
    lock: runtimeFile(phrenPathLocal, `quality-${today}.lock`),
  };
}
