import { stripTerminal } from "../terminal-text.js";
import { withoutClaudeHelpers } from "./claude-footer-mode.js";

const RULE = /^[─━═]{3,}/;
/** Dim text is Claude's own hint, never typed text. Not `38;5;2`, a colour. */
const DIM = /\x1b\[(?:0;)?2m[\s\S]*?(?=\x1b\[(?:0|22)?m|$)/g;
const bare = (text: string) => text.replace(/\s+/g, "");
/** Shorter visible text than this proves nothing unless it is the whole message. */
const PART_MIN = 12;

/**
 * Whether Claude's live input box holds `text` typed there: all of it, the part
 * a scrolled box shows, or the "[Pasted text #1 +20 lines]" Claude draws for a
 * long paste. False for an empty box (dim hints count as empty) or other words;
 * undefined when the screen shows no input box. An observation only: it never
 * proves that a later key goes to that box.
 */
export function claudeHoldsText(screen: string, text: string): boolean | undefined {
  const styled = withoutClaudeHelpers(screen).map(line => line.replace(/\r$/, ""));
  const plain = styled.map(line => stripTerminal(line).trim());
  let bottom = plain.length - 1;
  while (bottom > 0 && !RULE.test(plain[bottom])) bottom--;
  let top = bottom - 1;
  while (top >= 0 && !RULE.test(plain[top])) top--;
  if (top < 0 || !/^❯(?!\s*\d+[.)])/.test(plain[top + 1] ?? "")) return undefined;
  const box = bare(stripTerminal(styled.slice(top + 1, bottom).join("\n").replace(DIM, "")).replace(/^\s*❯/, ""));
  const want = bare(text);
  if (!box || !want) return false;
  if (/\[Pastedtext#\d+/.test(box)) return /[\r\n]/.test(text) || text.length > 200;
  return box.includes(want) || (box.length >= PART_MIN && want.includes(box));
}

/**
 * Waits until a paste shows in Claude's input box, so the Enter that follows
 * submits it. On a loaded computer Claude can take longer than the fixed pause,
 * and an Enter that arrives with the paste becomes part of it. Returns at once
 * when the screen cannot be read or shows no input box, and after `limitMs` in
 * any case: the Enter is still sent once, as before.
 */
export async function pasteShown(read: () => Promise<string>, text: string, sleep: (ms: number) => Promise<unknown>, limitMs = 2_500, intervalMs = 150): Promise<void> {
  for (let waited = 0; waited < limitMs; waited += intervalMs) {
    const screen = await read().catch(() => "");
    if (claudeHoldsText(screen, text) !== false) return;
    await sleep(intervalMs);
  }
}
