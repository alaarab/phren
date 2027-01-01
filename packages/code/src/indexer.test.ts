import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../cli/src/test-helpers.js";
import { indexProject, resolveRepoRoot } from "./indexer.js";
import { references } from "./query.js";
import { codeIndexStatus } from "./status.js";
import { codeDatabasePath, getMeta, openCodeDatabase, topSymbolsByUsage } from "./store.js";

const FIXTURES = path.join(__dirname, "__fixtures__");
const AUTHOR = "Fixture Author <fixture@example.com>";

let tmp: ReturnType<typeof makeTempDir>;
let repo: string;
let store: string;

function git(...args: string[]): void {
  execFileSync(
    "git",
    ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "user.name=Fixture Author", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: repo, stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 },
  );
}

beforeEach(() => {
  tmp = makeTempDir("code-index-");
  repo = path.join(tmp.path, "repo");
  store = path.join(tmp.path, "store");
  fs.cpSync(FIXTURES, repo, { recursive: true });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "fixtures");
});

afterEach(() => {
  tmp.cleanup();
});

describe("code indexer", () => {
  it("indexes tracked files and reports counts", async () => {
    const result = await indexProject(store, "fixture", { repoRoot: repo });
    expect(result.files).toBe(7);
    expect(result.parsed).toBe(7);
    expect(result.removed).toBe(0);
    expect(result.symbols).toBeGreaterThan(10);
    expect(result.references).toBeGreaterThan(0);
    expect(fs.existsSync(codeDatabasePath(store, "fixture"))).toBe(true);
  });

  it("resolves references to project symbols and computes usage counts", async () => {
    await indexProject(store, "fixture", { repoRoot: repo });
    const database = await openCodeDatabase(store, "fixture", false);
    expect(database).toBeDefined();
    const usage = topSymbolsByUsage(database!.db, 100);
    expect(usage.find(entry => entry.name === "greet")?.uses).toBeGreaterThanOrEqual(3);
    expect(usage.find(entry => entry.name === "add")?.uses).toBeGreaterThanOrEqual(1);
    expect(usage.find(entry => entry.name === "length")?.uses).toBeGreaterThanOrEqual(1);
    database!.close();
  });

  it("stores blame as a hash of the author line, never the name", async () => {
    await indexProject(store, "fixture", { repoRoot: repo });
    const expected = createHash("sha256").update(AUTHOR).digest("hex");
    const database = await openCodeDatabase(store, "fixture", false);
    const rows = database!.db.exec("SELECT author_hash FROM blame")[0]?.values ?? [];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(row => row[0] === expected)).toBe(true);
    database!.close();

    const bytes = fs.readFileSync(codeDatabasePath(store, "fixture"));
    expect(bytes.includes(Buffer.from("Fixture Author"))).toBe(false);
    expect(bytes.includes(Buffer.from("fixture@example.com"))).toBe(false);
  });

  it("skips history for untracked files and never retries missing batch results", async () => {
    await indexProject(store, "fixture", { repoRoot: repo });
    const files = Array.from({ length: 25 }, (_, i) => `new-${i}.ts`);
    for (const file of files) fs.writeFileSync(path.join(repo, file), "// new file\n");
    const trace = path.join(tmp.path, "git.trace");
    vi.stubEnv("GIT_TRACE", trace);
    try {
      const history = async () => {
        fs.writeFileSync(trace, "");
        expect((await indexProject(store, "fixture", { repoRoot: repo })).parsed).toBe(25);
        const calls = fs.readFileSync(trace, "utf8");
        expect(calls).toContain("git ls-files");
        return calls.split("\n").filter(line => line.includes("git log "));
      };
      expect(await history()).toEqual([]);
      git("add", ...files);
      for (const file of files) fs.appendFileSync(path.join(repo, file), "export function added() {}\n");
      const logs = await history();
      expect(logs).toHaveLength(1);
      expect(logs[0]).not.toContain(" -1 ");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("re-parses only the file whose hash changed", async () => {
    const first = await indexProject(store, "fixture", { repoRoot: repo });
    fs.appendFileSync(
      path.join(repo, "typescript", "util.ts"),
      "\nexport function triple(value: number): number {\n  return add(value, add(value, value));\n}\n",
    );
    const second = await indexProject(store, "fixture", { repoRoot: repo });
    expect(second.parsed).toBe(1);
    expect(second.removed).toBe(0);
    expect(second.files).toBe(7);
    expect(second.symbols).toBe(first.symbols + 1);
  });

  it("deletes rows for files that vanished", async () => {
    await indexProject(store, "fixture", { repoRoot: repo });
    fs.unlinkSync(path.join(repo, "unknown", "notes.custom"));
    const result = await indexProject(store, "fixture", { repoRoot: repo });
    expect(result.removed).toBe(1);
    expect(result.files).toBe(6);
    const status = await codeIndexStatus(store, "fixture");
    expect(status.languages.find(entry => entry.language === "unknown")).toBeUndefined();
  });

  it("re-parses everything on --full", async () => {
    await indexProject(store, "fixture", { repoRoot: repo });
    const full = await indexProject(store, "fixture", { repoRoot: repo, full: true });
    expect(full.parsed).toBe(7);
    expect(full.files).toBe(7);
  });

  it("reports status per language and for a missing index", async () => {
    await indexProject(store, "fixture", { repoRoot: repo });
    const status = await codeIndexStatus(store, "fixture");
    expect(status.available).toBe(true);
    expect(status.files).toBe(7);
    expect(status.lastIndexedAt).not.toBeNull();
    const languages = Object.fromEntries(status.languages.map(entry => [entry.language, entry.files]));
    expect(languages).toMatchObject({ typescript: 2, swift: 2, python: 2, unknown: 1 });
    expect(status.kinds.some(entry => entry.kind === "function" && entry.symbols > 0)).toBe(true);

    const missing = await codeIndexStatus(store, "absent");
    expect(missing.available).toBe(false);
    expect(missing.files).toBe(0);
  });

  it("resolves this machine's checkout when the store's sourcePath is absent", async () => {
    // The store was registered on another computer: its sourcePath names a
    // folder this machine does not have, while the checkout lives under this
    // machine's own project root (PROJECTS_DIR, the way locateProject searches).
    const machineRoot = path.join(tmp.path, "machine-root");
    const checkout = path.join(machineRoot, "fixture");
    fs.mkdirSync(machineRoot, { recursive: true });
    fs.cpSync(repo, checkout, { recursive: true });
    fs.mkdirSync(path.join(store, "fixture"), { recursive: true });
    fs.writeFileSync(path.join(store, "fixture", "phren.project.yaml"), `sourcePath: ${path.join(tmp.path, "absent", "fixture")}\n`);

    const result = await indexProject(store, "fixture", { env: { ...process.env, PROJECTS_DIR: machineRoot } });
    expect(result.repoRoot).toBe(checkout);
    expect(result.files).toBe(7);
    // The index records the checkout it actually used, so definition snippets
    // read from this machine rather than the store's foreign sourcePath.
    const database = await openCodeDatabase(store, "fixture", false);
    expect(getMeta(database!.db, "repo_root")).toBe(checkout);
    database!.close();

    // --repo still overrides the machine resolution.
    expect(resolveRepoRoot(store, "fixture", repo)).toBe(path.resolve(repo));
  });

  it("refuses a project with no checkout instead of indexing the folder it runs in", async () => {
    const empty = { ...process.env, PROJECTS_DIR: path.join(tmp.path, "no-projects") };
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(repo);
    try {
      expect(() => resolveRepoRoot(store, "typo-name", undefined, empty)).toThrow(/no checkout of typo-name on this computer.*--repo <path>/);
      await expect(indexProject(store, "typo-name", { env: empty })).rejects.toThrow(/no checkout of typo-name/);
      expect(fs.existsSync(codeDatabasePath(store, "typo-name"))).toBe(false);
      // Run from the project's own folder, the folder is the checkout.
      expect(resolveRepoRoot(store, path.basename(repo), undefined, empty)).toBe(path.resolve(repo));
    } finally {
      cwd.mockRestore();
    }
  });
});

it("refreshes unchanged callers after definitions move, become ambiguous, or disappear", async () => {
  const definition = path.join(repo, "typescript/unique.ts");
  const caller = path.join(repo, "typescript/caller.ts");
  fs.writeFileSync(definition, "export function uniqueCall() { return 1; }\n");
  fs.writeFileSync(caller, "uniqueCall();\n");
  git("add", "-A");
  await indexProject(store, "fixture", { repoRoot: repo });
  const calls = async () => (await references(store, "fixture", "uniqueCall")).value;
  expect((await calls())?.total).toBe(1);
  fs.writeFileSync(definition, "\nexport function uniqueCall() { return 2; }\n");
  expect((await indexProject(store, "fixture", { repoRoot: repo })).parsed).toBe(1);
  expect((await calls())?.total).toBe(1);
  const duplicate = path.join(repo, "typescript/duplicate.ts");
  fs.writeFileSync(duplicate, "export function uniqueCall() { return 3; }\n");
  git("add", "-A");
  await indexProject(store, "fixture", { repoRoot: repo });
  expect((await calls())?.total).toBe(0);
  fs.unlinkSync(duplicate);
  await indexProject(store, "fixture", { repoRoot: repo });
  expect((await calls())?.total).toBe(1);
  fs.writeFileSync(definition, "export function unrelated() { return 4; }\n");
  await indexProject(store, "fixture", { repoRoot: repo });
  expect((await references(store, "fixture", "unrelated")).value?.total).toBe(0);
});

it("refreshes attribution after committing already indexed edits and new files", async () => {
  const files = ["typescript/util.ts", "new.ts"];
  for (const file of files) fs.appendFileSync(path.join(repo, file), "\nexport function extra() {}\n");
  await indexProject(store, "fixture", { repoRoot: repo });
  git("add", ...files);
  const author = "Next Author <next@example.com>";
  git("commit", "--author", author, "-m", "already indexed");
  expect((await indexProject(store, "fixture", { repoRoot: repo })).parsed).toBe(0);
  const database = await openCodeDatabase(store, "fixture", false);
  const rows = database!.db.exec("SELECT DISTINCT file, author_hash FROM blame WHERE file IN ('new.ts', 'typescript/util.ts') ORDER BY file")[0]?.values;
  database!.close();
  expect(rows).toEqual(files.sort().map(file => [file, createHash("sha256").update(author).digest("hex")]));
});

it("refreshes a batch of committed UTF-8 paths without parsing again", async () => {
  const files = Array.from({ length: 25 }, (_, i) => "café-" + i + ".ts");
  for (const file of files) fs.writeFileSync(path.join(repo, file), "export function extra() {}\n");
  await indexProject(store, "fixture", { repoRoot: repo });
  git("add", ...files);
  git("commit", "-m", "batch");
  expect((await indexProject(store, "fixture", { repoRoot: repo })).parsed).toBe(0);
  const database = await openCodeDatabase(store, "fixture", false);
  const rows = database!.db.exec("SELECT DISTINCT file FROM blame WHERE file LIKE 'café-%'")[0]?.values;
  database!.close();
  expect(rows).toHaveLength(files.length);
});

it.each([1, 25])("keeps cached attribution pending when Git history fails for %i files", async count => {
  const files = Array.from({ length: count }, (_, i) => `pending-${i}.ts`);
  for (const file of files) fs.writeFileSync(path.join(repo, file), "export function pending() {}\n");
  git("add", ...files);
  git("commit", "-m", "initial");
  await indexProject(store, "fixture", { repoRoot: repo });
  const attribution = async () => {
    const database = (await openCodeDatabase(store, "fixture", false))!;
    const rows = database.db.exec("SELECT author_hash FROM blame WHERE file LIKE 'pending-%'")[0]?.values;
    database.close();
    return rows;
  };
  const cached = await attribution();
  expect(cached).toHaveLength(count);
  const author = "Next Author <next@example.com>";
  for (const file of files) fs.appendFileSync(path.join(repo, file), "// edited\n");
  await indexProject(store, "fixture", { repoRoot: repo });
  git("commit", "-a", "--author", author, "-m", "already indexed");
  // Break git log only, leaving HEAD and the working tree available.
  git("config", "log.date", "invalid-date-mode");
  await indexProject(store, "fixture", { repoRoot: repo });
  expect(await attribution()).toEqual(cached);
  git("config", "--unset", "log.date");
  expect((await indexProject(store, "fixture", { repoRoot: repo })).parsed).toBe(0);
  expect(await attribution()).toEqual(files.map(() => [createHash("sha256").update(author).digest("hex")]));
});
