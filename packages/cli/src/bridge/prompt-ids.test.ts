import { describe, expect, it } from "vitest";
import { callIdentity, dialogIdentity, passwordIdentity, PromptIds } from "./prompt-ids.js";

const choice = (title: string, highlightedIndex = 0) => ({ title, options: [{ label: "Yes", key: "1" }, { label: "No", key: "2" }], highlightedIndex });

describe("the id of the prompt a pane shows", () => {
  it("stays while the prompt is redrawn, resized or its selection moves", () => {
    const ids = new PromptIds();
    const dialog = ids.note("a", dialogIdentity(choice("Run it?")));
    expect(ids.note("a", dialogIdentity(choice("Run it?", 1)))).toBe(dialog);
    const password = ids.note("b", passwordIdentity("Elevated privileges are needed.\nPassword:"));
    expect(ids.note("b", passwordIdentity("Elevated privileges\nare needed.\nPassword: "))).toBe(password);
    expect(password).not.toBe(dialog);
  });

  it("is new for another prompt, and for the same words after an answer or a pause", () => {
    const ids = new PromptIds(), seen = new Set<string | undefined>();
    seen.add(ids.note("a", passwordIdentity("Password:")));
    seen.add(ids.note("a", passwordIdentity("Password:\nSorry, try again.\nPassword:")));
    ids.answered("a");
    seen.add(ids.note("a", passwordIdentity("Password:\nSorry, try again.\nPassword:")));
    expect(ids.note("a", undefined)).toBeUndefined();
    seen.add(ids.note("a", passwordIdentity("Password:\nSorry, try again.\nPassword:")));
    seen.add(ids.note("a", dialogIdentity(choice("Run it?"))));
    seen.add(ids.note("a", dialogIdentity(choice("Delete it?"))));
    expect(seen.size).toBe(6);
  });

  it("keeps one tool call's id through all of its questions", () => {
    const ids = new PromptIds(), first = ids.note("a", callIdentity("toolu_1"));
    ids.answered("a"); ids.note("a", undefined);
    expect(ids.note("a", callIdentity("toolu_1"))).toBe(first);
    expect(ids.note("a", callIdentity("toolu_2"))).not.toBe(first);
  });

  it("never carries the words of the prompt", () => {
    expect(new PromptIds().note("a", passwordIdentity("Password for release:"))).toMatch(/^prompt-[0-9a-f-]{32,36}$/);
  });
});
