import { execFile, execFileSync, spawn } from "node:child_process";
import { execProbe, startProbe } from "./probe-processes.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { withFileLock } from "../governance/locks.js";
import { EXCLUDE_STORE_LOCKS } from "../sync/git-state.js";
import { isGitDirName } from "./git-dir-name.js";
import { BridgeError, bridgeRoot, type Json } from "./protocol.js";

// The phone reads memory from a paired computer through these routes, in the
// same git terms its sync engine uses with GitHub: a head, a recursive tree,
// blobs by sha, and compare-and-swap file writes. The head is the store's
// working tree (committed or not), so the phone sees what agents on this
// computer see, and .gitignore keeps machine-local files off the phone.

const exec = promisify(execFile);
const SHA = /^[0-9a-f]{40}$/;
const MAX_FILE = 4 * 1024 * 1024;
let queue: Promise<unknown> = Promise.resolve();

/** Serialize git work on the snapshot index; two phone polls share one index. */
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(() => undefined);
  return next;
}

async function git(store: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  try {
    const run = ["add", "read-tree", "write-tree"].includes(args[0]) ? exec : execProbe;
    const { stdout } = await run("git", ["-C", store, ...args], {
      env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 64 * 1024 * 1024, timeout: 60_000,
    });
    return stdout;
  } catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim();
    throw new BridgeError(500, `git ${args[0]} failed in the store${stderr ? `: ${stderr.split("\n")[0]}` : "."}`);
  }
}

/** The sha git gives these bytes as a blob; GitHub reports the same one. */
export function blobSha(content: Buffer): string {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

async function isRepository(store: string): Promise<boolean> {
  return (await lstat(path.join(store, ".git")).catch(() => undefined)) !== undefined;
}

/** Only the public repository identity reaches the phone, never credentials
 * embedded in a remote URL or a local filesystem path. */
export function githubStoreRepository(remote: string): string | undefined {
  let host: string, pathname: string;
  const scp = /^(?:[^@/\s]+@)?github\.com:([^\s]+)$/i.exec(remote.trim());
  if (scp) { host = "github.com"; pathname = scp[1]; }
  else {
    try {
      const url = new URL(remote.trim());
      if (!["https:", "ssh:"].includes(url.protocol) || url.search || url.hash) return undefined;
      host = url.hostname; pathname = url.pathname.replace(/^\//, "");
    } catch { return undefined; }
  }
  if (host.toLowerCase() !== "github.com") return undefined;
  const repository = pathname.replace(/\/$/, "").replace(/\.git$/i, "");
  return /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repository) ? repository.toLowerCase() : undefined;
}

/** The remote a store syncs with, on any Git host: how two computers know they hold the same store. Never its credentials. */
export function storeRemoteAddress(remote: string): { host: string; repository: string } | undefined {
  const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]{2,}):(?!\/\/)([^\s]+)$/.exec(remote.trim());
  let host: string, pathname: string;
  if (scp) [, host, pathname] = scp;
  else {
    try {
      const url = new URL(remote.trim());
      if (!["https:", "http:", "ssh:"].includes(url.protocol)) return undefined;
      host = url.hostname; pathname = url.pathname;
    } catch { return undefined; }
  }
  const repository = pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return host && /^[\w.-]+(?:\/[\w.-]+)+$/.test(repository) ? { host: host.toLowerCase(), repository } : undefined;
}

export async function storeRemote(store: string) {
  return storeRemoteAddress(await git(store, ["config", "--get", "remote.origin.url"]).catch(() => ""));
}

export async function storeRepositoryIdentity(store: string): Promise<{ repository: string; branch: string } | undefined> {
  const [remote, branch] = await Promise.all([
    git(store, ["config", "--get", "remote.origin.url"]).catch(() => ""),
    git(store, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => ""),
  ]);
  const repository = githubStoreRepository(remote);
  return repository && branch.trim() ? { repository, branch: branch.trim() } : undefined;
}

/** The store's repository on whatever Git host it syncs with, and its branch: what a phone that reads
 * the same repository directly needs to see that both are one store. */
async function storeSource(store: string): Promise<{ host: string; repository: string; branch: string } | undefined> {
  const [remote, branch] = await Promise.all([storeRemote(store),
    git(store, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")]);
  return remote && branch.trim() ? { ...remote, branch: branch.trim() } : undefined;
}

const unusedStoreFile = (relative: string) => /^[^/]+\/tasks\.md$/i.test(relative);

/** A tree sha for the store's current working tree, written through a private index. */
export function storeHead(store: string, indexFile = path.join(bridgeRoot(), "store-snapshot.index")): Promise<{ sha: string; repositoryIdentity?: { repository: string; branch: string }; storeRemote?: { host: string; repository: string; branch: string } }> {
  return serialized(async () => {
    if (!await isRepository(store)) throw new BridgeError(409, "This computer's phren store is not a git repository. Run phren init.");
    await mkdir(path.dirname(indexFile), { recursive: true, mode: 0o700 });
    const env = { GIT_INDEX_FILE: indexFile };
    if (!await lstat(indexFile).catch(() => undefined)) {
      const head = await git(store, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => "");
      await git(store, head.trim() ? ["read-tree", "HEAD"] : ["read-tree", "--empty"], env);
    }
    await git(store, ["add", "--all", "--", ".", EXCLUDE_STORE_LOCKS, ":(exclude,glob,icase)*/tasks.md"], env);
    const sha = (await git(store, ["write-tree"], env)).trim();
    const [repositoryIdentity, storeRemote] = await Promise.all([storeRepositoryIdentity(store), storeSource(store)]);
    return { sha, ...(repositoryIdentity ? { repositoryIdentity } : {}), ...(storeRemote ? { storeRemote } : {}) };
  });
}

/** The recursive tree for a head, with the fields the phone's GitTree decodes. */
export async function storeTree(store: string, sha: string): Promise<Json> {
  if (!SHA.test(sha)) throw new BridgeError(400, "Invalid tree sha.");
  if ((await git(store, ["cat-file", "-t", sha]).catch(() => "")).trim() !== "tree") throw new BridgeError(404, "Unknown tree.");
  const tree = (await git(store, ["ls-tree", "-r", "-l", "-z", sha])).split("\0").filter(Boolean).flatMap(line => {
    const match = /^(\d+) (\w+) ([0-9a-f]{40}) +(\d+|-)\t(.+)$/s.exec(line);
    // Symlinks and submodules never reach the phone.
    if (!match || match[2] !== "blob" || match[1] === "120000" || unusedStoreFile(match[5])) return [];
    return [{ path: match[5], type: "blob", sha: match[3], size: Number(match[4]) }];
  });
  return { sha, truncated: false, tree };
}

export async function storeBlob(store: string, sha: string): Promise<Json> {
  if (!SHA.test(sha)) throw new BridgeError(400, "Invalid blob sha.");
  if ((await git(store, ["cat-file", "-t", sha]).catch(() => "")).trim() !== "blob") throw new BridgeError(404, "Unknown blob.");
  const size = Number((await git(store, ["cat-file", "-s", sha])).trim());
  if (size > MAX_FILE) throw new BridgeError(413,
    "This store file exceeds the phone's 4 MiB limit. Archive or shorten it on the computer, then sync again.",
    { code: "store-file-too-large", size, limit: MAX_FILE });
  const { stdout } = await execProbe("git", ["-C", store, "cat-file", "blob", sha], { encoding: "buffer", maxBuffer: MAX_FILE, timeout: 60_000 });
  return { sha, encoding: "base64", content: stdout.toString("base64") };
}

/** At most this many blobs and this much content (before base64) per batch answer. */
const BATCH_COUNT = 256;
const BATCH_BYTES = 9 * 1024 * 1024;
const batchReadError = () => new BridgeError(500, "Could not read the store files. Try again.");

/**
 * Many blobs in one answer (Phren desktop's store mirror): one
 * `git cat-file --batch` for the whole request instead of three git processes
 * per blob. Blobs past the byte budget, over the 4 MiB file limit or unknown
 * come back as `{ sha, error }` for the client to fetch one by one or skip.
 */
export async function storeBlobs(store: string, data: Json): Promise<Json> {
  const shas = z.array(z.string().regex(SHA)).min(1).max(BATCH_COUNT).parse(data.shas);
  const unique = [...new Set(shas)];
  // Sizes first (no content), so the budget is applied before anything is read.
  const sizes = new Map<string, { type: string; size: number }>();
  const lines = (await catFile(store, "--batch-check", unique)).toString("utf8").split("\n");
  if (lines.pop() !== "" || lines.length !== unique.length) throw batchReadError();
  for (const [index, sha] of unique.entries()) {
    if (lines[index] === `${sha} missing`) continue;
    const match = /^(\S+) (blob|tree|commit|tag) (\d+)$/.exec(lines[index]);
    if (!match || match[1] !== sha || !Number.isSafeInteger(Number(match[3]))) throw batchReadError();
    sizes.set(sha, { type: match[2], size: Number(match[3]) });
  }
  const blobs: Json[] = [];
  const wanted: string[] = [];
  let budget = BATCH_BYTES;
  for (const sha of unique) {
    const info = sizes.get(sha);
    if (!info || info.type !== "blob") { blobs.push({ sha, error: "unknown" }); continue; }
    if (info.size > MAX_FILE) { blobs.push({ sha, error: "too-large", size: info.size }); continue; }
    if (info.size > budget) { blobs.push({ sha, error: "later" }); continue; }
    budget -= info.size;
    wanted.push(sha);
  }
  if (wanted.length) {
    const out = await catFile(store, "--batch", wanted);
    let offset = 0;
    for (const sha of wanted) {
      const newline = out.indexOf(10, offset);
      const size = sizes.get(sha)!.size;
      if (newline < 0 || out.subarray(offset, newline).toString("utf8") !== `${sha} blob ${size}`) throw batchReadError();
      offset = newline + 1;
      if (out[offset + size] !== 10) throw batchReadError();
      blobs.push({ sha, encoding: "base64", content: out.subarray(offset, offset + size).toString("base64") });
      offset += size + 1;
    }
    if (offset !== out.length) throw batchReadError();
  }
  return { blobs };
}

/** Run one `git cat-file --batch[-check]` over these ids; output capped near the batch budget. */
function catFile(store: string, mode: "--batch" | "--batch-check", shas: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = startProbe(() => spawn("git", ["-C", store, "cat-file", mode], { stdio: ["pipe", "pipe", "ignore"] }));
    const chunks: Buffer[] = [];
    let total = 0, failed = false;
    const fail = (error = batchReadError()) => {
      if (failed) return;
      failed = true;
      clearTimeout(deadline);
      child.kill("SIGKILL");
      child.stdin.destroy();
      child.stdout.destroy();
      reject(error);
    };
    const deadline = setTimeout(() => fail(new BridgeError(500, "Reading the store files timed out.")), 60_000);
    child.stdout.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > BATCH_BYTES + BATCH_COUNT * 128) { fail(new BridgeError(413, "The batch is too large.")); return; }
      chunks.push(chunk);
    });
    child.stdin.on("error", () => fail());
    child.stdout.on("error", () => fail());
    child.on("error", () => fail());
    child.on("close", (code, signal) => {
      clearTimeout(deadline);
      if (failed) return;
      if (code !== 0 || signal) reject(batchReadError());
      else resolve(Buffer.concat(chunks));
    });
    child.stdin.end(shas.map(sha => `${sha}\n`).join(""));
  });
}

/** Resolve a store-relative path, refusing escapes, .git and symlinked parents. */
export async function storeFile(store: string, relative: string): Promise<string> {
  const normalized = path.posix.normalize(relative);
  if (!relative || relative !== normalized || normalized.startsWith("../") || normalized === ".." || path.posix.isAbsolute(normalized)
      || normalized.split("/").some(part => isGitDirName(part) || part === "" || part === ".") || /[\0\r\n]/.test(normalized)) {
    throw new BridgeError(400, "Invalid store path.");
  }
  if (unusedStoreFile(normalized)) throw new BridgeError(404, "Store file is unavailable.");
  const root = await realpath(store);
  let parent = path.dirname(path.join(root, normalized));
  // Missing parents are created later; the nearest existing one must stay inside the store.
  for (;;) {
    const real = await realpath(parent).catch(() => undefined);
    if (real) { if (real !== root && !real.startsWith(root + path.sep)) throw new BridgeError(400, "Invalid store path."); break; }
    parent = path.dirname(parent);
  }
  const file = path.join(root, normalized);
  const info = await lstat(file).catch(() => undefined);
  if (info && !info.isFile()) throw new BridgeError(400, "Invalid store path.");
  return file;
}

/** `withFileLock` on a store file, a held lock answered as a 409 to retry. */
function lockedStoreFile(file: string, rel: string, work: () => Json): Json {
  try { return withFileLock(file, work); }
  catch (error) {
    if (error instanceof BridgeError || !/could not acquire lock/.test(String((error as Error)?.message))) throw error;
    throw new BridgeError(409, `${rel} is being written on this computer (its lock is held). Try again.`);
  }
}

// Match the path-specific clean filters used by the snapshot's git add.
// Hash incoming bytes before the swap so a filter failure leaves the file intact.
function storeShaSync(store: string, relative: string, content: Buffer): string {
  if (!existsSync(path.join(store, ".git"))) return blobSha(content);
  return execFileSync("git", ["-C", store, "hash-object", `--path=${relative}`, "--stdin"], {
    input: content, encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

function currentShaSync(store: string, relative: string, file: string): string | null {
  let content: Buffer;
  try { content = readFileSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  return storeShaSync(store, relative, content);
}

const putSchema = z.object({ path: z.string().max(1024), content: z.string(), sha: z.string().regex(SHA).nullable().optional() });
const deleteSchema = z.object({ path: z.string().max(1024), sha: z.string().regex(SHA) });

/** Write one file if it still has the sha the phone last saw (null: must not exist). */
export function putStoreFile(store: string, data: Json): Promise<Json> {
  const input = putSchema.parse(data);
  const encoded = input.content.replace(/[\t\n\r ]/g, "");
  const content = Buffer.from(encoded, "base64");
  if (content.length > MAX_FILE) throw new BridgeError(413, "This file is too large for the phone to write.");
  if (content.toString("base64") !== encoded) return Promise.reject(new BridgeError(400, "Invalid base64 file content."));
  return serialized(async () => {
    const file = await storeFile(store, input.path);
    // Under the lock the CLI's writers take (`<file>.lock`), so a write of
    // theirs cannot land between the sha check and the swap. withFileLock
    // waits synchronously, so the work inside it is synchronous too.
    return lockedStoreFile(file, input.path, () => {
      if (currentShaSync(store, input.path, file) !== (input.sha ?? null)) throw new BridgeError(409, `${input.path} changed on this computer.`);
      const sha = storeShaSync(store, input.path, content);
      mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.phren-${process.pid}-${Date.now()}`;
      writeFileSync(temporary, content, { flag: "wx" });
      renameSync(temporary, file);
      return { content: { sha, path: input.path }, commit: { sha } };
    });
  });
}

export function deleteStoreFile(store: string, data: Json): Promise<Json> {
  const input = deleteSchema.parse(data);
  return serialized(async () => {
    const file = await storeFile(store, input.path);
    // The writers' lock across check and delete, as in putStoreFile.
    return lockedStoreFile(file, input.path, () => {
      if (currentShaSync(store, input.path, file) !== input.sha) throw new BridgeError(409, `${input.path} changed on this computer.`);
      unlinkSync(file);
      return { ok: true };
    });
  });
}

export const STORE_ROUTES = { head: "/v1/store/head", tree: "/v1/store/tree", blob: "/v1/store/blob", blobs: "/v1/store/blobs", file: "/v1/store/file", delete: "/v1/store/delete" } as const;

export async function storeRoute(store: string, method: string, url: URL, data?: Json): Promise<Json> {
  if (method === "GET" && url.pathname === STORE_ROUTES.head) return storeHead(store);
  if (method === "GET" && url.pathname === STORE_ROUTES.tree) return storeTree(store, url.searchParams.get("sha") ?? "");
  if (method === "GET" && url.pathname === STORE_ROUTES.blob) return storeBlob(store, url.searchParams.get("sha") ?? "");
  if (method === "POST" && url.pathname === STORE_ROUTES.blobs) return storeBlobs(store, data ?? {});
  if (method === "POST" && url.pathname === STORE_ROUTES.file) return putStoreFile(store, data ?? {});
  if (method === "POST" && url.pathname === STORE_ROUTES.delete) return deleteStoreFile(store, data ?? {});
  throw new BridgeError(404, "Unknown Phren Hook route.");
}
