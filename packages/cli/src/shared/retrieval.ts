// shared-retrieval.ts — shared retrieval core used by hooks and MCP search.
import { parseStoreQualified, storeAwareProjectPath } from "../store-routing.js";
import { getProjectRemote, readProjectConfig } from "../project-config.js";
import {
  type RetentionPolicy,
  getQualityMultiplier,
  entryScoreKey,
} from "./governance.js";
import {
  queryDocRows,
  queryRows,
  type DocRow,
  type SqlJsDatabase,
  cosineFallback,
  extractSnippet,
  getDocSourceKey,
  getFragmentBoostDocs,
  decodeFiniteNumber,
  rowToDocWithRowid,
  buildIndex,
  resolveImports,
} from "./index.js";
import {
  filterTrustedFindingsDetailed,
} from "./content.js";
import { cachedCitationFreshness, citationFreshnessAnnotation, type CitationFreshnessOptions } from "../content/citation-freshness.js";
import { parseCitationComment, parseScopeComment, parseSourceComment, type CitationState, type FindingCitation } from "../content/citation.js";
import { bulletKeyText, citationStateKey, readCitationStates, type CitationStates } from "../content/citation-states.js";
import { parseCreatedDate } from "../content/metadata.js";
import { getHighImpactFindings } from "../finding/impact.js";
import { parseFindingLifecycle } from "../finding/lifecycle.js";
import { buildFtsQueryVariants, buildRelaxedFtsQuery, isFeatureEnabled, STOP_WORDS, errorMessage } from "../utils.js";
import { logger } from "../logger.js";
import * as fs from "fs";
import * as path from "path";
import { getProjectGlobBoost } from "../cli/hooks-globs.js";
import type { GitContext } from "../cli/hooks-session.js";
export type { GitContext } from "../cli/hooks-session.js";
import { vectorFallback, deterministicSeed } from "./search-fallback.js";
import { getOllamaUrl, getCloudEmbeddingUrl } from "./ollama.js";
import { keywordFallbackSearch } from "../core/search.js";
import { debugLog, isMemoryScopeVisible, normalizeMemoryScope } from "../shared.js";
import type { RecallDocRef, RecallFloorDecision } from "../recall/types.js";
import { bulletHash } from "../recall/repeat.js";

// ── Scoring constants ─────────────────────────────────────────────────────────

/** Number of docs sampled for token-overlap semantic fallback search. */
const SEMANTIC_FALLBACK_SAMPLE_LIMIT = 100;
const SEMANTIC_FALLBACK_WINDOW_COUNT = 4;

/** Minimum overlap score for a doc to be included in semantic fallback results. */
const SEMANTIC_OVERLAP_MIN_SCORE = 0.25;
const VECTOR_FALLBACK_SKIP_COUNT = 3;
const VECTOR_FALLBACK_STRONG_MATCH_SCORE = 0.2;
const LOCAL_QUERY_OVERLAP_WEIGHT = 3.5;
const CROSS_PROJECT_QUERY_OVERLAP_WEIGHT = 1.35;
const WEAK_CROSS_PROJECT_OVERLAP_MAX = 0.18;
const WEAK_CROSS_PROJECT_OVERLAP_PENALTY = 0.75;
const LOW_FOCUS_SNIPPET_SCORE = 0.3;
const VERY_LOW_FOCUS_SNIPPET_SCORE = 0.14;

/**
 * Per-snippet overhead charged against the token budget: the header line
 * (`[<source key>] (<type>) fb:<score key>`) plus its blank separator.
 *
 * Selection and rendering MUST charge the same amount. When they drifted
 * apart, `selectSnippets` admitted a snippet on one estimate and
 * `buildHookOutput` re-checked it against a larger one, silently dropping a
 * middle snippet that legitimately fit.
 */
export const SNIPPET_OVERHEAD_TOKENS = 24;
const LOW_FOCUS_SNIPPET_LINE_CAP = 3;
const LOW_FOCUS_SNIPPET_CHAR_FRACTION = 0.55;
/** Query-relevance floor (see applyRelevanceFloor). A doc with no structural
 * signal must clear this query-overlap score to be worth injecting; on the
 * overlapScore scale (matched / max(2, min(tokens, 10))) ~0.12 means "shares at
 * least one query token" — enough to drop priors-only noise without hurting
 * recall. Cross-project docs face a higher bar. Tunable via
 * PHREN_MIN_QUERY_RELEVANCE (0 disables the floor). */
const DEFAULT_MIN_QUERY_RELEVANCE = 0.12;
const CROSS_PROJECT_MIN_QUERY_RELEVANCE = 0.25;
/** A chunk (one bullet or paragraph) must match this many distinct prompt
 * keywords before its doc is worth injecting. */
const MIN_CHUNK_MATCHES = 2;
/** The matched keywords' summed rarity (normalised IDF, 0..1 each) a chunk
 * needs. Common words across the index ("main", "push", "agent") weigh little,
 * project and technical terms a lot, so a prompt of common words clears
 * nothing. With no detected project (the conductor) the bar is higher. */
const MIN_CHUNK_RARITY = 0.55;
const NO_PROJECT_MIN_CHUNK_RARITY = 0.6;
/** A chunk that matches only MIN_CHUNK_MATCHES keywords must include one this rare: two everyday
 * words ("honest", "good") in one bullet are a coincidence, a rare word is a topic. Measured on a
 * 29-project store: everyday words sit at 0.2-0.45, the terms questions turn on mostly above 0.5. */
const MIN_ANCHOR_RARITY = 0.5;
/** A word in about half the store's docs or more ("work", the store's own folder name) is no evidence of a topic: it does not count toward MIN_CHUNK_MATCHES. */
const MIN_MATCH_RARITY = 0.1;
/** A row whose bullet carries under this share of the strongest row's matched rarity is a side match, mostly noise. */
const MIN_SHARE_OF_BEST_RARITY = 0.6;
/** Rarity for a token the index never saw, or when no index is at hand. */
const DEFAULT_TOKEN_RARITY = 0.5;

/** Fraction of bullets that must be low-value before applying the low-value penalty. */
const LOW_VALUE_BULLET_FRACTION = 0.5;

// ── Intent and scoring helpers ───────────────────────────────────────────────

const INTENT_SKILL_CMD_RE = /(?:^|\s)\/(?!(?:home|usr|var|tmp|etc|opt|api|mnt)\b)[a-z][\w-]*\b/;
const INTENT_SKILL_KW_RE = /\bskill\b/;
const INTENT_DEBUG_RE = /\b(bug(?:s|gy)?|debug(?:s|ged|ging|gers?)?|errors?|fix(?:es|ed|ing)?|broken|break(?:s|ing)?|regressions?|fail(?:s|ed|ing|ures?)?|stack traces?|exit(?:s|ed)?|crash(?:es|ed|ing)?|hang(?:s|ing)?|exceptions?|traceback|panic(?:s|ked)?|segfault|flaky|time[ds] out|timeouts?|not working|does ?n[o']t work)\b/;
const INTENT_REVIEW_RE = /\b(review(?:s|ed|ing|ers?)?|audit(?:s|ed|ing)?|prs?|pull requests?|nits?|nitpick(?:s|ed|ing)?|refactor(?:s|ed|ing)?)\b/;
const INTENT_BUILD_RE = /\b((?:re)?build(?:s|ing)?|deploy(?:s|ed|ing|ments?)?|releas(?:e[sd]?|ing)|ci|workflows?|pipelines?|test(?:s|ing|ed)?)\b/;
const INTENT_DOCS_RE = /\b(doc|docs|readme|explain|guide|instructions?)\b/;

export function detectTaskIntent(prompt: string): "debug" | "review" | "build" | "docs" | "skill" | "general" {
  const p = prompt.toLowerCase();
  if (INTENT_SKILL_CMD_RE.test(p) || INTENT_SKILL_KW_RE.test(p)) return "skill";
  if (INTENT_DEBUG_RE.test(p)) return "debug";
  if (INTENT_REVIEW_RE.test(p)) return "review";
  if (INTENT_BUILD_RE.test(p)) return "build";
  if (INTENT_DOCS_RE.test(p)) return "docs";
  return "general";
}

function intentBoost(intent: string, docType: string): number {
  if (intent === "debug" && (docType === "findings" || docType === "reference")) return 3;
  if (intent === "review" && (docType === "canonical" || docType === "changelog")) return 3;
  if (intent === "build" && docType === "reference") return 2;
  if (intent === "docs" && (docType === "summary" || docType === "claude")) return 2;
  if (docType === "canonical") return 2;
  return 0;
}

// fileRelevanceBoost runs once per candidate doc during ranking, all sharing the
// same changedFiles Set. Cache the normalized view (keyed by the Set instance) so
// path normalization happens once per ranking pass instead of once per doc.
const _normalizedChangedFiles = new WeakMap<Set<string>, { basenames: Set<string>; paths: string[] }>();
function normalizeChangedFiles(changedFiles: Set<string>): { basenames: Set<string>; paths: string[] } {
  let cached = _normalizedChangedFiles.get(changedFiles);
  if (cached) return cached;
  const basenames = new Set<string>();
  const paths: string[] = [];
  for (const cf of changedFiles) {
    const n = cf.replace(/\\/g, "/");
    basenames.add(path.basename(n));
    paths.push(n);
  }
  cached = { basenames, paths };
  _normalizedChangedFiles.set(changedFiles, cached);
  return cached;
}

export function fileRelevanceBoost(filePath: string, changedFiles: Set<string>): number {
  if (changedFiles.size === 0) return 0;
  const normalized = filePath.replace(/\\/g, "/");
  const docBasename = path.basename(normalized);
  const { basenames, paths } = normalizeChangedFiles(changedFiles);
  // Exact basename match to avoid 'index.ts' matching 'shared-index.ts'
  if (basenames.has(docBasename)) return 3;
  // Also match if the full changed-file path is a suffix of the doc path
  for (const n of paths) {
    if (normalized.endsWith(`/${n}`)) return 3;
  }
  return 0;
}

function branchTokens(branch: string): string[] {
  return branch
    .split(/[\/._-]/g)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 2 && !["main", "master", "feature", "fix", "bugfix", "hotfix"].includes(s));
}

export function branchMatchBoost(content: string, branch: string | undefined): number {
  if (!branch) return 0;
  const text = content.toLowerCase();
  const tokens = branchTokens(branch);
  let score = 0;
  for (const token of tokens) {
    if (text.includes(token)) score += 1;
  }
  return Math.min(3, score);
}

let _lowValueRegex: RegExp | null = null;
let _lowValuePatternKey = "";
function getLowValuePattern(): RegExp {
  const key = (process.env.PHREN_LOW_VALUE_PATTERNS) || "";
  if (_lowValueRegex && _lowValuePatternKey === key) return _lowValueRegex;
  const defaults = ["fixed stuff", "updated things", "misc", "temp", "wip", "todo", "placeholder", "cleanup"];
  const configured = key.split(",").map((s) => s.trim()).filter(Boolean);
  const fragments = configured.length ? configured : defaults;
  _lowValueRegex = new RegExp(`(${fragments.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "i");
  _lowValuePatternKey = key;
  return _lowValueRegex;
}

function lowValuePenalty(content: string, docType: string): number {
  if (docType !== "findings") return 0;
  const bullets = content.split("\n").filter((l) => l.startsWith("- "));
  if (bullets.length === 0) return 0;
  const pattern = getLowValuePattern();
  const low = bullets.filter((b) => pattern.test(b) || b.length < 16).length;
  return low >= Math.ceil(bullets.length * LOW_VALUE_BULLET_FRACTION) ? 2 : 0;
}

// ── Token and snippet helpers ────────────────────────────────────────────────

function normalizeToken(token: string): string {
  let normalized = token.toLowerCase().replace(/[^a-z0-9_-]/g, "");
  if (normalized.length > 4 && normalized.endsWith("s") && !normalized.endsWith("ss")) normalized = normalized.slice(0, -1);
  return normalized;
}

export function tokenizeForOverlap(text: string, maxTokens = 24): string[] {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9_\-\s]/g, " ")
    .split(/\s+/)
    .map(normalizeToken)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
  const uniqueTokens = [...new Set(tokens)];
  if (!Number.isFinite(maxTokens) || maxTokens < 1) return uniqueTokens;
  return uniqueTokens.slice(0, maxTokens);
}

/** A bullet's tokens: whole words plus the parts of joined ones, so "allowlist" matches `lint-allowlist`. */
function textTokens(text: string): Set<string> {
  const tokens = new Set(tokenizeForOverlap(text, Number.POSITIVE_INFINITY));
  for (const token of [...tokens]) {
    if (!/[-_]/.test(token)) continue;
    for (const part of [token.replace(/^[-_]+|[-_]+$/g, ""), ...token.split(/[-_]+/)]) {
      const normalized = normalizeToken(part);
      if (normalized.length > 1 && !STOP_WORDS.has(normalized)) tokens.add(normalized);
    }
  }
  return tokens;
}

function overlapScore(queryTokens: string[], content: string, parts = true): number {
  if (!queryTokens.length) return 0;
  const contentTokens = parts ? textTokens(content) : new Set(tokenizeForOverlap(content, Number.POSITIVE_INFINITY));
  if (!contentTokens.size) return 0;
  let matched = 0;
  for (const token of queryTokens) {
    if (contentTokens.has(token)) matched += 1;
  }
  const denominator = Math.max(2, Math.min(queryTokens.length, 10));
  return matched / denominator;
}

function docOverlapScore(queryTokens: string[], doc: DocRow): number {
  // Never the path: every store path contains "/.phren/", so "phren" would match every doc.
  const corpus = `${doc.project} ${doc.filename} ${doc.type}\n${doc.content.slice(0, 5000)}`;
  // Whole words only: this scores the first pages of up to 100 sampled docs per prompt.
  return overlapScore(queryTokens, corpus, false);
}

/** A doc's bullets (with their continuation lines) or, with none, its
 * paragraphs: the unit relevance is judged on. Topic archives are one doc
 * with hundreds of bullets, so a whole-file score matches almost anything. */
export function contentChunks(content: string, maxChunks = 600): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  const flush = () => { if (current.length) chunks.push(current.join("\n")); current = []; };
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) { flush(); continue; }
    if (/^([-*+]|\d+[.)])\s/.test(trimmed) || trimmed.startsWith("#")) flush();
    current.push(line);
    if (chunks.length >= maxChunks) break;
  }
  flush();
  return chunks.slice(0, maxChunks);
}

export interface ChunkMatch { chunk: string; distinct: number; rarity: number; matched: string[] }

// Ranking, the floor and selection read the same rows within one prompt: split each row once, tokenise a chunk once.
type CachedChunk = { chunk: string; lower: string; tokens?: Set<string> };
const chunkCache = new WeakMap<object, { content: string; chunks: CachedChunk[] }>();

function cachedChunks(doc: Pick<DocRow, "content">): CachedChunk[] {
  const cached = chunkCache.get(doc);
  if (cached && cached.content === doc.content) return cached.chunks;
  const chunks = contentChunks(doc.content).map((chunk) => ({ chunk, lower: chunk.toLowerCase() }));
  chunkCache.set(doc, { content: doc.content, chunks });
  return chunks;
}

/** The doc's best chunk for this prompt: most summed keyword rarity among
 * chunks with the most distinct keyword matches. */
export function bestChunkMatch(queryTokens: string[], doc: Pick<DocRow, "content">, rarity?: Map<string, number>): ChunkMatch | null {
  if (!queryTokens.length) return null;
  const wanted = new Set(queryTokens);
  let best: ChunkMatch | null = null;
  let bestSize = 0;
  for (const entry of cachedChunks(doc)) {
    // A chunk's tokens are substrings of its lowercase text, so one containing no keyword matches none.
    if (!queryTokens.some((token) => entry.lower.includes(token))) continue;
    entry.tokens ??= textTokens(entry.chunk);
    const { chunk, tokens } = entry;
    const matched: string[] = [];
    let weight = 0;
    for (const token of wanted) {
      if (!tokens.has(token)) continue;
      matched.push(token);
      weight += rarity?.get(token) ?? DEFAULT_TOKEN_RARITY;
    }
    const distinct = matched.length;
    if (!distinct) continue;
    // On a full tie the shorter chunk wins: the same keywords in fewer words are its subject, not a passing mention.
    const tie = weight === best?.rarity && (distinct > best.distinct || (distinct === best.distinct && tokens.size < bestSize));
    if (!best || weight > best.rarity || tie) { best = { chunk, distinct, rarity: weight, matched }; bestSize = tokens.size; }
  }
  return best;
}

/** Overlap of the doc's name and its best chunk: a topic archive of hundreds of
 * bullets ranks by the bullet the floor and selection use, not by its first pages. */
function bestChunkOverlapScore(queryTokens: string[], doc: DocRow, rarity?: Map<string, number>): number {
  const match = bestChunkMatch(queryTokens, doc, rarity);
  return overlapScore(queryTokens, `${doc.project} ${doc.filename} ${doc.type}\n${match?.chunk ?? ""}`);
}

/** How rare each prompt token is across the index: normalised IDF, 1 for a
 * token in one doc, near 0 for one in every doc. One FTS count per token. */
/** `tokenRarity` for a prompt's keywords, tokenised as the floor tokenises them. */
export function promptRarity(db: SqlJsDatabase | null | undefined, keywords: string, maxTokens = 12): Map<string, number> {
  return tokenRarity(db, tokenizeForOverlap(keywords), maxTokens);
}

export function tokenRarity(db: SqlJsDatabase | null | undefined, queryTokens: string[], maxTokens = 12): Map<string, number> {
  const rarity = new Map<string, number>();
  if (!db || !queryTokens.length) return rarity;
  try {
    const total = Number(queryRows(db, "SELECT COUNT(*) FROM docs", [])?.[0]?.[0] ?? 0);
    if (!(total > 1)) return rarity;
    const scale = Math.log(total + 1);
    for (const token of queryTokens.slice(0, Math.min(maxTokens, 24))) {
      if (!/^[a-z0-9_-]+$/.test(token)) continue;
      const df = Number(queryRows(db, "SELECT COUNT(*) FROM docs WHERE docs MATCH ?", [`"${token}"*`])?.[0]?.[0] ?? 0);
      rarity.set(token, Math.max(0, Math.min(1, Math.log((total + 1) / (df + 1)) / scale)));
    }
  } catch { /* the default rarity stands in */ }
  return rarity;
}

function loadSemanticFallbackWindow(
  db: SqlJsDatabase,
  startRowid: number,
  limit: number,
  project?: string | null,
  wrapBefore?: number,
): Array<{ rowid: number; doc: DocRow }> {
  const where = [
    project ? "project = ?" : "",
    wrapBefore === undefined ? "rowid >= ?" : "rowid < ?",
  ].filter(Boolean).join(" AND ");
  const params = [
    ...(project ? [project] : []),
    wrapBefore ?? startRowid,
    limit,
  ];
  const rows = queryRows(
    db,
    `SELECT rowid, project, filename, type, content, path FROM docs WHERE ${where} ORDER BY rowid LIMIT ?`,
    params
  ) || [];
  return rows.map((row) => rowToDocWithRowid(row));
}

// k=60 is the standard RRF constant from Cormack et al. (2009); higher values reduce
// the impact of top-ranked results, lower values amplify them. 60 is the community default.
const RRF_K = 60;

/**
 * Item 4: Reciprocal Rank Fusion — merges ranked result lists from multiple search tiers.
 * Documents appearing in multiple tiers get a higher combined score.
 * Formula: score(d) = Σ 1/(k + rank_i) for each tier i containing d, where k=60 (standard).
 */
/** @internal Exported for tests. */
export function rrfMerge(tiers: DocRow[][], k = RRF_K): DocRow[] {
  const scores = new Map<string, number>();
  const docs = new Map<string, DocRow>();
  for (const tier of tiers) {
    for (let rank = 0; rank < tier.length; rank++) {
      const doc = tier[rank];
      const key = doc.path || `${doc.project}/${doc.filename}`;
      if (!docs.has(key)) docs.set(key, doc);
      scores.set(key, (scores.get(key) ?? 0) + 1 / (k + rank + 1));
    }
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key]) => docs.get(key)!);
}

function semanticFallbackDocs(db: SqlJsDatabase, prompt: string, project?: string | null): DocRow[] {
  const terms = tokenizeForOverlap(prompt);
  if (!terms.length) return [];
  const sampleLimit = SEMANTIC_FALLBACK_SAMPLE_LIMIT;
  const statsRows = queryRows(
    db,
    project
      ? "SELECT MIN(rowid), MAX(rowid), COUNT(*) FROM docs WHERE project = ?"
      : "SELECT MIN(rowid), MAX(rowid), COUNT(*) FROM docs",
    project ? [project] : []
  );
  if (!statsRows?.length) return [];

  let minRowid = 0;
  let maxRowid = 0;
  let rowCount = 0;
  try {
    minRowid = decodeFiniteNumber(statsRows[0][0], "semanticFallbackDocs.minRowid");
    maxRowid = decodeFiniteNumber(statsRows[0][1], "semanticFallbackDocs.maxRowid");
    rowCount = decodeFiniteNumber(statsRows[0][2], "semanticFallbackDocs.rowCount");
  } catch {
    return [];
  }
  if (rowCount <= 0 || maxRowid < minRowid) return [];

  const cappedLimit = Math.min(sampleLimit, rowCount);
  const docs: DocRow[] = [];
  const seenRowids = new Set<number>();
  const pushRows = (rows: Array<{ rowid: number; doc: DocRow }>) => {
    for (const row of rows) {
      if (seenRowids.has(row.rowid)) continue;
      seenRowids.add(row.rowid);
      docs.push(row.doc);
      if (docs.length >= cappedLimit) break;
    }
  };

  if (rowCount <= cappedLimit) {
    pushRows(loadSemanticFallbackWindow(db, minRowid, cappedLimit, project));
  } else {
    const span = Math.max(1, maxRowid - minRowid + 1);
    const windowCount = Math.min(SEMANTIC_FALLBACK_WINDOW_COUNT, cappedLimit);
    const perWindow = Math.max(1, Math.ceil(cappedLimit / windowCount));
    const stride = Math.max(1, Math.floor(span / windowCount));
    const seed = deterministicSeed(`${project ?? "*"}\n${terms.join(" ")}`);
    for (let i = 0; i < windowCount && docs.length < cappedLimit; i++) {
      const offset = (seed + i * stride) % span;
      const startRowid = minRowid + offset;
      pushRows(loadSemanticFallbackWindow(db, startRowid, perWindow, project));
      if (docs.length >= cappedLimit) break;
      pushRows(loadSemanticFallbackWindow(db, startRowid, perWindow, project, startRowid));
    }
  }

  if (docs.length < cappedLimit) {
    pushRows(loadSemanticFallbackWindow(db, minRowid, cappedLimit - docs.length, project));
  }

  const scored = docs
    .map((doc) => {
      const score = docOverlapScore(terms, doc);
      return { doc, score };
    })
    .filter((x) => x.score >= SEMANTIC_OVERLAP_MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((x) => x.doc);

  return scored;
}

/** @internal Exported for tests. */
function shouldRunVectorExpansion(
  rows: DocRow[] | null,
  prompt: string,
  desiredResults = VECTOR_FALLBACK_SKIP_COUNT
): boolean {
  if (!rows || rows.length === 0) return true;
  const targetCount = Math.max(2, Math.min(VECTOR_FALLBACK_SKIP_COUNT, desiredResults));
  if (rows.length >= targetCount) return false;

  const queryTokens = tokenizeForOverlap(prompt);
  if (queryTokens.length === 0) return false;

  const bestOverlap = rows
    .slice(0, 2)
    .reduce((maxScore, doc) => Math.max(maxScore, docOverlapScore(queryTokens, doc)), 0);

  return bestOverlap < VECTOR_FALLBACK_STRONG_MATCH_SCORE;
}

function approximateTokens(text: string): number {
  return Math.ceil(text.length / 3.5 + (text.match(/\s+/g) || []).length * 0.1);
}

function compactSnippet(snippet: string, maxLines: number, maxChars: number): string {
  const lines = snippet
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0)
    .slice(0, Math.max(1, maxLines));
  let out = lines.join("\n");
  if (out.length > maxChars) out = out.slice(0, Math.max(24, maxChars - 1)).trimEnd() + "\u2026";
  return out;
}


// ── Search ───────────────────────────────────────────────────────────────────

// Memory every project shares: team folders, and global (preferences and rules that hold in every project).
const SHARED_PROJECTS = ["shared", "org", "global"];

export function searchDocuments(
  db: SqlJsDatabase,
  safeQuery: string,
  prompt: string,
  keywords: string,
  detectedProject: string | null,
  searchAllProjects = false,
  phrenPath?: string
): DocRow[] | null {
  const ref = detectedProject;
  const directory = ref?.includes("/") && phrenPath ? storeAwareProjectPath(phrenPath, ref) : null;
  if (ref && directory) detectedProject = parseStoreQualified(ref).projectName;
  // Tier 1: FTS5 — run project-scoped and global in one pass, dedup
  const ftsDocs: DocRow[] = [];
  const ftsSeenKeys = new Set<string>();
  const relaxedQuery = buildRelaxedFtsQuery(keywords || prompt, detectedProject, phrenPath);

  const addFtsRows = (rows: DocRow[] | null) => {
    if (!rows) return;
    for (const doc of rows) {
      if (directory && doc.project === detectedProject && !doc.path.startsWith(directory + path.sep)) continue;
      const key = doc.path || `${doc.project}/${doc.filename}`;
      if (!ftsSeenKeys.has(key)) { ftsSeenKeys.add(key); ftsDocs.push(doc); }
    }
  };
  const runScopedFtsQuery = (query: string) => {
    if (!query) return;
    if (detectedProject) {
      addFtsRows(queryDocRows(
        db,
        `SELECT project, filename, type, content, path FROM docs WHERE docs MATCH ? AND project = ?${directory ? " AND instr(path, ?) = 1" : ""} ORDER BY rank LIMIT 7`,
        directory ? [query, detectedProject, directory + path.sep] : [query, detectedProject]
      ));
    }

    if (searchAllProjects || !detectedProject) {
      addFtsRows(queryDocRows(
        db,
        "SELECT project, filename, type, content, path FROM docs WHERE docs MATCH ? ORDER BY rank LIMIT 10",
        [query]
      ));
      return;
    }

    const scopeProjects = [detectedProject, ...SHARED_PROJECTS];
    const placeholders = scopeProjects.map(() => "?").join(", ");
    addFtsRows(queryDocRows(
      db,
      `SELECT project, filename, type, content, path FROM docs WHERE docs MATCH ? AND project IN (${placeholders}) ORDER BY rank LIMIT 10`,
      [query, ...scopeProjects]
    ));
  };

  runScopedFtsQuery(safeQuery);
  // Relax when the strict query found nothing in the prompt's own project: a shared or global file
  // that happens to hold every keyword must not stop the search of the project itself.
  const ownRows = detectedProject ? ftsDocs.filter((doc) => doc.project === detectedProject) : ftsDocs;
  if (ownRows.length === 0 && relaxedQuery && relaxedQuery !== safeQuery) {
    runScopedFtsQuery(relaxedQuery);
  }

  // Tier 2: Token-overlap semantic — always run, scored independently
  const semanticDocs = semanticFallbackDocs(db, `${prompt}\n${keywords}`, detectedProject);

  // Merge with Reciprocal Rank Fusion so documents found by both tiers rank highest
  const merged = rrfMerge([ftsDocs, semanticDocs]);
  if (merged.length === 0) return null;
  return (ref && phrenPath ? projectRows(merged, ref, phrenPath) : merged)?.slice(0, 12) ?? null;
}

/**
 * Async variant of searchDocuments that also runs real vector search (Tier 3)
 * when cloud embeddings (PHREN_EMBEDDING_API_URL) or Ollama are available.
 * Falls back to the sync result if vector search is unavailable or fails.
 */
export async function searchDocumentsAsync(
  db: SqlJsDatabase,
  safeQuery: string,
  prompt: string,
  keywords: string,
  detectedProject: string | null,
  searchAllProjects = false,
  phrenPath?: string
): Promise<DocRow[] | null> {
  const lookup = detectedProject ? parseStoreQualified(detectedProject).projectName : undefined;
  const scope = (rows: DocRow[]) => detectedProject && phrenPath ? projectRows(rows, detectedProject, phrenPath) ?? [] : rows;
  // Sync result (Tier 1 + Tier 2)
  let syncResult = searchDocuments(db, safeQuery, prompt, keywords, detectedProject, searchAllProjects, phrenPath);
  if (!syncResult || syncResult.length === 0) {
    const keywordRows = keywordFallbackSearch(
      db,
      prompt,
      { project: lookup, limit: 8 }
    );
    if (keywordRows?.length) syncResult = scope(keywordRows);
  }

  // Tier 3: Real vector search — only if embeddings are available and phrenPath provided
  const hasVectorBackend = Boolean(getCloudEmbeddingUrl() || getOllamaUrl());
  if (!phrenPath || !hasVectorBackend || !shouldRunVectorExpansion(syncResult, `${prompt}\n${keywords}`)) {
    return syncResult;
  }

  try {
    const existingPaths = new Set<string>(
      (syncResult ?? []).map((d) => d.path || `${d.project}/${d.filename}`)
    );
    const vectorDocs = scope(await vectorFallback(phrenPath, `${prompt}\n${keywords}`, existingPaths, 8, lookup ?? null, () => indexedDocuments(db)));
    if (vectorDocs.length === 0) return syncResult;

    // RRF-merge all three tiers
    const tiers: DocRow[][] = [syncResult ?? [], vectorDocs];
    const merged = rrfMerge(tiers);
    if (merged.length === 0) return syncResult;
    return merged.slice(0, 12);
  } catch (err: unknown) {
    // Vector search failure is non-fatal — return sync result
    logger.debug("hybridSearch vectorFallback", errorMessage(err));
    return syncResult;
  }
}

// The shared index stores bare names. Scope every search tier, including
// canonical documents, by its source path without changing the cached index.
export function projectRows(rows: DocRow[] | null, project: string, root: string): DocRow[] | null {
  if (!rows || !project.includes("/")) return rows;
  const dir = storeAwareProjectPath(root, project);
  const { projectName } = parseStoreQualified(project);
  return rows.flatMap(row => {
    if (row.project !== projectName) return [row];
    return dir && row.path.startsWith(dir + path.sep) ? [{ ...row, project }] : [];
  });
}

function indexedDocuments(db: SqlJsDatabase): Map<string, Pick<DocRow, "project" | "filename" | "type">> {
  return new Map((queryDocRows(db, "SELECT project, filename, type, '' AS content, path FROM docs", []) ?? []).map((row) => [row.path, row]));
}

export interface SearchKnowledgeRowsOptions {
  query: string;
  maxResults: number;
  fetchLimit?: number;
  pinnedProject?: string;
  filterProject?: string | null;
  filterType?: string | null;
  phrenPath: string;
}

export interface SearchKnowledgeRowsResult {
  safeQuery: string;
  rows: DocRow[] | null;
  usedFallback: boolean;
}

export async function searchKnowledgeRows(
  db: SqlJsDatabase,
  options: SearchKnowledgeRowsOptions,
): Promise<SearchKnowledgeRowsResult> {
  const {
    query,
    maxResults,
    fetchLimit = maxResults,
    filterType,
    phrenPath,
  } = options;
  const filterProject = options.filterProject && parseStoreQualified(options.filterProject).projectName;
  const queryVariants = buildFtsQueryVariants(query, filterProject, phrenPath);
  const safeQuery = queryVariants[0] ?? "";
  if (!safeQuery) return { safeQuery, rows: null, usedFallback: false };

  let sql = "SELECT project, filename, type, content, path FROM docs WHERE docs MATCH ?";
  const params: Array<string | number> = [safeQuery];
  if (filterProject) {
    sql += " AND project = ?";
    params.push(filterProject);
    if (options.filterProject?.includes("/")) {
      const dir = storeAwareProjectPath(phrenPath, options.filterProject);
      if (!dir) return { safeQuery, rows: null, usedFallback: false };
      sql += " AND instr(path, ?) = 1";
      params.push(dir + path.sep);
    }
  }
  // Exclude other copies before LIMIT so they cannot displace a matching result.
  if (!filterProject && options.pinnedProject) {
    const dir = storeAwareProjectPath(phrenPath, options.pinnedProject);
    sql += dir ? " AND (project <> ? OR instr(path, ?) = 1)" : " AND project <> ?";
    params.push(parseStoreQualified(options.pinnedProject).projectName);
    if (dir) params.push(dir + path.sep);
  }
  if (filterType) {
    sql += " AND type = ?";
    params.push(filterType);
  }
  sql += " ORDER BY rank LIMIT ?";
  params.push(fetchLimit);

  let activeFtsQuery = safeQuery;
  let rows = queryDocRows(db, sql, params);
  if ((!rows || rows.length === 0) && queryVariants.length > 1) {
    for (const variant of queryVariants.slice(1)) {
      const relaxedParams = [...params];
      relaxedParams[0] = variant;
      rows = queryDocRows(db, sql, relaxedParams);
      if (rows?.length) {
        activeFtsQuery = variant;
        break;
      }
    }
  }

  let usedFallback = false;

  if (rows && rows.length < 3) {
    const ftsRowids = new Set<number>();
    try {
      let rowidSql = "SELECT rowid, project, filename, type, content, path FROM docs WHERE docs MATCH ?";
      const rowidParams: Array<string | number> = [activeFtsQuery];
      if (filterProject) {
        rowidSql += " AND project = ?";
        rowidParams.push(filterProject);
      }
      if (filterType) {
        rowidSql += " AND type = ?";
        rowidParams.push(filterType);
      }
      rowidSql += " ORDER BY rank LIMIT ?";
      rowidParams.push(maxResults);
      const rowidResult = db.exec(rowidSql, rowidParams);
      if (rowidResult?.length && rowidResult[0]?.values?.length) {
        for (const row of rowidResult[0].values) {
          ftsRowids.add(rowToDocWithRowid(row).rowid);
        }
      }
    } catch (err: unknown) {
      debugLog(`rowid dedup query failed: ${errorMessage(err)}`);
    }

    const cosineResults = cosineFallback(db, query, ftsRowids, maxResults - rows.length)
      .filter((doc) => (!filterProject || doc.project === filterProject) && (!filterType || doc.type === filterType));
    if (cosineResults.length > 0) {
      rows = [...rows, ...cosineResults];
      usedFallback = true;
    }
  }

  if (!rows) {
    const cosineResults = cosineFallback(db, query, new Set<number>(), maxResults)
      .filter((doc) => (!filterProject || doc.project === filterProject) && (!filterType || doc.type === filterType));
    if (cosineResults.length > 0) {
      rows = cosineResults;
      usedFallback = true;
    }
  }

  if (!rows) {
    const fallbackRows = keywordFallbackSearch(db, query, {
      project: filterProject ?? undefined,
      type: filterType ?? undefined,
      limit: maxResults,
    });
    if (fallbackRows) {
      rows = fallbackRows;
      usedFallback = true;
    }
  }

  if (shouldRunVectorExpansion(rows, query, maxResults)) {
    try {
      const existingRows = rows ?? [];
      const alreadyFoundPaths = new Set(existingRows.map((row) => row.path));
      const vecRows = await vectorFallback(
        phrenPath,
        query,
        alreadyFoundPaths,
        Math.max(0, maxResults - existingRows.length),
        filterProject ?? undefined,
        () => indexedDocuments(db),
      );
      const filteredVecRows = filterType ? vecRows.filter((row) => row.type === filterType) : vecRows;
      if (filteredVecRows.length > 0) {
        rows = [...existingRows, ...filteredVecRows];
        usedFallback = true;
      }
    } catch (err: unknown) {
      logger.debug("vectorFallback", errorMessage(err));
    }
  }

  return { safeQuery, rows: options.filterProject ? projectRows(rows, options.filterProject, phrenPath) : rows, usedFallback };
}

// ── Federation search ─────────────────────────────────────────────────────────

export interface FederatedDocRow extends DocRow {
  /** The phren store path this result came from (undefined = local store). */
  federationSource?: string;
  /** Human-readable store name from the registry. */
  storeName?: string;
  /** Immutable store ID from the registry. */
  storeId?: string;
}

/**
 * Search additional phren stores defined in the store registry (or PHREN_FEDERATION_PATHS).
 * Returns an array of results tagged with their source store. Read-only — no mutations.
 */
export async function searchFederatedStores(
  localPhrenPath: string,
  options: Omit<SearchKnowledgeRowsOptions, "phrenPath">,
): Promise<FederatedDocRow[]> {
  // Registered non-primary stores are already included in the main FTS index
  // by buildIndex (via getAllStoreProjectDirs). Only search unregistered
  // federation paths from PHREN_FEDERATION_PATHS to avoid double indexing.
  let registeredStorePaths: Set<string>;
  try {
    const { getNonPrimaryStores } = await import("../store-registry.js");
    registeredStorePaths = new Set(getNonPrimaryStores(localPhrenPath).map((s) => s.path));
  } catch {
    registeredStorePaths = new Set();
  }

  const raw = process.env.PHREN_FEDERATION_PATHS ?? "";
  const nonPrimaryStores = raw.split(":").map((p) => p.trim())
    .filter((p) => p.length > 0 && p !== localPhrenPath && !registeredStorePaths.has(p) && fs.existsSync(p))
    .map((p) => ({ path: p, name: path.basename(p), id: "" }));

  if (nonPrimaryStores.length === 0) return [];

  const allRows: FederatedDocRow[] = [];

  for (const store of nonPrimaryStores) {
    try {
      const federatedDb = await buildIndex(store.path);
      const result = await searchKnowledgeRows(federatedDb, { ...options, phrenPath: store.path });
      if (result.rows && result.rows.length > 0) {
        for (const row of result.rows) {
          allRows.push({
            ...row,
            federationSource: store.path,
            storeName: store.name,
            storeId: store.id || undefined,
          });
        }
      }
    } catch (err: unknown) {
      logger.debug(`federatedSearch store=${store.name}`, errorMessage(err));
      // Federation errors are non-fatal — continue with other stores
    }
  }

  return allRows;
}

// ── Trust filter ─────────────────────────────────────────────────────────────

// "knowledge" was a doc type until the 0.0.x renames; classifyFile can no
// longer produce it, so listing it here was dead weight that made the set
// read as broader than it is.
const TRUST_FILTERED_TYPES = new Set(["findings", "reference"]);

/** Bullets marked superseded or retracted are history, never injected. The index
 * drops them only from FINDINGS.md; topic archives keep them for the record. */
const RETIRED_STATUSES = new Set(["superseded", "retracted"]);

const isRetired = (line: string) => RETIRED_STATUSES.has(parseFindingLifecycle(line).status);

function dropRetiredBullets(content: string): string {
  if (!content.includes("phren:status") && !content.includes("superseded_by")) return content;
  return content
    .split("\n")
    .filter((line) => !(line.trimStart().startsWith("- ") && isRetired(line)))
    .join("\n");
}

/** Whether the file still says what the index says: a finding removed, reworded or retired since is not injected from an old index. */
function stillInSource(line: string, source: SourceBullet | undefined, keepRetired: boolean): boolean {
  return !!source && bulletKeyText(source.line) === bulletKeyText(line) && (keepRetired || !isRetired(source.line));
}

/**
 * Doc types that must never be pushed into an agent's prompt automatically.
 *
 * - `notes` — personal scratch context; the user's, not the agent's.
 * - `review-queue` — review.md, which is a *quarantine*. Its entries are candidates
 *   nobody has approved yet, and the trust filter does not even look at them (they are
 *   not in TRUST_FILTERED_TYPES), so an unreviewed line would reach a prompt with no
 *   staleness, confidence, or citation checks at all. Injecting the queue would also
 *   defeat the point of having a queue: approve/reject would decide nothing, because
 *   the content is already in play.
 *
 * Both remain indexed and reachable through explicit `search_knowledge` — a pull the
 * caller asked for, tagged with its doc type — which is how a user answers "why is this
 * in my review queue?" without the content leaking into every prompt.
 */
export const NON_INJECTABLE_TYPES = new Set(["notes", "review-queue"]);

/** True when a doc type is allowed on the automatic injection path. */
export function isInjectableDocType(type: string): boolean {
  return !NON_INJECTABLE_TYPES.has(type);
}

export type TrustFilterQueueItem = { project: string; section: "Stale" | "Conflicts"; items: string[] };

export type TrustFilterResult = { rows: DocRow[]; queueItems: TrustFilterQueueItem[]; auditEntries: string[]; citationStates?: CitationStates };

// A bullet's key in its source file and in the index alike: its fid, else the citation-state key text.
const bulletKey = (line: string) => /<!--\s*fid:([a-z0-9]{8})/i.exec(line)?.[1] ?? bulletKeyText(line);

/** A finding as its file has it now: the index strips dates, sources and citations, and can be older than the file. */
export type SourceBullet = { line: string; date?: string; citationLine?: string };

const isTopicArchive = (file: string) => /(?:^|[\\/])reference[\\/]topics[\\/][^\\/]+\.md$/.test(file);
const DATED_HEADING = /^## (?:Archived )?(\d{4}-\d{2}-\d{2})(?:\s|$)/;

/** No source (undefined) is distinct from an unavailable store file (null).
 * Expand imports before parsing so the source comments stripped by indexing still govern visibility. */
export function readSourceBullets(sourceFile: string | undefined, phrenPath?: string): Map<string, SourceBullet> | null | undefined {
  if (!sourceFile) return undefined;
  let content: string;
  try { content = fs.readFileSync(sourceFile, "utf8"); } catch { return phrenPath ? null : undefined; }
  if (phrenPath && content.includes("@import")) content = resolveImports(content, phrenPath);
  const bullets = new Map<string, SourceBullet>();
  const source = content.split(/\r?\n/);
  let headingDate: string | undefined;
  for (let i = 0; i < source.length; i++) {
    const line = source[i];
    headingDate = DATED_HEADING.exec(line)?.[1] ?? headingDate;
    if (!line.startsWith("- ")) continue;
    const key = bulletKey(line);
    // Text without an id can appear twice; the copy in force speaks for it.
    if (bullets.has(key) && isRetired(line)) continue;
    const next = source[i + 1];
    bullets.set(key, { line, date: parseCreatedDate(line) ?? headingDate, citationLine: next && parseCitationComment(next) ? next : undefined });
  }
  return bullets;
}

/** Drop bullets `keep` refuses, each with the lines that belong to it. */
function filterBullets(content: string, keep: (line: string) => boolean): string {
  let dropping = false;
  return content.split("\n").filter((line) => {
    if (line.startsWith("- ")) dropping = !keep(line);
    else if (!/^\s/.test(line)) dropping = false;
    return !dropping;
  }).join("\n");
}

/** Whether a row holds findings: FINDINGS.md, a team journal or a topic archive. */
export function holdsFindings(row: Pick<DocRow, "type" | "path">): boolean {
  return row.type === "findings" || (row.type === "reference" && isTopicArchive(row.path));
}

/**
 * Rows with only the findings `keep` accepts, each judged by its line in the source file. A row left without
 * any of its findings goes; rows that hold no findings pass unchanged.
 */
export function filterFindings<T extends DocRow>(rows: T[], keep: (bullet: SourceBullet) => boolean, phrenPath?: string): T[] {
  return rows.flatMap((row) => {
    if (!holdsFindings(row)) return [row];
    const source = readSourceBullets(row.path, phrenPath);
    if (source === null) return [];
    const content = filterBullets(row.content, (line) => {
      const bullet = source?.get(bulletKey(line));
      if (phrenPath && source && !bullet) return false;
      return keep(bullet ?? { line });
    });
    if (content === row.content) return [row];
    return /^- /m.test(content) ? [{ ...row, content }] : [];
  });
}

/** Whether an agent working in `activeScope` may see this finding. */
export function findingVisibleInScope(line: string, activeScope: string | undefined): boolean {
  return isMemoryScopeVisible(normalizeMemoryScope(parseScopeComment(line) ?? parseSourceComment(line)?.scope), activeScope);
}

/** Restore only citation metadata for retained bullets. */
function restoreCitationComments(content: string, bullets: Map<string, SourceBullet> | undefined): string {
  if (!bullets) return content;
  return content.split("\n").map((line, index, lines) => {
    const citation = line.startsWith("- ") ? bullets.get(bulletKey(line))?.citationLine : undefined;
    return citation && !parseCitationComment(lines[index + 1] ?? "") ? `${line}\n${citation}` : line;
  }).join("\n");
}

/** Apply trust filter to rows. Returns filtered rows plus any queue/audit items to be written
 * by the caller — retrieval itself should remain side-effect-free.
 *
 * On the automatic injection path it also drops the non-injectable doc types (notes, review-queue).
 * An explicit search keeps them, and with `keepRetired` superseded and retracted findings too. */
export function applyTrustFilter(
  rows: DocRow[],
  ttlDays: number,
  minConfidence: number,
  decay: Partial<RetentionPolicy["decay"]>,
  phrenPath?: string,
  search: { explicit?: boolean; keepRetired?: boolean; activeScope?: string } = {},
): TrustFilterResult {
  const queueItems: TrustFilterQueueItem[] = [];
  const auditEntries: string[] = [];
  const highImpactFindingIds = phrenPath ? getHighImpactFindings(phrenPath, 3) : undefined;
  // Every citation takes the state this computer's daily sweep recorded: checking a repo path or mapping a remote
  // to a checkout starts git, which the prompt path never does. Unrecorded is unverifiable.
  let recorded: CitationStates | undefined;
  const citationState = (file: string | undefined) => (_citation: FindingCitation, bullet: string): CitationState | undefined => {
    if (!phrenPath || !file) return undefined;
    recorded ??= readCitationStates(phrenPath);
    return recorded[citationStateKey(file, bullet)]?.state;
  };

  const filtered = rows
    .filter((doc) => search.explicit || isInjectableDocType(doc.type))
    .map((doc) => {
      if (!TRUST_FILTERED_TYPES.has(doc.type)) return doc;
      const archived = doc.type === "reference" && isTopicArchive(doc.path);
      const bullets = readSourceBullets(doc.path, phrenPath);
      if (bullets === null) return { ...doc, content: "" };
      const scope = holdsFindings(doc) ? search.activeScope : undefined;
      const current = bullets || scope ? filterBullets(doc.content, (line) => {
        const source = bullets?.get(bulletKey(line));
        if (bullets && !stillInSource(line, source, Boolean(search.keepRetired))) return false;
        return !scope || findingVisibleInScope(source?.line ?? line, scope);
      }) : doc.content;
      if (scope && current !== doc.content && !/^- /m.test(current)) return { ...doc, content: "" };
      const trust = filterTrustedFindingsDetailed(search.keepRetired ? current : dropRetiredBullets(current), {
        ttlDays,
        minConfidence,
        decay,
        project: doc.project,
        highImpactFindingIds,
        citationState: citationState(doc.path),
        sourceCitation: (bullet) => parseCitationComment(bullets?.get(bulletKey(bullet))?.citationLine ?? "") ?? undefined,
        sourceArchiveDate: archived ? (bullet) => bullets?.get(bulletKey(bullet))?.date : undefined,
      });
      if (trust.issues.length > 0) {
        const stale = trust.issues.filter((i) => i.reason === "stale").map((i) => i.bullet);
        const conflicts = trust.issues.filter((i) => i.reason === "invalid_citation").map((i) => i.bullet);
        if (stale.length) queueItems.push({ project: doc.project, section: "Stale", items: stale });
        if (conflicts.length) queueItems.push({ project: doc.project, section: "Conflicts", items: conflicts });
        auditEntries.push(`project=${doc.project} type=${doc.type} stale=${stale.length} invalid_citation=${conflicts.length}`);
      }
      return { ...doc, content: restoreCitationComments(trust.content, bullets) };
    })
    .filter((doc) => {
      return !TRUST_FILTERED_TYPES.has(doc.type) || Boolean(doc.content.trim());
    });

  return { rows: filtered, queueItems, auditEntries, citationStates: recorded };
}

// ── Ranking ──────────────────────────────────────────────────────────────────

function mostRecentDate(content: string): string {
  const matches = content.match(/^## (\d{4}-\d{2}-\d{2})/gm);
  if (!matches || matches.length === 0) return "0000-00-00";
  return matches.map((m) => m.slice(3)).sort().reverse()[0];
}

/** Shared helper: compute age in days from a YYYY-MM-DD date string. Returns Infinity for invalid/missing dates. */
function ageInDaysFromDate(dateStr: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || dateStr === "0000-00-00") return Infinity;
  const todayUtc = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
  const entryUtc = Date.parse(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(entryUtc)) return Infinity;
  return Math.max(0, Math.floor((todayUtc - entryUtc) / 86_400_000));
}

/** Item 3: Recency boost for findings. Recent findings rank higher. Accepts pre-computed date string. */
export function recencyBoost(docType: string, latestDate: string): number {
  if (docType !== "findings") return 0;
  const age = ageInDaysFromDate(latestDate);
  if (age <= 7) return 0.3;
  if (age <= 30) return 0.15;
  return 0;
}

function crossProjectAgeMultiplier(doc: DocRow, detectedProject: string | null, latestDate: string): number {
  if (doc.type !== "findings" || !detectedProject || doc.project === detectedProject) return 1;
  const decayDaysRaw = Number.parseInt((process.env.PHREN_CROSS_PROJECT_DECAY_DAYS) ?? "30", 10);
  const decayDays = Number.isFinite(decayDaysRaw) && decayDaysRaw > 0 ? decayDaysRaw : 30;
  const age = ageInDaysFromDate(latestDate);
  const ageInDays = Number.isFinite(age) ? age : 90;
  return Math.max(0.1, 1 - (ageInDays / decayDays));
}

/**
 * Order scored items by score groups: each group holds the highest remaining score and everything
 * within 0.01 (100 ten-thousandths) of it, so a near-tie can be settled by date or another tiebreak.
 * Integer units keep the boundary exact; taking each group from the highest remaining score keeps the
 * result independent of input order.
 */
export function sortScoreGroups<T>(items: T[], scoreOf: (item: T) => number, within: (a: T, b: T) => number): T[] {
  const byScore = [...items].sort((a, b) => scoreOf(b) - scoreOf(a));
  const ordered: T[] = [];
  for (let i = 0; i < byScore.length;) {
    const top = Math.round(scoreOf(byScore[i]) * 10000);
    let end = i + 1;
    while (end < byScore.length && top - Math.round(scoreOf(byScore[end]) * 10000) <= 100) end++;
    for (const item of byScore.slice(i, end).sort(within)) ordered.push(item);
    i = end;
  }
  return ordered;
}

export function rankResults(
  rows: DocRow[],
  intent: string,
  gitCtx: GitContext | null,
  detectedProject: string | null,
  phrenPathLocal: string,
  db: SqlJsDatabase,
  cwd?: string,
  query?: string,
  /** `rarity`: the prompt's keyword rarity, so a doc's best chunk is the one the floor will judge. */
  opts?: { filterType?: string | null; rarity?: Map<string, number> },
  explain?: (row: DocRow, score: number) => void
): DocRow[] {
  let ranked = [...rows];
  const queryTokens = query ? tokenizeForOverlap(query) : [];

  if (detectedProject) {
    const localByType = new Set(
      ranked.filter((r) => r.project === detectedProject).map((r) => r.type)
    );
    // Keep all local docs, and allow up to 2 shared/org docs per type even if
    // that type exists locally — avoids suppressing cross-project knowledge.
    const sharedCountByType = new Map<string, number>();
    const MAX_SHARED_PER_TYPE = 2;
    ranked = ranked.filter((r) => {
      if (r.project === detectedProject) return true;
      if (!localByType.has(r.type)) return true;
      const count = sharedCountByType.get(r.type) ?? 0;
      if (count < MAX_SHARED_PER_TYPE) {
        sharedCountByType.set(r.type, count + 1);
        return true;
      }
      return false;
    });

    // Always-inject: truths for detected project are prepended regardless of search
    // relevance. Dedup against rows already in the result set.
    const canonicalRows = projectRows(queryDocRows(
      db,
      "SELECT project, filename, type, content, path FROM docs WHERE project = ? AND type = 'canonical'",
      [parseStoreQualified(detectedProject).projectName]
    ), detectedProject, phrenPathLocal);
    if (canonicalRows) {
      const existingPaths = new Set(ranked.map((r) => r.path));
      const newCanonicals = canonicalRows.filter((r) => !existingPaths.has(r.path));
      if (newCanonicals.length > 0) ranked = [...newCanonicals, ...ranked];
    }
  }

  const entityBoost = query ? getFragmentBoostDocs(db, query) : new Set<string>();
  const entityBoostPaths = new Set<string>();
  for (const doc of ranked) {
    // Use getDocSourceKey to build the full project/relFile key, matching what
    // entity_links stores (e.g. project/reference/arch.md, not project/arch.md).
    const docKey = getDocSourceKey(doc, phrenPathLocal);
    if (entityBoost.has(docKey)) entityBoostPaths.add(doc.path);
  }

  // Pre-compute mostRecentDate once per findings doc to avoid O(n log n) regex rescans in sort.
  const recentDateCache = new Map<string, string>();
  for (const doc of ranked) {
    if (doc.type === "findings") {
      const key = doc.path || `${doc.project}/${doc.filename}`;
      recentDateCache.set(key, mostRecentDate(doc.content));
    }
  }
  const getRecentDate = (doc: DocRow): string =>
    recentDateCache.get(doc.path || `${doc.project}/${doc.filename}`) ?? "0000-00-00";

  // Precompute per-doc ranking metadata once — avoids recomputing inside sort comparator.
  const changedFiles = gitCtx?.changedFiles || new Set<string>();
  type ScoredDoc = {
    doc: DocRow;
    score: number;
    fileMatch: boolean;
    globBoost: number;
    qualityMult: number;
    entity: number;
    date: string;
    queryOverlap: number;
  };
  const scored: ScoredDoc[] = ranked.map((doc) => {
    const globBoost = getProjectGlobBoost(phrenPathLocal, doc.project, cwd, gitCtx?.changedFiles);
    const key = entryScoreKey(doc.project, doc.filename, doc.content);
    const entity = entityBoostPaths.has(doc.path) ? 1.3 : 1;
    const date = getRecentDate(doc);
    const fileRel = fileRelevanceBoost(doc.path, changedFiles);
    const branchMat = branchMatchBoost(doc.content, gitCtx?.branch);
    const qualityMult = getQualityMultiplier(phrenPathLocal, key);
    const queryOverlap = queryTokens.length > 0 ? bestChunkOverlapScore(queryTokens, doc, opts?.rarity) : 0;
    const queryOverlapWeight = detectedProject && doc.project === detectedProject
      ? LOCAL_QUERY_OVERLAP_WEIGHT
      : CROSS_PROJECT_QUERY_OVERLAP_WEIGHT;
    const weakCrossProjectPenalty = detectedProject
      && doc.project !== detectedProject
      && queryTokens.length > 0
      && queryOverlap < WEAK_CROSS_PROJECT_OVERLAP_MAX
      ? WEAK_CROSS_PROJECT_OVERLAP_PENALTY
      : 0;
    const score = Math.round((
      intentBoost(intent, doc.type) +
      fileRel +
      branchMat +
      globBoost +
      qualityMult +
      entity +
      queryOverlap * queryOverlapWeight +
      recencyBoost(doc.type, date) -
      weakCrossProjectPenalty -
      lowValuePenalty(doc.content, doc.type)
    ) * crossProjectAgeMultiplier(doc, detectedProject, date) * 10000) / 10000;
    const fileMatch = fileRel > 0 || branchMat > 0;
    return { doc, score, fileMatch, globBoost, qualityMult, entity, date, queryOverlap };
  });

  // Composite order: git priority (when on), findings first, as before. Non-findings keep the legacy
  // comparator; only findings are ordered by score groups within 0.01, so a near-tie is settled by
  // date and then the remaining cached values. Groups are taken from the highest remaining score in
  // integer units, which keeps the boundary exact and the order independent of input order.
  const gitPriority = (entry: ScoredDoc): number =>
    isFeatureEnabled("PHREN_FEATURE_GIT_CONTEXT_FILTER", false) && gitCtx && gitCtx.changedFiles.size > 0
      ? (entry.fileMatch ? 0 : 1)
      : 0;
  const withinGroup = (a: ScoredDoc, b: ScoredDoc): number => {
    if (a.doc.type === "findings" && b.doc.type === "findings") {
      const byDate = b.date.localeCompare(a.date);
      if (byDate !== 0) return byDate;
    }

    const overlapDelta = b.queryOverlap - a.queryOverlap;
    if (Math.abs(overlapDelta) > 0.01) return overlapDelta;

    const globDelta = b.globBoost - a.globBoost;
    if (Math.abs(globDelta) > 0.01) return globDelta;

    const qualityDelta = b.qualityMult - a.qualityMult;
    if (qualityDelta !== 0) return qualityDelta;

    if (b.entity !== a.entity) return b.entity - a.entity;

    return (a.doc.path || `${a.doc.project}/${a.doc.filename}`).localeCompare(b.doc.path || `${b.doc.project}/${b.doc.filename}`);
  };
  const legacyOrder = (a: ScoredDoc, b: ScoredDoc): number => {
    const gitDelta = gitPriority(a) - gitPriority(b);
    if (gitDelta !== 0) return gitDelta;
    const findingsDelta = Number(a.doc.type !== "findings") - Number(b.doc.type !== "findings");
    if (findingsDelta !== 0) return findingsDelta;
    // The 0.3.97 comparator's findings date-before-score branch, kept so the mixed sort places every
    // row where 0.3.97 placed it; findings are re-grouped afterwards.
    if (a.doc.type === "findings" && b.doc.type === "findings") {
      const byDate = b.date.localeCompare(a.date);
      if (byDate !== 0) return byDate;
    }
    const scoreDelta = b.score - a.score;
    if (Math.abs(scoreDelta) > 0.01) return scoreDelta;
    return withinGroup(a, b);
  };
  // One mixed sort, exactly the 0.3.97 order for every row. Then findings alone are re-grouped by
  // score within each git-priority group, in the slots that sort gave them; non-findings do not move.
  scored.sort(legacyOrder);
  for (const priority of [0, 1]) {
    const slots: number[] = [];
    for (let i = 0; i < scored.length; i++) {
      if (scored[i].doc.type === "findings" && gitPriority(scored[i]) === priority) slots.push(i);
    }
    const findings = slots.map((i) => scored[i]);
    const reordered = sortScoreGroups(findings, (item) => item.score, withinGroup);
    for (const [n, i] of slots.entries()) scored[i] = reordered[n];
  }

  ranked = scored.map((s) => s.doc);

  ranked = ranked.slice(0, 8);


  if (explain) {
    const scoreOf = new Map(scored.map((entry) => [entry.doc, entry.score]));
    for (const doc of ranked) explain(doc, scoreOf.get(doc) ?? 0);
  }
  return ranked;
}

// ── Snippet selection ────────────────────────────────────────────────────────

export interface SelectedSnippet {
  doc: DocRow;
  snippet: string;
  key: string;
  /** Prompt keywords the recall pipeline's best chunk matched; absent on summary blocks. */
  matched?: string[];
  /** `bulletHash` of the chosen chunk; absent on the hook's summary block. */
  bulletHash?: string;
}

/** Mark snippet lines with stale citations (cited file missing or line content changed).
 * @internal Exported for tests. */
export function markStaleCitations(
  snippet: string,
  opts: CitationFreshnessOptions = {},
  recorded?: { file: string; states?: CitationStates },
): string {
  const lines = snippet.split("\n");
  const result: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    // Check if the next line is a citation comment
    const nextLine = lines[i + 1];
    if (nextLine) {
      const citation = parseCitationComment(nextLine);
      if (citation && citation.file) {
        const freshness = citationFreshnessAnnotation(citation, cachedCitationFreshness(citation, opts));
        // The prompt already filtered broken citations. A missing sweep result is unverifiable.
        if (recorded) {
          const state = recorded.states?.[citationStateKey(recorded.file, line)]?.state;
          result.push(line + (state === "drifted" ? " [citation stale]" : "") + freshness);
          continue;
        }
        line += freshness;
        const resolvedFile = citation.repo
          ? path.resolve(citation.repo, citation.file)
          : (path.isAbsolute(citation.file) ? citation.file : null);
        // A repo (or repo-less file) this computer does not have says nothing about the finding.
        if (resolvedFile && fs.existsSync(citation.repo ?? resolvedFile)) {
          let stale = false;
          if (!fs.existsSync(resolvedFile)) {
            stale = true;
          } else if (citation.line !== undefined && citation.line >= 1) {
            // Verify the cited line still has content (not beyond EOF)
            try {
              const fileLines = fs.readFileSync(resolvedFile, "utf8").split("\n");
              if (citation.line > fileLines.length) {
                stale = true;
              } else if (fileLines[citation.line - 1].trim() === "") {
                // Line exists but is now empty — content has drifted
                stale = true;
              }
            } catch (err: unknown) {
              logger.debug("applyCitationAnnotations fileRead", errorMessage(err));
              stale = true;
            }
          }
          if (stale) {
            result.push(line + " [stale citation]");
            i++; // skip the citation comment line
            continue;
          }
        }
      }
    }
    result.push(line);
  }
  return result.join("\n");
}

export { DEFAULT_MIN_QUERY_RELEVANCE };

/** Why the floor kept or dropped one row, for the recall trace and eval. */
export type RelevanceFloorVerdict = Omit<RecallFloorDecision, keyof RecallDocRef>;

/**
 * Relevance floor: drop ranked docs that aren't actually relevant to *this*
 * prompt, so the hook injects signal or nothing — never noise to fill a quota.
 *
 * `rankResults` intentionally scores on priors too (intent, recency, project,
 * feedback history), so a doc can rank well with zero query overlap. That's the
 * right call for *ordering*, but the wrong thing to *inject*. This stage keeps a
 * doc only when it has a real connection to the prompt:
 *   - it is one of the changed files (a branch-name match only orders; canonical
 *     docs are held to the same bar as any other), or
 *   - its text clears a query-overlap floor (higher for cross-project docs, and
 *     for every doc when no project is detected: a conductor session has no
 *     same-project rows to be lenient with)
 *     and keeps a share of the strongest row's matched rarity (no side matches).
 *
 * A prompt with fewer than MIN_CHUNK_MATCHES usable keywords admits nothing
 * except changed files. Setting the floor to 0 (env PHREN_MIN_QUERY_RELEVANCE=0)
 * disables the floor and restores the previous always-fill behavior.
 */
export function applyRelevanceFloor(
  rows: DocRow[],
  keywords: string,
  gitCtx: { branch?: string; changedFiles?: Set<string> } | null,
  detectedProject: string | null,
  floor: number = DEFAULT_MIN_QUERY_RELEVANCE,
  rarity?: Map<string, number>,
  explain?: (row: DocRow, decision: RelevanceFloorVerdict) => void
): DocRow[] {
  const unmatched = { distinct: 0, rarity: 0, overlap: 0, matched: [] as string[] };
  if (!(floor > 0)) {
    if (explain) for (const doc of rows) explain(doc, { ...unmatched, passed: true, reason: "floor-disabled" });
    return rows;
  }
  const queryTokens = tokenizeForOverlap(keywords);
  const changedFiles = gitCtx?.changedFiles ?? new Set<string>();
  const crossFloor = Math.max(floor, CROSS_PROJECT_MIN_QUERY_RELEVANCE);
  // Fewer meaningful keywords than a chunk must match: nothing can be about
  // this prompt ("Yes"), so only the structural signals remain.
  const minRarity = detectedProject ? MIN_CHUNK_RARITY : NO_PROJECT_MIN_CHUNK_RARITY;
  const decide = (doc: DocRow): RelevanceFloorVerdict => {
    // A changed file is a tie to this work; a branch name is not: its words
    // ("audio") run through a whole project's memory. It still orders results.
    if (fileRelevanceBoost(doc.path, changedFiles) > 0) return { ...unmatched, passed: true, reason: "changed-file" };
    if (queryTokens.length < MIN_CHUNK_MATCHES) return { ...unmatched, passed: false, reason: "too-few-keywords" };
    const match = bestChunkMatch(queryTokens, doc, rarity);
    if (!match) return { ...unmatched, passed: false, reason: "no-chunk" };
    const seen = { distinct: match.distinct, rarity: match.rarity, overlap: 0, matched: match.matched };
    // A product name plus "work" is one match, not two: the rare word alone would carry the bullet.
    const telling = match.matched.filter((token) => (rarity?.get(token) ?? DEFAULT_TOKEN_RARITY) >= MIN_MATCH_RARITY).length;
    if (telling < MIN_CHUNK_MATCHES) return { ...seen, passed: false, reason: "too-few-matches" };
    if (match.rarity < minRarity) return { ...seen, passed: false, reason: "low-rarity" };
    if (rarity?.size && match.distinct === MIN_CHUNK_MATCHES
      && !match.matched.some((token) => (rarity.get(token) ?? DEFAULT_TOKEN_RARITY) >= MIN_ANCHOR_RARITY)) {
      return { ...seen, passed: false, reason: "no-anchor" };
    }
    const isCrossProject = !detectedProject || doc.project !== detectedProject;
    const overlap = overlapScore(queryTokens, match.chunk);
    const passed = overlap >= (isCrossProject ? crossFloor : floor);
    return { ...seen, overlap, passed, reason: passed ? "pass" : "low-overlap" };
  };
  const decided = rows.map((doc) => ({ doc, decision: decide(doc) }));
  const best = Math.max(0, ...decided.filter(({ decision }) => decision.reason === "pass").map(({ decision }) => decision.rarity));
  return decided.filter(({ doc, decision }) => {
    if (decision.reason === "pass" && decision.rarity < best * MIN_SHARE_OF_BEST_RARITY) decision = { ...decision, passed: false, reason: "below-best" };
    explain?.(doc, decision);
    return decision.passed;
  }).map(({ doc }) => doc);
}

export function selectSnippets(
  rows: DocRow[],
  keywords: string,
  tokenBudget: number,
  lineBudget: number,
  charBudget: number,
  /** The prompt's keyword rarity, so the bullet shown is the one the relevance floor accepted. */
  rarity?: Map<string, number>,
  /** Bullet hashes injected recently in this session; those rows give their slot to the next. */
  recentlyInjected?: ReadonlySet<string>,
  citationStates?: CitationStates,
): { selected: SelectedSnippet[]; usedTokens: number; suppressedRepeats: number } {
  const selected: SelectedSnippet[] = [];
  let usedTokens = 36;
  let suppressedRepeats = 0;
  const queryTokens = tokenizeForOverlap(keywords);
  const seenBullets = new Set<string>();
  const citationOptions = new Map<string, CitationFreshnessOptions>();

  // For each snippet being added, hash its bullet lines and skip duplicates
  function dedupSnippetBullets(snippet: string): string {
    return snippet.split('\n').filter(line => {
      if (!line.startsWith('- ')) return true; // Keep non-bullet lines (headers, etc)
      const normalized = line.replace(/<!--.*?-->/g, '').trim().toLowerCase();
      if (seenBullets.has(normalized)) return false;
      seenBullets.add(normalized);
      return true;
    }).join('\n');
  }

  for (const doc of rows) {
    // Last gate before content becomes prompt text. Quarantined and personal doc types
    // never get this far on the normal path, but this is the only place that is
    // unconditionally true of everything injected, so it is checked here too.
    if (!isInjectableDocType(doc.type)) continue;
    // The bullet that matched, not the doc's opening lines.
    const match = bestChunkMatch(queryTokens, doc, rarity);
    const source = match && match.distinct >= MIN_CHUNK_MATCHES ? match.chunk : extractSnippet(doc.content, keywords, 8);
    // Injected earlier this session and still in the agent's context: the next row takes the slot.
    const hash = bulletHash(source);
    if (recentlyInjected?.has(hash)) { suppressedRepeats++; continue; }
    // Read cached freshness before compaction can cut a citation comment. No refresh here.
    let annotated = source;
    if (TRUST_FILTERED_TYPES.has(doc.type)) {
      const root = doc.path ? path.dirname(path.dirname(doc.path)) : undefined;
      const optionsKey = JSON.stringify([root, doc.project]);
      let opts = citationOptions.get(optionsKey);
      if (!opts) {
        opts = root ? { phrenPath: root, projectRemote: getProjectRemote(root, doc.project, readProjectConfig(root, doc.project)) } : {};
        citationOptions.set(optionsKey, opts);
      }
      annotated = markStaleCitations(source, opts, { file: doc.path, states: citationStates });
    }
    let snippet = compactSnippet(annotated, lineBudget, charBudget);
    if (!snippet.trim()) continue;
    snippet = dedupSnippetBullets(snippet);
    if (!snippet.trim()) continue;
    let focusScore = queryTokens.length > 0
      ? overlapScore(queryTokens, `${doc.filename}\n${snippet}`)
      : 1;
    if (focusScore < LOW_FOCUS_SNIPPET_SCORE) {
      snippet = compactSnippet(
        snippet,
        Math.min(lineBudget, LOW_FOCUS_SNIPPET_LINE_CAP),
        Math.max(120, Math.floor(charBudget * LOW_FOCUS_SNIPPET_CHAR_FRACTION))
      );
      focusScore = queryTokens.length > 0
        ? overlapScore(queryTokens, `${doc.filename}\n${snippet}`)
        : focusScore;
    }
    let est = approximateTokens(snippet) + SNIPPET_OVERHEAD_TOKENS;
    if (selected.length > 0 && focusScore < VERY_LOW_FOCUS_SNIPPET_SCORE && usedTokens + est > Math.floor(tokenBudget * 0.8)) {
      continue;
    }
    if (selected.length > 0 && usedTokens + est > tokenBudget) break;
    if (selected.length === 0 && usedTokens + est > tokenBudget) {
      snippet = compactSnippet(snippet, 3, Math.floor(charBudget * 0.55));
      est = approximateTokens(snippet) + SNIPPET_OVERHEAD_TOKENS;
    }
    const key = entryScoreKey(doc.project, doc.filename, doc.content);
    selected.push({ doc, snippet, key, bulletHash: hash });
    usedTokens += est;
    if (selected.length >= 3) break;
  }
  // Final pass: trim from the end if token budget is exceeded (guards against
  // rounding / compaction producing more tokens than estimated during selection)
  while (selected.length > 1 && usedTokens > tokenBudget) {
    const removed = selected.pop()!;
    usedTokens -= approximateTokens(removed.snippet) + SNIPPET_OVERHEAD_TOKENS;
  }
  return { selected, usedTokens, suppressedRepeats };
}

// Re-export approximateTokens for use in output module
export { approximateTokens };
