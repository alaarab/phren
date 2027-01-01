import { describe, expect, it } from "vitest";
import { WAKE_LIMIT, wakeText, watchView } from "../../cli/src/bridge/pull-watch.js";
// @ts-expect-error plain browser module
import { parseWake, watchWords } from "../ui/pull-watch.js";

const request = { word: "pull request", ref: "#", number: 82 };
const look = { headSha: "b4f28d1aa0", url: "https://github.com/sam/phren/pull/82", base: "main" };

describe("a wake in the chat", () => {
  it("reads what the Hook writes", () => {
    const wake = parseWake(wakeText(request, 1, [`Check "Date tests" failed`], new Set(["check"]), look));
    expect(wake).toMatchObject({ request: "Pull request #82", cause: `Check "Date tests" failed`, sha: "b4f28d1", url: look.url, count: "First wake of 3" });
    expect(wake.body).toMatch(/^Read the log of what failed/);
  });

  it("keeps several causes, another host's words and a request without a link", () => {
    const wake = parseWake(wakeText({ word: "merge request", ref: "!", number: 7 }, WAKE_LIMIT, ["unit · linux failed", "Kim commented"], new Set(["check", "comment"]), { ...look, url: "" }));
    expect(wake).toMatchObject({ request: "Merge request !7", cause: "unit · linux failed; Kim commented", url: "", count: "Third wake of 3" });
  });

  it("leaves every other message alone", () => {
    for (const text of ["", undefined, "Watch woke you", "please see: Watch woke you (1 of 3) · Pull request #82 · x failed · b4f28d1\n"]) expect(parseWake(text)).toBeNull();
  });
});

describe("what a request says about Watch", () => {
  const last = { at: "2027-01-01T12:00:00Z", number: 1, cause: `Check "Date tests" failed`, sha: "b4f28d1" };
  it("is off by default and names the host's own word", () => {
    expect(watchWords(watchView(undefined), { request: "merge request" })).toMatchObject({ state: "off", title: "", lines: [expect.stringContaining("on this merge request wakes the agent when Watch is on")] });
  });
  it("says it wakes this agent, another one, or cannot ask the host", () => {
    const on = { on: true, wakes: 1, limit: 3, last, mine: true };
    expect(watchWords(on, { working: true })).toEqual({ state: "on", title: "Watching · 1 of 3 wakes", lines: [`Check "Date tests" failed. The agent is working on it.`] });
    expect(watchWords({ ...on, mine: false }, { working: true }).lines).toEqual([expect.stringContaining("another agent"), `Check "Date tests" failed. The agent was told.`]);
    expect(watchWords({ ...on, error: "offline" }).lines.at(-1)).toContain("did not answer");
  });
  it("says why it stopped; a merged request needs no words about Watch", () => {
    expect(watchWords({ on: false, wakes: 3, limit: 3, stopped: "limit" })).toMatchObject({ state: "stopped", lines: ["The agent woke 3 times. Turn Watch on again to allow 3 more."] });
    expect(watchWords({ on: false, wakes: 1, limit: 3, stopped: "gone" }).lines[0]).toContain("was closed");
  });
});
