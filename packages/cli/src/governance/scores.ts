import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { appendAuditLog, atomicWriteText, debugLog, isRecord, memoryScoresFile, memoryUsageLogFile, runtimeFile } from "../shared.js";
import { withBestEffortFileLock } from "./locks.js";
import { withFileLock, isFiniteNumber, hasValidSchemaVersion } from "../shared/governance.js";
import { errorMessage } from "../utils.js";
import { logger } from "../logger.js";

const MAX_LOG_LINES = 1000;

export interface EntryScore {
  impressions: number;
  helpful: number;
  repromptPenalty: number;
  regressionPenalty: number;
  explicitHelpful?: number;
  explicitReprompt?: number;
  explicitRegression?: number;
  lastUsedAt: string;
}

interface VersionedEntriesFile<T> {
  schemaVersion?: number;
  entries: Record<string, T>;
}

interface ScoreJournalEntry {
  key: string;
  delta: Partial<Omit<EntryScore, "lastUsedAt">>;
  at: string;
}

const GOVERNANCE_SCHEMA_VERSION = 1;
const DEFAULT_MEMORY_SCORES_FILE: VersionedEntriesFile<EntryScore> = {
  schemaVersion: GOVERNANCE_SCHEMA_VERSION,
  entries: {},
};

function usageLogFile(phrenPath: string): string {
  return memoryUsageLogFile(phrenPath);
}

function scoresJournalFile(phrenPath: string): string {
  return runtimeFile(phrenPath, "scores.jsonl");
}

function isEntryScore(value: unknown): value is EntryScore {
  if (!isRecord(value)) return false;
  return isFiniteNumber(value.impressions)
    && isFiniteNumber(value.helpful)
    && isFiniteNumber(value.repromptPenalty)
    && isFiniteNumber(value.regressionPenalty)
    && (value.explicitHelpful === undefined || isFiniteNumber(value.explicitHelpful))
    && (value.explicitReprompt === undefined || isFiniteNumber(value.explicitReprompt))
    && (value.explicitRegression === undefined || isFiniteNumber(value.explicitRegression))
    && typeof value.lastUsedAt === "string";
}

function isVersionedEntries(data: Record<string, unknown>): boolean {
  return "entries" in data || "schemaVersion" in data;
}

function entriesObject(data: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(data.entries)) return data.entries;
  return data;
}

function validateScoresData(data: unknown): boolean {
  if (!isRecord(data)) return false;
  if (isVersionedEntries(data) && !hasValidSchemaVersion(data)) return false;
  if (isVersionedEntries(data) && !isRecord(data.entries)) return false;
  return Object.values(entriesObject(data)).every((entry) => isEntryScore(entry));
}

function normalizeVersionedEntries<T>(data: Record<string, unknown>, guard: (value: unknown) => value is T): VersionedEntriesFile<T> {
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(entriesObject(data))) {
    if (guard(value)) out[key] = value;
  }
  return {
    schemaVersion: GOVERNANCE_SCHEMA_VERSION,
    entries: out,
  };
}

function readScoresFile(file: string): Record<string, EntryScore> {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_MEMORY_SCORES_FILE.entries };
    throw err;
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (!validateScoresData(parsed)) throw new Error("Invalid memory scores");
  return normalizeVersionedEntries(parsed, isEntryScore).entries;
}

function writeScoresFileUnlocked(file: string, scores: Record<string, EntryScore>): void {
  atomicWriteText(file, JSON.stringify({
    schemaVersion: GOVERNANCE_SCHEMA_VERSION,
    entries: scores,
  } satisfies VersionedEntriesFile<EntryScore>, null, 2) + "\n");
}

let scoresCache: Record<string, EntryScore> | null = null;
let scoresCachePath: string | null = null;

function appendScoreJournal(phrenPath: string, key: string, delta: ScoreJournalEntry["delta"], bestEffort = false): void {
  const file = scoresJournalFile(phrenPath);
  const entry: ScoreJournalEntry = { key, delta, at: new Date().toISOString() };
  const lock = bestEffort ? withBestEffortFileLock : withFileLock;
  lock(file, () => {
    fs.appendFileSync(file, JSON.stringify(entry) + "\n");
    journalCache = null;
  });
}

function parseScoreJournal(raw: string, context: string): ScoreJournalEntry[] {
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line: string) => {
      try {
        return JSON.parse(line) as ScoreJournalEntry;
      } catch (err: unknown) {
        logger.debug("scores", `${context} parseLine: ${errorMessage(err)}`);
        return null;
      }
    })
    .filter((entry: ScoreJournalEntry | null): entry is ScoreJournalEntry =>
      entry !== null && typeof entry.key === "string" && typeof entry.delta === "object" && entry.delta !== null
    );
}

function readScoreJournal(phrenPath: string): ScoreJournalEntry[] {
  const file = scoresJournalFile(phrenPath);
  if (!fs.existsSync(file)) return [];
  try {
    return parseScoreJournal(fs.readFileSync(file, "utf8"), "readScoreJournal");
  } catch (err: unknown) {
    debugLog(`readScoreJournal failed: ${errorMessage(err)}`);
    return [];
  }
}

function aggregateJournalScores(entries: ScoreJournalEntry[]): Record<string, EntryScore> {
  const aggregated: Record<string, EntryScore> = {};
  for (const entry of entries) {
    if (!aggregated[entry.key]) {
      aggregated[entry.key] = { impressions: 0, helpful: 0, repromptPenalty: 0, regressionPenalty: 0, lastUsedAt: "" };
    }
    const current = aggregated[entry.key];
    if (entry.delta.impressions) current.impressions += entry.delta.impressions;
    if (entry.delta.helpful) current.helpful += entry.delta.helpful;
    if (entry.delta.repromptPenalty) current.repromptPenalty += entry.delta.repromptPenalty;
    if (entry.delta.regressionPenalty) current.regressionPenalty += entry.delta.regressionPenalty;
    current.explicitHelpful = (current.explicitHelpful ?? 0) + (entry.delta.explicitHelpful ?? 0);
    current.explicitReprompt = (current.explicitReprompt ?? 0) + (entry.delta.explicitReprompt ?? 0);
    current.explicitRegression = (current.explicitRegression ?? 0) + (entry.delta.explicitRegression ?? 0);
    // Q24: carry the max journal timestamp so lastUsedAt is persisted correctly during flush
    if (entry.at && entry.at > current.lastUsedAt) current.lastUsedAt = entry.at;
  }
  return aggregated;
}

function ensureScoreEntry(scores: Record<string, EntryScore>, key: string): EntryScore {
  if (!scores[key]) {
    scores[key] = {
      impressions: 0,
      helpful: 0,
      repromptPenalty: 0,
      regressionPenalty: 0,
      explicitHelpful: 0,
      explicitReprompt: 0,
      explicitRegression: 0,
      lastUsedAt: new Date(0).toISOString(),
    };
  }
  return scores[key];
}

function loadEntryScores(phrenPath: string): Record<string, EntryScore> {
  const file = memoryScoresFile(phrenPath);
  if (scoresCache && scoresCachePath === file) return scoresCache;
  try {
    scoresCache = readScoresFile(file);
  } catch (err: unknown) {
    debugLog(`readScoresFile failed for ${file}: ${errorMessage(err)}`);
    scoresCache = {};
  }
  scoresCachePath = file;
  return scoresCache;
}

export function flushEntryScores(phrenPath: string, bestEffort = false): void {
  const file = memoryScoresFile(phrenPath);
  const journal = scoresJournalFile(phrenPath);
  const lock = bestEffort ? withBestEffortFileLock : withFileLock;
  // Serialize the read/merge/write, including acknowledgement. The ranking
  // cache may predate another writer or contain a read-error fallback.
  lock(file, () => lock(journal, () => {
    if (!fs.existsSync(journal)) return;
    const journalEntries = parseScoreJournal(fs.readFileSync(journal, "utf8"), "flushEntryScores");
    if (!journalEntries.length) return;
    const scores = readScoresFile(file);
    const aggregated = aggregateJournalScores(journalEntries);
    for (const [key, deltas] of Object.entries(aggregated)) {
      const entry = ensureScoreEntry(scores, key);
      entry.impressions += deltas.impressions;
      entry.helpful += deltas.helpful;
      entry.repromptPenalty += deltas.repromptPenalty;
      entry.regressionPenalty += deltas.regressionPenalty;
      entry.explicitHelpful = (entry.explicitHelpful ?? 0) + (deltas.explicitHelpful ?? 0);
      entry.explicitReprompt = (entry.explicitReprompt ?? 0) + (deltas.explicitReprompt ?? 0);
      entry.explicitRegression = (entry.explicitRegression ?? 0) + (deltas.explicitRegression ?? 0);
      // Persist the latest usage timestamp for diagnostics.
      if (deltas.lastUsedAt && deltas.lastUsedAt > entry.lastUsedAt) {
        entry.lastUsedAt = deltas.lastUsedAt;
      }
    }
    writeScoresFileUnlocked(file, scores);
    fs.writeFileSync(journal, "");
    scoresCache = scores;
    scoresCachePath = file;
    journalCache = null;
    journalCachePath = null;
  }));
}

export function entryScoreKey(project: string, filename: string, snippet: string): string {
  const short = snippet.replace(/\s+/g, " ").slice(0, 200);
  const digest = crypto.createHash("sha1").update(`${project}:${filename}:${short}`).digest("hex").slice(0, 12);
  return `${project}/${filename}:${digest}`;
}

export function recordInjection(phrenPath: string, key: string, sessionId?: string): void {
  try {
    appendScoreJournal(phrenPath, key, { impressions: 1 }, true);
    const session = sessionId || "none";
    const logFile = usageLogFile(phrenPath);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, `${new Date().toISOString()}\tinject\t${session}\t${key}\n`);
    const stat = fs.statSync(logFile);
    if (stat.size > 1_000_000) {
      const content = fs.readFileSync(logFile, "utf8");
      const lines = content.split("\n");
      fs.writeFileSync(logFile, lines.slice(-MAX_LOG_LINES).join("\n"));
    }
  } catch (err: unknown) {
    debugLog(`Injection bookkeeping failed: ${errorMessage(err)}`);
  }
}


/**
 * Injected snippet headers label the score key as `fb:<key>` so an agent can
 * see it. Callers are told to pass it without that prefix, but a model that
 * copies the token verbatim would otherwise score a key no `entryScoreKey`
 * can ever produce — an `ok: true` no-op, which is exactly the silent failure
 * printing the key was meant to end. Accept both spellings.
 */
export function normalizeFeedbackKey(key: string): string {
  return key.startsWith("fb:") ? key.slice(3) : key;
}

export function recordFeedback(
  phrenPath: string,
  rawKey: string,
  feedback: "helpful" | "reprompt" | "regression",
  sessionId?: string,
  source: "heuristic" | "explicit" = "heuristic",
): void {
  const key = normalizeFeedbackKey(rawKey);
  const delta: ScoreJournalEntry["delta"] = {};
  if (feedback === "helpful") delta.helpful = 1;
  if (feedback === "reprompt") delta.repromptPenalty = 1;
  if (feedback === "regression") delta.regressionPenalty = 1;
  if (source === "explicit") {
    if (feedback === "helpful") delta.explicitHelpful = 1;
    if (feedback === "reprompt") delta.explicitReprompt = 1;
    if (feedback === "regression") delta.explicitRegression = 1;
  }
  appendScoreJournal(phrenPath, key, delta);
  appendAuditLog(phrenPath, "memory_feedback", `key=${key} feedback=${feedback}`);
  // When feedback is "helpful", mark correlated query entries for future boost
  if (feedback === "helpful" && sessionId) {
    import("../query-correlation.js").then(({ markCorrelationsHelpful: markHelpful }) => {
      const colonIdx = key.indexOf(":");
      const docKey = colonIdx >= 0 ? key.slice(0, colonIdx) : key;
      markHelpful(phrenPath, sessionId, docKey);
    }).catch(() => { /* non-fatal */ });
  }
}


// Module-level cache for the journal aggregation used by getQualityMultiplier.
// Invalidated whenever a score is appended or flushEntryScores clears the journal.
let journalCache: Map<string, EntryScore> | null = null;
let journalCachePath: string | null = null;

function getJournalCache(phrenPath: string): Map<string, EntryScore> {
  const file = scoresJournalFile(phrenPath);
  if (journalCache && journalCachePath === file) return journalCache;
  // Build the cache by reading the journal once and aggregating by key
  const entries = readScoreJournal(phrenPath);
  const cache = new Map(Object.entries(aggregateJournalScores(entries)));
  journalCache = cache;
  journalCachePath = file;
  return cache;
}

export function getQualityMultiplier(phrenPath: string, key: string): number {
  const scores = loadEntryScores(phrenPath);
  const entry = scores[key];
  let helpful = entry?.explicitHelpful ?? 0;
  let reprompt = entry?.explicitReprompt ?? 0;
  let regression = entry?.explicitRegression ?? 0;

  // Use the cached journal aggregation to avoid O(n×m) reads during ranking
  const journalAgg = getJournalCache(phrenPath).get(key);
  if (journalAgg) {
    helpful += journalAgg.explicitHelpful ?? 0;
    reprompt += journalAgg.explicitReprompt ?? 0;
    regression += journalAgg.explicitRegression ?? 0;
  }

  const raw = 1 + 0.15 * helpful - 0.2 * (reprompt + 2 * regression);
  return Math.max(0.2, Math.min(1.5, raw));
}
