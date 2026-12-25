import { readFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetPaneStatus } from "./pane-status.js";
import { TurnQueue } from "./turn-queue.js";
import { object, objects, type Json, type Target } from "./protocol.js";
import { setTerminalProvider, terminalProvider } from "./terminal.js";

const sessions: Record<string, string> = {
  "w13:p2": "00000001-1111-4111-8111-111111111111", "w1P:p1": "00000002-1111-4111-8111-111111111111",
  "w1P:p2": "00000003-1111-4111-8111-111111111111", "w1S:p1": "00000004-1111-4111-8111-111111111111",
};
vi.mock("./herdr.js", async importOriginal => ({ ...await importOriginal<object>(), paneChatState: async (_server: string, pane: Json) => ({ sessionId: sessions[String(pane.pane_id)] }) }));
vi.mock("./steps.js", () => ({ modelAndActivity: async () => undefined, currentStep: async () => ({ text: "stale step" }) }));
// Two Codex subagents run under the Codex pane, one Claude sub-agent under
// w1P:p1 (plus one finished), nothing under the others.
vi.mock("./transcripts.js", async importOriginal => ({ ...await importOriginal<object>(),
  childAgentTree: async (source: string, session: string) => source === "codex" ? [{ state: "running", provider: "codex", children: [] }, { state: "running", provider: "codex", children: [] }]
    : session === sessions["w1P:p1"] ? [{ state: "running", provider: "claude", children: [] }, { state: "completed", provider: "claude", children: [] }] : [] }));
// What each Claude transcript's tail says its ended turn still awaits.
const awaited: Record<string, number | undefined> = {};
const stalledReads = new Set<string>();
vi.mock("./schedule-watch.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./schedule-watch.js")>();
  return { ...actual, readFinalTurn: async (source: string, session: string) => source === "opencode" ? actual.readFinalTurn(source, session)
    : stalledReads.has(session) ? new Promise<never>(() => {}) : ({ completed: true, ...(awaited[session] ? { awaited: awaited[session] } : {}) }) };
});

const { effectiveStatusRows, workspacesReader, OVERVIEW_ENRICH_BUDGET_MS } = await import("./server-routes.js");
const { noteTurn } = await import("./turn-records.js");
const { markSessionSeen, setSessionPin } = await import("./session-seen.js");
const { TabActivityStore, tabActivityKey } = await import("./tab-activity.js");
const { writeLaunchBrief } = await import("./launch-brief.js");
const transcripts = await import("./transcripts.js");
const { TranscriptReader } = transcripts;
const recorded = JSON.parse(readFileSync(new URL("./fixtures/herdr/0.9.1/snapshot.json", import.meta.url), "utf8")).result.snapshot as Json;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "phren-session-status-"));
  vi.stubEnv("PHREN_BRIDGE_HOME", root);
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(root, "claude"));
  stalledReads.clear();
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

const dispatchId = "40000000-0000-4000-8000-000000000001";
const read = (snapshot: Json, turnQueue?: TurnQueue) => workspacesReader({
  turnQueue,
  modules: { has: () => false } as never, info: {} as never,
  agentHooks: { overview: { renew() {} }, pendingPanes: () => new Set<string>() } as never,
  journal: { record: async () => {} } as never, tabActivity: { observe: async () => ({ generation: 0, stamps: new Map() }), recordStatus: async () => new Map() } as never,
  contextUsage: { read: async () => new Map() } as never,
})("default", snapshot, false);
const tabOf = (answer: Json, pane: string, snapshot: Json) => {
  const tab = objects(snapshot.panes).find(p => p.pane_id === pane)!.tab_id;
  return objects(answer.groups).flatMap(group => objects(group.children)).find(child => child.id === tab)!;
};
const turn = (pane: string, terminal: string, events: Array<[string, Partial<Parameters<typeof noteTurn>[2]>?]>) =>
  events.reduce((previous, [event, extra]) => previous.then(() => noteTurn("default", pane, { event, input: "owner", terminal, source: "claude", session: sessions[pane], ...extra }).then(() => undefined)), Promise.resolve());

describe("session rows on a computer with background work and dispatched workers", () => {
  it("shares a background dialog read across overviews and restores idle after dismissal", async () => {
    resetPaneStatus();
    const snapshot = structuredClone(recorded);
    const id = "w13:p2", pane = objects(snapshot.panes).find(row => row.pane_id === id)!;
    pane.agent_status = "idle";
    objects(snapshot.tabs).find(tab => tab.tab_id === pane.tab_id)!.agent_status = "idle";
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let finish!: (screen: string) => void;
    const pending = new Promise<string>(resolve => { finish = resolve; });
    const screen = vi.fn(async () => pending);
    const restore = setTerminalProvider({ ...terminalProvider(), readScreen: async (_, key) => key === id ? screen() : "" });
    const status = async () => tabOf(await read(snapshot), id, snapshot).agentStatus;
    const deadline = setTimeout(() => finish("timeout"), 1_500);
    try {
      await effectiveStatusRows("default", snapshot);
      expect(screen).not.toHaveBeenCalled();
      expect(await Promise.all([status(), status()])).toEqual(["idle", "idle"]);
      expect(screen).toHaveBeenCalledTimes(1);
      finish("Setup\nEsc to close");
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(await status()).toBe("blocked");
      now += 29_999;
      expect(await status()).toBe("blocked");
      expect(screen).toHaveBeenCalledTimes(1);
      screen.mockResolvedValue("────\n❯ \n────");
      now++;
      await status();
      expect(await status()).toBe("idle");
      expect(screen).toHaveBeenCalledTimes(2);
    } finally { clearTimeout(deadline); finish(""); restore(); resetPaneStatus(); }
  });

  it("shows an idle tab whose Stop left background tasks as working, and names a dispatched worker by its label", async () => {
    const snapshot = structuredClone(recorded);
    const panes = objects(snapshot.panes);
    const byId = (id: string) => panes.find(p => p.pane_id === id)!;
    byId("w1P:p2").title = "Read and follow the brief in /home/a/bridge/briefs/x/brief.md";
    byId("w1S:p1").title = "Brief d35c6189";
    await turn("w1P:p1", String(byId("w1P:p1").terminal_id), [["UserPromptSubmit"], ["Stop", { background: 7 }]]);
    await turn("w1P:p2", String(byId("w1P:p2").terminal_id), [["UserPromptSubmit", { dispatch: dispatchId }], ["Stop", { background: 0 }]]);
    await turn("w13:p2", String(byId("w13:p2").terminal_id), [["UserPromptSubmit"], ["Stop", { background: 3 }], ["UserPromptSubmit"]]);
    await writeLaunchBrief({ id: dispatchId, text: "Do it" }, Date.now(), "parser checks");
    awaited[sessions["w1P:p1"]] = 3;

    const answer = await read(snapshot);
    const idleWithBackground = tabOf(answer, "w1P:p1", snapshot);
    // Of the Stop's 7, three shells are awaited; the running sub-agent adds one.
    expect(idleWithBackground).toMatchObject({ agentStatus: "working", backgroundTasks: 4, runningChildren: 1 });
    expect(idleWithBackground).not.toHaveProperty("currentStep");
    // A finished dispatched worker with nothing pending stays done, under its label.
    const worker = tabOf(answer, "w1P:p2", snapshot);
    expect(worker).toMatchObject({ agentStatus: "done", title: "parser checks" });
    expect(worker).not.toHaveProperty("backgroundTasks");
    // A new prompt after the Stop: the turn is live, its old count does not apply.
    expect(tabOf(answer, "w13:p2", snapshot)).not.toHaveProperty("backgroundTasks");
    // Codex subagents keep an idle Codex session working; the brief-id title falls back to the workspace label.
    const codex = tabOf(answer, "w1S:p1", snapshot);
    expect(codex).toMatchObject({ agentStatus: "working", backgroundTasks: 2, title: "worker" });
    expect(codex).not.toHaveProperty("currentStep");
  });

  it("keeps an unanswered owner prompt working when the terminal snapshot says idle", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w13:p2")!;
    pane.agent_status = "idle";
    objects(snapshot.tabs).find(tab => tab.tab_id === pane.tab_id)!.agent_status = "idle";
    awaited[sessions["w13:p2"]] = undefined;
    await turn("w13:p2", String(pane.terminal_id), [["UserPromptSubmit"]]);
    const row = tabOf(await read(snapshot), "w13:p2", snapshot);
    // The overview uses the same resolver as the transcript/status streams.
    expect(row).toMatchObject({ agentStatus: "working" });
    expect(row).not.toHaveProperty("completion");
  });

  it("moves statusSince between disconnected overview reads while the raw status stays idle", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w13:p2")!;
    pane.agent_status = "idle";
    objects(snapshot.tabs).find(tab => tab.tab_id === pane.tab_id)!.agent_status = "idle";
    awaited[sessions["w13:p2"]] = undefined;
    let now = new Date("2026-09-15T10:00:00Z");
    const tabActivity = new TabActivityStore(path.join(root, "tab-activity.json"), () => now);
    const reader = workspacesReader({
      modules: { has: () => false } as never, info: {} as never,
      agentHooks: { overview: { renew() {} }, pendingPanes: () => new Set<string>() } as never,
      journal: { record: async () => {} } as never, tabActivity,
      contextUsage: { read: async () => new Map() } as never,
    });
    const sample = async () => {
      const { generation } = await tabActivity.observe("default", snapshot);
      await tabActivity.recordStatus("default", await effectiveStatusRows("default", snapshot), generation);
    };
    // The activity timer initializes a row that no overview has seen yet.
    await sample();
    const idle = tabOf(await reader("default", snapshot, false), "w13:p2", snapshot);
    expect(idle).toMatchObject({ agentStatus: "idle", statusSince: now.toISOString() });
    // The turn's Stop leaves one awaited shell running; Herdr still says idle.
    await turn("w13:p2", String(pane.terminal_id), [["UserPromptSubmit"], ["Stop", { background: 1 }]]);
    awaited[sessions["w13:p2"]] = 1;
    now = new Date(now.getTime() + 60_000);
    // No overview is open: the activity timer alone must notice the row working.
    await sample();
    const startedAt = now;
    // Reopen much later: the overview must keep the earlier sampling time.
    now = new Date(now.getTime() + 120_000);
    const working = tabOf(await reader("default", snapshot, false), "w13:p2", snapshot);
    expect(working).toMatchObject({ agentStatus: "working", backgroundTasks: 1, statusSince: startedAt.toISOString() });
    // A raw activity sample while working must not move the status clock.
    now = new Date(now.getTime() + 30_000);
    await tabActivity.observe("default", snapshot);
    expect(tabOf(await reader("default", snapshot, false), "w13:p2", snapshot).statusSince).toBe(startedAt.toISOString());
    // The shell finishes with no overview open: the timer records idle again.
    awaited[sessions["w13:p2"]] = undefined;
    now = new Date(now.getTime() + 60_000);
    await sample();
    const finishedAt = now;
    now = new Date(now.getTime() + 120_000);
    const finished = tabOf(await reader("default", snapshot, false), "w13:p2", snapshot);
    expect(finished).toMatchObject({ agentStatus: "idle", statusSince: finishedAt.toISOString() });
  });

  it("bounds status sampling when a transcript read never resolves", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w13:p2")!;
    pane.agent_status = "idle";
    objects(snapshot.tabs).find(tab => tab.tab_id === pane.tab_id)!.agent_status = "idle";
    await turn("w13:p2", String(pane.terminal_id), [["UserPromptSubmit"], ["Stop", { background: 1 }]]);
    awaited[sessions["w13:p2"]] = 1;
    stalledReads.add(sessions["w13:p2"]);
    const tabKey = tabActivityKey(pane.workspace_id, pane.tab_id);
    let now = new Date("2026-09-15T10:00:00Z");
    const store = new TabActivityStore(path.join(root, "tab-activity.json"), () => now);
    const working = structuredClone(snapshot), workingPane = objects(working.panes).find(p => p.pane_id === "w13:p2")!;
    workingPane.agent_status = "working";
    objects(working.tabs).find(tab => tab.tab_id === workingPane.tab_id)!.agent_status = "working";
    const baseline = await store.observe("default", working);
    await store.recordStatus("default", [{ workspace: pane.workspace_id, tab: pane.tab_id, status: "working" }], baseline.generation);
    const { generation } = await store.observe("default", snapshot);
    const started = Date.now();
    const rows = await effectiveStatusRows("default", snapshot, 25);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(rows.some(row => row.tab === pane.tab_id)).toBe(false);
    await store.recordStatus("default", rows, generation);
    // The unresolved row keeps its last known status rather than raw idle.
    now = new Date("2026-09-15T10:01:00Z");
    const later = await store.observe("default", snapshot);
    expect((await store.recordStatus("default", [{ workspace: pane.workspace_id, tab: pane.tab_id, status: "idle" }], later.generation)).get(tabKey)?.statusSince).toBe(now.toISOString());
  });

  it("keeps the newer status when an older overview finishes enrichment last", async () => {
    let now = new Date("2026-09-15T10:00:00Z");
    const tabActivity = new TabActivityStore(path.join(root, "tab-activity.json"), () => now);
    let gated = false;
    const gates: Array<() => void> = [];
    const reader = workspacesReader({
      modules: { has: () => false } as never, info: {} as never,
      agentHooks: { overview: { renew() {} }, pendingPanes: () => new Set<string>() } as never,
      journal: { record: () => gated ? new Promise<void>(resolve => { gates.push(resolve); }) : Promise.resolve() } as never,
      tabActivity, contextUsage: { read: async () => new Map() } as never,
    });
    const snapshotWith = (status: string) => {
      const snap = structuredClone(recorded);
      const pane = objects(snap.panes).find(p => p.pane_id === "w13:p2")!;
      pane.agent_status = status;
      objects(snap.tabs).find(tab => tab.tab_id === pane.tab_id)!.agent_status = status;
      return snap;
    };
    const waitForGates = async (count: number) => {
      for (let i = 0; i < 200 && gates.length < count; i++) await new Promise(resolve => setTimeout(resolve, 5));
      expect(gates.length).toBeGreaterThanOrEqual(count);
    };
    const working = snapshotWith("working"), waiting = snapshotWith("waiting");
    await reader("default", working, false);
    gated = true;
    const older = reader("default", working, false);
    await waitForGates(1);
    const newer = reader("default", waiting, false);
    await waitForGates(2);
    now = new Date("2026-09-15T10:01:00Z");
    gates[1]();
    expect(tabOf(await newer, "w13:p2", waiting).statusSince).toBe("2026-09-15T10:01:00.000Z");
    // The older working overview finishes last and must not overwrite waiting.
    now = new Date("2026-09-15T10:02:00Z");
    gates[0]();
    await older;
    gated = false;
    now = new Date("2026-09-15T10:03:00Z");
    expect(tabOf(await reader("default", waiting, false), "w13:p2", waiting)).toMatchObject({
      agentStatus: "waiting", statusSince: "2026-09-15T10:01:00.000Z" });
  });

  it("replaces the Stop count when a slow lookup finds only finished helpers", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    snapshot.panes = [pane];
    snapshot.tabs = objects(snapshot.tabs).filter(tab => tab.tab_id === pane.tab_id);
    await turn("w1P:p2", String(pane.terminal_id), [["UserPromptSubmit"], ["Stop", { background: 2 }]]);
    vi.spyOn(transcripts, "childAgentTree").mockImplementation(async () => {
      // Later than effectivePaneEvidence's 100 ms, inside the overview budget.
      await new Promise<void>(resolve => setTimeout(resolve, 300));
      return (["completed", "failed"] as const).map((state, i) => ({
        id: String(i).repeat(32), path: "Review", callId: String(i), provider: "claude" as const,
        state, children: [],
      }));
    });
    const answer = await read(snapshot);
    const row = tabOf(answer, "w1P:p2", snapshot);
    expect(row).toMatchObject({ agentStatus: "done", runningChildren: 0, childProviders: [] });
    expect(row).not.toHaveProperty("backgroundTasks");
    expect(answer.working).toBe(0);
  });

  it("does not keep a session working for shells left over from earlier exchanges", async () => {
    // plugin-builder on the Mini, 2026-09-29: 6 shells running, the turn done, nobody waiting.
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w13:p2")!;
    pane.agent_status = "idle";
    objects(snapshot.tabs).find(tab => tab.tab_id === pane.tab_id)!.agent_status = "idle";
    await turn("w13:p2", String(pane.terminal_id), [["UserPromptSubmit"], ["Stop", { background: 6 }]]);
    awaited[sessions["w13:p2"]] = undefined;
    const tab = tabOf(await read(snapshot), "w13:p2", snapshot);
    expect(tab.agentStatus).not.toBe("working");
    expect(tab).not.toHaveProperty("backgroundTasks");
    // One build started since the owner's last prompt is still counted.
    awaited[sessions["w13:p2"]] = 1;
    expect(tabOf(await read(snapshot), "w13:p2", snapshot)).toMatchObject({ agentStatus: "working", backgroundTasks: 1 });
  });

  it("carries what a finished turn said last, and nothing while a turn runs", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    await turn("w1P:p2", String(pane.terminal_id), [["UserPromptSubmit"], ["Stop", { reply: "Tests pass. **Merge** it?" }]]);
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).lastReply).toBe("Tests pass. Merge it?");
    await turn("w1P:p2", String(pane.terminal_id), [["UserPromptSubmit"]]);
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot)).not.toHaveProperty("lastReply");
  });

  it("shows the wait and reply from an ended OpenCode turn's transcript", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    pane.agent = "opencode";
    const session = sessions["w1P:p2"], folder = path.join(root, ".runtime", "sessions");
    vi.stubEnv("PHREN_PATH", root);
    await mkdir(folder, { recursive: true });
    const busyAt = "2026-11-26T12:00:01.000Z", idleAt = "2026-11-26T12:00:02.000Z";
    const reply = "PR #940 is up. Waiting on CI for #940.";
    await writeFile(path.join(folder, "opencode-status-41.json"), JSON.stringify({ status: "idle", session, at: idleAt, busyAt, idleAt }));
    const message = { role: "assistant", content: [{ type: "text", text: reply }] };
    const row = { seq: 1, time: idleAt, type: "assistant/message", data: { message, stop_reason: "end_turn" } };
    await writeFile(path.join(folder, `opencode-${session}.events.jsonl`), JSON.stringify(row) + "\n");
    const restore = setTerminalProvider({ ...terminalProvider(), processes: async () => ({ foregroundPids: [41] }) });
    try {
      expect(tabOf(await read(snapshot), "w1P:p2", snapshot)).toMatchObject({ waiting: "ci", lastReply: reply });
    } finally { restore(); }
  });

  it("keeps an owner question in the reply and suppresses its CI wait", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    const reply = "Waiting on CI for #940. Should I merge it?";
    await turn("w1P:p2", String(pane.terminal_id), [["UserPromptSubmit"], ["Stop", { reply }]]);
    const tab = tabOf(await read(snapshot), "w1P:p2", snapshot);
    expect(tab.lastReply).toBe(reply);
    expect(tab).not.toHaveProperty("waiting");
  });

  it("keeps the reply when a working tab's ended turn has background work", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    pane.agent_status = "working";
    objects(snapshot.tabs).find(tab => tab.tab_id === pane.tab_id)!.agent_status = "working";
    const reply = "The review shell is running.";
    await turn("w1P:p2", String(pane.terminal_id), [["UserPromptSubmit"], ["Stop", { reply, background: 1 }]]);
    awaited[sessions["w1P:p2"]] = 1;
    try {
      expect(tabOf(await read(snapshot), "w1P:p2", snapshot)).toMatchObject({ agentStatus: "working", backgroundTasks: 1, waiting: "background", lastReply: reply });
    } finally { delete awaited[sessions["w1P:p2"]]; }
  });

  it("carries each finished turn's final assistant entry in stream order, and none while a turn runs", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    const terminal = String(pane.terminal_id), at = Date.parse("2026-10-31T10:00:00Z");
    const folder = path.join(root, "claude", "projects", "project");
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, `${sessions["w1P:p2"]}.jsonl`);
    const row = (offset: number, type: string, text: string) => JSON.stringify({ type,
      timestamp: new Date(at + offset).toISOString(), message: { role: type, content: text,
        ...(type === "assistant" ? { stop_reason: "end_turn" } : {}) } }) + "\n";
    await writeFile(file, row(100, "user", "First prompt") + row(800, "assistant", "First answer")
      + JSON.stringify({ type: "progress" }) + "\n");
    await turn("w1P:p2", terminal, [["UserPromptSubmit", { at }]]);
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot)).not.toHaveProperty("completion");
    await turn("w1P:p2", terminal, [["Stop", { at: at + 1_000, reply: "First answer" }]]);
    const fixture = JSON.parse(readFileSync(new URL("../../fixtures/conformance/session-completion.json", import.meta.url), "utf8"));
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).completion).toEqual(fixture.overview.groups[0].children[0].completion);
    expect(await new TranscriptReader(file, "claude").read()).toMatchObject({
      entries: fixture.transcript.entries, totalLines: fixture.transcript.totalLines,
    });
    // A later row must not be attributed to the old Stop during a hook race.
    await appendFile(file, row(2_100, "user", "Second prompt") + row(2_800, "assistant", "Second answer"));
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).completion).toMatchObject({ entry: "1" });
    // A new prompt is unanswered, then the next Stop names a different completion.
    await turn("w1P:p2", terminal, [["UserPromptSubmit", { at: at + 2_000 }]]);
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot)).not.toHaveProperty("completion");
    await turn("w1P:p2", terminal, [["Stop", { at: at + 3_000, reply: "Second answer" }]]);
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).completion).toEqual({ id: `${sessions["w1P:p2"]}:4`, at: new Date(at + 3_000).toISOString(), entry: "4" });
    // Another conversation in the same pane has its own id.
    const original = sessions["w1P:p2"], next = "00000005-1111-4111-8111-111111111111";
    try {
      sessions["w1P:p2"] = next;
      await turn("w1P:p2", terminal, [["UserPromptSubmit", { at: at + 4_000 }], ["Stop", { at: at + 5_000 }]]);
      expect(tabOf(await read(snapshot), "w1P:p2", snapshot).completion).toEqual({ id: `${next}:2`, at: new Date(at + 5_000).toISOString() });
    } finally { sessions["w1P:p2"] = original; }
  });

  it.each(["missing transcript", "no assistant row", "undated row", "undated final row", "earlier turn", "sidechain"])("keeps a completion manual for an unresolved entry: %s", async reason => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    const at = Date.parse("2026-10-31T10:00:00Z");
    if (reason !== "missing transcript") {
      const folder = path.join(root, "claude", "projects", "project");
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, `${sessions["w1P:p2"]}.jsonl`), JSON.stringify({
        type: reason === "no assistant row" ? "user" : "assistant",
        ...(reason.startsWith("undated") ? {} : { timestamp: new Date(at + (reason === "earlier turn" ? -500 : 500)).toISOString() }),
        ...(reason === "sidechain" ? { isSidechain: true } : {}),
        message: { role: reason === "no assistant row" ? "user" : "assistant", content: "Visible text", stop_reason: "end_turn" },
      }) + "\n");
      if (reason === "undated final row") {
        const file = path.join(folder, `${sessions["w1P:p2"]}.jsonl`);
        await writeFile(file, JSON.stringify({ type: "assistant", timestamp: new Date(at + 500).toISOString(),
          message: { role: "assistant", content: "Earlier progress", stop_reason: "end_turn" } }) + "\n"
          + JSON.stringify({ type: "assistant", message: { role: "assistant", content: "Final reply without a timestamp", stop_reason: "end_turn" } }) + "\n");
      }
    }
    await turn("w1P:p2", String(pane.terminal_id), [["UserPromptSubmit", { at }], ["Stop", { at: at + 1_000 }]]);
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).completion).toEqual({
      id: `${sessions["w1P:p2"]}:2`, at: new Date(at + 1_000).toISOString(),
    });
  });

  it.each([
    { authority: "Stop reply", reply: "Finished" },
    { authority: "terminal row marker", reply: undefined },
  ])("requires terminal evidence with $authority when progress and the delayed final reply have identical text", async ({ reply }) => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    const at = Date.parse("2026-10-31T10:00:00Z");
    const folder = path.join(root, "claude", "projects", "project");
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, `${sessions["w1P:p2"]}.jsonl`);
    const row = (offset: number, text: string, final = false) => JSON.stringify({ type: "assistant",
      timestamp: new Date(at + offset).toISOString(), message: { role: "assistant", content: text, ...(final ? { stop_reason: "end_turn" } : {}) } }) + "\n";
    await writeFile(file, row(500, "Finished"));
    await turn("w1P:p2", String(pane.terminal_id), [["UserPromptSubmit", { at }], ["Stop", { at: at + 1_000, reply }]]);
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).completion).toEqual({
      id: `${sessions["w1P:p2"]}:2`, at: new Date(at + 1_000).toISOString(),
    });
    await appendFile(file, row(900, "Finished", true));
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).completion).toMatchObject({ entry: "1" });
  });

  it("preserves completion, seen state and existing metadata while transcript lookup stalls", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    pane.label = "My session";
    await turn("w1P:p2", String(pane.terminal_id), [["UserPromptSubmit"], ["Stop", { reply: "Finished" }]]);
    const id = `${sessions["w1P:p2"]}:2`;
    await markSessionSeen({ server: "default", pane: "w1P:p2", completion: id }, { snapshot: async () => snapshot });
    let started!: () => void, finish!: (file: string) => void;
    const lookupStarted = new Promise<void>(resolve => { started = resolve; });
    const lookup = new Promise<string>(resolve => { finish = resolve; });
    vi.spyOn(transcripts, "targetTranscriptPath").mockImplementationOnce(() => { started(); return lookup; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = read(snapshot);
    await lookupStarted;
    await vi.advanceTimersByTimeAsync(OVERVIEW_ENRICH_BUDGET_MS);
    const tab = tabOf(await pending, "w1P:p2", snapshot);
    expect(tab).toMatchObject({ completion: { id }, seenCompletion: id, title: "My session", lastReply: "Finished" });
    expect(tab.completion).not.toHaveProperty("entry");
    // Release the stalled lookup; its missing file is handled as unresolved.
    finish(path.join(root, "missing.jsonl"));
  });

  it("does not carry a completion for a Stop with no prompt before it", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w13:p2")!;
    await turn("w13:p2", String(pane.terminal_id), [["Stop"]]);
    expect(tabOf(await read(snapshot), "w13:p2", snapshot)).not.toHaveProperty("completion");
  });

  it("carries the completion a client marked seen", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    await turn("w1P:p2", String(pane.terminal_id), [["UserPromptSubmit"], ["Stop"]]);
    const completion = tabOf(await read(snapshot), "w1P:p2", snapshot).completion as { id: string; at: string };
    expect(completion.id).toBe(`${sessions["w1P:p2"]}:2`);
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot)).not.toHaveProperty("seenCompletion");
    await markSessionSeen({ server: "default", pane: "w1P:p2", completion: completion.id }, { snapshot: async () => snapshot });
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).seenCompletion).toBe(completion.id);
  });

  it("uses the Herdr turn and shared labels even if its raw status still says done", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    Object.assign(pane, { terminal_id: "desk/t1b", turn: 4, labels: { "herdr.seen": "4", "herdr.pinned": "1", unrelated: "private" } });
    const row = tabOf(await read(snapshot), "w1P:p2", snapshot);
    expect(row).toMatchObject({ turn: 4, labels: { "herdr.seen": "4", "herdr.pinned": "1" },
      sharedPin: { pane: "w1P:p2", terminal: "desk/t1b", pinned: true }, seenCompletion: object(row.completion).id });
    expect(row.labels).not.toHaveProperty("unrelated");

    // A legacy Stop and its transcript are still present when Core advances.
    const at = Date.parse("2026-10-31T10:00:00Z");
    const folder = path.join(root, "claude", "projects", "project");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, `${sessions["w1P:p2"]}.jsonl`), JSON.stringify({
      type: "assistant", timestamp: new Date(at + 500).toISOString(),
      message: { role: "assistant", content: "Previous reply", stop_reason: "end_turn" },
    }) + "\n");
    await turn("w1P:p2", String(pane.terminal_id), [["UserPromptSubmit", { at }], ["Stop", { at: at + 1_000 }]]);
    pane.turn = 5;
    const next = tabOf(await read(snapshot), "w1P:p2", snapshot);
    expect(object(next.completion).id).not.toBe(object(row.completion).id);
    expect(next).not.toHaveProperty("seenCompletion");
    expect(next.completion).toEqual({ id: object(next.completion).id });
  });

  it("reads the same tmux conversation mark after a pane move and rejects an older completion", async () => {
    const snapshot = { ...structuredClone(recorded), kind: "tmux" } as Json;
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    const deps = { snapshot: async () => snapshot };
    const first = Date.parse("2026-10-31T10:00:00Z");
    await turn("w1P:p2", String(pane.terminal_id), [["UserPromptSubmit", { at: first }], ["Stop", { at: first + 1_000 }]]);
    const row = tabOf(await read(snapshot), "w1P:p2", snapshot);
    const completion = object(row.completion).id;
    expect(completion).toEqual(expect.stringMatching(/^tmux:/));
    expect(row).not.toHaveProperty("sharedPin");
    await markSessionSeen({ server: "default", pane: pane.pane_id, completion }, deps);
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).seenCompletion).toBe(completion);

    // The same conversation now runs in another pane. A fresh lifecycle
    // record can reuse the sequence number, so the previous mark must differ.
    const moved = objects(snapshot.panes).find(p => p.pane_id === "w1S:p1")!;
    moved.agent = "claude";
    sessions["w1S:p1"] = sessions["w1P:p2"];
    try {
      expect(tabOf(await read(snapshot), "w1S:p1", snapshot)).toMatchObject({ completion: { id: completion }, seenCompletion: completion });
      await markSessionSeen({ server: "default", pane: moved.pane_id, completion, unread: true }, deps);
      const unread = tabOf(await read(snapshot), "w1S:p1", snapshot);
      expect(unread.completion).toMatchObject({ id: completion });
      expect(unread).not.toHaveProperty("seenCompletion");
      await markSessionSeen({ server: "default", pane: moved.pane_id, completion }, deps);
      await turn("w1S:p1", String(moved.terminal_id), [["UserPromptSubmit", { at: first + 2_000 }], ["Stop", { at: first + 3_000 }]]);
      const next = tabOf(await read(snapshot), "w1S:p1", snapshot);
      const nextId = object(next.completion).id;
      expect(nextId).not.toBe(completion);
      expect(next.seenCompletion).toBe(completion);
      await markSessionSeen({ server: "default", pane: moved.pane_id, completion: nextId }, deps);
      await markSessionSeen({ server: "default", pane: pane.pane_id, completion, unread: true }, deps);
      expect(tabOf(await read(snapshot), "w1S:p1", snapshot).seenCompletion).toBe(nextId);
    } finally {
      sessions["w1S:p1"] = "00000004-1111-4111-8111-111111111111";
    }
  });

  it("shares a legacy Herdr pin and refuses to change it after the terminal is replaced", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    const request = { server: "default", pane: pane.pane_id, terminal: pane.terminal_id };
    const deps = { snapshot: async () => snapshot };
    await setSessionPin({ ...request, pinned: true }, deps);
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).sharedPin).toMatchObject({ pinned: true });
    pane.terminal_id = "term_replacement";
    await expect(setSessionPin({ ...request, pinned: false }, deps)).rejects.toThrow("Refresh the Herdr session");
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).sharedPin).toMatchObject({ pinned: false });
  });

  it("shows a renamed session under its pane label, ahead of a dispatch label and the harness title", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    await turn("w1P:p2", String(pane.terminal_id), [["UserPromptSubmit", { dispatch: dispatchId }], ["Stop"]]);
    await writeLaunchBrief({ id: dispatchId, text: "Do it" }, Date.now(), "parser checks");
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).title).toBe("parser checks");
    pane.label = "Tide charts";
    const renamed = tabOf(await read(snapshot), "w1P:p2", snapshot);
    expect(renamed).toMatchObject({ title: "Tide charts", paneLabel: "Tide charts" });
    // Herdr's bare numbering is not a rename.
    pane.label = "2";
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).title).toBe("parser checks");
  });

  it("uses the tab or workspace label for a dispatch that has no stored label, and ignores another terminal's record", async () => {
    const snapshot = structuredClone(recorded);
    const pane = objects(snapshot.panes).find(p => p.pane_id === "w1P:p2")!;
    pane.title = "Read and follow the brief in /home/a/bridge/briefs/x/brief.md";
    await turn("w1P:p2", String(pane.terminal_id), [["UserPromptSubmit", { dispatch: dispatchId }], ["Stop"]]);
    expect(tabOf(await read(snapshot), "w1P:p2", snapshot).title).toBe("app");
    // The same pane after its terminal was replaced: the old record names nobody.
    const other = structuredClone(snapshot);
    objects(other.panes).find(p => p.pane_id === "w1P:p2")!.terminal_id = "term_other";
    await writeLaunchBrief({ id: dispatchId, text: "Do it" }, Date.now(), "parser checks");
    expect(tabOf(await read(other), "w1P:p2", other).title).toBe("app");
  });
});

it("puts only unsent Hook queue items on session rows", async () => {
  const pane = objects(recorded.panes).find(p => p.pane_id === "w13:p2")!;
  const target: Target = { server: "default", workspace: String(pane.workspace_id), tab: String(pane.tab_id), pane: String(pane.pane_id), source: "claude", session: sessions["w13:p2"] };
  const queue = new TurnQueue(path.join(root, "turn-queue.json"), {
    current: async () => ({ terminal: String(pane.terminal_id), source: "claude", session: target.session, held: false, background: 0, ready: false }),
    holding: () => false,
    send: async () => { throw new Error("No turn boundary"); }, delivery: () => ({ state: "unknown" }),
  });
  await queue.enqueue(target, "overview-item-1", "Review");
  await queue.enqueue(target, "overview-item-2", "Check docs");
  expect(tabOf(await read(recorded, queue), target.pane, recorded).queuedPrompts).toBe(2);
  await queue.change(target, "overview-item-1");
  expect(tabOf(await read(recorded, queue), target.pane, recorded).queuedPrompts).toBe(1);
});
