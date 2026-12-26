import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initTestPhrenRoot, setupIsolatedCliEnv, writeFile } from "../test-helpers.js";
import { unsubscribeStoreProjects } from "../store-registry.js";
import { runPromptPipeline } from "../recall/pipeline.js";
import { buildIndex, loadIndexForHook, type SqlJsDatabase } from "./index.js";

const fault = vi.hoisted(() => ({ file: "", afterRead: undefined as (() => void) | undefined }));
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return { ...actual, readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
    if (args[0] !== fault.file) return actual.readFileSync(...args);
    fault.file = "";
    if (!fault.afterRead) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    const bytes = actual.readFileSync(...args);
    fault.afterRead();
    return bytes;
  } };
});

let env: ReturnType<typeof setupIsolatedCliEnv>;
let root: string;
const prompt = "quokka exporter zebrafish manifests";
const finding = `# Findings\n\n## ${new Date().toISOString().slice(0, 10)}\n\n- The quokka exporter writes zebrafish manifests nightly.`;
const write = (file: string, text: string) => writeFile(path.join(root, file), text);
const profile = (name: string, projects: string[]) =>
  write(`profiles/${name}.yaml`, `name: ${name}\nprojects: ${JSON.stringify(projects)}\n`);
const lock = () => write(".runtime/index-rebuild.lock", `${process.pid}\n${Date.now()}`);
const rows = (db: SqlJsDatabase) => db.exec("SELECT path, content FROM docs ORDER BY path")[0]?.values ?? [];
async function recall(name?: string) {
  const db = await loadIndexForHook(root, name);
  try { return await runPromptPipeline({ db, prompt, phrenPath: root, detectedProject: null }); }
  finally { db.close(); }
}

beforeEach(() => {
  env = setupIsolatedCliEnv("index-recall-");
  root = env.phrenDir;
  for (const [key, value] of Object.entries(env.env())) vi.stubEnv(key, value);
  for (const key of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(key, env.rootDir);
  vi.stubEnv("PHREN_INDEX_DEBOUNCE_MS", "0");
  vi.stubEnv("PHREN_FEDERATION_PATHS", "");
  vi.stubEnv("PHREN_SCOPE", "");
  vi.stubEnv("PHREN_FEATURE_NATIVE_MEMORY", "off");
  initTestPhrenRoot(root);
  write("beta/summary.md", "# Beta\nPottery workshop.\n");
});

afterEach(() => {
  fault.file = "";
  fault.afterRead = undefined;
  vi.unstubAllEnvs();
  env.cleanup();
});

it("keeps Alpha's manual link through a Beta rebuild and restores the graph on return", async () => {
  profile("first", ["alpha"]);
  profile("second", ["beta"]);
  write("alpha/FINDINGS.md", finding);
  const links = JSON.stringify([{ entity: "sample-router", entityType: "library", sourceDoc: "alpha/FINDINGS.md", relType: "mentions" }]);
  write(".runtime/manual-links.json", links);
  for (const name of ["first", "second", "first"]) {
    const db = await buildIndex(root, name);
    try {
      const edges = db.exec("SELECT source_doc FROM entity_links JOIN entities ON target_id = id WHERE name = 'sample-router'");
      expect(edges[0]?.values ?? []).toEqual(name === "first" ? [["alpha/FINDINGS.md"]] : []);
      expect(fs.readFileSync(path.join(root, ".runtime/manual-links.json"), "utf8")).toBe(links);
    } finally { db.close(); }
  }
});

it.each(["profile", "subscription"])("excludes removed projects under a live rebuild lock after narrowing a %s", async mode => {
  if (mode === "profile") {
    write("alpha/FINDINGS.md", finding);
    profile("work", ["alpha", "beta"]);
  } else {
    profile("work", ["beta"]);
    const team = path.join(env.rootDir, "team");
    initTestPhrenRoot(team);
    writeFile(path.join(team, "alpha/FINDINGS.md"), finding);
    writeFile(path.join(team, "other/summary.md"), "# Other\n");
    write("stores.yaml", JSON.stringify({ version: 1, stores: [
      { id: "aaa11111", name: "personal", path: root, role: "primary", sync: "managed-git" },
      { id: "bbb22222", name: "team", path: team, role: "team", sync: "pull-only", projects: ["alpha", "other"] },
    ] }));
  }
  expect((await recall("work")).selected[0]?.project).toBe("alpha");
  lock();
  if (mode === "profile") profile("work", ["beta"]);
  else unsubscribeStoreProjects(root, "team", ["alpha"]);
  const result = await recall("work");
  expect(result.candidates.map(row => row.project)).not.toContain("alpha");
  expect(result.selected.map(row => row.project)).not.toContain("alpha");
});

it("never serves disabled native memory from a stale snapshot", async () => {
  writeFile(path.join(env.homeDir, ".claude/projects/sample/memory/MEMORY-alpha.md"), finding);
  vi.stubEnv("PHREN_FEATURE_NATIVE_MEMORY", "on");
  expect((await recall()).selected[0]?.project).toBe("alpha");
  lock();
  vi.stubEnv("PHREN_FEATURE_NATIVE_MEMORY", "off");
  const result = await recall();
  expect(result.candidates).toEqual([]);
  expect(result.selected).toEqual([]);
});

it.each(["deleted", "busy"])("rejects a stale finding when its source is %s", async mode => {
  write("alpha/FINDINGS.md", finding);
  expect((await recall()).selected[0]?.project).toBe("alpha");
  lock();
  const file = path.join(root, "alpha/FINDINGS.md");
  if (mode === "deleted") fs.unlinkSync(file);
  else fault.file = file;
  const result = await recall();
  expect(fault.file).toBe("");
  expect(result.candidates).toEqual([]);
  expect(result.selected).toEqual([]);
});

it("checks source-only scopes and current imported bullets on the indexed prompt path", async () => {
  profile("work", ["alpha"]);
  write("global/shared/common.md", "- The quokka exporter validates zebrafish manifests weekly.\n");
  write("alpha/FINDINGS.md", finding + " <!-- source:agent scope:blue -->\n@import shared/common.md\n");
  vi.stubEnv("PHREN_SCOPE", "blue");
  const visible = (await recall("work")).selectedRows[0]?.doc.content;
  expect(visible).toContain("nightly");
  expect(visible).toContain("weekly");
  vi.stubEnv("PHREN_SCOPE", "red");
  const restricted = (await recall("work")).selectedRows[0]?.doc.content;
  expect(restricted).toContain("weekly");
  expect(restricted).not.toContain("nightly");
  lock();
  write("global/shared/common.md", "- A different finding.\n");
  expect((await recall("work")).selected).toEqual([]);
});

it.each(["busy", "replaced"])("does not publish a %s document as current", async mode => {
  const file = path.join(root, "alpha/truths.md");
  writeFile(file, "# Truths\nOriginal revision.\n");
  const read = async () => {
    const db = await buildIndex(root);
    try { return rows(db); } finally { db.close(); }
  };
  const original = await read();
  writeFile(file, "# Truths\nChanged revision for indexing.\n");
  if (mode === "replaced") {
    // Changing another input forces the full rebuild path.
    write(".runtime/manual-links.json", "[]");
    fault.afterRead = () => {
      writeFile(file + ".tmp", "# Truths\nReplacement revision.\n");
      fs.renameSync(file + ".tmp", file);
    };
  }
  fault.file = file;
  expect(await read()).toEqual(original);
  expect(fault.file).toBe("");
  const first = await read();
  const second = await read();
  const cache = fs.readdirSync(env.rootDir).find(name => name.startsWith("phren-fts-"))!;
  fs.rmSync(path.join(env.rootDir, cache), { recursive: true });
  const clean = await read();
  expect(first).toEqual(clean);
  expect(second).toEqual(clean);
});

it("keeps one row per path and stable FTS results over ten profile switches", async () => {
  profile("first", ["alpha", "beta"]);
  profile("second", ["beta"]);
  write("alpha/FINDINGS.md", finding);
  write("beta/truths.md", "# Beta\nFire the kiln on Fridays.\n");
  write("beta/FINDINGS.md", "# Beta\n- Clay dries slowly.\n");
  for (let i = 0; i <= 10; i++) {
    const first = i % 2 === 0;
    const db = await buildIndex(root, first ? "first" : "second");
    try {
      const docs = rows(db);
      expect(docs).toHaveLength(first ? 4 : 3);
      expect(new Set(docs.map(row => row[0])).size).toBe(docs.length);
      expect(db.exec("SELECT project FROM docs WHERE docs MATCH 'zebrafish'")[0]?.values ?? []).toEqual(first ? [["alpha"]] : []);
    } finally { db.close(); }
  }
});
