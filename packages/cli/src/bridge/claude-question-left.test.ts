import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("./herdr.js", async original => ({ ...await original<object>(), validateTarget: async () => ({ cwd: "/", terminal_id: "term-1" }) }));
import { claudeQuestionLeft } from "./claude-question-lifecycle.js";
import { paneRoute, type PaneRouteContext } from "./server-pane-routes.js";
import * as transcripts from "./transcripts.js";

const ask = (id: string) => ({ type: "assistant", uuid: `row-${id}`, timestamp: "2026-01-01T00:00:00.000Z",
  message: { id: `msg-${id}`, role: "assistant", content: [{ type: "tool_use", id, name: "AskUserQuestion", input: {} }] } });
const answered = (id: string) => ({ type: "user", uuid: `result-${id}`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "Yes" }] } });
let folder: string, file: string;
const write = (...rows: object[]) => writeFile(file, rows.map(row => JSON.stringify(row) + "\n").join(""));
beforeEach(async () => { folder = await mkdtemp(path.join(tmpdir(), "question-left-")); file = path.join(folder, "chat.jsonl"); });
afterEach(async () => { vi.restoreAllMocks(); await rm(folder, { recursive: true, force: true }); });

it("tells an answered question from the same one asked again", async () => {
  await write(ask("toolu_1"));
  expect(await claudeQuestionLeft(file, "toolu_1")).toBe(false);
  await write(ask("toolu_1"), answered("toolu_1"));
  expect(await claudeQuestionLeft(file, "toolu_1")).toBe(true);
  await write(ask("toolu_1"), answered("toolu_1"), ask("toolu_2"));
  expect(await claudeQuestionLeft(file, "toolu_1")).toBe(true);
  expect(await claudeQuestionLeft(file, "toolu_2")).toBe(false);
  // Nothing waits in the transcript: the dialog on the screen decides.
  await write({ type: "user", uuid: "row-0", message: { role: "user", content: "Hello" } });
  expect(await claudeQuestionLeft(file, "toolu_3")).toBe(false);
});

it("refuses an answer to a question Claude has left, and passes on the others", async () => {
  await write(ask("toolu_1"), answered("toolu_1"), ask("toolu_2"));
  const discover = vi.spyOn(transcripts, "targetTranscriptPath").mockResolvedValue(file);
  const answerClaudeQuestions = vi.fn(async () => {});
  const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "claude", session: "11111111-1111-4111-8111-111111111111" };
  const send = (toolUseId: string) => paneRoute({ agentHooks: { answerClaudeQuestions } } as unknown as PaneRouteContext, new URL("http://localhost/v1/questions/answer"),
    { target, toolUseId, questions: [{ question: "Go on?", options: ["Yes", "No"] }], answers: [{ optionIndexes: [0] }] }, {} as ServerResponse);
  await expect(send("toolu_1")).rejects.toMatchObject({ status: 409, details: { code: "question-not-shown" } });
  expect(answerClaudeQuestions).not.toHaveBeenCalled();
  await send("toolu_2"); await send("terminal-question");
  // Without a readable transcript the dialog on the screen decides.
  discover.mockRejectedValue(new Error("no transcript")); await send("toolu_1");
  expect(answerClaudeQuestions).toHaveBeenCalledTimes(3);
});
