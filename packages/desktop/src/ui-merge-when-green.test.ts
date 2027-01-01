import { describe, expect, it, vi } from "vitest";
import { armMerge, disarmMerge, isArmed, mergeDecision, startMergeWhenGreen } from "../ui/shell/merge-when-green.js";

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
