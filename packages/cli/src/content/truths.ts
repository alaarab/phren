import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteText } from "../phren-paths.js";
import { appendAuditLog, phrenErr, phrenOk, PhrenError, type PhrenResult } from "../shared.js";
import { withFileLock } from "../shared/governance.js";
import { storeAwareProjectPath } from "../store-routing.js";
import { isValidProjectName } from "../utils.js";

const ADDED_DATE = /\s+_\(added (\d{4}-\d{2}-\d{2})\)_$/;
const TEMPORARY_WORDING = /\b(?:today|tomorrow|yesterday|for now|for the time being|temporarily|until|supersedes|this (?:week|month|quarter)|next (?:week|month|quarter))\b/i;
const EXPLICIT_DATE = /\b(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\/\d{1,2}\/\d{2,4})(?!\d)/;
const MONTH_NAME = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
const NAMED_DATE = new RegExp(String.raw`\b(?:${MONTH_NAME}\.?\s+\d{1,2}(?:st|nd|rd|th)?|\d{1,2}(?:st|nd|rd|th)?\s+${MONTH_NAME})\b`, "i");

export interface Truth {
  text: string;
  added?: string;
}

function parseTruth(text: string): Truth {
  const value = text.replace(/^- /, "").trim();
  const added = ADDED_DATE.exec(value)?.[1];
  return { text: value.replace(ADDED_DATE, "").trimEnd(), added };
}

export function temporaryTruthMarker(text: string): string | undefined {
  return (TEMPORARY_WORDING.exec(text) ?? EXPLICIT_DATE.exec(text) ?? NAMED_DATE.exec(text))?.[0];
}

function readTruthFile(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function parseTruthEntries(content: string): Truth[] {
  return content.split(/\r?\n/).filter((line) => line.startsWith("- ")).map(parseTruth);
}

export function readTruthEntries(file: string): Truth[] {
  return parseTruthEntries(readTruthFile(file) ?? "");
}

function resolveTruthFile(phrenPath: string, project: string): PhrenResult<string> {
  if (!isValidProjectName(project)) return phrenErr(`Invalid project name: "${project}".`, PhrenError.INVALID_PROJECT_NAME);
  const dir = storeAwareProjectPath(phrenPath, project);
  if (!dir || !fs.existsSync(dir)) return phrenErr(`Project "${project}" not found in phren.`, PhrenError.PROJECT_NOT_FOUND);
  return phrenOk(path.join(dir, "truths.md"));
}

export function upsertCanonical(phrenPath: string, project: string, memory: string): PhrenResult<string> {
  const file = resolveTruthFile(phrenPath, project);
  if (!file.ok) return file;
  const text = memory.trim().replace(/^-\s+/, "").replace(/\s*[\r\n]+\s*/g, " ").trim();
  if (!text || text === "-") return phrenErr("Supply the standing rule to pin.", PhrenError.EMPTY_INPUT);
  const marker = temporaryTruthMarker(text);
  if (marker) {
    return phrenErr(`Truth looks dated or temporary ("${marker}"). Use add_finding (CLI: phren add-finding) instead.`, PhrenError.VALIDATION_ERROR);
  }

  const saved = withFileLock(file.data, () => {
    const existing = readTruthFile(file.data) ?? `# ${project} Truths\n\n## Truths\n`;
    if (parseTruthEntries(existing).some((truth) => truth.text === text)) return false;
    const eol = existing.includes("\r\n") ? "\r\n" : "\n";
    const today = new Date().toISOString().slice(0, 10);
    const line = `- ${text} _(added ${today})_`;
    const heading = /^## Truths[ \t]*(?=\r?$)/m;
    const updated = heading.test(existing)
      ? existing.replace(heading, (match) => `${match}${eol}${eol}${line}`)
      : `${existing.trimEnd()}${eol}${eol}## Truths${eol}${eol}${line}${eol}`;
    atomicWriteText(file.data, updated.endsWith("\n") ? updated : updated + eol);
    return true;
  });
  if (saved) appendAuditLog(phrenPath, "pin_memory", `project=${project} memory=${JSON.stringify(text)}`);
  return phrenOk(`Truth saved in ${project}.`);
}

export function unpinCanonical(phrenPath: string, project: string, memory: string): PhrenResult<string> {
  const file = resolveTruthFile(phrenPath, project);
  if (!file.ok) return file;
  const wanted = parseTruth(memory.trim());
  if (!wanted.text) return phrenErr("Supply the exact truth text to unpin.", PhrenError.EMPTY_INPUT);

  const removed = withFileLock(file.data, () => {
    const existing = readTruthFile(file.data);
    if (!existing) return false;
    const lines = existing.split(/(?<=\n)/);
    const kept = lines.filter((line) => {
      if (!line.startsWith("- ")) return true;
      const truth = parseTruth(line);
      return truth.text !== wanted.text || (wanted.added !== undefined && truth.added !== wanted.added);
    });
    if (kept.length === lines.length) return false;
    atomicWriteText(file.data, kept.join(""));
    return true;
  });
  if (!removed) return phrenErr(`No matching truth in "${project}". Supply its exact text.`, PhrenError.NOT_FOUND);
  appendAuditLog(phrenPath, "unpin_memory", `project=${project}`);
  return phrenOk(`Truth unpinned from ${project}.`);
}
