import { readInstallPreferences } from "../init/preferences.js";

export const MCP_PROFILES = ["core", "full", "lean", "small"] as const;
export type McpProfile = typeof MCP_PROFILES[number];
export const HARNESSES = ["claude", "codex", "opencode"] as const;
export const MODEL_SIZES = ["small", "standard", "large"] as const;

export function isMcpProfile(value: unknown): value is McpProfile {
  return MCP_PROFILES.some(profile => profile === value);
}

/** MCP implementation names are provided by the client. Only use them to choose presentation. */
function harnessName(name?: string): string | undefined {
  switch (name?.trim().toLowerCase()) {
    case "claude":
    case "claude code":
    case "claude-code": return "claude";
    case "codex":
    case "codex-cli":
    case "codex-mcp-client": return "codex";
    case "opencode":
    case "opencode-ai": return "opencode";
    default: return undefined;
  }
}

/** Keep this module light. Prompt hooks need no MCP SDK or tool registrations. */
export function resolveMcpProfile(
  phrenPath: string, env: NodeJS.ProcessEnv = process.env, client?: string,
): McpProfile {
  const forced = env.PHREN_MCP_PROFILE?.trim().toLowerCase();
  if (isMcpProfile(forced)) return forced;
  const harness = harnessName(env.PHREN_HARNESS) ?? harnessName(env.PHREN_HOOK_TOOL) ?? harnessName(client);
  const size = MODEL_SIZES.find(value => value === env.PHREN_MODEL_SIZE?.trim().toLowerCase()) ?? "standard";
  const prefs = readInstallPreferences(phrenPath);
  const scoped = prefs.mcpProfiles;
  const choices = [
    harness && scoped?.[`${harness}:${size}`],
    scoped?.[`*:${size}`],
    harness && scoped?.[harness],
    prefs.mcpProfile,
  ];
  return choices.find(isMcpProfile) ?? (size === "small" ? "small" : harness ? "lean" : "core");
}
