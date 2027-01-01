import { describe, expect, it } from "vitest";
// @ts-expect-error Browser ESM.
import { choiceDiff, choiceScope, offeredChoices, openByDefault } from "../ui/changes/diff-choice.js";

describe("the choice above the diff", () => {
  const keys = (options: object) => offeredChoices(options).map(([key]: [string]) => key);
  it("offers only what this computer and checkout can answer", () => {
    expect(keys({ reads: true })).toEqual(["turn", "open", "branch", "commit"]);
    expect(keys({ reads: false })).toEqual(["open", "commit"]);
    expect(keys({ reads: true, worktree: true })).toEqual(["open", "branch", "commit"]);
    expect(keys({ reads: true, base: false })).toEqual(["turn", "open", "commit"]);
  });
  it("names a comment's place by the choice, and by the commit for one commit", () => {
    expect(choiceScope("branch")).toBe("Whole branch");
    expect(choiceScope("commit", { sha: "b4f28d1aa", short: "b4f28d1" })).toBe("One commit · b4f28d1");
  });
  it("reads a turn's edits as one patch each, and says when the turn is not known", () => {
    const edit = (toolUseId: string) => ({ toolUseId, status: "M", added: 1, removed: 0, patch: `@@ ${toolUseId}` });
    const data = { turnStartedAt: "2027-01-01T10:00:00Z", totalFiles: 1, others: 2, files: [{ path: "a.ts", status: "M", added: 2, removed: 0, edits: [edit("t1"), edit("t2")] }] };
    const diff = choiceDiff("turn", data);
    expect(diff).toMatchObject({ known: true, total: 1, note: "2 edits in other repositories" });
    expect(diff.files[0].sections.map((s: { label: string }) => s.label)).toEqual(["Edit 1 of 2", "Edit 2 of 2"]);
    expect(choiceDiff("turn", { turnStartedAt: null, totalFiles: 0, others: 0, files: [] }).known).toBe(false);
    expect(choiceDiff("branch", { base: null, files: [], totalFiles: 0 }).known).toBe(false);
    expect(choiceDiff("commit", null)).toBeNull();
  });
  it("opens files from the top until a long page is filled", () => {
    const f = (path: string, additions: number) => ({ path, additions, deletions: 0 });
    expect([...openByDefault([f("a", 100), f("b", 200), f("c", 200), f("d", 1)])]).toEqual(["a", "b"]);
    expect([...openByDefault([f("big", 5000)])]).toEqual([]);
  });
});
