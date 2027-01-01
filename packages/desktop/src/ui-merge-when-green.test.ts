import { describe, expect, it } from "vitest";
import { automaticDecision, mergeDecision } from "../ui/shell/merge-when-green.js";

const arm = { number: 42, headSha: "abc1234" };
const pull = (over: Record<string, unknown> = {}) => ({ number: 42, state: "OPEN", headSha: "abc1234", checks: "passing", mergeState: "CLEAN", ...over });

describe("mergeDecision", () => {
  it("merges the armed head once checks pass and the host does not block it", () => {
    expect(mergeDecision(arm, pull())).toBe("merge");
    expect(mergeDecision(arm, pull({ mergeState: undefined }))).toBe("merge");
  });

  it("waits while checks run or the host still blocks the merge", () => {
    expect(mergeDecision(arm, pull({ checks: "pending" }))).toBe("wait");
    expect(mergeDecision(arm, pull({ mergeState: "BLOCKED" }))).toBe("wait");
  });

  it("disarms on new commits, a failing check, conflicts or a request that is gone", () => {
    expect(mergeDecision(arm, pull({ headSha: "def5678" }))).toEqual({ stop: "new commits arrived; arm it again" });
    expect(mergeDecision(arm, pull({ checks: "failing" }))).toEqual({ stop: "checks failed" });
    expect(mergeDecision(arm, pull({ mergeState: "DIRTY", checks: "pending" }))).toEqual({ stop: "it has conflicts" });
    expect(mergeDecision(arm, pull({ state: "MERGED" }))).toEqual({ stop: "it was merged" });
    expect(mergeDecision(arm, null)).toEqual({ stop: "the branch no longer has it open" });
  });
});

it("never carries a merge across a read without a head", () => {
  expect(mergeDecision(arm, pull({ headSha: undefined }))).toHaveProperty("stop");
  expect(mergeDecision({ number: 42 }, pull())).toHaveProperty("stop");
});

describe("a merge nobody looks at again", () => {
  const job = (name: string, state = "passing") => ({ name, state });
  const look = (minute: number, over: Record<string, unknown> = {}, body: Record<string, unknown> = {}) =>
    ({ mergeAllowed: true, readAt: 1 + minute * 60_000, current: pull({ base: "main", checkRuns: [job("quick")], ...over }), ...body });
  const fresh = () => ({ ...arm, base: "main", seen: null });

  it("needs the same finished checks in two reads a minute apart", () => {
    const a = fresh();
    expect(automaticDecision(a, look(0))).toBe("wait");
    expect(automaticDecision(a, look(0))).toBe("wait"); // the same cached read
    expect(automaticDecision(a, look(0.5))).toBe("wait");
    expect(automaticDecision(a, look(1))).toBe("merge");
  });
  it("starts over when the real checks arrive after a quick one", () => {
    const a = fresh();
    expect(automaticDecision(a, look(0))).toBe("wait");
    expect(automaticDecision(a, look(1, { checks: "pending", checkRuns: [job("quick"), job("build", "pending")] }))).toBe("wait");
    expect(automaticDecision(a, look(2, { checkRuns: [job("quick"), job("build")] }))).toBe("wait");
    expect(automaticDecision(a, look(3, { checkRuns: [job("quick"), job("build")] }))).toBe("merge");
  });
  it.each([["only skipped checks", { checkRuns: [job("a", "skipped")] }, {}], ["no merge state", { mergeState: undefined }, {}],
    ["the pipeline of another commit", { checksCurrent: false }, {}], ["an old Hook without the time", {}, { readAt: undefined }]])("keeps waiting with %s", (_, over, body) => {
    const a = fresh();
    for (const minute of [0, 1, 2, 3]) expect(automaticDecision(a, look(minute, over, body))).toBe("wait");
  });
  it("ends when the yes is gone or the request goes elsewhere", () => {
    expect(automaticDecision(fresh(), look(0, {}, { mergeAllowed: false }))).toHaveProperty("stop");
    expect(automaticDecision(fresh(), look(0, { base: "release/1" }))).toEqual({ stop: "it goes into release/1 now" });
    expect(automaticDecision(fresh(), look(0, { headSha: "def5678" }))).toHaveProperty("stop");
  });
});
