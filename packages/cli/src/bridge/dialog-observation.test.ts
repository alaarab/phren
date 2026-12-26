import { expect, it } from "vitest";
import { claudeFooterMode } from "./claude-footer-mode.js";
import { claudeComposerState, claudeInputMatches, claudeSuggestion } from "./claude-suggestion.js";
import { dialogHasClosed } from "./dialog-observation.js";
import { idleDialog, observeIdleDialog, screenDialog, screenDialogState } from "./pane-status.js";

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

it.each([
  ["more below", `${list}\n  ◯ parser-fixes  Fix the parser        idle\n  ↓ 2 more`],
  ["scrolled to the middle", "\n\n  ↑ 1 more\n  ◯ parser-fixes  Fix the parser        idle\n  ↓ 2 more"],
  ["scrolled to the end", "\n\n  ↑ 3 more\n❯ ◯ docs-fixes  Fix the docs        1m 12s · ↓ 149.9k tokens"],
])("recognizes the composer above a helper list that does not fit: %s", (_name, cut) => {
  const screen = box + footer + " · ↓ to manage" + cut;
  expect(screenDialogState("claude", screen)).toBe("gone");
  expect(claudeFooterMode(screen)).toBe("auto");
  expect(claudeComposerState(screen)).toBe("verified-empty");
  expect(screenDialogState("claude", `${screen}\nDo you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel`)).toBe("shown");
  expect(screenDialogState("claude", box + "Prose" + cut)).not.toBe("gone");
});

it("does not accept unanchored bullets, an interrupted list or a permission dialog", () => {
  const permission = "\nDo you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel";
  for (const screen of [box + list, footer + list, box + footer + "\nProse" + list,
    box + footer + list.replace("main", "other"), box + footer + list + permission,
    box + footer + permission + list, permission + footer + list]) {
    expect(screenDialogState("claude", screen)).not.toBe("gone");
  }
});

it.each(["Enter to confirm · Esc to cancel", "Esc to close", "Esc to exit", "Enter to continue",
  "↑/↓ to navigate · Enter to confirm · Esc to cancel · Tab to amend"])("recognizes a Claude panel ending in %s", hint => {
  const screen = "  Setup\n  Select a theme\n\n  \x1b[2m" + hint + "\x1b[0m\n  \n";
  expect(screenDialog("claude", screen)).toBe(true);
  expect(screenDialog("phren", screen)).toBe(false);
});

it("rejects quoted instructions, code, incomplete panels, work and subagent views", () => {
  for (const screen of ["", "Esc to close", "Setup\nEnter to conf", "Setup\nEnter to confirm ·",
    "Reply\nPress Esc to close", "Reply\n> Enter to continue", "Reply\n```text\nEsc to exit",
    "Setup\nEsc to close\nMore output", "✻ Working…\nEsc to close", "Working (esc to interrupt)\nEnter to continue",
    box + "Esc to close", box + footer + list + "\nEsc to exit", box.replace("❯ ", "❯ Message @helper…") + "Esc to exit"]) {
    expect(screenDialog("claude", screen), screen).toBe(false);
  }
});

it("keeps a fresh delivery observation when an older overview read finishes late", async () => {
  const pane = { agent: "claude", agent_status: "idle", pane_id: "p9", terminal_id: "t9" };
  expect(idleDialog("default", pane, async () => box)).toBe(false);
  expect(observeIdleDialog("default", pane, "Setup\nEsc to close")).toBe(true);
  await Promise.resolve();
  expect(idleDialog("default", pane)).toBe(true);
  expect(idleDialog("default", { ...pane, terminal_id: "t10" })).toBe(false);
});
