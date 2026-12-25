/**
 * Remove or merge findings the way a person does it on a screen (web graph,
 * VS Code graph, shell), with an undo that puts the stored records back.
 *
 * Every operation takes the project's own directory, so a same-named project
 * in another store is never touched, and names one finding by its fid or its
 * whole text, never by a fragment. Undo returns the original lines (id, tags,
 * scope, provenance and citation) without rewriting anything else in the file.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { FINDINGS_FILENAME } from "../filenames.js";
import { atomicWriteText } from "../phren-paths.js";
import { PhrenError, phrenErr, phrenOk, type PhrenResult } from "../phren-core.js";
import { withSafeLock } from "../shared/data-utils.js";
import { parseScopeComment, parseSourceComment } from "../content/citation.js";
import { isArchiveEnd, isArchiveStart, isCitationLine, normalizeFindingText, parseFindingId, stripComments, withoutTypeTag } from "../content/metadata.js";
import { validateFinding } from "../content/validate.js";
import { entryScoreKey } from "../governance/scores.js";
import { parseFindingLifecycle } from "./lifecycle.js";

export interface FindingRef {
  /** The finding's stored id. When given, nothing else is used to choose the finding. */
  fid?: string;
  /** Its whole text, with or without the type tag. */
  text: string;
  /** Tells apart findings whose text differs only by tag. */
  scoreKey?: string;
}

interface RemovedRecord {
  lines: string[];
  /** The stored line above it, which finds its place again. */
  above?: string;
  /** Blank lines between that line and this one. */
  gap: number;
  /** The date heading it stood under. */
  heading?: string;
}

interface Change {
  file: string;
  removed: RemovedRecord;
  /** Merges only: the bullet that replaced `original`. */
  merged?: { lines: string[]; original: string[] };
}

export interface FindingChange {
  message: string;
  /** Pass to undoFindingChange, in this process, to put the originals back. */
  undo: string;
}

const MAX_CHANGES = 500;
const changes = new Map<string, Change>();

const DATE_HEADING = /^##\s+(\d{4}-\d{2}-\d{2})\s*$/;

/** Lines outside archive blocks, which are read-only. */
function liveLines(lines: string[]): boolean[] {
  let archived = false;
  return lines.map((line) => {
    if (isArchiveStart(line)) { archived = true; return false; }
    if (isArchiveEnd(line)) { archived = false; return false; }
    return !archived;
  });
}

function bulletText(line: string): string {
  return stripComments(line.replace(/^-\s+/, "").trim());
}

function locate(lines: string[], project: string, ref: FindingRef): PhrenResult<number> {
  const live = liveLines(lines);
  const bullets = lines.flatMap((line, index) => (live[index] && line.startsWith("- ") ? [index] : []));
  const gone = (): PhrenResult<number> => phrenErr("That finding is not there any more. Refresh and try again.", PhrenError.NOT_FOUND);
  let matches: number[];
  if (ref.fid) {
    const fid = ref.fid.replace(/^fid:/, "");
    matches = bullets.filter((index) => parseFindingId(lines[index]) === fid);
  } else {
    const wanted = withoutTypeTag(normalizeFindingText(ref.text));
    if (!wanted) return phrenErr("Finding text cannot be empty.", PhrenError.EMPTY_INPUT);
    matches = bullets.filter((index) => withoutTypeTag(normalizeFindingText(lines[index])) === wanted);
    if (matches.length > 1 && ref.scoreKey) {
      const keyed = matches.filter((index) => entryScoreKey(project, FINDINGS_FILENAME, bulletText(lines[index])) === ref.scoreKey);
      if (keyed.length > 0) matches = keyed;
    }
  }
  if (matches.length === 0) return gone();
  // Literal copies of one bullet are interchangeable; anything else is a guess.
  const first = bulletText(lines[matches[0]]);
  if (matches.some((index) => bulletText(lines[index]) !== first)) {
    return phrenErr(`More than one finding matches "${ref.text.slice(0, 80)}". Edit one of them first.`, PhrenError.AMBIGUOUS_MATCH);
  }
  return phrenOk(matches[0]);
}

function recordLength(lines: string[], index: number): number {
  return isCitationLine(lines[index + 1] ?? "") ? 2 : 1;
}

function readRecord(lines: string[], index: number): RemovedRecord {
  let above: string | undefined;
  let heading: string | undefined;
  let gap = 0;
  for (let i = index - 1; i >= 0 && heading === undefined; i--) {
    if (above === undefined) {
      if (lines[i].trim()) above = lines[i];
      else gap++;
    }
    if (DATE_HEADING.test(lines[i])) heading = lines[i];
  }
  return { lines: lines.slice(index, index + recordLength(lines, index)), above, gap, heading };
}

function remember(change: Change): string {
  const token = crypto.randomUUID();
  changes.set(token, change);
  if (changes.size > MAX_CHANGES) changes.delete(changes.keys().next().value!);
  return token;
}

function withFindings<T>(projectDir: string, fn: (lines: string[], file: string) => PhrenResult<T>): PhrenResult<T> {
  const file = path.join(path.resolve(projectDir), FINDINGS_FILENAME);
  if (!fs.existsSync(file)) return phrenErr(`No ${FINDINGS_FILENAME} file found for "${path.basename(projectDir)}".`, PhrenError.FILE_NOT_FOUND);
  return withSafeLock(file, () => fn(fs.readFileSync(file, "utf8").split("\n"), file));
}

/** The one stored bullet `ref` names, as a selector editFinding matches exactly. */
export function findingSelector(projectDir: string, ref: FindingRef): PhrenResult<string> {
  return withFindings(projectDir, (lines) => {
    const found = locate(lines, path.basename(projectDir), ref);
    if (!found.ok) return found;
    const fid = parseFindingId(lines[found.data]);
    return phrenOk(fid ? `fid:${fid}` : bulletText(lines[found.data]));
  });
}

export function removeOneFinding(projectDir: string, ref: FindingRef): PhrenResult<FindingChange> {
  const project = path.basename(projectDir);
  return withFindings(projectDir, (lines, file) => {
    const found = locate(lines, project, ref);
    if (!found.ok) return found;
    const removed = readRecord(lines, found.data);
    lines.splice(found.data, removed.lines.length);
    atomicWriteText(file, lines.join("\n"));
    return phrenOk({ message: `Removed from ${project}: ${bulletText(removed.lines[0])}`, undo: remember({ file, removed }) });
  });
}

function scopeOf(line: string): string {
  return parseScopeComment(line) ?? parseSourceComment(line)?.scope ?? "shared";
}

function joinTexts(first: string, second: string): string {
  const clean = (text: string) => text.replace(/\s*\[confidence\s+[01](?:\.\d+)?\]\s*$/i, "").replace(/\s+/g, " ").trim();
  const a = clean(first);
  let b = clean(second);
  const tag = a.match(/^\[[a-z-]+\]\s*/i)?.[0].trim();
  if (tag && b.toLowerCase().startsWith(tag.toLowerCase())) b = withoutTypeTag(b);
  return `${a}${/[.!?:;]$/.test(a) ? "" : "."} ${b}`;
}

/** The first finding takes the second's text and keeps its own id and metadata. */
export function mergeTwoFindings(projectDir: string, first: FindingRef, second: FindingRef): PhrenResult<FindingChange> {
  const project = path.basename(projectDir);
  return withFindings(projectDir, (lines, file) => {
    const a = locate(lines, project, first);
    if (!a.ok) return a;
    const b = locate(lines, project, second);
    if (!b.ok) return b;
    if (a.data === b.data) return phrenErr("Choose two different findings to merge.", PhrenError.VALIDATION_ERROR);
    const kept = readRecord(lines, a.data);
    const removed = readRecord(lines, b.data);
    if ([kept, removed].some((record) => parseFindingLifecycle(record.lines[0]).status !== "active")) {
      return phrenErr("Only active findings can be merged.", PhrenError.VALIDATION_ERROR);
    }
    if (scopeOf(kept.lines[0]) !== scopeOf(removed.lines[0])) {
      return phrenErr("These findings have different scopes, so they cannot be merged.", PhrenError.VALIDATION_ERROR);
    }
    const text = joinTexts(bulletText(kept.lines[0]), bulletText(removed.lines[0]));
    const invalid = validateFinding(text);
    if (invalid) return phrenErr(invalid, PhrenError.VALIDATION_ERROR);
    const metadata = kept.lines[0].match(/<!--.*?-->/g) ?? [];
    const ending = kept.lines[0].endsWith("\r") ? "\r" : "";
    const merged = [`${["-", text, ...metadata].join(" ")}${ending}`, ...(kept.lines[1] !== undefined ? [kept.lines[1]] : removed.lines.slice(1))];
    const edits = [
      { index: a.data, count: kept.lines.length, lines: merged },
      { index: b.data, count: removed.lines.length, lines: [] as string[] },
    ].sort((x, y) => y.index - x.index);
    for (const edit of edits) lines.splice(edit.index, edit.count, ...edit.lines);
    atomicWriteText(file, lines.join("\n"));
    return phrenOk({ message: `Merged two findings in ${project}`, undo: remember({ file, removed, merged: { lines: merged, original: kept.lines } }) });
  });
}

function putBack(lines: string[], record: RemovedRecord): void {
  const live = liveLines(lines);
  const insertBelow = (wanted: string | undefined, gap: number): boolean => {
    const index = wanted === undefined ? -1 : lines.findIndex((line, i) => live[i] && line === wanted);
    if (index === -1) return false;
    let target = index + 1;
    while (target <= index + gap && lines[target] !== undefined && !lines[target].trim()) target++;
    lines.splice(target, 0, ...record.lines);
    return true;
  };
  if (insertBelow(record.above, record.gap) || insertBelow(record.heading, 1)) return;
  // Its day is gone too: open it again among the dates, newest first.
  const date = record.heading?.match(DATE_HEADING)?.[1];
  const older = lines.findIndex((line, index) => {
    const other = live[index] && line.match(DATE_HEADING)?.[1];
    return !!other && (!date || other < date);
  });
  const block = [...(record.heading ? [record.heading, ""] : []), ...record.lines, ""];
  if (older !== -1) { lines.splice(older, 0, ...block); return; }
  while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
  lines.push("", ...block);
}

/** Put the originals of one removal or merge back. Works once, and only while the merged finding is unchanged. */
export function undoFindingChange(projectDir: string, token: string): PhrenResult<string> {
  const change = changes.get(token);
  const file = path.join(path.resolve(projectDir), FINDINGS_FILENAME);
  if (!change || change.file !== file) return phrenErr("This change can no longer be undone.", PhrenError.NOT_FOUND);
  return withFindings(projectDir, (lines) => {
    const fid = parseFindingId(change.removed.lines[0]);
    if (fid && lines.some((line) => line.startsWith("- ") && parseFindingId(line) === fid)) {
      return phrenErr("That finding is already back.", PhrenError.VALIDATION_ERROR);
    }
    if (change.merged) {
      const { lines: merged, original } = change.merged;
      const index = lines.findIndex((line, i) => merged.every((wanted, offset) => lines[i + offset] === wanted));
      if (index === -1) return phrenErr("The merged finding has changed since, so the merge was left as it is.", PhrenError.VALIDATION_ERROR);
      lines.splice(index, merged.length, ...original);
    }
    putBack(lines, change.removed);
    atomicWriteText(file, lines.join("\n"));
    changes.delete(token);
    return phrenOk(change.merged ? "Merge undone" : "Finding restored");
  });
}
