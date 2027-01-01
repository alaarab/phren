import { spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { makeTempDir, grantAdmin } from "../test-helpers.js";
import { appendFindingJournal, appendTeamJournal, compactFindingJournals } from "../finding/journal.js";

vi.mock("fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("fs")>();
  return { ...real, existsSync: vi.fn(real.existsSync), appendFileSync: vi.fn(real.appendFileSync) };
});

// The parent pauses inside a synchronous file operation. Let the competitor
// finish or report contention before the parent resumes and releases its lock.
function compete(root: string, action: "append" | "compact") {
  const journal = new URL("../finding/journal.ts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { appendTeamJournal, compactFindingJournals } from ${JSON.stringify(journal)};
    const [root, action] = process.argv.slice(1);
    const result = action === "append"
      ? appendTeamJournal(root, "demo", "Rotate backups weekly", "tester")
      : compactFindingJournals(root, "demo");
    console.log(JSON.stringify(result));
  `, root, action], {
    env: { ...process.env, PHREN_FILE_LOCK_MAX_WAIT_MS: "100", PHREN_FILE_LOCK_POLL_MS: "10" },
    encoding: "utf8",
    timeout: 15000,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(child.stderr);
  return JSON.parse(child.stdout.trim());
}

describe("finding journal", () => {
  let tmp: { path: string; cleanup: () => void };

  beforeEach(() => {
    tmp = makeTempDir("finding-journal-");
    grantAdmin(tmp.path);
    fs.mkdirSync(path.join(tmp.path, "demo"), { recursive: true });
    fs.writeFileSync(path.join(tmp.path, "demo", "summary.md"), "# demo\n");
  });

  afterEach(() => {
    vi.mocked(fs.existsSync).mockReset();
    vi.mocked(fs.appendFileSync).mockReset();
    tmp.cleanup();
  });

  it("serializes the first two writes to the same daily team journal", async () => {
    const real = await vi.importActual<typeof import("fs")>("fs");
    let second: ReturnType<typeof appendTeamJournal> | undefined;
    vi.mocked(fs.existsSync).mockImplementation((file) => {
      const exists = real.existsSync(file);
      if (!exists && String(file).endsWith("-tester.md")) second = compete(tmp.path, "append");
      return exists;
    });
    const first = appendTeamJournal(tmp.path, "demo", "Refresh staging certificates", "tester");
    if (!first.ok) throw new Error(first.error);
    if (!second) throw new Error("Second writer did not run");
    if (!second.ok) {
      expect(second.error).toContain("could not acquire lock");
      second = compete(tmp.path, "append");
    }
    expect(second).toMatchObject({ ok: true, data: first.data });
    const content = fs.readFileSync(path.join(tmp.path, "demo", "journal", first.data), "utf8");
    expect(content.match(/^## /gm)).toHaveLength(1);
    expect(content.match(/Refresh staging certificates/g)).toHaveLength(1);
    expect(content.match(/Rotate backups weekly/g)).toHaveLength(1);
  }, 35000);

  it("isolates a partial record from the next finding and retains it for recovery", () => {
    const opts = { sessionId: "partial" };
    const seed = appendFindingJournal(tmp.path, "demo", "Initial entry", opts);
    if (!seed.ok) throw new Error(seed.error);
    fs.writeFileSync(seed.data, '{"project":"demo"');
    expect(appendFindingJournal(tmp.path, "demo", "Rotate backups weekly", opts).ok).toBe(true);
    expect(compactFindingJournals(tmp.path, "demo").added).toBe(1);
    expect(compactFindingJournals(tmp.path, "demo").added).toBe(0);
    const findings = fs.readFileSync(path.join(tmp.path, "demo", "FINDINGS.md"), "utf8");
    expect(findings.match(/Rotate backups weekly/g)).toHaveLength(1);
    expect(fs.readFileSync(seed.data + ".invalid", "utf8")).toContain('{"project":"demo"');
  });

  it("defers a claim while another process has the journal open for append", () => {
    const opts = { sessionId: "shared" };
    const seed = appendFindingJournal(tmp.path, "demo", "Refresh staging certificates", opts);
    if (!seed.ok) throw new Error(seed.error);
    let during: ReturnType<typeof compactFindingJournals> | undefined;
    vi.mocked(fs.appendFileSync).mockImplementationOnce((file, data) => {
      expect(file).toBe(seed.data);
      const fd = fs.openSync(seed.data, "a");
      try {
        during = compete(tmp.path, "compact");
        fs.writeFileSync(fd, data);
      } finally {
        fs.closeSync(fd);
      }
    });
    const appended = appendFindingJournal(tmp.path, "demo", "Rotate backups weekly", opts);
    if (!appended.ok) throw new Error(appended.error);
    expect(during).toMatchObject({ filesProcessed: 0 });
    expect(compactFindingJournals(tmp.path, "demo")).toMatchObject({ entriesProcessed: 2, added: 2 });
    expect(compactFindingJournals(tmp.path, "demo").filesProcessed).toBe(0);
    const content = fs.readFileSync(path.join(tmp.path, "demo", "FINDINGS.md"), "utf8");
    expect(content.match(/Refresh staging certificates/g)).toHaveLength(1);
    expect(content.match(/Rotate backups weekly/g)).toHaveLength(1);
  }, 20000);

  it("appends accepted findings to per-session journal files", () => {
    const result = appendFindingJournal(tmp.path, "demo", "[pattern] Retry Redis connections after socket reset", {
      sessionId: "sess-123",
    });
    expect(result.ok).toBe(true);
    const journalPath = path.join(tmp.path, ".runtime", "finding-journal", "demo", "sess-123.jsonl");
    expect(fs.existsSync(journalPath)).toBe(true);
    expect(fs.readFileSync(journalPath, "utf8")).toContain("Retry Redis connections");
  });

  it("compacts journal entries into FINDINGS.md and clears claimed files", () => {
    appendFindingJournal(tmp.path, "demo", "[pattern] Retry Redis connections after socket reset", { sessionId: "sess-abc" });
    appendFindingJournal(tmp.path, "demo", "[decision] Use SQLite WAL mode for local concurrent reads", { sessionId: "sess-abc" });

    const compacted = compactFindingJournals(tmp.path, "demo");
    expect(compacted.filesProcessed).toBe(1);
    expect(compacted.entriesProcessed).toBe(2);
    expect(compacted.added).toBe(2);

    const findingsPath = path.join(tmp.path, "demo", "FINDINGS.md");
    expect(fs.existsSync(findingsPath)).toBe(true);
    const findings = fs.readFileSync(findingsPath, "utf8");
    expect(findings).toContain("Retry Redis connections");
    expect(findings).toContain("SQLite WAL mode");

    const journalDir = path.join(tmp.path, ".runtime", "finding-journal", "demo");
    expect(fs.readdirSync(journalDir).filter((name) => name.endsWith(".jsonl"))).toHaveLength(0);
  });

  it("counts duplicate journal entries as skipped during compaction", () => {
    appendFindingJournal(tmp.path, "demo", "[pattern] Retry Redis connections after socket reset", { sessionId: "sess-dup-a" });
    appendFindingJournal(tmp.path, "demo", "[pattern] Retry Redis connections after socket reset", { sessionId: "sess-dup-b" });

    const compacted = compactFindingJournals(tmp.path, "demo");
    expect(compacted.entriesProcessed).toBe(2);
    expect(compacted.added).toBe(1);
    expect(compacted.skipped).toBe(1);
  });

  it("keeps entries for a later run when the findings file stays locked or its project is missing", () => {
    vi.stubEnv("PHREN_FILE_LOCK_MAX_WAIT_MS", "50");
    try {
      appendFindingJournal(tmp.path, "demo", "[pattern] Retry Redis connections after socket reset", { sessionId: "sess-busy" });
      appendFindingJournal(tmp.path, "demo", "[decision] Use SQLite WAL mode for local concurrent reads", { sessionId: "sess-busy" });
      appendFindingJournal(tmp.path, "gone", "[decision] Ship the beta behind a flag", { sessionId: "sess-gone" });
      const lock = path.join(tmp.path, "demo", "FINDINGS.md.lock");
      fs.writeFileSync(lock, `${process.pid}\n${Date.now()}`);
      expect(compactFindingJournals(tmp.path).added).toBe(0);
      fs.unlinkSync(lock);
      fs.mkdirSync(path.join(tmp.path, "gone"));

      expect(compactFindingJournals(tmp.path)).toMatchObject({ added: 3, failed: 0 });
      expect(compactFindingJournals(tmp.path).filesProcessed).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("writes the entries a crashed compaction had claimed", () => {
    const appended = appendFindingJournal(tmp.path, "demo", "[pattern] Retry Redis connections after socket reset", { sessionId: "sess-crash" });
    if (!appended.ok) throw new Error(appended.error);
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    fs.renameSync(appended.data, `${appended.data}.${exited}.${randomUUID()}.claim`);
    expect(compactFindingJournals(tmp.path, "demo").added).toBe(1);
    expect(fs.readdirSync(path.dirname(appended.data))).toEqual([]);
  });
});
