import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, open, realpath, rename, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { fileVersion, MAX_FILE_RANGE } from "./file-range.js";
import { isGitDirName } from "./git-dir-name.js";
import { BridgeError } from "./protocol.js";

/**
 * Write one text file inside a repository root the server chose (a pane's
 * checkout), for the desktop editor. The same path rules as reads: relative,
 * no `..`, no `.git`, no symbolic link anywhere on the way, no control
 * characters. An update must name the version the editor read
 * (`fileVersion`) and fails with 409 `file-changed` when the file moved since;
 * leaving the version out creates a new file and fails with `file-exists`
 * when one is there. Updates go through a temp file in the same folder and a
 * rename, keeping the file's mode, so a reader never sees half a file.
 */
/** One write at a time per file in this Hook, so two saves naming the same
 * version cannot both pass the check and overwrite each other. */
const fileLocks = new Map<string, Promise<unknown>>();
async function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = fileLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(work);
  fileLocks.set(key, run);
  try { return await run; }
  finally { if (fileLocks.get(key) === run) fileLocks.delete(key); }
}

export async function writeRepoFile(root: string, requested: string, content: string, expectedVersion?: string) {
  if (typeof requested !== "string" || !requested || requested.length > 4096 || path.isAbsolute(requested)
      || /[\x00-\x1f\x7f\\]/.test(requested) || requested.split("/").some(part => part === ".." || isGitDirName(part) || part === "")) {
    throw new BridgeError(400, "Invalid file path.");
  }
  const base = await realpath(root);
  // Some case-insensitive volumes preserve the caller's spelling in realpath.
  // Use file identity when available and revalidate the path inside the lock.
  const file = path.join(base, requested);
  const info = await lstat(file).catch(() => undefined);
  const key = info?.ino ? `${info.dev}:${info.ino}`
    : await realpath(file).catch(() => `${base}\u0000${path.posix.normalize(requested)}`);
  return serialized(key, () => writeRepoFileNow(base, requested, content, expectedVersion));
}

async function writeRepoFileNow(base: string, requested: string, content: string, expectedVersion?: string) {
  if (typeof content !== "string") throw new BridgeError(400, "Supply the file's text.");
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > MAX_FILE_RANGE) throw new BridgeError(413, "Files over 4 MiB cannot be saved from here.");
  if (expectedVersion !== undefined && (typeof expectedVersion !== "string" || expectedVersion.length > 200)) throw new BridgeError(400, "Invalid file version.");

  const parts = requested.split("/");
  let directory = base;
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part);
    const info = await lstat(directory).catch(() => undefined);
    if (!info) throw new BridgeError(404, "That folder does not exist.");
    if (info.isSymbolicLink()) throw new BridgeError(403, "Symbolic links cannot be written through.");
    if (!info.isDirectory()) throw new BridgeError(400, "That folder is not a directory.");
  }
  if ((await realpath(directory)) !== directory) throw new BridgeError(403, "This file is outside the repository.");
  const file = path.join(directory, parts[parts.length - 1]);
  if (file !== base && !file.startsWith(base + path.sep)) throw new BridgeError(403, "This file is outside the repository.");

  const existing = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing?.isSymbolicLink()) throw new BridgeError(403, "Symbolic links cannot be written through.");
  if (existing && !existing.isFile()) throw new BridgeError(400, "Only regular files can be saved.");

  // Windows can omit the volume from a path stat. Use the handle's device,
  // just as the range reader does when it issues the editor's version.
  function pathVersion(metadata: Stats, opened: Stats) {
    return fileVersion(metadata, process.platform === "win32" && metadata.dev === 0 ? opened.dev : metadata.dev);
  }
  async function unchanged(metadata: Stats) {
    if (process.platform !== "win32" || metadata.dev !== 0) return fileVersion(metadata) === expectedVersion;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await handle.stat();
      return fileVersion(opened) === expectedVersion && pathVersion(metadata, opened) === expectedVersion;
    } finally { await handle.close(); }
  }
  // The version is read again once the handle is closed: Windows moves a
  // file's change time when a written handle closes, and the editor's next
  // save names the version it was given here.
  async function savedFile(handle: FileHandle, before?: Stats) {
    const written = await handle.stat();
    const saved = await lstat(file).catch(() => undefined);
    // Rename can change ctime, but must leave the written size and mtime intact.
    if (!saved?.isFile() || pathVersion(saved, written) !== fileVersion(written) || written.size !== bytes.length
        || (before && (written.size !== before.size || written.mtimeMs !== before.mtimeMs))) {
      throw new BridgeError(409, "The file changed while saving.", { code: "file-changed" });
    }
    await handle.close();
    const closed = await lstat(file).catch(() => undefined);
    if (!closed?.isFile() || closed.ino !== written.ino || closed.size !== written.size || closed.mtimeMs !== written.mtimeMs
        || (process.platform !== "win32" && fileVersion(closed) !== fileVersion(written))) throw new BridgeError(409, "The file changed while saving.", { code: "file-changed" });
    return { path: requested, version: pathVersion(closed, written), size: written.size, created: !before };
  }

  if (expectedVersion === undefined) {
    if (existing) throw new BridgeError(409, "A file with that name already exists.", { code: "file-exists" });
  } else {
    if (!existing) throw new BridgeError(409, "The file is gone. It changed since you opened it.", { code: "file-changed" });
    if (!await unchanged(existing)) throw new BridgeError(409, "The file changed since you opened it.", { code: "file-changed" });
  }
  const temporary = path.join(directory, `.phren-${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, existing ? existing.mode & 0o777 : 0o644);
  let cleanup = true;
  try {
    await handle.writeFile(bytes);
    if (existing) await handle.chmod(existing.mode & 0o777); // Creation mode is filtered by the Hook's umask.
    await handle.sync();
    if (!existing) {
      // Prefer atomic publication. FAT and exFAT lack links, so use an
      // direct exclusive create there. Keep its handle through validation.
      const noClobber = (error: NodeJS.ErrnoException): never => {
        if (error.code === "EEXIST") throw new BridgeError(409, "A file with that name already exists.", { code: "file-exists" });
        throw error;
      };
      try { await link(temporary, file); }
      catch (error) {
        const failure = error as NodeJS.ErrnoException;
        if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL"].includes(failure.code ?? "")) noClobber(failure);
        const created = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644).catch(noClobber);
        try {
          await created.writeFile(bytes);
          await created.sync();
          return await savedFile(created);
        } finally { await created.close(); }
      }
      await rm(temporary);
      cleanup = false;
      return await savedFile(handle);
    }
    const before = await handle.stat();
    // Recheck right before the swap so a write that landed meanwhile is not lost.
    const current = await lstat(file).catch(() => undefined);
    if (!current?.isFile() || !await unchanged(current)) {
      throw new BridgeError(409, "The file changed since you opened it.", { code: "file-changed" });
    }
    await rename(temporary, file);
    cleanup = false;
    return await savedFile(handle, before);
  } finally {
    try { await handle.close(); } finally { if (cleanup) await rm(temporary, { force: true }); }
  }
}
