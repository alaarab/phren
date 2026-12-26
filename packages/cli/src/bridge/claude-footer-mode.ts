import { stripTerminal } from "../terminal-text.js";
import type { PermissionModeName } from "./permission-mode.js";

/** Claude's permission mode from the footer line its TUI draws under the
 * composer. The transcript lags it: a `permission-mode` row is written only
 * when a prompt is submitted, and a fresh session has no file yet. The line may
 * trail hints ("(shift+tab to cycle) · 1 agent"), so only its start counts. A
 * mode the footer does not mark is `undefined`: "manual mode on" is default. */
export function claudeFooterMode(screen: string): PermissionModeName | undefined {
  const lines = withoutClaudeHelpers(screen).map(line => stripTerminal(line).trim()).filter(Boolean);
  for (const line of lines.slice(-8).reverse()) {
    const mode = footerMode(line);
    if (mode !== undefined) return mode;
  }
  return undefined;
}

function footerMode(line: string): PermissionModeName | undefined {
  const text = line.replace(/^[⏵⏸]+\s*/, "");
  if (text === line) return undefined;
  if (/bypass permissions on/i.test(text)) return "bypassPermissions";
  if (/^manual mode on\b/i.test(text)) return "default";
  if (/^accept edits on\b/i.test(text)) return "acceptEdits";
  if (/^plan mode on\b/i.test(text)) return "plan";
  if (/^auto mode on\b/i.test(text)) return "auto";
  return undefined;
}

// Preserve ANSI and whitespace for the suggestion and exact draft readers.
// Only peel a complete suffix under the live box. A selected helper can
// itself start with ❯, and labels can be clipped at the right edge.
const helper = /^(?:[❯›>▸▶]\s*)?[⏺◯○●◉◎◌◍◦•✓✔✗✘]\s+(\S.*)$/u;
export function isClaudeHelperRow(line: string): boolean {
  return helper.test(line);
}

/** Rows an owner's own status line may take between the input box and the mode footer. */
const STATUS_ROWS = 3;
/** The last row under Claude's input box: its mode, or its hints alone when the mode is not named. */
const isFooter = (row: string) => footerMode(row) !== undefined || /^\? for shortcuts\b/.test(row) || /(?:^|·\s*)↓ to manage\b/.test(row);

/** Where Claude's input box starts (its "❯" row) when `rows[footer]` is the footer under it, else -1. */
export function claudeBoxAbove(rows: string[], footer: number): number {
  if (!isFooter(rows[footer] ?? "")) return -1;
  const above: number[] = [];
  for (let i = footer - 1; i >= 0 && above.length < STATUS_ROWS + 2; i--) if (rows[i]) above.push(i);
  const border = above.findIndex(i => /^[─━═]+$/.test(rows[i])), prompt = above[border + 1];
  return border >= 0 && prompt !== undefined && /^❯(?!\s*\d+[.)])(?:\s|$)/.test(rows[prompt]) ? prompt : -1;
}

/** What a helper list that does not fit says at its cut end: "+7 more", and since Claude Code 2.1.35x
 * "↓ 2 more" below or, once scrolled, "↑ 1 more" above (where "main" was). */
const cutBelow = /^(?:…\s*)?(?:\+|↓\s*)\d+ more(?:…)?$/;
const cutAbove = /^(?:…\s*)?↑\s*\d+ more(?:…)?$/;

export function withoutClaudeHelpers(screen: string): string[] {
  const lines = screen.split(/\r?\n/);
  const rows = lines.map(line => stripTerminal(line).trim());
  const previous = (index: number) => {
    for (let i = index - 1; i >= 0; i--) if (rows[i]) return i;
    return -1;
  };
  let i = previous(rows.length);
  if (cutBelow.test(rows[i] ?? "")) i = previous(i);
  for (; i >= 0; i = previous(i)) {
    const label = cutAbove.test(rows[i]) ? "main" : helper.exec(rows[i])?.[1];
    if (!label || /\bEsc to cancel\b/i.test(rows[i])) break;
    if (label !== "main") continue;
    const footer = previous(i);
    if (claudeBoxAbove(rows, footer) >= 0) return lines.slice(0, footer + 1);
  }
  return lines;
}
