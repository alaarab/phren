import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

let store: string;
beforeEach(async () => {
  store = await mkdtemp(path.join(tmpdir(), "phren-oc-transcript-"));
  vi.stubEnv("PHREN_PATH", store);
  vi.stubEnv("PHREN_FANOUT_JOB", "");
  vi.useFakeTimers();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(store, { recursive: true, force: true });
});

async function transcript(info: object, parts: object[]) {
  const url = new URL("../../plugins/opencode/phren-transcript.js", import.meta.url);
  const plugin = await (await import(/* @vite-ignore */ url.href)).PhrenTranscriptPlugin();
  const sessionID = "ses_probe";
  const send = (type: string, properties: object) => plugin.event({ event: { type, properties: { sessionID, ...properties } } });
  await send("message.updated", { info: { id: "msg_a", role: "assistant", time: { created: 1000, completed: 2000 }, ...info } });
  for (const [i, part] of parts.entries()) {
    await send("message.part.updated", { part: { id: `part_${i}`, messageID: "msg_a", ...part } });
  }
  await vi.advanceTimersByTimeAsync(250);
  const file = path.join(store, ".runtime", "sessions", `opencode-${sessionID}.events.jsonl`);
  return (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line).data);
}

it("keeps a tool's error next to its successful sibling and excludes reasoning", async () => {
  const [answer, results] = await transcript({ finish: "tool-calls" }, [
    { type: "reasoning", text: "internal" },
    { type: "tool", callID: "a", tool: "read", state: { status: "completed", input: { filePath: "a" }, output: "ok" } },
    { type: "tool", callID: "b", tool: "invalid", state: { status: "error", input: {}, error: "Invalid JSON" } },
  ]);
  expect(answer.message.content).toEqual([
    { type: "tool_use", id: "a", name: "read", input: { filePath: "a" } },
    { type: "tool_use", id: "b", name: "invalid", input: {} },
  ]);
  expect(results.message.content).toEqual([
    { type: "tool_result", tool_use_id: "a", content: "ok", is_error: false },
    { type: "tool_result", tool_use_id: "b", content: "Invalid JSON", is_error: true },
  ]);
});

it("shows a context overflow even with no assistant text", async () => {
  const [answer] = await transcript({
    error: { name: "ContextOverflowError", data: { message: "Context size exceeded", responseBody: "unrelated" } },
  }, []);
  expect(answer.message.content).toEqual([{ type: "text", text: "OpenCode could not finish this turn: Context size exceeded" }]);
});

it("includes cached tokens in total prompt usage and reports hits separately", async () => {
  const [answer] = await transcript({
    finish: "stop", tokens: { input: 40, output: 20, cache: { read: 4000, write: 0 } },
  }, [{ type: "text", text: "hello" }]);
  expect(answer.usage).toEqual({ input_tokens: 4040, output_tokens: 20, cached_input_tokens: 4000 });
});

it("includes reasoning tokens in output without returning the reasoning text", async () => {
  const [answer] = await transcript({
    finish: "stop", tokens: { input: 15, output: 8, reasoning: 12 },
  }, [{ type: "reasoning", text: "internal" }, { type: "text", text: "answer" }]);
  expect(answer.message.content).toEqual([{ type: "text", text: "answer" }]);
  expect(answer.usage).toEqual({ input_tokens: 15, output_tokens: 20, reasoning_output_tokens: 12 });
});
