// Who wrote a prompt: the owner, or another agent or the harness relaying something into the session.

import { classifyClaudePromptText } from "../bridge/input-classification.js";

// Another agent's message relayed into this session: a sub-agent hand-back, a
// message from another session, or the harness's idle or delivery notice.
const AGENT_RELAY_PROMPT_RE = /^\s*(?:<(?:agent-message|cross-session-message)\b|\[Cross-session (?:delivery|idle) notice\])/i;

// The Hook's notice to a dispatching agent that a worker returned (dispatch-returns.ts `noticeLine`). From
// 2026-11-26 to 2026-12-10 the Mini's prompt hook injected memory into 165 of 221 of them: 48.5k tokens.
const DISPATCH_RETURN_NOTICE_RE = /^\s*Returns?: [\s\S]*\. Call dispatch_returns\.\s*$/;

/** A prompt nobody typed: a background agent's result, a teammate's message,
 *  another agent's report or a harness notice. Recall answers none of them. */
export function isMachinePrompt(prompt: string): boolean {
  return classifyClaudePromptText(prompt).category === "notification" || AGENT_RELAY_PROMPT_RE.test(prompt) || DISPATCH_RETURN_NOTICE_RE.test(prompt);
}
