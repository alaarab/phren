import { createHash, randomUUID } from "node:crypto";
import type { TerminalChoice } from "./terminal-choice.js";

/** What makes the prompt a pane shows itself: a `call` has an identity of its
 * own (a tool call, a served question), a `dialog` or a `password` only what
 * its screen says. Never a password, only the words asking for it. */
export interface PromptIdentity { kind: "call" | "dialog" | "password"; signature: string; servedQuestionId?: string }

const bare = (text: string) => text.replace(/\s+/g, "");
const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** A dialog by its words. The highlighted row is left out: moving through a dialog does not make it another. */
export function dialogIdentity(choice: TerminalChoice | undefined, message = ""): PromptIdentity | undefined {
  if (!choice && !message) return undefined;
  return { kind: "dialog", signature: hash(JSON.stringify([choice?.title ?? message, bare(choice?.body ?? ""), (choice?.options ?? []).map(option => option.label)])) };
}

/** The same command under a dialog's question, whatever the pane's width wraps it to. */
export const sameBody = (a: string | undefined, b: string | undefined) => bare(a ?? "") === bare(b ?? "");

/** A password read by the end of its screen without spaces, so a resized pane
 * is the same prompt and a second one below the first ("Sorry, try again.") is not. */
export function passwordIdentity(screen: string): PromptIdentity {
  return { kind: "password", signature: hash(bare(screen).slice(-200)) };
}

/** A prompt with an identity of its own. */
export const callIdentity = (id: string): PromptIdentity => ({ kind: "call", signature: hash(id) });

/**
 * The id of the prompt each pane shows now, for `agentStatus.promptId`. It
 * stays while the same prompt is redrawn or worked through, and is new for
 * every other prompt. A dialog or password that went away or was answered
 * never gets its old id back, even with the same words. In memory: after a
 * Hook restart the next frame carries the new id.
 */
export class PromptIds {
  private shown = new Map<string, PromptIdentity & { id: string }>();
  /** Notes what `pane` shows (undefined: nothing to answer) and answers its id. */
  note(pane: string, prompt: PromptIdentity | undefined): string | undefined {
    const current = this.shown.get(pane);
    if (!prompt) { this.shown.delete(pane); return undefined; }
    if (current?.kind === prompt.kind && current.signature === prompt.signature) return current.id;
    // A call keeps its id when it comes back: its next question can be a moment without any dialog.
    const id = prompt.kind === "call" ? `prompt-${prompt.signature}` : `prompt-${randomUUID()}`;
    this.shown.delete(pane);
    this.shown.set(pane, { ...prompt, id });
    while (this.shown.size > 256) this.shown.delete(this.shown.keys().next().value!);
    return id;
  }
  current(pane: string): (PromptIdentity & { id: string }) | undefined { return this.shown.get(pane); }
  /** An answer was typed: whatever shows next, also the same words, is another prompt. */
  answered(pane: string): void { if (this.shown.get(pane)?.kind !== "call") this.shown.delete(pane); }
}
