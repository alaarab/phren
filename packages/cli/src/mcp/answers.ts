import { AsyncLocalStorage } from "node:async_hooks";
import type { McpToolResult } from "../tools/types.js";

// Shared across tool reloads. A direct call and a call via phren_admin run
// the same wrapped handler, with the actual target's name in this context.
export const compactTool = new AsyncLocalStorage<string>();

// These tools render the structured answer a second time for display.
const displayOnly = new Set([
  "get_notes", "session_history", "list_skills", "cross_project_fragments",
  "list_issues", "get_issue", "create_issue", "update_issue", "claim_issue", "close_issue",
]);

export function compactAnswer(name: string, payload: McpToolResult): McpToolResult {
  const { message, data } = payload;
  if (!payload.ok || payload.pending || !message || !data || typeof data !== "object") return payload;
  if (displayOnly.has(name)) return { ...payload, message: undefined };
  const fields = data as Record<string, unknown>;
  // In clanker mode the rows live in message alone.
  if ((name === "search_knowledge" && Array.isArray(fields.results) && fields.results.length)
    || (name === "get_findings" && Array.isArray(fields.findings) && fields.findings.length)) {
    return { ...payload, message: undefined };
  }
  // A short finding's title can be its entire text. Likewise a parsed
  // skill body is usually a substring of the raw file. Keep distinct text.
  if (name === "get_memory_detail" || (name === "read_skill" && message === fields.content)) {
    const key = name === "get_memory_detail" ? "title" : "body";
    const value = fields[key];
    const duplicate = typeof fields.content === "string" && typeof value === "string" && fields.content.includes(value);
    return { ...payload, message: undefined, data: duplicate ? { ...fields, [key]: undefined } : data };
  }
  // Keep the tag/citation warnings and conflict advice in write replies.
  if (name === "add_finding" && typeof fields.finding === "string" && fields.finding && message.includes(fields.finding)) {
    return { ...payload, message: message.replace(fields.finding, "[data.finding]") };
  }
  return payload;
}
