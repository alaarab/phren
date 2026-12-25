import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordBriefArrival, writeLaunchBrief } from "./launch-brief.js";
import type { Target } from "./protocol.js";
import { recordTitle } from "./session-activity.js";
import { forgetDispatchedNames } from "./session-names.js";
import { nextTurn } from "./turn-records.js";

const session = "00000003-1111-4111-8111-111111111111", other = "00000004-1111-4111-8111-111111111111", dispatch = "sample-dispatch-1";
const target: Target = { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", source: "claude", session };

describe("the name of a dispatched session taken up again in another terminal", () => {
  let root: string, transcript: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "phren-names-"));
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(root, "bridge")); vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(root, "claude")); vi.stubEnv("HOME", root);
    forgetDispatchedNames();
    transcript = path.join(root, "claude", "projects", "-sample", `${session}.jsonl`);
    await mkdir(path.dirname(transcript), { recursive: true });
    await writeFile(transcript, JSON.stringify({ type: "ai-title", aiTitle: "Bridge brief", sessionId: session }) + "\n");
    await writeLaunchBrief({ id: dispatch, text: "Do the sample work." }, undefined, "parser-checks");
    await recordBriefArrival(dispatch, "SessionStart", target);
  });
  afterEach(async () => { vi.unstubAllEnvs(); forgetDispatchedNames(); await rm(root, { recursive: true, force: true }); });

  const resumed = nextTurn(undefined, { event: "SessionStart", terminal: "term_new", source: "claude", session });
  const names = { harnessTitle: "Bridge brief", tabLabel: "2", workspaceLabel: "sample", fallbackLabel: "2" };

  it("is its dispatch label, with or without a record in the new terminal", async () => {
    expect(await recordTitle(resumed, names)).toBe("parser-checks");
    expect(await recordTitle(undefined, { ...names, source: "claude", session })).toBe("parser-checks");
  });

  it("is a person's later rename, of the pane or in Claude itself", async () => {
    expect(await recordTitle(resumed, { ...names, paneLabel: "Tide charts" })).toBe("Tide charts");
    await appendFile(transcript, JSON.stringify({ type: "custom-title", customTitle: "Harbor map", sessionId: session }) + "\n");
    expect(await recordTitle(undefined, { ...names, source: "claude", session })).toBe("Harbor map");
  });

  it("stays the harness's own title for a conversation no dispatch started", async () => {
    expect(await recordTitle(undefined, { ...names, source: "claude", session: other })).toBe("Bridge brief");
    expect(await recordTitle(undefined, { ...names, source: "codex", session })).toBe("Bridge brief");
    expect(await recordTitle(undefined, names)).toBe("Bridge brief");
  });
});
