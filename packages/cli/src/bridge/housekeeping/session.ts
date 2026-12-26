import type { AgentHooks } from "../agent-hooks.js";
import { claudeComposerEmpty } from "../claude-suggestion.js";
import { conductorPane } from "../conductor-role.js";
import { paneIdentity, snapshot, validateTarget } from "../herdr.js";
import { processTable } from "../process-tree.js";
import { objects, targetSchema } from "../protocol.js";
import type { CodexQuestions } from "../questions.js";
import { paneTurnRecord, resolveEffectiveStatus } from "../session-activity.js";
import { effectivePaneEvidence, OVERVIEW_CODEX_RECOVERY_MS } from "../session-evidence.js";
import { terminalProvider } from "../terminal.js";
import { turnPhase } from "../turn-records.js";
import type { SessionRow } from "./inventory.js";

/** Read directly from the terminal. The overview may be several seconds old. */
export async function freshHousekeepingSession(server: string, id: string, hooks?: AgentHooks, questions?: CodexQuestions): Promise<SessionRow | undefined> {
  const current = await snapshot(server);
  const pane = objects(current.panes).find(p => p.pane_id === id);
  if (!pane || typeof pane.terminal_id !== "string" || typeof pane.agent_status !== "string" || typeof pane.agent !== "string") return;
  const session = await paneIdentity(server, pane, true);
  const target = targetSchema.parse({ server, workspace: pane.workspace_id, tab: pane.tab_id, pane: id, source: pane.agent, session });
  const record = await paneTurnRecord(server, pane, target.session);
  const evidence = await effectivePaneEvidence(server, pane, target.session, hooks, questions, record ?? null, OVERVIEW_CODEX_RECOVERY_MS);
  const status = resolveEffectiveStatus(evidence);
  // A screen-only recovery can inform the overview but cannot authorize a close.
  if (evidence.childrenPending || evidence.final?.screenOnly) return;
  if (pane.agent_status !== "idle" && pane.agent_status !== "done") {
    if (pane.agent_status !== "working" || target.source !== "codex" || status !== "done"
      || !record?.prompt || turnPhase(record).phase !== "working" || !evidence.final?.completedAt) return;
  }
  const conductor = await conductorPane(server, current);
  const { foregroundPids } = await terminalProvider().processes(server, id);
  const table = await processTable();
  const foreground = foregroundPids.map(pid => ({ pid, start: table.get(pid)?.start ?? "" }));
  if (!foreground.length || foreground.some(row => !row.start)) return;
  const live = await validateTarget(target, false, true);
  if (live.terminal_id !== pane.terminal_id || live.agent_status !== pane.agent_status) return;
  const verifyTurn = async () => {
    if (target.source === "claude" && !await claudeComposerEmpty(target)) return false;
    const latest = await paneTurnRecord(server, live, target.session);
    return latest?.seq === record?.seq && latest?.prompt?.at === record?.prompt?.at && latest?.prompt?.seq === record?.prompt?.seq;
  };
  if (!await verifyTurn()) return;
  return { pane: { target }, agent: target.source, session: target.session, terminal: pane.terminal_id, status,
    role: conductor?.pane_id === id ? "conductor" : undefined,
    guard: { target, terminal: pane.terminal_id, status: pane.agent_status, foreground, verifyTurn } };
}
