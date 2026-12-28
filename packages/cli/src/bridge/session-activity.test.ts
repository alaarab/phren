import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { awaitedShells, liveWork, runningTasks, recoverCodexEnd, BACKGROUND_STALE_MS, isBriefTitle, liveBackground, markBackground, meaningfulLabel, ownRecord, plainTitle, provisionalWork, recordedBackground, replyExcerpt, resolveEffectiveStatus, sessionTitle, takesPrompt } from "./session-activity.js";
import { nextTurn, noteTurn, type TurnRecord } from "./turn-records.js";

const session = "00000001-1111-4111-8111-111111111111";
const pane = { pane_id: "w1:p1", terminal_id: "term_a" };
function record(background?: number, dispatch?: string, at?: number, source: "claude" | "codex" = "claude"): TurnRecord {
  let value = nextTurn(undefined, { event: "UserPromptSubmit", input: "owner", terminal: "term_a", source, session, dispatch, at })!;
  value = nextTurn(value, { event: "Stop", terminal: "term_a", source, session, background, at })!;
  return value;
}

describe("background work keeps a session working", () => {
  it("turns an ended turn with background tasks into working with a count", () => {
    const tab: Record<string, unknown> = { agentStatus: "idle" };
    markBackground(tab, recordedBackground(record(5)));
    expect(tab).toEqual({ agentStatus: "working", backgroundTasks: 5 });
    const done: Record<string, unknown> = { agentStatus: "done" };
    markBackground(done, 1);
    expect(done).toEqual({ agentStatus: "working", backgroundTasks: 1 });
  });

  it("keeps the larger of two counts", () => {
    const tab: Record<string, unknown> = { agentStatus: "idle" };
    markBackground(tab, 5); markBackground(tab, 2);
    expect(tab.backgroundTasks).toBe(5);
    markBackground(tab, 7);
    expect(tab.backgroundTasks).toBe(7);
    const children: Record<string, unknown> = { agentStatus: "idle" };
    markBackground(children, 3);
    expect(children).toEqual({ agentStatus: "working", backgroundTasks: 3 });
  });

  it("leaves a tab with a live turn, and a turn with nothing pending, alone", () => {
    for (const status of ["working", "blocked", "waiting", "unknown"]) {
      const tab: Record<string, unknown> = { agentStatus: status };
      markBackground(tab, 4);
      expect(tab).toEqual({ agentStatus: status });
    }
    const idle: Record<string, unknown> = { agentStatus: "idle" };
    markBackground(idle, recordedBackground(record(0)));
    markBackground(idle, 0);
    expect(idle).toEqual({ agentStatus: "idle" });
    // A turn still running has no ended Stop to count.
    expect(recordedBackground(nextTurn(undefined, { event: "UserPromptSubmit", input: "owner", terminal: "term_a", source: "claude", session }))).toBeUndefined();
  });

  it("lowers the Stop's count as the transcript shows its tasks finishing, and clears it at zero", () => {
    const stop = Date.parse("2026-09-29T08:30:00Z"), iso = (minutes: number) => new Date(stop + minutes * 60_000).toISOString();
    const value = record(4, undefined, stop);
    expect(recordedBackground(value, [], stop + 60_000)).toBe(4);
    // A task that finished before the Stop was not in its count.
    expect(recordedBackground(value, [iso(-1), iso(10)], stop + 20 * 60_000)).toBe(3);
    expect(recordedBackground(value, [iso(10), iso(20), iso(30)], stop + 40 * 60_000)).toBe(1);
    const tab: Record<string, unknown> = { agentStatus: "idle" };
    markBackground(tab, recordedBackground(value, [iso(10), iso(20), iso(30), iso(31)], stop + 40 * 60_000));
    expect(tab).toEqual({ agentStatus: "idle" });
  });

  it("never lets an old count keep a row working", () => {
    // plugin-builder, 2026-09-29: 4 in background at Stop, idle at the prompt 7.5 hours later.
    const stop = Date.parse("2026-09-29T08:30:00Z"), value = record(4, undefined, stop);
    expect(recordedBackground(value, [], stop + BACKGROUND_STALE_MS - 1)).toBe(4);
    expect(recordedBackground(value, [], stop + BACKGROUND_STALE_MS)).toBeUndefined();
    const tab: Record<string, unknown> = { agentStatus: "idle" };
    markBackground(tab, recordedBackground(value, [], stop + 7.5 * 60 * 60_000));
    expect(tab).toEqual({ agentStatus: "idle" });
  });

  it("reads a Claude transcript only when the Stop left background work, and counts the shells it awaits", async () => {
    const stop = Date.now() - 60_000, reads: string[] = [];
    const read = async (_source: string, id: string | undefined) => { reads.push(String(id)); return { completed: true, finishedTasks: [new Date(stop + 1000).toISOString()], awaited: 2 }; };
    // Never more than the Stop's count less what finished since.
    expect(await liveBackground(record(2, undefined, stop), read)).toBe(1);
    expect(await liveBackground(record(4, undefined, stop), read)).toBe(2);
    expect(await liveBackground(record(1, undefined, stop), read)).toBeUndefined();
    expect(await liveBackground(record(0, undefined, stop), read)).toBeUndefined();
    expect(await liveBackground(record(2, undefined, stop, "codex"), read)).toBeUndefined();
    expect(await liveBackground(undefined, read)).toBeUndefined();
    expect(reads).toEqual([session, session, session]);
    // Leftover shells and sub-agents alone (the Mini's tabs, 2026-09-29) keep nothing working here.
    expect(await liveBackground(record(8, undefined, stop), async () => ({ completed: true }))).toBeUndefined();
    // The Stop's count alone cannot tell a build from a log tail.
    expect(await liveBackground(record(2, undefined, stop), async () => { throw new Error("gone"); })).toBeUndefined();
  });

  it("adds running sub-agents to the shells a turn awaits", () => {
    // The overview marks the awaited shells first, then their sum with the child tree's running children.
    const tab: Record<string, unknown> = { agentStatus: "idle" };
    markBackground(tab, 1); markBackground(tab, 1 + 2);
    expect(tab).toEqual({ agentStatus: "working", backgroundTasks: 3 });
    const agentsOnly: Record<string, unknown> = { agentStatus: "done" };
    markBackground(agentsOnly, undefined); markBackground(agentsOnly, 0 + 1);
    expect(agentsOnly).toEqual({ agentStatus: "working", backgroundTasks: 1 });
  });

  describe("from a Stop that names what each task is", () => {
    const stopped = (tasks: { id: string; running: boolean; kind: string }[]) => {
      let value = nextTurn(undefined, { event: "UserPromptSubmit", input: "owner", terminal: "term_a", source: "claude", session })!;
      value = nextTurn(value, { event: "Stop", terminal: "term_a", source: "claude", session, background: tasks.filter(task => task.running).length, backgroundTasks: tasks })!;
      return value;
    };
    const many = (count: number, kind: string) => Array.from({ length: count }, (_, i) => ({ id: `${kind}-${i}`, running: true, kind }));

    it("never counts teammates by the Stop: Claude lists them as running days after they finished", () => {
      const value = stopped(many(18, "teammate"));
      expect(value.stop!.tasks).toMatchObject({ commands: [], teammates: 18 });
      expect(runningTasks(value, { completed: true })).toBe(0);
      expect(provisionalWork({ paneStatus: "idle", record: value, final: { completed: true }, childrenPending: true })).toBeUndefined();
      // Whether the child tree was read in time makes no difference to the row.
      expect(resolveEffectiveStatus({ paneStatus: "idle", record: value, final: { completed: true }, childrenPending: true }))
        .toBe(resolveEffectiveStatus({ paneStatus: "idle", record: value, final: { completed: true }, childrenPending: false, runningChildren: 0 }));
      // One that works is in the child tree, and counts from there.
      expect(liveWork(value, { completed: true }, 1)).toBe(1);
    });

    it("drops a command whose process is gone, and keeps one that runs", () => {
      const value = stopped(many(2, "command")), final = { completed: true, awaited: 2 };
      expect(awaitedShells(value, final)).toBe(2); // Nobody could look: the Stop is believed.
      expect(awaitedShells(value, final, undefined, 1)).toBe(1);
      expect(awaitedShells(value, final, undefined, 0)).toBeUndefined();
      expect(runningTasks(value, final, undefined, 1)).toBe(1);
      expect(resolveEffectiveStatus({ paneStatus: "idle", record: value, final, runningChildren: 0, commands: 0 })).toBe("idle");
      expect(resolveEffectiveStatus({ paneStatus: "idle", record: value, final, runningChildren: 0, commands: 1 })).toBe("working");
    });

    it("keeps what has no process to look for, such as a socket monitor", () => {
      const value = stopped([...many(1, "command"), ...many(1, "other")]);
      expect(awaitedShells(value, { completed: true, awaited: 2 }, undefined, 0)).toBe(1);
    });
  });

  it("trusts a record only for this pane's terminal, agent and conversation", () => {
    const value = record(2);
    expect(ownRecord(value, pane, "claude", session)).toBe(value);
    expect(ownRecord(value, pane, "claude", "00000002-1111-4111-8111-111111111111")).toBeUndefined();
    expect(ownRecord(value, { ...pane, terminal_id: "term_b" }, "claude", session)).toBeUndefined();
    expect(ownRecord(value, pane, "codex", session)).toBeUndefined();
    expect(ownRecord(value, pane, "claude", undefined)).toBeUndefined();
  });
});

describe("session titles", () => {
  it("drops the spinner and status glyphs a harness spins around its terminal title", () => {
    expect(plainTitle("\u2838 Respond to meeting | octo")).toBe("Respond to meeting | octo");
    expect(plainTitle("\u2733 Claude Code")).toBe("Claude Code");
    expect(plainTitle("\u25cf \u23f3 Build app \u2714")).toBe("Build app");
    expect(plainTitle("\u2807")).toBeUndefined();
    expect(plainTitle("\u2838 \u2838 | phren")).toBe("phren");
    expect(plainTitle("Fix it | \u2838")).toBe("Fix it");
    expect(plainTitle("a | b")).toBe("a | b");
    expect(plainTitle("Fix a \u2022 bullet - and * star")).toBe("Fix a \u2022 bullet - and * star");
    expect(sessionTitle({ dispatched: false, harnessTitle: "\u280b Respond to meeting" })).toBe("Respond to meeting");
  });

  it("recognizes the titles a brief launch produces", () => {
    for (const title of ["Read and follow the brief in /x/briefs/abc/brief.md", "read and follow the brief", "Fix /home/a/briefs/x/brief.md",
      "Brief d35c6189", "Brief ec1340da-5c34-…", "Brief ec1340da-5c34-4b1a...", "Brief ec1340da-5c34-4b1a-9c1d-000000000001"]) expect(isBriefTitle(title), title).toBe(true);
    for (const title of ["Brief review", "Bridge brief review", "Fix the brief parser", "Desk session 1"]) expect(isBriefTitle(title), title).toBe(false);
  });

  it("does not take Herdr's bare numbers or ids as names", () => {
    expect(meaningfulLabel("parser checks")).toBe("parser checks");
    for (const value of ["", "  ", "1", "w13:t2", "w1P:p2", "t3", undefined, 4]) expect(meaningfulLabel(value), String(value)).toBeUndefined();
  });

  it("prefers the dispatch label, then the tab and workspace labels for a dispatch without one, then the harness title", () => {
    const base = { harnessTitle: "Read and follow the brief in /x/briefs/abc/brief.md", tabLabel: "3", workspaceLabel: "app" };
    expect(sessionTitle({ ...base, dispatched: true, dispatchLabel: "parser checks" })).toBe("parser checks");
    expect(sessionTitle({ ...base, dispatched: true })).toBe("app");
    expect(sessionTitle({ ...base, dispatched: true, tabLabel: "nav checks" })).toBe("nav checks");
    // Even a dispatched worker with no usable label is never shown the brief prompt.
    expect(sessionTitle({ ...base, dispatched: true, workspaceLabel: "2" })).toBeUndefined();
    expect(sessionTitle({ harnessTitle: "Fix the parser", tabLabel: "nav", workspaceLabel: "app", dispatched: false })).toBe("Fix the parser");
    expect(sessionTitle({ ...base, dispatched: false })).toBe("app");
    expect(sessionTitle({ harnessTitle: "Brief d35c6189", tabLabel: "1", workspaceLabel: "2", dispatched: false })).toBeUndefined();
    expect(sessionTitle({ tabLabel: "nav", workspaceLabel: "app", dispatched: false })).toBeUndefined();
  });

  it("falls back to the raw harness title rather than leave a row blank", () => {
    const brief = "Read and follow the brief in /x/briefs/abc/brief.md";
    // The label the phone falls back to is blank or missing: the raw title stands.
    expect(sessionTitle({ harnessTitle: brief, tabLabel: "1", workspaceLabel: "2", dispatched: true, fallbackLabel: "" })).toBe(brief);
    expect(sessionTitle({ harnessTitle: brief, tabLabel: "1", workspaceLabel: "2", dispatched: false, fallbackLabel: "  " })).toBe(brief);
    expect(sessionTitle({ harnessTitle: brief, dispatched: false, fallbackLabel: undefined })).toBe(brief);
    // A usable fallback label keeps the title dropped; a chosen title is unchanged; no title stays undefined.
    expect(sessionTitle({ harnessTitle: brief, tabLabel: "1", workspaceLabel: "2", dispatched: true, fallbackLabel: "1" })).toBeUndefined();
    expect(sessionTitle({ harnessTitle: "Fix it", dispatched: false, fallbackLabel: "" })).toBe("Fix it");
    expect(sessionTitle({ dispatched: true, fallbackLabel: "" })).toBeUndefined();
  });

  it("names a session by its pane label ahead of the dispatch label, harness title and tab label", () => {
    const base = { harnessTitle: "Fix the parser", tabLabel: "nav", workspaceLabel: "app" };
    expect(sessionTitle({ ...base, dispatched: false, paneLabel: "Tide charts" })).toBe("Tide charts");
    expect(sessionTitle({ ...base, dispatched: true, dispatchLabel: "parser checks", paneLabel: "Tide charts" })).toBe("Tide charts");
    // A pane has no label until someone sets one, and Herdr's bare numbering is not a name.
    expect(sessionTitle({ ...base, dispatched: true, dispatchLabel: "parser checks", paneLabel: undefined })).toBe("parser checks");
    expect(sessionTitle({ ...base, dispatched: false, paneLabel: "2" })).toBe("Fix the parser");
  });
});

describe("last reply on a session row", () => {
  it("is the ended turn's reply as one plain line", () => {
    expect(replyExcerpt("## Done\n\nI fixed **login** in `auth.ts`.\n\n```ts\nconst x = 1;\n```\n- Should I open a PR?")).toBe("Done I fixed login in auth.ts. Should I open a PR?");
  });

  it("is cut to a short line", () => {
    const line = replyExcerpt("word ".repeat(200))!;
    expect(line).toHaveLength(240);
    expect(line.endsWith("…")).toBe(true);
  });

  it("is absent when there is no reply", () => {
    expect(replyExcerpt(undefined)).toBeUndefined();
  });
});

describe("a session that takes a typed prompt", () => {
  const claudePane = (agent_status: string, agent = "claude") => ({ pane_id: "w1:p1", terminal_id: "term_a", agent, agent_status });
  async function withBridge(run: () => Promise<void>) {
    const bridge = await mkdtemp(path.join(tmpdir(), "phren-takes-"));
    vi.stubEnv("PHREN_BRIDGE_HOME", bridge);
    try { await run(); } finally { vi.unstubAllEnvs(); await rm(bridge, { recursive: true, force: true }); }
  }
  const note = (event: "UserPromptSubmit" | "Stop", background?: number, source: "claude" | "codex" = "claude", at = Date.now()) =>
    noteTurn("default", "w1:p1", { event, input: "owner", terminal: "term_a", source, session, ...(background !== undefined ? { background } : {}), at });

  it("is a Claude lead whose turn ended while its background agents run, though Herdr reads it working", () => withBridge(async () => {
    expect(await takesPrompt("default", claudePane("working"), session)).toBe(false);
    await note("UserPromptSubmit"); await note("Stop", 2);
    expect(await takesPrompt("default", claudePane("working"), session)).toBe(true);
    // A later prompt started a turn: it is working again.
    await note("UserPromptSubmit");
    expect(await takesPrompt("default", claudePane("working"), session)).toBe(false);
  }));

  it("is not a working pane whose last Stop left nothing running, nor a record of another conversation or terminal", () => withBridge(async () => {
    await note("UserPromptSubmit"); await note("Stop");
    expect(await takesPrompt("default", claudePane("working"), session)).toBe(false);
    await note("UserPromptSubmit"); await note("Stop", 1);
    expect(await takesPrompt("default", claudePane("working"), "00000002-1111-4111-8111-111111111111")).toBe(false);
    expect(await takesPrompt("default", { ...claudePane("working"), terminal_id: "term_b" }, session)).toBe(false);
    for (const status of ["blocked", "waiting", "unknown"]) expect(await takesPrompt("default", claudePane(status), session)).toBe(false);
    expect(await takesPrompt("default", claudePane("idle"), session)).toBe(true);
    expect(await takesPrompt("default", claudePane("done"), undefined)).toBe(true);
  }));

  it("is not a lead whose turn ended with background work when a dialog may be open there", () => withBridge(async () => {
    // Claude starts a turn on its own when a background agent finishes, with no UserPromptSubmit; a dialog
    // that turn opens can still read working. Pasted text plus Enter would answer its first option.
    await note("UserPromptSubmit"); await note("Stop", 1);
    const dialog = " Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend";
    const waiting = "✻ Waiting for 1 background agent to finish\n────\n❯ \n────";
    const working = claudePane("working");
    expect(await takesPrompt("default", working, session, { held: () => true, screen: async () => waiting })).toBe(false);
    expect(await takesPrompt("default", working, session, { held: () => false, screen: async () => dialog })).toBe(false);
    expect(await takesPrompt("default", working, session, { held: () => false, screen: async () => { throw new Error("no screen"); } })).toBe(false);
    for (const unknown of ["", "partial redraw", "❯ Previous prompt\nDo you"]) {
      expect(await takesPrompt("default", working, session, { held: () => false, screen: async () => unknown })).toBe(false);
    }
    expect(await takesPrompt("default", working, session, { held: () => false, screen: async () => waiting })).toBe(true);
    // An idle pane is not read at all.
    const screen = vi.fn(async () => dialog);
    expect(await takesPrompt("default", claudePane("idle"), session, { screen })).toBe(true);
    expect(screen).not.toHaveBeenCalled();
  }));

  it("forgets the background agents a resumed or cleared conversation no longer runs, but not across a compaction", () => withBridge(async () => {
    await note("UserPromptSubmit"); await note("Stop", 2);
    await noteTurn("default", "w1:p1", { event: "SessionStart", terminal: "term_a", source: "claude", session, start: "compact" });
    expect(await takesPrompt("default", claudePane("working"), session)).toBe(true);
    await noteTurn("default", "w1:p1", { event: "SessionStart", terminal: "term_a", source: "claude", session, start: "resume" });
    expect(await takesPrompt("default", claudePane("working"), session)).toBe(false);
    await note("UserPromptSubmit"); await note("Stop", 1);
    await noteTurn("default", "w1:p1", { event: "SessionStart", terminal: "term_a", source: "claude", session, start: "clear" });
    expect(await takesPrompt("default", claudePane("working"), session)).toBe(false);
  }));

  it("is not a Stop older than the background cap, nor another harness", () => withBridge(async () => {
    const old = Date.now() - BACKGROUND_STALE_MS - 60_000;
    await note("UserPromptSubmit", undefined, "claude", old); await note("Stop", 3, "claude", old);
    expect(await takesPrompt("default", claudePane("working"), session)).toBe(false);
    await note("UserPromptSubmit", undefined, "codex"); await note("Stop", 1, "codex");
    expect(await takesPrompt("default", claudePane("working", "codex"), session)).toBe(false);
  }));
});

describe("the effective status resolver", () => {
  const owner = () => nextTurn(undefined, { event: "UserPromptSubmit", input: "owner", terminal: "term_a", source: "claude", session, at: 1_000 })!;

  it("keeps an unanswered owner prompt working though the terminal says idle", () => {
    const working = owner();
    expect(resolveEffectiveStatus({ paneStatus: "idle", record: working })).toBe("working");
    expect(resolveEffectiveStatus({ paneStatus: "working", record: working })).toBe("working");
  });

  it("does not let a notification or its Stop end the running turn", () => {
    let value = nextTurn(owner(), { event: "UserPromptSubmit", input: "owner", terminal: "term_a", source: "claude", session, at: 2_000, input: "notification" })!;
    value = nextTurn(value, { event: "Stop", terminal: "term_a", source: "claude", session, at: 3_000, notificationStop: true })!;
    expect(resolveEffectiveStatus({ paneStatus: "idle", record: value })).toBe("working");
  });

  it("gives a real held ask or confirmed dialog precedence without ending the turn", () => {
    const working = owner();
    expect(resolveEffectiveStatus({ paneStatus: "idle", record: working, held: true })).toBe("waiting");
    expect(resolveEffectiveStatus({ paneStatus: "idle", record: working, dialog: true })).toBe("blocked");
  });

  it("applies the bounded background rules after a confirmed end", () => {
    expect(resolveEffectiveStatus({ paneStatus: "idle", record: record(2), final: { completed: true, awaited: 2 } })).toBe("working");
    expect(resolveEffectiveStatus({ paneStatus: "idle", record: record(0) })).toBe("idle");
    expect(resolveEffectiveStatus({ paneStatus: "done", record: record(0) })).toBe("done");
    // A replyless Stop remains authoritative despite a stale working snapshot.
    expect(resolveEffectiveStatus({ paneStatus: "working", record: record(0), final: { completed: false } })).toBe("idle");
  });

  it("keeps an ended turn working while child discovery is pending, on the Stop's own count", () => {
    expect(resolveEffectiveStatus({ paneStatus: "idle", record: record(1), childrenPending: true })).toBe("working");
    expect(resolveEffectiveStatus({ paneStatus: "idle", record: record(1), childrenPending: false })).toBe("idle");
    expect(resolveEffectiveStatus({ paneStatus: "idle", record: record(), childrenPending: true })).toBe("idle");
    expect(provisionalWork({ record: record(1), childrenPending: true })).toBe(1);
    expect(provisionalWork({ record: record(1), childrenPending: false })).toBeUndefined();
  });

  it("falls back to the terminal snapshot without usable turn evidence", () => {
    expect(resolveEffectiveStatus({ paneStatus: "working" })).toBe("working");
    expect(resolveEffectiveStatus({ paneStatus: "idle" })).toBe("idle");
    expect(resolveEffectiveStatus({ paneStatus: "blocked" })).toBe("blocked");
    expect(resolveEffectiveStatus({ paneStatus: "working", replaced: true })).toBe("working");
  });
});

it("recovers a missed Codex Stop only for the current prompt", () => {
  const open = nextTurn(undefined, { event: "UserPromptSubmit", input: "owner", terminal: "term_a", source: "codex", session, at: 2000 })!;
  const evidence = { paneStatus: "working", record: open, final: { completed: true, completedAt: 3000 } };
  expect(resolveEffectiveStatus(evidence)).toBe("done");
  expect(resolveEffectiveStatus({ ...evidence, runningChildren: 1 })).toBe("working");
  expect(resolveEffectiveStatus({ ...evidence, final: { completed: true, completedAt: 1000 } })).toBe("working");
});

it("accepts an idle Codex composer after launch without borrowing a stale reply", async () => {
  const open = nextTurn(undefined, { event: "UserPromptSubmit", input: "owner", terminal: "term_a", source: "codex", session, at: 2000 })!;
  const read = async () => ({ completed: true, completedAt: 1000, lastAssistant: "Previous turn" });
  const composer = "› Ask Codex to do anything\n GPT-6.3-Astra";
  expect(await recoverCodexEnd(open, read, async () => composer)).toEqual({ completed: true, screenOnly: true });
  expect(await recoverCodexEnd(open, read, async () => "• Working (1m • esc to interrupt)\n" + composer)).toBeUndefined();
});

it("keeps an active Codex turn working over a previous Stop while respecting a held question", async () => {
  const { codexServers } = await import("./codex-servers.js");
  const { availablePaneEvidence } = await import("./session-evidence.js");
  const active = vi.spyOn(codexServers, "forTarget").mockReturnValue({ threadId: session, activeTurn: "new" } as never);
  try {
    const current = { ...pane, workspace_id: "w1", tab_id: "t1", agent: "codex", agent_status: "done" };
    const evidence = availablePaneEvidence("default", current, session, record(0, undefined, 1000, "codex"));
    expect(resolveEffectiveStatus(evidence)).toBe("working");
    expect(resolveEffectiveStatus({ ...evidence, held: true })).toBe("waiting");
    expect(resolveEffectiveStatus({ ...evidence, replaced: true })).toBe("done");
  } finally { active.mockRestore(); }
});
