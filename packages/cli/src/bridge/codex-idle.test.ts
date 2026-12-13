import { readFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { hookRequest } from "./client.js";
import { listLiveSessions } from "./hand-off.js";
import { objects, type Json } from "./protocol.js";
import { workspacesReader } from "./server-routes.js";
import { noteTurn } from "./turn-records.js";
import { TabActivityStore } from "./tab-activity.js";

const session = "aaaaaaaa-1111-4111-8111-111111111111";
vi.mock("./session-activity.js", async original => ({ ...await original<object>(),
  codexScreen: async () => { await new Promise(resolve => setTimeout(resolve, 150)); return ""; },
}));
vi.mock("./client.js", async original => ({ ...await original<object>(), hookRequest: vi.fn() }));
vi.mock("./herdr.js", async original => ({ ...await original<object>(), paneChatState: async () => ({ sessionId: session }) }));

it("uses live Codex rollout events for idleFor during a two-hour turn and keeps newer pane activity", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "phren-codex-idle-"));
  vi.stubEnv("PHREN_BRIDGE_HOME", root);
  vi.stubEnv("CODEX_HOME", root);
  const now = Date.parse("2026-12-11T12:00:00Z");
  vi.useFakeTimers({ now, toFake: ["Date"] });
  try {
    const folder = path.join(root, "sessions/2026/12/11");
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, `rollout-test-${session}.jsonl`);
    const event = (seconds: number) => JSON.stringify({ timestamp: new Date(now - seconds * 1000).toISOString(),
      type: "event_msg", payload: { type: "token_count" } }) + "\n";
    await writeFile(file, event(40));
    const snapshot = JSON.parse(readFileSync(new URL("./fixtures/herdr/0.9.1/snapshot.json", import.meta.url), "utf8")).result.snapshot as Json;
    const pane = objects(snapshot.panes).find(row => row.pane_id === "w13:p2")!;
    pane.agent = "codex";
    pane.agent_status = "unknown";
    objects(snapshot.tabs).find(row => row.tab_id === pane.tab_id)!.agent_status = "unknown";
    let changed = now - 7_200_000;
    const tabActivity = new TabActivityStore(path.join(root, "activity.json"), () => new Date(changed));
    const read = workspacesReader({ modules: { has: () => false } as never, info: {} as never,
      agentHooks: { overview: { renew() {} }, pendingPanes: () => new Set<string>() } as never,
      journal: { record: async () => {} } as never, tabActivity, contextUsage: { read: async () => new Map() } as never });
    const live = async () => {
      const overview = await read("default", snapshot, false);
      vi.mocked(hookRequest).mockImplementation(async route => route === "/v1/workspaces?fleet=1" ? overview : {});
      return (await listLiveSessions({ store: null })).sessions.find(row => row.target?.pane === pane.pane_id);
    };
    expect(await live()).toMatchObject({ status: "working", idleFor: 40 });
    await appendFile(file, event(8) + "partial");
    expect(await live()).toMatchObject({ status: "working", idleFor: 8 });
    changed = now - 2000;
    pane.state_change_seq = 98765;
    expect(await live()).toMatchObject({ status: "working", idleFor: 2 });
    // A missed Stop needs the rollout, even when the terminal read takes
    // longer than the 100 ms stream enrichment window.
    delete pane.agent;
    await noteTurn("default", String(pane.pane_id), { event: "UserPromptSubmit", input: "owner", dispatch: "aaaaaaaa-1111-4111-8111-111111111112",
      terminal: String(pane.terminal_id), source: "codex", session, at: now - 7_200_000 });
    expect(await live()).toMatchObject({ status: "working" });
    expect(pane.agent).toBeUndefined();
    await appendFile(file, "\n" + JSON.stringify({ timestamp: new Date(now - 3000).toISOString(),
      type: "event_msg", payload: { type: "task_complete" } }) + "\n");
    expect(await live()).toMatchObject({ status: "done", idleFor: 2 });
    await tabActivity.flush();
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
