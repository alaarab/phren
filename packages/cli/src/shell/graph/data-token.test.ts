import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryScoresFile, memoryUsageLogFile, runtimeFile, runtimeHealthFile, writeRootManifest } from "../../shared.js";
import { graphDataToken } from "./controller.js";

let store: string;

describe("graphDataToken", () => {
  beforeEach(() => {
    store = fs.mkdtempSync(path.join(os.tmpdir(), "phren-graph-token-"));
    writeRootManifest(store, { version: 1, installMode: "shared", syncMode: "managed-git" });
    fs.mkdirSync(path.join(store, "api"));
    fs.writeFileSync(path.join(store, "api", "FINDINGS.md"), "# api\n\n- first finding\n");
  });
  afterEach(() => fs.rmSync(store, { recursive: true, force: true }));

  it("ignores the logs each prompt appends to", () => {
    const before = graphDataToken(store);
    for (const file of [memoryUsageLogFile(store), runtimeFile(store, "audit.log"), runtimeHealthFile(store)]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, "{}\n");
      expect(graphDataToken(store)).toBe(before);
    }
  });

  it("tracks edits to existing journals in primary and federated projects", () => {
    const team = path.join(store, ".team");
    fs.mkdirSync(path.join(team, "api"), { recursive: true });
    const findings = path.join(team, "api", "FINDINGS.md");
    fs.writeFileSync(findings, "# api\n");
    vi.stubEnv("PHREN_FEDERATION_PATHS", team);
    try {
      const before = graphDataToken(store);
      fs.appendFileSync(findings, "- new finding\n");
      expect(graphDataToken(store)).not.toBe(before);
      for (const root of [store, team]) {
        const journal = path.join(root, "api", "journal");
        fs.mkdirSync(journal);
        const file = path.join(journal, "entries.md");
        fs.writeFileSync(file, "- first\n");
        const token = graphDataToken(store);
        fs.appendFileSync(file, "- second\n");
        expect(graphDataToken(store)).not.toBe(token);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it("changes with findings and scores", () => {
    const before = graphDataToken(store);
    fs.appendFileSync(path.join(store, "api", "FINDINGS.md"), "- second finding\n");
    const edited = graphDataToken(store);
    expect(edited).not.toBe(before);
    const scores = memoryScoresFile(store);
    fs.mkdirSync(path.dirname(scores), { recursive: true });
    fs.writeFileSync(scores, "{}");
    expect(graphDataToken(store)).not.toBe(edited);
  });
});
