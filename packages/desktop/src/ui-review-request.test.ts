import { describe, expect, it } from "vitest";
// @ts-expect-error plain browser module
import { mergeDraft, reviewLabel, sendWords, verdicts } from "../ui/sections/review-request.js";

const look = { own: false, changesNeedWords: false }, draft = { verdict: "comment", body: "", notes: [] as object[] };
const note = { id: "n", path: "a.ts", line: 3, body: "x" };

describe("what a review offers and says", () => {
  it("gives a verdict in the host's words, and none on one's own request", () => {
    expect(verdicts(look, { kind: "github" }).map((item: string[]) => item[1])).toEqual(["Comment", "Approve", "Ask for changes"]);
    expect(verdicts(look, { kind: "gitlab" }).at(-1)).toEqual(["changes", "Request changes"]);
    expect(verdicts({ ...look, own: true }, { kind: "github" })).toEqual([]);
    expect(sendWords({ ...draft, notes: [note] }, { ...look, own: true }, { kind: "gitlab" }).why).toContain("This merge request is yours");
  });
  it("names the button after what goes out, and stays shut while there is nothing to say", () => {
    expect(sendWords(draft, look)).toMatchObject({ title: "Review · no comments", button: "Send review", disabled: true });
    expect(sendWords({ ...draft, verdict: "approve" }, look)).toMatchObject({ button: "Approve", disabled: false });
    expect(sendWords({ ...draft, notes: [note, note] }, look)).toMatchObject({ title: "Review · 2 comments", button: "Send review", disabled: false });
    expect(sendWords({ ...draft, verdict: "changes", notes: [{ ...note, sent: true }, note] }, look)).toMatchObject({ title: "Review · 1 comment", button: "Send the rest", disabled: false });
  });
  it("knows a sending whose answer was lost, even when no comment is known to have arrived", () => {
    expect(sendWords({ ...draft, notes: [note], sending: { known: [] } }, look)).toMatchObject({ button: "Send the rest", disabled: false });
  });
  it("asks for the sentence GitHub wants with a request for changes", () => {
    const wanting = { ...look, changesNeedWords: true }, asked = { ...draft, verdict: "changes", notes: [note] };
    expect(sendWords(asked, wanting, { kind: "github" })).toMatchObject({ disabled: true, ask: "What should change?", why: "GitHub wants a sentence here when you ask for changes." });
    expect(sendWords({ ...asked, body: "See below." }, wanting, { kind: "github" }).disabled).toBe(false);
    expect(sendWords(asked, look, { kind: "gitlab" })).toMatchObject({ disabled: false, ask: "A word about it, if you like" });
  });
  it("calls the list's button by what waits", () => {
    expect([reviewLabel(0, false), reviewLabel(2, false), reviewLabel(0, true)]).toEqual(["Review", "Go on", "View"]);
  });
});

describe("what was typed meets what is saved", () => {
  const base = { rev: 2, headSha: "a", account: "sam", verdict: "comment", body: "Hi", notes: [{ id: "1", body: "one" }, { id: "2", body: "two" }] };
  const merge = (mine: object, theirs: object) => mergeDraft(base, { ...base, ...mine }, { ...base, rev: 3, ...theirs }, () => "new");
  it("takes the saved draft where nothing was typed, deletions too", () => {
    expect(merge({}, { body: "Hello", verdict: "approve", notes: [{ id: "1", body: "ONE" }] })).toEqual({ doubled: false, draft: { ...base, rev: 3, body: "Hello", verdict: "approve", notes: [{ id: "1", body: "ONE" }] } });
  });
  it("carries what was typed, changed or deleted here", () => {
    expect(merge({ body: "Hi!", verdict: "changes", notes: [{ id: "1", body: "one!" }, { id: "3", body: "three" }] }, {})).toMatchObject({ doubled: false, draft: { rev: 3, body: "Hi!", verdict: "changes", notes: [{ id: "1", body: "one!" }, { id: "3", body: "three" }] } });
  });
  it("keeps both where both changed, and a changed comment that was sent or deleted elsewhere", () => {
    expect(merge({ body: "Hi!", notes: [{ id: "1", body: "mine" }, { id: "2", body: "mine too" }] }, { body: "Hey", notes: [{ id: "1", body: "one", sent: true }] }))
      .toMatchObject({ doubled: true, draft: { body: "Hey\n\nHi!", notes: [{ id: "1", body: "one", sent: true }, { id: "new", body: "mine" }, { id: "2", body: "mine too" }] } });
  });
  it("leaves an unsaved first draft on the commit and the account it was written with", () => {
    const nothing = { rev: 0, headSha: "b", account: "other", verdict: "comment", body: "", notes: [] };
    expect(mergeDraft({ ...nothing, headSha: "a", account: "sam" }, { ...nothing, headSha: "a", account: "sam", notes: [{ id: "1", body: "one" }] }, nothing).draft).toMatchObject({ headSha: "a", account: "sam", notes: [{ id: "1" }] });
    expect(mergeDraft(null, { ...nothing, headSha: "a" }, nothing).draft.headSha).toBe("b");
  });
});
