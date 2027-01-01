import { trackStoreWrites } from "../init/store-ownership.js";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { debugLog, runtimeDir, PhrenResult, phrenOk, phrenErr, PhrenError, atomicWriteText } from "../shared.js";
import { withFileLock } from "../shared/governance.js";
import { FileLockBusyError } from "../governance/locks.js";
import { addFindingToFile } from "../shared/content.js";
import { isValidProjectName, errorMessage } from "../utils.js";
import { buildScopeComment, buildSourceComment, type FindingProvenanceSource } from "../content/citation.js";
import { getCurrentActor } from "../machine-identity.js";
import { FINDINGS_FILENAME, parseFindingsContent, type FindingItem } from "../data/access.js";
import { singleLineFinding } from "../content/metadata.js";
import { projectPlace, storeAwareProjectPath } from "../store-routing.js";

const warned = new Set<string>();

interface FindingJournalEntry {
  at: string;
  project: string;
  text: string;
  source?: FindingProvenanceSource;
  sessionId?: string;
  repo?: string;
  commit?: string;
  file?: string;
}

interface FindingJournalCompactResult {
  filesProcessed: number;
  entriesProcessed: number;
  added: number;
  skipped: number;
  failed: number;
}

function journalRoot(phrenPath: string): string {
  const dir = path.join(runtimeDir(phrenPath), "finding-journal");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sanitizeSessionId(sessionId?: string): string {
  const raw = (sessionId || `session-${new Date().toISOString().slice(0, 10)}`).trim();
  const safe = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return safe || "session";
}

function journalFileFor(phrenPath: string, project: string, sessionId?: string): string {
  const projectDir = path.join(journalRoot(phrenPath), encodeURIComponent(project));
  fs.mkdirSync(projectDir, { recursive: true });
  return path.join(projectDir, `${sanitizeSessionId(sessionId)}.jsonl`);
}

/** `<session>.jsonl.<pid>.<uuid>.claim`; older versions wrote no pid. */
const CLAIM_SUFFIX = /\.jsonl(?:\.(\d+))?\.[0-9a-f-]{36}\.claim$/;
const ABANDONED_CLAIM_MS = 60 * 60 * 1000;

/** A claim whose compaction died: its entries were accepted and are still to be written. */
function abandonedClaim(file: string): boolean {
  const claim = CLAIM_SUFFIX.exec(file);
  if (!claim) return false;
  if (claim[1]) {
    try { process.kill(Number(claim[1]), 0); }
    catch (err: unknown) { if ((err as NodeJS.ErrnoException).code === "ESRCH") return true; }
  }
  // Claiming renames the file, which leaves its mtime alone but moves its ctime.
  try { return Date.now() - fs.statSync(file).ctimeMs > ABANDONED_CLAIM_MS; } catch { return false; }
}

function listJournalFiles(phrenPath: string, project?: string): string[] {
  const root = journalRoot(phrenPath);
  const projects = project ? [encodeURIComponent(project)] : fs.readdirSync(root).filter((entry) => fs.statSync(path.join(root, entry)).isDirectory());
  const files: string[] = [];
  for (const projectName of projects) {
    const projectDir = path.join(root, projectName);
    if (!fs.existsSync(projectDir)) continue;
    for (const entry of fs.readdirSync(projectDir)) {
      if (!entry.endsWith(".jsonl") && !abandonedClaim(path.join(projectDir, entry))) continue;
      files.push(path.join(projectDir, entry));
    }
  }
  return files.sort();
}

/** Under the append lock, separate a torn tail from the next complete record. */
function appendRecords(file: string, records: string): void {
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  if (size) {
    const fd = fs.openSync(file, "r");
    try {
      const tail = Buffer.alloc(1);
      fs.readSync(fd, tail, 0, 1, size - 1);
      if (tail[0] !== 10) records = "\n" + records;
    } finally {
      fs.closeSync(fd);
    }
  }
  fs.appendFileSync(file, records);
}

export function appendFindingJournal(
  phrenPath: string,
  project: string,
  text: string,
  opts: { sessionId?: string; repo?: string; commit?: string; file?: string; source?: FindingProvenanceSource } = {}
): PhrenResult<string> {
  const place = projectPlace(phrenPath, { requested: project });
  if (place.ambiguity) {
    if (!warned.has(place.ambiguity)) {
      debugLog("Skipping automatic capture: " + place.ambiguity);
      warned.add(place.ambiguity);
    }
    return phrenErr(place.ambiguity, PhrenError.AMBIGUOUS_MATCH);
  }
  project = place.claim ? place.claim.name + "/" + project : place.project ?? project;
  if (!isValidProjectName(project) && !(project.includes("/") && storeAwareProjectPath(phrenPath, project))) return phrenErr(`Invalid project name: "${project}".`, PhrenError.INVALID_PROJECT_NAME);
  const filePath = journalFileFor(phrenPath, project, opts.sessionId);
  const entry: FindingJournalEntry = {
    at: new Date().toISOString(),
    project,
    text,
    ...(opts.source ? { source: opts.source } : {}),
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(opts.repo ? { repo: opts.repo } : {}),
    ...(opts.commit ? { commit: opts.commit } : {}),
    ...(opts.file ? { file: opts.file } : {}),
  };
  try {
    withFileLock(filePath, () => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      appendRecords(filePath, JSON.stringify(entry) + "\n");
    });
    return phrenOk(filePath);
  } catch (err: unknown) {
    return phrenErr(`Failed to append finding journal: ${errorMessage(err)}`, PhrenError.PERMISSION_DENIED);
  }
}

export function compactFindingJournals(phrenPath: string, project?: string): FindingJournalCompactResult {
  const result: FindingJournalCompactResult = {
    filesProcessed: 0,
    entriesProcessed: 0,
    added: 0,
    skipped: 0,
    failed: 0,
  };

  for (const found of listJournalFiles(phrenPath, project)) {
    const filePath = found.replace(CLAIM_SUFFIX, ".jsonl");
    const claimed = `${filePath}.${process.pid}.${crypto.randomUUID()}.claim`;
    try {
      // Finish any open append before taking the file. Release the journal
      // lock before writing findings or returning retries to the journal.
      withFileLock(filePath, () => fs.renameSync(found, claimed));
    } catch {
      continue;
    }

    result.filesProcessed += 1;
    const lines = fs.readFileSync(claimed, "utf8").split("\n").filter(Boolean);
    const retry: string[] = [];
    const invalid: string[] = [];
    let busy = false;
    for (const line of lines) {
      let entry: FindingJournalEntry | null;
      try { entry = JSON.parse(line) as FindingJournalEntry; } catch { entry = null; }
      if (!entry?.project || !entry.text) {
        invalid.push(line);
        result.failed += 1;
        continue;
      }
      // Another process holds the findings file: waiting out the lock once is enough.
      if (busy) { retry.push(line); continue; }
      result.entriesProcessed += 1;
      try {
        const write = addFindingToFile(phrenPath, entry.project, entry.text, {
          ...(entry.repo ? { repo: entry.repo } : {}),
          ...(entry.commit ? { commit: entry.commit } : {}),
          ...(entry.file ? { file: entry.file } : {}),
        }, {
          sessionId: entry.sessionId,
        });
        if (!write.ok) {
          result.failed += 1;
          // Text that may not be saved never will be; anything else can still work later.
          if (write.code !== PhrenError.VALIDATION_ERROR && write.code !== PhrenError.EMPTY_INPUT) retry.push(line);
        } else if (write.data.status === "skipped") result.skipped += 1;
        else result.added += 1;
      } catch (err: unknown) {
        debugLog(`finding journal: kept an entry of ${entry.project} for a later run: ${errorMessage(err)}`);
        result.failed += 1;
        retry.push(line);
        busy = err instanceof FileLockBusyError;
      }
    }
    // Entries go back to the journal before their claim goes; a claim that cannot be handed back is found again later.
    try {
      if (invalid.length || retry.length) withFileLock(filePath, () => {
        if (invalid.length) appendRecords(filePath + ".invalid", invalid.join("\n") + "\n");
        if (retry.length) appendRecords(filePath, retry.join("\n") + "\n");
      });
      fs.unlinkSync(claimed);
    } catch (err: unknown) {
      debugLog(`finding journal: left ${path.basename(claimed)} for a later run: ${errorMessage(err)}`);
    }
  }

  return result;
}

// ── Team store journal (append-only markdown, committed to git) ──────────────

const TEAM_JOURNAL_DIR = "journal";

/**
 * Append a finding to a team store's journal.
 * Each actor gets one file per day — no merge conflicts possible.
 * These are markdown files committed to git (not runtime JSONL).
 */
export function appendTeamJournal(
  storePath: string,
  project: string,
  finding: string,
  actor?: string,
  machine?: string,
  scope?: string,
): PhrenResult<string> {
  const resolvedActor = actor || getCurrentActor();
  const date = new Date().toISOString().slice(0, 10);
  const journalDir = path.join(storePath, project, TEAM_JOURNAL_DIR);
  const journalFile = `${date}-${resolvedActor}.md`;
  const journalPath = path.join(journalDir, journalFile);

  try {
    const record = trackStoreWrites(storePath, journalPath);
    fs.mkdirSync(journalDir, { recursive: true });
    const sourceComment = buildSourceComment({ source: "human", machine, actor: resolvedActor });
    const metadata = [`<!-- fid:${crypto.randomBytes(4).toString("hex")} -->`, `<!-- created: ${date} -->`, scope ? buildScopeComment(scope) : "", sourceComment];
    const entry = `- ${singleLineFinding(finding)} ${metadata.filter(Boolean).join(" ")}\n`;
    withFileLock(journalPath, () => {
      const header = fs.existsSync(journalPath) ? "" : `## ${date} (${resolvedActor})\n\n`;
      fs.appendFileSync(journalPath, header + entry);
    });
    record();
    return phrenOk(journalFile);
  } catch (err: unknown) {
    return phrenErr(`Team journal append failed: ${errorMessage(err)}`, PhrenError.PERMISSION_DENIED);
  }
}

/**
 * Read all team journal entries for a project, newest first.
 */
export function readTeamJournalEntries(
  storePath: string,
  project: string,
): Array<{ file: string; date: string; actor: string; entries: string[] }> {
  const journalDir = path.join(storePath, project, TEAM_JOURNAL_DIR);
  if (!fs.existsSync(journalDir)) return [];

  return fs.readdirSync(journalDir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .reverse()
    .map((file) => {
      const match = file.match(/^(\d{4}-\d{2}-\d{2})-(.+)\.md$/);
      const date = match?.[1] ?? "unknown";
      const actor = match?.[2] ?? "unknown";
      const content = fs.readFileSync(path.join(journalDir, file), "utf8");
      const entries = content.split("\n")
        .filter((line) => line.startsWith("- "))
        .map((line) => line.slice(2).trim());
      return { file, date, actor, entries };
    });
}

/** The journal's findings, newest file first, in the shape readFindings gives. */
export function readTeamJournalFindings(phrenPath: string, project: string): FindingItem[] {
  const journalDir = storeAwareProjectPath(phrenPath, project, TEAM_JOURNAL_DIR);
  if (!journalDir || !fs.existsSync(journalDir)) return [];
  return fs.readdirSync(journalDir).filter((file) => file.endsWith(".md")).sort().reverse()
    .flatMap((file) => parseFindingsContent(fs.readFileSync(path.join(journalDir, file), "utf8")).reverse())
    .map((item, index) => ({ ...item, id: `J${index + 1}` }));
}

/**
 * Materialize FINDINGS.md from team journal entries.
 * Groups by date, includes actor attribution.
 */
export function materializeTeamFindings(
  storePath: string,
  project: string,
): PhrenResult<{ entryCount: number }> {
  const journalEntries = readTeamJournalEntries(storePath, project);
  if (journalEntries.length === 0) {
    return phrenErr("No journal entries found", PhrenError.FILE_NOT_FOUND);
  }

  // Group by date, chronological order
  const byDate = new Map<string, Array<{ actor: string; entries: string[] }>>();
  for (const entry of [...journalEntries].reverse()) {
    if (!byDate.has(entry.date)) byDate.set(entry.date, []);
    byDate.get(entry.date)!.push({ actor: entry.actor, entries: entry.entries });
  }

  const lines: string[] = [`# ${project} findings\n`];
  let count = 0;
  for (const [date, actors] of byDate) {
    lines.push(`## ${date}`);
    for (const { actor, entries } of actors) {
      for (const entry of entries) {
        const hasSource = /<!--\s*source:.*?-->/.test(entry);
        const fallback = hasSource ? "" : ` ${buildSourceComment({ source: "human", actor })}`;
        lines.push(`- ${entry}${fallback}`);
        count++;
      }
    }
    lines.push("");
  }

  const findingsPath = path.join(storePath, project, FINDINGS_FILENAME);
  try {
    atomicWriteText(findingsPath, lines.join("\n"));
    return phrenOk({ entryCount: count });
  } catch (err: unknown) {
    return phrenErr(`Materialize failed: ${errorMessage(err)}`, PhrenError.PERMISSION_DENIED);
  }
}
