import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
