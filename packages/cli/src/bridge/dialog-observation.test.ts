import { expect, it } from "vitest";
import { claudeFooterMode } from "./claude-footer-mode.js";
import { claudeComposerState, claudeInputMatches, claudeSuggestion } from "./claude-suggestion.js";
import { dialogHasClosed } from "./dialog-observation.js";
import { screenDialogState } from "./pane-status.js";

const box = "──────\n❯ \n──────\n";
const footer = "  ⏵⏵ auto mode on · 3 background tasks";
const list = "\n\n  ⏺ main\n❯ ◯ general-purpose  Reading fixtures";

it.each(["", " · esc to interrupt · ↓ to manage"])("recognizes the live Claude composer above helpers %s", hint => {
  const screen = box + footer + hint + list;
  expect(dialogHasClosed(screen)).toBe(true);
  expect(screenDialogState("claude", screen + "\n  ● genera…".repeat(12) + "\n  +7 more")).toBe("gone");
  expect(claudeFooterMode(screen + "\n  ◯ genera".repeat(12))).toBe("auto");
  expect(claudeComposerState(screen)).toBe("verified-empty");
  const typed = (screen + "\n  ◯ another").replace("❯ ", "❯ draft");
  expect(claudeComposerState(typed)).toBe("occupied");
  expect(claudeInputMatches(typed, "draft")).toBe(true);
  expect(claudeInputMatches(typed, "dra")).toBe(false);
  expect(claudeSuggestion((screen + "\n  ◯ another").replace("❯ ", "❯ \x1b[2mReview changes\x1b[0m"))).toBe("Review changes");
});

it("does not accept unanchored bullets, an interrupted list or a permission dialog", () => {
  const permission = "\nDo you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel";
  for (const screen of [box + list, footer + list, box + footer + "\nProse" + list,
    box + footer + list.replace("main", "other"), box + footer + list + permission,
    box + footer + permission + list, permission + footer + list]) {
    expect(screenDialogState("claude", screen)).not.toBe("gone");
  }
});
