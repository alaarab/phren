import { describe, expect, it } from "vitest";
import { noticeLine } from "../bridge/dispatch-returns.js";
import type { Receipt } from "../bridge/dispatch.js";
import { isMachinePrompt } from "./prompt-source.js";

const receipt = (label: string, returned: Record<string, unknown>) => ({
  id: "0b5482ad-a31b-4703-9bb1-2f1f1f1f1f1f", computer: "MacBook", label, returned: { at: "2026-12-10T12:00:00.000Z", read: false, ...returned },
}) as unknown as Receipt;

describe("prompts nobody typed", () => {
  it("counts the Hook's dispatch return notices, one or several", () => {
    const one = noticeLine([receipt("ios-perf-loop", { state: "done", reply: "Round 2 is merged as PR 38.", background: 1 })]);
    const many = noticeLine([receipt("a", { state: "done", reply: "Merged." }), receipt("b", { state: "waiting", waitingOn: "ci", waitingFor: "once CI is green" })]);
    expect(one).toMatch(/^Return: /);
    expect(many).toMatch(/^Returns: 2 dispatches/);
    expect(isMachinePrompt(one)).toBe(true);
    expect(isMachinePrompt(many)).toBe(true);
  });

  it("leaves the owner's own words about returns alone", () => {
    expect(isMachinePrompt("Return: the ledger export should retry webhooks")).toBe(false);
    expect(isMachinePrompt("Call dispatch_returns and tell me what came back.")).toBe(false);
  });
});
