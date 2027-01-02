# What Phren Touches (Footprint)

Phren keeps a git-backed **store** (default `~/.phren`) and projects its contents
into agent-visible locations so your AI tools can read them. This page lists
**every path phren writes**, the external files Hook reads, and how the
**management preset** changes that footprint.

Set the preset at install (`phren init --preset <name>`), switch it anytime
(`phren preset <name>`), and inspect the current footprint with `phren status`.

## Presets at a glance

| Capability | `managed` (default) | `assisted` | `manual` |
|---|:---:|:---:|:---:|
| MCP server registration | ✅ | ✅ | ✅ |
| Lifecycle hooks (inject, capture, sync) | ✅ | ✅ | ❌ |
| `~/.claude/CLAUDE.md` symlink | ✅ | ❌ | ❌ |
| `~/.claude/skills/*` symlinks | ✅ | ❌ | ❌ |
| `~/.local/bin` wrappers | ✅ | ❌ | ❌ |
| SessionStart self-heal of the above | ✅ | ❌ | ❌ |
| Repo mirroring (into phren-managed repos) | ✅ | ❌ | ❌ |
| Lifecycle automations (daily maintenance, auto-commit/push) | ✅ | ✅ | ❌ |
| Default project ownership | walkthrough choice | `detached` | `detached` |

- **managed**: the flagship experience. Phren wires everything and re-heals it
  every session.
- **assisted**: hooks and MCP stay on (you keep ambient context injection,
  auto-capture, and store git sync), but phren **never writes outside its own
  store and your agent's settings**. It prints a self-wiring snippet so you can
  reference `global/AGENTS.md` and skills from your own files. Re-print anytime
  with `phren snippet`.
- **manual**: phren runs as an MCP server only. No hooks, no automations, no
  auto-commit. A pull-based knowledge base your agent calls on demand.

## Paths phren may write

### Obsidian vault export

`phren export vault <dir>` writes generated Markdown notes and `.phren-vault.json` to the directory you choose outside the Phren stores. It stages files in that directory and holds `.phren-vault.json.lock` while it writes. Use `--force-unlock` to recover a lock left by an interrupted export. [Obsidian vault export](obsidian.md)

### Hook turn checkpoints (Git module)

In linked Git worktrees only, prompt/Stop hooks write raw file blobs and parentless
snapshot commits to the repository's common Git object database. Private refs live
under `refs/phren/checkpoints/<sha256-worktree-root>/<sha256-provider-session>/<checkpoint-uuid>`.
They are local repository data, outside the Phren store, and may contain untracked
non-ignored file contents and a 240-character prompt excerpt. A prompt checkpoint
with an authoritative harness prompt identity also records that bounded, normalized
identifier in its commit metadata; it creates a distinct row even when the file
contents are unchanged (a zero-change prompt row). Git does not push
these refs by default. Each worktree/conversation retains at most 50 checkpoint
refs (including recovery snapshots); older refs are deleted atomically with the
new ref, and ordinary Git garbage collection can reclaim their objects. Removing
a worktree does not remove its refs: they remain until explicitly deleted with
`git update-ref -d <ref>` (list with `git for-each-ref refs/phren/checkpoints/`).

The worktree's private Git admin directory holds a transient
`phren-checkpoint-*/index` and `phren-checkpoint.lock` during operations; both are
removed on completion/failure. A process crash can leave these behind; after
ensuring no checkpoint operation runs, they can be removed manually. Capture has
a 60 second Git safety cap on every platform and runs in the background after
the callback records its boundary. Operations share a per-worktree queue; list,
preview and restore wait for earlier captures. Each skipped capture is logged
and recorded in the list response's in-memory `skippedCaptures` until Hook restart.
An explicit restore writes/deletes only validated repository-relative working
files, preserving ignored files. It creates a recovery checkpoint first. Neither
capture nor restore changes the user's index, HEAD, branch or stash refs.

### Desktop account warnings

- `$XDG_CONFIG_HOME/phren/desktop-quota.json` (default
  `~/.config/phren/desktop-quota.json`): account warning settings, per-chat
  opt-outs and the newest 512 shown-crossing tokens. The desktop daemon writes
  mode 0600 through a temporary sibling and atomic rename; the file is local
  configuration, independent of its HTTP port and the Phren store.

### Computer budget and heavy jobs

- `$XDG_CONFIG_HOME/phren/budget.yaml` (default `~/.config/phren/budget.yaml`):
  read only, written by the owner; this computer's worker and heavy-job budget.
- `$XDG_STATE_HOME/phren/slots/<pool>/` (default `~/.local/state/phren/slots/`,
  `PHREN_SLOTS_DIR`): one mode-0600 ticket per job waiting or running under
  `phren fanout run` (`workers`) or `phren heavy` (`heavy`), removed when the
  job ends and dropped by the next reader once its process is gone.
- `~/.local/state/phren/reap-samples.json`: CPU times `phren reap` saw last, so
  the next report can say how long each leftover has been idle.

### Walk-up store acceptance

- `$XDG_CONFIG_HOME/phren/accepted-stores.json` (default
  `~/.config/phren/accepted-stores.json`) records the real paths of stores
  accepted on this computer. `phren store accept`, `phren store forget` and
  project-local init write it atomically with mode 0600. It lives outside the
  store and does not sync with it.

### Node compile cache

- Every `phren` process keeps the compiled bytecode of the modules it loads in
  the user's cache folder: `~/Library/Caches/phren/node-compile-cache` on macOS,
  `$XDG_CACHE_HOME/phren/node-compile-cache` (default `~/.cache/...`) on Linux,
  `%LOCALAPPDATA%\phren\node-compile-cache` on Windows. It saves ~10 ms per
  prompt hook and ~25 ms per MCP start. Mode 0700; phren skips it when the
  folder is not its own or others can write to it. Standalone commands
  (`phren computers`, `phren usage`, ...) never write it. Safe to delete at any
  time; `PHREN_COMPILE_CACHE=off` turns it off.

### Store (all presets)
- `~/.phren/`, the store: projects, `global/`, `profiles/`, `.config/`,
  `.runtime/`, `.sessions/`, `.env` (feature flags), `machines.yaml`,
  `phren.root.yaml`, `phren.SKILL.md`.
- `phren import vault` reads the vault and writes copies and a `.phren-import.json`
  inventory under `<project>/reference/obsidian/<vault-name>-<id>/`. It keeps a Git
  line-ending rule in `<project>/reference/obsidian/.gitattributes` and holds a
  temporary `vault-import-<id>.lock` in the store's `.runtime/` during the import.
- Dreaming, only once enabled or run by hand: `.config/dreaming.json` (global
  settings; a project's live under `config.dreaming` in its `phren.project.yaml`)
  and `<project>/dreams/` (`last-run.json`, one `<runId>.json` per dream,
  `journal.md`). The Hook starts scheduled dreams as a low-priority
  `phren dream run --scheduled` child; `PHREN_DREAMING=off` stops its ticker.
- Inside each store's Git repository, from sync: `refs/phren/backup/<ms>` (the
  pre-merge HEAD whenever local and remote history had both moved, deleted
  after 14 days), `.config/maintenance-writer.json` (which computer rewrites
  generated files), and, when GitHub refuses this computer's SSH key but `gh` is
  signed in, `remote.<name>.url` switched to HTTPS with
  `credential.https://github.com.helper` set to `gh auth git-credential` in the
  store's own `.git/config`.
- `.runtime/citation-states.json`: what daily governance last found for each
  cited finding on this computer (valid, drifted, broken or unverifiable, with
  the check time), keyed by fid, or for a finding without one by a hash of its
  file and its text without metadata comments. Never synced; entries unchecked for 30 days
  are dropped, and it holds at most 5000. Store health reads it for citation
  coverage, and the prompt hook and `search_knowledge` for each citation's state.

- `.runtime/skill-proposals/<scope>/<name>.md` holds local MCP skill proposals
  until the owner approves or rejects them. `phren skills pending` lists their paths.

### Agent settings (all presets: when MCP/hooks enabled)
- `~/.claude/settings.json`, `~/.claude.json`, `mcpServers.phren` and the
  phren hook entries (sibling non-phren entries are preserved).
- VS Code / Cursor / Copilot / Codex MCP + hook config files, only for tools
  that are detected on the machine.

### Home surfaces (managed only)
- `~/.claude/CLAUDE.md`, symlink to `~/.phren/global/AGENTS.md`.
- `~/.claude/skills/*`, symlinks to phren slash-commands, plus
  `~/.claude/skill-manifest.json` and `~/.claude/skill-commands.json`.
- `~/.agents/skills/*`, enabled global folder skill symlinks for Codex, plus
  `~/.agents/skill-manifest.json` and `~/.agents/skill-commands.json`.
- `~/.github/copilot-instructions.md`, `~/.copilot/skills/`, when Copilot is detected.
- `~/.local/bin/{phren,copilot,cursor,codex}`, CLI and session wrappers.
- `~/.phren-context.md`, the machine-alias file.
- `~/.claude/projects/<home-key>/memory/MEMORY.md`, a generated root memory
  pointing at `~/.phren-context.md`, inside Claude Code's own memory directory.
- **Windows:** `%USERPROFILE%\.local\bin` may be added to your user PATH.

These are re-created every SessionStart under `managed` (self-heal). Under
`assisted`/`manual` phren does not create them and does not self-heal them.

### Project repos (managed only: and only for `phren-managed` ownership)
- `<repo>/AGENTS.md`, `<repo>/REFERENCE.md`, `<repo>/FINDINGS.md`,
  `<repo>/CLAUDE.md` (Claude compatibility), and `<repo>/CLAUDE-*.md`, symlinks/managed files.
- `<repo>/.claude/skills/*`, project skill symlinks. A single-file skill (`skills/ql.md`)
  gets a folder holding a `SKILL.md` link to it, the only shape Claude Code loads.
- `<repo>/.git/info/exclude`, phren-managed mirror filenames, under a
  `# phren-managed` marker.

Repo mirroring never overwrites a file you already version-control or authored;
collisions are always preserved. Under `assisted`/`manual`, or for `detached` /
`repo-managed` ownership, phren writes **nothing** into your repos.

## Clean removal

`phren uninstall` removes all phren-owned home wiring, the `~/.local/bin`
wrappers, the per-project repo mirror symlinks, the `# phren-managed`
`.git/info/exclude` lines, and finally the store. It only ever removes symlinks
and entries phren created. User-owned files stay intact.

Switching to a lower-touch preset (`phren preset assisted|manual`) performs the
same teardown for the surfaces the new preset no longer manages.
Generated machine-context and root-memory blocks are removed when leaving
`managed`, and on uninstall. Surrounding user notes, unmarked/incomplete files,
and symlink targets are preserved; a file is deleted only when no user content
remains. Returning to `managed` recreates missing generated files. Relinking preserves root
memory notes before and after the projects block, and adds a new block to an
unmarked file without replacing its contents. Incomplete or reversed project
markers are left untouched.

## Optional iPhone connection: Phren Hook

`phren bridge install` is separate from the memory-store setup. It installs a
standalone helper in `~/.local/share/phren/bridge/versions/<version>`, with a
`current` symlink, `dispatch` entry point, `askpass` helper for `sudo -A` (0700),
and `installed.json` rollback record.
After install or update finishes successfully (and, unless `--no-service` was
passed, the new Hook answers its health check), old version directories are
pruned. The current version and the two most recently staged others, ordered
by directory modification time, stay for rollback. A version still running or
referenced by an installer launch file stays too: the bridge root's `dispatch`,
`dispatch-scoped`, `enroll`, `askpass` and legacy `start.sh`, the LaunchAgent
plist, or the systemd user unit. References must name a complete
`versions/<version>` path segment. Other bridge files and version payloads
are never read for references. Missing or broken `current`, uncertain running
versions, and inspection errors leave versions in place. Cleanup never follows symlinks
inside `versions/`, never runs after a failed install or rollback, and reports
the number removed and allocated bytes freed (measured by `du`) without making
installation fail. The read-only prune plan lists kept versions with their
reasons, directories to remove, and their total allocated bytes.
The root is private (0700); its `hook.sock` and agent-only `agent.sock` are 0600.
`computer-id`, `transcript-positions/` (for each conversation over 8 MB, where its
lines start and a hash of the last 4 KB counted, no text; the newest 256 are kept),
process-bound `bindings/`, per-pane turn records in `turns/`
(last prompt and Stop times, the Stop's final message up to 4000 bytes, for
dispatch returns), `turn-queue.json` (the Hook-held after-turn queue, including
unsent prompt text; finished items retained for 24 hours), bounded `activity.jsonl` and
dispatch returns), a bounded `conversation-search.sqlite` index of settled
conversation text for `/v1/conversations/search` (with SQLite `-wal`/`-shm`
companions and transient `conversation-search-rows/` pieces for rows still being
read), derived `codex-threads/` projections and their state files (with resumable
`.building` files while upgrading old projections to retain turn identities), bounded
`activity.jsonl` and `activity.jsonl.previous`, and `uploads/<conversation>/` remain on that computer.
dispatch returns; a pane's `<pane>.seen.json` beside its record is the
completion a person last marked seen, and `opencode-turns/<session>.json` is
an OpenCode conversation's advancing Stop sequence), bounded `activity.jsonl` and
`activity.jsonl.previous`, and `uploads/<conversation>/` remain on that computer.
Uploads are limited to 8 MiB each (MP4, MOV and M4V videos up to 300 MiB, sent
in parts held under `uploads/<conversation>/.parts/<upload>/` and removed after
24 hours untouched) and 1 GiB total, parts included; uploads older than 14 days
are removed on the next upload. Activity stores status and project metadata,
not conversation text. See [Phren Hook](phren-hook.md).

[Git accounts](git-accounts.md) use private `<bridge>/git-hosts.json` and `<bridge>/git-hosts.json.accounts` (both mode 0600), `git-domains/` for host choices, `git-repositories/` for repository account IDs and `git-disconnected/` for external logins disconnected here. All four live under the local bridge directory.

The optional `<bridge>/gitboy-webhooks.json` and its referenced secret files are
private (0600), local configuration for loopback-only gitboy push sync. No file
means no receiver. Push-sync delivery IDs and listener health outcomes are held
in memory only. The same listener can accept signed GitHub workflow/check
completions for event schedules. The scheduler writes private local
`<bridge>/schedule-runs.jsonl` (bounded runs/decisions and capped, credential-redacted
referenced payload fields) and `<bridge>/schedule-runs.jsonl.deliveries.json`
(hashes of the newest 1000 event delivery IDs). Raw event payloads are not saved.
The Hook keeps each store's local schedule approval fingerprints and a bounded
log of skipped revisions under `<bridge>/schedule-approvals/`.
See [event schedules](schedules.md#event-schedules-hook-capability-scheduleevents).

Phone control of the Mac's own windows is off until the owner runs
`phren mac-windows on` there, which writes private `<bridge>/mac-windows.json`
(0600). While it is on, `<bridge>/mac-windows/sessions.jsonl` (folder 0700, file
0600) holds one audit row per request: session, action, window id, outcome and
error. Typed text is never written, only its character count. The `wincap`,
`wininput` and `winbadge` helpers compile into `<bridge>/native/` beside the
simulator helpers. See [Mac windows](phren-hook.md#mac-windows-on-a-mac).

`phren screen on` lets a paired phone view this Mac's whole screen, and with `--control` use its mouse and keyboard. macOS asks for
the password and root writes `/Library/Application Support/Phren/screen-<uid>.json`
(0644: the switch, the allowed phones' public keys and names); `phren screen off`
removes it, `phren bridge uninstall` only switches it off. The Hook keeps `<bridge>/screen/` (folder 0700, files 0600): `log.jsonl`
(time, phone, view or control), `stopped.json`, `off.json` and `announced.json`. The `screenview`
helper compiles into `<bridge>/native/`. No picture is stored. See
[The whole screen of a Mac](phren-hook.md#the-whole-screen-of-a-mac).

The [studio](studio.md) is off until the owner writes `<bridge>/studio.json`. Then
`<bridge>/studio/jobs/<id>/` (folder 0700, files 0600) holds one job's record,
description, request and picture until the phone deletes it. A phone whose clock is
ahead has its latest signature's time in `<bridge>/owner-proof-marks.json` (0600). The videos stay in
the program's own folders.

The optional `browser` module keeps the Hook's own browser under
`<bridge>/browser/`: `config.json` (owner-edited, optional) and one Chromium
profile per name in `profiles/<name>/` (0700), which holds that browser's
cookies and sign-ins, `policy.json` (owner-edited site lists), `credentials.json` (owner-edited: the password-manager command, no secrets), `audit.jsonl` (0600; one row per browser action with its decision, typed text only as a character count; rotated to `audit.jsonl.1` at 5 MB) and `downloads/` (0700). `phren browser install` adds `playwright-core` to
`<bridge>/node_modules` and Playwright's Chromium to Playwright's own cache.
See [Browser agent](browser-agent.md).

The Hook keeps the shipped conductor instructions at
`<bridge>/conductor/brief.md` (0600). Its agent-only socket returns a bounded
role reminder for the recorded conductor's turn; OpenCode and phren-agent ask through
`POST /conductor-context` on that same private socket, with their PID and root
conversation checked against the live pane. This path starts no turns.

The installer adds `~/Library/LaunchAgents/com.phren.hook.plist` on macOS, or
`~/.config/systemd/user/phren-hook.service` on Linux. Agent callbacks are merged
into `~/.codex/hooks.json`, `~/.claude/settings.json`, and
`~/.copilot/hooks/phren.json`. Claude's callbacks run `<bridge>/current/claude-hook.mjs`,
a small forwarder each version ships beside its `bridge-hook.mjs` so each event
does not load the whole Hook bundle; SessionStart, UserPromptSubmit, Stop and PreCompact
callbacks get a 15 s timeout. Install and update rewrite only Phren's own
entries in those files, including ones an older version wrote, through a
temporary file and rename. `phren bridge rollback` rewrites them again for the
version it returns to. Where an opencode config exists, the installer
also writes `~/.config/opencode/plugins/phren-transcript.js`, which mirrors
opencode sessions into the store's `.runtime/sessions`. Recognized `phren-iphone` and `phren-android` entries in
`~/.ssh/authorized_keys` are migrated to the restricted Phren dispatcher with
PTY support. Other hooks and keys remain intact. Changed settings and key files
receive sibling `.phren-hook-<timestamp>.bak` backups. Codex requires review of
new callbacks in `/hooks`.

### Codex hook trust the Hook carries forward

Codex runs a `hooks.json` callback only while `$CODEX_HOME/config.toml` holds a
matching `trusted_hash` under `[hooks.state."<hooks.json path>:<event>:<group>:<handler>"]`.
The hash covers the command, timeout and matcher, so when install, update,
rollback or a module change rewrites one of Phren's own Codex callbacks (a new
timeout, a new node path, a moved group), the trust the owner gave it would be
lost and every new Codex would open on "Hooks need review". After each of those
runs, whether or not `hooks.json` changed, the Hook updates the `trusted_hash`
line of a Phren callback (or adds its table next to the other `hooks.state`
tables) only when `config.toml` already trusts Phren's callback for that event:
the same command at a timeout Phren has shipped, or the Phren callback that
stood in `hooks.json` before the rewrite. A Phren callback the owner never
trusted still needs review in `/hooks`, and other callbacks are never touched.
The rest of the file is kept as it was, and the write goes through a temporary
file and rename. `PHREN_PRETRUST=off` turns this off too.

### Folder trust for launches the Hook places

Before starting Claude, Codex, or Copilot, the Hook marks certain launch folders
trusted so the agent can start past its folder-trust screen. These include the
resolved folders for dispatches, schedules, and session moves, isolated agent
folders under `<PHREN_PATH>/.runtime/agents/`, and new worktrees. A Claude
launch that carries a brief also trusts `<bridge>/briefs`: Claude asks the same
question for the brief folder it is given with `--add-dir`, and its check covers
the folders below a trusted one. When the owner
chooses a folder on the phone for Claude or Codex, the Hook trusts the resolved
working directory after expanding `~`, resolving symlinks, and checking the
route's allowed directories. Trust applies to the launch folder itself and
excludes the home directory, filesystem roots, and the implicit conductor store
folder.

- Claude: `projects["<folder>"].hasTrustDialogAccepted = true` in
  `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json` (a legacy
  `<config dir>/.config.json` is used when it exists). Only that key is added;
  the write takes Claude's own `<file>.lock`, starts from a fresh read, keeps the
  file's mode and goes through a temporary file and rename. A missing or
  unparsable file is left alone.
- Codex: a `[projects."<folder>"]` table with `trust_level = "trusted"` in
  `$CODEX_HOME/config.toml` (default `~/.codex`), appended when absent or with
  its one `trust_level` line changed. The rest of the file is kept as it was.
- Copilot: the folder appended to `trustedFolders` in
  `$COPILOT_HOME/settings.json` (default `~/.copilot`), the list Copilot's own
  "Yes, and remember this folder" answer keeps. The file is created when
  missing; other settings are kept, and a file that is not a JSON object is
  left alone.

Each write is logged in the store's `.runtime/debug.log`. `PHREN_PRETRUST=off`
in the Hook service's environment turns this off; the launch then reports the
trust screen as before (see [conductor](conductor.md)). Entries stay after
`phren bridge uninstall`; remove them in Claude's `/config` or by editing
`config.toml` or Copilot's `settings.json`.

`phren bridge uninstall` removes its service and callbacks. It retains helper
data, versions, and backups. Remove Phren device keys to revoke SSH access.

### Hook reads from installed agents

The Claude model picker reads the newest
`~/.claude/cache/model-catalog/*-cc.json`, or the same relative path under
`CLAUDE_CONFIG_DIR`. Claude Code owns and refreshes that file. Hook reads the
menu, default and minimum client versions; it does not write the cache. It also
runs `claude --version` to filter models the installed client cannot use.
The built-in menu is the fallback when no usable catalogue is available.

Codex model discovery starts `codex app-server` only to initialize and call
`model/list`. OpenCode discovery runs `opencode models` and reads the default
model from `~/.config/opencode/opencode.json` or `opencode.jsonc`. Model lists
are cached in Hook memory for ten minutes.

The file browser reads regular files only under a checkout the Hook has
discovered and validated. It refuses symlinks and `.git` paths, returns at most
500 directory entries, and caps file content at 2 MiB. Viewing a file writes
nothing to that checkout.

### Optional code and worker state

- `<primary store>/.runtime/session-log-prune.last-run` records the last local
  pruning attempt. Daily background maintenance removes session files in
  `.sessions/` and logs in `.runtime/` (not `.runtime/sessions/`) older than 30
  days, preserving audit and telemetry files, directories and symlinks.
  `phren maintain gc` runs the same pruning by hand plus Git garbage collection,
  without rewriting commit history.
- `<store>/.runtime/topic-cache.json` keeps each project's built-in topics
  under a fingerprint of the files they come from (path, size, mtime), so an
  index rebuild derives them again only for a project whose findings, AGENTS.md
  or reference docs changed. Safe to delete; it is rebuilt.
- `<store>/.runtime/code/<project>.sqlite` holds the rebuildable code index,
  references, declaration fingerprints and last-observed change times. With
  runtime age-out on (retention `budgets.runtimeAgeOut`, off by default), daily
  maintenance removes an index whose recorded checkout no longer exists here or
  is no longer a git checkout, once it has not been rebuilt for
  `budgets.runtimeAgeOutDays` (30), and only after the week described below.
  A removed index returns only when `phren code index` runs on a checkout.
- `<store>/.runtime/packages/` holds optional installed packages, including
  `@phren/code` when it is not linked from the workspace.
- `<store>/.runtime/agent-fanouts/<job id>/` holds each worker's manifest,
  events, stderr, exit record and any `blocked.json` refusal record.
- `<store>/.runtime/agent-fanouts-archive/` holds finished jobs after 24 hours,
  capped at 500 folders. Its size against retention `budgets.fanoutArchiveMB`
  (512 MB) is reported; once runtime age-out is on and past its week, the
  archive sweep also deletes the oldest finished folders past that size, and
  daily maintenance removes folders that finished more than
  `budgets.runtimeAgeOutDays` ago. These directories are local runtime state.
- `<primary store>/.runtime/runtime-age-out.json` records when this computer
  first saw runtime age-out on and whether its week (seven days and seven
  daily store health lines) has passed. Written by daily maintenance while
  age-out is on, removed when it is off; local runtime state, never synced.
- `<store>/.runtime/recall-trace.jsonl` holds one line per prompt the prompt hook
  saw: the start of the prompt (160 characters), its keywords, which memories
  passed or failed the relevance floor and why, what was injected (with the id
  clanker mode printed for it), or why nothing was. Kept to the newest 5,000
  lines once it passes 4 MB; local runtime state, never synced.
- `<store>/.runtime/memory-detail-opens.jsonl` holds one line per
  `get_memory_detail` call made in a Claude Code session: the time, the session
  id Claude Code gives the MCP server and the id fetched. Daily store health
  pairs it with the trace to count the clanker ids a session opened. Kept to the
  newest 5,000 lines once it passes 1 MB; local runtime state, never synced.
- `<primary store>/.runtime/store-health.jsonl` holds daily counts of findings,
  citations (with the share checkable on this computer), review entries for this computer's stores, primary runtime
  file sizes by folder and by class (code indexes, fanout archive, live fanouts,
  sessions, packages, logs, other), the components over their budgets and what
  each budget stops, what runtime age-out removed or would remove, and the last
  24 hours of recall counts, including how many clanker ids were injected and
  how many of those the same session opened. Kept to the newest 400 lines; local runtime state,
  never synced.
- `<store>/.sessions/recall-seen-<session>.json` holds, for one session, how
  many prompts the prompt hook has answered and a short hash of each memory
  bullet it injected in the last 12, so it does not inject them again. Removed
  when Claude Code compacts or clears that conversation, and swept once it is
  a day old.
- OpenCode's mirrored session event logs can have a `.preview.json` sidecar in
  `<store>/.runtime/sessions/`, holding temporary live reply text for Hook.
  An interactive phren agent writes the same sidecar beside its event log in
  `<store>/.sessions/` while a reply streams, and removes it once the reply is
  logged. Sidecars and staging files a killed agent left there are removed
  when the next interactive session starts, once they are 30 minutes old.
- Conductor origin aliases live only in memory on dispatch operations already
  in flight at hand-over. They expire when those operations finish; conductor
  changes remove aliases pointing elsewhere. The Hook ignores legacy
  `<bridge>/dispatch-origin-handovers.json` files.
- `<bridge>/dispatches/` holds dispatch receipts without prompt text;
  `<bridge>/idempotency/<sha256>.json` (0600) holds each local dispatch
  idempotency key's dispatch id for 30 days; a keyed gitboy dispatch gets
  `<bridge>/clones/<dispatch id>/` and its managed
  `<bridge>/clones/<dispatch id>.gitconfig` (0600), plus
  `<clone git dir>/phren-agent-token` (0600); all three are removed when it
  closes or finishes, or on reconciliation after seven days;
  on the computer that runs a dispatched Claude or Codex worker (or a
  scheduled run), `<bridge>/briefs/<id>/` holds its brief (`brief.md`, 0600)
  and what the worker's hooks reported (`arrival.json`), kept seven days and
  at most 256. A brief is written in `<bridge>/briefs-staging/` first and
  renamed into `briefs/`, so that folder is empty between launches. A session
  moved to another agent gets a brief folder of its own, named by the move id,
  which also holds the full hand-off (`handoff.md`); the move's record
  (`<bridge>/moves/<id>.json`: the old and new targets, harnesses, hand-off
  path and outcome, no prompt text) is kept seven days and at most 256.
  A move to another computer saves its launch intent, redacted, as
  `<bridge>/move-intents/<id>.json` (0600) for the destination to pull; a
  summary-by-target move there also saves the whole conversation as
  `<bridge>/move-intents/<id>.conversation.md` (0600, at most 2,000,000
  characters). The next pass over the moves removes both once the move has
  moved or failed, an hour after they were written if the move has no record
  file at all, and after seven days in any case; a half-written file a crash
  left behind goes after an hour. The destination puts its copy in the new
  agent's brief folder (`<bridge>/briefs/<id>/conversation.md`), which goes with
  that folder;
  `<bridge>/codex-servers/<id>/` (0700) holds one Codex pane's Phren-owned
  app-server: its socket (`app.sock`), its registry record (`server.json`: the
  pane, process id, thread id, folder and last turn state, no prompt text) and
  its stderr (`server.log`). The Hook removes the folder when the server exits
  or stops it when its pane closes;
  `<bridge>/opencode-panes/<server>%2F<pane>.json` (0600, in a 0700 folder)
  records each OpenCode pane the Hook launched with its own server: port,
  server password, process id, folder and launch settings. An entry is removed
  once its process is gone. The pane's shell also keeps
  `OPENCODE_SERVER_PASSWORD` and `PHREN_OPENCODE_PORT` in its environment.
  Under tmux the password is also on the `tmux respawn-pane -e` command line
  for the moment that command runs. This is accepted: the reader would have to
  be the same user, the server listens only on 127.0.0.1, and the password
  lives only as long as that OpenCode process;
  `<bridge>/opencode-sessions/<session>.events.jsonl` (0600) is an OpenCode 2
  conversation written out as the event log the 1.x plugin wrote, with its
  `.preview.json` while an answer is streaming. The Hook reads it from
  OpenCode 2's own background service, whose address and password it takes
  from `~/.local/state/opencode/service.json` (OpenCode's file, read only);
  nothing about the service is written to the registry above;
  `<bridge>/conductor.yaml` holds standing grants and `<bridge>/hooks.yaml`
  holds the verified peer directory until migration. After migration,
  `<bridge>/computer-store` points to the private store whose synced
  `computers.yaml` holds names, aliases, connection details, public host
  keys and removed pins.

A Code note ("Remember this about …") writes a finding linked to that function or type to the selected store before
optional agent delivery. Browsing the index itself does not edit source files.

### On the iPhone

Local notification preferences and the hashed approval-ID ledger stay in app
data. The ledger stores no prompt text. Schedule reminders and displayed alert
text are registered with the phone's notification center. Failed-worker
dismissals and view preferences also stay on that device. These do not add
files to the synced store or require a notification relay.

### Conductor hand-offs

CI submission registration creates the private `<bridge>/ci-handoff.key`
(mode 0600). The Hook signs short-lived submission tokens and verifies scoped
Gitboy gateway requests with this key. Gitboy keeps the opaque token with the
run attempt. The Hook saves redacted CI reports in the hand-off queue.

Conductor hand-offs retain private `<bridge>/hand-offs/<deliveryId>.json`
records (prompt, target, terminal binding and outcome) for restart recovery
and deduplication. Settled records are pruned after 7 days and the directory
is capped at 512 records; queued ones stay until delivered. They are not
synced into the memory store.

Conductor finish supervision also writes `<bridge>/worker-reports/*.json`
(PR evidence bound to turns), `<bridge>/closed-workers/*.json` (intentional
closure tombstones), `<bridge>/integrator.json` (the chosen session target), and
`<bridge>/owner-inbox.json` (open and resolved owner items, with a transient
`.lock` file and temporary file for locked atomic updates).
`<bridge>/owner-inbox.json.reopened` records same-ID reopens under that lock so
they cannot trigger alerts. `<bridge>/owner-inbox.json.meta` records which open
items block work and when an add last repeated one. `<bridge>/owner-inbox-push.json` keeps candidates
and per-device receipts until the candidate deadline. These private, local
files do not sync into the memory store.

Dispatched and scheduled workers are tracked in `<bridge>/jobs.json`: one
record per worker (owning pane, session, harness, label, start time and, once
the process table shows it, the worker's process group). The resources report
uses it to name the agent a heavy process belongs to, and `POST
/v1/jobs/cleanup` ends only a registered process group whose pane is gone and
whose lease has passed. The file is private and does not sync either.

### Forge issues

Issue references for dispatched work are stored in `<bridge>/dispatch-issues/`. The Hook records PR link attempts under `<bridge>/issue-pr-links/` to prevent duplicate comments after retries.

### Command approval policy

`<bridge>/approval-rules.json` (0600) retains up to 2,048 signed owner add,
set-enabled and revoke operations, at most 128 current rules. Every load verifies
signatures against restricted phren-iphone keys in `~/.ssh/authorized_keys`;
management does not enroll keys. Disabled/revoked/expired rules cannot restrict
later requests. Missing or broken policy preserves the ordinary approval flow;
Settings reports load failures. Rules only ask or deny and never automatically
approve. No automatic approval audit file is written. Same-user storage is not
rollback protected; tampering can remove restrictions only back to baseline.

### Agent provider settings

`phren-agent` reads optional connector overrides from
`~/.phren-agent/providers.json` (`PHREN_AGENT_PROVIDERS_CONFIG` can relocate it).
It writes model metadata only to `~/.phren-agent/model-catalog.json` and stores
the last provider/model/effort per checkout in `~/.phren-agent/settings.json`.
Existing Codex model cache and OpenCode API-key connections are read in place;
no credentials are copied to the model cache. See [provider config](agent-providers.md).
`phren model-server set` writes `model-server.yaml` (address and computer name) beside
`computers.yaml` in the private store, or in `<bridge>` without one. `<bridge>/model-server-key.json`
(mode 600) holds this computer's optional key and `<bridge>/model-server-state.json` the models last
served; neither is synced. `phren model-server off` removes the address and the list.
