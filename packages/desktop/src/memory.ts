// A read/write mirror of any computer's Phren store for the Memory section and
// the graph. "This computer" reads the real store; a remote computer keeps a
// sha-addressed mirror under the cache dir, laid out exactly as the store's
// paths, so the daemon can use the CLI's own parsers and mutators on it and
// upload back only the files a mutation changed.
import { createHash, randomUUID } from "node:crypto";
import { parseSchedule, parseScheduleDocument, readScheduleDocument, serializeScheduleDocument, withScheduleLock, writeScheduleDocument, type Schedule } from "@phren/cli/client/schedule-format";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  FINDINGS_FILENAME,
  addFinding,
  approveQueueItem,
  editQueueItem,
  parseFindingsContent,
  readReviewQueue,
  readReviewQueueAcrossProjects,
  rejectQueueItem,
  type ProjectQueueItem,
  type QueueItem,
} from "@phren/cli/data/access";
import { listNotes, removeNote } from "@phren/cli/data/notes";
import { readProjectTopics } from "@phren/cli/client/project-topics";
import { buildGraph } from "@phren/cli/client/graph-data";
import { findPhrenPath, getProjectDirs } from "@phren/cli/paths";
import { withFileLock } from "@phren/cli/shared/governance";
import type { Computer, HookRequest } from "./contract.js";

const DEFAULT_SYNC_MS = 10_000;
/** How often unreferenced cached blobs are looked for, and how old one must be to go. */
const SWEEP_MS = 24 * 60 * 60_000;
const STORE_FILE_ROUTE = "/v1/store/file";
const STORE_DELETE_ROUTE = "/v1/store/delete";

/** An HTTP-shaped failure the server maps to `{error}` with this status. */
export class MemoryHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "MemoryHttpError";
  }
}

/** The store paths the Memory section mirrors. */
const MEMORY_PATTERNS = [
  /^[^/]+\/(?:FINDINGS|review|summary|truths)\.md$/,
  /^[^/]+\/(?:notes|reference|journal)\//,
  /^[^/]+\/phren\.project\.yaml$/,
  /^[^/]+\/schedules\.yaml$/,
  /^phren\.root\.yaml$/,
  /^stores\.yaml$/,
  /^global\//,
];

/** The sha git gives these bytes as a blob; the Hook reports the same one. */
/** A git blob id: 40 (sha1) or 64 (sha256) lowercase hex characters. */
const BLOB_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

function validText(content: Buffer): boolean {
  try { decoder.decode(content); return true; }
  catch { return false; }
}

export function blobSha(content: Buffer, algorithm: "sha1" | "sha256" = "sha1"): string {
  return createHash(algorithm).update(`blob ${content.length}\0`).update(content).digest("hex");
}

/** Normalize a store-relative path, refusing absolute paths and `..`. A
 * store's tree comes from another computer and is laid out on this one, so
 * the path is read both ways: `\` separates folders on Windows and a drive
 * or share is absolute there. The answer is the same on every platform. */
export function safeStorePath(rel: string): string {
  if (!rel || rel.includes("\0")) throw new MemoryHttpError(400, "Invalid store path.");
  for (const rules of [path.posix, path.win32]) {
    if (rules.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rules.normalize(rel).split(rules.sep).includes("..")) {
      throw new MemoryHttpError(400, "Invalid store path.");
    }
  }
  return path.posix.normalize(rel);
}

/** `rel` under `dir`, or undefined when it would land anywhere else. */
function mirrorFile(dir: string, rel: string): string | undefined {
  const dest = path.resolve(dir, rel), back = path.relative(dir, dest);
  return back && !back.startsWith("..") && !path.isAbsolute(back) ? dest : undefined;
}

function isMemoryPath(rel: string): boolean {
  return MEMORY_PATTERNS.some((pattern) => pattern.test(rel));
}

/** Git uses literal names. Windows treats some as separators, devices or aliases. */
function windowsMirrorPath(rel: string): boolean {
  return rel.split("/").every(part => part.length > 0 && part.length <= 255
    && !/[<>:"\\|?*]|[. ]$/.test(part) && ![...part].some(char => char.charCodeAt(0) < 32)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));
}

function readableFolderName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 100) || "computer";
}

/** A filesystem-safe folder name for a computer's mirror. The hash keeps two
 * names apart that read the same once cleaned, or differ only in case. */
export function safeFolderName(name: string): string {
  return `${readableFolderName(name)}-${createHash("sha256").update(name).digest("hex").slice(0, 12)}`;
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

/** A memory row's store-relative path and current blob sha, for deletion. */
async function storeFileInfo(dir: string, file: string): Promise<{ file: string; sha: string | null }> {
  const rel = toPosix(path.relative(dir, file));
  try { return { file: rel, sha: blobSha(await readFile(file)) }; }
  catch { return { file: rel, sha: null }; }
}

/** The sha a delete must present to remove this file, or null when absent. */
function fileShaSync(file: string): string | null {
  try { return blobSha(readFileSync(file)); } catch { return null; }
}

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  return value.startsWith("~/") ? path.join(home, value.slice(2)) : value;
}

/** Every regular file under a directory, never following symlinks. */
async function walkFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) files.push(...await walkFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

/** Delete mirror files no longer in the tree, then prune the empty folders. */
async function removeMissing(dir: string, keep: Map<string, string>): Promise<void> {
  for (const file of await walkFiles(dir)) {
    const rel = toPosix(path.relative(dir, file));
    if (!keep.has(rel)) await rm(file, { force: true });
  }
  await pruneEmptyDirs(dir);
}

async function pruneEmptyDirs(dir: string): Promise<boolean> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (await pruneEmptyDirs(full)) await rm(full, { recursive: true, force: true });
  }
  const remaining = await readdir(dir).catch(() => []);
  return remaining.length === 0;
}

type PendingFiles = Map<string, "write" | "delete" | Buffer>;
type BeforeWrite = (file: string, use?: "read" | "write" | "delete" | ((input: Buffer | undefined) => Buffer)) => void;

export interface MemoryOptions {
  hookRequest: HookRequest;
  computers: Computer[];
  /** `~/.cache/phren/desktop-store` by default. */
  cacheDir?: string;
  /** Home directory for defaults and `~`; `os.homedir()` by default. */
  home?: string;
  /** Minimum gap between remote syncs; 10 s by default. */
  syncMs?: number;
  now?: () => number;
}

interface RemoteState {
  sha: string | null;
  syncedAt: number;
  /** mirror-relative path -> blob sha, the previous sha writes must present. */
  blobShas: Map<string, string>;
  /** Oversized or non-text files must never be treated as new writable files. */
  unavailable?: Set<string>;
  /** false once the Hook answered 404 to the batch route (an older Hook). */
  batch?: boolean;
}

export interface MemoryService {
  projects(computer: Computer): Promise<{ projects: Array<{ name: string; findings: number; review: number; notes: number }> }>;
  findings(computer: Computer, project: string | null): Promise<{ items: unknown[] }>;
  review(computer: Computer, project: string | null): Promise<{ items: Array<QueueItem | ProjectQueueItem> }>;
  addFinding(computer: Computer, body: { project?: unknown; text?: unknown }): Promise<{ ok: true; uploaded?: unknown }>;
  saveSchedule(computer: Computer, body: { project?: unknown; id?: unknown; schedule?: unknown; original?: unknown }): Promise<{ ok: true; uploaded?: unknown }>;
  notes(computer: Computer, project: string | null): Promise<{ items: unknown[] }>;
  topics(computer: Computer, project: string | null): Promise<{ topics: unknown[] }>;
  truths(computer: Computer, project: string | null): Promise<{ items: string[] }>;
  reviewAction(computer: Computer, body: ReviewActionBody): Promise<{ ok: true; message: string; uploaded?: string[] }>;
  deleteStoreFile(computer: Computer, path: string, expectedSha: string): Promise<{ ok: true }>;
  removeNote(computer: Computer, body: { project?: unknown; id?: unknown; original?: unknown }): Promise<{ ok: true; uploaded?: string[] }>;
  graph(computer: Computer, project: string | null): Promise<unknown>;
}

export interface ReviewActionBody {
  project?: unknown;
  action?: unknown;
  line?: unknown;
  text?: unknown;
}

export function createMemoryService(opts: MemoryOptions): MemoryService {
  const home = opts.home ?? homedir();
  const cacheDir = opts.cacheDir ?? path.join(home, ".cache", "phren", "desktop-store");
  const blobsDir = path.join(cacheDir, "blobs");
  const windows = process.platform === "win32";
  const syncMs = opts.syncMs ?? DEFAULT_SYNC_MS;
  const now = opts.now ?? Date.now;
  const states = new Map<string, RemoteState>();
  const syncing = new Map<string, Promise<void>>();
  /** The last queued write per computer: a mirror carries one change at a time. */
  const writing = new Map<string, Promise<unknown>>();

  function stateFor(name: string): RemoteState {
    let state = states.get(name);
    if (!state) { state = { sha: null, syncedAt: 0, blobShas: new Map() }; states.set(name, state); }
    return state;
  }

  function mirrorDir(name: string): string {
    return path.join(cacheDir, safeFolderName(name));
  }

  let sweptAt = -Infinity;
  /** Delete cached blobs no mirror holds any more: each change to a store file
   * leaves its old version behind. What is in use is read from the mirrors on
   * disk, so a computer that is off keeps its blobs, and a recent blob stays for
   * a sync still laying it out. One deleted too soon is only fetched again. */
  async function sweepBlobs(): Promise<void> {
    if (now() - sweptAt < SWEEP_MS) return;
    sweptAt = now();
    const old: string[] = [];
    for (const id of await readdir(blobsDir)) {
      if (!BLOB_SHA.test(id)) continue;
      const info = await stat(path.join(blobsDir, id)).catch(() => null);
      if (info && Date.now() - info.mtimeMs > SWEEP_MS) old.push(id);
    }
    if (!old.length) return;
    const algorithms = [...new Set(old.map((id) => id.length === 64 ? "sha256" as const : "sha1" as const))];
    const used = new Set<string>([...states.values()].flatMap((state) => [...state.blobShas.values()]));
    for (const entry of await readdir(cacheDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "blobs") continue;
      for (const file of await walkFiles(path.join(cacheDir, entry.name))) {
        const content = await readFile(file).catch(() => null);
        if (content) for (const algorithm of algorithms) used.add(blobSha(content, algorithm));
      }
    }
    for (const id of old) if (!used.has(id)) await rm(path.join(blobsDir, id), { force: true });
  }

  function localStore(): string | null {
    const env = process.env.PHREN_PATH?.trim();
    if (env) {
      const resolved = path.resolve(expandHome(env, home));
      return existsSync(resolved) ? resolved : null;
    }
    const found = findPhrenPath();
    if (found) return found;
    const fallback = path.join(home, ".phren");
    return existsSync(fallback) ? fallback : null;
  }

  async function hookJson(computer: Computer, requestPath: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const res = await opts.hookRequest(computer, "GET", requestPath, undefined, signal);
    if (res.status !== 200) throw new MemoryHttpError(res.status === 404 ? 404 : 502, `This computer's Hook returned ${res.status}.`);
    try {
      return JSON.parse(res.body.toString("utf8")) as Record<string, unknown>;
    } catch {
      throw new MemoryHttpError(502, "This computer's Hook returned invalid JSON.");
    }
  }

  async function validCachedBlob(id: string): Promise<boolean> {
    if (!BLOB_SHA.test(id)) return false;
    const content = await readFile(path.join(blobsDir, id)).catch(() => null);
    return !!content && blobSha(content, id.length === 64 ? "sha256" : "sha1") === id && validText(content);
  }

  async function doSync(computer: Computer): Promise<void> {
    const state = stateFor(computer.name);
    const dir = mirrorDir(computer.name);
    // The folder name before it carried a hash; two computers could share it.
    const shared = readableFolderName(computer.name);
    if (state.sha === null && shared !== "blobs") await rm(path.join(cacheDir, shared), { recursive: true, force: true });
    const head = await hookJson(computer, "/v1/store/head");
    const sha = typeof head.sha === "string" ? head.sha : "";
    if (!sha) throw new MemoryHttpError(502, "This computer's Hook reported no store head.");
    if (sha === state.sha && existsSync(dir)) { state.syncedAt = now(); return; }

    const treeAnswer = await hookJson(computer, `/v1/store/tree?sha=${encodeURIComponent(sha)}`);
    if (!Array.isArray(treeAnswer.tree)) throw new MemoryHttpError(502, "The store tree could not be read.");
    const entries = treeAnswer.tree;
    const next = new Map<string, string>();
    const spellings = new Map<string, string>();
    for (const raw of entries) {
      const entry = raw as { path?: unknown; sha?: unknown; type?: unknown };
      if (typeof entry.path !== "string" || typeof entry.sha !== "string" || entry.type !== "blob") continue;
      // A blob id names a cache file: only a canonical git sha (hex) may.
      if (!BLOB_SHA.test(entry.sha)) continue;
      let rel: string;
      try { rel = safeStorePath(entry.path); } catch { continue; }
      if (rel !== entry.path || !isMemoryPath(rel)) continue;
      if (windows) {
        if (!windowsMirrorPath(rel)) continue;
        const key = rel.toUpperCase();
        const previous = spellings.get(key);
        if (previous) {
          // Neither spelling can safely represent both source files.
          next.delete(previous);
          continue;
        }
        spellings.set(key, rel);
      }
      next.set(rel, entry.sha);
    }
    // Fetch missing blobs eight at a time: each is one SSH channel, and the
    // per-computer pool carries far more than that.
    // The store copy is the owner's memory: readable by this user only.
    await mkdir(blobsDir, { recursive: true, mode: 0o700 });
    await chmod(cacheDir, 0o700).catch(() => {});
    await chmod(blobsDir, 0o700).catch(() => {});
    // Only files we are about to copy need their cached content validated.
    const copies = new Map<string, string>();
    for (const [rel, id] of next) {
      const dest = mirrorFile(dir, rel);
      if (!dest) next.delete(rel);
      else if (state.blobShas.get(rel) !== id || !existsSync(dest)) copies.set(rel, id);
    }
    const verified = new Set<string>();
    const excluded = new Set<string>();
    const unavailable = new Set<string>();
    const missing: string[] = [];
    for (const id of new Set(copies.values())) {
      if (await validCachedBlob(id)) verified.add(id);
      else missing.push(id);
    }
    let complete = treeAnswer.truncated !== true;
    /** Keep a downloaded blob only when its content hashes to the id asked for. */
    const storeBlobFile = async (id: string, content: Buffer) => {
      // Shared by every computer's mirror: a blob is kept only when its bytes hash to its id.
      if (!BLOB_SHA.test(id) || blobSha(content, id.length === 64 ? "sha256" : "sha1") !== id) return;
      if (!validText(content)) { excluded.add(id); return; }
      const file = path.join(blobsDir, id);
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
        await rename(temporary, file);
        verified.add(id);
      } finally { await rm(temporary, { force: true }); }
    };
    // A Hook with memoryStoreBatch answers up to 256 blobs per request; older
    // Hooks get one request per blob.
    const single: string[] = [];
    let batch = state.batch !== false;
    let queue = missing;
    while (batch && queue.length) {
      const chunk = queue.slice(0, 200);
      const res = await opts.hookRequest(computer, "POST", "/v1/store/blobs", { shas: chunk });
      if (res.status === 404 || res.status === 405) { batch = false; state.batch = false; break; }
      // A batch the Hook refuses as too large goes one by one instead.
      if (res.status === 413) { single.push(...chunk); queue = queue.slice(chunk.length); continue; }
      if (res.status !== 200) throw new MemoryHttpError(502, `This computer's Hook returned ${res.status}.`);
      const answer = JSON.parse(res.body.toString("utf8")) as { blobs?: Array<{ sha?: string; content?: string; error?: string }> };
      const later: string[] = [];
      for (const blob of answer.blobs ?? []) {
        if (typeof blob.sha !== "string" || !chunk.includes(blob.sha)) continue;
        if (typeof blob.content === "string") await storeBlobFile(blob.sha, Buffer.from(blob.content, "base64"));
        else if (blob.error === "too-large") excluded.add(blob.sha);
        else if (blob.error === "later") later.push(blob.sha);
      }
      queue = [...later, ...queue.slice(chunk.length)];
      if (later.length === chunk.length) { single.push(...later); queue = queue.slice(later.length); }
    }
    if (!batch) single.push(...queue);
    let cursor = 0;
    const worker = async () => {
      while (cursor < single.length) {
        const blobSha = single[cursor++];
        const res = await opts.hookRequest(computer, "GET", `/v1/store/blob?sha=${blobSha}`);
        // Over the 4 MiB limit (413) or gone (404): leave that file out of the mirror.
        if (res.status === 413) { excluded.add(blobSha); continue; }
        if (res.status === 404) continue;
        if (res.status !== 200) throw new MemoryHttpError(502, `This computer's Hook returned ${res.status}.`);
        const blob = JSON.parse(res.body.toString("utf8")) as { content?: unknown };
        if (typeof blob.content === "string") await storeBlobFile(blobSha, Buffer.from(blob.content, "base64"));
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, single.length) }, worker));
    for (const [rel, id] of copies) {
      if (verified.has(id) && existsSync(path.join(blobsDir, id))) continue;
      // A missing or mismatched answer must be retried even at the same head.
      if (excluded.has(id)) unavailable.add(rel);
      else complete = false;
      next.delete(rel);
      copies.delete(rel);
    }
    // Remove the old spelling before copying a case-only rename. Overwriting
    // in place can leave the old directory entry on a case-insensitive disk.
    await removeMissing(dir, next);
    for (const [rel, id] of copies) {
      const dest = path.join(dir, rel);
      await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await copyFile(path.join(blobsDir, id), dest);
      await chmod(dest, 0o600).catch(() => {});
    }
    state.sha = complete ? sha : null;
    state.blobShas = next;
    state.unavailable = unavailable;
    state.syncedAt = now();
    void sweepBlobs().catch(() => { /* tried again tomorrow */ });
  }

  /** Sync a remote computer's mirror, throttled to one pass per `syncMs`. A
   * read waits for a write in progress; the write itself passes `writer`. */
  async function ensureRemote(computer: Computer, { force = false, writer = false } = {}): Promise<string> {
    const state = stateFor(computer.name);
    const dir = mirrorDir(computer.name);
    if (!writer) await writing.get(computer.name);
    const inFlight = syncing.get(computer.name);
    if (inFlight) { await inFlight; return dir; }
    if (!force && state.sha !== null && now() - state.syncedAt < syncMs) return dir;
    const pass = doSync(computer).finally(() => syncing.delete(computer.name));
    syncing.set(computer.name, pass);
    await pass;
    return dir;
  }

  /** Change a computer's store. Remote stores are changed in the mirror, one
   * write at a time, and a write that fails in any way leaves the mirror as it
   * was: a leftover would be sent along with the next, unrelated write. */
  async function writeStore<T>(computer: Computer, change: (dir: string, beforeWrite?: BeforeWrite) => T | Promise<T>, reviewFirst = false): Promise<{ result: T; uploaded?: string[] }> {
    if (computer.local) return { result: await change(await storeDir(computer)) };
    const { name } = computer;
    const run = (writing.get(name) ?? Promise.resolve()).then(async () => {
      const dir = await ensureRemote(computer, { writer: true });
      const state = stateFor(name);
      if (state.sha === null) throw new MemoryHttpError(502, "The store could not be refreshed.");
      const pending: PendingFiles = new Map();
      const beforeWrite: BeforeWrite = (file, use = "write") => {
        const rel = toPosix(path.relative(dir, file));
        if (!mirrorFile(dir, rel) || !isMemoryPath(rel)) throw new MemoryHttpError(400, "Invalid store path.");
        const expected = state.blobShas.get(rel);
        if (state.unavailable?.has(rel)) throw new MemoryHttpError(409, "changed");
        const content = existsSync(file) ? readFileSync(file) : undefined;
        if (!expected) {
          if (use === "read" || use === "delete" || content) throw new MemoryHttpError(409, "changed");
        } else if (!content || blobSha(content, expected.length === 64 ? "sha256" : "sha1") !== expected) {
          // Recopy this input even when the remote head hasn't moved.
          state.blobShas.delete(rel);
          throw new MemoryHttpError(409, "changed");
        }
        if (use === "read") return;
        pending.set(rel, typeof use === "function" ? use(content) : use);
      };
      try {
        const changed = change(dir, beforeWrite);
        const result = changed instanceof Promise ? await changed : changed;
        return { result, uploaded: await uploadChanges(computer, dir, pending, reviewFirst) };
      } catch (error) {
        state.sha = null;
        try { await restoreMirror(dir, state, pending.keys()); }
        catch {
          // Restoration may have stopped partway through. Recopy the entire
          // snapshot before another writer can use any of its files.
          state.blobShas.clear();
        }
        if (error instanceof MemoryHttpError && error.status === 409) await ensureRemote(computer, { force: true, writer: true }).catch(() => undefined);
        throw error;
      }
    });
    const settled = run.then(() => undefined, () => undefined);
    writing.set(name, settled);
    void settled.then(() => { if (writing.get(name) === settled) writing.delete(name); });
    return run;
  }

  /** Restore only files that this mutation touched and the Hook hasn't accepted. */
  async function restoreMirror(dir: string, state: RemoteState, pending: Iterable<string>): Promise<void> {
    for (const rel of pending) {
      const file = path.join(dir, rel), sha = state.blobShas.get(rel);
      if (sha && await validCachedBlob(sha)) {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await copyFile(path.join(blobsDir, sha), file);
        await chmod(file, 0o600).catch(() => {});
      } else {
        // Its content is not here: the next sync fetches it again.
        await rm(file, { force: true });
        state.blobShas.delete(rel);
      }
    }
  }

  async function storeDir(computer: Computer): Promise<string> {
    if (computer.local) {
      const dir = localStore();
      if (!dir) throw new MemoryHttpError(409, "No Phren store on this computer. Run phren init.");
      return dir;
    }
    return ensureRemote(computer);
  }

  function requiredProject(project: string | null): string {
    const value = (project ?? "").trim();
    if (!value) throw new MemoryHttpError(400, "project is required.");
    return value;
  }

  function projectNames(dir: string): string[] {
    return getProjectDirs(dir)
      .map((projectDir) => path.basename(projectDir))
      .filter((name) => name !== "global")
      .sort();
  }

  /** Capture the writer's bytes once, before yielding to the first Hook request.
   * Rejection must claim the queue entry before removing a finding. Approval
   * saves the finding first. Archive destinations always precede FINDINGS.md. */
  async function uploadChanges(computer: Computer, dir: string, pending: PendingFiles, reviewFirst: boolean): Promise<string[]> {
    const state = stateFor(computer.name);
    const uploads: Array<{ rel: string; sha: string | null; content: Buffer | null }> = [];
    for (const [rel, action] of pending) {
      const sha = state.blobShas.get(rel) ?? null;
      const file = path.join(dir, rel);
      if (action === "delete") {
        if (!sha || existsSync(file)) throw new MemoryHttpError(409, "changed");
        uploads.push({ rel, sha, content: null });
      } else {
        const content = action === "write" ? readFileSync(file) : action;
        if (!validText(content)) throw new MemoryHttpError(409, "changed");
        if (blobSha(content, sha?.length === 64 ? "sha256" : "sha1") !== sha) uploads.push({ rel, sha, content });
      }
    }
    const order = (rel: string) => {
      if (rel.endsWith("/review.md")) return reviewFirst ? -1 : 2;
      return rel.includes("/reference/topics/") ? 0 : 1;
    };
    uploads.sort((a, b) => order(a.rel) - order(b.rel));
    for (const { rel, sha, content } of uploads) {
      const res = content === null
        ? await opts.hookRequest(computer, "POST", STORE_DELETE_ROUTE, { path: rel, sha })
        : await opts.hookRequest(computer, "POST", STORE_FILE_ROUTE, { path: rel, content: content.toString("base64"), sha });
      if (res.status === 409) throw new MemoryHttpError(409, "changed");
      if (res.status !== 200) throw new MemoryHttpError(502, `${content === null ? "Deleting" : "Uploading"} ${rel} failed with ${res.status}.`);
      // Already accepted. Never roll it back locally or trust the on-disk
      // file to still contain the bytes we sent. Refresh it from the new head.
      pending.delete(rel);
      state.blobShas.delete(rel);
      state.sha = null;
    }
    return uploads.map(upload => upload.rel);
  }

  return {
    async projects(computer) {
      const dir = await storeDir(computer);
      const projects = projectNames(dir).map((name) => {
        const file = path.join(dir, name, FINDINGS_FILENAME);
        let findings = 0;
        if (existsSync(file)) {
          try { findings = parseFindingsContent(readFileSync(file, "utf8")).length; } catch { findings = 0; }
        }
        const review = readReviewQueue(dir, name);
        const notes = listNotes(dir, name);
        return {
          name,
          findings,
          review: review.ok ? review.data.length : 0,
          notes: notes.ok ? notes.data.length : 0,
        };
      });
      return { projects };
    },

    async findings(computer, project) {
      const name = requiredProject(project);
      const dir = await storeDir(computer);
      const file = path.join(dir, name, FINDINGS_FILENAME);
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";
      const items = text ? parseFindingsContent(text) : [];
      if (!text.includes("<!-- phren:cite")) return { items };
      // Freshness is runtime state on the owning computer, outside the mirrored store.
      const controller = new AbortController();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const memory = await Promise.race([
        hookJson(computer, `/v1/projects/${encodeURIComponent(name)}/memory`, controller.signal).catch(() => null),
        new Promise<null>(resolve => { timeout = setTimeout(() => { controller.abort(); resolve(null); }, 1500); }),
      ]).finally(() => clearTimeout(timeout));
      const findings = memory && Array.isArray(memory.findings) ? memory.findings as unknown[] : [];
      // A malformed entry only loses freshness; the mirrored list still loads.
      const freshness = new Map(findings.flatMap(item => item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string"
        ? [[(item as { id: string }).id, (item as { citationFreshness?: unknown }).citationFreshness] as const] : []));
      return { items: items.map(item => {
        const citationFreshness = freshness.get(item.stableId ? `fid:${item.stableId}` : item.id);
        return citationFreshness ? { ...item, citationFreshness } : item;
      }) };
    },

    async review(computer, project) {
      const dir = await storeDir(computer);
      const single = (project ?? "").trim();
      if (single) {
        const result = readReviewQueue(dir, single);
        if (!result.ok) throw new MemoryHttpError(400, result.error);
        return { items: result.data };
      }
      const result = readReviewQueueAcrossProjects(dir);
      if (!result.ok) throw new MemoryHttpError(400, result.error);
      return { items: result.data };
    },

    async notes(computer, project) {
      const name = requiredProject(project);
      const dir = await storeDir(computer);
      const result = listNotes(dir, name);
      if (!result.ok) throw new MemoryHttpError(400, result.error);
      return { items: result.data };
    },

    async topics(computer, project) {
      const name = requiredProject(project);
      const dir = await storeDir(computer);
      const topics = readProjectTopics(dir, name).topics;
      const items = await Promise.all(topics.map(async (topic: { slug: string }) => {
        const rel = path.posix.join(name, "reference", "topics", `${topic.slug}.md`);
        return { ...topic, ...await storeFileInfo(dir, path.join(dir, rel)) };
      }));
      return { topics: items };
    },

    async truths(computer, project) {
      const name = requiredProject(project);
      const dir = await storeDir(computer);
      const file = path.join(dir, name, "truths.md");
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";
      const items = text.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2).trim()).filter(Boolean);
      return { items };
    },

    async reviewAction(computer, body) {
      const project = typeof body.project === "string" ? body.project.trim() : "";
      if (!project) throw new MemoryHttpError(400, "project is required.");
      const action = body.action;
      if (action !== "approve" && action !== "reject" && action !== "edit") {
        throw new MemoryHttpError(400, "action must be approve, reject or edit.");
      }
      const line = typeof body.line === "string" ? body.line : "";
      if (!line.trim()) throw new MemoryHttpError(400, "line is required.");
      const text = typeof body.text === "string" ? body.text : "";
      if (action === "edit" && !text.trim()) throw new MemoryHttpError(400, "text is required to edit.");

      const { result: message, uploaded } = await writeStore(computer, (dir, beforeWrite) => {
        beforeWrite?.(path.join(dir, project, "review.md"));
        const result = action === "approve"
          ? approveQueueItem(dir, project, line, beforeWrite)
          : action === "reject"
            ? rejectQueueItem(dir, project, line, beforeWrite)
            : editQueueItem(dir, project, line, text, beforeWrite);
        if (!result.ok) throw new MemoryHttpError(400, result.error);
        return result.data;
      }, action === "reject");
      return { ok: true, message, ...(uploaded ? { uploaded } : {}) };
    },

    async addFinding(computer, body) {
      const project = typeof body.project === "string" ? body.project.trim() : "";
      const text = typeof body.text === "string" ? body.text.replace(/\s+/g, " ").trim() : "";
      if (!project || !text) throw new MemoryHttpError(400, "project and text are required.");
      if (text.length > 4000) throw new MemoryHttpError(413, "That is too long for one finding.");
      const { uploaded } = await writeStore(computer, (dir, beforeWrite) => {
        const result = addFinding(dir, project, text, beforeWrite);
        if (!result.ok) throw new MemoryHttpError(400, result.error);
      });
      return { ok: true, ...(uploaded ? { uploaded } : {}) };
    },

    /** Remove one note from its daily file with the CLI's own writer (never the
     * whole day's file), then upload the changed file with the usual sha check. */
    async removeNote(computer, body) {
      const project = typeof body.project === "string" ? body.project.trim() : "";
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!project || !id) throw new MemoryHttpError(400, "project and id are required.");
      const match = /^(?:nid:)?([a-f0-9]{8})$/i.exec(id);
      if (!match) throw new MemoryHttpError(400, "Invalid note id.");
      const { uploaded } = await writeStore(computer, (dir, beforeWrite) => {
        const result = removeNote(dir, project, `nid:${match[1]}`, (file, deleting, current) => {
          beforeWrite?.(file, deleting ? "delete" : "write");
          if (body.original !== undefined && current.text !== body.original) throw new MemoryHttpError(409, "changed");
        });
        if (!result.ok) throw new MemoryHttpError(404, result.error);
      });
      return { ok: true, ...(uploaded ? { uploaded } : {}) };
    },

    /**
     * Delete one store file, compare-and-swapping on the sha the UI last saw.
     * A 409 means the file changed on the computer since it was listed; the
     * mirror is refreshed so the next read shows the newer content.
     */
    async deleteStoreFile(computer, storePath: string, expectedSha: string) {
      const rel = safeStorePath(storePath);
      if (computer.local) {
        // No mirror to write through: apply the delete to the real store, under
        // the lock the CLI's writers take, so no write lands between check and
        // delete. Synchronous inside: the lock is held without yielding.
        const file = path.join(await storeDir(computer), rel);
        withFileLock(file, () => {
          if (fileShaSync(file) !== expectedSha) throw new MemoryHttpError(409, "changed");
          rmSync(file, { force: true });
        });
        return { ok: true as const };
      }
      // Nothing changes in the mirror: the computer deletes, and the sync after shows it.
      await writeStore(computer, async () => {
        const res = await opts.hookRequest(computer, "POST", STORE_DELETE_ROUTE, { path: rel, sha: expectedSha });
        if (res.status === 409) throw new MemoryHttpError(409, "changed");
        if (res.status !== 200) throw new MemoryHttpError(502, `Deleting ${rel} failed with ${res.status}.`);
        stateFor(computer.name).sha = null;
        await ensureRemote(computer, { force: true, writer: true });
      });
      return { ok: true as const };
    },

    /**
     * Add, replace or remove one schedule in <project>/schedules.yaml with the CLI's
     * own reader and writer. `original` is the entry as the editor opened it: when
     * the file's entry no longer matches, someone changed it meanwhile (409).
     */
    async saveSchedule(computer, body) {
      const project = typeof body.project === "string" ? body.project.trim() : "";
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/i.test(project) || !id) throw new MemoryHttpError(400, "project and id are required.");
      const { uploaded } = await writeStore(computer, (dir, beforeWrite) => {
        const projectDir = path.join(dir, project);
        return withScheduleLock(projectDir, async () => {
          if (beforeWrite) {
            // The remote edit is entirely in memory, from the checked bytes
            // to the upload. The next sync lays out the accepted version.
            beforeWrite(path.join(projectDir, "schedules.yaml"), input => {
              const { document, schedules } = input ? parseScheduleDocument(input.toString("utf8")) : { document: { version: 1 }, schedules: [] };
              return Buffer.from(serializeScheduleDocument(updatedSchedules(schedules, id, body), document));
            });
            return;
          }
          const { document, schedules } = await readScheduleDocument(projectDir);
          await writeScheduleDocument(projectDir, updatedSchedules(schedules, id, body), document);
        });
      });
      return { ok: true as const, ...(uploaded ? { uploaded } : {}) };
    },

    async graph(computer, project) {
      const dir = await storeDir(computer);
      const focus = (project ?? "").trim() || undefined;
      return buildGraph(dir, undefined, focus);
    },
  };

  function updatedSchedules(schedules: Schedule[], id: string, body: { schedule?: unknown; original?: unknown }): Schedule[] {
    const index = schedules.findIndex((item) => item.id === id);
    // The Hook's listing adds runtime fields (ScheduleStatus) that are not part of the file.
    const fileFields = (value: unknown): Record<string, unknown> => {
      const { project: _p, nextRun: _n, lastRun: _l, lastRuns: _r, running: _u, owned: _o, problems: _problems, ...rest } = (value ?? {}) as Record<string, unknown>;
      return rest;
    };
    const normal = (value: unknown) => JSON.stringify(parseSchedule(fileFields(value)));
    if (body.original != null) {
      if (index < 0 || normal(schedules[index]) !== normal(body.original)) throw new MemoryHttpError(409, "This schedule changed on another computer. Reopen it to edit.");
    } else if (index >= 0 && body.schedule != null) {
      throw new MemoryHttpError(409, "A schedule with this id already exists.");
    }
    const next: Schedule[] = schedules.slice();
    if (body.schedule == null) { if (index >= 0) next.splice(index, 1); }
    else if (index >= 0) next[index] = parseSchedule(fileFields(body.schedule));
    else next.push(parseSchedule(fileFields(body.schedule)));
    return next;
  }
}
