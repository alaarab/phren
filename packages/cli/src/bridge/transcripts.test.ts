import { liveWorkers } from "./live-workers.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { childAgent, childAgentTree, historicalImage, listedChildAgent, publicChildAgents, TranscriptReader, unwrapPastedContent, visibleEvent } from "./transcripts.js";
import type { Json, Provider } from "./protocol.js";

const text = { type: "text", text: "Keep this text and data:image/png;base64,AAAA unchanged." };
type Fixture = { name: string; source: Provider; event: (image: Json) => Json };
const fixtures: Fixture[] = [
  { name: "Claude tool result", source: "claude", event: image => ({ type: "user", message: { role: "user", content: [
    text, { type: "tool_result", tool_use_id: "tool-1", is_error: false, content: [text, image, text] }, text,
  ] } }) },
  { name: "Codex structured tool output", source: "codex", event: image => ({ type: "response_item",
    payload: { type: "function_call_output", call_id: "tool-1", output: [text, image, text] } }) },
  { name: "Codex wrapped custom tool output", source: "codex", event: image => ({ type: "response_item",
    payload: { type: "custom_tool_call_output", call_id: "tool-1", output: { content: [text, image, text], isError: false } } }) },
  { name: "Copilot user content", source: "copilot", event: image => ({ type: "user.message", data: { source: "user", content: [text, image, text] } }) },
  { name: "Copilot assistant content", source: "copilot", event: image => ({ type: "assistant.message", data: { content: [text, image, text] } }) },
  { name: "Copilot tool result", source: "copilot", event: image => ({ type: "tool.execution_complete",
    data: { toolCallId: "tool-1", result: { content: [text, image, text], isError: false } } }) },
  { name: "opencode tool result", source: "opencode", event: image => ({ type: "tool/results",
    data: { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: [text, image, text] }] } } }) },
];

describe("transcript image payloads", () => {
  let root: string, file: string;
  beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "phren-transcript-")); file = path.join(root, "transcript.jsonl"); });
  afterEach(async () => { await rm(root, { recursive: true }); });

  it.each(fixtures)("omits embedded bytes from $name without losing the row or surrounding text", async ({ source, event }) => {
    // This image exceeds the normal 2 MiB entry budget before sanitizing. The
    // text must remain readable instead of losing the entire tool result.
    const encoded = Buffer.alloc(1_650_000, 37).toString("base64");
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: encoded } };
    const original = JSON.stringify(event(image)) + "\n";
    await writeFile(file, original);
    const page = await new TranscriptReader(file, source).read();
    expect(page.entries).toEqual([{ line: 0, raw: event({ type: "image" }) }]);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(2_000);
    expect(page).toMatchObject({ totalLines: 1, startLine: 0, hasMore: false });
    expect(await readFile(file, "utf8")).toBe(original);
  });

  it("strips structured data URLs while preserving string results, tool arguments, and unknown blocks", async () => {
    // Small enough that the three rows share one page.
    const url = "data:image/png;base64," + Buffer.alloc(10_000, 37).toString("base64");
    const structuredImage = { type: "input_image", image_url: url };
    const events = [
      { type: "response_item", payload: { type: "function_call_output", call_id: "image", output: [text, structuredImage, { type: "unknown", data: url }] } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "text", output: JSON.stringify(structuredImage) } },
      { type: "response_item", payload: { type: "function_call", call_id: "arguments", name: "inspect", arguments: { content: [structuredImage] } } },
    ];
    await writeFile(file, events.map(event => JSON.stringify(event)).join("\n") + "\n");
    const page = await new TranscriptReader(file, "codex").read();
    expect(page.entries.map(entry => entry.raw)).toEqual([
      { ...events[0], payload: { ...events[0].payload, output: [text, { type: "input_image" }, { type: "unknown", data: url }] } },
      events[1], events[2],
    ]);
  });

  it("reads opencode plugin events through the shared shape", async () => {
    const events = [
      { seq: 0, time: "2026-09-18T18:12:30.306Z", type: "user/message", data: { source: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } } },
      { seq: 1, time: "2026-09-18T18:12:30.480Z", type: "assistant/message", data: { stop_reason: "tool_use", message: { role: "assistant", content: [{ type: "text", text: "Working" }, { type: "tool_use", id: "call_1", name: "bash", input: { command: "ls" } }] }, usage: { input_tokens: 100, output_tokens: 20 } } },
      { seq: 2, time: "2026-09-18T18:12:31.000Z", type: "tool/results", data: { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "a\nb" }] } } },
      { seq: 3, time: "2026-09-18T18:12:32.000Z", type: "reasoning", data: { message: { role: "assistant", content: [{ type: "text", text: "secret" }] } } },
    ];
    await writeFile(file, events.map(event => JSON.stringify(event)).join("\n") + "\n");
    const page = await new TranscriptReader(file, "opencode").read();
    expect(page.entries.map(entry => entry.raw.type)).toEqual(["user/message", "assistant/message", "tool/results"]);
    expect(page.entries[1].raw).toMatchObject({ data: { stop_reason: "tool_use" } });
  });

  it("reads raw opencode run events from verified fan-out logs: commands and output, never reasoning or other arguments", async () => {
    const events = [
      { type: "text", part: { type: "text", text: "Review complete", reasoning: "private" } },
      { type: "tool_use", part: { type: "tool", tool: "bash", callID: "call-1", state: { status: "completed", input: { command: "ls scripts", secret: true }, output: "run.sh", metadata: { exit: 0 } } } },
    ];
    await writeFile(file, events.map(JSON.stringify).join("\n") + "\n");
    const page = await new TranscriptReader(file, "opencode").read();
    expect(page.entries).toHaveLength(2);
    expect(JSON.stringify(page)).toContain("Review complete");
    expect(JSON.stringify(page)).toContain("ls scripts");
    expect(JSON.stringify(page)).toContain("run.sh\\n[exit 0]");
    expect(JSON.stringify(page)).not.toContain("private");
    expect(JSON.stringify(page)).not.toContain("secret");
  });

  it.each(["codex", "claude"] as const)("keeps %s direct image positions retrievable from the original row", async source => {
    const bytes = Buffer.alloc(2_048, 37);
    const image = source === "codex" ? { type: "input_image", image_url: "data:image/png;base64," + bytes.toString("base64") }
      : { type: "image", source: { type: "base64", media_type: "image/png", data: bytes.toString("base64") } };
    const event = source === "codex" ? { type: "response_item", payload: { type: "message", role: "user", content: [text, image, text] } }
      : { type: "user", message: { role: "user", content: [text, image, text] } };
    await writeFile(file, JSON.stringify(event) + "\n");
    const page = await new TranscriptReader(file, source).read();
    const message = page.entries[0].raw[source === "codex" ? "payload" : "message"] as Json;
    expect(message.content).toEqual([text, { type: image.type }, text]);
    expect(await historicalImage(file, 0, 1, source)).toEqual(bytes);
  });

  it("exports Claude compaction as a marker row and a bounded summary preview", async () => {
    const summary = "s".repeat(30_000);
    const rows = [
      { type: "system", subtype: "compact_boundary", timestamp: "t1", compactMetadata: { trigger: "auto" } },
      { type: "user", uuid: "u", isCompactSummary: true, timestamp: "t2", message: { role: "user", content: summary } },
    ];
    await writeFile(file, rows.map(JSON.stringify).join("\n") + "\n");
    const page = await new TranscriptReader(file, "claude").read();
    expect(page.entries.map(entry => entry.raw)).toEqual([
      { type: "system", phrenCompacted: true, timestamp: "t1" },
      { type: "user", isCompactSummary: true, timestamp: "t2", message: { role: "user", content: "s".repeat(4_000) } },
    ]);
    expect(JSON.stringify(page)).not.toContain("s".repeat(4_001));
  });
});

describe("checkpoint prompt identity conformance", () => {
  it("keeps the optional entry field across snapshot, live, older and a fresh reader", async () => {
    const fixture = JSON.parse(await readFile(new URL("../../fixtures/conformance/checkpoint-prompt-identity.json", import.meta.url), "utf8")) as {
      source: Provider; rows: Json[]; entries: { line: number; type: string; promptEntryId?: string | null }[];
      checkpoints: { id: string; boundary: string; prompt: string; promptEntryId?: string }[];
      expectedCheckpointIdByPromptEntryId: Record<string, string>;
    };
    const root = await mkdtemp(path.join(tmpdir(), "phren-prompt-conformance-")), file = path.join(root, `${fixture.source}.jsonl`);
    try {
      await writeFile(file, fixture.rows.slice(0, 2).map(row => JSON.stringify(row)).join("\n") + "\n");
      const expected = fixture.entries.map(entry => ({ line: entry.line, type: entry.type, promptEntryId: entry.promptEntryId ?? null }));
      const project = (entries: { line: number; raw: Json; promptEntryId?: string }[]) =>
        entries.map(entry => ({ line: entry.line, type: entry.raw.type, promptEntryId: entry.promptEntryId ?? null }));
      const live = new TranscriptReader(file, fixture.source);
      const backlog = await live.read();
      expect(project(backlog.entries)).toEqual(expected.filter(entry => entry.line < 2));
      // The stream's established reader sees the appended rows as its next live page.
      await appendFile(file, fixture.rows.slice(2).map(row => JSON.stringify(row)).join("\n") + "\n");
      expect(project((await live.read()).entries)).toEqual(expected.filter(entry => entry.line >= 2));
      const older = await new TranscriptReader(file, fixture.source).read(2);
      expect(project(older.entries)).toEqual(expected.filter(entry => entry.line < 2));
      const fresh = await new TranscriptReader(file, fixture.source).read();
      expect(project(fresh.entries)).toEqual(expected);

      // The shared checkpoint contract: identical prompts keep distinct
      // identities, mapped prompt boundaries select their own row, and a
      // pruned prompt has no checkpoint even though its entry keeps an id.
      const alpha = fixture.entries[0].promptEntryId!, beta = fixture.entries[3].promptEntryId!;
      const gamma = fixture.entries[4].promptEntryId!;
      expect(alpha).not.toBe(beta);
      expect((fixture.rows[0].message as { content: string }).content).toBe((fixture.rows[3].message as { content: string }).content);
      const mapped = fixture.checkpoints.filter(row => row.boundary === "prompt" && row.promptEntryId);
      expect(Object.keys(fixture.expectedCheckpointIdByPromptEntryId).sort()).toEqual(mapped.map(row => row.promptEntryId!).sort());
      for (const [promptEntryId, checkpointId] of Object.entries(fixture.expectedCheckpointIdByPromptEntryId)) {
        expect(fixture.checkpoints.filter(row => row.boundary === "prompt" && row.promptEntryId === promptEntryId)).toEqual([
          expect.objectContaining({ id: checkpointId, promptEntryId }),
        ]);
      }
      expect(fixture.expectedCheckpointIdByPromptEntryId[gamma]).toBeUndefined();
      expect(fixture.checkpoints.some(row => row.promptEntryId === gamma)).toBe(false);
      for (const boundary of ["stop", "recovery"]) {
        const boundaryRows = fixture.checkpoints.filter(row => row.boundary === boundary);
        expect(boundaryRows.length).toBeGreaterThan(0);
        expect(boundaryRows.every(row => row.promptEntryId === undefined)).toBe(true);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe("child agent relationships", () => {
  it("carries a blocked worker's reason through the wire projection", () => {
    const tree = [{
      id: "a".repeat(32), provider: "opencode" as const, path: "Clean the tree", callId: "fanout:a",
      state: "failed" as const, reason: "blocked: doom_loop glob", children: [],
    }];
    // The phone's older relation contract has no failed state, so the reason is
    // what marks the refusal; the explicit projection must not strip it.
    expect(publicChildAgents(tree)[0]).toMatchObject({ state: "completed", reason: "blocked: doom_loop glob" });
    expect(publicChildAgents(tree)[0]).not.toHaveProperty("session");
  });

  it("projects a worker launch time without inventing one for an inferred child", () => {
    const worker = { id: "a".repeat(32), provider: "codex" as const, path: "Build app", callId: "fanout:a",
      state: "running" as const, startedAt: "2026-09-19T19:00:01.000Z", children: [] };
    expect(publicChildAgents([worker])[0]).toMatchObject({ startedAt: worker.startedAt });
    expect(publicChildAgents([{ ...worker, startedAt: undefined }])[0]).not.toHaveProperty("startedAt");
  });

  // #909: a lead's workers waiting for a worker slot have only a queue ticket,
  // and a lead whose transcript the Hook cannot find still has its workers.
  it("lists a lead's queued workers under it, even without its transcript", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "phren-queued-"));
    const lead = "eeeeeeee-5555-4555-8555-555555555555";
    vi.stubEnv("PHREN_SLOTS_DIR", root); vi.stubEnv("PHREN_PATH", path.join(root, "store")); vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(root, "claude"));
    await mkdir(path.join(root, "workers"));
    await writeFile(path.join(root, "workers", "1795000000001-aaaaaaaaaaaa.json"), JSON.stringify({ id: "1795000000001-aaaaaaaaaaaa", pid: process.pid,
      priority: 1, createdAt: 1_795_000_000_000, label: "ios issues (sol)", state: "waiting",
      worker: { parent: { provider: "claude", session: lead }, provider: "codex", model: "gpt-6.2-sol" } }));
    await writeFile(path.join(root, "workers", "1795000000002-bbbbbbbbbbbb.json"), JSON.stringify({ id: "1795000000002-bbbbbbbbbbbb", pid: process.pid,
      priority: 1, createdAt: 1_795_000_000_500, label: "picker job", state: "waiting", worker: { parent: { provider: "claude", session: lead } } }));
    try {
      const tree = await childAgentTree("claude", lead);
      expect(publicChildAgents(tree)).toEqual([
        { id: expect.stringMatching(/^[a-f0-9]{32}$/), provider: "codex", model: "gpt-6.2-sol", path: "ios issues (sol)", callId: expect.stringMatching(/^fanout:/),
          state: "running", queued: true, position: 1, queuedAt: new Date(1_795_000_000_000).toISOString(), children: [] },
        // The picker has not chosen a harness: Phren's queue holds it.
        { id: expect.stringMatching(/^[a-f0-9]{32}$/), provider: "phren", path: "picker job", callId: expect.stringMatching(/^fanout:/),
          state: "running", queued: true, position: 2, queuedAt: new Date(1_795_000_000_500).toISOString(), children: [] },
      ]);
      // Nothing to open yet: a queued worker has no transcript.
      expect(childAgent(tree, tree[0].id)).toBeUndefined();
      // But the transcript routes open it, as an empty, waiting conversation.
      expect(listedChildAgent(tree, tree[0].id)).toEqual({ waiting: tree[0] });
      expect(liveWorkers(tree)[0]).toMatchObject({ provider: "codex", state: "queued", position: 1 });
      const file = path.join(root, "workers", "1795000000001-aaaaaaaaaaaa.json");
      const ticket = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...ticket, state: "running" }));
      const starting = await childAgentTree("claude", lead);
      expect(liveWorkers(starting)[0]).toMatchObject({ id: tree[0].id, provider: "codex", state: "running", starting: true });
      expect(listedChildAgent(starting, tree[0].id)).toEqual({ waiting: starting[0] });
      const directory = path.join(root, "store/.runtime/agent-fanouts/ios");
      await mkdir(directory, { recursive: true });
      const stamp = new Date(ticket.createdAt + 2000).toISOString();
      const session = "cccccccc-3333-4333-8333-333333333333";
      await writeFile(path.join(directory, "manifest.json"), JSON.stringify({
        schemaVersion: 1, id: "ios", parent: ticket.worker.parent, provider: "codex", taskLabel: ticket.label,
        cwd: root, worktree: root, eventLog: "events.jsonl", createdAt: stamp, startedAt: stamp, updatedAt: stamp, status: "running",
      }));
      await writeFile(path.join(directory, "events.jsonl"), "");
      const launching = await childAgentTree("claude", lead);
      expect(liveWorkers(launching)[0]).toMatchObject({ starting: true, resumable: false });
      expect(listedChildAgent(launching, tree[0].id)).toEqual({ waiting: launching[0] });
      expect(publicChildAgents(launching)[0]).toMatchObject({ starting: true });
      await writeFile(path.join(directory, "events.jsonl"), JSON.stringify({ type: "thread.started", thread_id: session }) + "\n");
      const running = await childAgentTree("claude", lead);
      expect(running).toHaveLength(2);
      expect(liveWorkers(running)[0]).toMatchObject({ session, state: "running", model: ticket.worker.model });
      expect(childAgent(running, tree[0].id)?.session).toBe(session);
      await rm(directory, { recursive: true });
      // With no workers at all, a missing transcript is still the error it was.
      await rm(path.join(root, "workers"), { recursive: true });
      await expect(childAgentTree("claude", lead)).rejects.toThrow();
    } finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
  });

  it("builds a bounded tree from explicit Codex start/completion events", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "phren-children-"));
    const old = process.env.CODEX_HOME; process.env.CODEX_HOME = root;
    const parent = "aaaaaaaa-1111-4111-8111-111111111111", child = "bbbbbbbb-2222-4222-8222-222222222222";
    const dir = path.join(root, "sessions/2026/09/19"); await mkdir(dir, { recursive: true });
    const event = (kind: string) => ({ type: "event_msg", payload: { type: "item_completed", item: {
      type: "SubAgentActivity", id: "call-1", kind, agent_thread_id: child, agent_path: "/root/tester" } } });
    const parentFile = path.join(dir, `rollout-parent-${parent}.jsonl`);
    const unrelated = Array.from({ length: 2_000 }, (_, sequence) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", sequence } }));
    await writeFile(parentFile, [...unrelated, event("started"), event("interacted")].map(JSON.stringify).join("\n") + "\n");
    await writeFile(path.join(dir, `rollout-child-${child}.jsonl`), JSON.stringify({ type: "session_meta", payload: {
      source: { subagent: { thread_spawn: { parent_thread_id: parent } } } } }) + "\n");
    try {
      const running = await childAgentTree("codex", parent);
      expect(running).toHaveLength(1);
      expect(running[0]).toMatchObject({ session: child, provider: "codex", path: "/root/tester", callId: "call-1", state: "running", children: [] });
      expect(running[0].id).toMatch(/^[a-f0-9]{32}$/);
      // An unchanged repeat uses the stat cache. An append consumes only the
      // new complete JSONL rows and advances the existing relation.
      expect(await childAgentTree("codex", parent)).toEqual(running);
      await appendFile(parentFile, JSON.stringify(event("completed")) + "\n");
      const tree = await childAgentTree("codex", parent);
      expect(tree[0]).toMatchObject({ session: child, state: "completed" });
      expect(publicChildAgents(tree)[0]).not.toHaveProperty("session");
      expect(childAgent(tree, tree[0].id)?.path).toBe("/root/tester");
      expect(await childAgentTree("opencode", parent)).toEqual([]);
    } finally { process.env.CODEX_HOME = old; await rm(root, { recursive: true, force: true }); }
  });

  it("lists a named Claude teammate as a child, running until it reports idle", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "phren-claude-team-"));
    const old = process.env.CLAUDE_CONFIG_DIR; process.env.CLAUDE_CONFIG_DIR = root;
    const parent = "dddddddd-4444-4444-8444-444444444444", name = "test-fixer", agentId = `a${name}-0123456789abcdef`;
    const project = path.join(root, "projects/project"); await mkdir(path.join(project, parent, "subagents"), { recursive: true });
    const launch = { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tool-team", name: "Agent",
      input: { description: "Fix the stale tests", subagent_type: "general-purpose", name, prompt: "secret prompt" } }] } };
    const spawned = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-team", content: `Spawned successfully.\nagent_id: ${name}@session-1\nname: ${name}` }] } };
    const idle = { type: "user", message: { role: "user", content: `<teammate-message teammate_id="${name}" color="blue">\n{"type":"idle_notification","from":"${name}","result":"done"}\n</teammate-message>` } };
    const parentFile = path.join(project, `${parent}.jsonl`);
    await writeFile(parentFile, [launch, spawned].map(JSON.stringify).join("\n") + "\n");
    const childFile = path.join(project, parent, "subagents", `agent-${agentId}.jsonl`);
    await writeFile(childFile, [{ type: "user", isSidechain: true, sessionId: parent, agentId, message: { role: "user", content: "Fix them" } },
      { type: "assistant", isSidechain: true, sessionId: parent, agentId, message: { model: "claude-sonnet-5", role: "assistant", content: "On it" } }].map(JSON.stringify).join("\n") + "\n");
    await writeFile(path.join(project, parent, "subagents", `agent-${agentId}.meta.json`), JSON.stringify({ name, description: "Fix the stale tests", model: "sonnet" }));
    try {
      const running = await childAgentTree("claude", parent);
      expect(running).toHaveLength(1);
      expect(running[0]).toMatchObject({ provider: "claude", path: "Fix the stale tests", callId: "tool-team", state: "running", model: "claude-sonnet-5", session: agentId });
      expect(JSON.stringify(publicChildAgents(running))).not.toContain("secret prompt");
      await appendFile(parentFile, JSON.stringify(idle) + "\n");
      const tree = await childAgentTree("claude", parent);
      expect(tree[0]).toMatchObject({ state: "completed" });
      const woken = { type: "user", message: { role: "user", content: `<teammate-message teammate_id="${name}">\nStarting on the second batch.\n</teammate-message>` } };
      await appendFile(parentFile, JSON.stringify(woken) + "\n");
      expect((await childAgentTree("claude", parent))[0]).toMatchObject({ state: "running" });
      // A shut-down teammate is finished, by its approval or the system's
      // notice, alone or together in one row, never back to running.
      const approved = `<teammate-message teammate_id="${name}" color="blue">\n{"type":"shutdown_approved","requestId":"shutdown-1@${name}","from":"${name}"}\n</teammate-message>`;
      const terminated = `<teammate-message teammate_id="system">\n{"type":"teammate_terminated","message":"${name} has shut down."}\n</teammate-message>`;
      await appendFile(parentFile, JSON.stringify({ type: "user", message: { role: "user", content: approved } }) + "\n");
      expect((await childAgentTree("claude", parent))[0]).toMatchObject({ state: "completed" });
      await appendFile(parentFile, JSON.stringify(woken) + "\n");
      await appendFile(parentFile, JSON.stringify({ type: "user", message: { role: "user", content: terminated } }) + "\n");
      expect((await childAgentTree("claude", parent))[0]).toMatchObject({ state: "completed" });
      await appendFile(parentFile, JSON.stringify(woken) + "\n");
      await appendFile(parentFile, JSON.stringify({ type: "user", message: { role: "user", content: `${terminated}\n\n${approved}` } }) + "\n");
      expect((await childAgentTree("claude", parent))[0]).toMatchObject({ state: "completed" });
    } finally { process.env.CLAUDE_CONFIG_DIR = old; await rm(root, { recursive: true, force: true }); }
  }, 10_000);

  it("relation-gates Claude sidechain transcripts and tracks completion", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "phren-claude-children-"));
    const old = process.env.CLAUDE_CONFIG_DIR; process.env.CLAUDE_CONFIG_DIR = root;
    const parent = "cccccccc-3333-4333-8333-333333333333", agentId = "a1234worker";
    const project = path.join(root, "projects/project"); await mkdir(path.join(project, parent, "subagents"), { recursive: true });
    const launch = { type: "user", toolUseResult: { status: "async_launched", agentId, description: "Review scripts" },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-claude", content: "launched" }] } };
    const finished = { type: "queue-operation", operation: "enqueue",
      content: `<task-notification><task-id>${agentId}</task-id><status>completed</status></task-notification>` };
    await writeFile(path.join(project, `${parent}.jsonl`), [launch, finished].map(JSON.stringify).join("\n") + "\n");
    const childFile = path.join(project, parent, "subagents", `agent-${agentId}.jsonl`);
    await writeFile(childFile, [{ type: "user", isSidechain: true, sessionId: parent, agentId,
      message: { role: "user", content: "Inspect the scripts" } }, { type: "assistant", isSidechain: true,
      sessionId: parent, agentId, message: { model: "claude-fable-5-1", role: "assistant", content: "Review complete" } }].map(JSON.stringify).join("\n") + "\n");
    try {
      const tree = await childAgentTree("claude", parent);
      expect(tree).toHaveLength(1);
      expect(tree[0]).toMatchObject({ provider: "claude", path: "Review scripts", callId: "tool-claude", state: "completed", model: "claude-fable-5-1" });
      expect(tree[0].transcript).toMatch(new RegExp(`[\\\\/]subagents[\\\\/]agent-${agentId}\\.jsonl$`));
      expect(publicChildAgents(tree)[0]).toMatchObject({ model: "claude-fable-5-1" });
      expect(publicChildAgents(tree)[0]).not.toHaveProperty("session");
      expect(publicChildAgents(tree)[0]).not.toHaveProperty("transcript");
      const childPage = await new TranscriptReader(childFile, "claude", undefined, undefined, true).read();
      expect(childPage.entries).toHaveLength(2);
      // The rows reach the phone as ordinary turns of that conversation.
      expect(childPage.entries.every(entry => entry.raw.isSidechain === undefined)).toBe(true);
      expect((await new TranscriptReader(childFile, "claude").read()).entries).toHaveLength(0);
    } finally { process.env.CLAUDE_CONFIG_DIR = old; await rm(root, { recursive: true, force: true }); }
  });

  it("counts a Claude child the orchestrator stopped as finished", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "phren-claude-killed-"));
    const old = process.env.CLAUDE_CONFIG_DIR; process.env.CLAUDE_CONFIG_DIR = root;
    const parent = "dddddddd-4444-4444-8444-444444444444", agentId = "k1lledworker";
    const project = path.join(root, "projects/project"); await mkdir(path.join(project, parent, "subagents"), { recursive: true });
    const launch = { type: "user", toolUseResult: { status: "async_launched", agentId, description: "Build the panel" },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-killed", content: "launched" }] } };
    const killed = { type: "queue-operation", operation: "enqueue",
      content: `<task-notification><task-id>${agentId}</task-id><status>killed</status><summary>Agent was stopped</summary></task-notification>` };
    await writeFile(path.join(project, `${parent}.jsonl`), [launch, killed].map(JSON.stringify).join("\n") + "\n");
    await writeFile(path.join(project, parent, "subagents", `agent-${agentId}.jsonl`), [{ type: "user", isSidechain: true, sessionId: parent, agentId,
      message: { role: "user", content: "Build it" } }, { type: "user", isSidechain: true, sessionId: parent, agentId,
      message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }].map(JSON.stringify).join("\n") + "\n");
    try {
      const tree = await childAgentTree("claude", parent);
      expect(tree).toHaveLength(1);
      expect(tree[0]).toMatchObject({ path: "Build the panel", callId: "tool-killed", state: "completed" });
    } finally { process.env.CLAUDE_CONFIG_DIR = old; await rm(root, { recursive: true, force: true }); }
  });

  it("picks up a Claude child whose transcript appears after its launch was recorded", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "phren-claude-late-child-"));
    const old = process.env.CLAUDE_CONFIG_DIR; process.env.CLAUDE_CONFIG_DIR = root;
    const parent = "eeeeeeee-5555-4555-8555-555555555555", agentId = "late1worker";
    const project = path.join(root, "projects/project"); await mkdir(project, { recursive: true });
    const launch = { type: "user", toolUseResult: { status: "async_launched", agentId, description: "Late starter" },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-late", content: "launched" }] } };
    await writeFile(path.join(project, `${parent}.jsonl`), JSON.stringify(launch) + "\n");
    try {
      // The launch is in the parent; the child has not written a row yet.
      expect(await childAgentTree("claude", parent)).toEqual([]);
      await mkdir(path.join(project, parent, "subagents"), { recursive: true });
      await writeFile(path.join(project, parent, "subagents", `agent-${agentId}.jsonl`), JSON.stringify({ type: "user", isSidechain: true,
        sessionId: parent, agentId, message: { role: "user", content: "Start late" } }) + "\n");
      // The parent file is unchanged, so a plain signature cache would still
      // say "no children" — the pending launch is rechecked instead.
      await new Promise(resolve => setTimeout(resolve, 2_100));
      const tree = await childAgentTree("claude", parent);
      expect(tree).toHaveLength(1);
      expect(tree[0]).toMatchObject({ provider: "claude", path: "Late starter", callId: "tool-late", state: "running" });
      expect(tree[0]).not.toHaveProperty("model");
      expect(publicChildAgents(tree)[0]).not.toHaveProperty("model");
    } finally { process.env.CLAUDE_CONFIG_DIR = old; await rm(root, { recursive: true, force: true }); }
  }, 10_000);

  it("merges parent-bound opencode fan-outs into the provider-neutral tree", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "phren-opencode-child-")), job = "review-job";
    const parent = "dddddddd-4444-4444-8444-444444444444", directory = path.join(root, ".runtime/agent-fanouts", job);
    await mkdir(directory, { recursive: true }); await writeFile(path.join(directory, "events.jsonl"), "");
    await writeFile(path.join(directory, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: job,
      parent: { provider: "copilot", session: parent }, provider: "opencode", taskLabel: "DeepSeek review",
      cwd: "/repo", worktree: "/repo-wt", model: "deepseek", eventLog: "events.jsonl",
      createdAt: "2026-09-19T19:00:00.000Z", startedAt: "2026-09-19T19:00:00.000Z",
      updatedAt: "2026-09-19T19:00:00.000Z", status: "running" }));
    const old = process.env.PHREN_PATH; process.env.PHREN_PATH = root;
    try {
      const tree = await childAgentTree("copilot", parent);
      expect(tree).toHaveLength(1);
      expect(tree[0]).toMatchObject({ provider: "opencode", path: "DeepSeek review", state: "running" });
      expect(publicChildAgents(tree)[0]).toMatchObject({ model: "deepseek" });
      expect(publicChildAgents(tree)[0]).not.toHaveProperty("transcript");
    } finally { process.env.PHREN_PATH = old; await rm(root, { recursive: true, force: true }); }
  });
});

describe("pasted_content wrappers on Claude user turns", () => {
  // Herdr's agent.prompt delivers the phone's message as a bracketed paste,
  // which Claude Code files wrapped this way — even for one-line messages.
  const wrapped = '\n\n<pasted_content id="ff37">\nThey are in /Projects actually\n</pasted_content id="ff37">\n';

  it("keeps only what the user wrote", () => {
    expect(unwrapPastedContent(wrapped)).toBe("They are in /Projects actually");
    expect(unwrapPastedContent('<pasted_content>\nline 1\n\nline 2\n</pasted_content>\n\n and a typed remark'))
      .toBe("line 1\n\nline 2\n\n and a typed remark");
    expect(unwrapPastedContent("[Image #1]\n\n<pasted_content id=\"71ee\">\nLook at this\n</pasted_content id=\"71ee\">\n")).toBe("[Image #1]\n\nLook at this");
    expect(unwrapPastedContent("plain text\n")).toBe("plain text\n");
  });

  it("unwraps string and text-block user content but leaves assistant and tool rows alone", () => {
    expect(visibleEvent({ type: "user", message: { role: "user", content: wrapped } }, "claude"))
      .toEqual({ type: "user", message: { role: "user", content: "They are in /Projects actually" } });
    const blocks = { type: "user", message: { role: "user", content: [{ type: "text", text: wrapped }, { type: "image" }] } };
    expect(visibleEvent(blocks, "claude")).toEqual({ type: "user", message: { role: "user", content: [{ type: "text", text: "They are in /Projects actually" }, { type: "image" }] } });
    const assistant = { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: wrapped }] } };
    expect(visibleEvent(assistant, "claude")).toEqual(assistant);
    const toolResult = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: wrapped }] } };
    expect(visibleEvent(toolResult, "claude")).toEqual(toolResult);
  });
});

describe("model and effort in effect", () => {
  it("keeps Claude's per-row effort and Codex's turn effort", () => {
    const claude = { type: "assistant", uuid: "u1", effort: "high", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Done." }] } };
    expect(visibleEvent(claude, "claude")).toMatchObject({ effort: "high", message: { model: "claude-opus-5-5" } });
    const codex = { type: "turn_context", timestamp: "t", payload: { model: "gpt-6-sol", effort: "xhigh", cwd: "/private", approval_policy: "never" } };
    expect(visibleEvent(codex, "codex")).toEqual({ type: "turn_context", timestamp: "t", payload: { model: "gpt-6-sol", effort: "xhigh", approval_policy: "never" } });
  });
});

describe("permission and plan state", () => {
  it("keeps Claude's permission-mode rows, user-row modes and fast speed, nothing else of the row", () => {
    expect(visibleEvent({ type: "permission-mode", permissionMode: "plan", sessionId: "s", cwd: "/private" }, "claude")).toEqual({ type: "permission-mode", permissionMode: "plan" });
    expect(visibleEvent({ type: "permission-mode", permissionMode: "a b" }, "claude")).toBeUndefined();
    expect(visibleEvent({ type: "user", uuid: "u", permissionMode: "acceptEdits", message: { role: "user", content: "hi" } }, "claude")).toMatchObject({ permissionMode: "acceptEdits" });
    expect(visibleEvent({ type: "assistant", uuid: "a", message: { role: "assistant", model: "m", usage: { speed: "fast" }, content: [{ type: "text", text: "ok" }] } }, "claude"))
      .toMatchObject({ message: { usage: { speed: "fast" } } });
  });

  it("keeps only the safe form of Codex's turn settings", () => {
    const codex = { type: "turn_context", timestamp: "t", payload: { model: "gpt-6-sol", cwd: "/private", developer_instructions: "secret", approval_policy: "on-request", approvals_reviewer: "auto_review",
      sandbox_policy: { type: "workspace-write", writable_roots: ["/private"] }, collaboration_mode: { mode: "plan", settings: { developer_instructions: "secret" } } } };
    expect(visibleEvent(codex, "codex")).toEqual({ type: "turn_context", timestamp: "t", payload: { model: "gpt-6-sol", approval_policy: "on-request",
      approvals_reviewer: "auto_review", sandbox_policy: { type: "workspace-write" }, collaboration_mode: { mode: "plan" } } });
    const granular = { type: "turn_context", payload: { model: "m", approval_policy: { granular: { rules: true } } } };
    expect(visibleEvent(granular, "codex")).toEqual({ type: "turn_context", payload: { model: "m", approval_policy: "granular" } });
  });
});

describe("Codex async question answers", () => {
  it("shows Codex's question reply envelope as the question and its answer", () => {
    const text = '<send_user_message_question_reply>\n[{"answer":"Yes, clear the day-old lock","question":"May I release the lock?","questionItemId":"[\\"request_user_input_async\\",\\"call_q\\",0]"}]\n</send_user_message_question_reply>';
    const raw = { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } };
    expect(visibleEvent(raw, "codex")).toEqual({ type: "response_item", payload: { type: "message", role: "user",
      content: [{ type: "input_text", text: "> May I release the lock?\n\nYes, clear the day-old lock" }] } });
    const withImage = { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text },
      { type: "input_text", text: "Attached files on this computer:\n/u/shot.png" }, { type: "input_image", image_url: "data:image/png;base64,AAAA" }] } };
    expect((visibleEvent(withImage, "codex") as any).payload.content).toEqual([{ type: "input_text", text: "> May I release the lock?\n\nYes, clear the day-old lock" },
      { type: "input_text", text: "Attached files on this computer:\n/u/shot.png" }, { type: "input_image", image_url: "data:image/png;base64,AAAA" }]);
    const plain = { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Keep going" }] } };
    expect(visibleEvent(plain, "codex")).toBe(plain);
  });
});

describe("Codex code-mode projection", () => {
  let root: string, file: string;
  beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "phren-codemode-")); file = path.join(root, "rollout.jsonl"); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("projects a native custom tool call into an apply_patch block with its per-file counts", async () => {
    const source = 'const patch = "*** Begin Patch\\n*** Update File: src/a.ts\\n@@\\n context\\n-old\\n+new\\n*** End Patch";\ntext(await tools.apply_patch(patch));';
    const call = { type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "code-1", input: source } };
    const result = { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "code-1", output: "Done" } };
    await writeFile(file, [call, result].map(JSON.stringify).join("\n") + "\n");
    const page = await new TranscriptReader(file, "codex").read();
    const projected = page.entries.map(entry => entry.raw as any).find(raw => raw.payload?.type === "function_call");
    expect(projected.payload).toMatchObject({ type: "function_call", name: "apply_patch", call_id: "code-1:1" });
    const patch = JSON.parse(projected.payload.arguments).patch as string;
    expect(patch.startsWith("*** Begin Patch")).toBe(true);
    expect(patch.split("\n").filter(line => line.startsWith("+"))).toHaveLength(1);
    expect(patch.split("\n").filter(line => line.startsWith("-"))).toHaveLength(1);
    expect(page.entries.find(entry => (entry.raw as any).payload?.type === "custom_tool_call_output")?.raw)
      .toMatchObject({ payload: { call_id: "code-1:1" } });
  });

  it("leaves a custom tool call that runs no recognized tool unchanged", async () => {
    const call = { type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "code-2", input: "const out = await tools.search('needle');" } };
    await writeFile(file, JSON.stringify(call) + "\n");
    const page = await new TranscriptReader(file, "codex").read();
    expect(page.entries.map(entry => entry.raw)).toEqual([call]);
  });

  it("projects a source object carried in function-call arguments", async () => {
    const source = 'text(await tools.shell({command: "git status --short"}));';
    const call = { type: "response_item", payload: { type: "function_call", name: "exec", call_id: "code-3", arguments: JSON.stringify({ source }) } };
    await writeFile(file, JSON.stringify(call) + "\n");
    const page = await new TranscriptReader(file, "codex").read();
    const projected = page.entries.map(entry => entry.raw as any).find(raw => raw.payload?.type === "function_call");
    expect(projected.payload).toMatchObject({ name: "shell", call_id: "code-3:1" });
    const args = JSON.parse(projected.payload.arguments);
    expect(args.command).toBe("git status --short");
    expect(args.source).toBe(source);
  });
});

describe("Claude narration", () => {
  // Signatures are protobuf: a length-prefixed field 8 names the block's kind.
  const signature = (kind: string) => Buffer.from([0x08, 0x04, 0x12, 0x10, 0x0a, 0x11, 0x08, 0x12, 0x18, 0x02, 0x38, 0x01,
    0x42, kind.length, ...Buffer.from(kind), 0x12, 0x0c, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]).toString("base64");

  it("shows narration the terminal shows and keeps private reasoning redacted", () => {
    const row = { type: "assistant", message: { role: "assistant", content: [
      { type: "thinking", thinking: "That's a real gap: the phone can't open a session while sshd is fine.", signature: signature("narration") },
      { type: "thinking", thinking: "", signature: signature("thinking") },
      { type: "thinking", thinking: "private chain of thought", signature: signature("thinking") },
      { type: "text", text: "Done." },
    ] } };
    expect((visibleEvent(row, "claude") as any).message.content).toEqual([
      { type: "text", text: "That's a real gap: the phone can't open a session while sshd is fine.", narration: true },
      { type: "redacted" },
      { type: "redacted" },
      { type: "text", text: "Done." },
    ]);
  });

  it("never treats an unsigned or malformed thinking block as narration", () => {
    const row = { type: "assistant", message: { role: "assistant", content: [
      { type: "thinking", thinking: "no signature" },
      { type: "thinking", thinking: "junk", signature: "!!!not base64!!!" },
    ] } };
    expect((visibleEvent(row, "claude") as any).message.content).toEqual([{ type: "redacted" }, { type: "redacted" }]);
  });
});

describe("Claude question resolution in streamed transcript pages", () => {
  let root: string, file: string;
  const ask = (id = "ask-1", assistant = "assistant-1", timestamp = "2026-11-02T01:00:00Z") => ({ type: "assistant", timestamp,
    message: { id: assistant, role: "assistant", content: [{ type: "tool_use", id, name: "AskUserQuestion", input: {
      questions: [{ question: "Pick one?", header: "Choice", options: [{ label: "A" }, { label: "B" }] }] } }] } });
  const resolutions = (page: Awaited<ReturnType<TranscriptReader["read"]>>) => page.entries.flatMap(entry => {
    const content = (entry.raw.message as Json)?.content;
    return Array.isArray(content) ? (content as Json[]).filter(block => block.type === "tool_result").map(block => block.tool_use_id) : [];
  });
  beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "phren-question-lifecycle-")); file = path.join(root, "transcript.jsonl"); });
  afterEach(async () => { await rm(root, { recursive: true }); });
  it.each([
    { name: "matching result", event: { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "ask-1", content: "Cancelled", is_error: true }] } } },
    { name: "next assistant turn without a result", event: { type: "assistant", message: { id: "assistant-2", role: "assistant", content: [{ type: "text", text: "Continuing after the terminal answer." }] } } },
    { name: "next owner prompt without a result", event: { type: "user", message: { role: "user", content: "Cancel that and continue." } } },
  ])("resolves on $name across live reads and reconnects", async ({ event }) => {
    await writeFile(file, JSON.stringify(ask()) + "\n");
    const reader = new TranscriptReader(file, "claude");
    expect(resolutions(await reader.read())).toEqual([]);
    await appendFile(file, JSON.stringify(event) + "\n");
    const page = await reader.read();
    expect(page.reset).toBe(true);
    expect(resolutions(page)).toContain("ask-1");
    expect(resolutions(await new TranscriptReader(file, "claude").read())).toContain("ask-1");
    // A delayed real result cannot reopen the question.
    await appendFile(file, JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "ask-1", content: "A" }] } }) + "\n");
    expect(resolutions(await new TranscriptReader(file, "claude").read())).toContain("ask-1");
  });
  it("replaces the transcript tail on a lifecycle boundary without a new row", async () => {
    const original = JSON.stringify(ask()) + "\n";
    await writeFile(file, original);
    const reader = new TranscriptReader(file, "claude");
    await reader.read();
    reader.resolveClaudeQuestionsThrough(Date.parse("2026-11-02T01:00:01Z"));
    const page = await reader.read();
    expect(page.reset).toBe(true);
    expect(resolutions(page)).toEqual(["ask-1"]);
    expect(await readFile(file, "utf8")).toBe(original);
    // A new question belongs to the next turn, after that boundary.
    await appendFile(file, JSON.stringify(ask("ask-2", "assistant-2", "2026-11-02T01:00:02Z")) + "\n");
    expect(resolutions(await reader.read())).not.toContain("ask-2");
  });
  it("retains a question through same-message chunks, unrelated results and background notices", async () => {
    const events = [ask(), { type: "assistant", message: { id: "assistant-1", content: [{ type: "text", text: "Same turn chunk" }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "other", content: "Done" }] } },
      { type: "user", isMeta: true, message: { content: "Background" } },
      { type: "assistant", isSidechain: true, message: { id: "child", content: [{ type: "text", text: "Child done" }] } },
      { type: "assistant", origin: { kind: "task-notification" }, message: { id: "background", content: [{ type: "text", text: "Background done" }] } },
      { type: "queue-operation", operation: "enqueue", content: "Queued owner message" }];
    await writeFile(file, events.map(event => JSON.stringify(event)).join("\n") + "\n");
    expect(resolutions(await new TranscriptReader(file, "claude").read())).not.toContain("ask-1");
  });
});
