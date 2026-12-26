import { mkdir, open, readdir, lstat, realpath, readFile, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { bridgeRoot, BridgeError, MAX_FRAME } from "./protocol.js";

export function imageBytes(bytes: Buffer): boolean {
  return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    || bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
    || /^GIF8[79]a/.test(bytes.subarray(0, 6).toString())
    || (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP");
}

export const IMAGE_NAME = /\.(png|jpe?g|gif|webp)$/i;
/** Videos arrive in parts (`/v1/upload/part`); everything else in one `/v1/upload`. */
export const VIDEO_NAME = /\.(mp4|mov|m4v)$/i;
export const PART_BYTES = 4_194_304;
export const MAX_PART_COUNT = 80;
export const MAX_VIDEO_BYTES = 314_572_800;
/** Everything under uploads/, finished files and held parts together. */
export const UPLOAD_STORAGE_CAP = 1_073_741_824;
const FILE_AGE_MS = 14 * 86400_000, PARTS_AGE_MS = 86400_000;
const storageFull = () => new BridgeError(413, "Phren's upload storage is full. Remove older uploads on the computer.");
let uploadQueue: Promise<unknown> = Promise.resolve();

/** Runs one upload write after every earlier one, so the storage count and
 * the part set an assembly reads cannot change underneath it. */
function queued<T>(work: () => Promise<T>): Promise<T> {
  const task = uploadQueue.catch(() => {}).then(work);
  uploadQueue = task;
  return task;
}

function uploadsRoot(): string { return path.join(bridgeRoot(), "uploads"); }

/** Bytes held under uploads/ after pruning files older than 14 days and
 * part sets untouched for 24 hours. */
async function storageUsed(root: string): Promise<number> {
  let used = 0;
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const folder = path.join(root, dir.name);
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory() && entry.name === ".parts") { used += await partsUsed(file); continue; }
      if (!entry.isFile()) continue;
      const metadata = await lstat(file);
      if (Date.now() - metadata.mtimeMs > FILE_AGE_MS) await unlink(file);
      else used += metadata.size;
    }
  }
  return used;
}

async function partsUsed(parts: string): Promise<number> {
  let used = 0;
  for (const set of await readdir(parts, { withFileTypes: true })) {
    if (!set.isDirectory()) continue;
    const folder = path.join(parts, set.name);
    let newest = (await lstat(folder)).mtimeMs, size = 0;
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const metadata = await lstat(path.join(folder, entry.name));
      newest = Math.max(newest, metadata.mtimeMs); size += metadata.size;
    }
    if (Date.now() - newest > PARTS_AGE_MS) await rm(folder, { recursive: true, force: true });
    else used += size;
  }
  return used;
}

/** Stores a file the phone sent under uploads/<session>/. A name with an
 * image extension must hold image bytes; anything else is kept as-is. */
export async function saveUpload(session: string, name: string, bytes: Buffer): Promise<string> {
  if (!bytes.length || bytes.length > MAX_FRAME) throw new BridgeError(400, "The file is empty or too large.");
  if (IMAGE_NAME.test(name) && !imageBytes(bytes)) throw new BridgeError(400, "Choose a PNG, JPEG, GIF, or WebP image.");
  return queued(async () => {
    const root = uploadsRoot();
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (await storageUsed(root) + bytes.length > UPLOAD_STORAGE_CAP) throw storageFull();
    const folder = path.join(root, session);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const saved = path.join(folder, `${randomUUID()}-${name}`);
    await writeFile(saved, bytes, { flag: "wx", mode: 0o600 });
    return saved;
  });
}

export interface UploadPart { upload: string; index: number; count: number; size: number; name: string; bytes: Buffer }

/** One part of a video the phone sends in 4 MiB pieces. Parts are held in
 * uploads/<session>/.parts/<upload>/<index> until every index is there; the
 * part that completes the set assembles them in order into
 * uploads/<session>/<upload>-<name> and removes the parts. A part sent again
 * replaces the one held, and any part of a finished upload returns its path. */
export async function saveUploadPart(session: string, part: UploadPart): Promise<{ ok: true; received: number } | { ok: true; path: string }> {
  const { upload, index, count, size, name, bytes } = part;
  if (!VIDEO_NAME.test(name)) throw new BridgeError(400, "Only MP4, MOV, or M4V videos are sent in parts.");
  if (!Number.isInteger(size) || size < 1 || size > MAX_VIDEO_BYTES) throw new BridgeError(400, "The video is empty or larger than 300 MB.");
  if (!Number.isInteger(count) || count < 1 || count > MAX_PART_COUNT || count !== Math.ceil(size / PART_BYTES)) throw new BridgeError(400, "The part count does not match the video's size.");
  if (!Number.isInteger(index) || index < 0 || index >= count) throw new BridgeError(400, "The part number is out of range.");
  const expected = index < count - 1 ? PART_BYTES : size - (count - 1) * PART_BYTES;
  if (bytes.length !== expected) throw new BridgeError(400, "The part's length does not match the video's size.");
  return queued(async () => {
    const root = uploadsRoot(), folder = path.join(root, session);
    const finished = path.join(folder, `${upload}-${name}`);
    if (await lstat(finished).then(m => m.isFile(), () => false)) return { ok: true as const, path: finished };
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const parts = path.join(folder, ".parts", upload);
    await mkdir(parts, { recursive: true, mode: 0o700 });
    const metaFile = path.join(parts, "meta.json");
    const meta = await readFile(metaFile, "utf8").then(text => JSON.parse(text) as { count: number; size: number; name: string }, () => undefined);
    if (meta && (meta.count !== count || meta.size !== size || meta.name !== name)) {
      throw new BridgeError(400, "This upload was started with a different count, size, or name.");
    }
    const partFile = path.join(parts, String(index));
    const held = await lstat(partFile).then(m => m.size, () => 0);
    if (await storageUsed(root) - held + bytes.length > UPLOAD_STORAGE_CAP) throw storageFull();
    if (!meta) await writeFile(metaFile, JSON.stringify({ count, size, name }), { mode: 0o600 });
    else await utimes(metaFile, new Date(), new Date());
    await writeFile(`${partFile}.tmp`, bytes, { mode: 0o600 });
    await rename(`${partFile}.tmp`, partFile);
    const indexes = new Set((await readdir(parts)).filter(entry => /^\d+$/.test(entry)).map(Number));
    let received = 0;
    for (let i = 0; i < count; i++) if (indexes.has(i)) received++;
    if (received < count) return { ok: true as const, received };
    // Assembled beside the parts, then moved into place in one rename.
    const assembling = path.join(parts, "assembled");
    const handle = await open(assembling, "w", 0o600);
    try {
      try {
        for (let i = 0; i < count; i++) {
          const piece = await readFile(path.join(parts, String(i)));
          for (let offset = 0; offset < piece.length;) {
            const { bytesWritten } = await handle.write(piece.subarray(offset));
            if (!bytesWritten) throw new BridgeError(500, "Could not write the video. Try again.");
            offset += bytesWritten;
          }
        }
        if ((await handle.stat()).size !== size) {
          throw new BridgeError(400, "The parts do not add up to the video's size. Send it again.");
        }
      } finally { await handle.close(); }
      await rename(assembling, finished);
    } catch (error) {
      await rm(assembling, { force: true });
      throw error;
    }
    await rm(parts, { recursive: true, force: true });
    return { ok: true as const, path: finished };
  });
}

/** What the phone has put in one folder, newest first. */
export async function listUploads(session: string): Promise<{ name: string; path: string; size: number; modified: string }[]> {
  const folder = path.join(bridgeRoot(), "uploads", session);
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const files: { name: string; path: string; size: number; modified: string }[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(folder, entry.name), metadata = await stat(file);
    files.push({ name: entry.name.replace(/^[0-9a-f-]{36}-/, ""), path: file, size: metadata.size, modified: metadata.mtime.toISOString() });
  }
  return files.sort((a, b) => b.modified.localeCompare(a.modified)).slice(0, 200);
}

/** Removes one file the phone put in uploads/<session>/, by the path
 * `listUploads` gave. Anything that does not resolve to a regular file
 * directly inside that folder is 404, so no other file can be named. */
export async function removeUpload(session: string, requested: string): Promise<void> {
  const missing = new BridgeError(404, "This file is not one of the phone's uploads.");
  if (!requested || requested.length > 4096 || !path.isAbsolute(requested)) throw missing;
  const folder = await realpath(path.join(bridgeRoot(), "uploads", session)).catch(() => undefined);
  const file = await realpath(requested).catch(() => undefined);
  if (!folder || !file || path.dirname(file) !== folder) throw missing;
  if (!(await lstat(file)).isFile()) throw missing;
  await unlink(file);
}

/** The bytes of one image the phone put under uploads/, by the absolute
 * path the transcript names. Served only when the path resolves (through
 * any link) to a regular file inside the uploads folder whose bytes are
 * an image; anything else — outside, traversal, a note — is 404. */
export async function uploadImage(requested: string): Promise<Buffer> {
  const missing = new BridgeError(404, "This image is not one of the phone's uploads.");
  if (!requested || requested.length > 4096 || !path.isAbsolute(requested)) throw missing;
  const root = await realpath(path.join(bridgeRoot(), "uploads")).catch(() => undefined);
  const file = await realpath(requested).catch(() => undefined);
  if (!root || !file || !file.startsWith(root + path.sep)) throw missing;
  const metadata = await stat(file);
  if (!metadata.isFile()) throw missing;
  if (metadata.size > 8_388_608) throw new BridgeError(413, "This image is too large.");
  const bytes = await readFile(file);
  if (bytes.length > 8_388_608) throw new BridgeError(413, "This image is too large.");
  if (!imageBytes(bytes)) throw missing;
  return bytes;
}

/** A file the phone uploaded for this conversation, by the path `/v1/upload`
 * returned: it must resolve to a regular file inside uploads/<session>/. */
export async function sessionUpload(session: string, requested: string): Promise<string> {
  const refused = new BridgeError(400, "An attachment is not one of this conversation's uploads. Attach it again.");
  if (!requested || requested.length > 4096 || !path.isAbsolute(requested)) throw refused;
  const folder = await realpath(path.join(bridgeRoot(), "uploads", session)).catch(() => undefined);
  const file = await realpath(requested).catch(() => undefined);
  if (!folder || !file || !file.startsWith(folder + path.sep)) throw refused;
  if (!(await stat(file)).isFile()) throw refused;
  return file;
}
