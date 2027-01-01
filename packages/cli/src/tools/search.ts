import { cachedCitationFreshness, refreshCitationFreshness, citationFreshnessAnnotation, type CitationFreshnessOptions } from "../content/citation-freshness.js";
import { getProjectRemote, readProjectConfig } from "../project-config.js";
import { nonInteractiveGitEnv } from "../utils-helpers.js";
import { projectMemoryCounts } from "../content/summarize.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type McpContext, mcpResponse, resolveStoreForProject } from "./types.js";
import { compactTool } from "../mcp/answers.js";
import { isProjectReference, launchedProject, parseStoreQualified, projectPlace, storeAwareProjectPath } from "../store-routing.js";
import { z } from "zod";
import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import { execFileSync } from "child_process";
import { isValidProjectName, errorMessage } from "../utils.js";
import { resolveAllStores } from "../store-registry.js";
import { readFindings, FINDINGS_FILENAME } from "../data/access.js";
import {
  debugLog,
  runtimeFile,
  DOC_TYPES,
  FINDING_TAGS,
  isMemoryScopeVisible,
  normalizeMemoryScope,
} from "../shared.js";
import {
  FINDING_LIFECYCLE_STATUSES,
  parseFindingLifecycle,
  type FindingLifecycleStatus,
} from "../shared/content.js";
import {
  decodeStringRow,
  queryRows,
  queryDocRows,
  queryFragmentLinks,
  logFragmentMiss,
  extractSnippet,
  getDocSourceKey,
  queryDocBySourceKey,
  normalizeMemoryId,
  type DocRow,
  type SqlJsDatabase,
} from "../shared/index.js";
import { readTeamJournalFindings } from "../finding/journal.js";
import { runCustomHooks } from "../hooks.js";
import { entryScoreKey, getQualityMultiplier, getRetentionPolicy, recordLookupEvents } from "../shared/governance.js";
import { bestFindingNodeId } from "../finding-graph-id.js";
import { callLlm } from "../content/dedup.js";
import { markStaleCitations, projectRows, rankResults, searchKnowledgeRows, applyTrustFilter, filterFindings, findingVisibleInScope, holdsFindings, readSourceBullets, searchFederatedStores, type FederatedDocRow } from "../shared/retrieval.js";
import { parseCitationComment, formatActorAttribution, collectSymbolCitations } from "../content/citation.js";
import { resolveActiveSessionScope } from "./session.js";
import { logger } from "../logger.js";
import { recordMemoryOpen } from "../recall/trace.js";
import { CLANKER_FETCH_HINT, type ClankerRow, clankerEnabled, findEntry, formatRow, queryTerms, rowKeywords, rowTitle, rowsForDoc, termScore } from "../clanker.js";
import { DETAIL_PAGE_CHARS, LIST_TEXT_MAX_CHARS, SUMMARY_MAX_CHARS, SUMMARY_MAX_TRUTHS, clipText, shrinkToBudget, snippetBudget } from "../response-budget.js";

/**
 * Q30: Log zero-result queries to .runtime/search-misses.jsonl.
 * Strips PII-like tokens (emails, UUIDs, numbers) and keeps only query terms.
 */
export function logSearchMiss(phrenPath: string, query: string, project?: string): void {
  try {
    const sanitized = query
      .replace(/\S+@\S+\.\S+/g, "<email>")      // strip emails
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")  // strip UUIDs
      .replace(/\b\d{3,}\b/g, "<num>")             // strip long numbers
      .trim();
    if (!sanitized) return;
    const entry = JSON.stringify({
      query: sanitized,
      ts: Date.now(),
      project: project ?? null,
    });
    const missFile = runtimeFile(phrenPath, "search-misses.jsonl");
    fs.appendFileSync(missFile, entry + "\n");
  } catch (err: unknown) {
    logger.debug("search", `logSearchMiss: ${errorMessage(err)}`);
  }
}

const HISTORY_FINDING_STATUSES = new Set<FindingLifecycleStatus>(["superseded", "retracted"]);
const DEGRADED_FINDING_STATUSES = new Set<FindingLifecycleStatus>(["contradicted", "stale", "invalid_citation"]);

interface FindingLifecycleSummary {
  statuses: FindingLifecycleStatus[];
  primaryStatus: FindingLifecycleStatus;
}

function findingRowKey(row: { path: string; project: string; filename: string }): string {
  return row.path || `${row.project}/${row.filename}`;
}

function summarizeFindingStatuses(content: string): FindingLifecycleSummary | null {
  const statuses = [...new Set(content
    .split("\n")
    .filter(line => line.startsWith("- "))
    .map(line => parseFindingLifecycle(line).status))];
  if (!statuses.length) return null;
  return { statuses, primaryStatus: statuses.includes("active") ? "active" : statuses[0] };
}

function lifecycleSortBucket(summary?: FindingLifecycleSummary): number {
  if (!summary) return 1;
  if (summary.statuses.includes("active")) return 0;
  if (summary.statuses.some(status => DEGRADED_FINDING_STATUSES.has(status))) return 3;
  return 2;
}

/** Superseded and retracted findings about the query, read from the files: FINDINGS.md drops them from the index. */
function retiredFindingRows(db: SqlJsDatabase, query: string, project: string | undefined): DocRow[] {
  const docs = queryDocRows(
    db,
    `SELECT project, filename, type, '' AS content, path FROM docs WHERE type = 'findings'${project ? " AND project = ?" : ""}`,
    project ? [project] : [],
  ) ?? [];
  const terms = queryTerms(query);
  return docs.flatMap((doc) => {
    const retired = [...readSourceBullets(doc.path)?.values() ?? []].filter(({ line }) =>
      HISTORY_FINDING_STATUSES.has(parseFindingLifecycle(line).status) && termScore(line, terms) >= 0.5);
    // Each under its own date, which the trust rules read from the heading.
    return retired.length ? [{ ...doc, content: retired.map(({ line, date }) => date ? `## ${date}\n\n${line}` : line).join("\n\n") }] : [];
  });
}

// ── Handlers ─────────────────────────────────────────────────────────────────

// Keep the relative file path in a qualified memory ID, even when the
// selected store lives outside the main root.
function memoryKey(doc: Pick<DocRow, "project" | "filename" | "path">, root: string): string {
  const dir = doc.project.includes("/") && storeAwareProjectPath(root, doc.project);
  if (dir && doc.path.startsWith(dir + path.sep)) {
    return doc.project + "/" + path.relative(dir, doc.path).split(path.sep).join("/");
  }
  return getDocSourceKey({ ...doc, project: parseStoreQualified(doc.project).projectName }, root);
}

async function handleGetMemoryDetail(ctx: McpContext, { id: rawId, offset }: { id: string; offset?: number }) {
  const { phrenPath } = ctx;
  // Normalize ID: decode URL encoding and normalize path separators
  let id: string;
  try {
    id = normalizeMemoryId(rawId);
  } catch {
    return mcpResponse({ ok: false, error: `Invalid memory ID format: "${rawId}" contains malformed URL encoding.` });
  }
  const entryId = rawId.trim().toLowerCase().match(/^(fid:[a-z0-9]{8})$/)?.[1];
  // Paired with the ids clanker mode injected this session, for the open rate in store health.
  recordMemoryOpen(phrenPath, entryId ?? id);
  if (entryId) return handleGetEntryDetail(ctx, entryId);
  const match = id.match(/^mem:([^/]+)\/(.+)$/);
  if (!match) {
    return mcpResponse({ ok: false, error: `Invalid memory ID format "${rawId}". Expected mem:project/path/to/file.md.` });
  }
  const [, project] = match;
  if (!isValidProjectName(project)) {
    return mcpResponse({ ok: false, error: `Invalid project name: "${project}"` });
  }

  const db = ctx.db();
  const pinned = launchedProject(phrenPath);
  const key = id.slice(4);
  let found: DocRow | null;
  if (pinned && (key.startsWith(pinned + "/") || project === parseStoreQualified(pinned).projectName)) {
    // Only interpret the extra segment in a pinned session. Ordinary IDs can
    // have a subdirectory with the same name as a registered project.
    const dir = storeAwareProjectPath(phrenPath, pinned);
    const file = key.startsWith(pinned + "/") ? key.slice(pinned.length + 1) : match[2];
    const row = dir && queryDocRows(db,
      "SELECT project, filename, type, content, path FROM docs WHERE project = ? AND path = ?",
      [parseStoreQualified(pinned).projectName, dir + path.sep + file.split("/").join(path.sep)])?.[0];
    found = row ? { ...row, project: pinned } : null;
  } else {
    found = queryDocBySourceKey(db, phrenPath, key);
  }
  const activeScope = found ? resolveActiveSessionScope(phrenPath, found.project) : undefined;
  const [doc] = found ? filterFindings([found], ({ line }) => findingVisibleInScope(line, activeScope), phrenPath) : [];
  if (!doc) {
    return mcpResponse({ ok: false, error: `Memory not found: ${id}` });
  }

  // Extract metadata from filesystem and content
  let updatedAt: string | null = null;
  let createdAt: string | null = null;
  try {
    const stat = fs.statSync(doc.path);
    updatedAt = stat.mtime.toISOString();
    createdAt = stat.birthtime.toISOString();
  } catch (err: unknown) {
    logger.debug("search", `search_knowledge statFile: ${errorMessage(err)}`);
  }

  // Extract tags from content (e.g. [decision], [pitfall], [pattern])
  const tagMatches = doc.content.match(/\[(decision|pitfall|pattern|tradeoff|architecture|bug)\]/gi);
  const tags = tagMatches ? [...new Set(tagMatches.map(t => t.slice(1, -1).toLowerCase()))] : [];

  // Get quality score if available
  const scoreKey = entryScoreKey(doc.project, doc.filename, doc.content);
  const qualityMultiplier = getQualityMultiplier(phrenPath, scoreKey);

  // Large documents come back a page at a time; next_offset continues the read.
  const total = doc.content.length;
  const start = Math.min(offset ?? 0, total);
  const end = Math.min(total, start + DETAIL_PAGE_CHARS);
  const content = doc.content.slice(start, end);
  const nextOffset = end < total ? end : null;
  const pageNote = start > 0 || nextOffset !== null
    ? `\n\n[Characters ${start}–${end} of ${total}.${nextOffset !== null ? ` Call again with offset=${nextOffset} for more.` : ""}]`
    : "";

  return mcpResponse({
    ok: true,
    message: `[${id.slice(4)}] (${doc.type})\n\n${content}${pageNote}`,
    data: {
      id,
      project: doc.project,
      filename: doc.filename,
      type: doc.type,
      content,
      offset: start,
      total_chars: total,
      next_offset: nextOffset,
      path: doc.path,
      created_at: createdAt,
      updated_at: updatedAt,
      tags: tags.length > 0 ? tags : undefined,
      score: qualityMultiplier,
      rank: undefined,
      relevance_score: undefined,
    },
  });
}

/** One finding (`fid:`) with its continuation lines, found through the index. */
function handleGetEntryDetail(ctx: McpContext, entryId: string) {
  const db = ctx.db();
  // Active files first, then the archive topics that keep a finding's fid.
  const docs = queryDocRows(
    db,
    "SELECT project, filename, type, content, path FROM docs WHERE content LIKE ? ORDER BY CASE type WHEN 'findings' THEN 0 ELSE 1 END",
    [`%${entryId}%`],
  ) ?? [];
  for (const doc of docs) {
    // The file itself: the index drops comment lines such as citations.
    let fileText = doc.content;
    try { fileText = fs.readFileSync(doc.path, "utf8"); } catch (err: unknown) {
      logger.debug("search", `get_memory_detail entry read: ${errorMessage(err)}`);
    }
    const entry = findEntry(fileText, entryId) ?? findEntry(doc.content, entryId);
    if (!entry || !findingVisibleInScope(entry.line, resolveActiveSessionScope(ctx.phrenPath, doc.project))) continue;
    const content = clipText(entry.text, DETAIL_PAGE_CHARS);
    const source = getDocSourceKey(doc, ctx.phrenPath);
    return mcpResponse({
      ok: true,
      message: `[${entryId}] ${source} (${doc.type})\n\n${content}`,
      data: {
        id: entryId,
        project: doc.project,
        filename: doc.filename,
        type: doc.type,
        source: `mem:${source}`,
        title: rowTitle(entry.line),
        keywords: rowKeywords(entry.line),
        content,
        path: doc.path,
      },
    }, { compact: true });
  }
  return mcpResponse({ ok: false, error: `Memory not found: ${entryId}` });
}

async function handleSearchKnowledge(
  ctx: McpContext,
  { query, limit, project, type, tag, since, status, include_history, synthesize }: {
    query: string;
    limit?: number;
    project?: string;
    type?: (typeof DOC_TYPES)[number];
    tag?: string;
    since?: string;
    status?: FindingLifecycleStatus;
    include_history?: boolean;
    synthesize?: boolean;
  },
) {
  const { phrenPath } = ctx;
  try {
    if (query.length > 1000) return mcpResponse({ ok: false, error: "Search query exceeds 1000 character limit." });
    const db = ctx.db();
    const maxResults = limit ?? 5;
    const filterType = type === "skills" ? "skill" : type;
    const filterTag = tag?.toLowerCase();
    const filterStatus = status;
    const includeHistory = include_history ?? false;
    const filterProject = project?.trim() ? projectPlace(phrenPath, { requested: project.trim() }).project : undefined;
    const pinnedProject = filterProject ? undefined : launchedProject(phrenPath);
    if (filterProject && !isProjectReference(phrenPath, filterProject)) {
      return mcpResponse({ ok: false, error: `Invalid project name: "${filterProject}"` });
    }
    const activeScope = resolveActiveSessionScope(phrenPath, filterProject);
    const fetchLimit = (filterTag || since || filterStatus || activeScope) ? Math.min(maxResults * 5, 200) : maxResults;
    const retrieval = await searchKnowledgeRows(db, {
      query,
      maxResults,
      fetchLimit,
      pinnedProject,
      filterProject,
      filterType,
      phrenPath,
    });
    const safeQuery = retrieval.safeQuery;

    if (!safeQuery) {
      return mcpResponse({ ok: false, error: `Nothing to search for in "${query.trim().slice(0, 80)}": it has no searchable words. Search for names, error text, file or command names.` });
    }
    let rows: FederatedDocRow[] = retrieval.rows ?? [];
    const usedFallback = retrieval.usedFallback;

    // Merge federated store results when PHREN_FEDERATION_PATHS is set and no project filter
    // (federation is global by nature — per-project filter only makes sense within a single store)
    if (!filterProject) {
      try {
        const federatedRows = await searchFederatedStores(phrenPath, {
          query,
          maxResults,
          fetchLimit,
          filterType,
        });
        if (federatedRows.length > 0) {
          // Dedup by path to avoid duplicates if stores share files
          const localPaths = new Set(rows.map((r) => r.path || `${r.project}/${r.filename}`));
          const uniqueFederated = federatedRows.filter((r) => {
            const key = r.path || `${r.project}/${r.filename}`;
            return !localPaths.has(key);
          });
          rows = [...rows, ...uniqueFederated];
        }
      } catch (err: unknown) {
        if (process.env.PHREN_DEBUG) {
          logger.debug("search", `search_knowledge federation: ${errorMessage(err)}`);
        }
      }
    }

    if ((includeHistory || (filterStatus && HISTORY_FINDING_STATUSES.has(filterStatus))) && (!filterType || filterType === "findings")) {
      const retired = retiredFindingRows(db, query, filterProject);
      const byPath = new Map(retired.map((row) => [row.path, row]));
      rows = rows.map((row) => {
        const more = byPath.get(row.path);
        byPath.delete(row.path);
        return more ? { ...row, content: `${row.content.trimEnd()}\n\n${more.content}` } : row;
      });
      rows.push(...byPath.values());
    }

    // Also cover fallback, federated and historical rows outside the FTS query.
    if (pinnedProject) rows = projectRows(rows, pinnedProject, phrenPath) ?? [];

    if (rows.length === 0) {
      logSearchMiss(phrenPath, query, filterProject);
      // A project the index has never seen is not a search that found nothing.
      if (filterProject && !filterProject.includes("/") && !queryRows(db, "SELECT 1 FROM docs WHERE project = ? LIMIT 1", [filterProject])?.length) {
        const projectRows = queryRows(db, "SELECT DISTINCT project FROM docs ORDER BY project", []);
        const names = projectRows ? projectRows.map(row => decodeStringRow(row, 1, "search_knowledge.projects")[0]) : [];
        return mcpResponse({ ok: false, error: `Project "${filterProject}" not found.`, data: { available: names } });
      }
      return mcpResponse({ ok: true, message: "No results found.", data: { query, results: [] } });
    }

    if (activeScope) {
      rows = filterFindings(rows, ({ line }) => findingVisibleInScope(line, activeScope), phrenPath);
      if (rows.length === 0) {
        logSearchMiss(phrenPath, query, filterProject);
        return mcpResponse({ ok: true, message: "No results found.", data: { query, results: [] } });
      }
    }

    // Filter by observation tag if requested: finding by finding, or on the whole text of other documents
    if (filterTag && rows) {
      const tagged = (text: string) => text.toLowerCase().includes(`[${filterTag}]`);
      rows = filterFindings(rows.filter(row => tagged(row.content)), ({ line }) => tagged(line));
      if (rows.length === 0) {
        logSearchMiss(phrenPath, query, filterProject);
        return mcpResponse({ ok: true, message: `No results found with tag [${filterTag}].`, data: { query, results: [] } });
      }
    }

    // Filter by since date if requested
    if (since && rows) {
      let sinceDate: Date | null = null;
      const daysMatch = since.match(/^(\d+)d$/);
      if (daysMatch) {
        sinceDate = new Date(Date.now() - parseInt(daysMatch[1], 10) * 86400000);
      } else if (/^\d{4}-\d{2}$/.test(since)) {
        // Validate month is 01-12
        const [, mm] = since.split("-");
        const month = parseInt(mm, 10);
        if (month < 1 || month > 12) {
          return mcpResponse({ ok: false, error: `Invalid since value "${since}": month must be 01-12.` });
        }
        sinceDate = new Date(`${since}-01T00:00:00Z`);
      } else if (/^\d{4}-\d{2}-\d{2}$/.test(since)) {
        // Validate month and day strictly (reject impossible dates like 2026-02-31)
        const [, mm, dd] = since.split("-");
        const month = parseInt(mm, 10);
        const day = parseInt(dd, 10);
        if (month < 1 || month > 12 || day < 1 || day > 31) {
          return mcpResponse({ ok: false, error: `Invalid since value "${since}": month or day out of range.` });
        }
        const candidate = new Date(`${since}T00:00:00Z`);
        // new Date() normalizes impossible dates (e.g. Feb 31 → Mar 3); detect by comparing parsed month/day
        if (candidate.getUTCMonth() + 1 !== month || candidate.getUTCDate() !== day) {
          return mcpResponse({ ok: false, error: `Invalid since value "${since}": date does not exist on the calendar.` });
        }
        sinceDate = candidate;
      } else if (since) {
        return mcpResponse({ ok: false, error: `Invalid since format "${since}". Use "7d", "YYYY-MM", or "YYYY-MM-DD".` });
      }
      if (sinceDate && !isNaN(sinceDate.getTime())) {
        const sinceDay = sinceDate.toISOString().slice(0, 10);
        rows = filterFindings(rows, ({ date }) => !date || date >= sinceDay);
        if (rows.length === 0) {
          logSearchMiss(phrenPath, query, filterProject);
        return mcpResponse({ ok: true, message: `No results found since ${since}.`, data: { query, results: [] } });
        }
      }
    }

    const lifecycleByRowKey = new Map<string, FindingLifecycleSummary>();
    if (rows) {
      const filteredRows = [];
      const shown = filterFindings(rows, ({ line }) => {
        const itemStatus = parseFindingLifecycle(line).status;
        return filterStatus ? itemStatus === filterStatus : includeHistory || !HISTORY_FINDING_STATUSES.has(itemStatus);
      });
      for (const row of shown) {
        if (!holdsFindings(row)) {
          if (filterStatus) continue;
          filteredRows.push(row);
          continue;
        }
        const summary = summarizeFindingStatuses(row.content);
        if (!summary) continue;
        lifecycleByRowKey.set(findingRowKey(row), summary);
        filteredRows.push(row);
      }
      rows = filteredRows;
      if (rows.length === 0) {
        logSearchMiss(phrenPath, query, filterProject);
        return mcpResponse({ ok: true, message: "No results found after lifecycle filters.", data: { query, results: [] } });
      }
    }

    rows = rankResults(
      rows,
      "general",
      null,
      filterProject ?? null,
      phrenPath,
      db,
      undefined,
      query,
    );

    // Same trust rules as prompt recall for findings; notes and review entries stay, since this search asked for them
    try {
      const policy = getRetentionPolicy(phrenPath);
      const trustResult = applyTrustFilter(rows, policy.ttlDays, policy.minInjectConfidence, policy.decay, phrenPath,
        { explicit: true, keepRetired: includeHistory || Boolean(filterStatus && HISTORY_FINDING_STATUSES.has(filterStatus)) });
      rows = trustResult.rows;
    } catch (err: unknown) {
      debugLog(`search_knowledge trustFilter: ${errorMessage(err)}`);
    }

    rows = rows
      .map((row, idx) => ({ row, idx }))
      .sort((a, b) => {
        const aBucket = a.row.type === "findings" ? lifecycleSortBucket(lifecycleByRowKey.get(findingRowKey(a.row))) : 1;
        const bBucket = b.row.type === "findings" ? lifecycleSortBucket(lifecycleByRowKey.get(findingRowKey(b.row))) : 1;
        if (aBucket !== bBucket) return aBucket - bBucket;
        return a.idx - b.idx;
      })
      .map(entry => entry.row);

    if (rows.length > maxResults) {
      rows = rows.slice(0, maxResults);
    }

    const citationOptionsByProject = new Map<string, CitationFreshnessOptions>();
    const citationOptions = (row: { project: string; path: string }) => {
      // Indexed paths also identify findings from registered secondary stores.
      const root = row.path ? path.dirname(path.dirname(row.path)) : phrenPath;
      const key = JSON.stringify([root, row.project]);
      let opts = citationOptionsByProject.get(key);
      if (!opts) {
        opts = { phrenPath, projectRemote: getProjectRemote(root, row.project, readProjectConfig(root, row.project)) };
        citationOptionsByProject.set(key, opts);
      }
      return opts;
    };
    const citationsByRow = rows.map(row => row.type === "findings" ? row.content.split("\n")
      .map(parseCitationComment).filter(cite => cite !== null)
      .map(cite => ({ ...cite, projectRemote: citationOptions(row).projectRemote })) : []);
    await refreshCitationFreshness(citationsByRow.flat(), { phrenPath, budgetMs: 1500 });

    // Snippets share one character budget so a response stays well under the
    // client's tool-result limit however long the matched lines are.
    const perResultChars = snippetBudget(rows.length);
    const results = rows.map((row) => {
      const excerpt = extractSnippet(row.content, query, 5, perResultChars);
      const snippet = row.type === "findings" ? markStaleCitations(excerpt, citationOptions(row)) : excerpt;
      const citations = row.type === "findings" ? snippet.split("\n").map(parseCitationComment)
        .filter(citation => citation !== null).slice(0, 20).map(citation => ({ file: citation.file, commit: citation.commit,
          citationFreshness: cachedCitationFreshness(citation, citationOptions(row)) })) : [];
      const lifecycle = row.type === "findings" ? lifecycleByRowKey.get(findingRowKey(row)) : undefined;
      const federationSource = "federationSource" in row ? (row as FederatedDocRow).federationSource : undefined;
      const symbols = row.type === "findings" ? collectSymbolCitations(row.content) : [];
      return {
        // Federated rows live in another store's index, which get_memory_detail cannot read.
        ...(federationSource ? {} : { id: `mem:${memoryKey(row, phrenPath)}` }),
        project: row.project,
        filename: row.filename,
        type: row.type,
        snippet,
        ...(citations.length ? { citations } : {}),
        truncated: snippet.length < row.content.length,
        path: row.path,
        status: lifecycle?.primaryStatus,
        statuses: lifecycle?.statuses,
        ...(symbols.length > 0 ? { symbol: symbols[0], symbols } : {}),
        ...(federationSource ? { federation_source: federationSource } : {}),
      };
    });

    // Live activity: record each memory this search landed on so the web UI and
    // VS Code extension can surface lookups in real time. Best-effort only.
    try {
      const at = new Date().toISOString();
      recordLookupEvents(
        phrenPath,
        results.map((r, i) => {
          // For findings, resolve the specific finding node so phren can walk
          // to it on the graph; otherwise the project node is used downstream.
          const nodeId = r.type === "findings"
            ? bestFindingNodeId(r.project, rows[i]?.content ?? "", query)
            : null;
          return {
            at,
            query,
            project: r.project,
            filename: r.filename,
            type: r.type,
            path: r.path,
            snippet: r.snippet,
            source: "search",
            ...(nodeId ? { nodeId } : {}),
          };
        }),
      );
    } catch (err: unknown) {
      debugLog(`search_knowledge lookup-events: ${errorMessage(err)}`);
    }

    let relatedFragments: string[] = [];
    try {
      const terms = query.toLowerCase().split(/\s+/).filter(t => t.length > 2);
      for (const term of terms) {
        const links = queryFragmentLinks(db, term);
        if (links.related.length > 0) {
          relatedFragments.push(...links.related);
        } else {
          logFragmentMiss(phrenPath, term, "search_knowledge", filterProject);
        }
      }
      relatedFragments = [...new Set(relatedFragments)].slice(0, 10);
    } catch (err: unknown) {
      logger.debug("search", `fragment query: ${errorMessage(err)}`);
    }

    const fallbackNote = usedFallback ? " (keyword fallback)" : "";
    const fragmentNote = relatedFragments.length > 0 ? `\n\nRelated fragments: ${relatedFragments.join(", ")}` : "";
    if (clankerEnabled(phrenPath)) {
      // One row per matching finding (fid:), else per document.
      const terms = queryTerms(query);
      const rowCap = maxResults * 2;
      const clankerRows: ClankerRow[] = [];
      for (const row of rows) {
        if (clankerRows.length >= rowCap) break;
        const federationSource = "federationSource" in row ? (row as FederatedDocRow).federationSource : undefined;
        const docId = federationSource ? `${federationSource}:${row.project}/${row.filename}` : `mem:${memoryKey(row, phrenPath)}`;
        const bestLine = extractSnippet(row.content, query, 1, 400);
        const selected = rowsForDoc(row, docId, terms, bestLine, Math.min(3, rowCap - clankerRows.length));
        for (const hit of selected) {
          const entry = findEntry(row.content, hit.id);
          const citation = entry?.text.split("\n").map(parseCitationComment).find(cite => cite !== null);
          if (citation) hit.title += citationFreshnessAnnotation(citation, cachedCitationFreshness(citation, citationOptions(row)));
        }
        clankerRows.push(...selected);
      }
      runCustomHooks(phrenPath, "post-search", { PHREN_QUERY: query, PHREN_RESULT_COUNT: String(clankerRows.length) });
      return mcpResponse({
        ok: true,
        message: `${clankerRows.length} row(s) for "${query}"${fallbackNote}. ${CLANKER_FETCH_HINT}\n${clankerRows.map((row) => formatRow(row, !filterProject)).join("\n")}${fragmentNote}`,
        // The rows are the message; data carries only the ids so they are not sent twice.
        data: { query, count: clankerRows.length, ids: clankerRows.map((row) => row.id), fallback: usedFallback },
      }, { compact: true });
    }

    const formatted = results.map((r) => {
      const fedNote = r.federation_source ? ` [from: ${r.federation_source}]` : "";
      const more = r.truncated && r.id ? ` · excerpt; full text: get_memory_detail id="${r.id}"` : "";
      return `### ${r.project}/${r.filename} (${r.type})${fedNote}\n${r.snippet}\n\n\`${r.path}\`${more}`;
    });

    // Memory synthesis: generate a concise paragraph from top results when requested
    let synthesis: string | undefined;
    if (synthesize && results.length > 0) {
      try {
        const snippets = results.slice(0, 5).map((r, i) => `[${i + 1}] ${r.snippet}`).join("\n");
        // Keyed by the text it summarizes: another scope or a retraction since makes it another summary.
        const synthKey = createHash("sha256").update(JSON.stringify([query, snippets])).digest("hex").slice(0, 16);
        const synthCachePath = runtimeFile(phrenPath, "synth-cache.json");
        let synthCache: Record<string, { result: string; ts: number }> = {};
        try { synthCache = JSON.parse(fs.readFileSync(synthCachePath, "utf8")); } catch (err: unknown) {
          logger.debug("search", `search_knowledge synthCacheRead: ${errorMessage(err)}`);
        }
        const cached = synthCache[synthKey];
        const SYNTH_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
        if (cached && Date.now() - cached.ts < SYNTH_CACHE_TTL_MS) {
          synthesis = cached.result;
        } else {
          const synthPrompt = `Summarize these search results for "${query}" in 2-3 sentences. No headers, no lists. Plain paragraph only.\n\n${snippets}`;
          synthesis = await callLlm(synthPrompt, undefined, 300);
          if (synthesis) {
            synthCache[synthKey] = { result: synthesis, ts: Date.now() };
            // Trim cache to 100 entries
            const cacheKeys = Object.keys(synthCache);
            if (cacheKeys.length > 100) {
              const oldest = cacheKeys.sort((a, b) => synthCache[a].ts - synthCache[b].ts).slice(0, cacheKeys.length - 100);
              for (const k of oldest) delete synthCache[k];
            }
            try { fs.writeFileSync(synthCachePath, JSON.stringify(synthCache)); } catch (err: unknown) {
              logger.debug("search", `synthCache write: ${errorMessage(err)}`);
            }
          }
        }
      } catch (err: unknown) {
        debugLog(`search synthesis failed: ${errorMessage(err)}`);
      }
    }

    const synthesisBlock = synthesis ? `\n\n${synthesis}\n\n---\n\n` : "\n\n";
    runCustomHooks(phrenPath, "post-search", { PHREN_QUERY: query, PHREN_RESULT_COUNT: String(results.length) });
    return mcpResponse({
      ok: true,
      message: `Found ${results.length} result(s) for "${query}"${fallbackNote}:${synthesisBlock}${formatted.join("\n\n---\n\n")}${fragmentNote}`,
      data: { query, count: results.length, results, fallback: usedFallback, relatedFragments: relatedFragments.length > 0 ? relatedFragments : undefined, ...(synthesis ? { synthesis } : {}) },
    });
  } catch (err: unknown) {
    return mcpResponse({ ok: false, error: `Search error: ${errorMessage(err)}`, errorCode: "INTERNAL_ERROR" });
  }
}

async function handleGetProjectSummary(ctx: McpContext, { name }: { name: string }) {
  name = projectPlace(ctx.phrenPath, { requested: name }).project ?? name;
  const { storeName, projectName } = parseStoreQualified(name);
  const lookupName = projectName;
  const stores = resolveAllStores(ctx.phrenPath);
  const primary = stores.find((s) => s.role === "primary");
  const named = storeName ? stores.find((s) => s.name === storeName) : undefined;
  if (storeName && !named) return mcpResponse({ ok: false, error: `Store "${storeName}" not found.`, data: { available: stores.map((s) => s.name) } });

  const db = ctx.db();
  // The same project name can exist in several stores; answer from one. A file outside every store
  // (a repository's own AGENTS.md) belongs to the primary store's project.
  const storeOf = (file: string) => stores.filter((s) => path.resolve(file).startsWith(path.resolve(s.path) + path.sep))
    .sort((a, b) => b.path.length - a.path.length)[0] ?? primary; // a store may lie inside another's folder
  const indexed = queryDocRows(db, "SELECT project, filename, type, content, path FROM docs WHERE project = ?", [lookupName]) ?? [];
  const owner = named ?? (indexed.some((doc) => storeOf(doc.path) === primary) ? primary : indexed[0] && storeOf(indexed[0].path));
  const owned = indexed.filter((doc) => storeOf(doc.path) === owner);
  let docs = owned.length > 0 ? owned : null;

  // If not in the index and store-qualified, try reading from the store's filesystem
  if (!docs && named) {
    if (isValidProjectName(lookupName) && fs.existsSync(path.join(named.path, lookupName))) {
      const projDir = path.join(named.path, lookupName);
      const fsDocs: Array<{ project: string; filename: string; type: string; content: string; path: string }> = [];
      for (const [file, type] of [["summary.md", "summary"], ["AGENTS.md", "claude"], [FINDINGS_FILENAME, "findings"], ["truths.md", "canonical"]] as const) {
        const filePath = path.join(projDir, file);
        if (fs.existsSync(filePath)) {
          fsDocs.push({ project: lookupName, filename: file, type, content: fs.readFileSync(filePath, "utf8").slice(0, 8000), path: filePath });
        }
      }
      if (fsDocs.length > 0) docs = fsDocs;
    }
  }

  if (!docs) {
    const projectRows = queryRows(db, "SELECT DISTINCT project FROM docs ORDER BY project", []);
    const names = projectRows ? projectRows.map(row => decodeStringRow(row, 1, "get_project_summary.projects")[0]) : [];
    return mcpResponse({ ok: false, error: `Project "${name}" not found.`, data: { available: names } });
  }

  const summaryDoc = docs.find(doc => doc.type === "summary");
  const claudeDoc = docs.find(doc => doc.type === "claude");
  const canonicalDoc = docs.find(doc => doc.type === "canonical");
  const indexedFiles = docs.map(doc => ({ filename: doc.filename, type: doc.type, path: doc.path }));

  const detailHint = (doc: { project: string; filename: string; path: string }) => `get_memory_detail id="mem:${memoryKey({ ...doc, project: name }, ctx.phrenPath)}"`;
  const summary = summaryDoc ? clipText(summaryDoc.content, SUMMARY_MAX_CHARS) : null;
  const summaryTruncated = summaryDoc ? summary !== summaryDoc.content : false;

  // Only truths and continuation instructions are absent from data.
  const compact = compactTool.getStore() === "get_project_summary";
  const parts: string[] = compact ? [] : [`# ${name}`];
  if (summaryDoc) {
    const hint = summaryTruncated ? `[Summary cut at ${SUMMARY_MAX_CHARS} characters; full text: ${detailHint(summaryDoc)}]` : "";
    if (!compact) parts.push(`\n## Summary\n${summary}${hint ? `\n\n${hint}` : ""}`);
    else if (hint) parts.push(hint);
  } else if (!compact) {
    parts.push("\n*No summary.md found for this project.*");
  }
  if (!compact && claudeDoc) {
    parts.push(`\n## AGENTS.md path\n\`${claudeDoc.path}\``);
  }
  // Show truths if they exist
  if (canonicalDoc) {
    const truthLines = canonicalDoc.content.split("\n").filter((l: string) => l.startsWith("- "));
    if (truthLines.length > 0) {
      const shown = truthLines.slice(0, SUMMARY_MAX_TRUTHS).map((line: string) => clipText(line, LIST_TEXT_MAX_CHARS));
      const clipped = truthLines.length > shown.length || shown.some((line: string, i: number) => line !== truthLines[i]);
      const more = clipped ? `\n[Truths shortened; full text: ${detailHint(canonicalDoc)}]` : "";
      parts.push(`\n## Truths (${truthLines.length})\n${shown.join("\n")}${more}`);
    }
  }
  if (!compact) {
    const fileList = indexedFiles.map((f) => `- ${f.filename} (${f.type})`).join("\n");
    parts.push(`\n## Indexed files\n${fileList}`);
  }

  return mcpResponse({
    ok: true,
    message: parts.join("\n") || undefined,
    data: {
      name,
      summary,
      summaryTruncated,
      // What the project holds, counted the way every graph counts it.
      counts: projectMemoryCounts(owner?.path ?? ctx.phrenPath, lookupName),
      agentsMdPath: claudeDoc?.path ?? null,
      claudeMdPath: claudeDoc?.path ?? null,
      truthsPath: canonicalDoc?.path ?? null,
      files: indexedFiles,
    },
  });
}

async function handleListProjects(ctx: McpContext, { page, page_size }: { page?: number; page_size?: number }) {
  const { phrenPath, profile } = ctx;
  const db = ctx.db();

  // Gather projects from primary store index
  const projectRows = queryRows(db, "SELECT DISTINCT project FROM docs ORDER BY project", []);
  const primaryProjects = projectRows
    ? projectRows.map(row => decodeStringRow(row, 1, "list_projects.projects")[0])
    : [];

  // Gather projects from non-primary stores
  const { getNonPrimaryStores, getStoreProjectDirs } = await import("../store-registry.js");
  const nonPrimaryStores = getNonPrimaryStores(phrenPath);
  const storeProjects: Array<{ name: string; store: string }> = [];
  for (const store of nonPrimaryStores) {
    if (!fs.existsSync(store.path)) continue;
    const dirs = getStoreProjectDirs(store);
    for (const dir of dirs) {
      const projName = path.basename(dir);
      storeProjects.push({ name: projName, store: store.name });
    }
  }

  // Filter primary projects: exclude any that are claimed by a non-primary store
  // (they'll appear under their store instead), and hide native: auto-indexed entries
  const storeClaimedNames = new Set(storeProjects.map((sp) => sp.name));
  const filteredPrimary = primaryProjects.filter((p) => !storeClaimedNames.has(p) && !p.startsWith("native:"));

  // Combine: primary-only projects + non-primary store projects
  const allProjects = [
    ...filteredPrimary.map((p) => ({ name: p, store: undefined as string | undefined })),
    ...storeProjects,
  ];

  if (allProjects.length === 0) return mcpResponse({ ok: true, message: "No projects indexed.", data: { projects: [], total: 0 } });

  const pageSize = page_size ?? 20;
  const pageNum = page ?? 1;
  const start = Math.max(0, (pageNum - 1) * pageSize);
  const end = start + pageSize;
  const pageProjects = allProjects.slice(start, end);
  const totalPages = Math.max(1, Math.ceil(allProjects.length / pageSize));
  if (pageNum > totalPages) {
    return mcpResponse({ ok: false, error: `Page ${pageNum} out of range. Total pages: ${totalPages}.` });
  }

  const badgeTypes = ["claude", "findings", "summary"] as const;
  const badgeLabels: Record<string, string> = { claude: "AGENTS.md", findings: "FINDINGS", summary: "summary" };

  // One scan for the page (the project column has no index), leaving out the
  // text of documents that cannot supply a brief.
  const indexedNames = pageProjects.filter((entry) => !entry.store).map((entry) => entry.name);
  const docsByProject = new Map<string, Array<{ type: string; content: string }>>();
  if (indexedNames.length) {
    const rows = queryRows(
      db,
      `SELECT project, type, CASE WHEN type IN ('summary', 'claude') THEN content ELSE '' END FROM docs WHERE project IN (${indexedNames.map(() => "?").join(", ")})`,
      indexedNames,
    ) ?? [];
    for (const row of rows) {
      const [project, type, content] = decodeStringRow(row, 3, "list_projects.docs");
      const docs = docsByProject.get(project);
      if (docs) docs.push({ type, content });
      else docsByProject.set(project, [{ type, content }]);
    }
  }

  const projectList = pageProjects.map((entry) => {
    // Primary store projects: badge info from the index
    if (!entry.store) {
      const rows = docsByProject.get(entry.name) ?? [];
      const types = rows.map(row => row.type);
      const summaryRow = rows.find(row => row.type === "summary");
      const claudeRow = rows.find(row => row.type === "claude");
      const source = summaryRow?.content ?? claudeRow?.content;
      let brief = "";
      if (source) {
        const firstLine = source.split("\n").find(l => l.trim() && !l.startsWith("#"));
        brief = firstLine?.trim() || "";
      }
      const badges = badgeTypes.filter(t => types.includes(t)).map(t => badgeLabels[t]);
      return { name: entry.name, store: undefined as string | undefined, brief, badges, fileCount: rows.length };
    }

    // Non-primary store projects: basic info (no DB query, just check file existence)
    const store = nonPrimaryStores.find((s) => s.name === entry.store);
    const projDir = store ? path.join(store.path, entry.name) : "";
    const badges: string[] = [];
    if (projDir) {
      if (fs.existsSync(path.join(projDir, "AGENTS.md"))) badges.push("AGENTS.md");
      if (fs.existsSync(path.join(projDir, FINDINGS_FILENAME))) badges.push("FINDINGS");
      if (fs.existsSync(path.join(projDir, "summary.md"))) badges.push("summary");
    }
    return { name: entry.name, store: entry.store, brief: "", badges, fileCount: badges.length };
  });

  const lines: string[] = [`# Phren Projects (${allProjects.length})`];
  if (profile) lines.push(`Profile: ${profile}`);
  lines.push(`Page: ${pageNum}/${totalPages} (page_size=${pageSize})`);
  lines.push(`Path: ${phrenPath}\n`);
  for (const p of projectList) {
    const storeTag = p.store ? ` (${p.store})` : "";
    lines.push(`## ${p.name}${storeTag}`);
    if (p.brief) lines.push(p.brief);
    lines.push(`[${p.badges.join(" | ")}] - ${p.fileCount} file(s)\n`);
  }

  return mcpResponse({
    ok: true,
    message: lines.join("\n"),
    data: { projects: projectList, total: allProjects.length, page: pageNum, totalPages, pageSize },
  });
}

async function handleGetFindings(
  ctx: McpContext,
  { project, limit, offset, include_superseded, include_history, status }: {
    project: string;
    limit?: number;
    offset?: number;
    include_superseded?: boolean;
    include_history?: boolean;
    status?: FindingLifecycleStatus;
  },
) {
  if (!isProjectReference(ctx.phrenPath, project)) {
    return mcpResponse({ ok: false, error: `Invalid project name: "${project}"` });
  }
  const resolved = resolveStoreForProject(ctx, project, "read");
  project = resolved.project;
  const { phrenPath } = resolved;
  const includeHistory = include_history ?? include_superseded ?? false;
  // Always read with archive so we can compute historyCount without a second read
  const result = readFindings(phrenPath, project, { includeArchived: true });
  if (!result.ok) return mcpResponse({ ok: false, error: result.error });
  // A team's journal is part of its findings until (and after) it is folded into FINDINGS.md.
  const known = new Set(result.data.flatMap(f => [f.stableId ?? "", f.text]));
  const journal = readTeamJournalFindings(phrenPath, project).filter(f => !known.has(f.stableId ?? f.text) && !known.has(f.text));
  const allItems = [...journal, ...result.data];
  const historyCount = allItems.filter(f => f.tier === "archived" || HISTORY_FINDING_STATUSES.has(f.status)).length;
  const visibleItems = includeHistory
    ? allItems
    : allItems.filter(f => f.tier !== "archived" && !HISTORY_FINDING_STATUSES.has(f.status));
  // Apply scope filter: only show findings visible to the active scope
  const activeScope = resolveActiveSessionScope(phrenPath, project);
  const scopedItems = activeScope
    ? visibleItems.filter(f => {
      const itemScope = normalizeMemoryScope(f.scope);
      return isMemoryScopeVisible(itemScope, activeScope);
    })
    : visibleItems;
  const filteredItems = status ? scopedItems.filter(f => f.status === status) : scopedItems;
  if (!filteredItems.length) {
    const msg = historyCount > 0 && !includeHistory
      ? `No findings found for "${project}" with current filters. ${historyCount} historical finding(s) hidden. Pass include_history=true to show history.`
      : `No findings found for "${project}".`;
    return mcpResponse({ ok: true, message: msg, data: { project, findings: [], total: 0, status: status ?? null, include_history: includeHistory, historyCount } });
  }
  const from = offset ?? 0;
  const requested = limit ?? 50;
  const hiddenHistoryCount = includeHistory ? 0 : historyCount;
  const historyNote = hiddenHistoryCount > 0 ? ` (${hiddenHistoryCount} historical hidden)` : "";
  if (clankerEnabled(phrenPath)) {
    const page = filteredItems.slice(from, from + requested);
    const rows = page.map((entry) => ({
      id: entry.stableId ? `fid:${entry.stableId}` : entry.id,
      date: entry.date,
      title: rowTitle(entry.text),
      keywords: rowKeywords(entry.text),
      ...(entry.status !== "active" ? { status: entry.status } : {}),
    }));
    const nextOffset = from + page.length < filteredItems.length ? from + page.length : null;
    const range = from > 0 ? `${from + 1}–${from + page.length} of ${filteredItems.length}` : `${page.length}/${filteredItems.length}`;
    const lines = rows.map((row) => `${row.id} ${row.date} ${row.title} [${row.keywords.join(", ")}]${row.status ? ` (${row.status})` : ""}`);
    return mcpResponse({
      ok: true,
      message: `Findings for ${project} (${range})${historyNote}. ${CLANKER_FETCH_HINT}\n${lines.join("\n")}${nextOffset !== null ? `\nMore: offset=${nextOffset}` : ""}`,
      data: { project, total: filteredItems.length, offset: from, next_offset: nextOffset, status: status ?? null, include_history: includeHistory, historyCount: hiddenHistoryCount },
    }, { compact: true });
  }
  const buildPage = (size: number) => {
    const capped = filteredItems.slice(from, from + size).map(entry => ({
      ...entry,
      symbol: entry.citationData?.symbol,
      lifecycle: {
        status: entry.status,
        status_updated: entry.status_updated,
        status_reason: entry.status_reason,
        status_ref: entry.status_ref,
      },
    }));
    const lines = capped.map((entry) => {
      const metadata: string[] = [];
      metadata.push(`status=${entry.status}`);
      if (entry.scope) metadata.push(`scope=${entry.scope}`);
      if (entry.symbol) metadata.push(`name=${entry.symbol}`);
      if (entry.supersedes) metadata.push(`supersedes="${entry.supersedes.slice(0, 30)}"`);
      if (entry.supersededBy) metadata.push(`superseded_by="${entry.supersededBy.slice(0, 30)}"`);
      if (entry.contradicts?.length) metadata.push(`contradicts=${entry.contradicts.length}`);
      if (entry.tier === "archived") metadata.push("tier=archived");
      const idLabel = entry.stableId ? `${entry.id}|fid:${entry.stableId}` : entry.id;
      const attribution = formatActorAttribution(entry.actor, entry.machine);
      return `- [${idLabel}] ${entry.date}: ${entry.text}${attribution ? ` ${attribution}` : ""}${entry.confidence !== undefined ? ` [confidence ${entry.confidence.toFixed(2)}]` : ""}${metadata.length > 0 ? ` [${metadata.join(" ")}]` : ""}${entry.citation ? ` (${entry.citation})` : ""}`;
    });
    const nextOffset = from + capped.length < filteredItems.length ? from + capped.length : null;
    const pageNote = size < requested && nextOffset !== null
      ? `\n\n[Cut to ${capped.length} rows to fit the response budget. Continue with offset=${nextOffset}.]`
      : "";
    const range = from > 0 ? `${from + 1}–${from + capped.length} of ${filteredItems.length}` : `${capped.length}/${filteredItems.length}`;
    return {
      ok: true,
      message: `Findings for ${project} (${range})${historyNote}:\n` + lines.join("\n") + pageNote,
      data: { project, findings: capped, total: filteredItems.length, offset: from, next_offset: nextOffset, status: status ?? null, include_history: includeHistory, historyCount: hiddenHistoryCount },
    };
  };
  return mcpResponse(shrinkToBudget(requested, buildPage).payload);
}

async function handleStoreList(ctx: McpContext) {
  const { phrenPath } = ctx;
  const stores = resolveAllStores(phrenPath);

  const storeData = stores.map((store) => {
    // Get last sync time from git log
    let lastSync: string | null = null;
    try {
      const result = execFileSync(
        "git", ["log", "-1", "--format=%ci"],
        { env: nonInteractiveGitEnv(), cwd: store.path, encoding: "utf8", timeout: 3000 }
      ).trim();
      lastSync = result || null;
    } catch { /* non-critical */ }

    return {
      id: store.id,
      name: store.name,
      path: store.path,
      role: store.role,
      sync: store.sync,
      remote: store.remote ?? null,
      exists: fs.existsSync(store.path),
      projects: store.projects ?? null,
      lastSync,
    };
  });

  const lines = storeData.map((s) => {
    const status = s.exists ? "ok" : "MISSING";
    return `- ${s.name} (${s.role}) [${status}] ${s.remote ?? "(local)"}`;
  });

  return mcpResponse({
    ok: true,
    message: `${storeData.length} store(s):\n${lines.join("\n")}`,
    data: { stores: storeData },
  });
}

// ── Registration ─────────────────────────────────────────────────────────────

/** These tools answer from the FTS index; the MCP server refreshes it before each call. */
export const readsIndex = true;

export function register(server: McpServer, ctx: McpContext): void {
  const pinned = launchedProject(ctx.phrenPath);
  const projectName = pinned ? z.string().default(pinned) : z.string();
  server.registerTool(
    "get_memory_detail",
    {
      title: "◆ phren · memory detail",
      description:
        "Fetch the full content of a specific memory entry by its ID. Use this to expand a search_knowledge " +
        "excerpt or a row from clanker mode's compact index. A `fid:` id returns that one entry; " +
        "a `mem:project/path/to/file.md` id returns the document, paged by offset.",
      inputSchema: z.object({
        id: z.string().describe(
          "`fid:xxxxxxxx` or `mem:project/path/to/file.md` (e.g. `mem:my-app/reference/api/auth.md`). " +
          "Returned by search_knowledge, get_findings and the hook-prompt index."
        ),
        offset: z.number().int().min(0).optional().describe(
          `Character offset to start reading from. Documents longer than ${DETAIL_PAGE_CHARS} characters are returned in pages; pass the previous response's next_offset.`
        ),
      }),
    },
    (params) => handleGetMemoryDetail(ctx, params),
  );

  server.registerTool(
    "search_knowledge",
    {
      title: "◆ phren · search",
      description: "Search the user's phren. Call this at the start of any session to get project context, and any time the user asks about their codebase, stack, architecture, past decisions, commands, conventions, or findings. Prefer this over asking the user to re-explain things they've already told phren.",
      inputSchema: z.object({
        query: z.string().describe("Search query (supports FTS5 syntax: AND, OR, NOT, phrase matching with quotes)"),
        limit: z.number().min(1).max(20).optional().describe("Max results to return (1-20, default 5)"),
        project: z.string().optional().describe("Filter by project name."),
        type: z.enum(DOC_TYPES)
          .optional()
          .describe("Filter by document type: claude, findings, reference, summary, skill"),
        tag: z.preprocess(
          value => typeof value === "string" ? value.toLowerCase() : value,
          z.enum(FINDING_TAGS)
        )
          .optional()
          .describe("Filter findings by type tag: decision, pitfall, pattern, bug, workaround, context."),
        since: z.string().optional().describe('Filter findings by creation date. Formats: "7d" (last 7 days), "30d" (last 30 days), "YYYY-MM" (since start of month), "YYYY-MM-DD" (since date).'),
        status: z.enum(FINDING_LIFECYCLE_STATUSES).optional().describe("Filter findings by lifecycle status: active, superseded, contradicted, stale, invalid_citation, or retracted."),
        include_history: z.boolean().optional().describe("When true, include historical findings (superseded/retracted). Default false."),
        synthesize: z.boolean().optional().describe("When true, generate a short synthesis paragraph from the top results using an LLM. Requires PHREN_LLM_ENDPOINT, ANTHROPIC_API_KEY, or OPENAI_API_KEY."),
      }),
    },
    (params) => handleSearchKnowledge(ctx, params),
  );

  server.registerTool(
    "get_project_summary",
    {
      title: "◆ phren · project",
      description: "Get a project's summary card and available docs. Call this when starting work on a specific project to orient yourself: what it is, the stack, current status, and how to run it.",
      inputSchema: z.object({
        name: projectName.describe("Project name (e.g. 'my-app', 'backend', 'frontend')"),
      }),
    },
    (params) => handleGetProjectSummary(ctx, params),
  );

  server.registerTool(
    "list_projects",
    {
      title: "◆ phren · projects",
      description:
        "List all projects in the active phren profile with a brief summary of each. " +
        "Shows which documentation files exist per project.",
      inputSchema: z.object({
        page: z.number().int().min(1).optional().describe("1-based page number (default 1)."),
        page_size: z.number().int().min(1).max(50).optional().describe("Page size (default 20, max 50)."),
      }),
    },
    (params) => handleListProjects(ctx, params),
  );

  server.registerTool(
    "get_findings",
    {
      title: "◆ phren · findings",
      description: "List recent findings for a project without requiring a search query.",
      inputSchema: z.object({
        project: projectName.describe("Project name."),
        limit: z.number().int().min(1).max(200).optional().describe("Max rows to return (default 50). Fewer come back if the rows would not fit the response budget."),
        offset: z.number().int().min(0).optional().describe("Skip the first N rows. Use with limit to page."),
        include_superseded: z.boolean().optional().describe("If true, include findings that have been superseded by a newer finding (hidden by default)."),
        include_history: z.boolean().optional().describe("When true, include historical findings (superseded/retracted). Default false."),
        status: z.enum(FINDING_LIFECYCLE_STATUSES).optional().describe("Filter findings by lifecycle status."),
      }),
    },
    (params) => handleGetFindings(ctx, params),
  );

  server.registerTool(
    "store_list",
    {
      title: "◆ phren · stores",
      description:
        "List all registered phren stores and their sync status. " +
        "Shows the primary store plus any team or readonly stores from the store registry.",
      inputSchema: z.object({}),
    },
    () => handleStoreList(ctx),
  );
}
