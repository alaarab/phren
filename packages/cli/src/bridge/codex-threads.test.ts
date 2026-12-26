import { mkdir, mkdtemp, open, readFile, rename, rm, utimes, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codexThreadPreview, materializeCodexThread, materializedPath, openCodexThreadStore, queuedQuestion, threadHealth } from "./codex-threads.js";
import { childAgentTree, TranscriptReader, transcriptPath } from "./transcripts.js";
import { currentStep } from "./steps.js";
import { matchingOffsets, promptHash, PromptDeliveries } from "./prompt-deliveries.js";

const thread = "01a0aaaa-1111-7222-8333-444444444444";

// Codex 0.155's thread store is SQLite, read through node:sqlite (Node 22.5+).
// On Node 20 the Hook skips it and these fixtures cannot be built.
const hasNodeSqlite = await import("node:sqlite").then(() => true, () => false);

describe.skipIf(!hasNodeSqlite)("Codex thread store", () => {
  let root: string, bridge: string, oldCodex: string | undefined, oldBridge: string | undefined;
  let db: any;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "phren-codex-store-")); bridge = path.join(root, "bridge");
    oldCodex = process.env.CODEX_HOME; oldBridge = process.env.PHREN_BRIDGE_HOME;
    process.env.CODEX_HOME = path.join(root, "codex"); process.env.PHREN_BRIDGE_HOME = bridge;
    await mkdir(process.env.CODEX_HOME, { recursive: true });
    const sqlite = await import("node:sqlite");
    db = new sqlite.DatabaseSync(path.join(process.env.CODEX_HOME, "thread_history_1.sqlite"));
    db.exec("create table thread_items (thread_id text, turn_id text, item_id text, rollout_ordinal integer, created_at_ms integer, item_json text, item_type text, updated_at_ordinal integer, primary key (thread_id, turn_id, item_id))");
    db.exec("create table thread_turns (thread_id text, turn_id text, rollout_ordinal integer, status text, started_at integer, rollout_end_ordinal integer, primary key (thread_id, turn_id))");
    const state = new sqlite.DatabaseSync(path.join(process.env.CODEX_HOME, "state_5.sqlite"));
    state.exec("create table threads (id text primary key, rollout_path text, model text, cwd text, source text)");
    state.prepare("insert into threads values (?, ?, ?, ?, ?)").run(thread, "/home/sam/.codex/sessions/2026/09/20/rollout-x.jsonl", "gpt-5.6-sol", "/home/sam/app", "cli");
    state.close();
  });
  afterEach(async () => {
    db?.close();
    process.env.CODEX_HOME = oldCodex; process.env.PHREN_BRIDGE_HOME = oldBridge;
    await rm(root, { recursive: true, force: true });
  });
  const insert = (ordinal: number, item: Record<string, unknown>, updated = ordinal) =>
    db.prepare("insert or replace into thread_items values (?, 'turn-1', ?, ?, ?, ?, ?, ?)").run(thread, String(item.id), ordinal, 1000 + ordinal, JSON.stringify(item), String(item.type), updated);
  const turn = (status: string, end: number | null = null) =>
    db.prepare("insert or replace into thread_turns values (?, 'turn-1', 1, ?, 1, ?)").run(thread, status, end);
  const ageCursor = async (minutes: number) => {
    const date = new Date(Date.now() - minutes * 60_000);
    await utimes(materializedPath(thread) + ".state.json", date, date);
    return date;
  };

  it("reads the threads and turns a request's shared store discovers after it opened", async () => {
    const store = openCodexThreadStore();
    try {
      expect(await store.sessions(10, "")).toEqual([]);
      turn("completed", 1);
      insert(1, { type: "userMessage", id: "u1", content: [{ type: "text", text: "shared connection question" }] });
      expect(await store.sessions(10, "")).toEqual([thread]);
      expect(await store.turnSettled(thread, "turn-1")).toBe(true);
      expect(await store.materialize(thread)).toBe(materializedPath(thread));
    } finally { await store.close(); }
  });

  it.skipIf(process.platform === "win32")("reopens a store replaced while the request holds it open", async () => {
    const store = openCodexThreadStore();
    try {
      turn("completed", 1);
      insert(1, { type: "userMessage", id: "u1", content: [{ type: "text", text: "before replacement" }] });
      expect(await store.sessions(10, "")).toEqual([thread]);

      db.close();
      db = undefined;
      const replacementThread = "01a0bbbb-1111-7222-8333-444444444444";
      const replacementFile = path.join(root, "replacement.sqlite");
      const sqlite = await import("node:sqlite");
      const replacement = new sqlite.DatabaseSync(replacementFile);
      replacement.exec("create table thread_items (thread_id text, turn_id text, item_id text, rollout_ordinal integer, created_at_ms integer, item_json text, item_type text, updated_at_ordinal integer, primary key (thread_id, turn_id, item_id))");
      replacement.exec("create table thread_turns (thread_id text, turn_id text, rollout_ordinal integer, status text, started_at integer, rollout_end_ordinal integer, primary key (thread_id, turn_id))");
      replacement.prepare("insert into thread_turns values (?, 'turn-1', 1, 'completed', 1, 1)").run(replacementThread);
      replacement.prepare("insert into thread_items values (?, 'turn-1', 'u1', 1, 1000, ?, 'userMessage', 1)")
        .run(replacementThread, JSON.stringify({ type: "userMessage", id: "u1", content: [{ type: "text", text: "after replacement" }] }));
      replacement.close();
      await rename(replacementFile, path.join(process.env.CODEX_HOME!, "thread_history_1.sqlite"));

      expect(await store.sessions(10, "")).toEqual([replacementThread]);
      expect(await store.turnSettled(replacementThread, "turn-1")).toBe(true);
      expect(await store.turnSettled(thread, "turn-1")).toBeUndefined();
    } finally { await store.close(); }
  });

  it("keeps new items behind the unscanned part of a paused projection", async () => {
    db.exec("begin");
    for (let i = 1; i <= 300; i++) insert(i, { type: "agentMessage", id: String(i), text: "Message " + i });
    db.exec("commit");
    await materializeCodexThread(thread, Infinity, 128);
    insert(301, { type: "agentMessage", id: "301", text: "Message 301" });
    const file = (await materializeCodexThread(thread))!;
    const messages = (await readFile(file, "utf8")).match(/Message \d+/g);
    expect(messages).toEqual(Array.from({ length: 301 }, (_, i) => "Message " + (i + 1)));
  });

  it("does not save a new streaming reply that starts during a batch write", async () => {
    db.exec("PRAGMA journal_mode=WAL");
    turn("completed", 2);
    insert(1, { type: "agentMessage", id: "first", text: "x".repeat(530_000) });
    insert(2, { type: "agentMessage", id: "second", text: "Complete" });
    const probe = await open(path.join(root, "probe"), "w");
    const handles = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const append = handles.appendFile;
    const writes = vi.spyOn(handles, "appendFile").mockImplementationOnce(async function (this: FileHandle, ...args: Parameters<FileHandle["appendFile"]>) {
      await append.apply(this, args);
      turn("inProgress");
      insert(3, { type: "agentMessage", id: "stream", text: "Partial" });
    });
    try {
      const file = (await materializeCodexThread(thread))!;
      expect(writes).toHaveBeenCalled();
      expect(await readFile(file, "utf8")).not.toContain("Partial");
      await materializeCodexThread(thread);
      expect(await readFile(file, "utf8")).not.toContain("Partial");
      insert(3, { type: "agentMessage", id: "stream", text: "Final answer" }, 4);
      turn("completed", 4);
      await materializeCodexThread(thread);
      expect((await readFile(file, "utf8")).match(/Final answer/g)).toHaveLength(1);
    } finally { writes.mockRestore(); }
  });

  it.each(["missing", "stale"])("rebuilds after a crash with a %s checkpoint byte count", async mode => {
    insert(1, { type: "agentMessage", id: "one", text: "First" });
    const file = (await materializeCodexThread(thread))!;
    const checkpoint = JSON.parse(await readFile(file + ".state.json", "utf8"));
    if (mode === "missing") delete checkpoint.bytes;
    else checkpoint.bytesFor = "old cursor";
    insert(2, { type: "agentMessage", id: "two", text: "Second" });
    await materializeCodexThread(thread);
    const expected = await readFile(file, "utf8");
    await writeFile(file + ".state.json", JSON.stringify(checkpoint));
    expect(await materializeCodexThread(thread)).toBe(file);
    expect(await readFile(file, "utf8")).toEqual(expected);
  });

  it("finishes the second rename without replaying a published cold projection", async () => {
    insert(1, { type: "agentMessage", id: "saved", text: "Already projected" });
    const file = (await materializeCodexThread(thread))!;
    const checkpoint = file + ".state.json";
    await rename(checkpoint, file + ".building.state.json");
    const parses = vi.spyOn(JSON, "parse");
    try {
      expect(await materializeCodexThread(thread)).toBe(file);
      expect(parses.mock.calls.some(([text]) => String(text).includes("Already projected"))).toBe(false);
      expect(JSON.parse(await readFile(checkpoint, "utf8")).forwardDone).toBe(true);
    } finally { parses.mockRestore(); }
  });

  it("keeps cumulative cold checkpoint bytes within three final maps", async () => {
    db.exec("create index rollout on thread_items(thread_id, rollout_ordinal, item_id); begin");
    const text = "x".repeat(32_768);
    for (let i = 0; i < 1152; i++) insert(i, { type: "agentMessage", id: "message-" + i, text });
    db.exec("commit");
    const writes = vi.spyOn(await import("./protocol.js"), "atomic");
    try {
      const file = (await materializeCodexThread(thread))!;
      const sizes = writes.mock.calls.filter(([name]) => name === file + ".building.state.json")
        .map(([, value]) => Buffer.byteLength(String(value)));
      expect(sizes.length).toBeGreaterThan(1);
      expect(sizes.reduce((a, n) => a + n, 0)).toBeLessThanOrEqual(3 * sizes.at(-1)!);
    } finally { writes.mockRestore(); }
  }, 20_000);

  it("projects each cold item once in bounded writes and resumes a private build byte for byte", async () => {
    turn("completed", 400);
    db.exec("begin");
    for (let i = 1; i <= 400; i++) insert(i, { type: "agentMessage", id: "sample-" + i, text: i + "界".repeat(2200) });
    db.exec("commit");
    const file = materializedPath(thread);
    const probe = await open(path.join(root, "probe"), "w");
    const handles = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const writes = vi.spyOn(handles, "appendFile");
    const parses = vi.spyOn(JSON, "parse");
    try {
      expect(await materializeCodexThread(thread)).toBe(file);
      expect(parses.mock.calls.filter(([text]) => typeof text === "string" && text.startsWith('{"type":"agentMessage","id":"sample-'))).toHaveLength(400);
      const sizes = writes.mock.calls.map(([data]) => Buffer.byteLength(String(data)));
      expect(sizes.length).toBeGreaterThan(1);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(1_048_576);
    } finally { parses.mockRestore(); writes.mockRestore(); }
    const whole = await readFile(file, "utf8");
    expect(whole.trim().split("\n")).toHaveLength(402);
    await rm(file);
    await rm(file + ".state.json");
    await materializeCodexThread(thread, Infinity, 90);
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(file + ".building.state.json", "utf8")).scanOrdinal).toBe(90);
    expect(await materializeCodexThread(thread)).toBe(file);
    expect(await readFile(file, "utf8")).toBe(whole);
  });

  it.each([false, true])("rebuilds an uncheckpointed projection once (partial last row %s)", async partial => {
    insert(1, { type: "agentMessage", id: "reply", text: "Only once" });
    const file = (await materializeCodexThread(thread))!;
    const whole = await readFile(file, "utf8");
    await rm(file + ".state.json");
    if (partial) await writeFile(file, whole.slice(0, -8));
    expect(await materializeCodexThread(thread)).toBe(file);
    const restored = await readFile(file, "utf8");
    expect(restored).toBe(whole);
    expect(restored.match(/session_meta/g)).toHaveLength(1);
  });

  it("skips aggregates and emission maps on idle ticks and detects an in-place WAL update", async () => {
    db.exec("PRAGMA journal_mode=WAL");
    turn("inProgress");
    const command = { type: "commandExecution", id: "exec", command: "pwd", status: "inProgress" };
    insert(1, command);
    const file = (await materializeCodexThread(thread))!;
    const prepare = vi.spyOn(Object.getPrototypeOf(db) as { prepare(sql: string): unknown }, "prepare");
    const parses = vi.spyOn(JSON, "parse");
    try {
      for (let i = 0; i < 5; i++) {
        expect(await materializeCodexThread(thread)).toBe(file);
        expect(await threadHealth(thread, "working")).toEqual({ stalled: false });
      }
      const states = parses.mock.calls.filter(([text]) => typeof text === "string" && text.includes('"done":{'));
      expect(states.reduce((sum, [text]) => sum + Buffer.byteLength(text), 0)).toBe(0);
      expect(states).toHaveLength(0);
      expect(prepare.mock.calls.filter(([sql]) => /count\(\*\)/i.test(String(sql)))).toHaveLength(0);
      insert(1, { ...command, status: "completed", aggregatedOutput: "sample output", exitCode: 0 }, 2);
      expect(await materializeCodexThread(thread)).toBe(file);
      expect(await readFile(file, "utf8")).toContain("sample output");
    } finally { prepare.mockRestore(); parses.mockRestore(); }
  });

  it("does not repeat rows a crash left behind without their state, and rebuilds a cut file", async () => {
    turn("completed", 1);
    insert(1, { type: "userMessage", id: "u1", content: [{ type: "text", text: "First question" }] });
    const file = (await materializeCodexThread(thread))!, stateFile = file + ".state.json";
    const before = await readFile(stateFile, "utf8");
    insert(2, { type: "userMessage", id: "u2", content: [{ type: "text", text: "Second question" }] });
    await materializeCodexThread(thread);
    const whole = await readFile(file, "utf8");
    // Killed between the append and the state's write.
    await writeFile(stateFile, before);
    await materializeCodexThread(thread);
    expect(await readFile(file, "utf8")).toBe(whole);
    await writeFile(file, whole.slice(0, 40));
    await materializeCodexThread(thread);
    expect(await readFile(file, "utf8")).toBe(whole);
    // A stale byte count from an older Hook must never cut valid history.
    await writeFile(stateFile, JSON.stringify({ ...JSON.parse(await readFile(stateFile, "utf8")), bytes: 10, bytesFor: "older" }));
    await materializeCodexThread(thread);
    expect(await readFile(file, "utf8")).toBe(whole);
  });

  it("keeps growing agent-message deltas out of history until the turn finishes", async () => {
    turn("inProgress");
    insert(1, { type: "userMessage", id: "u1", content: [{ type: "text", text: "Hello" }] });
    insert(2, { type: "agentMessage", id: "a1", text: "First words" });
    const file = (await materializeCodexThread(thread))!;
    expect(await codexThreadPreview(thread)).toEqual({ turnStartedAt: "1970-01-01T00:00:01.000Z", text: "First words" });
    expect(await readFile(file, "utf8")).not.toContain("First words");
    insert(2, { type: "agentMessage", id: "a1", text: "First words grow" }, 3);
    await materializeCodexThread(thread);
    expect((await codexThreadPreview(thread))?.text).toBe("First words grow");
    expect(await readFile(file, "utf8")).not.toContain("First words");
    // Completion can update just the turn table, without changing any item.
    turn("completed", 4);
    await materializeCodexThread(thread);
    expect(await codexThreadPreview(thread)).toBeUndefined();
    expect((await new TranscriptReader(file, "codex").read()).entries.filter(e => (e.raw as any).payload?.role === "assistant")).toHaveLength(1);
    expect(await readFile(file, "utf8")).toContain("First words grow");
  });

  it("keeps a reply streaming when queued input follows it in the same turn", async () => {
    turn("inProgress");
    insert(1, { type: "userMessage", id: "u1", content: [{ type: "text", text: "Explain this" }] });
    insert(2, { type: "agentMessage", id: "a1", text: "First words" });
    const file = (await materializeCodexThread(thread))!;
    insert(3, { type: "userMessage", id: "u2", status: "queued", content: [{ type: "text", text: "Run checks next" }] });
    await materializeCodexThread(thread);
    expect((await codexThreadPreview(thread))?.text).toBe("First words");
    expect(await readFile(file, "utf8")).not.toContain("First words");
    insert(2, { type: "agentMessage", id: "a1", text: "First words, now complete" }, 4);
    turn("completed", 5);
    await materializeCodexThread(thread);
    const replies = (await new TranscriptReader(file, "codex").read()).entries
      .filter(entry => (entry.raw as any).payload?.role === "assistant");
    expect(replies).toHaveLength(1);
    expect((replies[0].raw as any).payload.content[0].text).toBe("First words, now complete");
  });

  it("exports the harness queued user item and consumes its identity without duplicating the message", async () => {
    const item = { type: "userMessage", id: "queued-user", status: "queued", content: [{ type: "text", text: "Run checks" }] };
    insert(1, item);
    const file = await transcriptPath("codex", thread);
    const queued = (await new TranscriptReader(file, "codex").read()).entries.map(e => e.raw as any).find(e => e.phrenQueued);
    expect(queued).toMatchObject({ phrenQueued: true, payload: { role: "user", content: [{ type: "input_text", text: "Run checks" }] } });
    expect(queued.phrenQueueKey).toMatch(/^[a-f0-9]{64}$/);
    insert(1, { ...item, status: "completed" }, 2);
    await materializeCodexThread(thread);
    await materializeCodexThread(thread);
    const entries = (await new TranscriptReader(file, "codex").read()).entries.map(e => e.raw as any);
    expect(entries.filter(e => e.payload?.role === "user")).toHaveLength(1);
    expect(entries.filter(e => e.type === "phren_queue_consumed")).toEqual([{ type: "phren_queue_consumed", key: queued.phrenQueueKey }]);
  });

  it("stamps a message row with when its item was created; only a reply falls back to its turn's start", async () => {
    const created = Date.parse("2026-10-28T12:00:05Z");
    db.prepare("insert or replace into thread_turns values (?, 'turn-1', 1, 'completed', ?, 4)").run(thread, created / 1000 - 5);
    db.prepare("insert into thread_items values (?, 'turn-1', 'u1', 1, ?, ?, 'userMessage', 1)").run(thread, created, JSON.stringify({ type: "userMessage", id: "u1", content: [{ type: "text", text: "Fix the build" }] }));
    // No creation time: a user row stays unstamped (its turn's start would read as older than it is), a reply takes the turn's.
    db.prepare("insert into thread_items values (?, 'turn-1', 'u2', 2, null, ?, 'userMessage', 2)").run(thread, JSON.stringify({ type: "userMessage", id: "u2", content: [{ type: "text", text: "Also lint" }] }));
    db.prepare("insert into thread_items values (?, 'turn-1', 'a1', 3, null, ?, 'agentMessage', 3)").run(thread, JSON.stringify({ type: "agentMessage", id: "a1", text: "Fixed." }));
    const rows = (await readFile((await materializeCodexThread(thread))!, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const messages = rows.filter(row => row.type === "response_item" && row.payload?.type === "message");
    expect(messages.map(row => row.timestamp)).toEqual(["2026-10-28T12:00:05.000Z", undefined, "2026-10-28T12:00:00.000Z"]);
  });

  describe("settling a phone message from the materialized thread", () => {
    const at = Date.parse("2026-10-28T12:00:00Z");
    // `updated` moves on with every write, as the store's updated_at_ordinal does, so the materializer sees each one.
    let updated = 0;
    const user = (ordinal: number, id: string, created: number, status?: string) =>
      db.prepare("insert or replace into thread_items values (?, 'turn-1', ?, ?, ?, ?, 'userMessage', ?)").run(thread, id, ordinal, created,
        JSON.stringify({ type: "userMessage", id, ...(status ? { status } : {}), content: [{ type: "text", text: "yes" }] }), ++updated);
    const rows = async () => matchingOffsets(await readFile((await materializeCodexThread(thread))!), 0, { hash: promptHash("yes"), at });

    it("never takes an earlier identical message, and takes a queued one only once the agent consumed it", async () => {
      turn("inProgress");
      // An old "yes" from an hour before the new one was typed.
      user(1, "old-yes", at - 3_600_000);
      expect(await rows()).toEqual([]);
      // The new "yes" waits in Codex's queue: not taken yet.
      user(2, "new-yes", at + 1_000, "queued");
      expect(await rows()).toEqual([]);
      // The agent takes it: its consumption marker pairs with the queued row by key.
      user(2, "new-yes", at + 1_000, "completed");
      const taken = await rows();
      expect(taken).toHaveLength(1);
      expect(taken[0].at).toBe(at + 1_000);
    });

    it("does not take an older item the copy reaches only after the message was typed (the copy's cursor)", async () => {
      turn("completed", 3);
      user(1, "first", at - 7_200_000);
      // The copy exists before the message is typed, so the message's cursor is its size (default size reader).
      await materializeCodexThread(thread);
      let now = at;
      const deliveries = new PromptDeliveries(undefined, () => now);
      const target = { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", source: "codex" as const, session: thread };
      void deliveries.expect(target, "yes", 10, undefined, "phone-yes-0003");
      deliveries.queue("phone-yes-0003", target);
      await new Promise(resolve => setTimeout(resolve, 20));
      // An hour-old "yes" the store had and the copy had not yet written lands past that cursor.
      user(2, "old-yes", at - 3_600_000);
      const pane = { pane_id: target.pane, agent: "codex", agent_status: "idle" };
      now += 1;
      deliveries.stopped(target);
      await deliveries.observe("default", [pane]);
      now += 31_000;
      await deliveries.observe("default", [pane]);
      expect(deliveries.status("phone-yes-0003", target)).toMatchObject({ state: "failed" });
    });

    it("leaves an earlier message unclaimed so a new identical one fails instead of settling on it", async () => {
      turn("completed", 3);
      user(1, "old-yes", at - 3_600_000);
      let now = at;
      const deliveries = new PromptDeliveries(undefined, () => now, undefined, async () => undefined);
      const target = { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", source: "codex" as const, session: thread };
      void deliveries.expect(target, "yes", 10, undefined, "phone-yes-0001");
      deliveries.queue("phone-yes-0001", target);
      const pane = { pane_id: target.pane, agent: "codex", agent_status: "idle" };
      now += 1;
      deliveries.stopped(target);
      await deliveries.observe("default", [pane]);
      now += 31_000;
      await deliveries.observe("default", [pane]);
      expect(deliveries.status("phone-yes-0001", target)).toMatchObject({ state: "failed" });
      // Had it been taken, its row would be newer than the message: then it settles.
      user(2, "new-yes", now + 1_000);
      const later = new PromptDeliveries(undefined, () => now, undefined, async () => undefined);
      void later.expect(target, "yes", 10, undefined, "phone-yes-0002");
      later.queue("phone-yes-0002", target);
      now += 1;
      later.stopped(target);
      await later.observe("default", [pane]);
      now += 31_000;
      await later.observe("default", [pane]);
      expect(later.status("phone-yes-0002", target)).toMatchObject({ state: "delivered" });
    });
  });

  it("materializes a thread as an append-only rollout and follows its updates", async () => {
    insert(1, { type: "userMessage", id: "u1", content: [{ type: "text", text: "Fix the build" }] });
    insert(2, { type: "reasoning", id: "r1", summary: [] });
    insert(3, { type: "commandExecution", id: "exec-1", command: "/bin/zsh -lc 'swift build'", cwd: "/home/sam/app", status: "inProgress" });
    const [file, concurrent] = await Promise.all([transcriptPath("codex", thread), transcriptPath("codex", thread)]);
    expect(concurrent).toBe(file);
    expect(file).toBe(await materializeCodexThread(thread));
    expect(file.startsWith(path.join(bridge, "codex-threads"))).toBe(true);
    let page = await new TranscriptReader(file, "codex").read();
    // session_meta is bookkeeping the reader hides; the model row shows.
    expect(page.entries.map(e => (e.raw as any).type)).toEqual(["turn_context", "response_item", "response_item"]);
    expect((page.entries[2].raw as any).payload).toMatchObject({ type: "function_call", name: "shell", call_id: "exec-1" });
    expect(await currentStep("codex", thread)).toBe("shell: swift build");
    // The command finishes: only its output is appended; nothing is rewritten.
    const before = await readFile(file, "utf8");
    insert(3, { type: "commandExecution", id: "exec-1", command: "/bin/zsh -lc 'swift build'", cwd: "/home/sam/app", status: "completed", aggregatedOutput: "Compiling\nBuild complete!\n", exitCode: 0 }, 4);
    insert(5, { type: "fileChange", id: "exec-2", status: "completed", changes: [{ path: "/home/sam/app/Sources/A.swift", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-a\n+b\n" }] });
    insert(6, { type: "mcpToolCall", id: "exec-3", server: "phren", tool: "get_tasks", status: "completed", arguments: { project: "app" }, result: { content: [{ type: "text", text: "{\"ok\":true}" }] } });
    insert(7, { type: "agentMessage", id: "m1", text: "Built and changed one file." });
    await materializeCodexThread(thread);
    const after = await readFile(file, "utf8");
    expect(after.startsWith(before)).toBe(true);
    page = await new TranscriptReader(file, "codex").read();
    const payloads = page.entries.map(e => (e.raw as any).payload ?? {});
    expect(payloads.find(p => p.type === "function_call_output" && p.call_id === "exec-1")?.output).toBe("Compiling\nBuild complete!\n[exit 0]");
    const change = page.entries.find(e => (e.raw as any).payload?.call_id === "exec-2" && (e.raw as any).payload?.type === "function_call_output")!.raw as any;
    expect(change.phren_changes["exec-2"][0]).toMatchObject({ path: "/home/sam/app/Sources/A.swift", status: "M" });
    expect(payloads.find(p => p.type === "function_call" && p.call_id === "exec-3")?.name).toBe("mcp__phren__get_tasks");
    expect(payloads.filter(p => p.type === "message").map(p => p.role)).toEqual(["user", "assistant"]);
    expect(await currentStep("codex", thread)).toBe("Writing a reply");
    expect(JSON.stringify(page)).not.toContain("reasoning");
    // Unchanged store: a refresh appends nothing.
    await materializeCodexThread(thread);
    expect(await readFile(file, "utf8")).toBe(after);
  });

  it("finds a native Codex subagent spawned into the thread store under its parent", async () => {
    const child = "01a0bbbb-2222-7333-8444-555555555555";
    const sqlite = await import("node:sqlite");
    const state = new sqlite.DatabaseSync(path.join(process.env.CODEX_HOME!, "state_5.sqlite"));
    state.prepare("insert into threads values (?, ?, ?, ?, ?)").run(child, "", "gpt-5.6-luna", "/home/sam/app",
      JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: thread, depth: 1, agent_path: "/root/luna_scan", agent_nickname: "Luna" } } }));
    state.close();
    insert(1, { type: "agentMessage", id: "msg-1", text: "Spawning a scan.", phase: "commentary" });
    insert(2, { type: "subAgentActivity", id: "call_spawn", kind: "started", agentThreadId: child, agentPath: "/root/luna_scan" });
    insert(3, { type: "subAgentActivity", id: "call_ping", kind: "interacted", agentThreadId: child, agentPath: "/root/luna_scan" });
    db.prepare("insert or replace into thread_items values (?, 'turn-1', ?, ?, ?, ?, ?, ?)")
      .run(child, "msg-c1", 1, 1001, JSON.stringify({ type: "agentMessage", id: "msg-c1", text: "Scanning.", phase: "commentary" }), "agentMessage", 1);
    turn("inProgress");
    const tree = await childAgentTree("codex", thread);
    expect(tree).toHaveLength(1);
    expect(tree[0]).toMatchObject({ session: child, state: "running", provider: "codex", path: "/root/luna_scan" });
    insert(4, { type: "subAgentActivity", id: "subagent-completed-x", kind: "completed", agentThreadId: child, agentPath: "/root/luna_scan" });
    expect((await childAgentTree("codex", thread))[0].state).toBe("completed");
  });

  it("stays a 404 for a thread the store does not know", async () => {
    await expect(transcriptPath("codex", "01a0bbbb-1111-7222-8333-444444444444")).rejects.toThrow("not available");
  });

  it("keeps a working thread healthy while its cursor is fresh", async () => {
    insert(1, { type: "agentMessage", id: "m1", text: "Still recording" });
    turn("inProgress");
    await materializeCodexThread(thread);
    await expect(threadHealth(thread, "working")).resolves.toEqual({ stalled: false });
  });

  it("reports when a working thread's unfinished turn stopped recording", async () => {
    insert(1, { type: "agentMessage", id: "m1", text: "Last recorded item" });
    turn("inProgress");
    await materializeCodexThread(thread);
    const stoppedAt = await ageCursor(11);
    const health = await threadHealth(thread, "working");
    expect(health.stalled).toBe(true);
    expect(Math.abs(Date.parse(health.since!) - stoppedAt.getTime())).toBeLessThan(2_000);
  });

  it("does not report a stale unfinished turn while its pane is idle", async () => {
    insert(1, { type: "agentMessage", id: "m1", text: "Finished pane" });
    turn("inProgress");
    await materializeCodexThread(thread);
    await ageCursor(11);
    await expect(threadHealth(thread, "idle")).resolves.toEqual({ stalled: false });
  });

  it("materializes a queued follow-up question and reads it back as the pane choice", async () => {
    insert(1, { type: "userMessage", id: "u1", content: [{ type: "text", text: "Ship it" }] });
    insert(2, { type: "question", id: "q1", status: "queued",
      questions: [{ title: "Deploy as-is?", options: ["Yes, deploy", "Hold"] }] });
    const file = await materializeCodexThread(thread);
    const page = await new TranscriptReader(file!, "codex").read();
    const texts = page.entries.map(e => (e.raw as any).payload?.content?.[0]?.text).filter(Boolean);
    expect(texts).toContain("Deploy as-is?");
    expect(await queuedQuestion(thread)).toEqual({
      title: "Deploy as-is?",
      options: [{ label: "Yes, deploy", key: "1" }, { label: "Hold", key: "2" }],
    });
    // Answered: the question is no longer the pane's choice, and the
    // transcript keeps the asking sentence once.
    insert(2, { type: "question", id: "q1", status: "answered", answers: { deploy: ["Yes, deploy"] },
      questions: [{ title: "Deploy as-is?", options: ["Yes, deploy", "Hold"] }] }, 3);
    expect(await queuedQuestion(thread)).toBeUndefined();
    await materializeCodexThread(thread);
    expect((await readFile(file!, "utf8")).match(/Deploy as-is\?/g)).toHaveLength(1);
    expect(await queuedQuestion("not-a-uuid")).toBeUndefined();
  });

  const projectedCalls = (page: { entries: { raw: any }[] }) => page.entries
    .filter(entry => entry.raw.payload?.type === "function_call" && entry.raw.payload?.name === "apply_patch")
    .map(entry => ({ id: entry.raw.payload.call_id, args: JSON.parse(entry.raw.payload.arguments) }));

  it("projects a code-mode patch assignment into an apply_patch call with its diff", async () => {
    const source = 'const patch = "*** Begin Patch\\n*** Update File: src/api/lib/sync-store.ts\\n@@ -10,3 +10,4 @@\\n context\\n-old\\n+new\\n*** End Patch";\ntext(await tools.apply_patch(patch));';
    insert(1, { type: "customToolCall", id: "call-1", name: "exec", input: source, status: "completed", aggregatedOutput: "Done" });
    const file = await materializeCodexThread(thread);
    const page = await new TranscriptReader(file!, "codex").read();
    const [call] = projectedCalls(page);
    expect(call.id).toBe("call-1:1");
    expect(call.args.patch.startsWith("*** Begin Patch")).toBe(true);
    expect(call.args.patch).toContain("*** Update File: src/api/lib/sync-store.ts");
    expect(call.args.source).toBe(source);
    // One file, one added and one removed line: the counts the patch card draws.
    expect(call.args.patch.split("\n").filter((line: string) => line.startsWith("+"))).toHaveLength(1);
    expect(call.args.patch.split("\n").filter((line: string) => line.startsWith("-"))).toHaveLength(1);
    // The result stays attached to the first projected call.
    const result = page.entries.find(entry => entry.raw.payload?.type === "custom_tool_call_output");
    expect(result?.raw.payload.call_id).toBe("call-1:1");
  });

  it("projects an inline code-mode patch literal", async () => {
    const source = 'text(await tools.apply_patch("*** Begin Patch\\n*** Update File: a.ts\\n@@\\n-x\\n+y\\n*** End Patch"));';
    insert(1, { type: "customToolCall", id: "call-2", name: "exec", input: source, status: "completed" });
    const file = await materializeCodexThread(thread);
    const page = await new TranscriptReader(file!, "codex").read();
    const [call] = projectedCalls(page);
    expect(call.id).toBe("call-2:1");
    expect(call.args.patch).toContain("*** Update File: a.ts");
  });

  it("emits one block per call in a code-mode source, in the order written", async () => {
    const source = 'const a = "*** Begin Patch\\n*** Update File: a.ts\\n@@\\n-x\\n+y\\n*** End Patch";\n'
      + 'const b = "*** Begin Patch\\n*** Add File: b.ts\\n+z\\n*** End Patch";\n'
      + "await tools.apply_patch(a);\nawait tools.shell('git status --short');\nawait tools.apply_patch(b);";
    insert(1, { type: "customToolCall", id: "call-3", name: "exec", input: source, status: "completed" });
    const file = await materializeCodexThread(thread);
    const page = await new TranscriptReader(file!, "codex").read();
    const calls = page.entries.filter(entry => entry.raw.payload?.type === "function_call")
      .map(entry => [entry.raw.payload.name, entry.raw.payload.call_id, JSON.parse(entry.raw.payload.arguments)]);
    expect(calls.map(([name, id]) => [name, id])).toEqual([
      ["apply_patch", "call-3:1"], ["shell", "call-3:2"], ["apply_patch", "call-3:3"],
    ]);
    expect(calls[1][2].command).toBe("git status --short");
    expect(calls[2][2].patch).toContain("*** Add File: b.ts");
  });
});
