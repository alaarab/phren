# Environment Variables Reference

All environment variables are optional. phren uses sensible defaults when they are not set.

## Management presets

How much of your machine phren wires up is controlled by a **management preset**
(`managed` | `assisted` | `manual`), set with `phren init --preset <name>` and
switchable anytime with `phren preset <name>`. The preset lives in
`install-preferences.json` (absent → `managed`). `managed` is the default and
symlinks into `~/.claude`, installs wrappers, and self-heals every session;
`assisted` keeps hooks + MCP but writes nothing outside the store; `manual` is an
MCP server only. See [footprint.md](footprint.md) for a full path-by-path table
and precedence rules. `phren status` shows the active preset and what it touches.

## Housekeeping

Set `PHREN_HOUSEKEEPING_AUTOCLEAN=off` in the Hook's environment to disable automatic cache cleanup. By default, the Hook checks allow-listed caches daily and when free disk space drops below 20 GiB. See [Housekeeping](housekeeping.md#automatic-cache-cleanup).

## Periodic Git checks

| Variable | Values | Default | Effect |
|----------|--------|---------|--------|
| `PHREN_PULL_INTERVAL_SECONDS` | Whole seconds from `30` to `86400`; `0` or `off` disables | `0` (off) | Overrides `phren config pull-interval` for periodic checks by running MCP servers. |

Periodic checks are off by default. Use `phren config pull-interval 600` for ten minutes, `phren config pull-interval 60` for one minute, or `phren config pull-interval off`. With no value, the command shows the effective setting and its source. The preference lives in this machine's `.runtime/install-preferences.json`; running servers reload it automatically. An environment override takes precedence and requires restarting the server when changed.

Local MCP discovery updates independently of this setting. During tool calls,
a metadata check runs at most once per second; changed local files or profile
membership refresh the process's index without a remote pull or Git commit.
Unchanged checks do not glob, read document contents, or reload the database.

The first remote check runs after the configured interval. MCP clients sharing a store coordinate one check per interval using local locks and `.runtime/pull-poll.json`. A check reads the upstream's advertised commit with `git ls-remote`; only changed refs trigger a fetch. Updates require a clean worktree and fast-forward history. Dirty stores, diverged histories, and in-progress Git operations are left for the existing sync/recovery flows, with the reason recorded in runtime sync status. Failed network checks back off exponentially, capped at 30 minutes or the configured interval if longer.

Store credential failures have a shared one-hour retry interval. The next eligible `git ls-remote` checks whether regular sync can resume. A block that lasts an hour appears in the Hook's machine health and owner Inbox.

The Phren Hook reconciles stores on its own schedule, diverged history included; see [Store sync](phren-hook.md#store-sync).

| Variable | Values | Default | Effect |
|----------|--------|---------|--------|
| `PHREN_STORE_SYNC_SECONDS` | Whole seconds (at least `30`); `0` or `off` disables | `300` | How often the Phren Hook syncs every store with its remote. |

Polling covers the primary and registered secondary Git stores while an MCP server is running. It refreshes each client's index and existing managed skill/instruction mirrors when local commits change. Agents consume updated instructions at their normal reload boundaries. The manual preset and project-local/workspace-Git installs do not poll by default. Disabling periodic checks does not disable SessionStart/Stop hooks. This setting installs no background service.

## Project profile selection

When machine mapping cannot select a profile and multiple profiles exist, phren
keeps the existing first-profile fallback and warns once per process. Map the
machine with `phren profile switch <profile>` to make the choice explicit.
`phren status` labels an implicit fallback as assumed; an explicit `PHREN_PROFILE`
selection is not labeled assumed. `PHREN_QUIET=1` suppresses the warning.

## MCP tool profile

| Variable | Values | Default | Effect |
|----------|--------|---------|--------|
| `PHREN_MCP_PROFILE` | `lean`, `small`, `core`, `full` | [Profile selection](api-reference.md#choosing-a-profile) | Override the tool list and memory hook output for this process. |
| `PHREN_HARNESS` | `claude`, `codex`, `opencode` | MCP client name or hook identity | Identify a harness whose launcher hides its name. |
| `PHREN_MODEL_SIZE` | `small`, `standard`, `large` | `standard` | Select the matching model-size preference. Small models default to explicit search. |
| `PHREN_CLANKER` | `on`, `off` | what `phren config clanker` set; on for installs made since clanker mode shipped, off otherwise | Clanker mode: the prompt hook, `search_knowledge` and `get_findings` return id, title, keyword and score rows, and `get_memory_detail` fetches the text by id. `PHREN_FEATURE_PROGRESSIVE_DISCLOSURE` is read as an alias when this is unset. The VS Code extension sets it to `off` for its own server. |
| `PHREN_COMPILE_CACHE` | `off` | on | Stops phren from keeping Node's compiled bytecode in the user's cache folder (`footprint.md`, Node compile cache). Node's own `NODE_COMPILE_CACHE` / `NODE_DISABLE_COMPILE_CACHE` take precedence. |
| `PHREN_CITATION_FRESHNESS` | `off` | enabled | Disables gitboy citation freshness checks and annotations. The prompt hook always uses cached checks only. |

## Core

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `PHREN_PATH` | string | `~/.phren` | Override the phren directory location. |
| `PHREN_LAUNCH_PROJECT` | string | unset | The Hook names the launched project as `store/project`. The closest registered folder wins, including inside a worktree. The pin chooses between matching copies. A worker in another checkout uses its own project. Global rules, logs and approvals stay under the main `PHREN_PATH`. |
| `PHREN_PROFILE` | string | (empty) | Active profile name. Filters which projects are indexed. When empty, all projects are indexed. |
| `PHREN_DEBUG` | `0` or `1` | `0` | Set to `1` to enable debug logging to `~/.phren/debug.log`. |
| `PHREN_ACTOR` | string | `$USER` or `$USERNAME` | Identifies who performed a governance action. Used in audit logs and access control checks. |
| `PHREN_SKIP_GLOBAL_NPM_UNINSTALL` | `0` or `1` | `0` | Set to `1` to make `phren uninstall` leave the global npm package (`@phren/cli`) installed. `npm uninstall -g` targets the machine's real npm prefix, which `PHREN_PATH`/`HOME` cannot redirect, set this whenever you run `phren uninstall` against a sandboxed store you don't want affecting the machine. The test helpers set it for every spawned CLI. |

## Claude Code plugin

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `PHREN_PLUGIN_HOOKS` | `on` or `off` | `on` | `off` makes the plugin's hooks (`hooks/phren-hook.sh`) do nothing. Hooks `phren init` wrote into settings are unaffected. |
| `PHREN_BIN` | path | (empty) | The `phren` executable the plugin's hooks run, ahead of `PATH` and `~/.local/bin/phren`. |
| `PHREN_MCP_OWNER` | `plugin` or empty | (empty) | Set by the plugin for `phren mcp`. With `plugin`, the server serves no tools when `phren init` already registered its own `phren` server in `.claude.json`. |

## Context Injection (hook-prompt)

These control how much context the UserPromptSubmit hook injects into each prompt.

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `PHREN_CONTEXT_TOKEN_BUDGET` | integer | `550` | Maximum approximate tokens injected per prompt. |
| `PHREN_CONTEXT_SNIPPET_LINES` | integer | `6` | Maximum lines per injected snippet. |
| `PHREN_CONTEXT_SNIPPET_CHARS` | integer | `520` | Maximum characters per injected snippet. |
| `PHREN_MIN_QUERY_RELEVANCE` | float | `0.12` | How well a memory must match the prompt before it is injected, from 0 to 1. `0` turns the check off, so weak matches come through too. |
| `PHREN_CROSS_PROJECT_DECAY_DAYS` | integer | `30` | Findings from other projects count less with age. At this many days they keep the least weight, one tenth. |
| `PHREN_LOW_VALUE_PATTERNS` | list | `fixed stuff,updated things,misc,temp,wip,todo,placeholder,cleanup` | Comma-separated words that mark a finding as thin. Findings files made up mostly of such entries rank lower. Your list replaces the default one. |
| `PHREN_MAX_INJECT_TOKENS` | integer | `2000` | Maximum tokens injected per prompt (overrides token budget). Range: 200-20000. |
| `PHREN_PROACTIVITY` | `high`/`medium`/`low` | `high` | Auto-capture level for findings. Configured with `phren config proactivity <level>`; overrides the stored value. |
| `PHREN_PROACTIVITY_FINDINGS` | `high`/`medium`/`low` | base level | Finding-only override. Set it with `phren config proactivity <level> --scope findings`, optionally with `--project`, or use the MCP `set_config` proactivity domain with scope `findings`. The global preference is `proactivityFindings` in `.config/install-preferences.json`. |

## Memory Governance

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `PHREN_MEMORY_TTL_DAYS` | integer | `120` | How many days before a finding is considered stale. Overrides the value in `retention-policy.json`. |
| `PHREN_MEMORY_AUTO_ACCEPT` | float | `0.75` | Confidence threshold for auto-accepting extracted memories. Below this, entries go to review.md for review. |
| `PHREN_MEMORY_EXTRACT_WINDOW_DAYS` | integer | `30` | How far back (in days) the `extract-memories` command looks in git and GitHub history. |
| `PHREN_FINDINGS_CAP` | integer | `20` | Maximum findings in FINDINGS.md before auto-archival moves old entries to `reference/`. |

Review-queue and `.runtime` budgets have no environment variables;
they live in the retention policy (`phren config policy set --budgets.<name>=<value>`,
see [Governance](governance.md#budgets)).

## Finding citations

A finding can carry a source citation in a `<!-- phren:cite {json} -->` comment.
Besides `file`, `line`, `repo` and `commit`, the object may link the finding to a
function, type or variable as `name: "Name"`, `name: "Type.member"` or
`name: "name()"` (the older `symbol` spelling is accepted until 0.3.1). When the project
has a code index (the `code` module), a finding whose text names exactly one
function, type or variable the index resolves, at least four characters long
and not a local variable unless exported, gets that link attached
automatically; the finding text is never rewritten. An explicit `name` is
validated against the index and stored either way: one that does not resolve is
kept and marked unresolved, the counterpart of an invalid file citation, and
the trust filter treats it as `invalid_citation`. `code_definition` lists the
findings linked to it, and `get_findings` / `search_knowledge` return the link
so a client can show it.

The citation names the repo by its `origin` remote (`github.com/owner/repo`,
with any user name or token in the URL left out), the commit, and a file
relative to the repo root, so it can be checked on any computer with a clone.
When the caller gives no repo or file, `add_finding` uses the project's checkout
on this computer (the repository its registered folder is in, else a folder
named after the project under the usual roots; when `phren.project.yaml` sets
`remote:`, only a checkout of that remote), records its remote and `HEAD`, and cites a file only
when the finding names exactly one file that checkout tracks; it never guesses
a line. A project with no checkout here, or a repo with no clone URL, gets the
older form. See [store-format.md](store-format.md#3-metadata-comments).

## File Locking

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `PHREN_FILE_LOCK_MAX_WAIT_MS` | integer | `5000` | Maximum time to wait for a file lock before giving up. |
| `PHREN_FILE_LOCK_POLL_MS` | integer | `100` | How often to poll for lock availability. |
| `PHREN_FILE_LOCK_STALE_MS` | integer | `30000` | Age after which a lock file is considered stale and auto-recovered. |
| `PHREN_INDEX_DEBOUNCE_MS` | integer | `5000` | How long a search index that was just built is reused before phren checks the files again (max 60000, `0` always checks). |
| `PHREN_INDEX_BUSY_WAIT_MS` | integer | `5000` | How long an MCP search waits for another process's index rebuild before answering from the last good index (max 30000, `0` skips the wait). |

## GitHub Integration (extract-memories)

These control the `gh` CLI calls used by `extract-memories` to pull signals from PRs, CI runs, and issues.

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `PHREN_GH_RETRIES` | integer | `2` | Number of retry attempts for failed `gh` API calls. Range: 0-5. |
| `PHREN_GH_TIMEOUT_MS` | integer | `10000` | Timeout in milliseconds for each `gh` command. Range: 1000-60000. |
| `PHREN_GH_PR_LIMIT` | integer | `40` | Maximum number of recent PRs to fetch. Range: 5-200. |
| `PHREN_GH_RUN_LIMIT` | integer | `25` | Maximum number of recent CI workflow runs to fetch. Range: 5-200. |
| `PHREN_GH_ISSUE_LIMIT` | integer | `25` | Maximum number of recent issues to fetch. Range: 5-200. |

## Embeddings

These control the vector embedding tier used in hybrid search and hook retrieval.

Use this tier when you expect paraphrase-heavy or fuzzy retrieval. Leave it disabled if your searches are mostly exact identifiers, filenames, commands, or project names.

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `PHREN_EMBEDDING_API_URL` | string | (none) | OpenAI-compatible `/embeddings` endpoint (e.g. `https://api.openai.com/v1`). When set, used for both hook retrieval and MCP search. Takes priority over Ollama. |
| `PHREN_EMBEDDING_API_KEY` | string | (none) | Bearer token for `PHREN_EMBEDDING_API_URL`. Required when using a cloud embedding endpoint. |

## LLM Integration

These control the optional LLM calls used for semantic dedup and conflict detection.

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `PHREN_LLM_ENDPOINT` | string | (none) | OpenAI-compatible endpoint URL for semantic dedup/conflict LLM calls. |
| `PHREN_LLM_KEY` | string | (none) | API key for LLM endpoint. Falls back to `OPENAI_API_KEY` then `ANTHROPIC_API_KEY`. |
| `PHREN_LLM_TIMEOUT_MS` | integer | `10000` | Floor for the per-call LLM timeout. Summaries already wait up to 120s; raise this if a local model needs longer for dedup/conflict checks too. |
| `PHREN_LLM_MODEL` | string | `gpt-4o-mini` / `claude-haiku-4-5-20251001` | Model name override. Default depends on whether the OpenAI or Anthropic path is used. |

## Feature Flags

Feature flags follow a convention: set to `0`, `false`, `off`, or `no` to disable. Any other value (or unset) means enabled.

| Variable | Default | Description |
|----------|---------|-------------|
| `PHREN_FEATURE_AUTO_EXTRACT` | enabled | Automatically extract memory candidates from git/GitHub signals once per session per project during hook-prompt. |
| `PHREN_FEATURE_DAILY_MAINTENANCE` | enabled | Schedule background maintenance (pruning and canonical lock enforcement) once per day during hook-session-start. |
| `PHREN_FEATURE_AUTO_CAPTURE` | disabled | Set to `1` to extract insights from conversation transcripts at session end (Stop hook). Enabled during `phren init` walkthrough. |
| `PHREN_CONVERSATION_CONTEXT` | (unset) | Text that auto-capture reads instead of the session's transcript. For your own hook scripts. |
| `PHREN_FEATURE_SEMANTIC_DEDUP` | disabled | Set to `1` to enable LLM-based paraphrase dedup when adding findings. |
| `PHREN_FEATURE_SEMANTIC_CONFLICT` | disabled | Set to `1` to enable LLM-based contradiction detection when adding findings. |
| `PHREN_FEATURE_GH_MINING` | disabled | Set to `1` to mine GitHub signals in `phren maintain extract`. |

### Phren Hook locations

The optional iPhone helper is installed with `phren bridge install`; it uses
`PHREN_SPEECH_VOICE` only as a legacy ElevenLabs voice id for talk mode when
`phren bridge speech-voice set` has stored none (it is then copied into
`~/.local/share/phren/bridge/speech.json`, which also holds the model
`phren bridge speech-model set` stores; the default is River), `ELEVENLABS_API_KEY` for the ElevenLabs key
behind spoken replies and Scribe dictation (it wins over the stored
`~/.local/share/phren/bridge/elevenlabs.json`, which `phren bridge speech-key set`
writes; the Hook service doesn't see shell env, so store the key there too), `PHREN_BRIDGE_HOME` to override `~/.local/share/phren/bridge` for isolated tests,
`PHREN_HERDR_HOME` to override `~/.config/herdr`, `PHREN_UPDATE_COMMAND=off` to keep `phren bridge update` from updating the `phren` command, and `PHREN_TMUX=off` to stop the
Hook from falling back to tmux when no Herdr server answers. `PHREN_OPENCODE_SERVICE=off` stops the Hook from reading OpenCode 2's background service (`~/.local/state/opencode/service.json`, or under `XDG_STATE_HOME`), leaving only the OpenCode 1.x plugin paths (tests set it). `PHREN_LAUNCH_CHECK=off` turns off the Hook's harness and account checks: launches are not refused early, and `/v1/dispatch/capacity` advertises no `harnesses` (tests set it). `PHREN_HEALTH_PROBES=off` stops the slow machine health probes (restart loops, backups, updates, crashes, OOM kills, GPU errors, stale locks; tests set it). `PHREN_ELEVENLABS_USAGE=off` stops `/v1/usage` from reading ElevenLabs' subscription with the speech key (tests set it). Normal phone installations
use the defaults. Transcript and callback settings respect `CODEX_HOME`,
`CLAUDE_CONFIG_DIR`, and `COPILOT_HOME`. `PHREN_APPROVAL_HOLD_MS` overrides how
long the Hook holds a permission ask for the phone (default `55000`, the whole
Claude window is 60000); tests shorten it. `PHREN_SUDO_TIMEOUT_MS` is how long
a `sudo -A` request waits for the phone's password (default `120000`), and
`PHREN_SUDO_OUTCOME_MS` how long after handing it over the Hook waits to see
whether sudo asks again before calling it accepted (default `6000`). The
real-Hook tests set `PHREN_SUDO_TEST_PARENT=1`, honored only with
`NODE_ENV=test`, so a stand-in `sudo` that is not root may ask. Tests also shorten
`PHREN_IDENTITY_CACHE_MS` (how long a pane's process-based conversation probe
is reused, default `2000`) and `PHREN_DIALOG_THROTTLE_MS` (how often a waiting
pane's terminal dialog is read, and on tmux how often a working pane's screen is
checked for one and a fresh Codex's screen is read for its status, default `350`).
Screen-only dialogs get a separate confirmation read after `300` ms, with a
`400` ms read budget independent of this polling interval. Phone status frames
poll every `500` ms. The Hook reads these environment settings once at startup. `PHREN_SHELL_READY_MS` is how long a launch keeps asking Herdr to
start the agent while the new pane's shell is still starting (default `15000`).
A worker the Hook launched with its brief runs with `PHREN_DISPATCH_ID` set to
its dispatch or scheduled-run ID; its hooks echo it back as the delivery receipt.
`PHREN_PRETRUST=off` stops the Hook from marking a dispatched or scheduled
project's folder, or a worktree it created, trusted in Claude's and Codex's
config before launching there, and from carrying the owner's Codex trust
forward to Phren's own Codex hooks when an install rewrites them (see
[footprint](footprint.md)).
`~/.local/share/phren/bridge/media-roots` (one absolute folder per line, `#`
comments) lists folders beyond home whose pictures, audio and video a chat link
may open on the phone, read-only; on WSL the mounted Windows drives
(`/mnt/<letter>`) are included without it. It is a file rather than an
environment setting because the Hook service doesn't see shell env (see
[API reference](api-reference.md), `GET /v1/files/resolve`).
`PHREN_DREAMING=off` stops the Hook's dreaming ticker, whatever each project's
`dreaming` config says; `PHREN_DREAM_COMMAND` names the `phren` binary the
ticker runs `phren dream run --scheduled` with (default: `phren` on the Hook's
`PATH`). See [Dreaming](dreaming.md).
`PHREN_CODEX_BINARY=off` makes the Hook's own Codex helper calls (model
catalogue, usage limits, queue, app-server) find no `codex`; the test suite
sets it so a run never leaves a Codex managed daemon behind.
`PHREN_CODEX_APP_SERVER=off` keeps Codex workers the Hook launches on the typed
path instead of a Phren-owned `codex app-server` per pane; those servers run
their hooks with `PHREN_CODEX_SERVER` set to the server's registry ID, and
turn on Codex's blocking `request_user_input` with an instruction to use it;
`PHREN_CODEX_BLOCKING_QUESTIONS=off` starts them without either. With those
servers on, the Hook also refreshes the shared Codex sign-in once, after six
days, before the processes reach Codex's own threshold together;
`PHREN_CODEX_AUTH_REFRESH=off` leaves refreshing to Codex. Windows always keeps the typed path, because the server listens on a unix socket. `PHREN_SNAPSHOT_SHARE_MS` sets how old a Herdr `session.snapshot`
may be for the chat and status streams and the activity timer to share it
(default `2500`; `0` stops reusing answers), and `PHREN_SERVER_LIST_REUSE_MS` how
long the activity timer reuses the list of running Herdr servers (default
`30000`). The installed service uses its own user
session environment; keep these paths consistent with the coding agents.
See [Phren Hook setup](phren-hook.md) and [written files](footprint.md).

The Claude model menu reads the newest
`<CLAUDE_CONFIG_DIR>/cache/model-catalog/*-cc.json` (default config directory
`~/.claude`). The Hook checks the installed client's version before offering
version-gated rows, preserves the catalogue's names and order, and adds the
default model's 1M option. An unreadable or empty catalogue uses the built-in
fallback. The result is cached in memory for ten minutes. No new environment
variable is needed for this menu.

OpenCode reply previews use a `.preview.json` sidecar beside the mirrored
session event log under `<store>/.runtime/sessions`; phren's agent writes the
same sidecar beside its own event log under `<store>/.sessions` while an
interactive session streams a reply. Hook reads this temporary turn text for
the live socket; it does not add it to transcript history.

### Computer budget

`PHREN_FANOUT_WORKERS`, `PHREN_HEAVY_SLOTS`, `PHREN_MIN_FREE_GB` and `PHREN_MAX_LOAD_PER_CORE` override this computer's budget in `$XDG_CONFIG_HOME/phren/budget.yaml` (default `~/.config/phren/budget.yaml`) for `phren fanout run`, `phren heavy` and dispatch placement. `PHREN_SLOTS_DIR` moves the slot pools (default `$XDG_STATE_HOME/phren/slots`, `~/.local/state/phren/slots`); `PHREN_HEAVY_PRIORITY` sets `phren heavy`'s default priority. See [fan-out](fanout.md#computer-budget).

### Code and worker files

| Variable | Default | Use |
| --- | --- | --- |
| `PHREN_CODE_PACKAGE` | unset | Explicit optional code-package location, checked before the bridge and store package directories. |
| `PROJECTS_DIR` | unset | Additional checkout root used when resolving a project's code index source. |
| `PHREN_FANOUT_JOB` | set by the launcher | Worker job ID; tells the OpenCode plugin that the worker is headless. |
| `PHREN_FANOUT_DIR` | `<store>/.runtime/agent-fanouts/<job id>` | Worker directory; a refused permission is recorded in `blocked.json` here. |

Code indexes live in `<store>/.runtime/code/<project>.sqlite`. Their
declaration fingerprints and last-observed change times stay local. The optional package
can live under `<store>/.runtime/packages/node_modules/@phren/code`.

Workers write manifests, event logs, stderr and exit records under
`<store>/.runtime/agent-fanouts`. Finished jobs move after 24 hours to
`.runtime/agent-fanouts-archive`, capped at 500 folders. Its size is reported
against 512 MB (retention `budgets.fanoutArchiveMB`) and enforced only once
runtime age-out is on and past its week. See
[Code index](code-index.md) and [Fan-out workers](fanout.md).

Phone-local notification switches, the approval dedupe ledger and pending
schedule reminders live on the iPhone. They require no Hook environment
setting, APNs key or relay. Optional direct APNs remains separate.

`PHREN_STALL_MS`: unchanged screen and transcript duration before a working
session is flagged stalled. Default 300000 ms; 0 disables. Missing screen or
transcript data resets the observation clock.


## GitLab device sign-in

Set `PHREN_GITLAB_CLIENT_ID` in the Hook service environment only after registering Phren's own public application on gitlab.com with the api scope. Leave it unset to use personal tokens. See [Git accounts](git-accounts.md).
