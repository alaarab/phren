import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { appendFile, mkdir, mkdtemp, open, readdir, rm, truncate, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeLongTranscript } from "./__fixtures__/long-transcript.js";
import { claudeInputState } from "./claude-input-state.js";
import { PAGE_BYTES } from "./transcript-budget.js";
import { claudeChildAgents } from "./transcript-claude.js";
import { directChildAgents } from "./transcript-codex.js";
import { historicalImage, TranscriptReader } from "./transcripts.js";
import { object, objects } from "./protocol.js";

// The same invented conversation scripts/bench-long-chat.ts measures at 450 MB
// and 100,000 rows, small enough for every run. It counts work, not time: what
// is read and parsed must follow the page, never the conversation's length.
describe("a very long conversation", () => {
  let root: string, file: string, size: { entries: number; bytes: number; pictures: number };
  const session = "00000000-0000-4000-8000-000000001153";
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "phren-long-chat-"));
    file = path.join(root, `${session}.jsonl`);
    size = await writeLongTranscript(file, { entries: 6_000, bytes: 24_000_000 });
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  /** Characters JSON.parse is given, and bytes read from disk, while `work` runs. */
  async function cost<T>(work: () => Promise<T>): Promise<{ value: T; parsed: number; read: number }> {
    let parsed = 0, read = 0;
    const parse = JSON.parse;
    const probe = await open(file, "r"), handles = Object.getPrototypeOf(probe) as FileHandle; await probe.close();
    const original = handles.read;
    const parses = vi.spyOn(JSON, "parse").mockImplementation(((text: string, reviver?: never) => { parsed += String(text).length; return parse(text, reviver); }) as typeof JSON.parse);
    const reads = vi.spyOn(handles, "read").mockImplementation(async function (this: FileHandle, ...args: unknown[]) {
      const result = await (original as (...all: unknown[]) => Promise<{ bytesRead: number }>).apply(this, args);
      read += result.bytesRead;
      return result;
    } as never);
    try { return { value: await work(), parsed, read }; }
    finally { parses.mockRestore(); reads.mockRestore(); }
  }

  it("opens on its newest rows and pages back within the frame budget", async () => {
    const reader = new TranscriptReader(file, "claude");
    const page = await reader.read();
    expect(page).toMatchObject({ totalLines: size.entries, hasMore: true });
    expect(page.entries.at(-1)?.line).toBe(size.entries - 1);
    expect(page.entries.length).toBeLessThanOrEqual(60);
    let before = page.startLine;
    for (let i = 0; i < 4; i++) {
      const older = await reader.read(before);
      expect(older.entries.at(-1)!.line).toBeLessThan(before);
      expect(Buffer.byteLength(JSON.stringify(older.entries.map(entry => entry.raw)))).toBeLessThanOrEqual(PAGE_BYTES * 1.05);
      before = older.startLine;
    }
  });

  it("sends a picture's place, and its bytes only when asked", async () => {
    const page = await new TranscriptReader(file, "claude").read();
    const shown = page.entries.flatMap(({ line, raw }) => objects(object(raw.message).content).flatMap((block, at) =>
      objects(block.content).filter(inner => inner.type === "image").map(inner => ({ line, at, inner }))));
    expect(shown.length).toBeGreaterThan(0);
    for (const { inner } of shown) expect(inner).toEqual({ type: "image" });
    expect((await historicalImage(file, shown[0].line, shown[0].at, "claude", 0)).length).toBeGreaterThan(10_000);
  });

  it("follows a new entry by reading that entry, not the conversation", async () => {
    const reader = new TranscriptReader(file, "claude");
    await reader.read(); await claudeInputState(file); await claudeChildAgents(file, session);
    // The first count of prompt identities runs beside the reader; let it end.
    await vi.waitFor(async () => expect((await new TranscriptReader(file, "claude").read(1)).entries[0]?.promptEntryId).toBe("claude:prompt:prompt-0"), { timeout: 10_000 });
    const row = `${JSON.stringify({ type: "assistant", uuid: "new", timestamp: "2026-06-01T00:00:00.000Z", message: { id: "new", role: "assistant", content: [{ type: "text", text: "A new entry." }] } })}\n`;
    await appendFile(file, row);
    const { value, parsed, read } = await cost(async () => { const page = await reader.read(); await claudeChildAgents(file, session); return page; });
    expect(value.entries.map(entry => entry.line)).toEqual([size.entries]);
    expect(value.reset).toBe(false);
    expect(parsed).toBeLessThan(row.length * 10);
    expect(read).toBeLessThan(1_048_576);
  });

  it("opens from saved positions after a restart by reading its end, and counts again when they are not this file's", async () => {
    const other = path.join(root, "22222222-0000-4000-8000-000000001153.jsonl"), bridge = path.join(root, "bridge");
    const sample = await writeLongTranscript(other, { entries: 3_000, bytes: 24_000_000 });
    vi.stubEnv("PHREN_BRIDGE_HOME", bridge);
    // A module of its own per opening: what a restarted Hook remembers.
    const reopen = async () => { vi.resetModules(); const fresh = await import("./transcripts.js"); return cost(() => new fresh.TranscriptReader(other, "claude").read()); };
    try {
      const first = await reopen();
      expect(first.value.totalLines).toBe(sample.entries);
      expect(first.read).toBeGreaterThan(sample.bytes);
      await vi.waitFor(async () => expect(await readdir(path.join(bridge, "transcript-positions"))).toHaveLength(1));
      await appendFile(other, `${JSON.stringify({ type: "assistant", uuid: "later", message: { id: "later", role: "assistant", content: [{ type: "text", text: "Later." }] } })}\n`);
      const second = await reopen();
      expect(second.value.totalLines).toBe(sample.entries + 1);
      expect(second.value.entries.slice(0, -1).map(entry => entry.line)).toEqual(first.value.entries.map(entry => entry.line).slice(-(second.value.entries.length - 1)));
      expect(second.read).toBeLessThan(sample.bytes / 4);
      // Rewritten in place and shorter: the saved positions say nothing about it.
      await truncate(other, 0); await writeFile(other, `${JSON.stringify({ type: "user", message: { role: "user", content: "Only row" } })}\n`);
      expect((await reopen()).value.totalLines).toBe(1);
    } finally { vi.unstubAllEnvs(); vi.resetModules(); }
  });

  it.each(["claude", "codex"])("reads a fragmented %s child launch with linear copying and reads", async provider => {
    const parent = path.join(root, provider + "-fragments.jsonl");
    const child = "aaaaaaaa-1111-4111-8111-111111111111";
    if (provider === "claude") {
      const directory = path.join(root, session, "subagents");
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, "agent-" + child + ".jsonl"), JSON.stringify({
        type: "user", isSidechain: true, sessionId: session, agentId: child, message: { role: "user", content: "Go" },
      }) + "\n");
    }
    const launch = provider === "claude"
      ? { type: "user", toolUseResult: { status: "async_launched", agentId: child },
        message: { content: [{ type: "tool_result", tool_use_id: "launch" }] } }
      : { type: "event_msg", payload: { type: "item_completed", item: {
        type: "SubAgentActivity", id: "launch", kind: "started", agent_thread_id: child } } };
    const line = JSON.stringify({ ...launch, padding: "x".repeat(2 * 1024 * 1024) });
    const children = () => provider === "claude" ? claudeChildAgents(parent, session) : directChildAgents(parent);
    await writeFile(parent, line.slice(0, -18));
    const concat = vi.spyOn(Buffer, "concat");
    try {
      const { read, parsed } = await cost(async () => {
        expect(await children()).toEqual([]);
        for (const byte of line.slice(-18, -2)) {
          await appendFile(parent, byte);
          expect(await children()).toEqual([]);
        }
        await appendFile(parent, line.slice(-2) + "\n");
        expect(await children()).toMatchObject([{ session: child, callId: "launch" }]);
        await appendFile(parent, "{}\n");
        expect(await children()).toMatchObject([{ session: child, callId: "launch" }]);
      });
      const copied = concat.mock.results.reduce((sum, result) => sum + (result.type === "return" ? result.value.length : 0), 0);
      expect(copied).toBeLessThan(line.length * 3);
      expect(read).toBeGreaterThanOrEqual(line.length);
      expect(read).toBeLessThan(line.length * 3);
      expect(parsed).toBeGreaterThanOrEqual(line.length);
      expect(parsed).toBeLessThan(line.length * 1.1);
    } finally { concat.mockRestore(); }
  });

  it("lists sub-agents without parsing the tool output and pictures around them", async () => {
    const other = path.join(root, "11111111-0000-4000-8000-000000001153.jsonl");
    const sample = await writeLongTranscript(other, { entries: 2_000, bytes: 8_000_000 });
    const row = (value: object) => appendFile(other, `${JSON.stringify(value)}\n`);
    await row({ type: "assistant", message: { id: "a", content: [{ type: "tool_use", id: "agent-call", name: "Agent", input: { description: "Sample survey", prompt: "Look around", run_in_background: true } }] } });
    await row({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "agent-call", content: "started" }] }, toolUseResult: { isAsync: true, status: "async_launched", agentId: "a1b2c3", description: "Sample survey" } });
    const { parsed } = await cost(() => claudeChildAgents(other, "11111111-0000-4000-8000-000000001153"));
    expect(parsed).toBeLessThan(sample.bytes / 100);
  });
});
