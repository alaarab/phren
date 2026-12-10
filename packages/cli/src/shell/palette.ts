import { execFileSync } from "child_process";
import type { QueueItem } from "../data/access.js";
import { runLink } from "../link/link.js";
import { runPhrenUpdate } from "../update.js";
import { resolveEntryScript } from "../init/shared.js";
import {
  type PhrenResult,
  EXEC_TIMEOUT_MS,
} from "../shared.js";

export function resultMsg(r: PhrenResult<unknown>): string {
  if (!r.ok) return r.error;
  if (typeof r.data === "string") return r.data;
  if (r.data && typeof r.data === "object" && "message" in r.data && typeof (r.data as Record<string, unknown>).message === "string") {
    return (r.data as Record<string, unknown>).message as string;
  }
  return JSON.stringify(r.data);
}

export { editDistance } from "../text-distance.js";

/** Splits a typed palette command into words on whitespace, honoring single and double quotes. */
export function splitCommandLine(input: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if ((ch === '"' || ch === "'") && (!quote || quote === ch)) {
      quote = quote ? null : ch;
      continue;
    }
    if (!quote && /\s/.test(ch)) {
      if (current) { out.push(current); current = ""; }
      continue;
    }
    current += ch;
  }
  if (current) out.push(current);
  return out;
}


export function queueByFilter(items: QueueItem[], filter: string): QueueItem[] {
  const needle = filter.toLowerCase().trim();
  if (!needle) return items;
  return items.filter((item) =>
    `${item.id} ${item.section} ${item.text}`.toLowerCase().includes(needle),
  );
}



// ── Infrastructure ───────────────────────────────────────────────────────────

export async function defaultRunHooks(phrenPath: string): Promise<string> {
  const entry = resolveEntryScript();
  execFileSync(process.execPath, [entry, "hook-session-start"], {
    cwd: phrenPath,
    stdio: "ignore",
    timeout: EXEC_TIMEOUT_MS,
  });
  execFileSync(process.execPath, [entry, "hook-stop"], {
    cwd: phrenPath,
    stdio: "ignore",
    timeout: EXEC_TIMEOUT_MS,
  });
  return "Lifecycle hooks rerun (session-start + stop).";
}

export async function defaultRunUpdate(): Promise<string> {
  const result = await runPhrenUpdate();
  return result.message;
}

export async function defaultRunRelink(phrenPath: string): Promise<string> {
  await runLink(phrenPath, { register: false, allTools: true });
  return "Relink completed for detected tools.";
}
