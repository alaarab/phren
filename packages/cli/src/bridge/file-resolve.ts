import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { readFileRange } from "./file-range.js";
import { isGitDirName } from "./git-dir-name.js";
import { resolveMedia, upperDrive } from "./home-media.js";
import { BridgeError } from "./protocol.js";

const slashed = (value: string) => value.split(path.sep).join("/");

function beneath(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function normalizeFileReference(requested: string): string {
  // Native Windows references use backslashes; walk the same components as
  // slash-form chat links. On POSIX a backslash remains an invalid reference.
  // A lower-case drive (`c:/`) names the same file as `C:/`.
  if (process.platform === "win32") requested = upperDrive(requested.replaceAll("\\", "/"));
  if (!requested || requested.length > 4096 || /[\x00-\x1f\x7f\\]/.test(requested)
      || /^[A-Za-z]:[^/]/.test(requested)
      || process.platform === "win32" && requested.replace(/^[A-Z]:\//, "").includes(":")
      || requested.split("/").some(isGitDirName) || path.win32.isAbsolute(requested) && !path.isAbsolute(requested)) {
    throw new BridgeError(400, "Invalid file path.");
  }
  if (requested.startsWith("~/")) requested = upperDrive(slashed(path.resolve(homedir()))) + requested.slice(1);
  return requested;
}

/** Resolve a chat reference in a server-selected repository. Cwd-relative
 * names win over root-relative ones. Never turn an outside absolute path
 * into an unrelated in-repository suffix match. Metadata is checked by the
 * same no-symlink reader that will subsequently serve the file's bytes.
 * Outside the repository, or with none, only media in a media root resolves
 * (`home-media.ts`), as `~/<path>` or `~root/<root>/<path>`. A literal
 * `~/...` names the Hook user's home. */
export async function resolveFilePath(root: string | undefined, cwd: string, requested: string) {
  requested = normalizeFileReference(requested);
  if (root === undefined) {
    const media = await resolveMedia(requested, cwd);
    if (!media) throw new BridgeError(409, "This pane is not in a project repository.");
    return media;
  }
  const file = await resolveRepositoryFile(root, cwd, requested);
  if (file) return file;
  if (path.isAbsolute(requested)) {
    const media = await resolveMedia(requested, undefined);
    if (media) return media;
    throw new BridgeError(403, "This file is outside the repository.");
  }
  throw new BridgeError(404, "This file is no longer available.");
}

/** Resolve a normalized reference using only this checkout. */
export async function resolveRepositoryFile(root: string, cwd: string, requested: string) {
  const base = await realpath(root), folder = await realpath(cwd);
  if (!beneath(base, folder)) throw new BridgeError(403, "This folder is outside the repository.");
  // macOS /tmp is an alias of /private/tmp. Preserve a trusted cwd's root
  // spelling without resolving any client-supplied symlink beneath it.
  const roots = [base, path.resolve(root), path.resolve(cwd, path.relative(folder, base))]
    .map(value => upperDrive(slashed(value)));
  const absolute = path.isAbsolute(requested);
  const comparable = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const alias = roots.find(candidate => comparable(requested) === comparable(candidate) ||
    comparable(requested).startsWith(comparable(candidate) + "/"));
  if (absolute && !alias) return undefined;
  const candidates = absolute ? [{ start: base, name: requested.slice(alias!.length) }]
    : [...new Set([folder, base])].map(start => ({ start, name: requested }));
  for (const candidate of candidates) {
    try {
      let file = candidate.start;
      // Walk before normalizing '..': link/../file must not hide a symlink,
      // nor may a path leave the repository and then come back into it.
      for (const part of candidate.name.split("/").filter(part => part && part !== ".")) {
        file = path.resolve(file, part);
        if (!beneath(base, file)) throw new BridgeError(403, "This file is outside the repository.");
        if ((await lstat(file)).isSymbolicLink()) throw new BridgeError(403, "Symbolic links cannot be opened.");
      }
      const relative = path.relative(base, file).split(path.sep).join("/");
      const metadata = await readFileRange(base, relative, 0, 0);
      return { path: relative, size: metadata.total, contentType: metadata.contentType, version: metadata.version };
    } catch (error) {
      // Only a missing name permits a root-relative fallback. A symlink or
      // other rejected cwd candidate must not silently select another file.
      if (error instanceof BridgeError && error.status === 404) continue;
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw error;
    }
  }
  // An explicitly named file inside this checkout is missing, rather than outside it.
  if (absolute) throw new BridgeError(404, "This file is no longer available.");
  return undefined;
}
