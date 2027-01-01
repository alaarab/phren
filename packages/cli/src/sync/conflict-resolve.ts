/**
 * Resolves the content conflicts a store merge can settle without a person:
 * daily notes by note ID against the merge base, generated summaries from the incoming side, and
 * append-only records using both sides. Dream markers keep the newest run
 * and retired tasks take upstream. Unresolved paths are reported to the caller.
 *
 * Any file left unresolved aborts the whole merge, and every later auto-save
 * then commits locally and fails to push, so a store drifts further from its
 * remote each session. Every file phren itself writes during normal use needs
 * a strategy here.
 */
import { execFileSync, spawnSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { debugLog, EXEC_TIMEOUT_MS } from "../shared.js";
import { errorMessage } from "../utils.js";
import { nonInteractiveGitEnv } from "../utils-helpers.js";
import { mergeFindings, separateDivergedFindings } from "../content/validate.js";
import { parseTruthEntries, withoutTruthEntries, type Truth } from "../content/truths.js";
import { cleanBlock, KNOWS_END, KNOWS_START, NOW_END, NOW_START, upsertBlock } from "../content/summarize.js";
import { NOTE_HEADING_RE } from "../data/notes.js";

export interface ConflictResolution { resolved: string[]; unresolved: string[] }

type Strategy = "findings" | "topic" | "summary" | "notes" | "truths" | "union" | "theirs" | "dream-marker" | "retired-tasks" | null;

export function conflictStrategy(relFile: string): Strategy {
  const file = relFile.replace(/\\/g, "/");
  const name = path.posix.basename(file).toLowerCase();
  if (name === "findings.md") return "findings";
  if (/(^|\/)reference\/topics\/[^/]+\.md$/i.test(file)) return "topic";
  if (/^[^/]+\/summary\.md$/i.test(file)) return "summary";
  if (name === "review.md") return "union";
  if (name === "truths.md") return "truths";
  // Coordination state Phren rewrites itself (maintenance-writer.ts): the remote's copy holds.
  if (file === ".config/maintenance-writer.json") return "theirs";
  if (/^[^/]+\/dreams\/last-run\.json$/i.test(file)) return "dream-marker";
  if (/^(?:[^/]+\/)?tasks\.md$/i.test(file)) return "retired-tasks";
  if (/(^|\/)notes\/[^/]+\.md$/i.test(file)) return "notes";
  if (/(^|\/)journal\/[^/]+\.md$/i.test(file)) return "union";
  // Hand-written Markdown with no structured merge (a lead's lead-state.md both
  // computers edit, a stray CLAUDE.md or AGENTS.md): keep both sides with a line
  // union rather than let one file abort the whole sync. A union never loses
  // either side's lines; at worst it duplicates a few for a person to tidy.
  if (name.endsWith(".md")) return "union";
  return null;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    // The default 1 MiB buffer failed on an archive that had outgrown it,
    // and an unreadable side left the whole merge unresolved.
    env: nonInteractiveGitEnv(), cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: EXEC_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024,
  });
}

/** Only an absent index stage means deletion. A failed read of a listed blob must stop resolution. */
function unmergedStages(cwd: string): Map<string, Set<number>> {
  const files = new Map<string, Set<number>>();
  for (const record of git(cwd, ["ls-files", "--unmerged", "-z"]).split("\0")) {
    if (!record) continue;
    const match = /^\d+ [a-f0-9]+ ([123])\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error("Cannot read the unmerged Git index.");
    const stages = files.get(match[2]) ?? new Set<number>();
    stages.add(Number(match[1]));
    files.set(match[2], stages);
  }
  return files;
}

function splitBlock(content: string, start: string, end: string): { rest: string; block: string | null } {
  // The whole span, first start to last end, rebuilt as one copy: an earlier
  // union merge may have left two start lines (and two bodies) behind.
  const clean = cleanBlock(content, start, end);
  return clean ?? { rest: content, block: null };
}

/** A line-level three-way merge through `git merge-file`; null when lines still conflict. */
function mergeText(base: string, ours: string, theirs: string, preferIncoming = false): string | null {
  if (ours === theirs || ours === base) return theirs;
  if (theirs === base) return ours;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phren-merge-"));
  try {
    const [o, b, t] = ["ours", "base", "theirs"].map((name) => path.join(dir, name));
    fs.writeFileSync(o, ours); fs.writeFileSync(b, base); fs.writeFileSync(t, theirs);
    const result = spawnSync("git", ["merge-file", ...(preferIncoming ? ["--theirs"] : []), "-p", o, b, t], { encoding: "utf8", env: nonInteractiveGitEnv(), timeout: EXEC_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 });
    return result.status === 0 ? result.stdout : null;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/**
 * A line-level three-way merge that keeps both sides of a conflicting hunk,
 * local lines first (`git merge-file --union`). For append-only records two
 * machines adding entries at the same spot is not a real conflict.
 */
function unionText(base: string, ours: string, theirs: string): string | null {
  const clean = mergeText(base, ours, theirs);
  if (clean !== null) return clean;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phren-merge-"));
  try {
    const [o, b, t] = ["ours", "base", "theirs"].map((name) => path.join(dir, name));
    fs.writeFileSync(o, ours); fs.writeFileSync(b, base); fs.writeFileSync(t, theirs);
    const result = spawnSync("git", ["merge-file", "--union", "-p", o, b, t], { encoding: "utf8", env: nonInteractiveGitEnv(), timeout: EXEC_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 });
    return result.status === 0 ? result.stdout : null;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const DELETED_FILE = Symbol("deleted");

/** Suppress unchanged copies of any base pin that either side removed, then
 * merge the remaining text and independent additions. A changed pin has a
 * different body and remains eligible to merge.
 */
function mergeTruths(base: string, ours: string | null, theirs: string | null): string | typeof DELETED_FILE | null {
  const baseEntries = parseTruthEntries(base);
  const unpinned = withoutTruthEntries(base, baseEntries);
  const local = ours ?? unpinned;
  const incoming = theirs ?? unpinned;
  const localEntries = parseTruthEntries(local);
  const incomingEntries = parseTruthEntries(incoming);
  if ([baseEntries, localEntries, incomingEntries].some((entries) => entries.some((entry) => entry.ambiguous))) {
    // A plain merge can still resolve disjoint changes around legacy prose.
    // Unioning ambiguous entries could restore a removed pin or part of one.
    return mergeText(base, ours ?? "", theirs ?? "");
  }

  const key = (entry: Truth) => entry.line.replace(/\r\n/g, "\n");
  const counts = (entries: Truth[]) => {
    const result = new Map<string, number>();
    for (const entry of entries) {
      const id = key(entry);
      result.set(id, (result.get(id) ?? 0) + 1);
    }
    return result;
  };
  const baseCounts = counts(baseEntries);
  const localCounts = counts(localEntries);
  const incomingCounts = counts(incomingEntries);
  const surviving = new Map<string, number>();
  for (const [id, count] of baseCounts) {
    surviving.set(id, Math.min(count, localCounts.get(id) ?? 0, incomingCounts.get(id) ?? 0));
  }
  const prune = (text: string, entries: Truth[]) => {
    const seen = new Map<string, number>();
    const removed = entries.filter((entry) => {
      const id = key(entry);
      const ordinal = (seen.get(id) ?? 0) + 1;
      seen.set(id, ordinal);
      return ordinal <= (baseCounts.get(id) ?? 0) && ordinal > (surviving.get(id) ?? 0);
    });
    return withoutTruthEntries(text, removed);
  };
  const result = unionText(prune(base, baseEntries), prune(local, localEntries), prune(incoming, incomingEntries));
  return result === unpinned && (ours === null || theirs === null) ? DELETED_FILE : result;
}

/** A daily notes file split into its header and one block per note id; null when an id repeats. */
function noteBlocks(content: string): { header: string; notes: Map<string, string> } | null {
  // The notes writer's own heading grammar: a note body may contain other `## ... nid:` lines.
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const first = lines.findIndex((line) => NOTE_HEADING_RE.test(line));
  const notes = new Map<string, string>();
  if (first === -1) return { header: content.trimEnd(), notes };
  let id = "";
  let body: string[] = [];
  const flush = () => { if (id) notes.set(id, body.join("\n").trimEnd()); };
  for (const line of lines.slice(first)) {
    const m = NOTE_HEADING_RE.exec(line);
    if (!m) { body.push(line); continue; }
    flush();
    if (notes.has(m[2])) return null;
    id = m[2];
    body = [line];
  }
  flush();
  return { header: lines.slice(0, first).join("\n").trimEnd(), notes };
}

/**
 * Daily notes merged per note id against the base: a note one side edited or
 * removed takes that side's change, notes either side added are kept. A line
 * union could put an edited note's old body back under the same id. A note
 * both sides edited differently falls back to the line union. A side that
 * deleted the file counts as one with the base's header and no notes, and
 * DELETED_FILE comes back when no note survives that deletion.
 */
function mergeNotes(base: string, ours: string | null, theirs: string | null): string | typeof DELETED_FILE | null {
  const b = noteBlocks(base);
  if (!b) return null;
  const deleted = { header: b.header, notes: new Map<string, string>() };
  const [o, t] = [ours === null ? deleted : noteBlocks(ours), theirs === null ? deleted : noteBlocks(theirs)];
  if (!o || !t) return null;
  const header = mergeText(b.header, o.header, t.header);
  if (header === null) return null;
  const out: string[] = [];
  for (const id of new Set([...o.notes.keys(), ...t.notes.keys()])) {
    const [was, mine, incoming] = [b.notes.get(id), o.notes.get(id), t.notes.get(id)];
    let note: string | undefined;
    if (mine === incoming || incoming === was) note = mine;
    else if (mine === was) note = incoming;
    // Removed on one side, edited on the other: the edit is kept.
    else if (mine === undefined || incoming === undefined) note = mine ?? incoming;
    else return null;
    if (note !== undefined) out.push(note);
  }
  if (!out.length && (ours === null || theirs === null)) return DELETED_FILE;
  return [header, ...out].join("\n\n") + "\n";
}

/**
 * Generated blocks regenerate, so the incoming block wins; the rest of the
 * file merges with `merge`: a union of both sides by default (a topic
 * archive's bullets).
 */
function mergeWithGeneratedBlock(base: string, ours: string, theirs: string, start: string, end: string, where: "top" | "bottom", merge = unionText): string | null {
  const b = splitBlock(base, start, end);
  const o = splitBlock(ours, start, end);
  const t = splitBlock(theirs, start, end);
  const rest = merge(b.rest, o.rest, t.rest);
  if (rest === null) return null;
  const block = t.block ?? o.block;
  if (!block) return rest;
  return upsertBlock(rest, start, end, block, where);
}


function orUnion(merge: () => string | null, base: string, ours: string, theirs: string, after: (content: string | null) => string | null = (c) => c): string | null {
  try {
    const merged = merge();
    if (merged !== null) return merged;
  } catch (err: unknown) { debugLog(`store merge fell back to a line union: ${errorMessage(err)}`); }
  return after(unionText(base, ours, theirs));
}

function dreamTime(content: string): number {
  try {
    const marker = JSON.parse(content);
    // A marker without a usable watermark is ignored by the dream reader.
    if (typeof marker?.to !== "string" || !Number.isFinite(Date.parse(marker.to))) return -Infinity;
    for (const value of [marker.finishedAt, marker.at, marker.to]) {
      if (typeof value !== "string") continue;
      const time = Date.parse(value);
      if (Number.isFinite(time)) return time;
    }
  } catch { return -Infinity; }
  return -Infinity;
}

function resolveContent(strategy: Exclude<Strategy, "retired-tasks" | "truths" | null>, base: string, ours: string, theirs: string): string | null {
  switch (strategy) {
    // When a smarter merge refuses, a line union still keeps every record of
    // both sides.
    case "findings": return orUnion(() => mergeFindings(ours, theirs, base), base, ours, theirs, (union) => union === null ? null : separateDivergedFindings(union));
    case "topic": {
      const merged = mergeWithGeneratedBlock(base, ours, theirs, NOW_START, NOW_END, "top");
      return merged === null ? null : separateDivergedFindings(merged);
    }
    // Keep the incoming wording of conflicting lines in generated summaries,
    // without discarding independent edits elsewhere in the file.
    case "summary": {
      if (![base, ours, theirs].some(text => text.includes(KNOWS_END))) return unionText(base, ours, theirs);
      return mergeWithGeneratedBlock(base, ours, theirs, KNOWS_START, KNOWS_END, "bottom",
        (b, o, t) => mergeText(b, o, t, true));
    }
    case "notes": {
      // Both sides have the file here, so it is never DELETED_FILE.
      const merged = mergeNotes(base, ours, theirs);
      return typeof merged === "string" ? merged : unionText(base, ours, theirs);
    }
    case "union": return unionText(base, ours, theirs);
    case "theirs": return theirs;
    case "dream-marker": return dreamTime(ours) > dreamTime(theirs) ? ours : theirs;
  }
}

/** Resolves what it can in the store's in-progress merge and stages it. */
export function resolveStoreConflicts(cwd: string): ConflictResolution {
  const resolved: string[] = [];
  const unresolved: string[] = [];
  for (const [relFile, stages] of unmergedStages(cwd)) {
    const strategy = conflictStrategy(relFile);
    if (!strategy) { unresolved.push(relFile); continue; }
    try {
      if (strategy === "retired-tasks") {
        // Git restore cannot stage a deletion from an unmerged index entry.
        const incoming = git(cwd, ["--literal-pathspecs", "ls-tree", "MERGE_HEAD", "--", relFile]);
        const resolve = incoming
          ? ["restore", "--source=MERGE_HEAD", "--staged", "--worktree", "--ignore-skip-worktree-bits"]
          : ["rm", "--quiet", "--force", "--sparse"];
        git(cwd, ["--literal-pathspecs", ...resolve, "--", relFile]);
        resolved.push(relFile);
        continue;
      }
      const stage = (n: 1 | 2 | 3) => stages.has(n) ? git(cwd, ["show", `:${n}:${relFile}`]) : null;
      const base = stage(1) ?? "";
      const ours = stage(2);
      const theirs = stage(3);
      const fullPath = path.join(cwd, relFile);
      if (ours === null && theirs === null) { unresolved.push(relFile); continue; }
      // For notes and truths, deleting the file also removes its entries.
      const entryMerge = strategy === "truths" ? mergeTruths(base, ours, theirs)
        : strategy === "notes" && (ours === null || theirs === null) ? mergeNotes(base, ours, theirs) : null;
      if (entryMerge === DELETED_FILE) {
        git(cwd, ["rm", "--quiet", "--force", "--ignore-unmatch", "--", relFile]);
        resolved.push(relFile);
        continue;
      }
      const merged = strategy === "truths" ? entryMerge
        : entryMerge ?? (ours === null ? theirs : theirs === null ? ours : resolveContent(strategy, base, ours, theirs));
      if (merged === null) { unresolved.push(relFile); continue; }
      const tmp = `${fullPath}.tmp-${crypto.randomUUID()}`;
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(tmp, merged);
      fs.renameSync(tmp, fullPath);
      git(cwd, ["add", "--", relFile]);
      resolved.push(relFile);
    } catch (err: unknown) {
      debugLog(`resolveStoreConflicts: ${relFile}: ${errorMessage(err)}`);
      unresolved.push(relFile);
    }
  }
  return { resolved, unresolved };
}
