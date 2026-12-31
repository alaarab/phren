# Command reference

Every `phren` command, by what you want to do. `phren help <topic>` and `phren <command> --help` print the same
usage lines. `phren` alone opens the [shell](shell.md).

Commands of a [module](modules.md) that is off say so, and name the command that turns it on. Quote text that contains spaces.

## Set up

| Command | What it does |
| --- | --- |
| `phren init [--advanced] [--preset managed\|assisted\|manual] [--mode shared\|project-local] [--machine <n>] [--profile <n>] [--dry-run] [-y]` | Set up phren |
| `phren quickstart` | Quick setup: init + project scaffold |
| `phren verify` | Check init completed OK |
| `phren update [--refresh-starter]` | Update to latest version |
| `phren uninstall [--yes]` | Remove phren config and hooks |
| `phren preset [status\|managed\|assisted\|manual] [-y]` | Set the management preset (how much phren wires up) |
| `phren snippet` | Print the self-wiring snippet for assisted/manual presets |
| `phren mcp-mode [on\|off\|status]` | Toggle MCP integration |
| `phren hooks-mode [on\|off\|status]` | Toggle hook execution |
| `phren profile list` | Show profiles and the current selection |
| `phren profile switch <name>` | Map this machine to a profile |
| `phren modules list [--profile <name>]` | Show effective enablement and source |
| `phren modules enable <name> [--profile <name>]` | Enable a module |
| `phren modules disable <name> [--profile <name>]` | Disable a module, preserving its data |

`quickstart` is `init` plus a first project. `profile switch` changes which profile this computer uses;
to change what a profile holds, use the shell's `:profile add-project` ([shell](shell.md#infrastructure)).
A disabled module keeps its data. Run `phren init` and restart the MCP server and the Hook after
a change. Modules: [modules.md](modules.md). Presets: [footprint.md](footprint.md).

## Projects

| Command | What it does |
| --- | --- |
| `phren add [path] [--ownership <mode>]` | Register a project |
| `phren projects list` | List all tracked projects |
| `phren projects configure <name> [--ownership <mode>] [--hooks on\|off]` | Update per-project settings |
| `phren projects remove <name>` | Remove a project |
| `phren projects export <name>` | Print a project as JSON |
| `phren projects import <file>` | Import a project from a JSON file |
| `phren projects archive <name>` | Hide a project from the active index |
| `phren projects unarchive <name>` | Restore an archived project |
| `phren import vault <dir> --project <name> [--dry-run] [--prune]` | Import Obsidian notes as project reference docs |
| `phren export vault <dir> [[--project <name>]... [--dry-run] \| --force-unlock]` | Export findings and fragment links to an Obsidian vault |

`archive` renames the project's folder to `<name>.archived` and takes it out of search; nothing is deleted.
`projects export` prints JSON that `projects import` reads. Obsidian: [obsidian.md](obsidian.md).

## Search and look

| Command | What it does |
| --- | --- |
| `phren search <query> [--project <name>] [--type <type>] [--limit <n>] [--all] \| phren search --history \| phren search --from-history <n>` | Search what phren knows |
| `phren status` | Health check |
| `phren doctor [--fix] [--check-data] [--agents] [--parity]` | Diagnose and repair |
| `phren shell [--view <view>] [--project <name>] [--here]` | Interactive memory shell |
| `phren web-ui [--port <n>] [--no-open]` | Open the knowledge graph |
| `phren graph [--project <name>] [--limit <n>]` | Fragment knowledge graph |
| `phren graph link <project> <finding> <fragment>` | Link a finding to a fragment |
| `phren search-fragments <query>` | Search the named-fragment graph |
| `phren related-docs <entity>` | Find docs that share fragments with an entity |
| `phren sessions [session-id]` | List recent sessions |
| `phren session-context` | Current session state |

A fragment is a named thing, such as a library or a concept, that several findings mention.
`graph` lists fragments, `search-fragments` finds them by name and `related-docs` lists the documents
that mention one. `search --history` numbers your last searches and `--from-history 2` repeats the second.
Superseded and retracted findings are left out of `search`. More: [shell](shell.md), [memory viewer](graph-viewer.md).

## Findings, truths and notes

| Command | What it does |
| --- | --- |
| `phren add-finding <project> "<insight>"` | Tell phren what you learned |
| `phren finding list <project>` | List findings |
| `phren finding add <project> <text>` | Add a finding |
| `phren finding remove <project> <text>` | Remove a finding |
| `phren finding supersede <project> <text> --by <replacement>` | Replace outdated guidance |
| `phren finding retract <project> <text> --reason <reason>` | Retract a finding |
| `phren finding contradictions [project]` | List contradictions |
| `phren finding resolve <project> <a> <b> <keep_a\|keep_b\|keep_both\|retract_both>` | Resolve a contradiction |
| `phren promote <project> <finding> --to <store>` | Copy a finding from personal to a team store |
| `phren truths [project]` | Show pinned truths for a project |
| `phren pin <project> "<truth>"` | Pin an explicitly requested standing rule |
| `phren unpin <project> "<exact truth>"` | Remove an exact pinned truth |
| `phren note add <project> "<text>" [--date YYYY-MM-DD]` | Add a daily note |
| `phren note list <project> [--date YYYY-MM-DD]` | List notes |
| `phren note edit <project> <nid> "<text>"` | Edit a note |
| `phren note remove <project> <nid>` | Remove a note |
| `phren note promote <project> <nid> [--type <type>]` | Promote a note to a finding |
| `phren review [project]` | Show review queue |
| `phren review approve <project> <text>` | Approve a queued item |
| `phren review reject <project> <text>` | Reject a queued item |

`supersede` and `retract` keep the old text and its history; `remove` deletes it. `<text>` may be the beginning
of a finding. A truth is a standing rule that every session sees, so pin few of them. Notes are searchable but reach
no prompt until you promote one. Lifecycle: [FAQ](faq.md#how-do-finding-lifecycle-and-contradictions-work).
Review queue: [governance](governance.md#the-review-queue-what-approve-and-reject-actually-do).

## Issues and the owner inbox

| Command | What it does |
| --- | --- |
| `phren issue list [--repo <ref>]... [--project <p>] [--state open\|closed\|all] [--assignee me\|<user>] [--label <label>] [--search <text>] [--limit <n>] [--json]` | List open issues across one or more repositories |
| `phren issue show <ref> [--json]` | Show one issue with its body and checklist |
| `phren issue new (--repo <ref>\|--project <p>) --title <title> [--body <text>] [--check <step>]... [--label <label>]... [--json]` | Open an issue, optionally with a checklist |
| `phren issue edit <ref> [--title <title>] [--body <text>] [--check-done <n>]... [--check-add <step>]... [--json]` | Change an issue's title, body or checklist |
| `phren issue claim <ref> [--release] [--json]` | Assign an issue to you for this computer, or release it |
| `phren issue comment <ref> <text> [--json]` | Post one comment on an issue |
| `phren issue close <ref> [--comment <text>] [--json]` | Close an issue, optionally with a comment |
| `phren owner-inbox [list [--all] [--actions] [--computer <name>] \| add <title> [--computer <name>] [--project <slug>] [--id <uuid>] [--command <text>] [--pr <url>] [--issue domain/owner/name#N] [--key <key>] [--blocks] [--recommend <sentence>] [--action reply\|open\|run --label <button>] [--reply <answer>] [--session <id>] [--url <https url>] [--folder <path>] [--confirm] \| resolve <id> [--computer <name>] [--resolution <text>] [--if-updated-at <timestamp>]]` | List, add and resolve what waits on the owner |

Details: [issues.md](issues.md) and [owner inbox](conductor.md#owner-inbox).

## Skills and lifecycle hooks

| Command | What it does |
| --- | --- |
| `phren skills list [--project <name>]` | List installed skills |
| `phren skills add <project> <path>` | Copy a skill into a project |
| `phren skills show <name> [--project <name>]` | Show skill content |
| `phren skills edit <name> [--project <name>]` | Open the skill in your editor |
| `phren skills resolve <project\|global>` | Print resolved skill manifest |
| `phren skills doctor <project\|global>` | Diagnose skill visibility |
| `phren skills sync <project\|global>` | Regenerate skill mirror |
| `phren skills enable <project\|global> <name>` | Enable a disabled skill |
| `phren skills disable <project\|global> <name>` | Disable a skill without deleting |
| `phren skills remove <project> <name>` | Remove a skill |
| `phren skills pending` | List skill proposals for review |
| `phren skills approve <name> [--project <name>]` | Apply a pending skill proposal |
| `phren skills reject <name> [--project <name>]` | Discard a pending skill proposal |
| `phren detect-skills [--import]` | Find untracked skills in ~/.claude/skills/ |
| `phren hooks list [--project <name>]` | Show hook status per tool |
| `phren hooks show <tool>` | Show hook configuration |
| `phren hooks edit <tool>` | Edit hook configuration |
| `phren hooks enable <tool>` | Enable hooks for a tool |
| `phren hooks disable <tool>` | Disable hooks for a tool |
| `phren hooks add-custom <event> <cmd\|--webhook url>` | Add a custom hook |
| `phren hooks remove-custom <event>` | Remove custom hooks |
| `phren hooks errors [--limit <n>]` | Show recent hook errors |

`skills resolve` prints which skill wins when a project and the global folder both have one of that name, and
`skills doctor` checks that agents can see it. An agent's proposed skill waits in `skills pending` until you approve it.
`<tool>` is `claude`, `copilot`, `cursor` or `codex`.

## Configuration

| Command | What it does |
| --- | --- |
| `phren config show [--project <name>] [--diff] [--json]` | Show current config |
| `phren config policy [get\|set ...]` | Retention, TTL, confidence, decay |
| `phren config workflow [get\|set ...]` | Risky-memory thresholds |
| `phren config proactivity [level] [--scope base\|findings]` | Auto-capture level; --scope limits it to findings |
| `phren config proactivity.findings [level]` | Findings-only auto-capture level |
| `phren config finding-sensitivity [lvl]` | Set finding capture sensitivity |
| `phren config index [get\|set ...]` | Indexer include/exclude globs |
| `phren config access [--project <name>] [get\|set ...]` | Manage access lists |
| `phren config dreaming [--project <name>] [get\|set --key=value ...\|unset key ...]` | Configure memory reorganization |
| `phren config llm [get\|set model\|endpoint\|key]` | Configure semantic deduplication and conflicts |
| `phren config account-failover [on\|off]` | Continue a rate-limited worker on another account |
| `phren config synonyms <list\|add\|remove> <project> [term] [synonyms]` | Manage learned synonyms |
| `phren config project-ownership [mode]` | Default ownership for new projects |
| `phren config machines` | Registered machines |
| `phren config profiles` | Profiles and projects |
| `phren config telemetry [on\|off\|reset]` | Opt-in usage telemetry |
| `phren config mcp-profile [lean\|small\|core\|full\|default] [--harness claude\|codex\|opencode] [--size small\|standard\|large]` | Choose visible tools and automatic context by harness and model size |
| `phren config clanker [on\|off]` | Compact id/title/keyword rows from the hook and search/list tools; full text by id |
| `phren config pull-interval [seconds\|off]` | Periodic MCP remote checks (default: off; 0 disables) |

Most settings can be overridden for one project with `--project <name>`.

- `config show --diff` lists only what differs from the defaults.
- `config finding-sensitivity` takes `minimal`, `conservative`, `balanced` (default) or `aggressive`. It sets how picky
  agents are about what to save, and how many findings one session may add.
- `config llm set` saves nothing. It prints the `PHREN_LLM_*` line to put in your shell or in `~/.phren/.env`.
  See [LLM integration](environment.md#llm-integration).
- `config synonyms` teaches search that two words mean the same in one project.
- `config project-ownership` sets whether new projects are `detached` (default), `phren-managed` or `repo-managed`.

More: [governance](governance.md#configuration-reference), [profiles for MCP tools](api-reference.md#choosing-a-profile),
[dreaming](dreaming.md#configuration), [continuing on another account](accounts.md#choosing-an-account-and-continuing-on-another-signed-in-account).

## Upkeep

| Command | What it does |
| --- | --- |
| `phren maintain govern [project] [--dry-run]` | Queue stale memories for review |
| `phren maintain prune [project] [--dry-run]` | Delete expired entries |
| `phren maintain consolidate [project] [--dry-run]` | Deduplicate findings |
| `phren maintain summarize [project] [--llm] [--force]` | Write what each topic archive amounts to, and what phren knows per project |
| `phren maintain review-truths [project] [--days <n>]` | List old or temporary truths for review (default: 90 days) |
| `phren maintain extract [project]` | Mine git/GitHub signals |
| `phren maintain gc [--dry-run]` | Run git gc and prune old session files and logs; pruning also runs daily |
| `phren dream run [--project <p>] [--dry-run] [--apply\|--propose] [--force] [--json]` | Run a dream now |
| `phren dream apply <runId> [--project <p>] [--only <n,m,...>] [--reject\|--resolve <applied\|rejected>] [--reason <text>] [--json]` | Apply, reject or resolve proposals from a stored run |
| `phren dream status [--project <p>] [--limit <n>] [--json]` | Dream timing and proposal acceptance by operation |
| `phren dream log [--project <p>] [--limit <n>] [--json]` | Read the dream journal |
| `phren dream eval [--real] [--model <m>] [--json]` | Score the dream engine on its fixture store |
| `phren consolidation-status` | Report findings consolidation health |
| `phren quality-feedback` | Inspect injected-memory feedback |

Run `govern`, `prune` and `consolidate` with `--dry-run` first. `consolidation-status` shows how many entries each
project gained since the last consolidation. `quality-feedback --key=<entry-key> --type=helpful|reprompt|regression`
records whether an injected memory helped. Dreaming: [dreaming.md](dreaming.md).

## Stores and teams

| Command | What it does |
| --- | --- |
| `phren store list` | List registered and accepted stores |
| `phren store accept [path]` | Accept a walk-up store on this computer |
| `phren store forget <path>` | Revoke acceptance on this computer |
| `phren store identity [--create]` | Read or explicitly register this store's portable identity |
| `phren store add <name> --remote <url>` | Add a team store |
| `phren store remove <name>` | Remove a store (local only) |
| `phren store sync` | Pull and push all stores |
| `phren store activity [--limit N]` | Recent team findings |
| `phren store subscribe <name> <project...>` | Subscribe to projects in a store |
| `phren store unsubscribe <name> <project...>` | Unsubscribe from projects in a store |
| `phren team init <name> [--remote <url>]` | Create a new team store |
| `phren team join <git-url> [--name <name>]` | Join an existing team store |
| `phren team add-project <store> <project>` | Add a project to a team store |
| `phren team list` | List team stores |

`store activity` lists what teammates saved lately. After `store subscribe`, only the projects you named from that store
appear in search. `store identity` shows the id that lets two computers recognize the same store, and `--create` registers one.
`store remove` forgets a store on this computer and leaves its remote alone. A walk-up store is one that phren finds in a
folder above the one you are in; it is used only after `store accept`.
More: [team stores](architecture-team-stores.md), [sync conflicts](sync-conflicts.md).

## Code index

| Command | What it does |
| --- | --- |
| `phren code index <project> [--full] [--repo <path>]` | Build or refresh the code index |
| `phren code status <project> [--top <n>]` | Show index counts, languages and the most used functions and types |
| `phren code search <project> <query> [--kind k] [--limit n]` | Find functions, types and variables by name |
| `phren code outline <project> <path>` | A file's functions, types and variables in source order, nested |
| `phren code refs <project> <name>` | Where a function, type or variable is used, grouped by file |
| `phren code def <project> <name>` | Where it is defined: doc, snippet and last change |
| `phren code usage <project> [--top n]` | Most and least used functions and types |

Needs the `code` module. More: [code-index.md](code-index.md).

## Phone and Phren Hook

| Command | What it does |
| --- | --- |
| `phren pair [--minutes <1-30>] [--port <n>] [--no-install] \| phren pair --scope gitboy-read\|gitboy-write\|gitboy-ci --key <public-key-file\|->` | Connect your phone with a pairing QR code, or authorize a scoped key for gitboy (gitboy-read: project memory; gitboy-write: save findings, gitboy-ci: report CI failures) |
| `phren unpair [<number> \| SHA256:<fingerprint> \| --all \| --notifications]` | List the phones paired with this computer, or remove one, end its open connections and stop its notifications |
| `phren bridge busy` | Report interactive agent activity and pressure for a local CI runner |
| `phren bridge migrate-computers` | Import verified peers into the private synced store and use its registry |
| `phren bridge remove-computer <name>` | Remove a computer from the synced registry by name or alias |
| `phren bridge enroll-computer <name> [--accept <public-key-file>]` | Print or accept a restricted computer dispatch key |
| `phren bridge accounts [add <slug> [--label <name>] \| label <id> <label> \| credit <id> [--amount <usd> [--expires <date>] [--label <name>] \| --remove <credit>] \| pool <id> <pool>\|--clear \| role <id> helpers\|last-resort\|off\|--clear \| allowed-pools [--project <name>] [<pool>... \| --clear]]` | List this computer's harnesses and Claude accounts, add a Claude account home, label one, enter an API credit for a Console login, or set account pools and roles |
| `phren bridge discover` | List computers you already reach over ssh that run Phren Hook and are not linked |
| `phren bridge link <ssh-host> [--name <name>] [--as <name>] [--back-address <address>] [--yes]` | Link this computer and an ssh host both ways in one step, after confirming |
| `phren bridge fanouts archive [--dry-run] [--parent <session-id>] [--older-than <minutes>]` | Archive finished fan-out jobs older than 24 hours, or one parent chat's, or older than N minutes |
| `phren bridge ci-origin <reporter-id> <repo> --attempt <id> (--commit <sha> \| --snapshot <id>) [--branch <name>]` | Register the current agent conversation for one CI attempt |
| `phren bridge git-host [list \| set <domain> gitlab\|gitboy \| remove <domain>]` | Store, list or forget the GitLab or gitboy token the Hook uses for merge requests and pipelines (token from stdin, mode 600) |
| `phren bridge speech-key set` | Store this computer's ElevenLabs key for spoken replies and dictation (read from stdin, mode 600) |
| `phren bridge speech-voice [show \| set <voice-id> \| clear]` | Show or set the ElevenLabs voice talk mode speaks with; kept across install and update |
| `phren bridge speech-model [show \| set <model-id> \| clear]` | Show or set the ElevenLabs model talk mode speaks with (default eleven_v4_turbo); kept across install and update |
| `phren bridge speech-region [show \| us \| global]` | Show or set where talk mode reaches ElevenLabs: global (default) or the US-only endpoint; kept across install and update |
| `phren sudo <command...>` | Run sudo -A with Phren Hook's askpass: your phone shows the command and asks for the password, for `!` commands and agents with no terminal |
| `phren secret-exec [--prompt <text>] [--plist <key> [--field K=V]...] -- <command...>` | Run a command with a secret typed on your phone on its stdin (a line, or a plist field); the phone shows the exact command and the secret never reaches the agent |
| `phren mac-windows on\|off\|status` | Turn phone control of this Mac's windows on or off (off by default) and show the Screen Recording and Accessibility grants it needs |
| `phren studio` | Check this computer's studio.json: the programs the phone may start here, such as one that makes videos (docs/studio.md) |
| `phren canary [--daily on\|off]` | Exercise launch, schedules, transcripts and peers through Phren Hook; saves canary.json |

The basic `bridge` commands are `install`, `status`, `doctor`, `update`, `rollback` and `uninstall`. `bridge discover` needs
the `hook` module; it lists computers you already reach over SSH that run Phren Hook but are not linked, and `bridge link`
links one. More: [phren-hook.md](phren-hook.md), [accounts](accounts.md), [studio](studio.md).

## Computers, usage and heavy jobs

| Command | What it does |
| --- | --- |
| `phren computers [<name>] [--resources] [--pick [mac\|linux\|any]] [--exclude a,b] [--local] [--json] \| phren computers mcp` | Each computer's load, memory, disk, battery and heavy jobs from Phren Hook, without Phren memory; `mcp` serves them read-only to agents |
| `phren computers mcp` | Stdio MCP server: list_computers, get_resources, pick_computer, get_usage (read-only, no memory) |
| `phren usage [--per-computer] [--computer <name>] [--local] [--json]` | Agent usage per harness (limits, resets, spend) across computers from Phren Hook, without Phren memory |
| `phren heavy [--anywhere] [--priority release\|normal\|low] [--slots N] [--pool NAME] [--label TEXT] [--timeout MINUTES] -- <command...> \| phren heavy status [--fleet] [--json]` | Run a heavy job (full test run, native build) once this computer has a slot: N at once, release work first, waiting while memory or load is over budget |
| `phren reap [--all] [--json]` | List dev servers, build daemons, test watchers, wait loops and test database clones agents left running, with age, idle time, memory and the command that stops each; stops nothing itself |
| `phren housekeeping [--dry-run] [--local] [--json] \| --scan \| --apply <action ids>` | The Hook's housekeeping report and inventory (worktrees, space, panes) for this and every linked computer; --apply removes or closes what you name, after a safety re-check |
| `phren model-server [status] \| set <url> [--computer <name>] \| key \| off` | Use a model from your own server (llama-server, Ollama, LM Studio, vLLM) on every linked computer: one address on the private network, an optional key per computer |

More: [heavy jobs](fanout.md#heavy-jobs-phren-heavy), [housekeeping](housekeeping.md), [a model on your own graphics card](own-model-server.md).

## Send work to agents

| Command | What it does |
| --- | --- |
| `phren dispatch status` | List the 100 local dispatch receipts with the newest activity |
| `phren dispatch wait <dispatch-id> [--timeout <seconds>] [--json] [--follow]` | Follow one local dispatch to its end as NDJSON; exits 0 done, 1 failed or gone, 124 timeout |
| `phren dispatch stop --session <session-id> \| --dispatch <dispatch-id>` | Stop a local session or dispatched process tree |
| `phren dispatch close <dispatch-id> \| phren dispatch close --idempotency-key <key>` | Cancel a running local dispatch by id or idempotency key: stop its agent and close its pane |
| `phren dispatch returns [--watch [--json] [--consume]]` | List unread worker returns (done, needs you, blocked, gone) and mark them read; --watch prints them as they land until Ctrl-C, leaving them unread unless --consume |
| `phren dispatch sessions` | List live agent sessions on this and every enrolled computer |
| `phren dispatch usage [--json]` | Show agent usage on this and every enrolled computer, merged by account |
| `phren dispatch report --prs <JSON> [--issue <repo#N>]` | Record this worker turn's PR evidence and link it on the issue |
| `phren dispatch close-self` | Close the pane this agent runs in once its work is committed and reported (the sanctioned form of herdr pane close) |
| `phren hand-off <computer\|local> --session <id> --text <prompt> [--mode queue\|now] [--replace-queued] [--account <id>]` | Send work to an existing agent session through Phren Hook |
| `phren move <session-or-pane> --to <claude\|codex\|opencode\|copilot> [--model <model>] [--effort <effort>] [--account <id> [--resume]] [--computer <name>] [--no-wait]` | Move a live agent session to another harness: it writes a hand-off and exits, and the new agent continues in its pane; --resume switches a Claude chat to another account with no hand-off |
| `phren conductor integrator [--session <id> [--computer <name>] \| --clear]` | Configure the session that receives structured PR-ready reports |
| `phren conductor status` | This computer's conductor and the set name it holds |
| `phren conductor make [--pane <id>] [--mux herdr:<name>\|tmux:<name>]` | Make the agent in this pane (or --pane) this computer's conductor |
| `phren conductor stop [--pane <id>]` | End this computer's conductor role; the agent keeps running |
| `phren conductor sets [--json] \| phren conductor sets name <name>\|--clear` | List linked computer sets with reachability and conductors, or name this computer's set |
| `phren conductor grants [list\|add\|remove]` | List, add, or remove conductor grants |
| `phren authority [list \| show <project> \| set <project> ... \| clear <project> \| confirm <project> <actions>]` | Read the owner's release authority policy; the owner changes it or confirms an ask-first release |
| `phren authority list` | Every project the policy names, and confirmations waiting to be used |
| `phren authority show <project>` | One project's go and ask-first actions, ceiling, and the line to quote in a brief |
| `phren authority set <project> [--default go\|ask] [--go <actions>] [--ask <actions>] [--max-permission-mode <mode>\|none] [--note <text>]` | Change a project's entry (owner, interactive terminal) |
| `phren authority clear <project>` | Remove a project's entry (owner, interactive terminal) |
| `phren authority confirm <project> <actions> [--minutes <n>]` | Let one agent dispatch do ask-first release actions (owner, interactive terminal) |
| `phren fanout run [--anywhere]\|usage\|resume\|review\|list\|archive [--priority release\|normal\|low] [--wait MINUTES]` | Launch and manage usage-aware agent workers |
| `phren schedule list [project]` | List scheduled prompts |
| `phren schedule add <project> --name <name> --harness <name> --computer <name> [--model <model>] [--account <id>] [--projects <a,b>] [--session new\|reuse] --every <kind> [timing] (--prompt <text>\|--prompt-file <path>)` | Add a scheduled prompt (recurring schedules reuse their session by default) |
| `phren schedule update <project> <id> --session reuse\|new` | Change a schedule's session mode |
| `phren schedule remove <project> <id>` | Remove a scheduled prompt |
| `phren schedule enable <project> <id>` | Resume a scheduled prompt |
| `phren schedule disable <project> <id>` | Pause a scheduled prompt |
| `phren schedule run <project> <id>` | Run a schedule through the local Hook |
| `phren schedule approve <id> [project]` | Approve a schedule on this computer |
| `phren schedule history [project] [--id <id>] [--limit <n>]` | Show local schedule runs |
| `phren agent [options] [task]` | Run phren's coding agent (needs @phren/agent); phren agent --help lists its options |

Needs the `conductor`, `fanout` or `schedules` module. More: [conductor](conductor.md), [release authority](authority.md),
[fan-out](fanout.md), [schedules](schedules.md), [phren agent](agent.md).

## Browser

| Command | What it does |
| --- | --- |
| `phren browser env [--session <name>] [--json \| --fish]` | Start Playwright after eval "$(phren browser env)"; see Bun preload guidance in output |
| `phren browser ask "<reason>" [--browser <id>] [--timeout <s>]` | Wait for owner help (900 s default); Ctrl-C cancels |
| `phren browser host [status\|start\|stop] [--json]` | The Hook's own browser profile (browser module) |
| `phren browser install` | Install Playwright and Chromium beside the Hook |
| `phren browser task "<task>" [--harness <h>]` | Send an everyday task to a browser worker on this computer |
| `phren browser tasks [--json]` | Recent browser tasks with their answers |
| `phren browser check "<what to check>" --every <daily\|weekly\|interval\|cron> [--at HH:MM]` | Schedule a browser check that notifies only when something needs you |
| `phren browser do <op> [json-args]` | One guarded browser action (open, read, click, type, fill, screenshot, download, tabs) |

`env` and `ask` work with any agent's Playwright browser. The rest needs the `browser` module. More: [browser-agent.md](browser-agent.md).
