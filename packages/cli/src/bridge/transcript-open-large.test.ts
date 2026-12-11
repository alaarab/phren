import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { TranscriptReader } from "./transcripts.js";
import { objects, type Json } from "./protocol.js";

// A conversation of tens of megabytes must open on its last page without
// parsing its history: the phone gives up on a socket that stays silent.
describe("opening a large Claude conversation", () => {
  const roots: string[] = [];
  afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

  const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
  const prompt = (i: number, promptId: string, text: string) => ({ type: "user", uuid: `u${i}`, promptId, timestamp: at(i),
    message: { role: "user", content: text } });
  const assistant = (i: number, content: Json[]) => ({ type: "assistant", uuid: `a${i}`, timestamp: at(i),
    message: { id: `m${i}`, role: "assistant", content, stop_reason: "end_turn" } });
  const toolResult = (i: number, promptId: string, body: string) => ({ type: "user", uuid: `t${i}`, promptId, timestamp: at(i),
    toolUseResult: { stdout: "" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `call${i}`, content: body }] } });

  async function fixture() {
    const root = await mkdtemp(path.join(tmpdir(), "phren-open-large-")); roots.push(root);
    const file = path.join(root, "conversation.jsonl");
    const body = "x".repeat(16_384);
    const rows: Json[] = [
      prompt(0, "shared", "first time"),
      assistant(1, [{ type: "tool_use", id: "old-question", name: "AskUserQuestion", input: { questions: [{ question: "Pick?", header: "Pick", multiSelect: false,
        options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }] } }]),
      prompt(2, "answer", "neither"),
    ];
    // About 32 MB of tool output between the old turns and the recent ones.
    for (let i = 3; i < 2_003; i++) rows.push(i % 2 ? assistant(i, [{ type: "text", text: `step ${i}` }]) : toolResult(i, "answer", body));
    rows.push(prompt(2_003, "shared", "second time"), assistant(2_004, [{ type: "text", text: "done" }]),
      prompt(2_005, "latest", "carry on"), assistant(2_006, [{ type: "text", text: "on it" }]));
    await writeFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    return { file, lines: rows.length };
  }

  it("opens on its last page after parsing a bounded amount, then settles prompt identities", async () => {
    const { file, lines } = await fixture();
    let parsed = 0, opening = true;
    const parse = JSON.parse;
    vi.spyOn(JSON, "parse").mockImplementation(((text: string, reviver?: never) => {
      if (opening) parsed += text.length;
      return parse(text, reviver);
    }) as typeof JSON.parse);

    const started = performance.now();
    const reader = new TranscriptReader(file, "claude");
    const page = await reader.read();
    opening = false;
    const elapsed = performance.now() - started;

    expect(page).toMatchObject({ totalLines: lines, hasMore: true, reset: true });
    expect(page.entries.at(-1)?.line).toBe(lines - 1);
    // The old reader parsed the whole 32 MB twice (question and prompt-identity scans).
    expect(parsed).toBeLessThan(4_194_304);
    expect(elapsed).toBeLessThan(3_000);
    // Until the whole conversation is counted, no prompt claims an identity.
    expect(page.entries.some(entry => entry.promptEntryId)).toBe(false);

    // The count runs on without the reader and then applies the same rule a
    // full scan would: "shared" appears twice, far apart; "latest" once.
    await vi.waitFor(async () => {
      const settled = await new TranscriptReader(file, "claude").read();
      expect(settled.entries.find(entry => entry.line === lines - 2)?.promptEntryId).toBe("claude:prompt:latest");
      expect(settled.entries.find(entry => entry.line === lines - 4)).not.toHaveProperty("promptEntryId");
    }, { timeout: 10_000, interval: 50 });

    // A question the conversation left long ago still reads as resolved on an older page.
    const older = await new TranscriptReader(file, "claude").read(3);
    const question = older.entries.find(entry => entry.line === 1);
    expect(objects((question?.raw.message as Json).content)).toContainEqual(expect.objectContaining(
      { type: "tool_result", tool_use_id: "old-question", phren_resolution: true }));
  });
});
