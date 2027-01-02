import { describe, expect, it } from "vitest";
import { effortOffered } from "../ui/shell/launch.js";

describe("effort in the new chat window", () => {
  const models = new Map([["box|opencode|", [
    { id: "plain", supportedReasoningEfforts: [] },
    { id: "levels", supportedReasoningEfforts: ["low", "high"] },
    { id: "unknown" },
  ]]]);
  const offered = (harness: string, model: string) => effortOffered({ harness, model, computer: "box", account: "", models });

  it("is hidden only for a model the computer says takes none", () => {
    expect(offered("opencode", "plain")).toBe(false);
    expect(offered("opencode", "levels")).toBe(true);
    expect(offered("opencode", "unknown")).toBe(true);
    expect(offered("opencode", "")).toBe(true);
    expect(offered("gemini", "")).toBe(false);
  });
});
