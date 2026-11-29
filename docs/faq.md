# Phren FAQ

## I don't want phren symlinking into ~/.claude or managing my skills. Can I turn that off?

Yes — pick a lower-touch **management preset**. Phren ships three:

- **managed** (default) — the full experience: MCP + hooks + `~/.claude/CLAUDE.md` and skills symlinks + `~/.local/bin` wrappers + repo mirroring, re-healed every session.
- **assisted** — hooks and MCP stay on (you keep context injection, auto-capture, and store git sync), but phren **never writes outside its own store and your agent's settings**. No AGENTS.md symlink, no skills symlinks, no wrappers, no self-heal. It prints a snippet so you can reference `global/AGENTS.md` and skills from your own files (re-print with `phren snippet`).
- **manual** — phren runs as an MCP server only. No hooks, no automations, no auto-commit. A pull-based knowledge base your agent calls on demand.

Set it at install with `phren init --preset assisted` (or `manual`), switch anytime with `phren preset assisted`, and see exactly what phren touches on your machine with `phren status`. Full path-by-path breakdown: [footprint.md](footprint.md).

Individual capabilities can still be fine-tuned via `install-preferences.json` (they override the preset), and the `PHREN_FEATURE_*` env flags always win at runtime.

## How is this different from just using AGENTS.md?

`AGENTS.md` loads the entire file on every prompt. If your file is 2,000 tokens, you pay 2,000 tokens every single time, whether the content is relevant or not. With five agents running in parallel, that's 10,000 tokens of context before anyone types a word.

Phren searches what you wrote and injects only what matches the current prompt. By default it targets roughly 550 tokens with `PHREN_CONTEXT_TOKEN_BUDGET`, regardless of how large your knowledge base grows. You can run more agents in parallel for the same cost, and they're not reading noise.

`AGENTS.md` is also static. Phren learns as you work. Every bug traced, every decision made, every pattern discovered gets saved automatically. The next session starts with that knowledge already in context.

## Does this slow down my prompts?

Usually not on a warm local repo. The hook runs locally: keyword extraction, FTS5 search, and context injection all happen against a local SQLite index with no network calls in the default path. On a healthy warm cache it is often fast enough that you will barely notice it, but the exact latency depends on corpus size, filesystem speed, and whether semantic retrieval is enabled.

The main exceptions are the first prompt in a session, where `SessionStart` pulls the phren repo from git, and very large or slow filesystems, where index work can become noticeable. On a fast connection the pull is often under a second; on a slow connection it can be a few seconds. This is configurable. You can disable the auto-pull if you prefer to sync manually.

## What happens when I run multiple agents at the same time?

They all read and write the same `~/.phren` directory. Concurrent reads are safe. Writes are serialized within a process by file locks; cross-process synchronization happens at the git layer.

In practice: an agent on Codex hits a pitfall and saves a finding. On the next git pull cycle, a Claude Code session on a different machine has it in context. No coordination code, no message passing. It's just a shared git repo.

Periodic checks are off by default. Enable them with `phren config pull-interval 60` to check shared Git stores every minute while an MCP server is running, sharing one check per store across clients. A check compares the remote commit; only changed refs are fetched, and only clean fast-forwards are applied. Use `phren config pull-interval 600` for ten minutes or `phren config pull-interval off` to stop periodic checks on this machine. Pulled content refreshes the memory index and existing managed skill/instruction mirrors. The manual preset and project-local installs do not poll by default, and a closed MCP server does not run a timer. SessionStart/Stop hooks keep their existing sync behavior.

The one rough edge is heavy concurrent writes on the same machine. If two agents are pushing at exactly the same moment you can get a push conflict or a locally saved commit that has not been pushed yet. Phren retries transient git failures, merges remote commits with union handling for safe markdown conflicts, and surfaces remaining failures in status, shell, and web UI. Under extreme parallelism, think of Phren as eventually consistent rather than strongly coordinated.

## What failure modes should I expect?

The common ones are boring infrastructure issues, not mystery behavior:

- No remote configured: auto-save still commits locally, but nothing syncs across machines until you add a remote.
- Which machine wrote a change: every commit Phren makes in the store ends with the machine's name in brackets (`phren: demo(findings) [Desk]`), so `git log --oneline` in the store shows it.
- Push failed: the commit stays local and Phren records the last sync error so `phren status`, shell, and web UI can show it.
- Hooks disabled or stale: retrieval stops, but your files are still there; rerun `phren init` or re-enable hooks with `phren hooks-mode on`.
- Stale index: search quality drops until the next rebuild; `phren doctor` and `phren status` will flag index trouble.
- Review queue growth: trust filtering is catching too much low-signal or stale content, which usually means your findings need pruning or governance thresholds need adjustment.
- Governance lockout: if access control blocks a write, nothing is silently discarded; check `.config/access-control.json`, `.runtime/access-control.local.json`, and actor identity (`PHREN_ACTOR` / OS user).

## How does trust decay work?

Every finding has a confidence score. The score degrades over time in four steps:

| Age | Cited entry | Uncited entry |
|-----|-------------|---------------|
| 0–30 days | 1.00 | 0.80 |
| 31–60 days | 1.00 | 0.80 |
| 61–90 days | 0.85 | 0.68 |
| 91–120 days | 0.65 | 0.52 |
| 120+ days | 0.45 | 0.36 |

Entries below 0.35 are suppressed entirely and move to the review queue instead of being injected. Entries with file/line/commit citations hold their score longer than uncited ones. A cited entry is one whose citation names a repo, file or symbol; a finding saved with only its `created_at` time counts as uncited.

Pin a truth only when the owner explicitly asks to remember a standing rule permanently. Truths are injected every session and never decay. Save decisions, current policies and workarounds with `add_finding`. Use `phren truths <project>` or `get_truths` to list pins.

Run `phren maintain review-truths [project] [--days <n>]` to list pins older than 90 days by default, plus text that looks dated or temporary. Entries with no recorded pin date are checked for temporary wording. Review includes attached stores and shows project references such as `team/project`. Use those references with `phren truths` and `phren unpin` to target the same store. To demote a truth, save its text with `phren add-finding` and confirm the save before running `phren unpin <project> "<exact truth>"`.

All thresholds are configurable via `phren config policy`.

## How do I use the web UI?

```bash
phren web-ui
```

Opens a browser-based interface at `localhost:3499` (configurable with `--port`). The review queue is read-only there: use it to inspect flagged entries and inspect project memory without starting an agent session.

You can filter by machine, model, and project. Useful when you're running agents across multiple machines and want to triage what each one produced.

Inside a project, the `Reference` tab shows three buckets side by side:

- project topics from `topic-config.json`
- suggested topics inferred from project language
- other hand-written docs under `reference/`

From that tab you can:

- read topic docs under `reference/topics/<slug>.md`
- add, edit, or delete project-owned topics
- adopt a suggested topic with one click
- run a safe reclassification pass that moves legacy auto-generated `reference/*.md` topic docs into `reference/topics/` while leaving hand-written docs alone

If a project has never customized topics, the UI shows a starter-topics banner. Saving topics in the UI writes `topic-config.json` and creates the matching topic docs immediately so they are visible before the next archive cycle.

The terminal shell (`phren`, then press `m`) exposes the same review queue for inspection if you prefer staying in the terminal.

Security defaults for `phren web-ui`:
- loopback-only bind (`127.0.0.1`)
- random per-run auth token
- CSRF token required for mutating routes
- CSP and anti-framing headers enabled

## What gets saved automatically vs what do I save manually?

**Automatic:**
- Findings added via `add_finding` MCP tool (agents call this when they discover something worth saving)
- Session state committed and pushed by the Stop hook after every response

**Manual:**
- Running `/phren-consolidate` when findings pile up and you want patterns surfaced
- Running `phren maintain govern` to queue low-value or stale entries for review
- Pinning findings that should never decay

In practice, well-configured agents save findings automatically as they work. You review the queue periodically to keep quality high, and run consolidation intentionally when the findings file starts to get repetitive.

## How do finding lifecycle and contradictions work?

Findings have explicit lifecycle and editing operations:
- `supersede_finding`: mark older guidance replaced by newer guidance
- `retract_finding`: invalidate a finding with a reason
- `resolve_contradiction`: resolve status between conflicting findings
- `get_contradictions`: list unresolved contradicted findings
- `edit_finding`: edit a finding in place while preserving inline metadata (lifecycle state, citations, timestamps)

Lifecycle metadata stays attached to finding entries, so history remains auditable instead of being silently deleted.

## What is finding impact scoring?


## How does cross-session resume work?

`session_start` surfaces those checkpoints so agents can resume quickly.  
`session_history` gives list/drill-down access to prior sessions and artifacts.

## How do I add a new project?

For an existing repo:

```bash
cd ~/code/my-project
phren add
```

Phren bootstraps `~/.phren/my-project/` and adds it to your active profile. If you just open a session in an untracked repo, phren tells the agent to ask whether you want to add it.

For a brand-new project scaffold inside Claude:

```bash
/phren-init my-project
```

Project setup note:
- `phren add` is the canonical path for existing repos.
- Shared vs project-local setup is covered in `docs/llms-install.md` and `docs/ide-setup.md`.
- Governance behavior and review flows are documented in `docs/governance.md`.

## Does phren require MCP?

No. MCP is recommended. It gives agents ten tools by default (the `core` profile), with the full 59 one call away through `phren_admin` or the `full` profile, for reading and writing memory directly. But phren also works in hooks-only mode, where context injection still happens automatically via the prompt hook. The simpler default story is still markdown + git + local FTS5; semantic and LLM-assisted paths are optional layers, not prerequisites.

```bash
phren init --mcp off
```

Toggle anytime:

```bash
phren mcp-mode on
phren mcp-mode off
```

## How do I preview init changes without writing files?

```bash
phren init --dry-run
```

Prints what would be created or updated and exits without touching anything.

## Which agents are supported?

Claude Code, GitHub Copilot CLI, Cursor, VS Code Copilot, and OpenAI Codex.

- Shared mode configures user-scoped integrations for Claude Code, VS Code, Copilot CLI, Cursor, and Codex.
- Project-local mode configures VS Code workspace MCP only.
- Claude gets full native lifecycle hooks (`SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`) plus MCP.
- Copilot CLI, Cursor, and Codex get generated hook configs plus session wrappers, in addition to MCP config.

## Which platforms are supported?

Linux is the primary validation path. macOS and Windows are supported, with explicit config-path handling for their user-home layouts and MCP config locations. Current integration details live in `docs/ide-setup.md`.

## How are skills resolved when names or aliases collide?

Skill resolution precedence is project scope over global scope. Disabled skills remain on disk but are hidden from active mirrors. Alias/command collisions are flagged and left unregistered in generated command outputs.

Edits submitted through MCP or the VS Code skill editor wait for owner approval.
Run `phren skills pending` to find and review the proposal file, then
`phren skills approve <name>` to apply it or `phren skills reject <name>` to
discard it. Add `--project <name>` for project skills.

Generated skill artifacts:
- `.claude/skill-manifest.json`
- `.claude/skill-commands.json`

## Is telemetry on by default?

No. Telemetry is opt-in and local-only.

```bash
phren config telemetry on
```

Stats are stored in `.runtime/telemetry.json`. No external reporting is sent by default.

## Where does phren store data?

Shared mode stores data in `~/.phren` by default. Set `PHREN_PATH` to use a custom shared root.

```bash
PHREN_PATH=/path/to/my-phren phren init
```

Project-local mode stores data inside the repo:

```bash
cd /path/to/repo
phren init --mode project-local
```

That creates `<repo>/.phren` and keeps the install repo-local.

## What does uninstall remove?

`phren uninstall` now removes the active install, not just the agent config.

- Shared mode: removes Phren MCP/hooks/config plus the active Phren root and machine alias.
- Project-local mode: removes `<repo>/.phren` and the workspace MCP entry from `.vscode/mcp.json`.

If you want to preserve data, export or back up the root before uninstalling.

## How do I navigate the shell?

```bash
phren
```

Opens the interactive shell. Single-key navigation:

| Key | View |
|-----|------|
| `p` | Projects |
| `l` | Findings |
| `m` | Review Queue |
| `s` | Skills |
| `k` | Hooks |
| `h` | Health |
| `/` | Filter current view |
| `:` | Command palette |
| `?` | Help |
| `q` | Quit |

Press `?` for the full keybinding reference inside the shell.

## How do I share phren with my team?

Create a team store — a shared git repo that holds findings and skills visible to everyone who joins it:

```bash
phren team init my-team --remote git@github.com:org/phren-team.git
phren team add-project my-team my-project
```

Teammates join with:

```bash
phren team join git@github.com:org/phren-team.git
```

Team stores sync via git just like your personal store. Findings saved to a team store show up in every member's context injection.

## What's the difference between profiles and stores?

**Profiles** filter which projects you see on a given machine. If you have 20 projects but only work on 5 on your laptop, a profile limits the active set. Profiles are local to your machine.

**Stores** are where the data lives. Your personal store is `~/.phren`. A team store is a separate git repo (e.g. `~/.phren/.stores/my-team/`) that multiple people push to. You can have a personal store and multiple team stores at the same time. Profiles and stores are orthogonal — profiles control visibility, stores control ownership and sharing.

## Can I have multiple team stores?

Yes. Each team store is a separate git repo. You might have one for your backend team and another for a cross-functional project. Register as many as you need:

```bash
phren team init backend-team --remote git@github.com:org/backend-phren.git
phren team init platform-team --remote git@github.com:org/platform-phren.git
```

Run `phren team list` to see all registered stores and their sync status.
