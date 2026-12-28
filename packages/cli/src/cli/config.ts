import { getPhrenPath, readRootManifest } from "../shared.js";
import { listMachines as listMachinesStore, listProfiles as listProfilesStore } from "../data/access.js";
import { setTelemetryEnabled, getTelemetrySummary, resetTelemetry } from "../telemetry.js";
import { readInstallPreferences, updateInstallPreferences } from "../init/preferences.js";
import { HARNESSES, MODEL_SIZES, isMcpProfile, resolveMcpProfile } from "../mcp/context.js";
import { resolveClanker } from "../clanker.js";
import { resolveAccountFailover } from "../bridge/account-choice.js";
import { parsePullInterval, resolvePullInterval, periodicPullEnabled } from "../sync/pull.js";
import * as path from "path";
import { buildConfigView, type ConfigView } from "../config/resolve.js";
import { CONFIG_DOMAINS } from "../config/schema.js";
import { isValidProjectName } from "../utils.js";
import { parseProjectArg, checkProjectInProfile } from "./config-shared.js";
import { handleConfigProactivity, handleConfigProjectOwnership } from "./config-proactivity.js";
import {
  handleIndexPolicy,
  handleRetentionPolicy,
  handleWorkflowPolicy,
  handleConfigFindingSensitivity,
} from "./config-policy.js";
import { handleConfigLlm } from "./config-llm.js";
import { handleConfigAccess } from "./config-access.js";
import { handleConfigSynonyms } from "./config-synonyms.js";
import { handleConfigDreaming } from "./config-dreaming.js";

// Re-export the public surface so external importers (cli-registry.ts, tools/config.ts,
// tests) keep resolving the same names from "./cli/config.js" after the split.
export { checkProjectInProfile, handleIndexPolicy, handleRetentionPolicy, handleWorkflowPolicy, handleConfigAccess };
export { buildProactivitySnapshot } from "./config-proactivity.js";
export { FINDING_SENSITIVITY_CONFIG } from "./config-policy.js";

// ── Config show ───────────────────────────────────────────────────────────────

function formatConfigValue(value: unknown): string {
  if (value === undefined || value === null) return "(unset)";
  if (Array.isArray(value)) return value.length ? value.join(", ") : "(none)";
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

/**
 * Render a resolved {@link ConfigView} grouped by domain, with a source column
 * that names where each value came from (default / global / project) and the
 * file that set it.
 */
function renderConfigView(view: ConfigView, opts: { diff: boolean }): void {
  const heading = view.scope === "project"
    ? `phren config — project: ${view.project}`
    : "phren config — global (applies to all projects unless overridden)";
  console.log(`\n${heading}`);
  if (opts.diff) console.log("(showing only values customised away from defaults)");

  let shownAny = false;
  for (const domain of CONFIG_DOMAINS) {
    const rows: Array<{ label: string; value: string; source: string }> = [];
    for (const field of domain.fields) {
      const resolved = view.fields[field.key];
      if (!resolved) continue; // topic fields are resolved separately
      if (opts.diff && resolved.source === "default") continue;
      const file = resolved.sourcePath ? path.basename(resolved.sourcePath) : "";
      rows.push({
        label: field.label,
        value: formatConfigValue(resolved.value),
        source: resolved.source === "default"
          ? "default"
          : `${resolved.source}${file ? ` (${file})` : ""}`,
      });
    }
    if (!rows.length) continue;
    shownAny = true;
    console.log(`\n${domain.label}  —  ${domain.summary}`);
    const labelW = Math.max(...rows.map((r) => r.label.length));
    const valueW = Math.max(...rows.map((r) => r.value.length), 6);
    for (const r of rows) {
      console.log(`  ${r.label.padEnd(labelW)}  ${r.value.padEnd(valueW)}  ${r.source}`);
    }
  }
  if (!shownAny) {
    console.log(opts.diff ? "\nEverything is at its default value." : "\n(no config)");
  }
  console.log("");
}

function handleConfigShow(args: string[]): void {
  const phrenPath = getPhrenPath();
  const { project: projectArg, rest } = parseProjectArg(args);
  const asJson = rest.includes("--json");
  const diff = rest.includes("--diff");

  if (projectArg && !isValidProjectName(projectArg)) {
    console.error(`Invalid project name: "${projectArg}"`);
    process.exit(1);
  }

  const view = buildConfigView(phrenPath, projectArg);

  if (asJson) {
    console.log(JSON.stringify(view, null, 2));
    return;
  }

  renderConfigView(view, { diff });

  if (projectArg) {
    const notRegistered = checkProjectInProfile(phrenPath, projectArg);
    if (notRegistered) {
      console.error(`Run 'phren add /path/to/${projectArg}' to register this project.\n`);
    }
  } else {
    console.log("Tips: '--project <name>' for a project's merged config, '--diff' for only customised values, '--json' for machine-readable output.\n");
  }
}

// ── Config router ────────────────────────────────────────────────────────────

export async function handleConfig(args: string[]) {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "show":
      return handleConfigShow(rest);
    case "policy":
      return handleRetentionPolicy(rest);
    case "workflow":
      return handleWorkflowPolicy(rest);
    case "index":
      return handleIndexPolicy(rest);
    case "machines":
      return handleConfigMachines();
    case "profiles":
      return handleConfigProfiles();
    case "telemetry":
      return handleConfigTelemetry(rest);
    case "mcp-profile":
      return handleConfigMcpProfile(rest);
    case "clanker":
      return handleConfigClanker(rest);
    case "account-failover":
      return handleConfigAccountFailover(rest);
    case "set":
      // `phren config set clanker on` reads naturally.
      if (rest[0] === "clanker") return handleConfigClanker(rest.slice(1));
      if (rest[0] === "account-failover") return handleConfigAccountFailover(rest.slice(1));
      console.error("phren config set takes: clanker on|off, account-failover on|off. Other settings have their own subcommand (phren config).");
      process.exitCode = 1;
      return;
    case "pull-interval":
      return handleConfigPullInterval(rest);
    case "proactivity":
    case "proactivity.findings":
      return handleConfigProactivity(sub, rest);
    case "project-ownership":
      return handleConfigProjectOwnership(rest);
    case "finding-sensitivity":
      return handleConfigFindingSensitivity(rest);
    case "access":
      return handleConfigAccess(rest);
    case "llm":
      return handleConfigLlm(rest);
    case "synonyms":
      return handleConfigSynonyms(rest);
    case "dreaming":
    case "dream":
      return handleConfigDreaming(rest);
    default:
      console.log(`phren config - manage settings and policies

Subcommands:
  phren config show [--project <name>] [--diff] [--json]
                                        Full merged config grouped by domain, with the
                                        source (default/global/project) of every value
  phren config policy [get|set ...]     Memory retention, TTL, confidence, decay
  phren config workflow [get|set ...]   Risky-memory thresholds
  phren config index [get|set ...]      Indexer include/exclude globs
  phren config proactivity [level] [--scope base|findings]
                                        Auto-capture level (high|medium|low); --scope sets
                                        the findings-only override instead
  phren config proactivity.findings [level]
                                        Findings-specific auto-capture level override
                                        (all take --project <name> for one project)
  phren config finding-sensitivity [get|set <level>]
                                        Finding capture level (minimal|conservative|balanced|aggressive)
  phren config access [--project <name>] [get|set --admins=...]
                                        Role-based access lists (admins|contributors|readers)
  phren config dreaming [--project <name>] [get|set key=value ...|unset key ...]
                                        Dreaming: offline memory reorganization (off by default)
  phren config project-ownership [mode]
                                        Default ownership for future project enrollments
  phren config llm [get|set model|endpoint|key]
                                        LLM config for semantic dedup/conflict features
  phren config synonyms [list|add|remove] ...
                                        Manage project learned synonyms
  phren config machines                 Registered machines and profiles
  phren config profiles                 All profiles and their projects
  phren config clanker [on|off]         Compact keyword-first retrieval: hook, search and
                                        lists return id/title/keyword rows; full text by id
  phren config account-failover [on|off]
                                        Continue on another signed-in account when a dispatched
                                        Claude worker stops at its usage limit (default: off)
  phren config pull-interval [seconds|off]
                                        Periodic MCP remote checks (default: off)
  phren config telemetry [on|off|reset] Local usage stats (opt-in, no external reporting)`);
      if (sub) {
        console.error(`\nUnknown config subcommand: "${sub}"`);
        process.exit(1);
      }
  }
}

// ── Machines and profiles ────────────────────────────────────────────────────

function handleConfigPullInterval(args: string[]) {
  const phrenPath = getPhrenPath();
  if (args.length > 0) {
    const seconds = parsePullInterval(args[0]);
    if (seconds === undefined || args.length !== 1) {
      console.error("Use phren config pull-interval <seconds|off>: 0 disables polling; otherwise use a whole number from 30 to 86400.");
      process.exitCode = 1;
      return;
    }
    updateInstallPreferences(phrenPath, () => ({ pullIntervalSeconds: seconds }));
    console.log(seconds === 0 ? "Periodic pulls disabled on this machine." : `Periodic remote checks set to every ${seconds} seconds on this machine.`);
  }
  const seconds = resolvePullInterval(phrenPath);
  const source = process.env.PHREN_PULL_INTERVAL_SECONDS !== undefined
    && parsePullInterval(process.env.PHREN_PULL_INTERVAL_SECONDS) !== undefined
    ? "PHREN_PULL_INTERVAL_SECONDS" : readInstallPreferences(phrenPath).pullIntervalSeconds !== undefined ? "install preferences" : "default";
  console.log(`Pull interval: ${seconds === 0 ? "off" : `${seconds} seconds`} (${source}).`);
  if (!periodicPullEnabled(phrenPath)) console.log("Periodic pulls are inactive for this install mode or management preset.");
  else console.log("Running MCP servers pick up changes automatically. Only changed remotes are fetched; updates are fast-forward only.");
}

function handleConfigMachines() {
  const manifest = readRootManifest(getPhrenPath());
  if (manifest?.installMode === "project-local") {
    console.log("config machines is shared-mode only");
    return;
  }
  const result = listMachinesStore(getPhrenPath());
  if (!result.ok) {
    console.log(result.error);
    return;
  }
  const lines = Object.entries(result.data).map(([machine, prof]) => `  ${machine}: ${prof}`);
  console.log(`Registered Machines\n${lines.join("\n")}`);
}

function handleConfigProfiles() {
  const manifest = readRootManifest(getPhrenPath());
  if (manifest?.installMode === "project-local") {
    console.log("config profiles is shared-mode only");
    return;
  }
  const result = listProfilesStore(getPhrenPath());
  if (!result.ok) {
    console.log(result.error);
    return;
  }
  for (const p of result.data) {
    console.log(`\n${p.name}`);
    for (const proj of p.projects) console.log(`  - ${proj}`);
    if (!p.projects.length) console.log("  (no projects)");
  }
}

function handleConfigMcpProfile(args: string[]) {
  const phrenPath = getPhrenPath();
  let want: string | undefined, harness: string | undefined, size: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i].toLowerCase();
    if (arg === "--harness" && !harness && HARNESSES.some(h => h === args[i + 1])) harness = args[++i];
    else if (arg === "--size" && !size && MODEL_SIZES.some(s => s === args[i + 1])) size = args[++i];
    else if (!want && (isMcpProfile(arg) || arg === "default")) want = arg;
    else {
      console.error("Usage: phren config mcp-profile [lean|small|core|full|default] [--harness claude|codex|opencode] [--size small|standard|large]");
      process.exitCode = 1;
      return;
    }
  }
  const key = size ? `${harness ?? "*"}:${size}` : harness;
  if (want) {
    const profile = isMcpProfile(want) ? want : undefined;
    updateInstallPreferences(phrenPath, current => {
      if (!key) return { mcpProfile: profile };
      const mcpProfiles = { ...current.mcpProfiles };
      if (profile) mcpProfiles[key] = profile;
      else delete mcpProfiles[key];
      return { mcpProfiles };
    });
    console.log(`MCP profile for ${key ?? "all clients"} set to ${want}. Reconnect MCP to apply it.`);
  }
  const env = { ...process.env, PHREN_HARNESS: harness ?? process.env.PHREN_HARNESS, PHREN_MODEL_SIZE: size ?? process.env.PHREN_MODEL_SIZE };
  console.log(`MCP profile: ${resolveMcpProfile(phrenPath, env)}`);
  if (!key && !want) {
    for (const name of HARNESSES) console.log(`  ${name}: ${resolveMcpProfile(phrenPath, { ...env, PHREN_HARNESS: name })}`);
  }
}

function handleConfigClanker(args: string[]) {
  const phrenPath = getPhrenPath();
  const want = args[0]?.trim().toLowerCase();
  if (want === "on" || want === "off") {
    updateInstallPreferences(phrenPath, () => ({ clanker: want === "on" }));
    console.log(`Clanker mode ${want}. It applies from the next prompt and tool call.`);
  } else if (want) {
    console.error(`Unknown value "${want}". Use on or off.`);
    process.exitCode = 1;
    return;
  }
  const { on, source } = resolveClanker(phrenPath);
  console.log(`Clanker mode: ${on ? "on" : "off"} (${source})`);
  console.log(on
    ? "The prompt hook, search_knowledge and get_findings return id, title, keyword and score rows; get_memory_detail fetches an entry by id."
    : "The prompt hook and tools return text snippets. `phren config clanker on` for compact rows.");
}

function handleConfigAccountFailover(args: string[]) {
  const phrenPath = getPhrenPath();
  const want = args[0]?.trim().toLowerCase();
  if (want === "on" || want === "off") {
    updateInstallPreferences(phrenPath, () => ({ accountFailover: want === "on" }));
    console.log(`Account failover ${want}. The Hook reads it on its next returns poll.`);
  } else if (want) {
    console.error(`Unknown value "${want}". Use on or off.`);
    process.exitCode = 1;
    return;
  }
  const { on, source } = resolveAccountFailover(process.env, phrenPath);
  console.log(`Account failover: ${on ? "on" : "off"} (${source})`);
  console.log(on
    ? "A dispatched Claude worker that stops at its usage limit continues on another of your signed-in accounts with room, on its computer or another; never on the same login before its window resets."
    : "A dispatched Claude worker that stops at its usage limit returns failed and stays stopped. `phren config account-failover on` continues it on another signed-in account.");
}

function handleConfigTelemetry(args: string[]) {
  const action = args[0];
  switch (action) {
    case "on":
      setTelemetryEnabled(getPhrenPath(), true);
      console.log("Telemetry enabled. Local usage stats will be collected.");
      console.log("No data is sent externally. Stats are stored in .runtime/telemetry.json.");
      return;
    case "off":
      setTelemetryEnabled(getPhrenPath(), false);
      console.log("Telemetry disabled.");
      return;
    case "reset":
      resetTelemetry(getPhrenPath());
      console.log("Telemetry stats reset.");
      return;
    default:
      console.log(getTelemetrySummary(getPhrenPath()));
  }
}
