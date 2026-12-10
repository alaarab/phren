/**
 * After any change to the store, the index's stat hash names a database that does not exist yet. buildIndex
 * used to rebuild every file then; it now applies the changed files to the last database, described by the
 * `<hash>.json` snapshot written beside it, as long as nothing else that decides the index changed.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as yaml from "js-yaml";
import { makeTempDir, writeFile } from "../test-helpers.js";
import { buildIndex, updateFileInIndex, type SqlJsDatabase } from "../shared/index.js";

interface IndexEvent { event: string; cache: string; base?: string; files?: number; removed?: number }

function lastBuild(phren: string): IndexEvent {
  const lines = fs.readFileSync(path.join(phren, ".runtime", "index-events.jsonl"), "utf-8").trim().split("\n");
  return lines.map((line) => JSON.parse(line) as IndexEvent).filter((event) => event.event === "build_index").at(-1)!;
}

function paths(db: SqlJsDatabase, needle: string): string[] {
  const rows = db.exec("SELECT path FROM docs WHERE content LIKE ?", [`%${needle}%`]);
  return (rows[0]?.values ?? []).map((row) => String(row[0]));
}

/** Change a file and move its mtime, so the stat hash changes even within one clock tick. */
function edit(file: string, text: string, tick: number): void {
  writeFile(file, text);
  const at = new Date(Date.now() + tick * 1000);
  fs.utimesSync(file, at, at);
}

describe("buildIndex from the last database", () => {
  let tmp: { path: string; cleanup: () => void };
  let home: { path: string; cleanup: () => void };
  let fts: { path: string; cleanup: () => void };
  let phren: string;
  const saved: Record<string, string | undefined> = {};
  const dbs: SqlJsDatabase[] = [];
  const build = async () => { const db = await buildIndex(phren); dbs.push(db); return db; };
  const cacheFiles = () => {
    const root = fs.readdirSync(fts.path).map((name) => path.join(fts.path, name)).find((dir) => dir.includes("phren-fts"))!;
    return fs.readdirSync(root).flatMap((store) => fs.readdirSync(path.join(root, store))).length;
  };

  beforeEach(() => {
    tmp = makeTempDir("index-base-");
    home = makeTempDir("index-base-home-");
    fts = makeTempDir("index-base-fts-");
    phren = tmp.path;
    for (const key of ["HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "PHREN_INDEX_DEBOUNCE_MS"]) saved[key] = process.env[key];
    process.env.HOME = home.path;
    process.env.USERPROFILE = home.path;
    process.env.TMPDIR = fts.path;
    process.env.TEMP = fts.path;
    process.env.TMP = fts.path;
    process.env.PHREN_INDEX_DEBOUNCE_MS = "0";
    writeFile(path.join(phren, "phren.root.yaml"), yaml.dump({ version: 1, installMode: "shared", syncMode: "managed-git" }));
    writeFile(path.join(phren, "myapp", "summary.md"), "# myapp\nA test application.\n");
    writeFile(path.join(phren, "myapp", "FINDINGS.md"), "# myapp Findings\n\n- Zymurgical pattern: ferment in sealed containers\n");
    writeFile(path.join(phren, "myapp", "reference", "notes.md"), "# Notes\n\nQuixotic reference text.\n");
    writeFile(path.join(phren, "other", "FINDINGS.md"), "# other Findings\n\n- Obstreperous build step\n");
  });

  afterEach(() => {
    for (const db of dbs.splice(0)) db.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fts.cleanup();
    home.cleanup();
    tmp.cleanup();
  });

  it("applies an edit, a new file and a deletion to the last database and keeps only the new one", async () => {
    await build();
    expect(lastBuild(phren).cache).toBe("miss");

    edit(path.join(phren, "myapp", "FINDINGS.md"), "# myapp Findings\n\n- Zarathustrian insight replaces the old one\n", 5);
    writeFile(path.join(phren, "other", "reference", "added.md"), "# Added\n\nPerspicacious addition.\n");
    fs.rmSync(path.join(phren, "myapp", "reference", "notes.md"));
    const db = await build();

    expect(lastBuild(phren)).toMatchObject({ cache: "incremental", base: expect.any(String), removed: 1 });
    expect(paths(db, "Zarathustrian")).toHaveLength(1);
    expect(paths(db, "Zymurgical")).toEqual([]);
    expect(paths(db, "Perspicacious")).toHaveLength(1);
    expect(paths(db, "Quixotic")).toEqual([]);
    expect(paths(db, "Obstreperous")).toHaveLength(1);
    // One database and its snapshot are left.
    expect(cacheFiles()).toBe(2);

    // The result is what a full rebuild gives.
    const full = (db.exec("SELECT path, content FROM docs ORDER BY path")[0]?.values ?? []).map(String);
    fs.rmSync(fts.path, { recursive: true, force: true });
    fs.mkdirSync(fts.path, { recursive: true });
    const rebuilt = await build();
    expect(lastBuild(phren).cache).toBe("miss");
    expect((rebuilt.exec("SELECT path, content FROM docs ORDER BY path")[0]?.values ?? []).map(String)).toEqual(full);
  });

  it("rebuilds in full when something besides the indexed files changed", async () => {
    await build();
    writeFile(path.join(phren, "myapp", "topic-config.json"), JSON.stringify({ version: 1, topics: [{ slug: "fermentation", label: "Fermentation", description: "Brewing", keywords: ["ferment"] }] }));
    edit(path.join(phren, "other", "FINDINGS.md"), "# other Findings\n\n- Obstreperous build step, again\n", 5);
    await build();
    expect(lastBuild(phren).cache).toBe("miss");
  });

  it("is not misled by an MCP write that updated the shared hash map without writing a database", async () => {
    const db = await build();
    const findings = path.join(phren, "myapp", "FINDINGS.md");
    edit(findings, "# myapp Findings\n\n- Mellifluous finding added through MCP\n", 5);
    // add_finding updates the live database and index-hashes.json, never the cached database.
    updateFileInIndex(db, findings, phren);

    const next = await build();
    // The findings and, since the edit changed myapp's derived topics, its reference doc with the new hints.
    expect(lastBuild(phren)).toMatchObject({ cache: "incremental", files: 2 });
    expect(paths(next, "Mellifluous")).toHaveLength(1);
    expect(paths(next, "Zymurgical")).toEqual([]);
  });
});
