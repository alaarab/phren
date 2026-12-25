import { describe, expect, it, vi } from "vitest";
import { claudeHoldsText, pasteShown } from "./claude-composer.js";

const box = (...lines: string[]) => ["⏺ Working on it", "──────── Docs ─", ...lines, "────────", "  ⏵⏵ auto mode on · 1 background task", "  ⏺ main", "  ◯ general-purpose  Reading"].join("\n");
const text = "Review the parser next, then report";

describe("text left in Claude's input box", () => {
  it("finds the whole message, a wrapped one, a scrolled part and a collapsed paste", () => {
    expect(claudeHoldsText(box(`❯ ${text}`), text)).toBe(true);
    expect(claudeHoldsText(box("❯ Review the parser", "  next, then report"), text)).toBe(true);
    expect(claudeHoldsText(box("❯ next, then report"), text)).toBe(true);
    expect(claudeHoldsText(box("❯ [Pasted text #2 +20 lines]"), "one\ntwo\nthree")).toBe(true);
  });

  it("does not take an empty box, a dim hint, other words or the sent message above it for the text", () => {
    expect(claudeHoldsText(box("❯ "), text)).toBe(false);
    expect(claudeHoldsText(box(`❯ \x1b[2m${text}\x1b[0m`), text)).toBe(false);
    expect(claudeHoldsText(box("❯ next"), text)).toBe(false);
    expect(claudeHoldsText(box("❯ [Pasted text #2 +20 lines]"), text)).toBe(false);
    expect(claudeHoldsText(`❯ ${text}\n${box("❯ ")}`, text)).toBe(false);
  });

  it("answers undefined for a dialog or a screen without an input box", () => {
    expect(claudeHoldsText("────────\n❯ 1. Yes\n  2. No\n────────", text)).toBeUndefined();
    expect(claudeHoldsText("", text)).toBeUndefined();
  });
});

describe("waiting for a paste before Enter", () => {
  it("waits until the text shows, and no longer", async () => {
    const sleep = vi.fn(async () => {});
    const read = vi.fn().mockResolvedValueOnce(box("❯ ")).mockResolvedValueOnce(box("❯ ")).mockResolvedValue(box(`❯ ${text}`));
    await pasteShown(read, text, sleep);
    expect(read).toHaveBeenCalledTimes(3); expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("gives up on a screen it cannot read, and after its limit", async () => {
    const sleep = vi.fn(async () => {});
    await pasteShown(async () => { throw new Error("unreadable"); }, text, sleep);
    expect(sleep).not.toHaveBeenCalled();
    await pasteShown(async () => box("❯ "), text, sleep, 600, 150);
    expect(sleep).toHaveBeenCalledTimes(4);
  });
});
