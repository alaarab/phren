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

export function withoutClaudeHelpers(screen: string): string[] {
  const lines = screen.split(/\r?\n/);
  const rows = lines.map(line => stripTerminal(line).trim());
  const previous = (index: number) => {
    for (let i = index - 1; i >= 0; i--) if (rows[i]) return i;
    return -1;
  };
  let i = previous(rows.length);
  if (/^(?:…\s*)?\+\d+ more(?:…)?$/.test(rows[i] ?? "")) i = previous(i);
  for (; i >= 0; i = previous(i)) {
    const label = helper.exec(rows[i])?.[1];
    if (!label || /\bEsc to cancel\b/i.test(rows[i])) break;
    if (label !== "main") continue;
    const footer = previous(i), border = previous(footer), prompt = previous(border);
    if (prompt >= 0 && footerMode(rows[footer]) && /^[─━═]+$/.test(rows[border])
      && /^❯(?!\s*\d+[.)])(?:\s|$)/.test(rows[prompt])) return lines.slice(0, footer + 1);
  }
  return lines;
}
