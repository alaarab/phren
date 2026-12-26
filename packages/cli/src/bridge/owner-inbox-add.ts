import { deceptive, inboxActionSchema, recommendationSchema, withSession } from "./owner-inbox-actions.js";
import { INBOX_TITLE_LIMIT, ownerInboxSchema, titleBudget } from "./owner-inbox.js";
import type { z } from "zod";

type Add = z.infer<typeof ownerInboxSchema>;
/** One line without control characters, cut to what a field holds. */
const line = (value: unknown, max: number) => typeof value === "string" ? value.replace(/[\s\x00-\x1f\x7f]+/g, " ").trim().slice(0, max).trim() : "";

/**
 * What `phren owner-inbox add` sends. Often a script adds the item, an alarm
 * nobody reads the refusal of. So a title is enough: parts that are missing or
 * unusable are left out and named in `warnings`, never a reason to lose the
 * item. The Hook marks such a row as incomplete (owner-inbox.ts). Only an item
 * without a title, or for an unusable computer name, is refused.
 */
export function acceptAdd(raw: Record<string, unknown>): { input: Add; warnings: string[] } {
  const warnings: string[] = [], draft: Record<string, unknown> = { ...raw };
  const given = typeof raw.title === "string" ? raw.title.trim() : "";
  draft.title = line(raw.title, INBOX_TITLE_LIMIT);
  if (given.length > INBOX_TITLE_LIMIT) warnings.push(`The title was cut to ${INBOX_TITLE_LIMIT} characters.`);
  if (typeof draft.command === "string" && deceptive(draft.command)) { delete draft.command; warnings.push("--command was left out: it has invisible or direction-changing characters."); }
  if (draft.recommendation !== undefined && !recommendationSchema.safeParse(draft.recommendation).success) {
    const short = line(draft.recommendation, 200);
    if (short) { draft.recommendation = short; warnings.push("--recommend was shortened to one line of at most 200 characters."); } else delete draft.recommendation;
  }
  if (draft.suggest !== undefined) {
    const parsed = inboxActionSchema.safeParse(draft.suggest);
    if (parsed.success) draft.suggest = parsed.data;
    else { delete draft.suggest; const [issue] = parsed.error.issues; warnings.push(`The button was left out: ${issue?.path.join(".") || "action"}: ${issue?.message ?? "not usable"}`); }
  }
  for (;;) {
    const parsed = ownerInboxSchema.safeParse(draft);
    if (parsed.success) { Object.assign(draft, parsed.data); break; }
    const name = parsed.error.issues.map(issue => String(issue.path[0] ?? "")).find(key => key && !["action", "title", "computer"].includes(key) && draft[key] !== undefined);
    if (!name) throw parsed.error;
    delete draft[name]; warnings.push(`--${name} was left out: ${parsed.error.issues.find(issue => issue.path[0] === name)?.message ?? "not usable"}`);
  }
  // The issue link rides in the title, which must hold both.
  if (typeof draft.issue === "string" && String(draft.title).length > titleBudget(draft.issue)) {
    draft.title = line(draft.title, titleBudget(draft.issue)); warnings.push("The title was cut to make room for the issue link.");
  }
  const input = withSession(ownerInboxSchema.parse(draft)), { suggest } = input;
  const unusable = suggest?.kind === "run" && !input.command ? "a run action needs --command."
    : suggest?.kind === "reply" && input.computer && input.computer !== "local" ? "an answer goes to a session on the computer that holds the item. Add it there, without --computer."
    : suggest?.kind === "reply" && !suggest.session ? "name the session that gets the answer: --session <id>." : undefined;
  if (unusable) { delete input.suggest; warnings.push(`The button was left out: ${unusable}`); }
  const missing = [...(input.recommendation ? [] : ["--recommend \"<one sentence of advice>\""]), ...(input.suggest ? [] : ["--action reply|open|run --label \"<button>\""])];
  if (missing.length) warnings.push(`This item is incomplete and is marked so: add ${missing.join(" and ")}. An item it repeats keeps what it already had.`);
  return { input, warnings };
}
