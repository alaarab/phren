import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OwnerInbox } from "../bridge/owner-inbox.js";
import { storeSyncInboxSources } from "../bridge/owner-inbox-sources.js";
import { pullAtSessionStart, recoverPushConflict } from "../cli/session-git.js";
import { addNote, listNotes } from "../data/notes.js";
import { tryFileLock } from "../governance/locks.js";
import { runtimeFile } from "../phren-paths.js";
import { makeTempDir, writeFile } from "../test-helpers.js";
import { conflictStrategy, resolveStoreConflicts } from "./conflict-resolve.js";
import { runPollGit } from "./pull.js";
import { mergeStoreUpstream } from "./store-merge.js";
import { storeSyncState, syncStore } from "./store-sync.js";

// Real Git: each test runs dozens of git processes, which take 10-25x longer
// on the Windows runners than on Linux (as store-sync.test.ts sizes it).
vi.setConfig({ testTimeout: process.platform === "win32" ? 60_000 : 15_000 });

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
  }).trim();
}

const read = (repo: string, rel: string) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/g, "\n");
const task = (bid: string, text: string, done = false) =>
  `- [${done ? "x" : " "}] ${text} <!-- bid:${bid} rank:3 created:2026-09-20T10:00:00.000Z scope:shared -->`;
const tasks = (queue: string[], done: string[] = []) =>
  ["# demo tasks", "", "## Active", "", "## Queue", "", ...queue, "", "## Done", "", ...done, ""].join("\n");
const topic = (now: string, bullets: string[]) =>
  ["# demo - sync", "", `<!-- phren:now:start at=${now} hash=abc123abc123 -->`, "## Now", "", `Summary as of ${now}.`, "<!-- phren:now:end -->", "",
    "## 2026-09-20", "", ...bullets, ""].join("\n");
const summary = (knows: string) =>
  ["# demo", "", "A sample project.", "", `<!-- phren:knows:start at=${knows} -->`, "## What phren knows", "", `- ${knows}`, "<!-- phren:knows:end -->", ""].join("\n");

const A = task("a1a1a1a1", "Ship the release notes");
const B = task("b2b2b2b2", "Fix the flaky sync test");
const C = task("c3c3c3c3", "Rename the settings screen");

/** A bare remote, a phone-side writer clone and the local store clone that syncs. */
function fixture(files: Record<string, string>) {
  const dir = makeTempDir("phren-conflict-");
  cleanups.push(dir.cleanup);
  const remote = path.join(dir.path, "remote.git");
  const writer = path.join(dir.path, "writer");
  const local = path.join(dir.path, "local");
  git(dir.path, "init", "--bare", "--initial-branch=main", remote);
  git(dir.path, "clone", remote, writer);
  for (const [rel, text] of Object.entries({ ".gitignore": ".runtime/\n.sessions/\n", ...files })) writeFile(path.join(writer, rel), text);
  for (const repo of [writer]) { git(repo, "config", "user.email", "sync@example.com"); git(repo, "config", "user.name", "Sync test"); }
  git(writer, "add", ".");
  git(writer, "commit", "-m", "initial");
  git(writer, "push", "-u", "origin", "main");
  git(dir.path, "clone", remote, local);
  git(local, "config", "user.email", "sync@example.com");
  git(local, "config", "user.name", "Sync test");
  const commit = (repo: string, changes: Record<string, string>, message: string) => {
    for (const [rel, text] of Object.entries(changes)) writeFile(path.join(repo, rel), text);
    git(repo, "add", ".");
    git(repo, "commit", "-m", message);
  };
  return { local, writer, commit };
}

describe("conflictStrategy", () => {
  it("classifies the store files sync can resolve", () => {
    expect(conflictStrategy("demo/FINDINGS.md")).toBe("findings");
    expect(conflictStrategy("demo/reference/topics/sync.md")).toBe("topic");
    expect(conflictStrategy("demo/summary.md")).toBe("summary");
    expect(conflictStrategy("demo/review.md")).toBe("union");
    expect(conflictStrategy("demo/notes/2026-09-24.md")).toBe("notes");
    expect(conflictStrategy("demo/journal/2026-09-24-sam.md")).toBe("union");
    // Unknown hand-written Markdown unions both sides rather than aborting.
    expect(conflictStrategy("dreamcourse/lead-state.md")).toBe("union");
    expect(conflictStrategy("demo/CLAUDE.md")).toBe("union");
    expect(conflictStrategy("demo/settings.yaml")).toBeNull();
  });
});

describe("store sync conflict resolution with two clones and a bare remote", () => {
  it("keeps both conflicting appends and a third note attempted before resolution", async () => {
    const date = "2026-09-24";
    const file = `demo/notes/${date}.md`;
    const { local, writer, commit } = fixture({ [file]: `# demo Notes — ${date}\n` });
    for (const [repo, text] of [[local, "Local note"], [writer, "Remote note"]]) {
      expect(addNote(repo, "demo", text, { date }).ok).toBe(true);
      commit(repo, {}, text);
    }
    git(writer, "push");
    vi.stubEnv("PHREN_FILE_LOCK_MAX_WAIT_MS", "1");
    vi.stubEnv("PHREN_FILE_LOCK_POLL_MS", "1");
    const append = () => addNote(local, "demo", "Third note", { date });
    let attempt: ReturnType<typeof append> | undefined;
    const result = await mergeStoreUpstream(local, {
      git: async (cwd, args) => {
        const step = await runPollGit(cwd, args);
        // Git has written the conflict, but the resolver has not run yet.
        if (args.includes("merge") && args.includes("--no-edit") && !step.ok) attempt = append();
        return step;
      },
    });
    expect(attempt).toBeDefined();
    expect(result.status, result.detail).toBe("updated");
    if (!attempt?.ok) expect(append().ok).toBe(true);
    const notes = listNotes(local, "demo", { date });
    expect(notes.ok && notes.data.map((note) => note.text).sort()).toEqual(["Local note", "Remote note", "Third note"]);
  });

  it("defers a fast-forward while a writer owns the incoming file", async () => {
    const file = "demo/notes/2026-09-24.md";
    const { local, writer, commit } = fixture({ [file]: "base\n" });
    commit(writer, { [file]: "incoming\n", "demo/first.md": "first\n" }, "remote");
    git(writer, "push");
    const release = tryFileLock(path.join(local, file))!;
    try {
      const result = await mergeStoreUpstream(local, { git: runPollGit, commitLocalWrites: false });
      expect(result.status, result.detail).toBe("busy");
      expect(read(local, file)).toBe("base\n");
      expect(fs.existsSync(path.join(local, "demo/first.md.lock"))).toBe(false);
      expect(fs.existsSync(path.join(local, file + ".lock"))).toBe(true);
    } finally { release(); }
    expect((await mergeStoreUpstream(local, { git: runPollGit, commitLocalWrites: false })).status).toBe("updated");
    expect(read(local, file)).toBe("incoming\n");
  });

  it("removes the folder of a project deleted on the other computer, keeping one with local files", async () => {
    const { local, writer } = fixture({ "gone/reference/topics/a.md": "a\n", "kept/summary.md": "b\n", "demo/summary.md": "c\n" });
    git(writer, "rm", "-r", "gone", "kept");
    git(writer, "commit", "-m", "delete");
    git(writer, "push");
    writeFile(path.join(local, "kept", "draft.txt"), "mine\n");
    const result = await mergeStoreUpstream(local, { git: runPollGit, commitLocalWrites: false });
    expect(result.status, result.detail).toBe("updated");
    expect(fs.existsSync(path.join(local, "gone"))).toBe(false);
    expect(read(local, "kept/draft.txt")).toBe("mine\n");
  });

  it("holds the note lock through abort when another conflict cannot be resolved", async () => {
    const file = "demo/notes/2026-09-24.md";
    const changes = (text: string) => ({ [file]: text + "\n", "demo/settings.yaml": text + "\n" });
    const { local, writer, commit } = fixture(changes("base"));
    commit(local, changes("local"), "local");
    commit(writer, changes("remote"), "remote");
    git(writer, "push");
    let locked = false;
    const result = await mergeStoreUpstream(local, {
      git: async (cwd, args) => {
        if (args.includes("--abort")) locked = fs.existsSync(path.join(local, file + ".lock"));
        return runPollGit(cwd, args);
      },
    });
    expect(result.status).toBe("conflict");
    expect(locked).toBe(true);
    expect(read(local, file)).toBe("local\n");
    expect(fs.existsSync(path.join(local, file + ".lock"))).toBe(false);
  });

  it("leaves all stages intact when the incoming truth blob cannot be read", () => {
    const file = "demo/truths.md";
    const base = "# demo Truths\n\n## Truths\n\n- Keep backups _(added 2026-09-20)_\n";
    const { local, writer, commit } = fixture({ [file]: base });
    commit(local, { [file]: base + "- Test restores _(added 2026-09-24)_\n" }, "local");
    commit(writer, { [file]: base + "- Check logs _(added 2026-09-24)_\n" }, "remote");
    git(writer, "push");
    git(local, "fetch");
    expect(() => git(local, "merge", "--no-edit", "origin/main")).toThrow();
    // Keep the stage-three entry but point it at a missing blob. Like a timeout,
    // this makes git show fail even though the incoming side exists.
    const missing = git(local, "rev-parse", `:3:${file}`).replace(/./g, "1");
    execFileSync("git", ["update-index", "--index-info"], {
      cwd: local, input: `100644 ${missing} 3\t${file}\n`, timeout: 10_000,
    });
    const stages = git(local, "ls-files", "-u");
    expect(stages.split("\n")).toHaveLength(3);
    expect(stages).toContain(`${missing} 3\t${file}`);
    expect(() => git(local, "show", `:3:${file}`)).toThrow();
    const before = read(local, file);
    expect(resolveStoreConflicts(local)).toEqual({ resolved: [], unresolved: [file] });
    expect(git(local, "ls-files", "-u")).toBe(stages);
    expect(read(local, file)).toBe(before);
  });

  it("keeps the later dream markers and takes incoming retired tasks, including deletion", async () => {
    const marker = (day: number, runId: string) => {
      const date = `2026-11-${day}`;
      const at = `${date}T02:00:00.000Z`;
      return JSON.stringify({ runId, trigger: "scheduled", mode: "apply", status: "empty",
        startedAt: `${date}T01:59:00.000Z`, finishedAt: at, to: `${date}T01:50:00.000Z`, at }, null, 2) + "\n";
    };
    const localMarker = "demo/dreams/last-run.json";
    const remoteMarker = "other/dreams/last-run.json";
    const { local, writer, commit } = fixture({
      [localMarker]: marker(25, "base"),
      [remoteMarker]: marker(25, "base"),
      "demo/tasks.md": tasks([A]),
      "global/tasks.md": tasks([A]),
    });
    commit(local, {
      [localMarker]: marker(28, "local"),
      [remoteMarker]: marker(26, "local"),
      "demo/tasks.md": tasks([B]),
      "global/tasks.md": tasks([B]),
      "demo/local.md": "local change\n",
    }, "local scheduled runs and legacy tasks");
    git(writer, "rm", "global/tasks.md");
    commit(writer, {
      [localMarker]: marker(26, "remote"),
      [remoteMarker]: marker(28, "remote"),
      "demo/tasks.md": tasks([C]),
      "demo/remote.md": "remote change\n",
    }, "remote scheduled runs and legacy tasks");
    git(writer, "push");

    const result = await pullAtSessionStart(local);

    expect(result.ok, result.error).toBe(true);
    expect(read(local, localMarker)).toBe(marker(28, "local"));
    expect(read(local, remoteMarker)).toBe(marker(28, "remote"));
    expect(read(local, "demo/tasks.md")).toBe(tasks([C]));
    expect(fs.existsSync(path.join(local, "global/tasks.md"))).toBe(false);
    expect(read(local, "demo/remote.md")).toBe("remote change\n");
    expect((await recoverPushConflict(local)).ok).toBe(true);
    git(writer, "pull", "--ff-only");
    expect(read(writer, "demo/local.md")).toBe("local change\n");
    const log = fs.readFileSync(runtimeFile(local, "background-sync.log"), "utf8");
    expect(log.match(/demo\/tasks\.md/g)).toHaveLength(1);
  });

  it("takes the incoming generated blocks", async () => {
    const { local, writer, commit } = fixture({
      "demo/reference/topics/sync.md": topic("2026-09-20T00:00:00Z", ["- Base bullet"]),
      "demo/summary.md": summary("2026-09-20"),
    });
    // Local: completes B, adds D, edits A, removes nothing; regenerates both blocks and adds a topic bullet.
    commit(local, {
      "demo/reference/topics/sync.md": topic("2026-09-21T00:00:00Z", ["- Base bullet", "- Local bullet"]),
      "demo/summary.md": summary("2026-09-21 local"),
    }, "local work");
    // Remote: edits A and B, removes C, adds E; regenerates both blocks.
    commit(writer, {
      "demo/reference/topics/sync.md": topic("2026-09-22T00:00:00Z", ["- Base bullet"]),
      "demo/summary.md": summary("2026-09-22 remote"),
    }, "remote work");
    git(writer, "push");

    const result = await pullAtSessionStart(local);

    expect(result.ok).toBe(true);
    expect(result.output).toContain("resolved conflicts in");
    expect(read(local, "demo/reference/topics/sync.md")).toBe(topic("2026-09-22T00:00:00Z", ["- Base bullet", "- Local bullet"]));
    expect(read(local, "demo/summary.md")).toBe(summary("2026-09-22 remote"));
    expect(git(local, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
    expect(git(local, "status", "--porcelain")).toBe("");
    expect(fs.existsSync(path.join(local, ".git", "MERGE_HEAD"))).toBe(false);

    // The background sync's push-conflict recovery path uses the same merge and can now push.
    const recovered = await recoverPushConflict(local);
    expect(recovered.ok).toBe(true);
    git(writer, "pull");
  });

  // The MacBook store diverged this way: both machines appended notes, review
  // items and topic bullets at the same spot and edited the summary's prose.
  it.each(["demo/summary.md", "demo/reference/obsidian/summary.md"])("keeps independent prose in %s", async file => {
    const base = "Original paragraph.\n\nUnchanged paragraph.\n";
    const { local, writer, commit } = fixture({ [file]: base });
    commit(local, { [file]: base.replace("Original", "Local") + "\nLocal addition.\n" }, "local");
    commit(writer, { [file]: base.replace("Original", "Remote") }, "remote");
    git(writer, "push");
    expect((await pullAtSessionStart(local)).ok).toBe(true);
    const merged = read(local, file);
    expect(merged).toContain("Local addition.");
    expect(merged).toContain("Remote paragraph.");
    if (file.includes("obsidian")) expect(merged).toContain("Local paragraph.");
  });

  it("keeps independent edits beside conflicting generated summary prose", async () => {
    const file = "demo/summary.md";
    const base = summary("2026-09-20").replace("A sample project.", "Original.\n\nUnchanged.");
    const { local, writer, commit } = fixture({ [file]: base });
    commit(local, { [file]: base.replace("Original.", "Local.").replace("Unchanged.", "Unchanged.\n\nLocal addition.") }, "local");
    commit(writer, { [file]: base.replace("Original.", "Remote.") }, "remote");
    git(writer, "push");
    expect((await pullAtSessionStart(local)).ok).toBe(true);
    expect(read(local, file)).toBe(base.replace("Original.", "Remote.").replace("Unchanged.", "Unchanged.\n\nLocal addition."));
  });

  it("unions notes, review items and topic bullets and takes the incoming summary", async () => {
    const note = (id: string, text: string) => [`## ${id} <!-- nid:${id} -->`, "", text, ""];
    const review = (items: string[]) => ["# demo Review Queue", "", "## Review", "", ...items, ""].join("\n");
    const prose = (line: string) => summary("2026-09-20").replace("A sample project.", line);
    const { local, writer, commit } = fixture({
      "demo/notes/2026-09-24.md": ["# demo Notes", "", ...note("0001", "Base note")].join("\n"),
      "demo/review.md": review(["- Base item"]),
      "demo/reference/topics/sync.md": topic("2026-09-20T00:00:00Z", ["- Base bullet"]),
      "demo/summary.md": summary("2026-09-20"),
    });
    commit(local, {
      "demo/notes/2026-09-24.md": ["# demo Notes", "", ...note("0001", "Base note"), ...note("0002", "Local note")].join("\n"),
      "demo/review.md": review(["- Base item", "- Local item"]),
      "demo/reference/topics/sync.md": topic("2026-09-21T00:00:00Z", ["- Base bullet", "- Local bullet"]),
      "demo/summary.md": prose("Local prose."),
    }, "local work");
    commit(writer, {
      "demo/notes/2026-09-24.md": ["# demo Notes", "", ...note("0001", "Base note"), ...note("0003", "Remote note")].join("\n"),
      "demo/review.md": review(["- Base item", "- Remote item"]),
      "demo/reference/topics/sync.md": topic("2026-09-22T00:00:00Z", ["- Base bullet", "- Remote bullet"]),
      "demo/summary.md": prose("Remote prose."),
    }, "remote work");
    git(writer, "push");

    const result = await pullAtSessionStart(local);

    expect(result.ok).toBe(true);
    const notes = read(local, "demo/notes/2026-09-24.md");
    for (const text of ["Base note", "Local note", "Remote note"]) expect(notes).toContain(text);
    expect(notes).not.toMatch(/^(<<<<<<<|=======|>>>>>>>)/m);
    expect(read(local, "demo/review.md")).toBe(review(["- Base item", "- Local item", "- Remote item"]));
    expect(read(local, "demo/reference/topics/sync.md")).toBe(topic("2026-09-22T00:00:00Z", ["- Base bullet", "- Local bullet", "- Remote bullet"]));
    expect(read(local, "demo/summary.md")).toBe(prose("Remote prose."));
    expect(git(local, "status", "--porcelain")).toBe("");
    expect((await recoverPushConflict(local)).ok).toBe(true);
  });

  it("keeps a finding removed on one side removed instead of resurrecting it", async () => {
    const findings = (bullets: string[]) => ["# demo Findings", "", "## 2026-09-20", "", ...bullets, ""].join("\n");
    const { local, writer, commit } = fixture({ "demo/FINDINGS.md": findings(["- [pattern] Keep this one", "- [pitfall] Archived on the laptop"]) });
    // Local archives the second finding and records a new one in its place.
    commit(local, { "demo/FINDINGS.md": findings(["- [pattern] Keep this one", "- [bug] Local finding"]) }, "local");
    commit(writer, { "demo/FINDINGS.md": findings(["- [pattern] Keep this one", "- [pitfall] Archived on the laptop", "- [bug] Remote finding"]) }, "remote");
    git(writer, "push");

    const result = await pullAtSessionStart(local);

    expect(result.ok).toBe(true);
    const merged = read(local, "demo/FINDINGS.md");
    for (const text of ["Keep this one", "Local finding", "Remote finding"]) expect(merged).toContain(text);
    expect(merged).not.toContain("Archived on the laptop");
  });

  it("keeps independent pins without reviving an unpinned multiline truth", async () => {
    const file = "demo/truths.md";
    const deletedFile = "other/truths.md";
    const old = "- Use the legacy runner\n  Keep its cache warm _(added 2026-09-20)_";
    const kept = "- Require green builds _(added 2026-09-20)_";
    const pinnedHere = "- Keep staging isolated _(added 2026-09-24)_";
    const pinnedThere = "- Record logs in UTC _(added 2026-09-24)_";
    const truths = (...entries: string[]) => ["# demo Truths", "", "## Truths", "", ...entries, ""].join("\n");
    const { local, writer, commit } = fixture({ [file]: truths(old, kept), [deletedFile]: truths(kept) });
    git(local, "rm", deletedFile);
    commit(local, { [file]: truths(pinnedHere, kept) }, "unpin legacy runner and pin staging");
    commit(writer, { [file]: truths(pinnedThere, old, kept), [deletedFile]: truths(pinnedThere, kept) }, "pin UTC logging");
    git(writer, "push");

    const result = await pullAtSessionStart(local);

    expect(result.ok, result.error).toBe(true);
    expect(result.output).toContain("resolved conflicts in");
    const merged = read(local, file);
    expect(merged.split("\n").filter((line) => line.startsWith("- ")).sort())
      .toEqual([kept, pinnedHere, pinnedThere].sort());
    expect(merged).not.toContain("Keep its cache warm");
    expect(read(local, deletedFile)).toBe(truths(pinnedThere));
  });

  it("merges notes by note id, so an edited note does not keep its old body too", async () => {
    const note = (id: string, text: string) => [`## 10:00 <!-- nid:${id} -->`, "", text];
    const notes = (...entries: string[][]) => ["# demo Notes — 2026-09-24", "", ...entries.map((e) => e.join("\n")).join("\n\n").split("\n"), ""].join("\n");
    const { local, writer, commit } = fixture({ "demo/notes/2026-09-24.md": notes(note("aaaa0001", "Kept note"), note("aaaa0002", "Base body")) });
    commit(local, { "demo/notes/2026-09-24.md": notes(note("aaaa0001", "Kept note"), note("aaaa0002", "Edited body")) }, "local edit");
    commit(writer, { "demo/notes/2026-09-24.md": notes(note("aaaa0001", "Kept note"), note("aaaa0002", "Base body"), note("aaaa0003", "Remote note")) }, "remote add");
    git(writer, "push");

    const result = await pullAtSessionStart(local);

    expect(result.ok).toBe(true);
    expect(read(local, "demo/notes/2026-09-24.md")).toBe(notes(note("aaaa0001", "Kept note"), note("aaaa0002", "Edited body"), note("aaaa0003", "Remote note")));
  });

  it("reads note boundaries with the notes writer's grammar, not every nid heading", async () => {
    const note = (id: string, text: string) => [`## 10:00 <!-- nid:${id} -->`, "", text];
    const notes = (...entries: string[][]) => ["# demo Notes — 2026-09-24", "", ...entries.map((e) => e.join("\n")).join("\n\n").split("\n"), ""].join("\n");
    const withExample = (example: string) => note("aaaa0001", `Body of A\n\n## Example <!-- nid:bbbb0002 -->\n\n${example}`);
    const { local, writer, commit } = fixture({ "demo/notes/2026-09-24.md": notes(withExample("example text"), note("cccc0003", "Note C")) });
    commit(local, { "demo/notes/2026-09-24.md": notes(note("cccc0003", "Note C")) }, "local removes A");
    commit(writer, { "demo/notes/2026-09-24.md": notes(withExample("example text v2"), note("cccc0003", "Note C")) }, "remote edits A");
    git(writer, "push");

    const result = await pullAtSessionStart(local);

    expect(result.ok).toBe(true);
    // Removed on one side, edited on the other: the whole edited note A is kept, heading and all.
    expect(read(local, "demo/notes/2026-09-24.md")).toBe(notes(note("cccc0003", "Note C"), withExample("example text v2")));
  });

  it.each([false, true])("keeps only genuine note edits after a daily file deletion and CRLF conversion (edit: %s)", async (edit) => {
    const file = "demo/notes/2026-09-24.md";
    const header = "# demo Notes — 2026-09-24\n\n";
    const a = "## 10:00 <!-- nid:aaaa0001 -->\n\nNote A\n";
    const b = "## 11:00 <!-- nid:bbbb0002 -->\n\nNote B\n";
    const { local, writer, commit } = fixture({ ".gitattributes": "*.md -text\n", [file]: header + a + "\n" + b });
    for (const repo of [local, writer]) git(repo, "config", "core.autocrlf", "false");
    git(local, "rm", "--quiet", file);
    git(local, "commit", "-m", "remove daily file");
    const updated = edit ? b.replace("Note B", "Edited B") : b;
    commit(writer, { [file]: (header + a + "\n" + updated).replace(/\n/g, "\r\n") }, "convert to CRLF");
    git(writer, "push");
    expect((await pullAtSessionStart(local)).ok).toBe(true);
    if (edit) expect(read(local, file)).toBe(header + updated);
    else expect(fs.existsSync(path.join(local, file))).toBe(false);
  });

  it("merges a notes file one side deleted against the base instead of taking the other side whole", async () => {
    const note = (id: string, text: string) => [`## 10:00 <!-- nid:${id} -->`, "", text];
    const notes = (...entries: string[][]) => ["# demo Notes — 2026-09-24", "", ...entries.map((e) => e.join("\n")).join("\n\n").split("\n"), ""].join("\n");
    const { local, writer, commit } = fixture({ "demo/notes/2026-09-24.md": notes(note("aaaa0001", "Note A")) });
    // Local removed its last note, which deletes the daily file.
    git(local, "rm", "--quiet", "demo/notes/2026-09-24.md");
    git(local, "commit", "-m", "local removes A");
    commit(writer, { "demo/notes/2026-09-24.md": notes(note("aaaa0001", "Note A"), note("bbbb0002", "Note B")) }, "remote adds B");
    git(writer, "push");

    const result = await pullAtSessionStart(local);

    expect(result.ok).toBe(true);
    expect(read(local, "demo/notes/2026-09-24.md")).toBe(notes(note("bbbb0002", "Note B")));
  });

  it("heals a topic whose block an earlier union merge left with two start lines", async () => {
    const doubled = (now: string, bullets: string[]) => topic(now, bullets)
      .replace(`<!-- phren:now:start at=${now}`, `<!-- phren:now:start at=2026-09-01T00:00:00Z hash=abc123abc123 -->\n<!-- phren:now:start at=${now}`);
    const { local, writer, commit } = fixture({ "demo/reference/topics/sync.md": doubled("2026-09-20T00:00:00Z", ["- Base bullet"]) });
    commit(local, { "demo/reference/topics/sync.md": doubled("2026-09-21T00:00:00Z", ["- Base bullet", "- Local bullet"]) }, "local work");
    commit(writer, { "demo/reference/topics/sync.md": topic("2026-09-22T00:00:00Z", ["- Base bullet", "- Remote bullet"]) }, "remote work");
    git(writer, "push");

    const result = await pullAtSessionStart(local);

    expect(result.ok).toBe(true);
    const merged = read(local, "demo/reference/topics/sync.md");
    expect(merged.match(/phren:now:start/g)).toHaveLength(1);
    for (const bullet of ["- Base bullet", "- Local bullet", "- Remote bullet"]) expect(merged).toContain(bullet);
  });

  it("reports a blocked merge once in the inbox and retries when the upstream conflict is resolved", async () => {
    const { local, writer, commit } = fixture({ "demo/settings.yaml": "base\n" });
    const inbox = new OwnerInbox(async () => storeSyncInboxSources(local), runtimeFile(local, "owner-inbox.json"));
    commit(local, { "demo/settings.yaml": "local\n" }, "local");
    commit(writer, { "demo/settings.yaml": "remote\n", "demo/remote.md": "unrelated remote change\n" }, "remote");
    const localHead = git(local, "rev-parse", "HEAD");
    git(writer, "push");

    const result = await pullAtSessionStart(local);

    expect(result.ok).toBe(false);
    expect(result.error).toContain("demo/settings.yaml");
    expect(git(local, "rev-parse", "HEAD")).toBe(localHead);
    expect(git(local, "status", "--porcelain")).toBe("");
    expect(fs.existsSync(path.join(local, ".git", "MERGE_HEAD"))).toBe(false);
    const log = fs.readFileSync(runtimeFile(local, "background-sync.log"), "utf8");
    expect(log).toMatch(/session-start-pull: failed Merge aborted; manual resolution is required for: .*demo\/settings\.yaml/);
    expect(log).toContain("(ahead 1, behind 1)");
    expect((await storeSyncState("personal", local)).warning).toContain("Store sync stopped: 1 file conflicts (demo/settings.yaml)");
    const first = (await inbox.run({})).items;
    expect(first).toMatchObject([{ kind: "blocked", live: true, title: expect.stringContaining("Store sync stopped: 1 file conflicts") }]);

    expect((await syncStore(local, { source: "hook-sync" })).status).toBe("conflict");
    // The same row is still open (reported once), even as its ahead/behind
    // counts settle into the title; a stale sync does not mint a second alert.
    const second = (await inbox.run({})).items;
    expect(second).toHaveLength(1);
    expect(second[0].id).toBe(first[0].id);
    expect(second[0].title).toContain("Store sync stopped: 1 file conflicts");

    commit(writer, { "demo/settings.yaml": "local\n" }, "resolve the upstream conflict");
    git(writer, "push");
    expect((await syncStore(local, { source: "hook-sync" })).status).toBe("pushed");
    expect(read(local, "demo/remote.md")).toBe("unrelated remote change\n");
    expect((await storeSyncState("personal", local)).warning).toBeUndefined();
    expect((await inbox.run({})).items).toEqual([]);
  });
});
