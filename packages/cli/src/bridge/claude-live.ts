import { readFile } from "node:fs/promises";
import path from "node:path";
import { claudeHomes } from "./claude-accounts.js";
import { object, sessionId } from "./protocol.js";
import { type processTable, startTicks } from "./process-tree.js";

/** Interactive Claude Code sessions can run outside any known mux. Read
 * only records named by live processes, never a transcript by recency. */
export async function liveClaude(table: Awaited<ReturnType<typeof processTable>>) {
  const homes = claudeHomes();
  const rows = await Promise.all([...table].map(async ([pid, row]) => {
    if (!/^(claude|\d+\.\d+\.\d+)$/.test(row.command)) return;
    for (const home of homes) {
      try {
        const file = path.join(home.dir, "sessions", `${pid}.json`);
        const record = object(JSON.parse(await readFile(file, "utf8")));
        const session = sessionId.safeParse(record.sessionId);
        if (record.pid !== pid || record.kind !== "interactive" || !session.success) continue;
        if (process.platform === "linux") {
          if (!record.procStart || await startTicks(pid) !== record.procStart) continue;
        } else if (row.command !== "claude" || typeof record.startedAt !== "number"
          || !(Date.parse(row.start) <= record.startedAt)) continue;
        const agentStatus = record.status === "busy" ? "working" : record.status === "waiting" ? "blocked" : "idle";
        return { pid, start: row.start, tab: { agent: "claude", session: session.data, agentStatus,
          account: { id: home.id }, cwd: typeof record.cwd === "string" ? record.cwd : undefined } };
      } catch { /* No live registration in this account. */ }
    }
  }));
  return rows.filter(row => row !== undefined);
}
