import { expect, it } from "vitest";
import { childStatus } from "../tui/tool-render.js";

it("shows why an unfinished child stopped", () => {
  const result = { turns: 2, toolCalls: 1, finalText: "" };
  expect(childStatus(result)).toBe("completed (2 turns, 1 tools)");
  expect(childStatus({ ...result, stopReason: "end_turn" })).toBe("completed (2 turns, 1 tools)");
  expect(childStatus({ ...result, stopReason: "max_turns" })).toBe("stopped (max_turns) (2 turns, 1 tools)");
});
