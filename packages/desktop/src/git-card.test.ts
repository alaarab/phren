import { describe, expect, it } from "vitest";
import { branchPull, cardChecks, cardCounts, nextStep } from "../ui/changes/git-card.js";

const status = (extra = {}) => ({ repository: "/w", branch: "topic", upstream: "origin/topic", defaultBranch: "main", ahead: 0, behind: 0, totalFiles: 0, files: [],
  base: { branch: "main", commits: 1, additions: 28, deletions: 6 }, ...extra });
const github = { kind: "github", name: "GitHub" };
const pulls = (current: object | null = null, host: object = github, extra = {}) => ({ available: true, repository: "/w", host, current: current && { number: 7, head: "topic", state: "OPEN", headSha: "abc", ...current }, ...extra });
const step = (s = {}, p: unknown = pulls(), options = {}) => nextStep(status(s), p, options);

describe("git card", () => {
  it.each([
    ["uncommitted files", step({ totalFiles: 2, ahead: 1 }), "commit"],
    ["a commit to push", step({ ahead: 1 }), "push"],
    ["a branch never pushed", step({ upstream: null }), "push"],
    ["a pushed branch", step(), "open"],
    ["green and clean", step({}, pulls({ checks: "passing", mergeState: "CLEAN" })), "merge"],
    ["a failed check", step({}, pulls({ checks: "failing", mergeState: "BLOCKED" })), "fix"],
    ["running checks", step({}, pulls({ checks: "pending", mergeState: "BLOCKED" })), "later"],
    ["running checks, already waiting", step({}, pulls({ checks: "pending", mergeState: "BLOCKED" }), { armed: true }), "disarm"],
    ["merged", step({}, pulls({ state: "MERGED" })), "done"],
    ["new commits after the merge", step({ ahead: 1 }, pulls({ state: "MERGED" })), "push"],
    ["a closed request", step({}, pulls({ state: "CLOSED" })), "open"],
    ["only the remote moved", step({ behind: 2 }), "pull"],
    ["the default branch, level", step({ branch: "main", upstream: "origin/main" }), "done"],
    ["a new branch without work", step({ upstream: null, base: { branch: "main", commits: 0, additions: 0, deletions: 0 } }), "done"],
  ])("%s", (_name, next, kind) => { expect(next?.kind).toBe(kind); });

  it("offers nothing to press when it can't be pressed or isn't known", () => {
    expect(step({}, null)).toBeNull();
    expect(step({}, pulls({ draft: true }))).toEqual({ note: "Mark it ready first" });
    expect(step({}, pulls({ mergeState: "DIRTY" }))).toEqual({ note: "Resolve the conflicts first" });
    expect(step({}, pulls(null, github, { available: false, message: "Sign in to GitHub." }))).toEqual({ note: "Sign in to GitHub." });
  });

  it("never acts on another branch's or checkout's request", () => {
    const merged = { state: "MERGED" };
    expect(branchPull(status({ branch: "other" }), pulls(merged))).toBeNull();
    expect(branchPull(status({ repository: "/other" }), pulls(merged))).toBeNull();
    expect(step({ branch: "other" }, pulls(merged))?.kind).toBe("open");
  });

  it("speaks the host's language", () => {
    const gitlab = { kind: "gitlab", name: "GitLab" };
    expect(step({}, pulls(null, gitlab))?.label).toBe("Open merge request");
    expect(step({}, pulls({ checks: "pending" }, gitlab))?.label).toBe("Merge when the pipeline passes");
    expect(cardChecks({ checks: "failing", checkRuns: [{ state: "failing" }] }, gitlab).text).toBe("Pipeline failed");
    expect(cardChecks({ checks: "failing", checkRuns: [{ state: "failing" }, { state: "skipped" }] }, github).text).toBe("1 check failed");
    expect(cardChecks(null, github).text).toBe("No checks yet");
  });

  it("says what its counts are measured against", () => {
    expect(cardCounts(status())).toEqual({ additions: 28, deletions: 6, against: "vs main" });
    expect(cardCounts({ additions: 3, deletions: 1 })).toEqual({ additions: 3, deletions: 1, against: "not committed" });
  });
});
