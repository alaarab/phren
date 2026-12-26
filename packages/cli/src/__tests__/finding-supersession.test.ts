import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { makeTempDir, grantAdmin } from "../test-helpers.js";
import { addFindingToFile } from "../shared/content.js";
import { readFindings } from "../data/access.js";

const PROJECT = "myapp";

let tmp: { path: string; cleanup: () => void };

function seedProject(phrenPath: string, project = PROJECT) {
  const dir = path.join(phrenPath, project);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "summary.md"), `# ${project}\n`);
}

function findingsPath(project = PROJECT) {
  return path.join(tmp.path, project, "FINDINGS.md");
}

beforeEach(() => {
  tmp = makeTempDir("finding-supersession-test-");
  grantAdmin(tmp.path);
  seedProject(tmp.path);
});

afterEach(() => {
  tmp.cleanup();
});

describe("finding supersession annotations", () => {
  const shared = "The warehouse exports daily inventory snapshots using the configured delivery channel";
  const first = shared + " for local reports";
  const second = shared + " for regional reports";
  const replacement = "Ship regional reports through a dedicated queue";
  function seedSimilar() {
    const content = `# Findings\n\n## 2020-01-01\n\n- ${first} <!-- fid:aaaa0001 -->\n- ${second} <!-- fid:aaaa0002 -->\n`;
    fs.writeFileSync(findingsPath(), content);
    return content;
  }

  it("links only the requested old ID and the new ID when the first 60 characters match", () => {
    seedSimilar();
    const result = addFindingToFile(tmp.path, PROJECT, replacement, { supersedes: second }, { idSource: () => "aaaa0003" });
    expect(result).toMatchObject({ ok: true, data: { status: "added" } });
    const rows = readFindings(tmp.path, PROJECT);
    if (!rows.ok) throw new Error(rows.error);
    const byId = (id: string) => rows.data.find(row => row.stableId === id);
    expect(byId("aaaa0001")).toMatchObject({ text: first, status: "active", supersededBy: undefined, supersedes: undefined });
    expect(byId("aaaa0002")).toMatchObject({ text: second, status: "superseded", supersededBy: replacement, supersedes: undefined });
    expect(byId("aaaa0003")).toMatchObject({
      text: replacement, status: "active", supersedes: second.slice(0, 60), supersededBy: undefined,
      citationData: { supersedes: second },
    });
  });

  it("does not change either candidate or add a replacement for an ambiguous prefix", () => {
    const original = seedSimilar();
    const result = addFindingToFile(tmp.path, PROJECT, replacement, { supersedes: shared.slice(0, 60) });
    expect(result.ok).toBe(false);
    expect(fs.readFileSync(findingsPath(), "utf8")).toBe(original);
  });

  it("adds phren:superseded_by annotation to the old finding", () => {
    addFindingToFile(tmp.path, PROJECT, "Use SQLite WAL mode for concurrent readers");
    addFindingToFile(tmp.path, PROJECT, "Use SQLite WAL mode plus connection pooling for concurrent readers", {
      supersedes: "Use SQLite WAL mode for concurrent readers",
    });
    const content = fs.readFileSync(findingsPath(), "utf-8");
    expect(content).toMatch(/phren:superseded_by/);
    expect(content).toMatch(/Use SQLite WAL mode for concurrent readers/);
  });

  it("adds phren:supersedes annotation to the new finding", () => {
    addFindingToFile(tmp.path, PROJECT, "Cache responses at the CDN layer");
    addFindingToFile(tmp.path, PROJECT, "Cache responses at the CDN layer with stale-while-revalidate", {
      supersedes: "Cache responses at the CDN layer",
    });
    const content = fs.readFileSync(findingsPath(), "utf-8");
    expect(content).toMatch(/phren:supersedes/);
  });

  it("readFindings marks exactly the old finding as superseded", () => {
    addFindingToFile(tmp.path, PROJECT, "Original insight about retries");
    addFindingToFile(tmp.path, PROJECT, "Updated insight about retries with exponential backoff", {
      supersedes: "Original insight about retries",
    });
    const result = readFindings(tmp.path, PROJECT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const superseded = result.data.filter((f) => f.supersededBy);
    expect(superseded).toHaveLength(1);
    expect(superseded[0].text).toContain("Original insight about retries");
    // The new finding should have supersedes set
    const superseding = result.data.filter((f) => f.supersedes);
    expect(superseding.length).toBeGreaterThan(0);
  });
});
