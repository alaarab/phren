import { createHash } from "node:crypto";
import type { AgentHooks } from "./agent-hooks.js";
import { approvalSummary } from "./approval-summary.js";
import { claudePendingQuestion } from "./claude-question-lifecycle.js";
import type { InboxItem } from "./owner-inbox.js";
import { isLocalComputer } from "./dispatch-hosts.js";
import { object, objects, type Json, type Target } from "./protocol.js";
import type { CodexQuestions } from "./questions.js";
import { terminalQuestions } from "./terminal-choice.js";
import { targetTranscriptPath } from "./transcripts.js";

/** The question an agent asks in its own chat, as its inbox row carries it for
 * `actions=1`: enough to draw the choices and to answer through
 * `/v1/questions/answer`, which compares the labels, so those are never cut. */
export interface InboxQuestion {
  toolUseId: string;
  questions: { question: string; header?: string; multiSelect?: true; kind?: "text"; options: { label: string; description?: string }[] }[];
}

const DESCRIPTION = 300;
/** A phone that is not told the call's id sends this name; the pane's screen then decides. */
const UNNAMED = "terminal-question";

function shaped(toolUseId: string, asked: unknown): InboxQuestion | undefined {
  const questions = objects(asked).map(q => ({
    question: String(q.question), ...(typeof q.header === "string" && q.header ? { header: q.header } : {}),
    ...(q.multiSelect === true ? { multiSelect: true as const } : {}), ...(q.kind === "text" ? { kind: "text" as const } : {}),
    options: objects(q.options).map(option => ({ label: String(option.label),
      ...(typeof option.description === "string" && option.description ? { description: option.description.slice(0, DESCRIPTION) } : {}) })),
  }));
  return questions.length ? { toolUseId, questions } : undefined;
}
/** Every question of the set, or none: a set the phone cannot show whole cannot be answered from it. */
function whole(input: unknown) {
  const asked = terminalQuestions(input);
  return asked?.length === objects(object(input).questions).length ? asked : undefined;
}
const sameWords = (a: { question: string }[], b: { question: string }[]) => a.length === b.length && a.every((q, index) => q.question === b[index].question);

/** What this pane asks right now. The caller asks only for a pane that waits (or serves a question). */
export async function inboxQuestion(hooks: AgentHooks, target: Target, codex?: Pick<CodexQuestions, "availableFor" | "pending">,
  unavailable?: () => void): Promise<InboxQuestion | undefined> {
  if (target.source === "opencode") {
    const served = hooks.servedQuestion(target);
    return served && typeof served.actionId === "string" ? shaped(served.actionId, served.questions) : undefined;
  }
  const approval = hooks.approval(target);
  if (target.source === "codex") {
    if (approval || !codex?.availableFor(target)) return undefined;
    const asked = (await codex.pending(target).catch(() => { unavailable?.(); return [] as Json[]; }))[0];
    return asked && typeof asked.toolUseId === "string" ? shaped(asked.toolUseId, asked.questions) : undefined;
  }
  if (target.source !== "claude") return undefined;
  // Another request on the screen is what the pane waits for, not a question in the transcript.
  const terminal = approval ? undefined : hooks.terminalPrompt(target);
  if (approval ? approval.toolName !== "AskUserQuestion" : terminal && terminal.toolName !== "AskUserQuestion") return undefined;
  const held = hooks.askedQuestion(target), seen = held && whole(held.input);
  if (held && !seen) return undefined;
  // The conversation still knows the question after a Hook restart, and however long it waits.
  const written = await targetTranscriptPath(target).then(claudePendingQuestion).catch(() => { unavailable?.(); return undefined; });
  const read = written && whole(written.input);
  if (!seen) return written && read ? shaped(written.id, read) : undefined;
  return shaped(held.toolUseId ?? (written && read && sameWords(seen, read) ? written.id : UNNAMED), seen);
}

/** A bounded wait identity in the existing source field. This is never a permission id. */
export function questionSource(prefix: string, question: InboxQuestion): string {
  return `${prefix}:question:${createHash("sha256").update(question.toolUseId).digest("hex")}`;
}

/** The row's one plain sentence. */
export const questionTitle = ({ questions }: InboxQuestion): string =>
  approvalSummary({ tool: "Question", message: questions[0].question, question: true }).request;

/** Whether one tap may allow what this row waits on. A question is never allowed, only answered. */
export function rowApprovable(hooks: Pick<AgentHooks, "workerApproval">, row: InboxItem): boolean {
  if (!row.target || !("session" in row.target) || (row.computer !== undefined && !isLocalComputer(row.computer))) return false;
  const approval = hooks.workerApproval(row.target);
  return !!approval && approval.actionId === row.actionId && approval.tool !== "AskUserQuestion";
}
