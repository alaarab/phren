import { describe, expect, it } from "vitest";
// @ts-expect-error browser module
import { phrenNotes, phrenNotesTitle } from "../ui/chat/phren-notes.js";

describe("the notes phren gave the agent", () => {
  it("shows words and where they came from, never tags, ids or bookkeeping", () => {
    const notes = phrenNotes([
      "◆ phren · phren · 2 results", "<phren-context>",
      "[hall/reference/topics/tooling.md] (reference) fb:hall/tooling.md:b145d0412386",
      "- Posted keys work, posted clicks are ignored. <!-- fid:5bf651d6 -->  <!-- phren:status \"active\" -->",
      "  <!-- phren:cite {\"created_at\":\"2026-12-24\",\"commit\":\"91adf8…", "",
      "fb:phren/api.md:0191a4cfe620", "- [pitfall] A name does not prove a network.\n- A second point.", "",
      "</phren-context>", "◆ phren · trace: intent=debug",
    ].join("\n"));
    expect(notes).toEqual([
      { project: "hall", text: "Posted keys work, posted clicks are ignored." },
      { project: "phren", text: "[pitfall] A name does not prove a network.\n- A second point." },
    ]);
  });
  it("keeps each note apart when their comments are whole", () => {
    const notes = phrenNotes("<phren-context>\nfb:a/x.md:1\n- One <!-- fid:1 -->\n\n[b/FINDINGS.md] (findings)\n- Two\n- Three\n</phren-context>");
    expect(notes).toEqual([{ project: "a", text: "One" }, { project: "b", text: "Two\n- Three" }]);
    expect(phrenNotesTitle(notes)).toBe("Phren gave the agent 2 notes");
    expect(phrenNotesTitle(notes.slice(1))).toBe("Phren gave the agent 1 note");
  });
  it("has nothing to show for text without a block", () => {
    expect(phrenNotes("◆ phren · nothing found")).toEqual([]);
  });
});
