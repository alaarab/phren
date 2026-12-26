import type { AgentConfig, AgentSession } from "../agent-loop.js";
import { setHerdrHookSession } from "../herdr-hooks.js";
import { endSession, startSession } from "../memory/session.js";
import { createPhrenFindingTool } from "../tools/phren-finding.js";
import { persistFork } from "./persist.js";

/** Switch both interactive front ends to the same child log and store record. */
export function forkSession(session: AgentSession, config: AgentConfig) {
  const { phrenCtx, sessionId, registry } = config;
  if (!phrenCtx?.phrenPath || !sessionId) return { ok: false, message: "Fork needs a phren store." };
  try {
    const childId = startSession(phrenCtx);
    const child = persistFork(phrenCtx.phrenPath, session.log, childId);
    endSession(phrenCtx, sessionId);
    session.log = child;
    config.sessionLog = child;
    config.sessionId = childId;
    if (registry.has("phren_add_finding")) registry.register(createPhrenFindingTool(phrenCtx, childId));
    setHerdrHookSession(childId);
    return { ok: true, sessionId: childId, message: `Forked to ${childId.slice(0, 8)}` };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}
