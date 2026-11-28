import * as fs from "fs";
import * as path from "path";
import { errorMessage } from "../utils.js";
// The coding agent (@phren/agent) imports the sessions directory from here.
export { sessionsDir } from "../phren-paths.js";
import { atomicWriteText } from "../phren-paths.js";

/**
 * Write JSON to a file atomically using temp-file + rename.
 * Ensures the parent directory exists before writing.
 */
export function atomicWriteJson(filePath: string, data: unknown): void {
  atomicWriteText(filePath, JSON.stringify(data, null, 2) + "\n");
}

// ── Session state types & helpers (shared between MCP tools and hooks) ───────

export interface SessionState {
  sessionId: string;
  project?: string;
  agentScope?: string;
  startedAt: string;
  endedAt?: string;
  summary?: string;
  findingsAdded: number;
  /** When true, this session was created by a lifecycle hook, not an explicit MCP call. */
  hookCreated?: boolean;
  /** When true, this session was created by the coding agent runtime. */
  agentCreated?: boolean;
}

export function runtimeSessionsDir(phrenPath: string): string {
  const dir = path.join(phrenPath, ".runtime", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export const GENERATED_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A session id is one plain name. phren's own are UUIDs; one handed in by a
 * tool call is used only in this shape, so the file it names is always
 * inside the sessions folder. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID.test(value);
}

/** `session-<id><suffix>.json` in the sessions folder. Throws for anything
 * that is not a session id; callers taking an id from outside check first. */
export function sessionFileForId(phrenPath: string, sessionId: string, suffix = ""): string {
  if (!isSessionId(sessionId)) throw new Error("That is not a session id.");
  return path.join(runtimeSessionsDir(phrenPath), `session-${sessionId}${suffix}.json`);
}

export function isSessionStateFileName(name: string): boolean {
  return name.startsWith("session-") &&
    name.endsWith(".json") &&
    !name.endsWith("-messages.json");
}

export function readSessionStateFile(file: string): SessionState | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (err: unknown) {
    // ENOENT is expected for missing files — only log other errors
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      debugError("readSessionStateFile", err);
    }
    return null;
  }
}

export function writeSessionStateFile(file: string, state: SessionState): void {
  atomicWriteJson(file, state);
}

/**
 * Log an error to stderr when PHREN_DEBUG is enabled.
 * Centralises the repeated `if (PHREN_DEBUG) stderr.write(...)` pattern.
 */
export function debugError(scope: string, err: unknown): void {
  if (process.env.PHREN_DEBUG) {
    process.stderr.write(
      `[phren] ${scope}: ${errorMessage(err)}\n`,
    );
  }
}

interface SessionFileEntry<T> {
  fullPath: string;
  data: T;
  mtimeMs: number;
}

/**
 * Enumerate all `session-*.json` files under `dir`, parse each one via `parse`,
 * and keep entries where `filter` returns true.
 *
 * Returns an array of `{ fullPath, data, mtimeMs }` sorted newest-mtime-first.
 * `includeMtime` controls whether `fs.statSync` is called (some callers don't need it).
 */
export function scanSessionFiles<T>(
  dir: string,
  parse: (filePath: string) => T | null,
  filter: (data: T, fullPath: string) => boolean,
  opts?: { includeMtime?: boolean; errorScope?: string },
): SessionFileEntry<T>[] {
  const includeMtime = opts?.includeMtime ?? true;
  const errorScope = opts?.errorScope ?? "scanSessionFiles";

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err: unknown) {
    debugError(`${errorScope} readdir`, err);
    return [];
  }

  const results: SessionFileEntry<T>[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !isSessionStateFileName(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    try {
      const data = parse(fullPath);
      if (data === null) continue;
      if (!filter(data, fullPath)) continue;
      let mtimeMs = 0;
      if (includeMtime) {
        try { mtimeMs = fs.statSync(fullPath).mtimeMs; } catch { /* keep 0 */ }
      }
      results.push({ fullPath, data, mtimeMs });
    } catch (err: unknown) {
      debugError(`${errorScope} entry`, err);
    }
  }

  if (includeMtime) {
    results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  return results;
}
