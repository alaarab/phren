#!/usr/bin/env node
// Published as dist/index.js (scripts/build.mjs swaps the names; src/index.ts becomes dist/main.js).
//
// An agent waits for a hook on every prompt and every tool call, and loading ~280 separate module files was most
// of what each one cost. Commands that start, answer and exit load the same code from a few bundled chunks.
// Everything long-lived (the MCP server, the shell, the Hook) keeps the plain files: it imports modules long after
// it started, and an upgrade in the meantime replaces chunks whose names carry a hash.
import { enablePhrenCompileCache } from "./compile-cache.js";

const SHORT_LIVED = new Set([
  "hook-prompt", "hook-session-start", "hook-stop", "hook-context", "hook-tool",
  "background-sync", "background-maintenance", "background-reindex",
  "status", "search", "add-finding", "--version", "-v", "--help", "-h",
]);

const bundled = SHORT_LIVED.has(process.argv[2] ?? "");
if (bundled) enablePhrenCompileCache();
const program: string = bundled ? "./short-lived/main.js" : "./main.js";
await import(program);
