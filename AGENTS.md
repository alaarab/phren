<!-- tokens: ~900 -->
# AGENTS.md

Open-source knowledge layer for AI agents. Published as `@phren/cli` on npm.

Work lives in forge issues. Claim an issue with `phren issue claim` or `claim_issue` and reference it in the PR. Use the owner Inbox for actions that need the owner. See `docs/issues.md`.

## Project Location

Source lives at `~phren`. Published to npm. Starter templates are bundled in the package.

## Monorepo Structure

pnpm workspace with turborepo. Shipped packages:

| Package | Path | npm | Description |
|---------|------|-----|-------------|
| `@phren/code` | `packages/code/` | Published | Optional code index, grammars and code skill |
| `@phren/cli` | `packages/cli/` | Published | CLI, MCP server, data layer |
| `@phren/agent` | `packages/agent/` | Published, version-locked to `@phren/cli` | phren's coding agent. Optional like `@phren/code`: `phren agent` lazy-loads it (`packages/cli/src/modules/agent-package.ts`) and spawns its `phren-agent` binary, which also works on its own. It pins the exact CLI version (its `workspace:*` dependency is rewritten by `pnpm pack` in `release.yml`, which publishes it right after the CLI); `validate-docs` fails if the two versions drift. Its suite runs under its own vitest config in the CI `agent-test` job (`pnpm exec turbo run test --filter=@phren/agent`), not the root `pnpm test`. |
| `@phren/vscode` | `packages/vscode/` | VS Code Marketplace | VS Code extension. Versions separately from the CLI (`packages/vscode/CHANGELOG.md`, shown on the Marketplace listing) and releases through the `Release VS Code extension` workflow. It is a thin client calling MCP tools by name, so it starts its server in the `full` tool profile, and a test in `packages/cli` fails if the CLI stops registering a tool it calls. |
| `@phren/desktop` | `packages/desktop/` | Not on npm; installers on GitHub releases | Phren desktop (owner-only): a daemon that is an SSH client of every computer's Hook with its own desktop key, a plain-ESM UI (`ui/`, contract in `ui/CONTRACT.md`) and an Electron shell. Versions separately, with release notes in `packages/desktop/CHANGELOG.md` (one section per version, required by the release and shown in the app's update chip); the `Release desktop app` workflow (`desktop-v*` tag or dispatch) builds the macOS .dmg, Windows .exe and Linux AppImage with electron-builder (`scripts/package.mjs` stages a `pnpm deploy` copy) and publishes them as the repo's latest release, which electron-updater reads. Guide: `docs/desktop.md`. Smoke tests: `pnpm exec playwright test -c packages/desktop/playwright.config.ts` against `src/testing/fake-hook.ts`. |
| `@phren/desktop-kit` | `packages/desktop-kit/` | Private | Client logic ported from the Android kit (transcript reader, chat timeline, tool presentation) with the Kotlin tests ported; served to the desktop UI at `/vendor/kit/`. |
| `@phren/desktop-editor` | `packages/desktop-editor/` | Private | VS Code's editor and extension host (monaco-vscode-api) built with Vite into `packages/desktop/ui/editor-host`; `scripts/build-reh.sh` builds the matching VS Code server for Node extensions. |

Outside the pnpm workspace:

| App | Path | Description |
|-----|------|-------------|
| phren for iOS and Android | not in this repo | Closed source, in the private `alaarab/phren-apps` repo, which includes this repo as a submodule. The Hook routes, store format and conformance fixtures (`packages/cli/fixtures/conformance/`) the apps depend on live here; change them here, never by reaching into app code. |
| Herdr plugin | `integrations/herdr/` | Plugin for [Herdr](https://herdr.dev) (terminal workspace manager): keybinding → a pane running `phren shell --here`. `herdr-plugin.toml` manifest + POSIX-ish bash launchers, no build step. Installed by users with `herdr plugin install alaarab/phren/integrations/herdr`; developed with `herdr plugin link`. Not part of the pnpm workspace and not published to npm. |
| Omarchy plugin | `integrations/omarchy/` | Bar widget for [Omarchy](https://omarchy.org)'s Quickshell shell (`manifest.json` kind `bar-widget`, `Panel.qml`): projects and counts, recalls as they land, buttons into the shell / graph / web viewer; `install.sh` also registers `phren` and `phren graph` in the app launcher. Two bash helpers read the store's files directly. Installed with `bash integrations/omarchy/install.sh`; validated with `omarchy plugin validate`. No build step, not on npm. |

## Key Files

| File | Purpose |
|------|---------|
| `packages/cli/src/launch.ts` | The published `dist/index.js` (`scripts/build.mjs` swaps the names): runs hooks, `status`, `search`, `add-finding`, `--version` and `--help` from the bundled chunks in `dist/short-lived/`, everything else from the plain modules. A command added here needs its handler in `served` in `scripts/build.mjs`. |
| `packages/cli/src/index.ts` | Built as `dist/main.js`. Entry point: top-level invocation routing + MCP server (94 tools registered; the `core` profile exposes 9, see `src/mcp/profile.ts`) |
| `packages/cli/src/tools/issues.ts` | MCP tools `list_issues`, `get_issue`, `create_issue`, `update_issue`, `claim_issue`, `comment_issue` and `close_issue`, backed by `src/forge/`; the `phren issue` command in `src/cli/issues.ts` parses refs and prints tables |
| `packages/cli/src/tools/summaries.ts` | MCP tools `get_topic_summaries` / `set_topic_summary`: the agent reads a topic's bullets and stores its own paragraph, under the invented-identifier check; driven by the `/phren-summarize` skill |
| `packages/cli/src/content/summarize.ts` | The archive's shape: `## Now` blocks at the top of `reference/topics/*.md` (structural, or LLM prose with `--llm`), the `What phren knows` block in `summary.md` the hook injects once per session, and the split of oversized topic files into `<topic>.older.md`. Run by `phren maintain summarize` and by background maintenance. |
| `packages/cli/src/store-weight.ts` | Words per kind across the store and the median hook injection size; behind `phren status`'s weight line and doctor's `context-cost` check |
| `packages/cli/src/recall/eval/` | Synthetic recall fixture, labeled cases, cached relevance judgments, scoring and pipeline adapter; run `scripts/recall-eval.ts` to measure prompt-time injections. |
| `packages/cli/src/mcp/profile.ts` | MCP tool profiles: the gate between tool modules and the server, the `core` tool list, the `revise_finding` / `session` / `phren_admin` composites that dispatch into the catalog with the target's own schema |
| `packages/cli/src/entrypoint.ts` | Top-level dispatcher: resolves `--help`/`--version`/`--health`/MCP/manage invocations and routes via the command registry |
| `packages/cli/src/cli-registry.ts` | Command catalog. Single source of truth for help generation and dispatch (Command type, REGISTRY, lookupCommand, DOC_TOPICS). |
| `packages/cli/src/cli-help.ts` | Help formatters over the registry: formatCheatSheet, formatTopic, formatCommand, formatFullHelp |
| `packages/cli/src/cli-handlers.ts` | Native handlers for `add`, `init`, `uninstall`, `status`, `verify`, `mcp-mode`, `hooks-mode`, plus argv parsing helpers |
| `packages/cli/src/shared.ts` | Shared infrastructure: findPhrenPath, getProjectDirs, runtimeFile, sessionMarker |
| `packages/cli/src/content/` | Content operations: finding CRUD, trust filtering, dedup, consolidation |
| `packages/cli/src/governance/` | Governance: policy/access/workflow config, review queue, audit log, locks |
| `packages/cli/src/shared/index.ts` | FTS5 indexer: buildIndex, queryRows, @import resolution, file classification |
| `packages/cli/src/sync/pull.ts` | Configurable MCP remote polling (off by default), coordinated per store; fast-forward updates refresh the index and existing managed context through `link/refresh.ts`. |
| `packages/cli/src/utils.ts` | Utilities: FTS5 sanitization, synonym expansion, keyword extraction |
| `packages/cli/src/init/init.ts` | `phren init`: configures MCP + hooks for all detected agents |
| `packages/cli/src/link/` | Reconciles an existing install's machine/profile wiring, hooks, and local context |
| `packages/cli/src/data/access.ts` | Data layer: machine/profile listing, finding management |
| `packages/cli/src/telemetry.ts` | Opt-in usage telemetry: tool call and CLI command tracking |
| `packages/cli/browser/graph/` | Shared 3D memory-viewer renderer (bundled for the web UI and the VS Code webview): scene, project navigator, contents/review pane, labels |
| `packages/cli/src/graph-core/` | Host-agnostic graph model shared by the browser viewer and the terminal graph view: payload types, palette, kind/health derivation, filters, ranking, search. Must not import node builtins or anything outside itself (it is bundled for the browser). |
| `packages/cli/src/shell/graph/` | The shell's Graph view: deterministic force layout, braille canvas, controller (data/camera/selection/keys), view renderer, watch mode (tails the lookup log), agents overlay |
| `packages/cli/src/agents/` | Discovering coding agents running on this machine (`PHREN_FEATURE_AGENTS`). Host-agnostic `AgentRecord` contract plus `providers/` (herdr, phren-agent spawner). Nothing host-specific may leak outside `providers/`. |
| `packages/code/src/` | Per-project SQLite code index: tree-sitter parsing, incremental transactions, persisted identifier references, queries over functions, types and variables (including what changed) and finding citations. `phren code index` resolves this machine's checkout. |
| `packages/cli/src/bridge/code-routes.ts` | Registered-store Code routes: tree, symbol and filename search, outlines and batched counts, a file's resolved references, definitions with findings, references, paged usage, what changed, per-file change counts and reindex; debounced refresh after recorded file changes. |
| `packages/cli/src/bridge/code-note.ts` | Validates a dossier line, saves a finding linked to that function, type or variable, then optionally hands off to the chosen session or dispatches a worker; delivery failure is separate from save success. |
| `packages/cli/src/bridge/browser-owner.ts` | The owner's own browser: a second `BrowserHost` with its own profile and registry over the child's private channel, never recorded, on Playwright's Chromium whatever `config.json` says. `GET`/`POST /v1/browser/owner` and `WS /v1/browser/owner/stream`; start, stop and the stream need the phone's signature. |
| `packages/cli/src/bridge/files.ts` | Read-only `/v1/projects/files` browser for discovered checkouts: relative paths, no symlinks or `.git`, 2 MiB files and at most 500 directory entries. |
| `packages/cli/src/bridge/project-memory.ts` | gitboy's Hook routes: `GET /v1/projects/:project/memory` (findings, truths, `remote:`), `/memory/files` (findings by cited file or code-index symbol), `/memory/search` (findings and truths ranked with the retrieval tokenizer and chunk matcher), and `POST /findings` (through `handleAddFinding`). Capped, credential-bearing text withheld. |
| `packages/cli/src/bridge/scoped-gateway.ts` | The scoped SSH gateway (`dispatch-scoped`, `ssh-scoped`) for keys paired with `phren pair --scope gitboy-read|gitboy-write`: admits only the scope's routes, validates path, query and body against `gitboy-contract.ts`, rebuilds the Hook request itself, answers everything else with a refusal. |
| `packages/cli/src/bridge/file-resolve.ts` | `GET /v1/files/resolve`: resolve chat references against the selected pane or worker cwd, then its Git root; return a safe repository-relative path and metadata using the file-range reader. Outside the repository (or with none) only media in a media root resolves (home as `~/<path>`; WSL drives `/mnt/<letter>` and folders in `<bridge>/media-roots` as `~root/<absolute path>`; `home-media.ts`, read back by `/v1/files/range`). A literal `~/` names home; a bare media name from a folder outside any repository is searched for beneath it, bounded. |
| `packages/cli/src/bridge/transcript-preview.ts` | Ephemeral live reply previews from Claude pane text and Codex/OpenCode deltas, capped at two updates per second and cleared by completed entries. |
| `packages/cli/src/bridge/terminal.ts` | `TerminalProvider`: what the Hook needs from a terminal multiplexer (snapshot in the Hook's pane shape, list panes, processes, read screen, send keys, prompt, create, start an agent, focus, rename/close, ping). Identity and status stay out of it except as optional hints. `terminalProvider()` returns a router that sends each call to its server's provider (`terminalKind`: `tmux` / `tmux-<socket>` are tmux unless Herdr has that session, everything else Herdr); tests swap in a fake with `setTerminalProvider`. |
| `packages/cli/src/bridge/terminal-herdr.ts` | The Herdr provider: one call on Herdr's socket per method, through `herdr.ts`'s exported `rpc` (the seam bridge tests fake). Herdr's `agent_session` / `agent_status` become pane hints. |
| `packages/cli/src/bridge/terminal-tmux.ts` | The tmux provider, used when no Herdr server answers: the owner's default server (`tmux`) and the Hook's hidden `tmux -L phren` (`tmux-phren`) for phone launches. `list-panes -a` + `ps` become the Hook's snapshot (agent from the foreground command line), `capture-pane`, `send-keys`, `load-buffer`/`paste-buffer`, `respawn-pane` under a login shell. Other owner sockets that answer in `$TMUX_TMPDIR/tmux-<uid>` and `/tmp/tmux-<uid>` are listed as `tmux-<name>`; `tmuxHealth` backs doctor and health. execFile with argument arrays only; `setTmuxDeps` is the test seam, `PHREN_TMUX=off` turns it off (the vitest config does). |
| `packages/cli/src/bridge/pane-status.ts` | Agent status for panes whose terminal does not report one (tmux): the last lifecycle event per pane and terminal instance, in memory and in the pane's binding file, plus `dialogStatus`: a working pane whose screen shows its harness's own dialog (`screenDialog`, read at most once per `PHREN_DIALOG_THROTTLE_MS`) is blocked until the dialog is gone. |
| `packages/cli/src/bridge/harness-status.ts` | Status from the harnesses' own records for tmux panes: OpenCode's per-PID `opencode-status-<pid>.json` (written by the OpenCode plugin) and Copilot's `session-state/<id>/events.jsonl` tail. |
| `packages/cli/src/bridge/grants.ts` | Standing conductor dispatch/hand-off grants, scope matching, locked atomic updates and stale-row revocation checks. |
| `packages/cli/src/bridge/prompt-deliveries.ts` | Phone messages typed into a pane, by `deliveryId`: bound to the pane (not the conversation), settled by any conversation there through UserPromptSubmit, failed with a reason when the pane closes, the agent restarts or a turn ends without it, kept 24 h in `deliveries.json` as hashes. Backs `/v1/prompt` state, retries and `/v1/prompt/status`. |
| `packages/cli/src/bridge/codex-thread-origin.ts` | Drops Codex hook callbacks from a nested `codex exec` or a subagent thread (rollout `originator`/`source`), so they never rebind the pane they run in. |
| `packages/cli/src/bridge/agent-hook-callback.ts` | The agent side of `hook <source>`: reads the agent's payload, applies the tool-call time budget (`withinToolBudget`) and posts it to the daemon's local socket; `agent-hook-asks.ts` holds the pure ask/answer translations (Codex app-server approvals, OpenCode decisions, conductor `dispatch`/`hand_off` asks). Both are re-exported by `agent-hooks.ts`. |
| `packages/cli/src/bridge/hand-off.ts` | Delivers one prompt to an existing local or verified-peer session, with live target validation. |
| `packages/cli/src/bridge/schedules.ts` | Scheduled prompts: the `schedules.yaml` store format and its five timing forms evaluated in the assigned computer's local time, plus the Hook's `Scheduler` that records a run before launching through Herdr or a headless wrapper. Backs `phren schedule` and the `/v1/schedules` routes. The store format lives in `schedule-format.ts`, the launchers in `schedule-launch.ts` and the run watcher in `schedule-watch.ts`; `schedules.ts` re-exports them. |
| `packages/cli/src/bridge/dream-schedule.ts` | The Hook's dreaming ticker (every 10 min): per-project eligibility from the `dreaming` config (`config/dreaming.ts`: cadence, window, idle minutes), `dreams/last-run.json` and live sessions (never beside a working agent), then one low-priority `phren dream run --scheduled` child at a time. Its own module because a dream is no pane or prompt, so `schedules.ts`'s model does not fit. Also backs `phren dream status` / `dream_status`. |
| `packages/cli/src/bridge/git.ts` | Read-only Git data for the phone's Changes screen (`status`, `log`, `branches`, `pulls`, `tree` with optional ignored entries) plus stage/unstage/discard, all bound to the pane's repository, a spawned child's worktree or a listed worktree. |
| `packages/cli/src/bridge/git-worktrees.ts` | `/v1/git/worktrees`: the repository's other worktrees with ahead/behind, uncommitted count and the worker editing there, and the resolution of a phone's opaque worktree id against that listing. |
| `packages/cli/src/bridge/server-overview.ts` | `WS /v1/overview`: the phone's session overview pushed when its rows change, rebuilt from the shared Herdr snapshot (at most one 5 s tick old) or every 10 s, with a 20 s heartbeat. Shares `workspacesReader` with `GET /v1/workspaces`; the phone polls only while this socket is down. |
| `packages/cli/src/bridge/dispatch.ts` | Conductor placement: the `dispatch` MCP tool schema and `DispatchService`, which validates verified peers, picks a named or least-busy `anywhere` computer, launches over pinned SSH, sends one prompt, and stores durable receipts. |
| `packages/cli/src/bridge/opencode-service.ts` | OpenCode 2 (`@opencode/cli`): one background service per user (`~/.local/state/opencode/service.json`), each pane only its client. Binds a pane to the conversation it shows (terminal title `OC \| <title>`, else the `--session` it was started with), writes that conversation as the 1.x plugin's event log under `<bridge>/opencode-sessions/`, and is the `PaneClient` (`api: 2` entries from `servedPane`) for prompts, permission asks, question forms, interrupt, rename and the model, plus the launch path (`createServiceSession`, `--session`). `PHREN_OPENCODE_SERVICE=off` turns it off (the vitest config does). |
| `packages/cli/src/bridge/opencode-panes.ts` | OpenCode panes the Hook launches with their own server (`opencode --port`, `OPENCODE_SERVER_PASSWORD`): the `<bridge>/opencode-panes/` registry, prompts and briefs over `prompt_async` into the session the TUI shows (`/tui/select-session`), and the per-pane `/event` watcher that feeds permission asks and questions to `AgentHooks`. The HTTP client itself is `opencode-pane-server.ts`. |
| `packages/cli/src/bridge/launch-brief.ts` | A worker's first prompt carried by its launch: the private brief file under `<bridge>/briefs/<id>/`, the Claude/Codex initial-prompt arguments, `PHREN_DISPATCH_ID`, and the arrival record the worker's SessionStart/UserPromptSubmit hooks write, served as `GET /v1/dispatch/arrival`. |
| `packages/cli/src/bridge/folder-trust.ts` | Marks a folder the Hook chose (a dispatched or scheduled project's folder, a worktree it created) trusted in Claude's `.claude.json` and Codex's `config.toml` before a launch, so neither stops on its trust screen. One key per harness, lock + fresh read + atomic rename; `PHREN_PRETRUST=off`. Listed in `docs/footprint.md`. |
| `packages/cli/src/bridge/dispatch-returns.ts` | The conductor's returns loop: the receiving Hook's `workerStates` (from the pane's turn record, else the shared Herdr snapshot and the transcript readers) and the dispatching Hook's `DispatchReturns`, which polls each peer once per 15 s, records done / needs-you / failed / blocked / gone in the receipts, serves `dispatch_returns`, and types a rate-limited notice with a `deliveryId` into an idle dispatching agent, retried each 5 s tick while it works. |
| `packages/cli/src/bridge/turn-records.ts` | Per-pane turn records from the agents' own SessionStart / UserPromptSubmit / Stop hooks (prompt and Stop order, the Stop's final message, Claude's in-flight background task count) and OpenCode's plugin turn stamps. Dispatch returns count a worker done only on a Stop after its prompt. |
| `packages/cli/src/bridge/session-activity.ts` | What a live session row says beyond Herdr's own status and title: a turn that ended with background work (Stop count or running children) stays `working` with `backgroundTasks`, and a dispatched worker is titled by its dispatch label (`launch-brief.ts` `briefLabel`) rather than the brief-prompt title the harness derives. |
| `packages/cli/src/bridge/session-rename.ts` | `POST /v1/sessions/rename`: the pane label and, for a lone agent, the tab label through the terminal provider, then the harness's own rename (Claude and Codex TUI `/rename` typed and verified in the transcript / `session_index.jsonl`, Codex app-server `thread/name/set`, OpenCode `PATCH /session/{id}`); a native failure is reported, never fails the request. A pane label wins the session title (`session-activity.ts`). |
| `packages/cli/src/bridge/inbox-question.ts` | The question a waiting agent asks in its own chat (Claude's held, released or transcript question, OpenCode's served one, Codex's pending one) as its inbox row's `question` for `actions=1`; answered through `/v1/questions/answer`, never stored in the inbox file. |
| `packages/cli/src/bridge/session-seen.ts` | `POST /v1/sessions/seen`: the completion id a person last marked seen, one small file per pane beside its turn record (atomic, survives a Hook restart), read by session rows as `seenCompletion` beside `completion`; `unread: true` clears `seenCompletion` only when the stored mark equals the completion supplied. Capability `sessionSeen`. |
| `packages/cli/src/bridge/housekeeping/safety.ts` | The housekeeping safety rules, the only path housekeeping may use to run git or delete anything: `housekeepingGit` admits read-only commands plus `worktree remove` (never `--force`) and `worktree prune`, and refuses reset/checkout/clean/push/branch/stash changes; `checkoutBlockers` keeps any worktree or repository with uncommitted or untracked changes, commits on no remote, a stash, an operation in progress, a dirty or unpushed submodule, a live process or a bound pane (inspection failures keep it too); `cacheDecision` acts automatically only on old, unused entries inside allow-listed cache roots and never under protected roots (CoreDevice/DeviceFS, docker volumes, the store, project folders). Built from the 2026-11-08 cleanup incident. |
| `packages/cli/src/bridge/housekeeping/housekeeper.ts` | The Hook's housekeeping pass (every 15 min, on a fresh low-disk or stressed edge, and before an approve): runs each `Check` (warnings are machine-health findings with their ids), stores 14 days under `<bridge>/housekeeping/`, serves the phone's view (`report.ts`: zod schemas are the contract, fixtures in `fixtures/conformance/housekeeping-*.json`), dismissals by id plus state fingerprint, owner approve through safety.ts executors with statfs deltas into `cleaned`, the overview badge, and `housekeeping:<id>` owner-inbox sources. `phren housekeeping` (`command.ts`). Contract: `docs/housekeeping.md`. |
| `packages/cli/src/bridge/housekeeping/inventory.ts` | The housekeeping inventory the owner handles from the phone: every worktree (counts from `inspectCheckout`, panes and processes in it), the largest space users (cache entries, scratch folders, `node_modules`, simulators, docker) and every agent pane with idle time, each row with an action id and `allowed`/`reason`, served in `GET /v1/housekeeping?inventory=1` (`inventorySchema` in `report.ts`). A niced background scan (`du`) runs hourly and on `POST /v1/housekeeping/scan`; approved rows run through the Housekeeper's executors, which re-check live. |
| `packages/cli/src/bridge/mac-windows.ts` | Phone control of the Mac's own windows (owner-only, off until `phren mac-windows on` writes `<bridge>/mac-windows.json`): list, one JPEG snapshot, tap/type/key/raise through the `wincap` and `wininput` helpers, the `winbadge` indicator for the session, the audit log at `<bridge>/mac-windows/sessions.jsonl` (typed text as `chars` only), the 120 s idle session end and the 60 s refusal after Stop on the Mac. `native-helpers.ts` builds each Swift helper. |
| `packages/cli/src/bridge/screen-view.ts` | The whole screen of a Mac or a Hyprland desktop on the paired phone: `POST /v1/screen/status`, `WS /v1/screen/view/<display>` and, with its own switch, `WS /v1/screen/control/<display>` with mouse and keyboard (monitor and "view" or "control" are in the signed path; `owner-proof.ts` requires a signature on everything below `/v1/screen/`). One process, `native/screenview.swift`, shows the sign with Stop, captures and posts the input, so none runs without the sign. `screen-policy.ts` reads the switch and the allowed phones from a root-owned file, `screen-command.ts` is `phren screen on\|off\|status`. Never requests a macOS permission. |
| `packages/cli/src/bridge/computers.ts` | Computer enrollment: creates or reuses the ed25519 dispatch key and prints or accepts the `restrict,pty` `authorized_keys` line. |
| `packages/cli/src/bridge/peers.ts` | The Hook's verified SSH peer directory (`hooks.yaml`, pinned host keys, at most 32 peers) and one bounded OpenSSH process per request through `phren-hook v1 pipe`. |
| `packages/cli/src/bridge/peer-reads.ts` | `peerRead`: the peer reads that poll or fan out (`/v1/sets`, `/v1/computers`, `/v1/owner-inbox`, health details, `?peers=1` reports). One login shared by reads arriving together, answers reused for a short `ttl`, and a peer known to be off answered at once. `peer-reach.ts` holds that memory: every `peerRequest` outcome, a wait doubling from 5 s to 2 min, a TCP connect to the SSH port as the check. `peerRequest` itself always dials. |
| `packages/cli/src/bridge/codex-threads.ts` | Codex 0.155 thread-history compatibility: materializes `thread_history_1.sqlite` into a rollout-shaped JSONL so existing transcript readers keep working, and flags a working pane whose history stopped advancing (`threadHealth`). |
| `packages/cli/src/bridge/secret.ts` | `phren secret-exec`: a secret typed on the phone written to one command's stdin (a line or a plist field) through `<bridge>/askpass --secret-exec`, after the Hook checks the helper's pipe reaches that command alone. `GET /v1/secrets`, `POST /v1/secrets/answer`, overview `secrets=1`; no push, so older apps never see it. |
| `packages/cli/src/bridge/model-server.ts` | The owner's own OpenAI-compatible model server (`phren model-server`): one address in the private store (`model-server.yaml` beside `computers.yaml`), private addresses only (checked again before each request), an optional key per computer, its models as `model-server/<id>` rows of `/v1/models?source=phren`, and the `--base-url` / `--context-window` arguments a launch gets. phren agent reads the Hook's last view through `packages/agent/src/own-model-server.ts`. |
| `packages/cli/src/bridge/studio.ts` | The phone's studio (`/v1/studio/*`, `docs/studio.md`): runs one configured program at a time on what the owner typed, continues after a Hook restart and serves the finished file. Every route is a signed POST with ids in the body; the phone never names a command, path or flag. `studio-config.ts` reads and guards `<bridge>/studio.json` (off while absent), `phren studio` checks it. |
| `packages/cli/src/bridge/speech.ts` | `POST /v1/speech` for the phone's talk mode: ElevenLabs streaming TTS with the key from `ELEVENLABS_API_KEY` or the Hook's `elevenlabs.json` (`speech-key.ts`), never returned; failures mapped to fixed coded errors. |
| `packages/cli/src/bridge/resources.ts` | `GET /v1/resources` and the overview socket's `resources` frames: load against cores, memory, home-volume disk, battery, uptime, and heavy jobs (simulators, emulators, xcodebuild, Gradle, agent workers, anything holding half a core) attributed to their nearest heavy ancestor and the pane that started them; gauge `pressure`, `level` and warnings (disk < 10 GB, load > 2x cores). |
| `packages/cli/src/bridge/gpus.ts` | Graphics cards for `resources.gpus`: AMD from sysfs and fdinfo, NVIDIA from nvidia-smi, Macs from ioreg. Read in the background, never awaited; a powered-down card is reported asleep and not woken. |
| `packages/cli/src/bridge/resource-history.ts` | The last hour (a point a minute, in memory) for `GET /v1/resources?history=1`. |
| `packages/cli/src/computers/` | The memory-free surface over the Hook: `phren computers`, `phren usage` and the `phren computers mcp` stdio server (`list_computers`, `get_resources`, `pick_computer`, `get_usage`). Commands are `standalone` in the registry, so dispatch never finds or activates a store. |
| `packages/cli/src/bridge/models.ts` | Harness model catalogues: Codex app-server, Claude Code's cached `/model` catalogue with client-version filtering and a built-in fallback, and `opencode models`, cached by `ModelCatalog`. |
| `.claude-plugin/` | Claude Code plugin manifest + marketplace entry. Skills come straight from `packages/cli/starter/global/skills/` (minus `conductor`/`fanout`), the MCP server is inline (`npx -y @phren/cli@<version> mcp`, which serves setup mode with no store and stands down when `phren init` registered its own server, `src/mcp/plugin-mode.ts`), hooks are `hooks/hooks.json` → `hooks/phren-hook.sh` (stands down per event when settings.json already runs phren). Versions and pins must equal `packages/cli/package.json` (validate-docs, `claude-plugin.test.ts`). Guide: `docs/claude-code-plugin.md`. |
| `evals/` | `claude plugin eval` suite for the plugin (recall and save a finding) against fixed MCP mocks; real model calls, about $0.60 for one run of each. |
| `scripts/graph-survey.ts` | Renders the Graph view against synthetic stores from 3 to 40 projects at several terminal sizes. Run it before and after any graph change; three defects were invisible on small fixtures. |
| `packages/cli/src/status.ts` | `phren status`: health, project, stats overview |
| `packages/cli/starter/global/skills/` | The `phren-*` slash commands `phren init` provisions into `~/.phren/global/skills` (and symlinks into `~/.claude/skills` under the managed preset). **This is the source `init` actually reads**; `setup.ts` copies from here. |
| `.claude/skills/docs/` | Maintainer-only `docs` skill for this repo (update every documentation surface after a change). Not shipped. |
| `packages/cli/starter/` | Bundled starter templates (4 project types, copied to ~/.phren on init) |
| `packages/cli/starter/templates/` | Project templates: python-project, monorepo, library, frontend |
| `docs/index.html` | GitHub Pages site |
| `global/AGENTS.md` | User-level instructions shipped with the package |

## Commands

```bash
cd ~phren
pnpm build         # compile TypeScript (all packages)
pnpm test          # run the vitest suite
pnpm lint          # lint all packages
```

## Current Version

`@phren/cli` 0.4.23 (see `packages/cli/package.json`).

## Reference Documentation

Developer docs live in `docs/` (also published to the GitHub Pages site):
- `api-reference.md` -- the four tool profiles, all MCP tools, parameters, and usage
- `architecture.md` -- system architecture and design patterns
- `architecture-team-stores.md` -- multi-store / team-store design
- `environment.md` -- environment variables, directory structure, finding quality rules
- `footprint.md` -- management presets (managed/assisted/manual) and every path phren writes
- `governance.md` -- policies, access control, retention, audit
- `feature-flags.md` -- optional features and their env flags
- `performance.md` -- indexing and search performance notes
- `shell.md` -- the interactive `phren` shell
- `code-index.md` -- local code index, what changed, queries, phone routes and finding citations
- `conductor.md` -- launch roles, placement, hand-off, standing grants and adapter boundaries
- `studio.md` -- the phone's studio: configuration, what a program must do, routes
- `fanout.md` -- worker manifests, permission failures, notification and archive lifecycle
- `graph-viewer.md` -- the 3D memory viewer (web UI Graph tab + VS Code webview)
- `agent.md` -- the coding agent (`phren agent`): install, providers, MCP, permissions, headless mode

Note: `reference/topics/` is a *runtime* location inside a user's `.phren/<project>/`
(archived per-topic docs), not a directory in this repo.

## Owner development and release workflow

Pull requests and branch pushes run Linux builds, lint and typechecking. Consolidate the requested features, then dispatch CI on the exact release commit with release_candidate=true once per batch. Manual RC dispatches run on main and release/**. The RC runs the full suites, including the CLI and desktop Playwright suites. The browser job builds desktop-kit, desktop and the Monaco editor host before the desktop suite and retains desktop failure reports and traces for one day. Publication requires successful manual RC validation of the same commit and reuses its evidence. Preserve running workers and source pins. The nightly on main runs the full suite and reports failures separately. When GitHub gives a job no hosted runner and nothing else failed, `ci-retry-no-runner.yml` reruns the missing jobs up to three times; any real failure is left red.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
