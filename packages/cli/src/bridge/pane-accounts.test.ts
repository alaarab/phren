import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nativeClaudeTranscript } from "./fanouts.js";
import { notePaneTranscript, paneAccount, paneAccountKey, recordPaneAccount } from "./pane-accounts.js";
import { transcriptLine, transcriptSize } from "./prompt-deliveries.js";
import { targetTranscriptPath, transcriptAccount, transcriptPath } from "./transcripts.js";

const session = "bbbbbbbb-1111-4111-8111-111111111111";
const shared = "cccccccc-1111-4111-8111-111111111111";
let home: string;
const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };

async function transcript(dir: string, id: string) {
  const folder = path.join(home, dir, "projects", "-repo"); await mkdir(folder, { recursive: true });
  const file = path.join(folder, `${id}.jsonl`); await writeFile(file, "{}\n");
  return file;
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "phren-accounts-"));
  home = await (await import("node:fs/promises")).realpath(home);
  process.env.HOME = home; delete process.env.CLAUDE_CONFIG_DIR;
  await mkdir(path.join(home, ".claude"), { recursive: true });
  await mkdir(path.join(home, ".claude-work"), { recursive: true });
  await writeFile(path.join(home, ".claude-work", ".claude.json"), "{}");
});
afterEach(async () => {
  for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  await rm(home, { recursive: true, force: true });
});

describe("Claude transcripts across accounts", () => {
  it("finds a session in a second home and names its account", async () => {
    const file = await transcript(".claude-work", session);
    expect(await transcriptPath("claude", session)).toBe(file);
    expect(transcriptAccount(file)).toMatchObject({ id: "work", label: "Work" });
    expect(await nativeClaudeTranscript(file, session)).toBe(file);
  });

  it("treats a session id in two homes as ambiguous unless the pane's account is known", async () => {
    await transcript(".claude", shared);
    const work = await transcript(".claude-work", shared);
    await expect(transcriptPath("claude", shared)).rejects.toThrow("not available");
    expect(await transcriptPath("claude", shared, "work")).toBe(work);
  });

  it("settles it from the account the pane was launched with", async () => {
    await transcript(".claude", shared);
    const work = await transcript(".claude-work", shared);
    recordPaneAccount(paneAccountKey("srv", "p9"), "work");
    expect(await targetTranscriptPath({ server: "srv", pane: "p9", source: "claude", session: shared })).toBe(work);
    await expect(targetTranscriptPath({ server: "srv", pane: "other", source: "claude", session: shared })).rejects.toThrow("not available");
  });
});

it("follows a typed message in the transcript of the pane's account when two homes hold the conversation", async () => {
  await transcript(".claude", shared);
  await writeFile(await transcript(".claude-work", shared), "{}\n{}\n");
  recordPaneAccount(paneAccountKey("srv", "p8"), "work");
  expect(await transcriptSize({ source: "claude", session: shared, server: "srv", pane: "p8" })).toBe(6);
  expect(await transcriptLine({ source: "claude", session: shared, server: "srv", pane: "p8" }, 3)).toBe(1);
});

describe("a pane's account", () => {
  it("comes from the transcript path, else the recorded launch", async () => {
    const key = paneAccountKey("default", "w1:p1");
    expect(paneAccount(key, "t1")).toBeUndefined();
    recordPaneAccount(key, "work", "t1");
    expect(paneAccount(key, "t1")).toMatchObject({ id: "work" });
    notePaneTranscript(key, path.join(home, ".claude", "projects", "-repo", `${session}.jsonl`), "t1");
    expect(paneAccount(key, "t1")).toMatchObject({ id: "default", label: "Claude" });
    // A new terminal in the same pane id forgets it.
    expect(paneAccount(key, "t2")).toBeUndefined();
  });
});
