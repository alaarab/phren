/**
 * apply_patch: the Codex CLI patch format, which GPT/Codex models are trained
 * to emit.
 *
 *   *** Begin Patch
 *   *** Add File: path          (+ lines follow)
 *   *** Delete File: path
 *   *** Update File: path
 *   *** Move to: new/path       (optional, after Update File)
 *   @@ optional anchor line
 *    context
 *   -removed
 *   +added
 *   *** End of File             (optional: hunk is anchored at end of file)
 *   *** End Patch
 *
 * The whole patch is validated and computed in memory before anything is
 * written, so a hunk that fails to apply leaves every file untouched.
 * Context is located exactly, then ignoring trailing whitespace, then
 * ignoring surrounding whitespace, then with typographic punctuation folded
 * to ASCII (the same fallbacks Codex uses).
 */
import * as fs from "fs";
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import * as path from "path";
import type { AgentTool } from "./types.js";
import { checkSensitivePath, checkSensitiveTarget, validatePath } from "../permissions/sandbox.js";
import { describeNotFound } from "./edit-engine.js";
import { forgetFileState, recordFileState, staleFileError } from "./file-state.js";
import { syntaxCheckNote } from "./syntax-check.js";
import { replaceFile } from "./replace-file.js";

export interface PatchChunk {
  /** Text after `@@ `, used to seek before matching the chunk. */
  anchor?: string;
  oldLines: string[];
  newLines: string[];
  /** The hunk in order, so context lines can keep the file's own text. */
  diff: Array<{ tag: " " | "-" | "+"; text: string }>;
  endOfFile: boolean;
}

export type PatchOp =
  | { kind: "add"; path: string; lines: string[] }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo?: string; chunks: PatchChunk[] };

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const ADD = "*** Add File: ";
const DELETE = "*** Delete File: ";
const UPDATE = "*** Update File: ";
const MOVE = "*** Move to: ";
const EOF_MARK = "*** End of File";

export class PatchError extends Error {}

/** Parse a patch. Tolerates a heredoc wrapper and a missing End marker. */
export function parsePatch(text: string): PatchOp[] {
  let lines = text.replace(/\r\n/g, "\n").split("\n");
  // Strip an `apply_patch <<'EOF'` … `EOF` wrapper models sometimes include.
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  if (lines.length > 0 && /^(apply_patch\s*)?<<\s*['"]?EOF['"]?\s*$/.test(lines[0].trim())) {
    lines = lines.slice(1);
    if (lines.length > 0 && lines[lines.length - 1].trim() === "EOF") lines = lines.slice(0, -1);
  }
  if (lines.length === 0 || lines[0].trim() !== BEGIN) {
    throw new PatchError(`The first line of the patch must be '${BEGIN}'.`);
  }
  let end = lines.findIndex((l, i) => i > 0 && l.trim() === END);
  if (end === -1) end = lines.length;
  const body = lines.slice(1, end);

  const ops: PatchOp[] = [];
  let i = 0;
  while (i < body.length) {
    const line = body[i];
    if (line.trim() === "") { i++; continue; }
    if (line.startsWith(ADD)) {
      const p = line.slice(ADD.length).trim();
      const added: string[] = [];
      i++;
      while (i < body.length && !body[i].startsWith("*** ")) {
        if (!body[i].startsWith("+")) {
          throw new PatchError(`Add File ${p}: every content line must start with '+' (got ${JSON.stringify(body[i])}).`);
        }
        added.push(body[i].slice(1));
        i++;
      }
      ops.push({ kind: "add", path: p, lines: added });
      continue;
    }
    if (line.startsWith(DELETE)) {
      ops.push({ kind: "delete", path: line.slice(DELETE.length).trim() });
      i++;
      continue;
    }
    if (line.startsWith(UPDATE)) {
      const p = line.slice(UPDATE.length).trim();
      i++;
      let moveTo: string | undefined;
      if (i < body.length && body[i].startsWith(MOVE)) {
        moveTo = body[i].slice(MOVE.length).trim();
        i++;
      }
      const chunks: PatchChunk[] = [];
      let current: PatchChunk | null = null;
      while (i < body.length) {
        const l = body[i];
        if (l.startsWith("*** ") && l.trim() !== EOF_MARK) break;
        if (l.trim() === EOF_MARK) {
          if (current) current.endOfFile = true;
          i++;
          continue;
        }
        if (l.startsWith("@@")) {
          const anchor = l.slice(2).trim();
          current = { ...(anchor ? { anchor } : {}), oldLines: [], newLines: [], diff: [], endOfFile: false };
          chunks.push(current);
          i++;
          continue;
        }
        if (!current) {
          // Codex allows the first hunk to omit its @@ line.
          current = { oldLines: [], newLines: [], diff: [], endOfFile: false };
          chunks.push(current);
        }
        const tag = l[0];
        const rest = l.slice(1);
        if (l === "" || tag === " ") {
          const text = l === "" ? "" : rest;
          current.oldLines.push(text);
          current.newLines.push(text);
          current.diff.push({ tag: " ", text });
        } else if (tag === "-") {
          current.oldLines.push(rest);
          current.diff.push({ tag: "-", text: rest });
        } else if (tag === "+") {
          current.newLines.push(rest);
          current.diff.push({ tag: "+", text: rest });
        } else {
          throw new PatchError(
            `Update File ${p}: unexpected line ${JSON.stringify(l)}. Hunk lines must start with ' ', '-' or '+'.`,
          );
        }
        i++;
      }
      const real = chunks.filter((c) => c.oldLines.length > 0 || c.newLines.length > 0);
      if (real.length === 0 && !moveTo) throw new PatchError(`Update File ${p}: no hunks.`);
      ops.push({ kind: "update", path: p, ...(moveTo ? { moveTo } : {}), chunks: real });
      continue;
    }
    throw new PatchError(
      `Unexpected line ${JSON.stringify(line)}. Expected '${ADD}', '${DELETE}' or '${UPDATE}'.`,
    );
  }
  if (ops.length === 0) throw new PatchError("The patch contains no file operations.");
  return ops;
}

/** Every path a patch touches (sources and move targets). */
export function patchPaths(ops: PatchOp[]): string[] {
  const out: string[] = [];
  for (const op of ops) {
    out.push(op.path);
    if (op.kind === "update" && op.moveTo) out.push(op.moveTo);
  }
  return out;
}

const PUNCT: Record<string, string> = {
  "‘": "'", "’": "'", "‚": "'", "‛": "'",
  "“": '"', "”": '"', "„": '"', "‟": '"',
  "‐": "-", "‑": "-", "‒": "-", "–": "-", "—": "-", "―": "-", "−": "-",
  " ": " ", " ": " ", " ": " ", " ": " ", " ": " ",
};
const foldPunct = (s: string) => s.trim().replace(/[‘-‟‐-―−     ]/g, (c) => PUNCT[c] ?? c);

const NORMALIZERS: Array<(s: string) => string> = [
  (s) => s,
  (s) => s.trimEnd(),
  (s) => s.trim(),
  foldPunct,
];

/** Find `pattern` in `lines` at or after `from`; with `eof`, prefer the end of file. */
export function seekSequence(lines: string[], pattern: string[], from: number, eof: boolean): number {
  if (pattern.length === 0) return from;
  if (pattern.length > lines.length) return -1;
  const last = lines.length - pattern.length;
  const start = eof ? last : Math.max(0, from);
  for (const norm of NORMALIZERS) {
    for (let i = start; i <= last; i++) {
      let ok = true;
      for (let j = 0; j < pattern.length; j++) {
        if (norm(lines[i + j]) !== norm(pattern[j])) { ok = false; break; }
      }
      if (ok) return i;
    }
  }
  // An EOF-anchored hunk whose context is not at the very end: search normally.
  return eof ? seekSequence(lines, pattern, from, false) : -1;
}

function splitFile(content: string): string[] {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Apply the chunks of one Update File to its current content. */
export function applyChunks(content: string, chunks: PatchChunk[], filePath: string): string {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const crlf = content.includes("\r\n");
  const lines = splitFile(content.slice(bom.length));
  const replacements: Array<{ at: number; remove: number; insert: string[] }> = [];
  let cursor = 0;
  chunks.forEach((chunk, n) => {
    if (chunk.anchor) {
      const at = seekSequence(lines, [chunk.anchor], cursor, false);
      if (at === -1) {
        throw new PatchError(`${filePath}: hunk ${n + 1}: could not find the @@ anchor line ${JSON.stringify(chunk.anchor)}.`);
      }
      cursor = at + 1;
    }
    if (chunk.oldLines.length === 0) {
      // Pure insertion: at the anchor when one was given, otherwise at end of file.
      replacements.push({ at: chunk.anchor ? cursor : lines.length, remove: 0, insert: chunk.newLines });
      return;
    }
    let oldLines = chunk.oldLines;
    let diff = chunk.diff;
    let at = seekSequence(lines, oldLines, cursor, chunk.endOfFile);
    if (at === -1 && oldLines[oldLines.length - 1] === "") {
      // A trailing blank context line often stands for the file's final newline.
      oldLines = oldLines.slice(0, -1);
      const lastOld = diff.map((d) => d.tag !== "+").lastIndexOf(true);
      const dropped = diff[lastOld];
      diff = diff.filter((_, k) => k !== lastOld);
      const tail = diff[diff.length - 1];
      if (dropped.tag === "-" && tail?.tag === "+" && tail.text === "") diff = diff.slice(0, -1);
      at = seekSequence(lines, oldLines, cursor, chunk.endOfFile);
    }
    if (at === -1) {
      const detail = describeNotFound(lines.join("\n"), oldLines.join("\n"), "The hunk's context and '-' lines were");
      throw new PatchError(`${filePath}: hunk ${n + 1} did not apply.\n${detail}`);
    }
    // Context lines keep the file's own text (whitespace, typographic
    // quotes) even when the patch matched them loosely.
    const insert: string[] = [];
    let k = 0;
    for (const d of diff) {
      if (d.tag === " ") insert.push(lines[at + k++]);
      else if (d.tag === "-") k++;
      else insert.push(d.text);
    }
    replacements.push({ at, remove: oldLines.length, insert });
    cursor = at + oldLines.length;
  });
  const out = [...lines];
  for (const r of [...replacements].sort((a, b) => b.at - a.at)) out.splice(r.at, r.remove, ...r.insert);
  const joined = `${out[0]?.startsWith("\uFEFF") ? "" : bom}${out.join("\n")}\n`;
  return crlf ? joined.replace(/\n/g, "\r\n") : joined;
}

export interface PlannedWrite {
  path: string;
  /** Where the write lands on disk. */
  abs: string;
  /** null deletes. A binary move carries the original bytes separately. */
  content: string | null;
  bytes?: Buffer;
  before: string | null;
  beforeBytes?: Buffer;
  mode?: number;
  status: "A" | "M" | "D";
}

/**
 * Compute every file change for a patch without writing anything. `resolve`
 * maps a patch path to its file on disk; the tool passes the sandbox's
 * canonical path, so planning and writes act on the file that was validated.
 */
export function planPatch(
  ops: PatchOp[],
  cwd: string,
  resolve: (p: string) => string = (p) => path.resolve(cwd, p),
): PlannedWrite[] {
  type Contents = string | Buffer | null;
  const state = new Map<string, { content: Contents; mode?: number }>();
  const read = (p: string): Contents => {
    const abs = resolve(p);
    const planned = state.get(abs);
    if (planned) return planned.content;
    const stat = fs.statSync(abs, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isDirectory()) throw new PatchError(`${p} is a directory.`);
    if (!stat.isFile()) throw new PatchError(`${p} is not a regular file.`);
    const bytes = fs.readFileSync(abs);
    const content = isUtf8(bytes) && !bytes.includes(0) ? bytes.toString("utf8") : bytes;
    state.set(abs, { content, mode: stat.mode });
    return content;
  };
  const writes: PlannedWrite[] = [];
  const record = (p: string, content: Contents, before: Contents, status: PlannedWrite["status"], mode?: number) => {
    const abs = resolve(p);
    mode ??= state.get(abs)?.mode;
    state.set(abs, { content, mode });
    writes.push({
      path: p, abs, status, mode,
      before: typeof before === "string" ? before : null,
      ...(Buffer.isBuffer(before) ? { beforeBytes: before } : {}),
      ...(Buffer.isBuffer(content) ? { content: "", bytes: content } : { content }),
    });
  };
  for (const op of ops) {
    if (op.kind === "add") {
      const before = read(op.path);
      if (Buffer.isBuffer(before)) throw new PatchError(`${op.path} looks binary or is not valid UTF-8.`);
      record(op.path, op.lines.length > 0 ? `${op.lines.join("\n")}\n` : "", before, before === null ? "A" : "M");
    } else if (op.kind === "delete") {
      const before = read(op.path);
      if (before === null) throw new PatchError(`Delete File ${op.path}: file does not exist.`);
      record(op.path, null, before, "D");
    } else {
      const before = read(op.path);
      if (before === null) throw new PatchError(`Update File ${op.path}: file does not exist. Use '*** Add File:' to create it.`);
      let after = before;
      if (op.chunks.length > 0) {
        if (Buffer.isBuffer(before)) throw new PatchError(`${op.path} looks binary or is not valid UTF-8.`);
        after = applyChunks(before, op.chunks, op.path);
      }
      if (op.moveTo) {
        if (resolve(op.path) === resolve(op.moveTo)) throw new PatchError("Move source and destination are the same file.");
        const mode = state.get(resolve(op.path))?.mode;
        record(op.moveTo, after, read(op.moveTo), "A", mode);
        record(op.path, null, before, "D");
      } else {
        record(op.path, after, before, "M");
      }
    }
  }
  return writes;
}

/** Compare actual bytes, including binary moves and files created earlier in
 * this patch. A missing entry and an empty file are different states. */
function checkBytes(target: string, expected: string | Buffer | null, linkTarget?: string): void {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat && expected === null) return;
  const link = stat?.isSymbolicLink() && linkTarget && fs.realpathSync.native(target) === linkTarget;
  const bytes = typeof expected === "string" ? Buffer.from(expected) : expected;
  if (bytes !== null && (stat?.isFile() || link) && fs.readFileSync(target).equals(bytes)) return;
  throw new PatchError(`${target} changed on disk. Read it again before patching.`);
}

/** Keep originals until every operation succeeds. Never roll back over a
 * concurrent save, even on a path already installed by this patch. */
function installPatch(writes: PlannedWrite[], entries: Map<string, string>): string[] {
  const undo: Array<() => void> = [];
  const backups: string[] = [];
  const warnings: string[] = [];
  try {
    for (const w of writes) {
      const target = w.content === null ? entries.get(w.path)! : w.abs;
      const dir = path.dirname(target);
      const before = w.beforeBytes ?? w.before;
      const after = w.bytes ?? w.content;
      let installed = false;
      const prepare = (inPlace: boolean) => {
        checkBytes(target, before, after === null ? w.abs : undefined);
        if (inPlace) {
          undo.push(() => {
            if (!installed || before === null) return;
            checkBytes(target, after);
            replaceFile(target, before);
          });
        } else if (before === null) {
          undo.push(() => {
            if (!installed) return;
            checkBytes(target, after);
            fs.unlinkSync(target);
          });
        } else {
          const backup = path.join(dir, `.phren-patch-${randomUUID()}.old`);
          fs.renameSync(target, backup);
          backups.push(backup);
          undo.push(() => {
            try {
              checkBytes(target, installed ? after : null);
              fs.renameSync(backup, target);
            } catch (err) {
              throw new PatchError(`Original for ${target} kept at ${backup}. ${err}`);
            }
          });
        }
      };
      if (after === null) {
        prepare(false);
      } else {
        const created = fs.mkdirSync(dir, { recursive: true });
        if (created) {
          undo.push(() => {
            for (let folder = dir; folder.startsWith(created + path.sep); folder = path.dirname(folder)) fs.rmdirSync(folder);
            fs.rmdirSync(created);
          });
        }
        replaceFile(target, after, w.mode, prepare);
      }
      installed = true;
    }
  } catch (err) {
    for (const restore of undo.reverse()) {
      try { restore(); } catch (failure) { warnings.push(`Rollback failed. ${failure}`); }
    }
    throw new PatchError([String(err), ...warnings].join("\n"));
  }
  for (const backup of backups) {
    try { fs.unlinkSync(backup); } catch { warnings.push(`Backup kept at ${backup}.`); }
  }
  return warnings;
}

export const applyPatchTool: AgentTool = {
  name: "apply_patch",
  description:
    "Apply a patch in the Codex apply_patch format to add, delete, update or move files in one atomic call. " +
    "Format: '*** Begin Patch', then per file '*** Add File: <path>' (lines prefixed '+'), '*** Delete File: <path>', " +
    "or '*** Update File: <path>' (optional '*** Move to: <path>') followed by hunks that start with '@@' (optionally " +
    "'@@ <a line to anchor on>') and contain ' ' context, '-' removed and '+' added lines; end with '*** End Patch'. " +
    "Give about 3 lines of context around each change. If any hunk fails, no file is changed.",
  input_schema: {
    type: "object",
    properties: {
      patch: { type: "string", description: "The full patch text, from '*** Begin Patch' to '*** End Patch'." },
    },
    required: ["patch"],
  },
  async execute(input) {
    const text = (input.patch ?? input.input) as unknown;
    if (typeof text !== "string" || text.trim() === "") {
      return { output: "patch is required.", is_error: true };
    }
    const cwd = process.cwd();
    let writes: PlannedWrite[];
    // What a deletion removes: the directory entry the patch names, in its
    // canonical parent, so deleting a link removes the link, not its target.
    const entries = new Map<string, string>();
    try {
      const ops = parsePatch(text);
      // Validation follows links and `..` on disk; everything after it uses
      // that canonical path, never a lexical fold of the patch's path.
      const canonical = new Map<string, string>();
      const names = new Map<string, string>();
      const removed = new Set(ops.flatMap((op) => op.kind === "delete" || (op.kind === "update" && op.moveTo) ? [op.path] : []));
      for (const p of patchPaths(ops)) {
        const sensitive = checkSensitivePath(path.resolve(cwd, p));
        if (sensitive.sensitive) return { output: `Access denied: ${p}: ${sensitive.reason}`, is_error: true };
        const sandbox = validatePath(p, cwd, []);
        if (!sandbox.ok) return { output: `Path outside sandbox: ${sandbox.error}`, is_error: true };
        const target = checkSensitiveTarget(p, sandbox.resolved);
        if (target.sensitive) return { output: `Access denied: ${p}: ${target.reason}`, is_error: true };
        canonical.set(p, sandbox.resolved);
        const base = path.basename(p);
        const parent = base === "." || base === ".." ? null : validatePath(path.dirname(p), cwd, []);
        if (parent?.ok) {
          const entry = path.join(parent.resolved, base);
          entries.set(p, entry);
          for (const name of [entry, sandbox.resolved]) {
            const folded = name.toLowerCase();
            const previous = names.get(folded);
            if (previous && previous !== name) throw new PatchError(`Paths differ only by case: ${previous} and ${name}.`);
            names.set(folded, name);
          }
        } else if (removed.has(p)) {
          // The entry itself lives outside the project (a link's real parent),
          // even if what it points at is inside: never delete the target instead.
          return { output: `Path outside sandbox: ${p}: its folder is outside the project.`, is_error: true };
        }
      }
      const resolve = (p: string): string => canonical.get(p)!;
      const removedLinks = new Set<string>();
      for (const op of ops) {
        for (const p of patchPaths([op])) {
          const entry = entries.get(p);
          if (entry && removedLinks.has(entry)) throw new PatchError(`Cannot reuse deleted symlink ${p} in the same patch.`);
        }
        if (op.kind === "delete" || (op.kind === "update" && op.moveTo)) {
          const entry = entries.get(op.path)!;
          if (fs.lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) removedLinks.add(entry);
        }
        // Add File over an existing file is a whole-file overwrite, and so is
        // a move onto an existing file.
        const stale = staleFileError(resolve(op.path), { requireRead: op.kind === "add" })
          ?? (op.kind === "update" && op.moveTo ? staleFileError(resolve(op.moveTo), { requireRead: true }) : null);
        if (stale) throw new PatchError(stale);
      }
      writes = planPatch(ops, cwd, resolve);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { output: `apply_patch failed; no files were changed.\n${msg}`, is_error: true };
    }
    let warnings: string[];
    try {
      warnings = installPatch(writes, entries);
    } catch (err) {
      return { output: `apply_patch failed. ${err}`, is_error: true };
    }
    for (const w of writes) {
      if (w.content === null) forgetFileState(w.abs);
      else recordFileState(w.abs);
    }
    const summary = writes.map((w) => `${w.status} ${w.path}`).join("\n");
    const notes = writes.flatMap((w) => {
      const note = w.content === null || w.bytes ? null : syntaxCheckNote(w.path, w.before, w.content);
      return note ? [note] : [];
    });
    notes.push(...warnings);
    return { output: `Success. Updated the following files:\n${summary}${notes.length > 0 ? `\n\n${notes.join("\n\n")}` : ""}` };
  },
};
