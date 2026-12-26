import * as fs from "fs";
import * as path from "path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initTestPhrenRoot, setupIsolatedCliEnv, writeFile } from "../test-helpers.js";
import { handleHookPrompt } from "../cli/hooks.js";
import { handleExtractMemories } from "../cli/extract.js";
import { sessionMarker } from "../shared.js";
import { flushEntryScores, getQualityMultiplier, recordFeedback } from "./scores.js";

const fault = vi.hoisted(() => ({ file: "", write: false }));
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return { ...actual, writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
    if (fault.write && String(args[0]).includes(".tmp-")) {
      fault.write = false;
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
    return actual.writeFileSync(...args);
  }, readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
    if (args[0] === fault.file) {
      fault.file = "";
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return actual.readFileSync(...args);
  } };
});

// A synthetic checkout with no commits to mine.
vi.mock("../utils.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../utils.js")>(),
  runGit: (cwd: string, args: string[]) => args[0] === "rev-parse" ? cwd : "",
}));

let env: ReturnType<typeof setupIsolatedCliEnv>;
let root: string;
const runtime = (name: string) => path.join(root, ".runtime", name);
const scores = () => runtime("memory-scores.json");
const journal = () => runtime("scores.jsonl");
const prior = { impressions: 8, helpful: 2, explicitHelpful: 2, repromptPenalty: 0, regressionPenalty: 0, lastUsedAt: "2025-01-01" };

beforeEach(() => {
  env = setupIsolatedCliEnv("prompt-bookkeeping-");
  root = env.phrenDir;
  for (const [key, value] of Object.entries(env.env())) vi.stubEnv(key, value);
  for (const key of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(key, env.rootDir);
  vi.stubEnv("PHREN_FEDERATION_PATHS", "");
  vi.stubEnv("PHREN_FEATURE_NATIVE_MEMORY", "off");
  vi.stubEnv("PHREN_FEATURE_GH_MINING", "0");
  vi.stubEnv("PHREN_PROACTIVITY_FINDINGS", "high");
  vi.stubEnv("PHREN_PROFILE", "work");
  vi.stubEnv("PHREN_CLANKER", "off");
  initTestPhrenRoot(root);
  writeFile(path.join(root, "profiles/work.yaml"), "name: work\nprojects: [alpha]\n");
  writeFile(path.join(root, "alpha/FINDINGS.md"), "# Findings\n\n- The quokka exporter writes zebrafish manifests nightly.\n");
});

afterEach(() => {
  fault.file = "";
  fault.write = false;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  env.cleanup();
});

it("rereads feedback during automatic extraction after a one-shot ranking failure", async () => {
  const other = { ...prior, regressionPenalty: 3, explicitRegression: 3 };
  writeFile(scores(), JSON.stringify({ schemaVersion: 1, entries: { sample: prior, other } }));
  recordFeedback(root, "sample", "helpful", undefined, "explicit");
  fault.file = scores();
  getQualityMultiplier(root, "sample");
  expect(fault.file).toBe("");
  await handleExtractMemories("alpha", env.rootDir, true, "sample", "hook");
  expect(fs.readFileSync(journal(), "utf8")).toBe("");
  flushEntryScores(root);
  const { entries } = JSON.parse(fs.readFileSync(scores(), "utf8"));
  expect(entries.other).toEqual(other);
  expect(entries.sample).toMatchObject({ impressions: 8, helpful: 3, explicitHelpful: 3 });
  expect(getQualityMultiplier(root, "sample")).toBeCloseTo(1.45);
});

it.each(["busy", "invalid", "unwritable"])("preserves the journal when the score file is %s during flush", mode => {
  const original = mode === "invalid" ? '{"entries":false}' : JSON.stringify({ sample: prior });
  writeFile(scores(), original);
  recordFeedback(root, "sample", "regression");
  const pending = fs.readFileSync(journal(), "utf8");
  if (mode === "busy") fault.file = scores();
  if (mode === "unwritable") fault.write = true;
  expect(() => flushEntryScores(root)).toThrow();
  expect(fs.readFileSync(scores(), "utf8")).toBe(original);
  expect(fs.readFileSync(journal(), "utf8")).toBe(pending);
  writeFile(scores(), JSON.stringify({ sample: prior }));
  flushEntryScores(root);
  expect(JSON.parse(fs.readFileSync(scores(), "utf8")).entries.sample.regressionPenalty).toBe(1);
});

it.each(["runtime-health.json", "scores.jsonl"])("prints the same memory without waiting for %s", async name => {
  vi.stubEnv("PHREN_FEATURE_AUTO_EXTRACT", "0");
  vi.stubEnv("PHREN_FILE_LOCK_MAX_WAIT_MS", "1000");
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("unexpected exit"); });
  const input = vi.spyOn(process, "stdin", "get");
  const ask = async (session: string) => {
    writeFile(sessionMarker(root, `noticed-${session}`), "");
    input.mockReturnValue(Readable.from([JSON.stringify({
      prompt: "quokka exporter zebrafish manifests", session_id: session,
    })]) as typeof process.stdin);
    output.mockClear();
    await handleHookPrompt();
    return output.mock.calls.flat().join("\n").match(/<phren-context>[\s\S]*?<\/phren-context>/)?.[0];
  };
  const expected = await ask("before");
  expect(expected).toContain("zebrafish manifests");
  const owner = `${process.pid}\n${Date.now()}`;
  writeFile(runtime(name + ".lock"), owner);
  const wait = vi.spyOn(Atomics, "wait");
  expect(await ask("during")).toBe(expected);
  expect(wait).not.toHaveBeenCalled();
  expect(fs.readFileSync(runtime(name + ".lock"), "utf8")).toBe(owner);
});
