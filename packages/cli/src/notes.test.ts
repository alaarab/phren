import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { grantAdmin, makeTempDir } from "./test-helpers.js";
import { addNote, editNote, getNote, listNotes, removeNote } from "./data/notes.js";
import { editFinding, readFindings } from "./data/access.js";
import { promoteNote } from "./core/note.js";
import { PhrenError } from "./shared.js";
import * as dataUtils from "./shared/data-utils.js";
import { buildIndex, queryRows } from "./shared/index.js";
import { buildGraph } from "./ui/data.js";

describe("daily notes", () => {
  let phrenPath: string;

  beforeEach(() => {
    phrenPath = makeTempDir("phren-notes-").path;
    fs.mkdirSync(path.join(phrenPath, "sample"), { recursive: true });
    grantAdmin(phrenPath);
  });

  afterEach(() => {
    fs.rmSync(phrenPath, { recursive: true, force: true });
  });

  it("stores multiline notes in a daily Markdown file and lists newest first", () => {
    const first = addNote(phrenPath, "sample", "First line\n\nMore detail", {
      date: "2026-07-19",
      now: new Date("2026-07-19T08:00:01.000Z"),
    });
    const second = addNote(phrenPath, "sample", "Today's note", {
      date: "2026-07-20",
      now: new Date("2026-07-20T14:03:02.000Z"),
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const listed = listNotes(phrenPath, "sample");
    expect(listed.ok && listed.data.map((note) => note.text)).toEqual(["Today's note", "First line\n\nMore detail"]);
    expect(fs.readFileSync(path.join(phrenPath, "sample", "notes", "2026-07-20.md"), "utf8"))
      .toContain("## 14:03:02 <!-- nid:");
  });

  it("edits and removes notes by stable nid", () => {
    const added = addNote(phrenPath, "sample", "Draft", { now: new Date("2026-07-20T10:00:00.000Z") });
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const edited = editNote(phrenPath, "sample", added.data.id, "Final\nversion");
    expect(edited.ok && edited.data.text).toBe("Final\nversion");
    expect(getNote(phrenPath, "sample", added.data.stableId).ok).toBe(true);

    const removed = removeNote(phrenPath, "sample", added.data.stableId);
    expect(removed.ok).toBe(true);
    const listed = listNotes(phrenPath, "sample");
    expect(listed.ok && listed.data).toEqual([]);
    expect(fs.existsSync(added.data.path)).toBe(false);
  });

  it("rejects empty notes, invalid dates, and secrets", () => {
    expect(addNote(phrenPath, "sample", "   ").ok).toBe(false);
    expect(addNote(phrenPath, "sample", "hello", { date: "2026-02-31" }).ok).toBe(false);
    expect(addNote(phrenPath, "sample", "token sk-proj-abcdefghijklmnopqrstuvwxyz1234567890").ok).toBe(false);
  });

  it("keeps a referencing note when the selected id disappears before locking", () => {
    const dir = path.join(phrenPath, "sample", "notes");
    fs.mkdirSync(dir);
    const file = path.join(dir, "2026-07-20.md");
    const remaining = "## 12:00:00 <!-- nid:bbbb2222 -->\n\nReplaces nid:deadbeef\n";
    fs.writeFileSync(file, "## 11:00:00 <!-- nid:deadbeef -->\n\nOriginal\n\n" + remaining);
    const lock = dataUtils.withSafeLock;
    const spy = vi.spyOn(dataUtils, "withSafeLock").mockImplementationOnce((target, op) => {
      expect(target).toBe(file);
      fs.writeFileSync(file, remaining);
      return lock(target, op);
    });
    try {
      expect(removeNote(phrenPath, "sample", "nid:deadbeef")).toMatchObject({ ok: false, code: PhrenError.NOT_FOUND });
      expect(fs.readFileSync(file, "utf8")).toBe(remaining);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps a note open when only another environment matches", () => {
    fs.writeFileSync(path.join(phrenPath, "sample", "FINDINGS.md"), "- [test] Enable audit logging\n");
    const added = addNote(phrenPath, "sample", "[prod] Enable audit logging");
    if (!added.ok) throw new Error(added.error);
    expect(promoteNote(phrenPath, "sample", added.data.id).ok).toBe(false);
    expect(getNote(phrenPath, "sample", added.data.id)).toMatchObject({ data: { promoted: false } });
  });

  it("leaves a revised note open when it changes before the promotion lock", () => {
    const added = addNote(phrenPath, "sample", "Enable audit logging");
    if (!added.ok) throw new Error(added.error);
    const { id, path: file, text } = added.data;
    const lock = dataUtils.withSafeLock;
    const spy = vi.spyOn(dataUtils, "withSafeLock").mockImplementation((target, op) => {
      if (target === file) fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(text, "Disable audit logging"));
      return lock(target, op);
    });
    try {
      expect(promoteNote(phrenPath, "sample", id).ok).toBe(false);
      expect(fs.readFileSync(path.join(phrenPath, "sample", "FINDINGS.md"), "utf8")).toContain(text);
      expect(getNote(phrenPath, "sample", id)).toMatchObject({ data: { text: "Disable audit logging", promoted: false } });
    } finally { spy.mockRestore(); }
  });

  it("saves a negated instruction before marking the note promoted", () => {
    const file = path.join(phrenPath, "sample", "FINDINGS.md");
    fs.writeFileSync(file, "- Enable production caching <!-- fid:aaaa1111 -->\n");
    const added = addNote(phrenPath, "sample", "Do not enable production caching");
    if (!added.ok) throw new Error(added.error);
    expect(promoteNote(phrenPath, "sample", added.data.id).ok).toBe(true);
    const findings = readFindings(phrenPath, "sample");
    if (!findings.ok) throw new Error(findings.error);
    expect(findings.data.map((item) => item.text)).toEqual(expect.arrayContaining([
      "Enable production caching", expect.stringContaining("Do not enable production caching"),
    ]));
    expect(getNote(phrenPath, "sample", added.data.id)).toMatchObject({ data: { promoted: true } });
  });

  it("leaves a fuzzy match open for retry until the same active wording exists", () => {
    const file = path.join(phrenPath, "sample", "FINDINGS.md");
    fs.writeFileSync(file, "- Enable production caching\n");
    const text = "Enable production caching after approval";
    const added = addNote(phrenPath, "sample", text);
    if (!added.ok) throw new Error(added.error);
    expect(promoteNote(phrenPath, "sample", added.data.id).ok).toBe(false);
    expect(getNote(phrenPath, "sample", added.data.id)).toMatchObject({ data: { promoted: false } });
    fs.writeFileSync(file, `- [pattern] ${text} <!-- fid:bbbb2222 -->\n`);
    expect(promoteNote(phrenPath, "sample", added.data.id).ok).toBe(true);
    expect(getNote(phrenPath, "sample", added.data.id)).toMatchObject({ data: { promoted: true } });
    expect(fs.readFileSync(file, "utf8")).toBe(`- [pattern] ${text} <!-- fid:bbbb2222 -->\n`);
  });

  it("does not mark a note promoted when only an archived copy matches", () => {
    const text = "Enable production caching after approval";
    const file = path.join(phrenPath, "sample", "FINDINGS.md");
    fs.writeFileSync(file, `- Enable production caching\n<!-- phren:archive:start -->\n- ${text}\n<!-- phren:archive:end -->\n`);
    const added = addNote(phrenPath, "sample", text);
    if (!added.ok) throw new Error(added.error);
    expect(promoteNote(phrenPath, "sample", added.data.id).ok).toBe(false);
    expect(getNote(phrenPath, "sample", added.data.id)).toMatchObject({ data: { promoted: false } });
  });

  it("promotes a note to a finding without removing the source note", () => {
    const added = addNote(phrenPath, "sample", "Keep the adapter boundary small", {
      now: new Date("2026-07-20T12:00:00.000Z"),
    });
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const promoted = promoteNote(phrenPath, "sample", added.data.id, "pattern");
    expect(promoted.ok).toBe(true);
    const source = getNote(phrenPath, "sample", added.data.id);
    expect(source.ok && source.data.promoted).toBe(true);
    expect(fs.readFileSync(path.join(phrenPath, "sample", "FINDINGS.md"), "utf8"))
      .toContain("[pattern] Keep the adapter boundary small");
    expect(promoteNote(phrenPath, "sample", added.data.id).ok).toBe(false);
  });

  it("indexes notes for explicit search while keeping them out of the graph", async () => {
    const phrase = "quartz notebook observation";
    expect(addNote(phrenPath, "sample", phrase).ok).toBe(true);
    const db = await buildIndex(phrenPath);
    try {
      const rows = queryRows(db, "SELECT type, content FROM docs WHERE docs MATCH ?", ["quartz"]);
      expect(rows?.some((row) => row[0] === "notes" && String(row[1]).includes(phrase))).toBe(true);
    } finally {
      db.close();
    }
    const graph = await buildGraph(phrenPath);
    expect(graph.nodes.some((node) => node.fullLabel.includes(phrase))).toBe(false);
  });

  it("promotes a note of several lines as one finding with its ID", () => {
    const added = addNote(phrenPath, "sample", "Retry policy\nUse exponential backoff");
    if (!added.ok) throw new Error(added.error);
    expect(promoteNote(phrenPath, "sample", added.data.id).ok).toBe(true);
    const findings = readFindings(phrenPath, "sample");
    expect(findings.ok && findings.data.map((item) => [item.text, typeof item.stableId])).toEqual([["Retry policy Use exponential backoff", "string"]]);

    expect(editFinding(phrenPath, "sample", "Retry policy", "Retry policy\r\n- three times").ok).toBe(true);
    const edited = readFindings(phrenPath, "sample");
    expect(edited.ok && edited.data.map((item) => item.text)).toEqual(["Retry policy - three times"]);
  });

  it("never takes a note that mentions an id for the note with that id", () => {
    const added = addNote(phrenPath, "sample", "Replaces nid:deadbeef from yesterday");
    expect(added.ok).toBe(true);
    expect(removeNote(phrenPath, "sample", "nid:deadbeef").ok).toBe(false);
    expect(getNote(phrenPath, "sample", "Replaces nid").ok).toBe(true);
  });

  it("keeps an exact note selector when rechecking the day under lock", () => {
    const first = addNote(phrenPath, "sample", "Original", { date: "2026-07-20" });
    if (!first.ok) throw new Error(first.error);
    const mention = `See ${first.data.stableId} for details`;
    expect(addNote(phrenPath, "sample", mention, { date: "2026-07-20" }).ok).toBe(true);
    expect(removeNote(phrenPath, "sample", first.data.id).ok).toBe(true);
    const remaining = listNotes(phrenPath, "sample");
    expect(remaining.ok && remaining.data.map(note => note.text)).toEqual([mention]);
  });
});
