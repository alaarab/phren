import * as fs from "node:fs";
import * as path from "node:path";
import { withFileLock } from "../governance/locks.js";
import { PhrenError, phrenErr, phrenOk, type PhrenResult } from "../phren-core.js";
import { atomicWriteText } from "../phren-paths.js";
import { appendAuditLog } from "../shared.js";
import { resolveAllStores } from "../store-registry.js";
import { storeAwareProjectPath } from "../store-routing.js";

const TEMPORARY_WORDING = /\b(?:today|tonight|tomorrow|yesterday|for\s+now|for\s+the\s+time\s+being|until|temporar(?:y|ily)|supersedes?|(?:this|next|last)\s+(?:week|month|quarter|year))\b/i;
const NUMERIC_DATE = /\b(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})\b/;
const MONTH = "Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?";
const WORD_DATE = new RegExp(`\\b(?:(?:${MONTH})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTH}))\\b`, "i");
const ADDED_DATE = /\s*_\(added (\d{4}-\d{2}-\d{2})\)_\s*$/;

export interface Truth {
  text: string;
  line: string;
  added?: string;
  bytes: number;
}

export function parseTruths(content: string): Truth[] {
  const truths: Truth[] = [];
  for (const line of content.split("\n")) {
    if (!line.startsWith("- ")) continue;
    const raw = line.slice(2);
    const added = raw.match(ADDED_DATE)?.[1];
    truths.push({ text: raw.replace(ADDED_DATE, "").trim(), line, added, bytes: Buffer.byteLength(line, "utf8") + 1 });
  }
  return truths;
}

export function looksTemporary(text: string): boolean {
  return TEMPORARY_WORDING.test(text) || NUMERIC_DATE.test(text) || WORD_DATE.test(text);
}

export function readTruthFile(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function removeTruth(phrenPath: string, project: string, memory: string): PhrenResult<string> {
  const file = storeAwareProjectPath(phrenPath, project, "truths.md");
  if (!file) return phrenErr(`Invalid project name: "${project}".`, PhrenError.INVALID_PROJECT_NAME);
  const selector = memory.trim().replace(/^-\s+/, "");
  if (!selector) return phrenErr("Supply the exact text of the truth to unpin.", PhrenError.VALIDATION_ERROR);
  if (!fs.existsSync(path.dirname(file))) return phrenErr(`Project "${project}" not found in phren.`, PhrenError.PROJECT_NOT_FOUND);
  const storePath = path.dirname(path.dirname(file));
  if (path.resolve(storePath) !== path.resolve(phrenPath)) {
    const store = resolveAllStores(phrenPath).find((entry) => path.resolve(entry.path) === path.resolve(storePath));
    if (store?.role === "readonly") return phrenErr(`Store "${store.name}" is read-only.`, PhrenError.VALIDATION_ERROR);
  }

  const result = withFileLock(file, (): PhrenResult<string> => {
    const content = readTruthFile(file) ?? "";
    const stamped = ADDED_DATE.test(selector);
    const matches = parseTruths(content).filter((truth) => stamped ? truth.line.slice(2).trim() === selector : truth.text === selector);
    const lines = new Set(matches.map((truth) => truth.line));
    if (lines.size === 0) return phrenErr("No truth matches that exact text. Use get_truths or phren truths to list the current pins.", PhrenError.FILE_NOT_FOUND);
    if (lines.size > 1) return phrenErr("Multiple truths match. Paste the full entry, including the added date where shown.", PhrenError.VALIDATION_ERROR);
    atomicWriteText(file, content.split("\n").filter((line) => !lines.has(line)).join("\n"));
    return phrenOk(`Truth removed from ${project}.`);
  });
  if (result.ok) appendAuditLog(storePath, "unpin_memory", `project=${project}`);
  return result;
}
