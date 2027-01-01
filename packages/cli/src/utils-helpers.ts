import { spawnSync } from "child_process";
import { bootstrapPhrenDotEnv } from "./phren-dotenv.js";

// ── Shared Git helper ────────────────────────────────────────────────────────

/**
 * Git run by phren never asks a human anything. Without this, a store or
 * project with an HTTPS remote and no credential helper makes git read
 * "Username for 'https://github.com':" from the controlling terminal, which
 * inside an agent's pane stalls the agent before its first prompt.
 */
export const nonInteractiveGitEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => ({
  ...env,
  LC_ALL: "C", // Store sync parses Git diagnostics.
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  // A nonempty command overrides core.askPass and inherited GUI helpers.
  // Git for Windows also executes askpass commands through its bundled sh.
  GIT_ASKPASS: "false",
  SSH_ASKPASS: "false",
  SSH_ASKPASS_REQUIRE: "force",
});

export function runGitOrThrow(cwd: string, args: string[], timeoutMs: number): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    env: nonInteractiveGitEnv(),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").trim();
    const suffix = stderr ? `: ${stderr}` : result.signal ? ` (signal: ${result.signal})` : "";
    throw new Error(`git ${args.join(" ")} exited with status ${result.status ?? "unknown"}${suffix}`);
  }
  return result.stdout ?? "";
}

export function runGit(cwd: string, args: string[], timeoutMs: number, debugLogFn?: (msg: string) => void): string | null {
  try {
    return runGitOrThrow(cwd, args, timeoutMs).trim();
  } catch (err: unknown) {
    const msg = errorMessage(err);
    if (debugLogFn) debugLogFn(`runGit: git ${args[0]} failed in ${cwd}: ${msg}`);
    return null;
  }
}

export { normalizeExecCommand, resolveExecCommand } from "./process-launch.js";

// ── Error message extractor ─────────────────────────────────────────────────

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── Feature flag and clamping helpers ────────────────────────────────────────

export function isFeatureEnabled(envName: string, defaultValue: boolean = true): boolean {
  bootstrapPhrenDotEnv();
  const raw = process.env[envName];
  if (!raw) return defaultValue;
  return !["0", "false", "off", "no"].includes(raw.trim().toLowerCase());
}

export function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(raw || "", 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function clampFloat(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseFloat(raw || "");
  if (Number.isNaN(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

// ── Argv parsing helpers ────────────────────────────────────────────────────

export function getOptionValue(args: string[], name: string): string | undefined {
  const exactIdx = args.indexOf(name);
  if (exactIdx !== -1) return args[exactIdx + 1];
  const prefixed = args.find((arg) => arg.startsWith(`${name}=`));
  return prefixed ? prefixed.slice(name.length + 1) : undefined;
}

export function getPositionalArgs(args: string[], optionNamesWithValues: string[]): string[] {
  const positions: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (optionNamesWithValues.includes(arg)) {
      i += 1;
      continue;
    }
    if (optionNamesWithValues.some((name) => arg.startsWith(`${name}=`))) {
      continue;
    }
    if (!arg.startsWith("--")) positions.push(arg);
  }
  return positions;
}
