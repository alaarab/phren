import { closestName } from "./text-distance.js";
import { commandOwner, disabledHint } from "./modules/registry.js";
import type { ModuleSnapshot } from "./modules/runtime.js";
/**
 * Command registry - single source of truth for help generation and dispatch.
 *
 * Order in REGISTRY is load-bearing: it drives cheat-sheet ordering and
 * within-topic ordering. Don't sort.
 */

// Native handlers load lazily via `native()` below - statically importing
// cli-handlers.js would pull init/init.js (and its transitive deps) into
// every phren invocation, defeating cold-start.

// ── Types ────────────────────────────────────────────────────────────────────

export const TOPIC_ORDER = [
  "core",
  "projects",
  "skills",
  "hooks",
  "config",
  "maintain",
  "setup",
  "stores",
  "team",
] as const;

export type Topic = typeof TOPIC_ORDER[number];

export interface Subcommand {
  name: string;
  usage: string;
  summary?: string;
}

/**
 * Lazy accessors passed to every `run`. Both throw or resolve only when
 * called, so commands that dispatch without a configured phren root
 * (`verify`, `init`, `add`, the help router) avoid touching them.
 */
export interface CliContext {
  phrenPath: () => string;
  profile: () => string;
}

export type RunFn = (argv: string[], ctx: CliContext) => Promise<number | void>;

export interface Command {
  name: string;
  aliases?: string[];
  topic: Topic;
  /** Full usage line shown in topic help and per-command help. */
  usage: string;
  /** Optional shorter form for the cheat sheet. Falls back to `usage`. */
  cheatUsage?: string;
  summary: string;
  subcommands?: Subcommand[];
  featured?: boolean;
  hidden?: boolean;
  /** Runs without a Phren store: dispatch never finds, activates or tracks one. */
  standalone?: boolean;
  run: RunFn;
}

// ── Native handler dispatch helper ──────────────────────────────────────────

type NativeHandlerName =
  | "runAddCommand"
  | "runInitCommand"
  | "runUninstallCommand"
  | "runStatusCommand"
  | "runVerifyCommand"
  | "runMcpModeCommand"
  | "runHooksModeCommand"
  | "runPresetCommand"
  | "runSnippetCommand"
  | "runLinkRemovedNotice";

function native(fn: NativeHandlerName): RunFn {
  return async (args) => {
    const mod = await import("./cli-handlers.js");
    return mod[fn](args);
  };
}

// ── Doc topics (not commands) ────────────────────────────────────────────────

export const ENV_HELP = `Environment variables:
  PHREN_PATH                  Override phren directory (default: ~/.phren)
  PHREN_PROFILE               Active profile name
  PHREN_DEBUG                 Enable debug logging (set to 1)
  PHREN_PULL_INTERVAL_SECONDS Remote check interval in seconds (default: off; 0 disables)

  Embeddings:
  PHREN_OLLAMA_URL            Ollama base URL (default: http://localhost:11434, 'off' to disable)
  PHREN_EMBEDDING_API_URL     OpenAI-compatible /embeddings endpoint
  PHREN_EMBEDDING_API_KEY     API key for embedding endpoint
  PHREN_EMBEDDING_MODEL       Embedding model (default: nomic-embed-text)

  Context injection:
  PHREN_CONTEXT_TOKEN_BUDGET  Max tokens injected per prompt (default: 550)
  PHREN_MAX_INJECT_TOKENS     Hard cap on total injected tokens (default: 2000)
  PHREN_HOOK_TIMEOUT_MS       Hook subprocess timeout in ms (default: 14000)

  Feature flags:
  PHREN_FEATURE_AGENTS=1             Show running coding agents on the graph
  PHREN_FEATURE_TOOL_HOOK=0          Skip the PostToolUse subprocess (perf)
  PHREN_FEATURE_AUTO_EXTRACT=0       Disable auto memory extraction
  PHREN_FEATURE_AUTO_CAPTURE=1       Extract insights from conversations
  PHREN_FEATURE_SEMANTIC_DEDUP=1     LLM-based dedup on add_finding
  PHREN_FEATURE_HYBRID_SEARCH=0      Disable TF-IDF cosine fallback

  Run 'phren help all' to see everything.
`;

export const DOC_TOPICS: Record<string, string> = {
  env: ENV_HELP,
};

// ── Subcommand catalogues ────────────────────────────────────────────────────
// Lifted from the old HELP_TOPICS string blocks. Verbatim where preserved.

const PROJECTS_SUBCOMMANDS: Subcommand[] = [
  { name: "list", usage: "phren projects list", summary: "List all tracked projects" },
  { name: "configure", usage: "phren projects configure <name> [--ownership <mode>] [--hooks on|off]", summary: "Update per-project settings" },
  { name: "remove", usage: "phren projects remove <name>", summary: "Remove a project" },
  { name: "export", usage: "phren projects export <name>", summary: "Print a project as JSON" },
  { name: "import", usage: "phren projects import <file>", summary: "Import a project from a JSON file" },
  { name: "archive", usage: "phren projects archive <name>", summary: "Hide a project from the active index" },
  { name: "unarchive", usage: "phren projects unarchive <name>", summary: "Restore an archived project" },
];

const SCHEDULE_SUBCOMMANDS: Subcommand[] = [
  { name: "list", usage: "phren schedule list [project]", summary: "List scheduled prompts" },
  { name: "add", usage: "phren schedule add <project> --name <name> --harness <name> --computer <name> [--model <model>] [--account <id>] [--projects <a,b>] [--session new|reuse] --every <kind> [timing] (--prompt <text>|--prompt-file <path>)", summary: "Add a scheduled prompt (recurring schedules reuse their session by default)" },
  { name: "update", usage: "phren schedule update <project> <id> --session reuse|new", summary: "Change a schedule's session mode" },
  { name: "remove", usage: "phren schedule remove <project> <id>", summary: "Remove a scheduled prompt" },
  { name: "enable", usage: "phren schedule enable <project> <id>", summary: "Resume a scheduled prompt" },
  { name: "disable", usage: "phren schedule disable <project> <id>", summary: "Pause a scheduled prompt" },
  { name: "run", usage: "phren schedule run <project> <id>", summary: "Run a schedule through the local Hook" },
  { name: "approve", usage: "phren schedule approve <id> [project]", summary: "Approve a schedule on this computer" },
  { name: "history", usage: "phren schedule history [project] [--id <id>] [--limit <n>]", summary: "Show local schedule runs" },
];

const DREAM_SUBCOMMANDS: Subcommand[] = [
  { name: "run", usage: "phren dream run [--project <p>] [--dry-run] [--apply|--propose] [--force] [--json]", summary: "Run a dream now" },
  { name: "apply", usage: "phren dream apply <runId> [--project <p>] [--only <n,m,...>] [--reject|--resolve <applied|rejected>] [--reason <text>] [--json]", summary: "Apply, reject or resolve proposals from a stored run" },
  { name: "status", usage: "phren dream status [--project <p>] [--limit <n>] [--json]", summary: "Dream timing and proposal acceptance by operation" },
  { name: "log", usage: "phren dream log [--project <p>] [--limit <n>] [--json]", summary: "Read the dream journal" },
  { name: "eval", usage: "phren dream eval [--real] [--model <m>] [--json]", summary: "Score the dream engine on its fixture store" },
];

const ISSUE_SUBCOMMANDS: Subcommand[] = [
  { name: "list", usage: "phren issue list [--repo <ref>]... [--project <p>] [--state open|closed|all] [--assignee me|<user>] [--label <label>] [--search <text>] [--limit <n>] [--json]", summary: "List open issues across one or more repositories" },
  { name: "show", usage: "phren issue show <ref> [--json]", summary: "Show one issue with its body and checklist" },
  { name: "new", usage: "phren issue new (--repo <ref>|--project <p>) --title <title> [--body <text>] [--check <step>]... [--label <label>]... [--json]", summary: "Open an issue, optionally with a checklist" },
  { name: "edit", usage: "phren issue edit <ref> [--title <title>] [--body <text>] [--check-done <n>]... [--check-add <step>]... [--json]", summary: "Change an issue's title, body or checklist" },
  { name: "claim", usage: "phren issue claim <ref> [--release] [--json]", summary: "Assign an issue to you for this computer, or release it" },
  { name: "comment", usage: "phren issue comment <ref> <text> [--json]", summary: "Post one comment on an issue" },
  { name: "close", usage: "phren issue close <ref> [--comment <text>] [--json]", summary: "Close an issue, optionally with a comment" },
];

const SKILLS_SUBCOMMANDS: Subcommand[] = [
  { name: "list", usage: "phren skills list [--project <name>]", summary: "List installed skills" },
  { name: "add", usage: "phren skills add <project> <path>", summary: "Copy a skill into a project" },
  { name: "show", usage: "phren skills show <name> [--project <name>]", summary: "Show skill content" },
  { name: "edit", usage: "phren skills edit <name> [--project <name>]", summary: "Open the skill in your editor" },
  { name: "resolve", usage: "phren skills resolve <project|global>", summary: "Print resolved skill manifest" },
  { name: "doctor", usage: "phren skills doctor <project|global>", summary: "Diagnose skill visibility" },
  { name: "sync", usage: "phren skills sync <project|global>", summary: "Regenerate skill mirror" },
  { name: "enable", usage: "phren skills enable <project|global> <name>", summary: "Enable a disabled skill" },
  { name: "disable", usage: "phren skills disable <project|global> <name>", summary: "Disable a skill without deleting" },
  { name: "remove", usage: "phren skills remove <project> <name>", summary: "Remove a skill" },
  { name: "pending", usage: "phren skills pending", summary: "List skill proposals for review" },
  { name: "approve", usage: "phren skills approve <name> [--project <name>]", summary: "Apply a pending skill proposal" },
  { name: "reject", usage: "phren skills reject <name> [--project <name>]", summary: "Discard a pending skill proposal" },
];

const HOOKS_SUBCOMMANDS: Subcommand[] = [
  { name: "list", usage: "phren hooks list [--project <name>]", summary: "Show hook status per tool" },
  { name: "show", usage: "phren hooks show <tool>", summary: "Show hook configuration" },
  { name: "edit", usage: "phren hooks edit <tool>", summary: "Edit hook configuration" },
  { name: "enable", usage: "phren hooks enable <tool>", summary: "Enable hooks for a tool" },
  { name: "disable", usage: "phren hooks disable <tool>", summary: "Disable hooks for a tool" },
  { name: "add-custom", usage: "phren hooks add-custom <event> <cmd|--webhook url>", summary: "Add a custom hook" },
  { name: "remove-custom", usage: "phren hooks remove-custom <event>", summary: "Remove custom hooks" },
  { name: "errors", usage: "phren hooks errors [--limit <n>]", summary: "Show recent hook errors" },
];

const CONFIG_SUBCOMMANDS: Subcommand[] = [
  { name: "show", usage: "phren config show [--project <name>] [--diff] [--json]", summary: "Show current config" },
  { name: "policy", usage: "phren config policy [get|set ...]", summary: "Retention, TTL, confidence, decay" },
  { name: "workflow", usage: "phren config workflow [get|set ...]", summary: "Risky-memory thresholds" },
  { name: "proactivity", usage: "phren config proactivity [level] [--scope base|findings]", summary: "Auto-capture level; --scope limits it to findings" },
  { name: "proactivity.findings", usage: "phren config proactivity.findings [level]", summary: "Findings-only auto-capture level" },
  { name: "finding-sensitivity", usage: "phren config finding-sensitivity [lvl]", summary: "Set finding capture sensitivity" },
  { name: "index", usage: "phren config index [get|set ...]", summary: "Indexer include/exclude globs" },
  { name: "access", usage: "phren config access [--project <name>] [get|set ...]", summary: "Manage access lists" },
  { name: "dreaming", usage: "phren config dreaming [--project <name>] [get|set --key=value ...|unset key ...]", summary: "Configure memory reorganization" },
  { name: "llm", usage: "phren config llm [get|set model|endpoint|key]", summary: "Configure semantic deduplication and conflicts" },
  { name: "account-failover", usage: "phren config account-failover [on|off]", summary: "Continue a rate-limited worker on another account" },
  { name: "synonyms", usage: "phren config synonyms <list|add|remove> <project> [term] [synonyms]", summary: "Manage learned synonyms" },
  { name: "project-ownership", usage: "phren config project-ownership [mode]", summary: "Default ownership for new projects" },
  { name: "machines", usage: "phren config machines", summary: "Registered machines" },
  { name: "profiles", usage: "phren config profiles", summary: "Profiles and projects" },
  { name: "telemetry", usage: "phren config telemetry [on|off|reset]", summary: "Opt-in usage telemetry" },
  { name: "mcp-profile", usage: "phren config mcp-profile [lean|small|core|full|default] [--harness claude|codex|opencode] [--size small|standard|large]", summary: "Choose visible tools and automatic context by harness and model size" },
  { name: "clanker", usage: "phren config clanker [on|off]", summary: "Compact id/title/keyword rows from the hook and search/list tools; full text by id" },
  { name: "pull-interval", usage: "phren config pull-interval [seconds|off]", summary: "Periodic MCP remote checks (default: off; 0 disables)" },
];

const MAINTAIN_SUBCOMMANDS: Subcommand[] = [
  { name: "govern", usage: "phren maintain govern [project] [--dry-run]", summary: "Queue stale memories for review" },
  { name: "prune", usage: "phren maintain prune [project] [--dry-run]", summary: "Delete expired entries" },
  { name: "consolidate", usage: "phren maintain consolidate [project] [--dry-run]", summary: "Deduplicate findings" },
  { name: "summarize", usage: "phren maintain summarize [project] [--llm] [--force]", summary: "Write what each topic archive amounts to, and what phren knows per project" },
  { name: "review-truths", usage: "phren maintain review-truths [project] [--days <n>]", summary: "List old or temporary truths for review (default: 90 days)" },
  { name: "extract", usage: "phren maintain extract [project]", summary: "Mine git/GitHub signals" },
  { name: "gc", usage: "phren maintain gc [--dry-run]", summary: "Run git gc and prune old session files and logs; pruning also runs daily" },
];

const STORE_SUBCOMMANDS: Subcommand[] = [
  { name: "list", usage: "phren store list", summary: "List registered and accepted stores" },
  { name: "accept", usage: "phren store accept [path]", summary: "Accept a walk-up store on this computer" },
  { name: "forget", usage: "phren store forget <path>", summary: "Revoke acceptance on this computer" },
  { name: "identity", usage: "phren store identity [--create]", summary: "Read or explicitly register this store's portable identity" },
  { name: "add", usage: "phren store add <name> --remote <url>", summary: "Add a team store" },
  { name: "remove", usage: "phren store remove <name>", summary: "Remove a store (local only)" },
  { name: "sync", usage: "phren store sync", summary: "Pull and push all stores" },
  { name: "activity", usage: "phren store activity [--limit N]", summary: "Recent team findings" },
  { name: "subscribe", usage: "phren store subscribe <name> <project...>", summary: "Subscribe to projects in a store" },
  { name: "unsubscribe", usage: "phren store unsubscribe <name> <project...>", summary: "Unsubscribe from projects in a store" },
];

const TEAM_SUBCOMMANDS: Subcommand[] = [
  { name: "init", usage: "phren team init <name> [--remote <url>]", summary: "Create a new team store" },
  { name: "join", usage: "phren team join <git-url> [--name <name>]", summary: "Join an existing team store" },
  { name: "add-project", usage: "phren team add-project <store> <project>", summary: "Add a project to a team store" },
  { name: "list", usage: "phren team list", summary: "List team stores" },
];

// ── Registry ─────────────────────────────────────────────────────────────────

export const REGISTRY: Command[] = [
  { name: "browser", topic: "setup", usage: "phren browser <env|ask|host|install|do|task|tasks|check>", summary: "Watch a browser, ask the owner for help, or run the Hook's own browser", standalone: true,
    subcommands: [
      { name: "env", usage: "phren browser env [--session <name>] [--json | --fish]", summary: 'Start Playwright after eval "$(phren browser env)"; see Bun preload guidance in output' },
      { name: "ask", usage: 'phren browser ask "<reason>" [--browser <id>] [--timeout <s>]', summary: "Wait for owner help (900 s default); Ctrl-C cancels" },
      { name: "host", usage: "phren browser host [status|start|stop] [--json]", summary: "The Hook's own browser profile (browser module)" },
      { name: "install", usage: "phren browser install", summary: "Install Playwright and Chromium beside the Hook" },
      { name: "task", usage: 'phren browser task "<task>" [--harness <h>]', summary: "Send an everyday task to a browser worker on this computer" },
      { name: "tasks", usage: "phren browser tasks [--json]", summary: "Recent browser tasks with their answers" },
      { name: "check", usage: 'phren browser check "<what to check>" --every <daily|weekly|interval|cron> [--at HH:MM]', summary: "Schedule a browser check that notifies only when something needs you" },
      { name: "do", usage: "phren browser do <op> [json-args]", summary: "One guarded browser action (open, read, click, type, fill, screenshot, download, tabs)" },
    ],
    run: async args => { const { runBrowser } = await import("./bridge/browser-env.js"); return runBrowser(args); } },
  {
    name: "unpair", topic: "setup", usage: "phren unpair [<number> | SHA256:<fingerprint> | --all | --notifications]",
    summary: "List the phones paired with this computer, or remove one, end its open connections and stop its notifications",
    run: async args => { const { runUnpair } = await import("./bridge/unpair.js"); return runUnpair(args); },
  },
  {
    name: "pair", topic: "setup", usage: "phren pair [--minutes <1-30>] [--port <n>] [--no-install] | phren pair --scope gitboy-read|gitboy-write|gitboy-ci --key <public-key-file|->",
    summary: "Connect your phone with a pairing QR code, or authorize a scoped key for gitboy (gitboy-read: project memory; gitboy-write: save findings, gitboy-ci: report CI failures)",
    run: async args => {
      const { runPair } = await import("./bridge/pair.js");
      const { VERSION } = await import("./package-metadata.js");
      return runPair(args, VERSION);
    },
  },
  {
    name: "bridge", topic: "setup", usage: "phren bridge <install|status|busy|doctor|update|rollback|uninstall|migrate-computers|remove-computer|enroll-computer|accounts|discover|link|fanouts archive|git-host|git-credential|speech-key set|speech-voice|speech-model|speech-region>",
    summary: "Install Phren Hook and enroll phone or computer connections",
    subcommands: [
      { name: "busy", usage: "phren bridge busy", summary: "Report interactive agent activity and pressure for a local CI runner" },
      { name: "migrate-computers", usage: "phren bridge migrate-computers", summary: "Import verified peers into the private synced store and use its registry" },
      { name: "remove-computer", usage: "phren bridge remove-computer <name>", summary: "Remove a computer from the synced registry by name or alias" },
      { name: "enroll-computer", usage: "phren bridge enroll-computer <name> [--accept <public-key-file>]", summary: "Print or accept a restricted computer dispatch key" },
      { name: "accounts", usage: "phren bridge accounts [add <slug> [--label <name>] | label <id> <label> | credit <id> [--amount <usd> [--expires <date>] [--label <name>] | --remove <credit>] | pool <id> <pool>|--clear | role <id> helpers|last-resort|off|--clear | allowed-pools [--project <name>] [<pool>... | --clear]]", summary: "List this computer's harnesses and Claude accounts, add a Claude account home, label one, enter an API credit for a Console login, or set account pools and roles" },
      { name: "discover", usage: "phren bridge discover", summary: "List computers you already reach over ssh that run Phren Hook and are not linked" },
      { name: "link", usage: "phren bridge link <ssh-host> [--name <name>] [--as <name>] [--back-address <address>] [--yes]", summary: "Link this computer and an ssh host both ways in one step, after confirming" },
      { name: "fanouts archive", usage: "phren bridge fanouts archive [--dry-run] [--parent <session-id>] [--older-than <minutes>]", summary: "Archive finished fan-out jobs older than 24 hours, or one parent chat's, or older than N minutes" },
      { name: "ci-origin", usage: "phren bridge ci-origin <reporter-id> <repo> --attempt <id> (--commit <sha> | --snapshot <id>) [--branch <name>]", summary: "Register the current agent conversation for one CI attempt" },
      { name: "git-host", usage: "phren bridge git-host [list | set <domain> gitlab|gitboy | remove <domain>]", summary: "Store, list or forget the GitLab or gitboy token the Hook uses for merge requests and pipelines (token from stdin, mode 600)" },
      { name: "speech-key set", usage: "phren bridge speech-key set", summary: "Store this computer's ElevenLabs key for spoken replies and dictation (read from stdin, mode 600)" },
      { name: "speech-voice", usage: "phren bridge speech-voice [show | set <voice-id> | clear]", summary: "Show or set the ElevenLabs voice talk mode speaks with; kept across install and update" },
      { name: "speech-model", usage: "phren bridge speech-model [show | set <model-id> | clear]", summary: "Show or set the ElevenLabs model talk mode speaks with (default eleven_v4_turbo); kept across install and update" },
      { name: "speech-region", usage: "phren bridge speech-region [show | us | global]", summary: "Show or set where talk mode reaches ElevenLabs: global (default) or the US-only endpoint; kept across install and update" },
    ],
    run: async args => {
      const { runBridge } = await import("./bridge/command.js");
      const { VERSION } = await import("./package-metadata.js");
      return runBridge(args, VERSION);
    },
  },
  {
    name: "dispatch", topic: "core", usage: "phren dispatch <computer|anywhere|local> <project> --prompt <brief> | --prompt-file <path|-> [--harness codex|claude|opencode|copilot] [--label <label>] [--issue <repo#N>] [--idempotency-key <key>] [--worktree [--branch <name>]] [--model <model>] [--effort <effort>] [--account <id>] [--permission-mode <mode>] [--keep-open] [--no-notify]",
    summary: "Dispatch a worker brief through Phren Hook. With --idempotency-key use local only",
    subcommands: [{ name: "status", usage: "phren dispatch status", summary: "List the 100 local dispatch receipts with the newest activity" },
      { name: "wait", usage: "phren dispatch wait <dispatch-id> [--timeout <seconds>] [--json] [--follow]", summary: "Follow one local dispatch to its end as NDJSON; exits 0 done, 1 failed or gone, 124 timeout" },
      { name: "stop", usage: "phren dispatch stop --session <session-id> | --dispatch <dispatch-id>", summary: "Stop a local session or dispatched process tree" },
      { name: "close", usage: "phren dispatch close <dispatch-id> | phren dispatch close --idempotency-key <key>", summary: "Cancel a running local dispatch by id or idempotency key: stop its agent and close its pane" },
      { name: "returns", usage: "phren dispatch returns [--watch [--json] [--consume]]", summary: "List unread worker returns (done, needs you, blocked, gone) and mark them read; --watch prints them as they land until Ctrl-C, leaving them unread unless --consume" },
      { name: "sessions", usage: "phren dispatch sessions", summary: "List live agent sessions on this and every enrolled computer" },
      { name: "usage", usage: "phren dispatch usage [--json]", summary: "Show agent usage on this and every enrolled computer, merged by account" },
      { name: "report", usage: "phren dispatch report --prs <JSON> [--issue <repo#N>]", summary: "Record this worker turn's PR evidence and link it on the issue" },
      { name: "close-self", usage: "phren dispatch close-self", summary: "Close the pane this agent runs in once its work is committed and reported (the sanctioned form of herdr pane close)" }],
    run: async args => (await import("./bridge/dispatch-command.js")).runDispatch(args),
  },
  {
    name: "sudo", topic: "core", standalone: true, usage: "phren sudo <command...>",
    summary: "Run sudo -A with Phren Hook's askpass: your phone shows the command and asks for the password, for `!` commands and agents with no terminal",
    run: async args => (await import("./bridge/sudo.js")).runSudo(args),
  },
  {
    name: "heavy", topic: "core", standalone: true,
    usage: "phren heavy [--anywhere] [--priority release|normal|low] [--slots N] [--pool NAME] [--label TEXT] [--timeout MINUTES] -- <command...> | phren heavy status [--fleet] [--json]",
    summary: "Run a heavy job (full test run, native build) once this computer has a slot: N at once, release work first, waiting while memory or load is over budget",
    run: async args => (await import("./heavy/command.js")).runHeavy(args),
  },
  {
    name: "reap", topic: "core", standalone: true, usage: "phren reap [--all] [--json]",
    summary: "List dev servers, build daemons, test watchers, wait loops and test database clones agents left running, with age, idle time, memory and the command that stops each; stops nothing itself",
    run: async args => (await import("./heavy/reap.js")).runReap(args),
  },
  {
    name: "secret-exec", topic: "core", standalone: true, usage: "phren secret-exec [--prompt <text>] [--plist <key> [--field K=V]...] -- <command...>",
    summary: "Run a command with a secret typed on your phone on its stdin (a line, or a plist field); the phone shows the exact command and the secret never reaches the agent",
    run: async args => (await import("./bridge/secret.js")).runSecretExec(args),
  },
  {
    name: "computers", topic: "core", standalone: true,
    usage: "phren computers [<name>] [--resources] [--pick [mac|linux|any]] [--exclude a,b] [--local] [--json] | phren computers mcp",
    summary: "Each computer's load, memory, disk, battery and heavy jobs from Phren Hook, without Phren memory; `mcp` serves them read-only to agents",
    subcommands: [{ name: "mcp", usage: "phren computers mcp", summary: "Stdio MCP server: list_computers, get_resources, pick_computer, get_usage (read-only, no memory)" }],
    run: async args => (await import("./computers/command.js")).runComputers(args),
  },
  {
    name: "usage", topic: "core", standalone: true,
    usage: "phren usage [--per-computer] [--computer <name>] [--local] [--json]",
    summary: "Agent usage per harness (limits, resets, spend) across computers from Phren Hook, without Phren memory",
    run: async args => (await import("./computers/command.js")).runUsage(args),
  },
  {
    name: "housekeeping", topic: "core", standalone: true,
    usage: "phren housekeeping [--dry-run] [--local] [--json] | --scan | --apply <action ids>",
    summary: "The Hook's housekeeping report and inventory (worktrees, space, panes) for this and every linked computer; --apply removes or closes what you name, after a safety re-check",
    run: async args => (await import("./bridge/housekeeping/command.js")).runHousekeeping(args),
  },
  {
    name: "model-server", topic: "core", standalone: true,
    usage: "phren model-server [status] | set <url> [--computer <name>] | key | off",
    summary: "Use a model from your own server (llama-server, Ollama, LM Studio, vLLM) on every linked computer: one address on the private network, an optional key per computer",
    run: async args => (await import("./bridge/model-server-command.js")).runModelServer(args),
  },
  {
    name: "studio", topic: "core", standalone: true, usage: "phren studio",
    summary: "Check this computer's studio.json: the programs the phone may start here, such as one that makes videos (docs/studio.md)",
    run: async args => (await import("./bridge/studio-command.js")).runStudio(args),
  },
  {
    name: "screen", topic: "core", standalone: true,
    usage: "phren screen on [--control] [--phone <mark>[=<name>]]... | off | status",
    summary: "Let your paired phone view this computer's whole screen, with --control also use its mouse and keyboard (off by default). Switching it on asks for the password at the computer",
    run: async args => (await import("./bridge/screen-command.js")).runScreen(args),
  },
  {
    name: "mac-windows", topic: "core", standalone: true,
    usage: "phren mac-windows on|off|status",
    summary: "Turn phone control of this Mac's windows on or off (off by default) and show the Screen Recording and Accessibility grants it needs",
    run: async args => (await import("./bridge/mac-windows-command.js")).runMacWindows(args),
  },
  {
    name: "owner-inbox", topic: "core", usage: "phren owner-inbox [list [--all] [--actions] [--computer <name>] | add <title> [--computer <name>] [--project <slug>] [--id <uuid>] [--command <text>] [--pr <url>] [--issue domain/owner/name#N] [--key <key>] [--blocks] [--recommend <sentence>] [--action reply|open|run --label <button>] [--reply <answer>] [--session <id>] [--url <https url>] [--folder <path>] [--confirm] | resolve <id> [--computer <name>] [--resolution <text>] [--if-updated-at <timestamp>]]",
    summary: "List, add and resolve what waits on the owner",
    run: async args => (await import("./bridge/dispatch-command.js")).runOwnerInbox(args),
  },
  {
    name: "hand-off", topic: "core", usage: "phren hand-off <computer|local> --session <id> --text <prompt> [--mode queue|now] [--replace-queued] [--account <id>]",
    summary: "Send work to an existing agent session through Phren Hook",
    run: async args => (await import("./bridge/dispatch-command.js")).runHandOff(args),
  },
  {
    name: "move", topic: "core", usage: "phren move <session-or-pane> --to <claude|codex|opencode|copilot> [--model <model>] [--effort <effort>] [--account <id> [--resume]] [--computer <name>] [--no-wait]",
    summary: "Move a live agent session to another harness: it writes a hand-off and exits, and the new agent continues in its pane; --resume switches a Claude chat to another account with no hand-off",
    run: async args => (await import("./bridge/dispatch-command.js")).runMove(args),
  },
  {
    name: "canary", topic: "core", usage: "phren canary [--daily on|off]",
    summary: "Exercise launch, schedules, transcripts and peers through Phren Hook; saves canary.json",
    run: async args => (await import("./bridge/canary.js")).runCanaryCommand(args),
  },
  {
    name: "conductor", topic: "core", usage: "phren conductor <subcommand>",
    summary: "Make or stop this computer's conductor, list linked computer sets, and manage standing grants",
    subcommands: [
      { name: "integrator", usage: "phren conductor integrator [--session <id> [--computer <name>] | --clear]", summary: "Configure the session that receives structured PR-ready reports" },
      { name: "status", usage: "phren conductor status", summary: "This computer's conductor and the set name it holds" },
      { name: "make", usage: "phren conductor make [--pane <id>] [--mux herdr:<name>|tmux:<name>]", summary: "Make the agent in this pane (or --pane) this computer's conductor" },
      { name: "stop", usage: "phren conductor stop [--pane <id>]", summary: "End this computer's conductor role; the agent keeps running" },
      { name: "sets", usage: "phren conductor sets [--json] | phren conductor sets name <name>|--clear", summary: "List linked computer sets with reachability and conductors, or name this computer's set" },
      { name: "grants", usage: "phren conductor grants [list|add|remove]", summary: "List, add, or remove conductor grants" },
    ],
    run: async args => (await import("./bridge/dispatch-command.js")).runConductor(args),
  },
  {
    name: "authority", topic: "core", usage: "phren authority [list | show <project> | set <project> ... | clear <project> | confirm <project> <actions>]",
    summary: "Read the owner's release authority policy; the owner changes it or confirms an ask-first release",
    subcommands: [
      { name: "list", usage: "phren authority list", summary: "Every project the policy names, and confirmations waiting to be used" },
      { name: "show", usage: "phren authority show <project>", summary: "One project's go and ask-first actions, ceiling, and the line to quote in a brief" },
      { name: "set", usage: "phren authority set <project> [--default go|ask] [--go <actions>] [--ask <actions>] [--max-permission-mode <mode>|none] [--note <text>]", summary: "Change a project's entry (owner, interactive terminal)" },
      { name: "clear", usage: "phren authority clear <project>", summary: "Remove a project's entry (owner, interactive terminal)" },
      { name: "confirm", usage: "phren authority confirm <project> <actions> [--minutes <n>]", summary: "Let one agent dispatch do ask-first release actions (owner, interactive terminal)" },
    ],
    run: async args => (await import("./bridge/authority-command.js")).runAuthority(args),
  },
  // Setup (featured: init, quickstart)
  {
    name: "init",
    topic: "setup",
    usage: "phren init [--advanced] [--preset managed|assisted|manual] [--mode shared|project-local] [--machine <n>] [--profile <n>] [--dry-run] [-y]",
    cheatUsage: "phren init",
    summary: "Set up phren",
    featured: true,
    run: native("runInitCommand"),
  },
  {
    name: "quickstart",
    topic: "setup",
    usage: "phren quickstart",
    summary: "Quick setup: init + project scaffold",
    featured: true,
    run: async () => {
      const { handleQuickstart } = await import("./cli/ops.js");
      await handleQuickstart();
    },
  },

  // Projects (featured: add)
  {
    name: "add",
    topic: "projects",
    usage: "phren add [path] [--ownership <mode>]",
    summary: "Register a project",
    featured: true,
    run: native("runAddCommand"),
  },
  {
    name: "projects",
    topic: "projects",
    usage: "phren projects <subcommand>",
    summary: "Manage tracked projects",
    subcommands: PROJECTS_SUBCOMMANDS,
    run: async (args, ctx) => {
      const { handleProjectsNamespace } = await import("./cli/namespaces.js");
      await handleProjectsNamespace(args, ctx.profile());
    },
  },
  {
    name: "import",
    topic: "projects",
    usage: "phren import vault <dir> --project <name> [--dry-run] [--prune]",
    summary: "Import Obsidian notes as project reference docs",
    run: async (args, ctx) => {
      const { runImportCommand } = await import("./cli-handlers.js");
      return runImportCommand(args, ctx);
    },
  },
  {
    name: "schedule",
    topic: "projects",
    usage: "phren schedule <subcommand>",
    summary: "Manage scheduled prompts",
    subcommands: SCHEDULE_SUBCOMMANDS,
    run: async (args, ctx) => {
      const { handleScheduleCommand } = await import("./cli/schedules.js");
      return handleScheduleCommand(args, ctx.phrenPath());
    },
  },

  // Core (featured: search, status, doctor, web-ui, issue, graph, shell)
  {
    name: "search",
    topic: "core",
    usage: "phren search <query> [--project <name>] [--type <type>] [--limit <n>] [--all] | phren search --history | phren search --from-history <n>",
    cheatUsage: "phren search <query>",
    summary: "Search what phren knows",
    featured: true,
    run: async (args, ctx) => {
      const { parseSearchArgs } = await import("./cli/search.js");
      const { handleSearch } = await import("./cli/actions.js");
      const opts = parseSearchArgs(ctx.phrenPath(), args);
      if (!opts) return;
      await handleSearch(opts, ctx.profile());
    },
  },
  {
    name: "status",
    topic: "core",
    usage: "phren status",
    summary: "Health check",
    featured: true,
    run: native("runStatusCommand"),
  },
  {
    name: "doctor",
    topic: "core",
    usage: "phren doctor [--fix] [--check-data] [--agents] [--parity]",
    cheatUsage: "phren doctor [--fix]",
    summary: "Diagnose and repair",
    featured: true,
    run: async (args) => {
      const { handleDoctor } = await import("./cli/actions.js");
      await handleDoctor(args);
    },
  },
  {
    name: "web-ui",
    topic: "core",
    usage: "phren web-ui [--port <n>] [--no-open]",
    summary: "Open the knowledge graph",
    featured: true,
    run: async (args) => {
      const { handleMemoryUi } = await import("./cli/actions.js");
      await handleMemoryUi(args);
    },
  },
  {
    name: "graph",
    topic: "core",
    usage: "phren graph [--project <name>] [--limit <n>]",
    cheatUsage: "phren graph",
    summary: "Fragment knowledge graph",
    subcommands: [
      { name: "link", usage: "phren graph link <project> <finding> <fragment>", summary: "Link a finding to a fragment" },
    ],
    featured: true,
    run: async (args) => {
      const { handleGraphNamespace } = await import("./cli/graph.js");
      await handleGraphNamespace(args);
    },
  },
  {
    name: "export",
    topic: "core",
    usage: "phren export vault <dir> [[--project <name>]... [--dry-run] | --force-unlock]",
    cheatUsage: "phren export vault <dir>",
    summary: "Export findings and fragment links to an Obsidian vault",
    featured: true,
    run: async (args, ctx) => (await import("./cli-handlers.js")).runExportCommand(args, ctx.phrenPath),
  },
  {
    name: "code",
    topic: "core",
    usage: "phren code <index|status|search|outline|refs|def|usage> [project]",
    summary: "Index a project's code and look up its functions, types and where they are used",
    subcommands: [
      { name: "index", usage: "phren code index <project> [--full] [--repo <path>]", summary: "Build or refresh the code index" },
      { name: "status", usage: "phren code status <project> [--top <n>]", summary: "Show index counts, languages and the most used functions and types" },
      { name: "search", usage: "phren code search <project> <query> [--kind k] [--limit n]", summary: "Find functions, types and variables by name" },
      { name: "outline", usage: "phren code outline <project> <path>", summary: "A file's functions, types and variables in source order, nested" },
      { name: "refs", usage: "phren code refs <project> <name>", summary: "Where a function, type or variable is used, grouped by file" },
      { name: "def", usage: "phren code def <project> <name>", summary: "Where it is defined: doc, snippet and last change" },
      { name: "usage", usage: "phren code usage <project> [--top n]", summary: "Most and least used functions and types" },
    ],
    run: async (args, ctx) => (await (await import("./modules/code-package.js")).requireCodePackage(ctx.phrenPath())).runCodeCommand(args, ctx),
  },
  {
    name: "agent",
    topic: "core",
    usage: "phren agent [options] [task]",
    summary: "Run phren's coding agent (needs @phren/agent); phren agent --help lists its options",
    run: async (args) => (await import("./modules/agent-package.js")).runAgentCommand(args),
  },
  {
    name: "shell",
    topic: "core",
    usage: "phren shell [--view <view>] [--project <name>] [--here]",
    summary: "Interactive memory shell",
    featured: true,
    run: async (args, ctx) => {
      const { handleShell } = await import("./cli/actions.js");
      await handleShell(args, ctx.profile());
    },
  },

  // Other core commands
  {
    name: "add-finding",
    topic: "core",
    usage: 'phren add-finding <project> "<insight>"',
    summary: "Tell phren what you learned",
    run: async (args) => {
      const { handleAddFinding } = await import("./cli/actions.js");
      await handleAddFinding(args[0], args.slice(1).join(" "));
    },
  },
  {
    name: "pin",
    topic: "core",
    usage: 'phren pin <project> "<truth>"',
    summary: "Pin an explicitly requested standing rule",
    run: async (args) => {
      const { handlePinCanonical } = await import("./cli/actions.js");
      await handlePinCanonical(args[0], args.slice(1).join(" "));
    },
  },
  {
    name: "unpin",
    topic: "core",
    usage: 'phren unpin <project> "<exact truth>"',
    summary: "Remove an exact pinned truth",
    run: async (args) => {
      const { handleUnpinCanonical } = await import("./cli/actions.js");
      await handleUnpinCanonical(args[0], args.slice(1).join(" "));
    },
  },
  {
    name: "review",
    topic: "core",
    usage: "phren review [project]",
    summary: "Show review queue",
    subcommands: [
      { name: "approve", usage: "phren review approve <project> <text>", summary: "Approve a queued item" },
      { name: "reject", usage: "phren review reject <project> <text>", summary: "Reject a queued item" },
    ],
    run: async (args) => {
      const { handleReviewNamespace } = await import("./cli/namespaces.js");
      await handleReviewNamespace(args);
    },
  },
  {
    name: "session-context",
    topic: "core",
    usage: "phren session-context",
    summary: "Current session state",
    run: async () => {
      const { handleSessionContext } = await import("./cli/actions.js");
      await handleSessionContext();
    },
  },
  {
    name: "sessions",
    topic: "core",
    usage: "phren sessions [session-id]",
    summary: "List recent sessions",
    run: async (args) => {
      const { handleSessionsView } = await import("./cli/ops.js");
      await handleSessionsView(args);
    },
  },
  {
    name: "issue",
    topic: "core",
    usage: "phren issue <list|show|new|edit|claim|comment|close> [options]",
    cheatUsage: "phren issue list --project <p>",
    summary: "Read and update GitHub and gitboy issues",
    subcommands: ISSUE_SUBCOMMANDS,
    run: (args, ctx) => import("./cli/issues.js").then(mod => mod.handleIssueCommand(args, ctx.phrenPath(), ctx.profile())),
  },
  {
    name: "finding",
    topic: "core",
    usage: "phren finding <subcommand>",
    summary: "Manage findings",
    subcommands: [
      { name: "list", usage: "phren finding list <project>", summary: "List findings" },
      { name: "add", usage: "phren finding add <project> <text>", summary: "Add a finding" },
      { name: "remove", usage: "phren finding remove <project> <text>", summary: "Remove a finding" },
      { name: "supersede", usage: "phren finding supersede <project> <text> --by <replacement>", summary: "Replace outdated guidance" },
      { name: "retract", usage: "phren finding retract <project> <text> --reason <reason>", summary: "Retract a finding" },
      { name: "contradictions", usage: "phren finding contradictions [project]", summary: "List contradictions" },
      { name: "resolve", usage: "phren finding resolve <project> <a> <b> <keep_a|keep_b|keep_both|retract_both>", summary: "Resolve a contradiction" },
    ],
    run: async (args) => {
      const { handleFindingNamespace } = await import("./cli/namespaces.js");
      await handleFindingNamespace(args);
    },
  },
  {
    name: "note",
    aliases: ["notes"],
    topic: "core",
    usage: "phren note <add|list|edit|remove|promote>",
    summary: "Manage lightweight daily notes",
    subcommands: [
      { name: "add", usage: 'phren note add <project> "<text>" [--date YYYY-MM-DD]', summary: "Add a daily note" },
      { name: "list", usage: "phren note list <project> [--date YYYY-MM-DD]", summary: "List notes" },
      { name: "edit", usage: 'phren note edit <project> <nid> "<text>"', summary: "Edit a note" },
      { name: "remove", usage: "phren note remove <project> <nid>", summary: "Remove a note" },
      { name: "promote", usage: "phren note promote <project> <nid> [--type <type>]", summary: "Promote a note to a finding" },
    ],
    featured: true,
    run: async (args, ctx) => {
      const { handleNoteNamespace } = await import("./cli/namespaces.js");
      await handleNoteNamespace(args, ctx.profile());
    },
  },
  {
    name: "search-fragments",
    topic: "core",
    usage: "phren search-fragments <query>",
    summary: "Search the named-fragment graph",
    run: async (args, ctx) => {
      const { handleFragmentSearch } = await import("./cli/actions.js");
      await handleFragmentSearch(args, ctx.profile());
    },
  },
  {
    name: "related-docs",
    topic: "core",
    usage: "phren related-docs <entity>",
    summary: "Find docs that share fragments with an entity",
    run: async (args, ctx) => {
      const { handleRelatedDocs } = await import("./cli/actions.js");
      await handleRelatedDocs(args, ctx.profile());
    },
  },
  {
    name: "truths",
    topic: "core",
    usage: "phren truths [project]",
    summary: "Show pinned truths for a project",
    run: async (args) => {
      const { handleTruths } = await import("./cli/actions.js");
      await handleTruths(args[0]);
    },
  },
  {
    name: "promote",
    topic: "core",
    usage: "phren promote <project> <finding> --to <store>",
    summary: "Copy a finding from personal to a team store",
    run: async (args) => {
      const { handlePromoteNamespace } = await import("./cli/namespaces.js");
      await handlePromoteNamespace(args);
    },
  },

  // Skills
  {
    name: "skills",
    topic: "skills",
    usage: "phren skills <subcommand>",
    summary: "Manage skills",
    subcommands: SKILLS_SUBCOMMANDS,
    run: async (args, ctx) => {
      const { handleSkillsNamespace } = await import("./cli/namespaces.js");
      await handleSkillsNamespace(args, ctx.profile());
    },
  },
  {
    name: "detect-skills",
    topic: "skills",
    usage: "phren detect-skills [--import]",
    summary: "Find untracked skills in ~/.claude/skills/",
    run: async (args, ctx) => {
      const { handleDetectSkills } = await import("./cli/namespaces.js");
      await handleDetectSkills(args, ctx.profile());
    },
  },

  // Hooks (namespace shares name with topic - distinct concept)
  {
    name: "hooks",
    topic: "hooks",
    usage: "phren hooks <subcommand>",
    summary: "Manage lifecycle hooks",
    subcommands: HOOKS_SUBCOMMANDS,
    run: async (args) => {
      const { handleHooksNamespace } = await import("./cli/namespaces.js");
      await handleHooksNamespace(args);
    },
  },

  // Config
  {
    name: "fanout",
    topic: "config",
    usage: "phren fanout run [--anywhere]|usage|resume|review|list|archive [--priority release|normal|low] [--wait MINUTES]",
    summary: "Launch and manage usage-aware agent workers",
    run: async (args, ctx) => (await import("./fanout/command.js")).runFanout(args, ctx),
  },
  {
    name: "modules",
    topic: "config",
    usage: "phren modules <list|enable|disable> [name] [--profile <name>]",
    summary: "List or configure enabled modules",
    subcommands: [
      { name: "list", usage: "phren modules list [--profile <name>]", summary: "Show effective enablement and source" },
      { name: "enable", usage: "phren modules enable <name> [--profile <name>]", summary: "Enable a module" },
      { name: "disable", usage: "phren modules disable <name> [--profile <name>]", summary: "Disable a module, preserving its data" },
    ],
    run: async (args, ctx) => (await import("./modules/command.js")).runModules(args, ctx),
  },
  {
    name: "config",
    topic: "config",
    usage: "phren config <subcommand>",
    summary: "View and update configuration",
    subcommands: CONFIG_SUBCOMMANDS,
    run: async (args) => {
      const { handleConfig } = await import("./cli/config.js");
      await handleConfig(args);
    },
  },

  // Maintain
  {
    name: "maintain",
    topic: "maintain",
    usage: "phren maintain <subcommand>",
    summary: "Memory maintenance operations",
    subcommands: MAINTAIN_SUBCOMMANDS,
    run: async (args) => {
      const { handleMaintain } = await import("./cli/govern.js");
      await handleMaintain(args);
    },
  },
  {
    name: "dream",
    topic: "maintain",
    usage: "phren dream <subcommand>",
    summary: "Reorganize a project's memory offline (dreaming)",
    subcommands: DREAM_SUBCOMMANDS,
    run: async (args, ctx) => {
      const { handleDreamCommand } = await import("./cli/dream.js");
      await handleDreamCommand(args, ctx.phrenPath(), ctx.profile());
    },
  },
  {
    name: "consolidation-status",
    topic: "maintain",
    usage: "phren consolidation-status",
    summary: "Report findings consolidation health",
    run: async (args) => {
      const { handleConsolidationStatus } = await import("./cli/actions.js");
      await handleConsolidationStatus(args);
    },
  },
  {
    name: "quality-feedback",
    topic: "maintain",
    usage: "phren quality-feedback",
    summary: "Inspect injected-memory feedback",
    run: async (args) => {
      const { handleQualityFeedback } = await import("./cli/actions.js");
      await handleQualityFeedback(args);
    },
  },

  // Setup (the rest)
  {
    name: "mcp-mode",
    topic: "setup",
    usage: "phren mcp-mode [on|off|status]",
    summary: "Toggle MCP integration",
    run: native("runMcpModeCommand"),
  },
  {
    name: "hooks-mode",
    topic: "setup",
    usage: "phren hooks-mode [on|off|status]",
    summary: "Toggle hook execution",
    run: native("runHooksModeCommand"),
  },
  {
    name: "preset",
    topic: "setup",
    usage: "phren preset [status|managed|assisted|manual] [-y]",
    summary: "Set the management preset (how much phren wires up)",
    run: native("runPresetCommand"),
  },
  {
    name: "snippet",
    topic: "setup",
    usage: "phren snippet",
    summary: "Print the self-wiring snippet for assisted/manual presets",
    run: native("runSnippetCommand"),
  },
  {
    name: "verify",
    topic: "setup",
    usage: "phren verify",
    summary: "Check init completed OK",
    run: native("runVerifyCommand"),
  },
  {
    name: "uninstall",
    topic: "setup",
    usage: "phren uninstall [--yes]",
    summary: "Remove phren config and hooks",
    run: native("runUninstallCommand"),
  },
  {
    name: "update",
    topic: "setup",
    usage: "phren update [--refresh-starter]",
    summary: "Update to latest version",
    run: async (args) => {
      const { handleUpdate } = await import("./cli/actions.js");
      await handleUpdate(args);
    },
  },
  {
    name: "profile",
    topic: "setup",
    usage: "phren profile <subcommand>",
    summary: "Manage machine-to-profile mappings",
    subcommands: [
      { name: "list", usage: "phren profile list", summary: "Show profiles and the current selection" },
      { name: "switch", usage: "phren profile switch <name>", summary: "Map this machine to a profile" },
    ],
    run: async (args) => {
      const { handleProfileNamespace } = await import("./cli/namespaces.js");
      await handleProfileNamespace(args);
    },
  },

  // Stores
  {
    name: "store",
    topic: "stores",
    usage: "phren store <subcommand>",
    summary: "Manage knowledge stores",
    subcommands: STORE_SUBCOMMANDS,
    run: async (args) => {
      const { handleStoreNamespace } = await import("./cli/namespaces.js");
      await handleStoreNamespace(args);
    },
  },

  // Team
  {
    name: "team",
    topic: "team",
    usage: "phren team <subcommand>",
    summary: "Manage team stores",
    subcommands: TEAM_SUBCOMMANDS,
    run: async (args) => {
      const { handleTeamNamespace } = await import("./cli/team.js");
      await handleTeamNamespace(args);
    },
  },

  // Hidden - internal hooks (called by Claude/Cursor/etc., not by humans)
  // Each loads its own handler file, not cli/hooks-session.js: that one re-exports every session handler, and a
  // tool-call hook would load the fan-out launcher and the Hook's transcript readers it never runs.
  {
    name: "hook-prompt",
    topic: "core",
    usage: "phren hook-prompt",
    summary: "Internal: UserPromptSubmit hook",
    hidden: true,
    run: async () => {
      const { handleHookPrompt } = await import("./cli/hooks.js");
      await handleHookPrompt();
    },
  },
  {
    name: "hook-session-start",
    topic: "core",
    usage: "phren hook-session-start",
    summary: "Internal: SessionStart hook",
    hidden: true,
    run: async () => {
      const { handleHookSessionStart } = await import("./cli/session-start.js");
      await handleHookSessionStart();
    },
  },
  {
    name: "hook-stop",
    topic: "core",
    usage: "phren hook-stop",
    summary: "Internal: Stop hook",
    hidden: true,
    run: async () => {
      const { handleHookStop } = await import("./cli/session-stop.js");
      await handleHookStop();
    },
  },
  {
    name: "hook-context",
    topic: "core",
    usage: "phren hook-context",
    summary: "Internal: context-injection hook",
    hidden: true,
    run: async () => {
      const { handleHookContext } = await import("./cli/session-tool-hook.js");
      await handleHookContext();
    },
  },
  {
    name: "hook-tool",
    topic: "core",
    usage: "phren hook-tool",
    summary: "Internal: PostToolUse hook",
    hidden: true,
    run: async () => {
      const { handleHookTool } = await import("./cli/session-tool-hook.js");
      await handleHookTool();
    },
  },
  {
    name: "background-sync",
    topic: "core",
    usage: "phren background-sync",
    summary: "Internal: background git sync",
    hidden: true,
    run: async () => {
      const { handleBackgroundSync } = await import("./cli/session-stop.js");
      await handleBackgroundSync();
    },
  },
  {
    name: "background-maintenance",
    topic: "core",
    usage: "phren background-maintenance",
    summary: "Internal: scheduled maintenance",
    hidden: true,
    run: async (args) => {
      const { handleBackgroundMaintenance } = await import("./cli/govern.js");
      await handleBackgroundMaintenance(args[0]);
    },
  },
  {
    name: "background-reindex",
    topic: "core",
    usage: "phren background-reindex",
    summary: "Internal: rebuild the FTS index off the hook path",
    hidden: true,
    run: async (_args, ctx) => {
      const { buildIndex } = await import("./shared/index.js");
      await buildIndex(ctx.phrenPath(), ctx.profile());
    },
  },
  {
    name: "debug-injection",
    topic: "core",
    usage: "phren debug-injection",
    summary: "Internal: dump injection rationale",
    hidden: true,
    run: async (args, ctx) => {
      const { handleDebugInjection } = await import("./cli/ops.js");
      await handleDebugInjection(args, ctx.profile());
    },
  },
  {
    name: "inspect-index",
    topic: "core",
    usage: "phren inspect-index",
    summary: "Internal: dump index contents",
    hidden: true,
    run: async (args, ctx) => {
      const { handleInspectIndex } = await import("./cli/ops.js");
      await handleInspectIndex(args, ctx.profile());
    },
  },

  // Hidden - undocumented aliases of namespaced commands (kept for back-compat;
  // user-facing form lives under config / maintain / skills).
  {
    name: "skill-list",
    topic: "skills",
    usage: "phren skill-list",
    summary: "Alias of `phren skills list`",
    hidden: true,
    run: async (_args, ctx) => {
      const { handleSkillList } = await import("./cli/namespaces.js");
      await handleSkillList(ctx.profile());
    },
  },
  {
    name: "policy",
    topic: "config",
    usage: "phren policy [get|set ...]",
    summary: "Alias of `phren config policy`",
    hidden: true,
    run: async (args) => {
      const { handleRetentionPolicy } = await import("./cli/config.js");
      await handleRetentionPolicy(args);
    },
  },
  {
    name: "workflow",
    topic: "config",
    usage: "phren workflow [get|set ...]",
    summary: "Alias of `phren config workflow`",
    hidden: true,
    run: async (args) => {
      const { handleWorkflowPolicy } = await import("./cli/config.js");
      await handleWorkflowPolicy(args);
    },
  },
  {
    name: "index-policy",
    topic: "config",
    usage: "phren index-policy [...]",
    summary: "Alias of `phren config index`",
    hidden: true,
    run: async (args) => {
      const { handleIndexPolicy } = await import("./cli/config.js");
      await handleIndexPolicy(args);
    },
  },
  {
    name: "extract-memories",
    topic: "maintain",
    usage: "phren extract-memories [project]",
    summary: "Alias of `phren maintain extract`",
    hidden: true,
    run: async (args) => {
      const { handleExtractMemories } = await import("./cli/extract.js");
      await handleExtractMemories(args[0]);
    },
  },
  {
    name: "govern-memories",
    topic: "maintain",
    usage: "phren govern-memories [project]",
    summary: "Alias of `phren maintain govern`",
    hidden: true,
    run: async (args) => {
      const { handleGovernMemories } = await import("./cli/govern.js");
      await handleGovernMemories(args[0]);
    },
  },
  {
    name: "prune-memories",
    topic: "maintain",
    usage: "phren prune-memories [project]",
    summary: "Alias of `phren maintain prune`",
    hidden: true,
    run: async (args) => {
      const { handlePruneMemories } = await import("./cli/govern.js");
      await handlePruneMemories(args);
    },
  },
  {
    name: "consolidate-memories",
    topic: "maintain",
    usage: "phren consolidate-memories [project]",
    summary: "Alias of `phren maintain consolidate`",
    hidden: true,
    run: async (args) => {
      const { handleConsolidateMemories } = await import("./cli/govern.js");
      await handleConsolidateMemories(args);
    },
  },

  // Hidden - `phren link` was removed; this prints a removal notice.
  {
    name: "link",
    topic: "setup",
    usage: "phren link",
    summary: "Reconcile the existing installation",
    hidden: true,
    run: native("runLinkRemovedNotice"),
  },
];

// ── Lookup ───────────────────────────────────────────────────────────────────

export function lookupCommand(name: string, snapshot?: ModuleSnapshot): Command | undefined {
  for (const cmd of commandsForModules(snapshot)) {
    if (cmd.name === name) return cmd;
    if (cmd.aliases?.includes(name)) return cmd;
  }
  return undefined;
}

/**
 * The command a mistyped name most likely meant (`serch` -> `search`), among
 * every visible command and alias; nothing when none is close. Short names
 * allow one edit, longer ones two, so a stray word is not answered with noise.
 */
export function suggestCommand(name: string): string | undefined {
  const owner = new Map<string, string>();
  for (const cmd of REGISTRY) {
    if (cmd.hidden) continue;
    for (const candidate of [cmd.name, ...(cmd.aliases ?? [])]) if (!owner.has(candidate)) owner.set(candidate, cmd.name);
  }
  const closest = closestName(name, [...owner.keys()]);
  return closest ? owner.get(closest) : undefined;
}

/** Topic IDs available to `phren help <topic>`, including doc topics and `all`. */
export function helpTopicNames(): string[] {
  return [...TOPIC_ORDER, ...Object.keys(DOC_TOPICS), "all"];
}

/** Topic IDs that are command groups (excludes doc topics and `all`). */
export function commandTopics(): readonly Topic[] {
  return TOPIC_ORDER;
}

export function disabledCommand(command: string, snapshot: ModuleSnapshot): string | undefined {
  const owner = commandOwner(command);
  return owner && !snapshot.has(owner.name) ? disabledHint(owner.name) : undefined;
}

export function commandsForModules(snapshot?: ModuleSnapshot): Command[] {
  if (!snapshot) return REGISTRY;
  return REGISTRY.filter(command => !disabledCommand(command.name, snapshot)).map(command => ({
    ...command,
    usage: command.usage.replace(/<([^<>]*\|[^<>]*)>/g, (_match, choices: string) =>
      `<${choices.split("|").filter(choice => !disabledCommand(`${command.name} ${choice}`, snapshot)).join("|")}>`),
    aliases: command.aliases?.filter(alias => !disabledCommand(alias, snapshot)),
    subcommands: command.subcommands?.filter(sub => !disabledCommand(`${command.name} ${sub.name}`, snapshot)),
    run: async (args, ctx) => {
      const unavailable = disabledCommand([command.name, ...args].join(" "), snapshot);
      if (unavailable) { console.error(unavailable); return 1; }
      return command.run(args, ctx);
    },
  }));
}
