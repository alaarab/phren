import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { browserDir } from "./browser-host-protocol.js";

const MAX_BYTES = 5 * 1024 * 1024;

/** `<bridge>/browser/audit.jsonl` (0600), one row per browser action, rotated once at 5 MB. */
export function appendBrowserAudit(row: Record<string, unknown>, dir = browserDir()): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, "audit.jsonl");
    try { if (statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`); } catch { /* first row */ }
    appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch { /* the audit never blocks the action it records */ }
}
