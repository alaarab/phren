import { liveClaude } from "./claude-live.js";
import { codexServers } from "./codex-servers.js";
import { dispatchStatus } from "./dispatch.js";
import { snapshot, paneAccountField, paneChatState } from "./herdr.js";
import { processTable } from "./process-tree.js";
import { object, objects, type Json } from "./protocol.js";
import type { WorkspacesReader } from "./server-routes.js";
import { terminalProvider } from "./terminal.js";
import { agentFromCommand } from "./terminal-tmux.js";
import { workerPid } from "./worker-identity.js";

/** The fleet sees every terminal server, including split panes. Never use
 * inferred agent hints to authorize input in the terminal snapshot. */
export async function fleetOverview(read: WorkspacesReader, names: string[], inspect = snapshot): Promise<Json> {
  const table = process.platform === "win32" ? new Map<number, never>() : await processTable();
  const claude = await liveClaude(table);
  const seen = new Set<number>();
  const entries = codexServers.entries().filter(entry => table.has(entry.pid));
  const views = await Promise.allSettled(names.map(async server => {
    const s = await inspect(server);
    const view = await read(server, s, false);
    const rows = await Promise.all(objects(s.panes).map(async pane => {
      const info = await terminalProvider().processes(server, String(pane.pane_id)).catch(() => undefined);
      const pids = info?.foregroundPids ?? [];
      const native = claude.find(row => pids.includes(row.pid));
      const detected = native?.tab.agent ?? info?.agent ?? pids.map(pid => agentFromCommand(table.get(pid)?.command ?? "")).find(Boolean);
      if (!detected && info?.shellPid && pids.every(pid => pid === info.shellPid)) return;
      const agent = detected ?? pane.agent;
      if (!agent) return;
      for (const pid of pids) seen.add(pid);
      const group = objects(view.groups).find(g => g.id === pane.workspace_id);
      const tab = objects(group?.children).find(t => t.id === pane.tab_id);
      const entry = entries.find(e => agent === "codex" && e.server === server && e.pane === pane.pane_id
        && e.workspace === pane.workspace_id && e.tab === pane.tab_id);
      if (entry) seen.add(entry.pid);
      const known = agent === "claude" ? paneAccountField(server, pane).account : undefined;
      const account = native && native.tab.account.id !== known?.id ? native.tab.account : known;
      const accountField = account ? { account } : {};
      if (tab?.agentPaneCount === 1 && tab.agent === agent && pane.agent === agent)
        return { group, tab: { ...tab, ...accountField, dispatch: entry?.dispatchId } };
      const chat = await paneChatState(server, { ...pane, agent }, { tokenWhenIdentified: false }).catch((): Json => ({}));
      const target = chat.sessionId ? { server, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id, source: agent, session: chat.sessionId } : undefined;
      return { group, tab: { agent, target, ...accountField, dispatch: entry?.dispatchId, title: pane.title, cwd: pane.foreground_cwd ?? pane.cwd, agentStatus: pane.agent_status } };
    }));
    return objects(view.groups).map(group => ({ label: group.label, children: rows.flatMap(row => row?.group === group && row ? [row.tab] : []) }));
  }));
  const groups: Json[] = views.flatMap(view => view.status === "fulfilled" ? view.value : []);
  const headless: Json[] = [];
  for (const entry of entries) {
    if (!entry.dispatchId || seen.has(entry.pid)) continue;
    headless.push({ headless: true, dispatch: entry.dispatchId, session: entry.threadId, agent: "codex",
      cwd: entry.cwd, agentStatus: entry.activeTurn || !entry.lastTurn ? "working" : "idle" });
  }
  for (const receipt of await dispatchStatus()) {
    if (!receipt.idempotencyKey || receipt.closedAt) continue;
    const worker = await workerPid(receipt.id, receipt.workerFile);
    if (!worker || seen.has(worker.pid) || table.get(worker.pid)?.start !== worker.start) continue;
    headless.push({ headless: true, dispatch: receipt.id, agent: receipt.harness, label: receipt.label,
      project: receipt.project, agentStatus: "working" });
  }
  for (const { pid, tab } of claude) {
    if (seen.has(pid) || groups.some(group => objects(group.children).some(row => object(row.target).session === tab.session))) continue;
    headless.push({ ...tab, headless: true });
  }
  if (headless.length) groups.push({ children: headless });
  const failure = views.find(view => view.status === "rejected");
  if (failure && !groups.length) throw failure.reason;
  return { groups };
}
