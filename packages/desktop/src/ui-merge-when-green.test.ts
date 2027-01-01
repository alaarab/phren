import { describe, expect, it, vi } from "vitest";
import { armMerge, automaticDecision, disarmMerge, isArmed, mergeDecision, startMergeWhenGreen } from "../ui/shell/merge-when-green.js";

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

const post = vi.hoisted(() => vi.fn());
vi.mock("../ui/api.js", () => ({ hookPost: post }));

it.each(["same", "changed", "legacy"])("keeps the account from arming through a %s account read", async mode => {
  post.mockReset();
  const notify = vi.fn();
  const watcher = startMergeWhenGreen({ notify });
  const repository = "/work/app", remote = "gitlab.example/team/app";
  const expectedAccount = mode === "legacy" ? undefined : "first";
  post.mockResolvedValueOnce({ repository, remote, current: pull(), account: mode === "legacy" ? undefined : { id: mode === "same" ? "first" : "second" } });
  post.mockResolvedValueOnce({ ok: true });
  try {
    armMerge({ ...arm, scope: {}, computer: "dev", repository, remote, expectedAccount, method: "merge" });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce(), { timeout: 2000 });
    if (mode === "changed") expect(post).toHaveBeenCalledOnce();
    else {
      const [, route, body] = post.mock.calls[1];
      expect(route).toBe("/v1/git/pr/merge");
      if (mode === "legacy") expect(body).not.toHaveProperty("expectedAccount");
      else expect(body.expectedAccount).toBe("first");
    }
  } finally { watcher.stop(); }
});

it("refreshes the account after a delayed merge conflict without merging again", async () => {
  post.mockReset();
  const notify = vi.fn();
  const watcher = startMergeWhenGreen({ notify });
  const repository = "/work/app", remote = "gitlab.example/team/app";
  post.mockResolvedValueOnce({ repository, remote, current: pull(), account: { id: "first" } });
  post.mockRejectedValueOnce({ status: 409, code: "git-account-changed" });
  post.mockResolvedValueOnce({ repository, remote, account: { id: "second", user: "lee" } });
  try {
    armMerge({ ...arm, scope: {}, computer: "dev", repository, remote, expectedAccount: "first", method: "merge" });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce(), { timeout: 2000 });
    expect(notify.mock.calls[0][0]).toContain("@lee");
    expect(post.mock.calls.map(call => call[1])).toEqual(["/v1/git/pulls", "/v1/git/pr/merge", "/v1/git/pulls"]);
  } finally { watcher.stop(); }
});

it("a different account cannot see or cancel an armed merge", () => {
  const repository = "/work/notes";
  armMerge({ ...arm, computer: "desk", repository, scope: {}, expectedAccount: "first", method: "merge" });
  try {
    expect(isArmed("desk", repository, 42, "second")).toBe(false);
    disarmMerge("desk", repository, 42, "second");
    expect(isArmed("desk", repository, 42, "first")).toBe(true);
  } finally { disarmMerge("desk", repository, 42, "first"); }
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

it("goes on watching when the Hook finds the request changed right before the merge", async () => {
  post.mockImplementation((await vi.importActual<{ hookPost: () => unknown }>("../ui/api.js")).hookPost);
  vi.useFakeTimers();
  let minute = 0;
  const answers = ["not-ready", "merged"], merges: unknown[] = [], told: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    if (url.endsWith("/pr/merge")) {
      merges.push(JSON.parse(init.body));
      return new Response(JSON.stringify(answers.shift() === "merged" ? { ok: true } : { ok: false, reason: "not-ready" }));
    }
    return new Response(JSON.stringify({ repository: "/w", remote: "r", mergeAllowed: true, readAt: 1 + minute * 60_000, current: pull({ base: "main", checkRuns: [{ name: "unit", state: "passing" }] }) }));
  });
  const watch = startMergeWhenGreen({ notify: (title: string) => told.push(title) });
  try {
    armMerge({ computer: "desk", scope: {}, number: 42, method: "merge", headSha: "abc1234", repository: "/w", remote: "r", automatic: true, base: "main" });
    await vi.advanceTimersByTimeAsync(0);
    for (minute = 1; minute <= 3; minute++) {
      await vi.advanceTimersByTimeAsync(60_000);
      if (minute === 1) { expect(merges).toHaveLength(1); expect(isArmed("desk", "/w", 42)).toBe(true); expect(told).toEqual([]); }
    }
    expect(merges).toHaveLength(2);
    expect(merges[1]).toMatchObject({ automatic: true, expectedHeadSha: "abc1234", expectedRemote: "r", expectedRepository: "/w" });
    expect(told).toEqual([expect.stringContaining("merged")]);
  } finally { disarmMerge("desk", "/w", 42); watch.stop(); vi.useRealTimers(); vi.unstubAllGlobals(); }
});
