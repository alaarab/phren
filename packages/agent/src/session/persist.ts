/**
 * JSONL persistence for the session event log.
 *
 * One line per event, appended as it happens — replaces the whole-file
 * snapshot rewrite (O(n) per turn, O(n^2) per session) for durability.
 * The v1 message snapshot is still written once at session end for
 * consumers that read it (see memory/session.ts).
 */
import * as fs from "fs";
import * as path from "path";
import { isDeepStrictEqual } from "node:util";
import { atomicWriteText } from "@phren/cli/paths";
import { sessionFileForId, sessionsDir } from "@phren/cli/session/utils";
import type { SessionResumeSnapshot } from "../memory/session.js";
import type { LlmMessage } from "../providers/types.js";
import {
  SessionLog,
  SessionLogError,
  forkSessionEvents,
  seedFromMessages,
  validateEvents,
  type SessionEvent,
  type SessionLogHeader,
  type SessionLogSink,
} from "./log.js";

export function eventLogPath(phrenPath: string, sessionId: string): string {
  return path.join(sessionsDir(phrenPath), `session-${sessionId}.events.jsonl`);
}

/**
 * A sink that appends each line to the session's .events.jsonl.
 * Failures are swallowed after a one-time warning: persistence must never
 * take down a running turn.
 */
export function fileSink(phrenPath: string, sessionId: string): SessionLogSink {
  const file = eventLogPath(phrenPath, sessionId);
  let failed = false;
  return (line) => {
    // The live log keeps advancing. Appending after a failed write would
    // leave a sequence gap, or join the next record to a partial line.
    if (failed) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, line + "\n", "utf8");
    } catch (err: unknown) {
      failed = true;
      process.stderr.write(
        `[session] event log write failed (${err instanceof Error ? err.message : String(err)}); continuing without persistence\n`,
      );
    }
  };
}

export interface LoadedSessionLog {
  header: SessionLogHeader;
  events: SessionEvent[];
  /** True when a truncated line or a sequence gap ended replay early. */
  repairedTail: boolean;
}

/**
 * Replay the contiguous prefix. Older writers could resume appending after
 * a failed write. Never apply events beyond the first missing record.
 */
export function loadEventLog(file: string): LoadedSessionLog {
  const raw = fs.readFileSync(file, "utf8");
  const lines = raw.split("\n").filter((l) => l.length > 0);
  if (lines.length === 0) throw new SessionLogError(`empty event log: ${file}`);

  let repairedTail = false;
  const parsed: unknown[] = [];
  for (let i = 0; i < lines.length; i++) {
    let record: SessionLogHeader | SessionEvent;
    try {
      record = JSON.parse(lines[i]);
    } catch {
      if (i === lines.length - 1) {
        repairedTail = true;
        process.stderr.write(`[session] dropped truncated final event line in ${path.basename(file)}\n`);
        break;
      }
      throw new SessionLogError(`malformed event log line ${i + 1} in ${file}`);
    }
    if (i > 0 && record && "seq" in record && Number.isSafeInteger(record.seq) && record.seq > i - 1) {
      repairedTail = true;
      process.stderr.write(`[session] stopped at missing event ${i - 1} in ${path.basename(file)}\n`);
      break;
    }
    parsed.push(record);
  }

  const header = parsed[0] as SessionLogHeader;
  if (!header || header.type !== "header" || typeof header.sessionId !== "string") {
    throw new SessionLogError(`event log missing header line: ${file}`);
  }
  const events = parsed.slice(1) as SessionEvent[];
  validateEvents(events);
  return { header, events, repairedTail };
}

/** A stopped writer can leave a clean EOF as well as a visible sequence gap.
 * Only the same session's newer snapshot can supply the missing suffix. */
function snapshotSuffix(root: string, file: string, log: SessionLog): LlmMessage[] | undefined {
  try {
    const { sessionId, project } = log.header;
    const snapshotFile = sessionFileForId(root, sessionId, "-messages");
    const modified = Math.trunc(fs.statSync(file).mtimeMs);
    if (fs.statSync(snapshotFile).mtimeMs < modified) return;
    const snapshot: SessionResumeSnapshot = JSON.parse(fs.readFileSync(snapshotFile, "utf8"));
    if (snapshot.sessionId !== sessionId || snapshot.project !== project || !(Date.parse(snapshot.savedAt) >= modified)) return;
    const prefix = log.getMessages();
    if (!Array.isArray(snapshot.messages) || snapshot.messages.length <= prefix.length ||
        !isDeepStrictEqual(snapshot.messages.slice(0, prefix.length), prefix)) return;
    const suffix = snapshot.messages.slice(prefix.length);
    for (const { role, content } of suffix) {
      if (role !== "user" && role !== "assistant") return;
      if (typeof content !== "string" && (!Array.isArray(content) || content.some(b => typeof b?.type !== "string"))) return;
    }
    return suffix as LlmMessage[];
  } catch {
    // No usable snapshot. The validated prefix is still resumable.
  }
}

/** Only intact logs can be appended to. Resume forks recovered history. */
export function restoreSessionLog(phrenPath: string, file: string): SessionLog {
  const { header, events, repairedTail } = loadEventLog(file);
  const log = SessionLog.restore(header, events, repairedTail ? undefined : fileSink(phrenPath, header.sessionId));
  const suffix = snapshotSuffix(phrenPath, file, log);
  if (!suffix) return log;
  const recovered = SessionLog.restore(header, events);
  seedFromMessages(recovered, suffix);
  return recovered;
}

/**
 * Fork a parent log into a new persisted session: the child file starts with
 * the parent's full event history as its seed and appends from there.
 */
export function persistFork(phrenPath: string, parent: SessionLog, childSessionId: string, deferUntilAppend = false, location?: { cwd: string; project?: string }): SessionLog {
  const { header, events } = forkSessionEvents(parent, parent.length - 1, childSessionId);
  if (location) {
    header.cwd = location.cwd;
    header.project = location.project;
  }
  // Seeding must succeed before the child can accept any new events.
  const writeSeed = (firstLine = "") => {
    const seed = [header, ...events].map(record => JSON.stringify(record)).join("\n") + "\n";
    atomicWriteText(eventLogPath(phrenPath, childSessionId), seed + firstLine, { mode: 0o600 });
  };
  const append = fileSink(phrenPath, childSessionId);
  if (!deferUntilAppend) {
    writeSeed();
    return SessionLog.restore(header, events, append);
  }
  // An idle input stream must not displace the latest conversation.
  return SessionLog.restore(header, events, line => {
    if (!deferUntilAppend) return append(line);
    writeSeed(line + "\n");
    deferUntilAppend = false;
  });
}

export interface SessionListing {
  sessionId: string;
  file: string;
  mtimeMs: number;
  project?: string;
  cwd?: string;
  /** Model-visible message count after replaying the log. */
  messages: number;
  /** First user prompt, trimmed to one line. */
  title: string;
}

/** Check scope without loading the conversation. Headers occupy one JSONL line. */
function readHeader(file: string, buffer: Buffer): SessionLogHeader {
  const fd = fs.openSync(file, "r");
  try {
    for (let offset = 0; offset < buffer.length;) {
      const size = fs.readSync(fd, buffer, offset, Math.min(1024, buffer.length - offset), offset);
      if (!size) break;
      const end = buffer.subarray(offset, offset + size).indexOf(10);
      if (end >= 0) return JSON.parse(buffer.toString("utf8", 0, offset + end));
      offset += size;
    }
    throw new SessionLogError("Missing or oversized session header");
  } finally {
    fs.closeSync(fd);
  }
}

export function resumeScope(project?: string | null) {
  return project ? { project } : { cwd: process.cwd() };
}

/** Recent sessions, newest first; unreadable logs are skipped. */
export function listEventLogs(phrenPath: string, opts: { project?: string; cwd?: string; limit?: number } = {}): SessionListing[] {
  const dir = sessionsDir(phrenPath);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith(".events.jsonl"));
  } catch {
    return [];
  }
  const stats = entries
    .map((entry) => {
      const file = path.join(dir, entry);
      try {
        return { file, mtimeMs: fs.statSync(file).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((e): e is { file: string; mtimeMs: number } => e !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out: SessionListing[] = [];
  const buffer = opts.project || opts.cwd ? Buffer.allocUnsafe(64 * 1024) : undefined;
  const inScope = (header: SessionLogHeader) =>
    (!opts.project || header.project === opts.project) && (!opts.cwd || header.cwd === opts.cwd);
  for (const { file, mtimeMs } of stats) {
    if (out.length >= (opts.limit ?? 20)) break;
    try {
      if (buffer && !inScope(readHeader(file, buffer))) continue;
      const { header, events } = loadEventLog(file);
      if (!inScope(header)) continue;
      const log = SessionLog.restore(header, events, () => {});
      const msgs = log.getMessages();
      if (msgs.length === 0) continue;
      const first = msgs.find((m) => m.role === "user" && typeof m.content === "string");
      const title = typeof first?.content === "string" ? first.content.replace(/\s+/g, " ").trim().slice(0, 80) : "";
      out.push({
        sessionId: header.sessionId,
        file,
        mtimeMs,
        ...(header.project ? { project: header.project } : {}),
        ...(header.cwd ? { cwd: header.cwd } : {}),
        messages: msgs.length,
        title,
      });
    } catch {
      // corrupt logs are not listed
    }
  }
  return out;
}

/**
 * The event log whose session id starts with `idPrefix`.
 * Throws when the prefix matches no session or more than one.
 */
export function findEventLogById(phrenPath: string, idPrefix: string): string {
  const dir = sessionsDir(phrenPath);
  const prefix = idPrefix.replace(/^session-/, "");
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.startsWith(`session-${prefix}`) && f.endsWith(".events.jsonl"));
  } catch {
    // no sessions directory
  }
  if (entries.length === 0) throw new SessionLogError(`no session matches "${idPrefix}"`);
  if (entries.length > 1) {
    const ids = entries.slice(0, 5).map((f) => f.slice("session-".length, -".events.jsonl".length));
    throw new SessionLogError(`"${idPrefix}" matches ${entries.length} sessions (${ids.join(", ")}${entries.length > 5 ? ", …" : ""}); give more of the id`);
  }
  return path.join(dir, entries[0]);
}

/**
 * Newest event log for resume, optionally filtered by project or by the
 * directory it ran in (sessions kept without a store have no project).
 * @returns the file path, or null when none exist.
 */
export function findLatestEventLog(phrenPath: string, project?: string, cwd?: string): string | null {
  return listEventLogs(phrenPath, { project, cwd, limit: 1 })[0]?.file ?? null;
}
