# MCP API Reference

Phren exposes 94 MCP tools across 20 modules. Claude Code, Codex and OpenCode start with the **lean** profile when connected to Phren. Other clients keep **core** by default. [Modules](modules.md) determine which handlers are available. No profile or composite can invoke a disabled tool.

| Profile | Tools listed at connection | Automatic memory on a prompt |
|---|---|---|
| `lean` | `search_knowledge`, `get_memory_detail`, `add_finding`, `phren_admin` | Relevant snippets, where memory hooks are installed |
| `small` | `search_knowledge`, `phren_admin` | None. Ask for memory with search |
| `core` | The nine below plus any enabled module's core tools | Previous output with diagnostics |
| `full` | Every enabled tool and the composites | Same as core |

Lean keeps the source and feedback handle of each match and writes timing diagnostics to the local recall trace. A miss contributes no Phren memory text. Small bypasses automatic retrieval. Both keep custom pre-prompt hooks, sync warnings and lifecycle bookkeeping. OpenCode has no default memory hooks. The [performance guide](performance.md) covers the offline replay.

## Discovering tools in lean and small

Start with `search_knowledge(query)`. For a tool that isn't listed, call `phren_admin`. Send each object below as a separate call to find a tool, read its schema, then use it.

```json
[
  {"action":"list_actions","query":"summary"},
  {"action":"describe","tool":"get_project_summary"},
  {"action":"get_project_summary","name":"harbor"}
]
```

Pass the target's arguments alongside `action`. If the target has its own `action`, send that as `operation`. With no query, `list_actions` lists names. The catalog stays in the server, so discovery leaves the tool definitions unchanged. Compact responses may omit a redundant `message` when `data` already carries the answer. Read `data.content` for a finding or skill. A title or parsed body already present verbatim in that text may be omitted.

## Choosing a profile

```bash
phren config mcp-profile lean
phren config mcp-profile small --harness codex
phren config mcp-profile full --harness claude --size large
phren config mcp-profile --harness claude --size large
phren config mcp-profile default --harness codex
```

Phren uses the first matching setting in this order. An explicit `PHREN_MCP_PROFILE` wins, followed by a harness and size pair, size alone, harness alone, the global preference and finally the built-in default. Use `default` to remove just the selected override.

Set `PHREN_MODEL_SIZE=small`, `standard` (default) or `large` for the process launching the harness. The MCP handshake identifies the client, but does not tell Phren the size of the model selected in its UI. For custom clients set `PHREN_HARNESS=claude`, `codex` or `opencode`. Pass the same settings to the MCP process and hooks. Reconnect MCP after changing a profile or switching model size. The tool list stays fixed during a connection.

## Core profile

| Tool | Does | Stands for (full-profile names) |
|------|------|--------------------------------|
| `search_knowledge` | Search the store | None |
| `get_memory_detail` | Fetch one memory entry in full | None |
| `get_project_summary` | A project's summary and counts | None |
| `add_finding` | Save a finding; `kind: "note"` saves a daily note instead | `add_note` |
| `revise_finding` | `action`: supersede, retract, edit, remove, link, resolve_contradiction, pin, unpin, feedback | `supersede_finding`, `retract_finding`, `edit_finding`, `remove_finding`, `link_findings`, `resolve_contradiction`, `pin_memory`, `unpin_memory`, `memory_feedback` |
| `list_issues` | List forge issues | None |
| `get_issue` | Read one forge issue | None |
| `session` | `action`: start, end, context, history | `session_start`, `session_end`, `session_context`, `session_history` |
| `phren_admin` | `action`: any remaining tool by name, or `list_actions` | skills, hooks, config, notes, review queue, export/import, doctor, health, stores, projects, fragment graph, extraction, topic summaries (`get_topic_summaries`, `set_topic_summary`), code index (`code_search`, `code_definition`, `code_references`, `code_outline`, `code_usage`), dispatch and hand-off |

A composite takes `action` plus the target tool's own parameters, validated against that tool's schema; a miss returns the parameter list. A nested object parameter (`set_config` `settings`, `add_finding` `citation`) may arrive as a real object or as its JSON string (some hosts serialize what a passthrough schema does not name); both are accepted, and a decoded value that misses its own schema fails at the inner field rather than as a type error on the parameter. `phren_admin list_actions` returns every admin action with its full parameter list. The individual tool sections below still describe each tool's parameters; in the core profile, reach them through the composite that stands for them.

Most tools return structured JSON: `{ ok, message, data?, error? }`. The five code query tools return compact text.

Responses are held well under the roughly 25,000-token limit Claude Code puts on a tool result. Search, findings and summary tools size their own output (see each tool). As a last resort, any response over 60,000 characters is replaced by its message cut short plus `data: { truncated: true, originalChars }` and a note on how to narrow the call. `export_project` is exempt, since an export is only useful whole.

Module layout: search, findings, daily notes, memory quality, data management, fragment graph, sessions, operations/review, skills, hooks, extraction, configuration, topic summaries, code index, forge issues, dispatch and hand-off.

## Cross-computer dispatch

### `dispatch`

Send a worker brief through the local Phren Hook to an enrolled computer. In the
core profile use `phren_admin(action: "dispatch", ...)`; full exposes `dispatch`
directly. The local Hook must be running. Enroll the sender's computer key on the
receiver with `phren bridge enroll-computer <name>` and its `--accept` command,
then configure verified SSH peers in the local Hook's private `hooks.yaml`.
See [Conductor](conductor.md) for setup, trust boundaries and worker contracts.
`phren bridge accounts` lists this computer's harnesses and Claude accounts; see
[Accounts](accounts.md).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `computer` | string | yes | Enrolled name, `local` for this computer, or `anywhere` for the connected peer with the fewest working agents, skipping one whose account for this harness has no quota left (see below). |
| `project` | string | yes | Project slug whose `phren.project.yaml` sourcePath exists on the receiver. No local checkout paths. |
| `harness` | enum | yes | `codex`, `claude`, `opencode` or `copilot`. |
| `model` | string | no | Explicit remote model, up to 200 characters; otherwise its configured default. |
| `effort` | enum | no | Reasoning effort: `minimal`, `low`, `medium`, `high`, `xhigh` or `max`; otherwise the harness default. Codex takes it as `model_reasoning_effort`, Claude as `--effort`, OpenCode as `--variant`, Copilot as `--reasoning-effort`. |
| `account` | string | no | Claude account id (`default` or a slug from `phren bridge accounts`). `anywhere` skips computers whose `harnesses` do not report that account usable (an older Hook that reports none is skipped too) and lists each in `skipped`; a named computer that lacks it fails before launching. Recorded on the receipt. |
| `permissionMode` | enum | no | Permission mode the worker starts in: `supervised`, `auto-edits`, `auto` or `full-access`; otherwise the receiving computer's own default. Claude, Codex and Copilot (see [Conductor](conductor.md#copilot-workers) for Copilot's flags); `opencode` is refused with 400 before a receipt is saved. |
| `releaseActions` | string[] | no | Release actions the brief asks for: `merge`, `publish`, `deploy`, `app-store`, `github-admin`. From an agent, an action the project's release authority policy marks ask-first is refused with 403 until the owner confirms it. An ask-first project also lowers the agent's permission ceiling there and starts a worker with no mode at it. See docs/authority.md. |
| `prompt` | string | yes | Worker brief, up to 32768 characters. |
| `label` | string | yes | Task label, up to 200 characters. Optional for `phren dispatch local`, where it defaults to the first 60 characters of `idempotencyKey` or `gitboy agent`. |
| `idempotencyKey` | string | no | 1 to 200 characters of `[A-Za-z0-9:._@/-]`. The Hook returns the dispatch this key already started (`existing: true`) instead of starting another, for 30 days. Keyed dispatches run in the harness's standard permission mode; `full-access` is refused. |
| `worktree` | boolean | no | Start the worker in a fresh git worktree of the project's checkout, on a new branch never reused. |
| `branch` | string | no | Branch for the worktree; defaults to `agent/<key-slug or dispatch id>`. Needs `worktree`. |
| `parent` | object | no | Conversation identity to retain in the dispatch receipt. |
| `parentTarget` | object | no | Live local target used to validate the parent identity. |

Returns the receipt in `data`: dispatch ID (`dispatch`, also `id`), computer, project,
harness/model/effort/permissionMode, label, timestamps, state, remote target when
known, grant match (`granted`), `existing` (`true` when an idempotency key returned
an earlier dispatch), and an optional error.
`accepted` means first-prompt acceptance, not task completion: for Claude and
Codex the brief goes with the launch and the worker's own hook confirms it by
dispatch ID (`brief: "launch"`); OpenCode and Copilot get it typed (`brief: "typed"`).
`uncertain` means delivery might have occurred; never retry it automatically.
A launched brief that was not confirmed yet (a startup screen holds it) turns
`accepted` when the worker confirms it. Receipts are available
through `phren dispatch status`. Remote leads and their workers appear in
`/v1/subagents`. When the call comes from an agent running in a Herdr pane,
the receipt keeps that pane as `origin` for return notices. After placement
the Hook follows the worker (see `dispatch_returns`), and receipts gain
`worker` (its last observed state) and `returned` (the latest return).

With `anywhere`, the Hook asks each computer's `GET /v1/dispatch/capacity`,
which returns `working`, `harnesses` and `usage: [{ source, account?,
leftPercent?, exhausted?, until? }]`: the least room left on Codex and on each
Claude home there, and `exhausted: true` (with `until`, when its last spent
window resets) once a window is at 100% or refusing requests. It is read in
parallel with the harness inventory and bounded to 2.5 seconds; a missing
`usage` (an older Hook or a slow read) means unknown. A computer whose account
for this dispatch (Codex's, or the named Claude home, `default` when none) is
exhausted sits out and is named in `skipped`; when no computer is left for that
reason the dispatch fails with code `out_of_quota`. Low quota is not a reason
to skip one: the least busy computer wins, then name. A named computer is never
refused for quota.

Capacity also carries `overBudget` (a sentence) when that computer's available
memory is under its floor or its one-minute load per core is over its ceiling,
by its own budget (`~/.config/phren/budget.yaml`, see
[fan-out](fanout.md#computer-budget)). `anywhere` passes such a computer over
and names it in `skipped` as `over budget: …`; when every candidate is over,
the dispatch fails with code `over_budget` (503). An agent (a call from a pane)
that names an over-budget computer is refused with `over_budget`; the owner's
own dispatch from the phone or CLI is not. A missing `overBudget` (an older
Hook, or a slow read) is never a reason to skip.

CLI equivalent:
`phren dispatch Desk phren --harness codex --label 'Checks' --prompt 'Run the assigned checks'`.

### Local dispatch, `wait` and `close`

```sh
phren dispatch local gitboy --harness claude --idempotency-key "gitboy:<host>:<session id>" --worktree --prompt-file -
phren dispatch wait <dispatch-id> [--timeout <seconds>] [--json] [--follow]
phren dispatch close <dispatch-id>
phren dispatch close --idempotency-key <key>
```

`local` places on this computer through its own Hook, with no `hooks.yaml` entry
or SSH. `--prompt-file -` reads the brief from stdin and a path reads that file;
exactly one of `--prompt` and `--prompt-file` is accepted, and an oversized
brief is refused at the schema's 32768 characters. The brief never goes through
argv. The receipt adds a stable `dispatch` field (the id) and `existing`
(`false` when this call started it, `true` when an idempotency key returned an
earlier one). Keys are durable under `<bridge>/idempotency/` (0600, 30 days).
The dispatch id is generated first; the full reservation is published with an
atomic `link`, so concurrent same-key calls start one agent and an empty or
unreadable reservation is never reclaimed. Expiry and replacement run under a
per-key lock, and updates/deletes check the owner nonce. A stale lock is never
unlinked by another caller: its lease expiry is written in the lock file, and a
stale lock fails closed with a retryable "locked by a stale owner" error. A
reservation stuck in `reserved`/`launching` for five minutes is reconciled
using its arrival record and starting token; if they name a live worker, its
target is recovered and it continues as launched. Only with no evidence does it
become a failed receipt (`error: "launch interrupted"`), and it is never
relaunched. See
[Conductor](conductor.md#local-idempotent-dispatches-gitboys-runner) for the
full execution policy.

`wait` prints NDJSON, one line per state change
(`{"dispatch":"<id>","state":"running"|"needs_you"|"waiting","question"?:...,"waitingOn"?:...,"waitingFor"?:...,"at":"<ISO>"}`)
and a final line
(`{"dispatch":"<id>","state":"done"|"failed"|"gone"|"timeout","final":true,"final_reply"?:...,"question"?:...,"error"?:...,"prs"?:[...]}`).
`wait` keeps following after `needs_you` and `waiting`. A worker parked on CI,
background work or a queue needs a new turn to continue, such as a `hand_off`
after CI passes. `wait` peeks with `POST /v1/dispatch/returns?peek=1`
so a conductor's returns stay unread, reads
`POST /v1/dispatch/workers` for live state, and acknowledges only this dispatch
with `POST /v1/dispatch/returns/ack { "dispatch": "<uuid>" }`. Exit codes: 0
`done`, 1 `failed` or `gone`, 124 `timeout` (default and maximum of 7 days).
After a worker resumes and stops, an unmatched return gets 30 seconds to
resolve. The wait then fails with `lastReturn` (state and timestamp) and the
known `workerState`, leaving that return unread. Failures of any polled route count toward one 5-minute
continuous-unavailability deadline. A targetless or pending receipt keeps
`running` until the Hook records a terminal outcome. If the receipt
watch expires with a parked return still on record, `wait` ends `failed` with
an expiry message and leaves the worker open. An unknown id after a 30 s
grace period ends `failed`. Live worker state is polled even when a return
exists: a needs-you return from before the worker last ran is historical, and a
resumed worker emits `running` again.

A keyed dispatch runs only `claude` or `codex` in supervised mode; any other
harness or permission mode is refused. The launch boundary refuses skip-approval
or allow-all flags in the resolved arguments.

A keyed `--worktree` dispatch uses a fresh clone under
`<bridge>/clones/<dispatch id>`, not a worktree of the user's checkout. It is
created with `git clone --no-checkout --reference-if-able <checkout>
--dissociate` and populated with `--attr-source` set to Git's empty tree, so no
repository hook or smudge/process filter runs. The clone and agent use a
per-dispatch managed global config (0600) with only a cleared
`credential.helper`, the host's `!phren bridge git-credential` helper,
`useHttpPath=false`, `core.sshCommand=false`, `core.hooksPath=/dev/null`, and
the user's `user.name`/`user.email` values; the clone's own `.git/config` is
ours. Its remote is credential-free `https://<host>/<owner>/<repo>.git`; an
underivable owner/repo is refused. User global, system and repository URL
overrides cannot apply. The helper answers HTTPS `get` from the Hook's stored
gitboy agent token only; an ordinary token, or one not marked `agent: true`,
never answers. LFS files remain pointers until the agent fetches them.

The agent gets the token for the API only as `GITBOY_TOKEN_FILE`, a 0600 file in
the clone's git dir; no token is placed in the environment or argv. A keyed
launch gets an explicit environment only: `HOME`, `USER`, `LOGNAME`, `PATH`,
`SHELL`, `TERM`, `LANG`, `LC_ALL`, `TMPDIR`, harness config dirs when set, and
our `GITBOY_HOST`, `GITBOY_TOKEN_FILE`, `GIT_CONFIG_GLOBAL`,
`GIT_CONFIG_NOSYSTEM=1` and `GIT_TERMINAL_PROMPT=0`. tmux runs `exec env -i`
after shell init; Herdr and the Codex server receive exactly that set. A keyed
dispatch requires `--worktree` and runs on this computer only: a keyed dispatch
to a peer, or an `anywhere` placement that resolves to one, is refused with
`Keyed dispatches run on this computer only.` The clone, managed config and
token file are registered before launch. The token is removed only on confirmed
termination: a verified close, or a fresh snapshot showing the bound pane or
session gone. A failed or interrupted return alone never removes it. A
completed clone is removed only when `closedAt` is set or a fresh snapshot
proves the bound worker gone, and never for a keep-open dispatch before it is
closed. Failed, cancelled and interrupted clones are kept with `retainedUntil`
measured from `endedAt`, recorded only once the worker is confirmed gone, never
from a failed return or the dispatch's creation. Reconciliation re-checks a
fresh snapshot before deleting and clears `endedAt` when the worker is still
alive. Only the Hook that created the clone cleans its filesystem. A missing
agent token fails closed with `No gitboy agent token for <domain>...`.

`close` calls `POST /v1/dispatch/cancel` with exactly one of
`{ "dispatch": "<uuid>" }` or `{ "idempotencyKey": "<key>" }`: the Hook looks
the key up in the same durable store, records `cancelRequestedAt`, re-resolves
the pane, and closes it only while it still matches the exact recorded binding
(session id or starting token). Missing evidence fails closed and stays pending;
a different session is never closed. It retries up to three times, writes
`closedAt` and the terminal `cancelled` return only after a successful snapshot
shows the pane gone, and a failed snapshot stays pending. Every placement write
re-reads the receipt under its lock, preserving `cancelRequestedAt`; the
launcher uses the same close path after each placement step. Reconcile settles
a leftover launching/sending receipt and runs that close path when a cancel is
pending. It exits 0 and prints
`{"dispatch":"<id>","closed":true}` when it cancels; an unconfirmed close prints
`{"dispatch":"<id>","closed":false,"pending":true}` and exits 1, leaving the
intent for a later retry. An unknown key, or a dispatch already gone, prints
`{"closed":false}` (with `dispatch` when the key still names one). `--follow` is
accepted as a no-op by `wait`.

A dispatch records `startingToken` before its launch request, and the pane the
launch creates carries it. A launch whose reply was lost is
`launchOutcome: "ambiguous"` (timeouts including 504, 5xx, network or socket
errors, a lost reply or a crash); a refusal before anything was created is
`"not-started"`; a known target or arrival is `"started"`. The runner still
sees a failed return for an ambiguous launch, but cancel and cleanup never treat
it as gone without proof. `close` recovers the binding from the arrival record,
then scans a successful snapshot for the starting token: a pane carrying it is
adopted and closed, and a successful snapshot with no pane carrying it confirms
no worker, finalizes the launch and removes its token. A failed snapshot, or a
launch still placing, stays pending and keeps the token. Interrupted-launch
reconciliation marks the receipt failed for the runner but removes secrets only
for `"not-started"` or after 24 hours of successful scans with no pane carrying
the token.

### `dispatch_returns`

List unread returns from dispatched workers, oldest first, and mark them read.
No parameters. In the core profile use `phren_admin(action: "dispatch_returns")`.

A return is recorded when a worker changes to one of these states. The
worker's Hook decides from the turn events its harness reported (a Stop after
the prompt is a finished turn), falling back to the pane's Herdr status and
transcript when there are none; see [Returns](conductor.md#returns).

| State | Meaning |
|-------|---------|
| `done` | The worker finished its turn. `reply` holds its final reply from the Stop hook or the transcript, at most 4000 UTF-8 bytes (`truncated` when cut). `background` counts background tasks still running when it was counted done after waiting two hours for them (every task that finishes wakes the worker, so the wait only runs out when none has finished for two hours). `waited` is the most background tasks the worker waited on before it finished, when none is still running. |
| `needs-you` | The worker finished by asking the owner something, stopped mid-task, or left uncommitted files with no PR. `question` holds the question line or the reason, `reply` the whole reply. |
| `waiting` | The worker's turn ended waiting on CI, background work or a queue, with nothing left running. `waitingOn` is `ci`, `background`, `queue` or `other`; `waitingFor` is the worker's sentence. Not an owner action: no owner inbox item, no "needs you" notice, and the pane stays open. |
| `failed` | The harness ended the worker's turn on an error instead of a reply, such as Codex's usage limit, or the owner interrupted it in the worker's terminal. `error` holds the message. |
| `blocked` | The worker waits on terminal input, such as a permission prompt. |
| `gone` | The worker's pane closed or another conversation took it over. |

Each row carries `id` (the dispatch ID), `computer`, `project`, `label`,
`harness`, `state`, `phase` (`working`, `waiting`, `needs-owner` or `done`),
`at` and the worker's `target` for `hand_off`. A `done`, `waiting`,
A worker
that takes more work after `done` and finishes again produces a new return.
The dispatching Hook asks each enrolled computer about its open dispatches at
most every 15 seconds, in one request per computer. Dispatches are followed
until nothing has changed on them for 7 days, and a gone worker is followed
again when its pane is back with the same conversation. When the dispatching agent is idle,
the Hook also types one line into it, at most once every two minutes, for
example `Return: Devbox parser checks done, tests passed (dispatch <id>).
Call dispatch_returns.` It never types into a working agent; a return waiting
on a working agent is tried again every 5 seconds, under the same `deliveryId`.

CLI equivalent: `phren dispatch returns`. `phren dispatch returns --watch` prints them as they land, one line each, until Ctrl-C (`--json`: one JSON object per line), without marking them read, so an agent conductor on the same Hook still gets them; `--consume` takes them as it prints.

The Hook route behind it, `POST /v1/dispatch/returns`, takes the unread returns (marks them read). With `?peek=1` it leaves the rows unread. If the result spans multiple pages, pass the returned `next` number as `&offset=<next>` until the response omits it. Each page reads the current unread list and fits within 1 MiB. This Hook answers peeks locally and refuses them from peers. `POST /v1/dispatch/returns/ack { "dispatch": "<uuid>" }` marks only that dispatch's return read (used by `phren dispatch wait`), and is refused from a peer the same way.

A `needs-you` row includes `questions` with titles and options when a worker
asks for input or permission. A live request carries an `approval` object with `actionId`, `tool`, and, when known,
`request`, `title` and `terminal` (a dialog the pane draws itself). Answer it
with `dispatch_approve`. See [Worker approvals](conductor.md#worker-approvals).

### `dispatch_approve`

For a Codex input request, send `decision` as one string per question in order,
for example `["Yes", "Run the quick checks"]`. Each string is an offered label
or free text where allowed. The Hook replies directly to the parked request.

For permission requests, supply `id` (the dispatch ID from `dispatch_returns`),
`decision` (`approve` or `deny`) and `actionId` (required: the approval's
`actionId`, so a request that has changed since is never answered blind).
Only the agent that dispatched the worker can answer: the tool sends the
caller's own pane as `origin`, and a call from any other pane, or from the
worker's own pane, fails with 403. A worker dispatched from the phone or the
CLI has no origin pane, so any call from a pane fails with 403 for it. A call
with no pane (the owner's phone, the CLI) is not restricted. The owner's standing grants already answer the `dispatch` and `hand_off`
requests they cover. Fails with 409 when the worker is not waiting on an
approval. In the core profile use `phren_admin(action: "dispatch_approve")`.

Route: `POST /v1/dispatch/approve` with `{ "id": "<uuid>", "decision":
"approve" | "deny" | "allow-project" | "allow-everywhere" | string[], "actionId": "<id>" }`
returns `{ "ok": true }`. The two grant scopes answer an OpenCode worker's
permission ask with `always`. The Hook sends the answer to the worker's Hook at
`POST /v1/approvals/answer`.

On the receiving computer, each observation in the `POST /v1/dispatch/workers`
answer may carry `approval`: `{ actionId, tool, title?, request?,
requestKind?, terminal?, conductor?, expiresAt?, pushed? }`, with `request` at
most 500 characters and `title` at most 200. The request also keeps that
pane's permission requests held for about 45 seconds. `actionId` is a UUID for
a held request, or `dialog-<uuid>` for a terminal dialog; `POST
/v1/approvals/answer` accepts both, refuses `updatedInput` for a `dialog-` id,
and refuses a target that is not the dialog's own.

### `stop_session`

Pass exactly one of `session` (local conversation ID) or `dispatch` (dispatch ID
on the sender, including workers on linked computers). In core use
`phren_admin(action: "stop_session", session: "...")`. The CLI equivalents are
`phren dispatch stop --session <id>` and `phren dispatch stop --dispatch <id>`.
The Hook signals the agent and descendants with SIGTERM, then sends SIGKILL
to survivors. An unconfirmed stop returns an error. Refresh the listing
before retrying.

### `live_sessions`

The Hook checks all running terminal servers and skips bare shells.
A standalone worker has `headless: true` and no pane target. Use its
`dispatch` or local `session` when available to stop it.

List every live agent session on this computer and each enrolled computer:
computer, project (none for a conductor), harness, status, `idleFor` (seconds
since the latest observed tab change or Codex rollout event), role, branch,
model and the `target` that `hand_off` takes. Computers that could not be
reached come back in `unreachable`. Computers registered in the store's
`machines.yaml` but not linked in `hooks.yaml` come back in
`notLinked: [{ name, aliases? }]`: their sessions were not checked, which is not
the same as nothing running there. Names are compared by their first DNS label,
ignoring case, against this computer's names and each peer's name, address and
aliases; registered names sharing a first label are one entry. `enrolled` counts this Hook's peers, and `peerError`
says why none were read when `hooks.yaml` is broken. No parameters. In the
core profile use `phren_admin(action: "live_sessions")`.

The CLI equivalent is `phren dispatch sessions`. Each lead can have a
`workers` array for its headless fanout and heavy jobs. The same array appears
on the lead tab in `GET /v1/workspaces` and `WS /v1/overview`. Each worker has
an opaque `id`, `computer`, `label`, `resumable` and `state` (queued, running,
done, failed or orphan). The Hook includes `provider` and `model` when known,
one-based `position` for waiting tickets, `starting` during launch, and
`session` once Codex reports its thread. Open `WS /v1/transcripts` on the
lead's computer with the lead's target fields and `child=<worker.id>`.
Refresh the id from the latest overview when the manifest replaces a ticket.
The top-level `working` count adds running workers to working tabs. The
lead's `backgroundTasks` already overlaps these rows.

`runningChildren` on a session row, and at the top level of
`GET /v1/subagents`, is one number: this session's agents working now on this
computer. Workers queued for a slot, finished agents and Claude teammates that
idle are not in it, and 0 is sent as 0. Absent means the Hook has not read it
yet, so keep the last number. Every finished or failed agent in the listing has
`finishedAt`. `runningCommands` is the number of a Claude session's background
commands that still have a process, sent once its turn has ended.

### `account_usage`

List agent usage on this computer and each enrolled computer, merged by
account, so a conductor can pick a harness, account and computer with room
before it dispatches. The tool asks this Hook (`GET /v1/health` and
`GET /v1/usage?sources=claude,codex,copilot,opencode,opencode-go,openrouter&goPlan=1&accounts=all`)
and each `hooks.yaml` peer over its pinned SSH pipe (the same routes), as
`live_sessions` does. ElevenLabs is left out, since each read of it spends
quota. No parameters. `message` is a one-line summary: how many accounts, which
are out of quota (do not dispatch to them), which are low but usable, which are
stale, and a warning when every account with limits is out of quota.

One account is one allowance whichever computers report it. Rows merge by `id`,
which is `source` or `source|key` (the phone's card key); a Claude row whose key
is `claude:home:<id>` (a login with no identity) stays per computer. The
freshest whole report with windows stands, and `from` names its computer.
OpenCode and OpenCode Go spend is summed across computers; OpenRouter spend is
counted once per key.

Each row carries `id`, `harness`, `name`, `account` (the login's email, else its
label), `windows`, `leftPercent` (the least room on any window, the account's
API credits counted as one balance with their limits and spend summed, as
dispatch counts them), `nearLimit`
(under 20% left: information, not a reason to avoid the account), `exhausted`
(a window at 100% or refusing requests: never dispatch to it) with
`availableIn` (when its last spent window resets), `spend`, `subscription`, `updatedAt`, `age`, `stale`,
`from`, `computers: [{ name, account? }]` and `message`. `account` on a
computer is the Claude account id `dispatch`'s `account` takes there. Each
window carries `usedPercent`, `leftPercent`, `resetsAt` and `resetsIn`; once
its reset time has passed it says `reset: true` and has no percent, and while
the service refuses requests it says `limited: true` with `leftPercent` 0. A
window at 100% or limited also says `exhausted: true`. An API credit window
(`credit:<id>`) also carries `usedUSD`, `limitUSD`, `remainingUSD` and
`expiresAt`, is dropped once it expires, and a Claude row with any carries
`apiCredit: { remainingUSD, limitUSD, usedUSD, expiresAt?, estimate: true }`
(the soonest expiry among credits with money left); `message` names each
account's credit left. A
row is `stale` when its report is over 15 minutes old, has no timestamp, or has
a window that reset since the report.

The view also returns `noData: [{ harness, name, computers, message? }]` for
harnesses no computer reported numbers for, `computers` (those that answered,
this one first), `unreachable: [{ computer, error, code? }]`,
`notLinked: [{ name, aliases? }]` (their usage is unknown, not zero),
`enrolled` and `peerError` when `hooks.yaml` is broken. In the core profile use
`phren_admin(action: "account_usage")`.

### `machine_health`

Named machine health findings for this computer and each linked computer, read
through this Hook (`GET /v1/resources?peers=1`), so the conductor's hourly
watchdog sees every machine in one call. No parameters. `data.computers` is
worst first: `{ name, local, online, worst, findings }`, where `worst` is
`high`, `warn`, `info` or `ok` and each finding is
`{ id, check, severity, title, detail, fix }`. A computer whose Hook predates
health findings says `unsupported: true`; an unreachable one has `online: false`
and `error`. `data.high` and `data.warn` count findings across computers, and
`message` lists them per computer. In the core profile use
`phren_admin(action: "machine_health")`.

CLI equivalent: `phren dispatch usage` (text; `--json` for the view).

### `helper`

Run one small, self-contained task as a headless Claude Code run and return its
reply. The run is `claude -p --model <model> --output-format json
--strict-mcp-config` with the prompt on stdin, under the project's helper
account (its `CLAUDE_CONFIG_DIR`, none for `default`) in `cwd`. The lead's
login and routing variables (`CLAUDE_CONFIG_DIR`, `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`, the
Bedrock/Vertex/Foundry switches) and its pane and dispatch variables are
removed, so the run signs in and bills as that account only. Conductor module;
not a core tool, so in `core` it is `phren_admin(action: "helper")`.

| Parameter | Type | Description |
|-----------|------|-------------|
| `prompt` | string | The whole task; the helper sees nothing else of the conversation. |
| `project` | string? | Expected project; must be the one `cwd` belongs to. |
| `cwd` | string? | Absolute folder to run in, a project checkout or worktree; default the MCP server's folder. |
| `timeoutSeconds` | integer? | 1 to 600, default 120; the run and what it started are killed after it, or on cancel. |
| `allowEdits` | boolean? | `--permission-mode acceptEdits`; otherwise `--permission-mode default` with Bash and the edit tools disallowed. |

The project's `phren.project.yaml` names the account: `helper: { account: api,
model: haiku }` (`model` defaults to `haiku`). Refused with the reason when
`cwd` is not a project's folder or is another project's, the project has no
helper, the account is not on this computer, its role is `off`, its pool is
outside the project's or this computer's `allowedPools`, or `accounts.yaml`
can't be read.
`data` is `{ ok, output, project, account, model, durationMs, costUSD?,
tokens?: { input?, output?, cacheRead?, cacheWrite? }, sessionId?, timedOut?,
truncated? }`; `output` is Claude's reply (capped at 64 KB) or what went wrong,
and `tokens` is what Claude printed in its `usage`. Each run's cost goes into
the account's cost ledger, so it counts against the API credits entered for it,
and one line per run (time, project, account, model, outcome, duration, cost,
tokens, never the prompt) is appended to
`<bridge>/usage/helper-runs.jsonl`.

### `authority`

Read the owner's release authority policy. With `project`, returns
`{ authority: { project, listed, go, ask, maxPermissionMode?, note?, line } }`;
without, `{ source, updatedAt?, updatedBy?, projects, confirmations }`.
Read-only: the owner changes it from the phone or `phren authority`. In the
core profile use `phren_admin(action: "authority")`. Route: `GET /v1/authority`.
See docs/authority.md.

CLI equivalent: `phren authority list` and `phren authority show <project>`.

### `hand_off`

Deliver a prompt to an existing session through the local Hook or a verified
peer. In the core profile use `phren_admin(action: "hand_off", ...)`; full
exposes `hand_off` directly. Supply exactly one of `target` or `session`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `computer` | string | no | Enrolled computer name. Omit for the local Hook. |
| `account` | string | no | Claude account id the `session` must run under. A session of another account is refused with 409 `account_mismatch`; an overview row without an account counts as `default`. Not checked for an explicit `target`. |
| `target` | object | one of | Complete live Hook target. |
| `session` | string | one of | Session id resolved through the selected Hook's workspace overview. |
| `text` | string | on send | Prompt to deliver, up to 32768 characters. |
| `mode` | string | no | `queue` (default) queues without interrupting. `now` interrupts a working turn first. |
| `replaceQueued` | boolean | no | Withdraw earlier untyped messages from this sender to this session. |
| `deliveryId` | string | on status | Stable ID for retries and status checks. |
| `status` | boolean | no | Read the receipt without sending text. |
| `project` | string | no | Project scope for standing-grant matching. |

Returns `ok`, `delivered`, `submitted`, `target`, a delivery ID and state, and any matching grant.
A `typed` receipt awaits acknowledgement. Poll with the same ID until the agent
takes the prompt (`submitted: true`, `delivered: true`) or delivery fails.
An interrupted turn has state `interrupted` until submission and retains
`interrupted` and `interruptedAt` on the delivered receipt. For example, the default mode applies to
`phren hand-off local --session <id> --text 'Continue with the review'`.

### `move_session`

Move a live session to another agent on its own computer. The agent writes a
structured hand-off, exits with its own exit command, and the target harness
starts in the same pane and folder with the hand-off as its first prompt. In
the core profile use `phren_admin(action: "move_session", ...)`. Supply exactly
one of `target`, `session` or `pane`, or `id` with `status: true`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `computer` | string | no | Enrolled computer the session runs on. Omit for the local Hook. |
| `target` | object | one of | Complete live Hook target. |
| `session` | string | one of | Session id resolved through the selected Hook's workspace overview. |
| `pane` | string | one of | Pane id as the terminal shows it (`wC9:p1`), resolved the same way. |
| `harness` | string | yes | `claude`, `codex`, `opencode` or `copilot`. |
| `account` | string | no | Claude account id; only for `claude`. Without it a Claude target keeps the pane's account. |
| `model` | string | no | Model for the new agent. |
| `effort` | string | no | Reasoning effort for the new agent. |
| `resume` | boolean | no | Switch a Claude conversation to another Claude account on the same computer without a hand-off: the old agent exits, its transcript is copied into the account's home and the same conversation resumes (`claude --resume`). Works when the current account is out of usage. Needs `harness: "claude"` and `account`, no `computer`; not for the conductor yet. |
| `id` | string | no | Move id. Keep it on a retry; with `status: true`, read the move. |
| `wait` | boolean | no | Wait up to five minutes for the move to finish. Defaults to true. |

Returns `{ ok, settled, move }`, where `move` is the record described in
docs/conductor.md. A harness or account that is not usable on that computer is
refused with 409 `harness_unavailable` or `account_unavailable` before anything
is typed. CLI equivalent: `phren move <session-or-pane> --to codex [--model M] [--effort E] [--account A] [--computer <name>]`; `phren move <pane> --to claude --account A --resume` switches the account with no hand-off.

### Standing grants

`GET /v1/conductor/grants` lists grants. `POST /v1/conductor/grants` adds a
validated `scope`, `actions` and optional `computers` rule.
`DELETE /v1/conductor/grants` takes an `index` and optional `expected` grant;
a changed row returns 409 instead of revoking a different grant.
Concurrent writes are serialized per store and protected by a file lock.
`computers` takes any name or alias of a computer and is stored under its
canonical name. See [Conductor](conductor.md) for scope and matching rules.

### Computers

`GET /v1/computers` returns `{ computers }`: one row per real computer
(`id`, `name`, `aliases`, `profile`, `local`, `linked`, `reachable`) with
machines.yaml names folded in, this computer first. Part of the `conductor`
module. Folding rules are in [Conductor](conductor.md#computers).

### Conductor role and linked sets

The Hook records which pane is this computer's conductor in
`<bridge>/conductor-role.json`; the Herdr agent name or tmux `@phren_agent` is
only a label. A restart or new login in the same pane keeps the role.
`GET /v1/conductor` returns this computer's live `conductor` (or `null`), its
`peers` (hooks.yaml names), `set` (`{ name, namedAt }`) and, when asked with
`?name=` or `?hostKey=`, `knowsCaller`. `GET /v1/sets` returns `{ sets,
unlinked }`: each set's `id`, `name`, `computers` (`name`, `id`, `reachable`,
`link` of `self`, `two-way`, `one-way`, `indirect` or `unknown`, `conductor`,
`hint`, and for a member this Hook dials its pinned `sshFingerprint` as
`SHA256:...`, sent also while it is off and reports no `id`), `conductor` and
`conductors`. `POST /v1/conductor/make` takes
`{ workspaceId?, tabId?, paneId }` (and `?mux=`) for a pane already running an
agent; a second conductor in the set is refused with 409. `POST
/v1/conductor/stop` takes an optional `paneId`. `POST /v1/sets/name` takes
`{ name }` (1 to 60 characters, or `null`) and tells every reachable member. `POST
/v1/sets/link` takes `{ name }` and runs the owner's `phren bridge link
<name>` on this computer (one at a time; agents' calls are refused); the Hook
lists `setLink` among its capabilities.
Peer-reported names with the local computer id fold into `self`, using the
friendly peer name for display and keeping its conductor. The `self` row has
no link hint; clients should key computers by `id` when present. Unresolved
names are checked through peers' `/v1/computers` directories in a second
parallel round; unavailable directories retain the name-only view.
These reads, like every read that goes to all peers, answer at once for a
peer known to be off and take `refresh=1` to dial every peer again (see
"Peer reads" in [phren-hook.md](phren-hook.md)).
`/v1/health` lists `conductorSets` among its capabilities. See
[Conductor sets](conductor-sets.md).

### Hook workspace launch fields

For a project agent, `store?: string` selects the portable ID from
`/v1/store/directory`. Require `capabilities.launchStore === true` before
sending it. The Hook resolves `project` in that store. If the registered
folder is unavailable, only a unique name can use the usual checkout.
The Hook pins memory to the project it opens while session files stay at
the main root. Omit the field for default lookup. On older Hooks omit it
for unique names and block secondary copies of duplicate names.
The same selection applies to `GET /v1/projects/locate?project=<name>&store=<id>`.

`POST /v1/workspaces/launch` accepts `role: "agent" | "conductor"` (default
`agent`) and `effort: "low" | "medium" | "high"` (default `medium`). Workers
also take an optional `permissionMode` (`supervised`, `auto-edits`, `auto` or
`full-access`): Claude gets `--permission-mode`, Codex gets its approval and
sandbox settings, and OpenCode, Copilot, phren and conductors are refused with 400
before any pane exists. `kind` is `codex`, `claude`, `copilot`, `opencode` or
`phren` (phren's own agent, started as `phren agent -i`, with `model` as
`--model` and `effort` as `--reasoning`; a dispatched brief
is typed after it starts, since its TUI takes no first prompt). For `phren`
only, `mode: "chat"` starts a quick chat (`--mode chat`: no tools, its memory
read into the prompt up front) and `resumeSession: "<session id>"` continues
that session's history (`--session <id>`); the id is the pane target's
`session`. Resuming a chat with `mode: "agent"` (or no `mode`) promotes it:
the same conversation with tools. Either field on another `kind` is 400.
`mode: "chat"` with a `resumeSession` whose history holds tool calls or
results (an agent session that used tools, unless a compaction summary
replaced them) is 400 with `code: "chat-has-tools"`: a request with no tools
may not carry them. Resume such a session with `mode: "agent"`.
Health advertises `capabilities.quickChat`. Any launch may carry a
`launchId` (a UUID the caller keeps for one intended launch): the same
`launchId` again for the same store within 10 minutes joins the launch in flight, or returns its
pane with `reused: true` while that tab is listed, instead of starting a second
agent. A double tap or a retry after a lost reply opens one pane. The reply repeats `permissionMode` when it was applied,
so a caller can tell an older Hook that ignored it. A
conductor launch supports Claude, Codex, OpenCode and phren-agent (Copilot is
refused with 400), attaches the shipped
conductor brief, prefixes the Herdr agent name with `conductor-`, records the
pane as this computer's conductor and returns `role: "conductor"`. Workspace
overview tabs report that role. A second running conductor in this computer's
set of linked computers is rejected with status 409 and the existing target.

An agent launch may add `worktree: { branch }`. The Hook runs `git worktree add
-b <branch> <repo>/.claude/worktrees/<name> HEAD` from the project folder's
repository, where `<name>` is the branch with `/` and `.` turned into `-`, and
starts the agent in the same folder inside the new worktree. The reply adds
`worktree: { path, branch }`. A folder outside Git, a repository with no
commits, an existing branch or worktree folder answer 409, an invalid branch
name 400, and a conductor with a worktree 400, all before Herdr is asked for
anything. A failed Herdr create removes the new worktree and branch.

---

## Scheduled prompts

A project's `schedules.yaml` names an assigned computer, a harness, and one of
six timing forms (interval, daily, weekly, once, cron, event). Time forms are evaluated by the assigned
computer's Phren Hook in its local time. Manage them with
`phren schedule list|add|remove|enable|disable|run|history`; `run` and `history`
call the local Hook, the other commands edit the store file directly. See
[Scheduled prompts](schedules.md) for the store format, timing forms and run
history.

### Event schedules

When the schedules module is enabled, `capabilities.scheduleEvents: true`
advertises event definitions, ingestion and history decisions. Require this
capability before offering event schedules; `nextRun` is always null for them.

An event definition uses `version: 2` in `schedules.yaml`, `every: event`, and
`event: <name>`, with optional `filters: [{ path: "workflow_run.conclusion",
equals: "failure" }]` and `coalesceSeconds: 120`. Filters are ANDed exact,
type-sensitive scalar equalities on dotted payload paths (max 16); the window
is an integer from 0 to 86400 seconds (default 0). Prompts substitute
`{{payload.a.b}}` once, missing/non-scalar paths become empty, each value is
credential-redacted and capped at 1024 characters, then fenced as
`<webhook-value>` data under a notice line, and the prompt is capped at
8000. Version 1 timed files remain supported; older Hooks skip the whole
version 2 file and older phones must not edit it.

`POST /v1/schedules/events` uses the same authenticated connection and module
gate as other schedule writes. Body (no extra keys):

```json
{"event":"deploy.failed","deliveryId":"deploy-123","payload":{"environment":"production"}}
```

`event` matches `[A-Za-z][A-Za-z0-9_.:-]{0,127}`, `deliveryId` matches
`[A-Za-z0-9_.:-]{1,200}`, and `payload` is a JSON object. The UTF-8 request cap
is 262144 bytes (413); malformed bodies return 400 without consuming identity.
HTTP 200 returns `{ ok: true, duplicate: boolean, runs: [...] }`; `ok` means
ingested, not worker success. No matching local schedule means `runs: []`.
Acknowledgement waits for durable reservations, not worker startup; accepted
rows initially have `status: launched`. Poll history for startup results.
Preparation failures are recorded per schedule as accepted failed attempts
with a capped, credential-redacted `reason`, without stopping healthy schedules.
The receiving computer alone runs its assigned schedules; there is no forwarding.

The existing signed `/gitboy/push` listener also admits GitHub `workflow_run`
and `check_run` deliveries with `action: completed`, emitting respectively
`github.workflow_run.completed` and `github.check_run.completed`. It validates
the raw-body HMAC and repository against configured private store secrets.
It uses `X-GitHub-Event`, `X-GitHub-Delivery`, and `X-Hub-Signature-256`.

History rows and schedule `lastRun`/`lastRuns` add optional
`trigger: { event, deliveryId }`, `outcome: accepted|ignored|duplicate|coalesced`,
and `fields: { "workflow_run.conclusion": "failure" }` (keys are paths relative
to payload, without a `payload.` prefix). Accepted child rows use normal run
statuses; other decisions use `status: skipped` and a placeholder headless
launch, with at most 50 non-accepted rows per schedule. `fields` contains only
referenced template/filter fields, at most 64, each capped at 1024 characters
and credential-redacted. Raw payloads and rendered prompts are not written to
schedule history. Timed/manual runs omit these fields.

Admission prioritizes duplicate delivery ID, disabled/filter mismatch (ignored),
coalescing, then overlap (ignored), else accepted. Coalescing drops events
strictly inside the window from the last accepted event without extending it.
The receipt timestamp is captured before admission queues and supplies both
coalescing comparisons and event rows' `startedAt`. External launches do not
hold the admission queue.
Delivery identity is Hook-wide and persisted as hashes of the newest 1000 IDs;
replays do not renew retention. Admission records identity before processing,
and records runs before launch: a crash can lose an attempt, never replay it
automatically. Run now uses the literal stored prompt and bypasses event rules.

`POST /v1/schedules/update` accepts `event`, `filters`, `coalesceSeconds` in
`changes`; changing to an event form requires `event` and upgrades the file.
See [the event schedule contract](schedules.md#event-schedules-hook-capability-scheduleevents)
for full validation, compatibility, webhook setup, retention and crash semantics.

---

## Browser

The `browser` module's tools, `phren browser do <op> '<json>'` and `POST /v1/browser/act` (`{ op, args }`) are one surface: the MCP tools and the CLI are clients of the route, and the guardrails run in the Hook ([browser-agent.md](browser-agent.md)). The route answers only this computer.

| op | args | result |
|----|------|--------|
| `open` | `url`, `newTab?` | `tab`, `url`, `title` |
| `read` | `tab?`, `maxChars?` (500 to 100000, default 20000) | `text`, `refs`, `truncated`, plus `tab`, `url`, `title` |
| `click` | `ref`, `tab?` | the tab the click left you on |
| `type` | `ref`, `text`, `submit?`, `tab?` | `tab`, `url`, `title` |
| `fill` | `fields: [{ ref, value }]`, `submit?`, `tab?` | `filled`, plus `tab`, `url`, `title` |
| `screenshot` | `tab?`, `fullPage?` | `jpeg` (base64) |
| `download` | `ref`, `tab?` | `file`, `bytes`, `name` |
| `tabs` | `action?` (`list`, `select`, `close`), `tab?` | `tabs: [{ tab, url, title, current }]` |
| `login` | `account?`, `submit?`, `tab?` | `filled` (which of username, password, one-time code), plus `tab`, `url`, `title`. The Hook looks the login up for the page's own host through `credentials.json`; 400 `browser-no-credentials` when none is set up. Only on https pages (and loopback). |
| `ask` | `reason`, `timeout?` (30 to 1800 s, default 600) | `outcome` (`done`, `timeout`, `ended`) and `message`. Hands the browser to the owner: the phone shows `reason` as the browser's help request, and the answer comes when they take over and hand it back. Handled by the Hook, not the host; 403 `browser-needs-phone` with no paired phone, 503 `browser-no-live-view` when the browser is not in the phone's list. |

While the owner has taken over the Hook's browser from the phone, every other op answers 409 `browser-owner-control` and does nothing.

Refs (`e12`) come from the last `read` and fail once the element is gone. A click, Enter submit or download that looks like a payment, a send, a delete or a signature (or any submit on a host in the policy's `ask` list) is held: the paired phone gets an owner-confirm card naming the action, and the route answers with `approved: true` after the owner approves, or 403/408 with nothing done. With no paired phone it is refused at once (`code: "browser-needs-phone"`). Typing into a password field is refused. `GET /v1/browser/host` and `POST /v1/browser/host` (`{ action: "start" | "stop" }`) read and control the browser itself.

---

## Private chat

A chat with the owner's own model that is written nowhere. All routes are `POST` with a JSON body, for the owner's
own screens only (a linked computer answers 403), on a Hook that lists `privateChat: 1` among its capabilities.
`start` returns the key, and there is no other way to a chat: no route lists or counts them.

| Route | Body | Answer |
|-------|------|--------|
| `/v1/private-chat/options` | `{}` | `{ available: true, computer, models: [{ id, name }], serverLog: "unchecked", idleMinutes }` or `{ available: false, code, reason, computer? }` |
| `/v1/private-chat/start` | `{ model }` | `{ key, model, name, computer, serverLog, idleMinutes }` |
| `/v1/private-chat/say` | `{ key, id, text, files? }` | the whole chat, as `read` gives it. `id` is a UUID, and a repeated one counts once; each file is `{ name, type, data }` with `data` in base64 |
| `/v1/private-chat/read` | `{ key, after?, wait? }` | `{ revision, busy, messages }` with the messages changed since `after`; `wait` holds the answer up to 20 seconds for a change |
| `/v1/private-chat/stop`, `/again` | `{ key }` | as `read` |
| `/v1/private-chat/end` | `{ key }` | `{ ended: true }`, also for one that has ended |

An ended chat answers 410 with `private-chat-ended`. Other codes: `private-chat-elsewhere` (the model is on the
computer named in `computer`), `private-chat-full`, `private-chat-system` (this computer cannot rule out crash
images) and `private-chat-<problem>` for a message that cannot be taken. See
[own model server](own-model-server.md#private-chats) for what it keeps and what it cannot.

## Model catalogue

`GET /v1/models?source=<codex|claude|opencode|phren>[&account=<id>][&modelServer=1]` on Phren Hook returns the
`/model` menu of the agent that source names (any other source answers an empty
list), shaped as
`{ "models": [ { "id", "name", "description", "isDefault" } ] }`. For `phren`
the list is phren agent's own catalog (`phren-agent models --json`), only the
providers with credentials on this computer, each id `<provider>/<model>` with
the provider in `description`; a launch with `kind: "phren"` passes the
`anthropic`, `deepseek`, `ollama`, `openrouter` and `openai-compat` ones as
`--provider` and `--model`. Models of the owner's own server
([own model server](own-model-server.md)) follow, within the first 64 rows, with
ids `model-server/<model>` (100 characters at most, letters, digits and `.-_[]:/`;
other names are shortened to a stem and a digest) and `computer`. With
`modelServer=1` the answer also lists its models as `unavailable: true` while it
does not answer, and holds `modelServer: { "computer", "state": "on" | "off" }`
beside `models`; without it only models that answer now are listed.
Launching one the server cannot run now answers 409 with `model_server_off`,
`model_server_key`, `model_server_model` or `model_server_unset` as `code`, before any pane opens. `account` names a Claude home (default `default`) and reads that home's catalogue cache; an account that is not on this computer, or a non-default one for another source, answers 404 with `code: "account_unavailable"`:

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | The model identifier sent to `POST /v1/model`. The Hook caps Codex ids at 100 characters; OpenCode catalogue ids are not capped. |
| `name` | string | The display name the picker shows, at most 100 characters. |
| `description` | string? | Optional caption under the name, at most 300 characters. |
| `isDefault` | boolean? | Present and `true` on the harness default; the picker marks it with a chip. |
| `defaultReasoningEffort` | string? | Codex's default effort from its app-server catalogue. |
| `supportedReasoningEfforts` | string[]? | Codex's supported effort identifiers. |
| `computer` | string? | The computer an own model server runs on. |
| `unavailable` | boolean? | Present and `true` when that server does not answer now; the model was served last time. |

Per source: Codex comes from its app-server `model/list` (hidden entries
dropped, at most 32). Claude reads the newest
`<CLAUDE_CONFIG_DIR>/cache/model-catalog/*-cc.json`, defaulting to `~/.claude`.
It preserves the terminal's names, main/overflow order and default, filters
minimum client versions against `claude --version`, and adds a 1M context row
for the default. The built-in menu is used only when no usable cached catalogue
is available. OpenCode comes from `opencode models`
(`provider/model` ids, the Go plan first, the configured default marked, at
most 400). An unknown source returns an empty `models` list, and answers are
cached per source for ten minutes. The phone's chat picker shows a
`model-loading` row until this route answers, never another harness's list,
and falls back to its per-harness built-in names only when the route fails.
The phone keeps at most 64 rows and only ids the model route accepts: up to 100
characters of letters, digits, and `. - _ [ ] : /`, one token with no
whitespace.

`POST /v1/model { target, model, effort? }` switches an established, idle pane.
The reply is `{ ok: true, model, name, effort? }` only after verification.
Codex receives bare `/model`, optionally walks through `All models`, matches
the catalogue's display name, verifies the cursor before Enter, then chooses
the requested or default reasoning effort and verifies the new model in its
status line. An unreadable menu, missing row, or unconfirmed result returns an
error; open menus are escaped without interrupting a working or replacement
session. Claude receives `/model <id-or-alias>` and must show its confirmation
under that command: a reply already on screen, even one for the same model,
never counts. When Claude Code asks "Switch model?" first (2.1.326 does once the
conversation is cached for the current model), the Hook chooses "Yes, switch to
<name>" for the model the request named. "Kept model as" fails the switch. A
command Claude never took is removed from its composer again.
With `effort`, Claude then receives `/effort <level>` and must answer "Set
effort level to" below that confirmation (a cap's lower level is returned as
`effort`); the level must be one the catalogue lists for the model, or low,
medium, high, xhigh or max when it lists none.
An OpenCode 2 pane takes the model over its service (`POST /api/session/{id}/model`) for the turns after the current one, working or idle; the reply carries `applies: "next-turn"`, and `effort` is sent as the model's variant. OpenCode 1.x returns 422 with a direction to use its terminal `/models` picker.
A Codex pane on the Hook's own app-server is not driven through its menu: the
model and effort are checked against the catalogue and held for the pane's next
Hook-sent turn (`turn/start` overrides, which Codex keeps for later turns). The
reply adds `applies: "next-turn"`, and the switch is accepted while the agent
works.

What is in effect is in the transcript: Claude's assistant rows carry
`message.model` and a top-level `effort`, and Codex's `turn_context` rows carry
`model` and `effort`.

`POST /v1/settings { target, permissionMode?, plan?, fast? }` changes the
composer's settings (at least one). `permissionMode` is `supervised`,
`auto-edits`, `auto` or `full-access`. A Codex pane on the Hook's own
app-server holds them for its next turn (approval policy, sandbox and reviewer
as T3 maps them, plan as a collaboration mode) merged with a pending model, and
replies `{ ok, permissionMode?, plan?, applies: "next-turn" }`, even while it
works. An idle Claude pane gets `/fast on|off` and `/plan` typed, and Shift+Tab
pressed (at most 6 times) until the footer under its composer (`⏸ manual mode
on`, `⏵⏵ accept edits on`, `⏸ plan mode on`, `⏵⏵ auto mode on`, `bypass
permissions on`) shows the wanted mode; a lap back to the start answers 422
"Claude doesn't offer that mode in this session". The reply is the verified state
`{ ok, permissionMode?, plan, fast?, verified? }`. Fast mode is verified from
Claude's `<local-command-stdout>` transcript row after the command (422 with
Claude's own message when it says fast mode is unavailable), else from the
screen, else `verified: false`. Any other pane answers 422, a
busy Claude pane 409. The stream's `capabilities.settings` says what a pane
offers: `{ permissionModes, plan, fast }`, and for a Claude pane
`settingsState: { permissionMode?, plan? }` beside `capabilities` is its current
state read from that footer (throttled like the dialog check; `full-access` is
offered once bypass has shown there). Codex's state is in the transcript, and so is Claude's when its
footer can't be read:
Claude's `permission-mode` rows (written when a prompt is submitted), `permissionMode` on user rows and
`message.usage.speed`; Codex's `turn_context` `approval_policy`,
`approvals_reviewer`, `sandbox_policy.type` and `collaboration_mode.mode`.

`POST /v1/agents/permission-mode { target, mode }` is the phone's mode
picker. `mode` is Claude's own permission name — `default`, `acceptEdits`, `plan`
or `auto`, and `bypassPermissions` only where the session was launched allowing
bypass. The Hook presses Shift+Tab through the pane's existing key path,
re-reading the footer after each press, for at most one full cycle plus one
press, and replies `{ ok, permissionMode, setBy: "owner" }` with the mode the
footer confirmed. A working agent or an open permission prompt/dialog is 409;
another harness, or a mode this session does not offer, is 422. This is the
owner's own choice, so the authority `maxPermissionMode` ceiling does not apply.
Only the owner may make it: a request that names a pane as `origin` (an agent's
call), or that arrives through another computer's key, is refused with 403,
whatever the mode, so neither can lift a pane past its ceiling or into
`bypassPermissions`. Same rule as `/v1/sudo/answer`, `/v1/prompt/queue`,
changes to `/v1/authority` and `/v1/sets/link`.

The footer read is also published on the chat status frame as
`agentStatus.permissionMode` (`default`, `acceptEdits`, `plan` or `auto`) beside
`agentStatus.permissionModes`, the modes this session offers in Shift+Tab cycle
order (`bypassPermissions` last, only when it was launched allowing bypass). Both
appear only when the footer was read. Codex and OpenCode keep their permission
mode in config rather than the pane and send neither.

The same footer read gives a Claude pane's `agentStatus.suggestion`: the
predicted next prompt Claude Code draws as dim text in its empty input box
after a turn. The screen is its only source for a live pane: Claude keeps it in
memory and writes it to no transcript, file or hook event. It is present only
while the pane is idle or done with nothing pending, and only from a read taken
after the last busy status this stream saw, so a new turn drops it at once and
the owner typing in the pane drops it with the next read. Claude's other dim
input text (`Try "…"`, the queued-message hints, `Message @…`) and a suggestion
a narrow pane cut short with `…` are never sent. Codex, OpenCode and Copilot
have no such prediction and never send it.

#### After this turn (Hook-held queue)

Offer this option only when the Hook info capabilities (`capabilities` in
health, `phren.capabilities` in workspace and overview responses) contain
`afterTurnQueue: true`. Unlike
Claude's own queue below, these words stay unsent on the computer until a safe
turn boundary, even when the phone is asleep. These routes use the same
transport authentication and Hook module scope as `/v1/prompt`; they are not
available to gitboy-scoped keys. All four routes use **POST** with JSON bodies:

| Route | Body | Success (HTTP 200) |
| --- | --- | --- |
| `/v1/prompt/after-turn` | `{target, id, text}` | `{item}` (new item, or the existing item for that id) |
| `/v1/prompt/after-turn/list` | `{target}` | `{items: [...]}` in FIFO creation order, including retained finished items |
| `/v1/prompt/after-turn/edit` | `{target, id, text}` | `{item}` with the replacement text; position is unchanged |
| `/v1/prompt/after-turn/cancel` | `{target, id}` | `{item, from}`: the item in state `cancelled`, and the state it had; allowed for `queued` and for `unknown`, a send the Hook lost track of (it may have been typed) |

`target` is `{server, workspace, tab, pane, source, session}`, exactly as for
`/v1/prompt`: use the session row's target. `source` is `claude`, `codex`,
`copilot`, `opencode` or `phren`; `session` is the conversation UUID (or
OpenCode's `ses_...` identifier). A starting/transcript-less target is not
accepted. `id` is chosen by the client, 8–64 ASCII letters, digits, `_` or `-`
(a UUID works). Use a fresh id per composed message, and reuse it on network
retries. IDs share the delivery ID namespace: do not reuse one from an ordinary
send. Within retention, enqueueing the same id for the same pane, provider and
conversation returns its existing item, even when the text differs or the item
has finished. Use edit to change its words. Reusing an id for a different target
returns 409. `text` is 1–32768 characters, must contain non-whitespace text,
and permits tabs/newlines but no other ASCII control characters. Unknown body
fields are rejected. No attachments or reorder operation are provided.

Every `item` contains `id`, `target`, `terminal` (an opaque terminal instance
identifier), `text`, `state`, `createdAt` and `updatedAt` (UTC ISO 8601 strings).
A failed item also contains a machine-readable `reason`; optional `detail`
contains the existing delivery path's human-readable explanation. Treat
`reason` as the stable value:

| State | Meaning |
| --- | --- |
| `queued` | Unsent; editable and cancellable. |
| `sending` | Sending was durably recorded; the delivery path has not yet confirmed or failed it. |
| `delivered` | The existing delivery path confirmed the message. |
| `failed` | `reason` is `pane-closed`, `agent-restarted`, `conversation-changed` (binding invalidated before send), or `delivery-failed` (submission refused or the existing delivery path failed it); `detail` may explain the failure. |
| `cancelled` | Cancelled while unsent; never sent. |
| `unknown` | A send may have happened without a conclusive receipt, including a Hook restart during `sending`. Never automatically resent. |

Only `queued` can be edited, and only `queued` or `unknown` cancelled; every other state returns 409,
including a repeat cancellation. A send moves `queued` → `sending` →
`delivered`, `failed` or `unknown`. A subsequently conclusive delivery receipt
can resolve `unknown` to `delivered` or `failed`; a late confirmed submission
also corrects a `delivery-failed` item to `delivered`. Definite permanent send
refusals become `failed` with `delivery-failed`. A retryable startup refusal
returns to `queued` without consuming its turn boundary. An unresolved `sending` or
`unknown` item holds later items for that pane's terminal until it is cancelled, or for a day; the
client must not assume it is safe to retry an unknown send under a new id.

The Hook requires an ended turn record (Stop after the latest prompt), no
awaited background shells or running children under the session-activity rules,
no held approval/question/terminal dialog or outstanding prompt delivery, and
the same conversation in the same terminal. A pane merely looking idle is
insufficient. OpenCode uses its plugin’s busy/idle timestamps as confirmed turn
records. A queue on a harness that reports no turn records waits rather than
guessing. Enqueueing while
already at a confirmed idle boundary can send immediately on the next tick.
One item consumes each boundary; the next waits for the next turn to end.
Processing wakes on Stop arrivals and on the existing five-second Hook tick.
Temporary unreadable/offline state preserves queued items.

The item id becomes the prompt path's `deliveryId`, so existing settlement and
failure detection apply. `/v1/prompt/status` and delivery stream frames describe
only that downstream send; use `/after-turn/list` as the queue's authoritative
state. Listing and modifying use the **original** target and work after the
pane closes or its conversation changes, so the client can still inspect
failure or cancel unsent words. Enqueue returns 404 for an absent pane, 409 for
a changed conversation, a full queue (20 unsent items per pane or 512 retained
items per Hook), or a reused delivery id. Edit/cancel return 404 for an unknown
id or an id belonging to another target. Invalid/missing fields return 400.

The queue is atomically persisted in the private bridge directory as
`turn-queue.json`, including unsent text. It survives Hook restarts. Finished
items are kept for 24 hours and pruned on subsequent enqueues; unresolved
queued/sending/unknown items are retained subject to the global admission cap.
Idempotency is guaranteed while an item is retained.

Session/tab rows (`groups[].children[]`) in `GET /v1/workspaces` and
`WS /v1/overview` gain `queuedPrompts`, a nonnegative integer counting only
`queued` items across that tab's agent panes, including words awaiting
invalidation. It is zero when empty; older Hooks omit it. Counts update on the
normal overview refresh (within ten seconds when its snapshot is unchanged).
Poll `/after-turn/list` to refresh individual item states while the chat is
open; the Hook does not require that polling to send.

`POST /v1/prompt/queue { target, action }` (capability `queuedMessageActions`,
the harnesses it covers: `["claude"]`) acts on the messages a working Claude
Code pane holds in its own queue, all of them at once, as Claude Code itself
does. `action: "send-now"` hands them to the running turn now; `"withdraw"`
takes them back unsent. The reply's `messages` are the queued texts it acted
on, oldest first, read from the transcript's queue rows. The transcript rows Claude writes (`phren_queue_consumed`,
`phren_queue_returned`) settle or drop the phone's queued bubbles. It refuses
with 409 and a `code` while the pane's input box holds text, a prompt is held,
the terminal shows a subagent, nothing is queued, or the agent is no longer
working, and when Claude did not act on a key. Agents may not call it.

`POST /v1/prompt { target, text, deliveryId? }` answers with how far the
message got, as `state` plus the older flags: `{ ok, delivered: true, state:
"delivered" }` once a conversation in the pane submitted it through its
UserPromptSubmit hook; `{ ok, queued: true, state: "queued" }` when the agent
holds it unsubmitted (a busy turn queues typed input);
`{ ok, deliveryUncertain: true, state: "queued" }` when the pane's identity
could not be rechecked; `{ ok, deliveryUncertain: true, unsubmitted: true,
state: "failed", reason }` when an idle agent never took it.

A message is bound to its pane (server, pane and agent kind), not to the
conversation it was sent to (capability `paneDeliveries`). If the pane's
conversation changes while the agent holds the text (a Codex thread change, a
Claude `/clear` or `/resume`), the conversation there when the agent takes it
is where it went; the Hook never refuses it. One the agent never takes fails
loudly with a `reason`: its pane closed, its agent restarted in another
terminal, or the agent ended its turn and stayed idle 30 seconds without it
(unless the conversation's transcript shows it arrived). A failed message
still turns `delivered` if the agent takes it later. States are kept for 24
hours in `deliveries.json` in the bridge folder (a hash of the words, never
the text), so a Hook restart keeps them.

For Claude Code, the transcript and UserPromptSubmit hook share a delivery
claim using Claude's prompt ID when available. An identified owner callback
can confirm delivery before Claude writes the row. If the transcript confirms
a message first, a delayed hook for that prompt leaves a second identical
message queued until Claude takes it. For older rows, the Hook matches the
byte position and the message's words within the conversation.

A Codex pane on the Hook's own app-server takes the message over the
app-server instead of typing: steered into a running turn (as the TUI's Enter
does), else a new turn. Codex holds it until the model's next step reads it,
which can follow a long tool call, and runs UserPromptSubmit then; the reply
is `queued` until that hook (or `delivered` when it fires within the wait),
with the `turnId` Codex acknowledged.

A retry under the same `deliveryId` answers with the message's state now and
`replayed: true`, typing nothing, while it is queued or delivered, including
after a Hook restart; only a `failed` message is typed again, under the same
id. The same id with other words or another pane is 409. `POST
/v1/prompt/status { target, deliveryId }` (capability `promptStatus`) returns
`{ ok, state, reason?, session?, landed? }`, where `state` is `queued`, `delivered`,
`failed` or `unknown` (not tracked, another pane, or older than 24 hours) and
`session` is the conversation that took or holds it. Older Hooks also answered
`blocked`.

`landed: { line, uuid? }` names the transcript row a delivered message landed
as, once the Hook has found it:

- `line` is the row's 0-based line in the conversation's transcript, the `line`
  the `/v1/transcripts` stream gives its entries;
- `uuid` is the row's own id, where the harness writes one (Claude);
- for a message Claude took into its running turn, the row is the queue
  removal, which the stream shows as `phren_queue_consumed`;
- a Codex rollout writes each turn twice, as a user item and then a
  `user_message` event the stream doesn't show, so `line` is the user item's.

A phone matches its pending send to that row. The Hook counts from the nearest
available transcript checkpoint. Without cached checkpoints, the first lookup
may read the whole transcript. The Hook checks the row again after a restart
or a transcript change.
`landed` is absent:

- until the row is found (a message its hook settled waits up to 30 seconds
  for its row);
- while the Hook verifies the row or if the claimed row has changed or moved;
- for a message settled inside a joined prompt, which has no row of its own;
- for a Claude message without a native prompt ID whose hook settled it just
  before a Hook restart;
- for messages delivered without a transcript row (app-server Codex, served
  OpenCode).

The Hook writes Claude's prompt claims atomically with delivery state in
`deliveries.json`, including claims for joined turns. It keeps row details in
`deliveries.json.landed.json` beside the delivery records.
Downgrading to an older Hook can lose claims made before the transcript row was written.

A Claude queue row also carries an optional `phrenDeliveryId` when the Hook has
bound that queue occurrence to a phone send: the value is the `deliveryId` the
send was given, never Claude's own `deliveryId` or `commandUuid`. It appears on
the queued user event (`phrenQueued`), its `phren_queue_consumed` or
`phren_queue_returned` row, and the real submitted user turn that replaces it,
so a client can join the queued and submitted copies into one message and keep
the owner's original text and attachments. The binding uses the pane, the
conversation, the normalized words and occurrence order after the transcript
cursor captured before typing, so repeated identical sends bind to separate occurrences; an enqueue alone means the agent still
holds the message, and only its accepted removal (`absorbed_mid_turn`,
`delivered_to_agent`) or a real user turn means it was taken. A
`cleared_on_cancel` removal is a withdrawal (`phren_queue_returned`), not
consumption. Removals match exact unwrapped queue content, so different image
labels remain distinct even when their words normalize alike. A withdrawn
occurrence cannot lend its identity to a later matching ordinary turn.
Bindings are kept in `deliveries.json.queue.json` beside the
records. Older Hooks omit the field.

A `/v1/transcripts` stream opened with `deliveries=1` (capability
`deliveryFrames`) pushes `{ type: "delivery", source, session, deliveryId,
state, reason?, landed? }` for every message typed into that conversation's
pane, including those sent while an earlier conversation showed there. A frame
is sent whenever a message's state changes, and once more when a delivered
message's `landed` row is found.

A working pane returns 409 before any model command is typed. `/v1/prompt`
also refuses every slash command while working, except Claude Code's
`/btw <question>` side question, which is made to run beside a turn.

`/v1/prompt` with `/btw <question>` on a Claude pane answers
`{ ok: true, delivered: true, sideQuestion: { id } }` at once. Claude writes
nothing of a side question to its session file, so the Hook reads the panel
from the pane (scrolling a long answer to its end), closes it with Escape and
sends the result on the conversation's `/v1/transcripts` stream as
`{ type: "side-answer", source, session, id, question, state, answer? }`, with
`state` one of `pending`, `answer`, `error` (no answer within 90 s, or the pane
changed) or `cancelled` (closed in the terminal). The frame is sent only to a
stream opened with `sideAnswers=1`, and never becomes a transcript row. While
the question is open every other input to that pane returns 409, since typed
keys would land in the panel. `POST /v1/side-question/dismiss { target, id }`
cancels a pending question (closing its panel) or forgets an answered one. The phone offers
`Switch after this turn`, holds only the model selection until the pane goes
idle, allows cancellation, and displays a verified switch as a system row.
An uncertain result is never retried automatically.

---

## Search and Browse

### `get_memory_detail`

Fetch the full content of a specific memory entry by its ID. Use it to expand a `search_knowledge` excerpt or a row from [clanker mode](#clanker-mode). A `fid:xxxxxxxx` finding ID returns that entry with its continuation lines and citations in `data.content`, plus `data.source`, the `mem:` id of the file it lives in. With a memory scope active (`PHREN_SCOPE`, or the session's `agentScope`), findings of another scope are left out of a document and not found by ID.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | yes | `fid:xxxxxxxx`, or `mem:project/filename` (e.g. `mem:my-app/FINDINGS.md`). Returned by `search_knowledge`, `get_findings` and the hook-prompt index. |
| `offset` | number | no | Character offset to read from. Documents over 16,000 characters come back a page at a time: `data.total_chars` is the full length and `data.next_offset` is where the next page starts (`null` on the last page). |

---

### `search_knowledge`

Search marks a finding whose cited file changed on gitboy since the cited commit as `[may be out of date: <file> changed in <sha7> "<summary>"]`, or `changed since cited` when commit details are unavailable. Checks share a 1,500 ms budget and a runtime cache; failures are `unknown` and show no warning. Document results include citation freshness alongside each citation. Hook memory findings expose optional `citationFreshness` (`state`, `checkedAt`, optional `head` and `lastCommit` with `sha`, `summary`, `authoredAt`); Hook responses use the cache and refresh in the background. Prompt injection only reads cached checks. A repository on another host is checked against its gitboy mirror when `git config phren.<domain>.mirror <gitboy domain>` is set; the mirror must use the same owner/repo path. Set `PHREN_CITATION_FRESHNESS=off` to disable.

Search the user's personal project store using FTS5 full-text search with synonym expansion. `tag`, `since`, `status` and the active memory scope are applied finding by finding, in FINDINGS.md, topic archives and team journals; documents that hold no findings are not filtered by date. Notes and review entries are found here, though never injected into a prompt.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | string | yes | Search query. Supports FTS5 syntax: AND, OR, NOT, phrase matching with quotes. |
| `limit` | number | no | Max results to return (1-20, default 5). |
| `project` | string | no | Filter results to a specific project. |
| `type` | enum | no | Filter by document type. One of: `claude`, `findings`, `notes`, `reference`, `skills`, `summary`, `changelog`, `canonical`, `review-queue`, `skill`, `other`. |
| `tag` | enum | no | Filter findings by type tag: `decision`, `pitfall`, `pattern`, `bug`, `workaround`, `context`. |
| `since` | string | no | Filter findings by creation date. Formats: `7d`, `30d`, `YYYY-MM`, `YYYY-MM-DD`. |
| `status` | enum | no | Filter findings by lifecycle status: `active`, `superseded`, `contradicted`, `stale`, `invalid_citation`, `retracted`. |
| `include_history` | boolean | no | Include historical findings (`superseded`, `retracted`). Defaults to `false`. |
| `synthesize` | boolean | no | Generate a short synthesis paragraph from top hits (requires LLM endpoint/key configuration). |

A findings result carries the linked function, type or variable in its `symbol` field (and `symbols`) when the finding has a code link, so a client can show which code the finding is about.

Each result is an excerpt around the match, not the whole document. Snippets share a budget of about 6,000 characters per response (at most 1,200 per result), so a response stays a few thousand tokens however long the matched lines are. A result has an `id` (`mem:project/filename`; absent for federated results) and `truncated: true` when the excerpt is not the whole document; pass the `id` to `get_memory_detail` for the full text.

#### Clanker mode

With clanker mode on (`phren config clanker on`, `PHREN_CLANKER=on`), `search_knowledge`, `get_findings` return rows instead of text, one per line in `message`:

```
fid:803b2823 Hook per-call change capture (bridge/changes.ts treeHash): never set the scratch index mt… [bridge, hook, per-call, bridge/changes.ts] 0.56
```

That is the id, a title of up to 90 characters (140 in the prompt hook, whose few rows arrive unasked), up to four keywords (up to two of the query's terms it matched, then the entry's own identifiers and longest words) and, for searches, the share of query terms the entry contains. A search returns one row per matching finding or task (at most three per document, at most twice `limit` in all) and one row per other document, prefixed with the project when no `project` filter was given; `data.ids` lists the ids. `get_findings` rows carry the date and a non-active status rows the section, priority and claim. `data` keeps counts and paging but not the rows. Pass an id to `get_memory_detail` for the full text. The prompt hook injects the same rows, with the `fb:` key, and follows `</phren-context>` with one short line, such as `◆ phren · matched=render,callback,frame`.

With Clanker mode off, the hook's visible trace starts `◆ phren · trace: intent=debug; matched=render,callback,frame;`. Git context adds `reasons=file:N,branch:N; branch=...; changed_files=N;` before the budget, token and stage timings. Without git context, those git fields are absent. The matched words are distinct prompt keywords from the injected snippets, in order of first appearance; at most eight are shown, followed by `,+N` for any others. A summary block without matched words adds none; when no snippet matched any word, the field and the Clanker line are left out. A prompt that injects nothing prints neither line. The short Clanker line has no budget, timing or task-pause annotations.

### `get_project_summary`

Get a project's summary card and list of indexed documents. The summary is cut at 6,000 characters (`data.summaryTruncated`) and the truths list at 20 entries of 300 characters; the message names the `get_memory_detail` id for the full text.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `name` | string | yes | Project name (e.g. "my-app", "backend"), or `store/project` to read one store's copy. A bare name that several stores have means the primary store's. |

### `list_projects`

List all projects in the active phren profile with a brief summary of each. Shows which documentation files exist per project.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `page` | number | no | 1-based page number (default 1). |
| `page_size` | number | no | Results per page (default 20, max 50). |

### `get_findings`

List recent findings for a project without requiring a search query. In a team store this includes the journal entries not yet folded into FINDINGS.md, with `J` ids.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `limit` | number | no | Max rows to return (1-200, default 50). Fewer come back when the rows would not fit the response budget; the message then names the offset to continue from. |
| `offset` | number | no | Skip the first N rows. `data.next_offset` is the offset of the next page (`null` when none remain). |
| `include_superseded` | boolean | no | Include superseded findings (legacy compatibility flag). |
| `include_history` | boolean | no | Include historical findings (`superseded`, `retracted`). |
| `status` | enum | no | Filter by lifecycle status: `active`, `superseded`, `contradicted`, `stale`, `invalid_citation`, `retracted`. |

Each returned finding includes its `citationData` and, when it is linked to a function, type or variable, that name in a top-level `symbol` field.

---

## Daily Notes

Notes are lightweight, user-authored scratch context stored in `<project>/notes/YYYY-MM-DD.md`. They are indexed for explicit search and synchronized with team stores, but are excluded from automatic prompt injection, finding decay/review, and the fragment graph. Promote a note when it becomes durable reusable knowledge.

### `get_notes`

List daily notes newest-first.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name, optionally store-qualified. |
| `date` | string | no | Filter to a `YYYY-MM-DD` date. |
| `limit` | number | no | Maximum results (1-500, default 100). |

### `add_note`

Add Markdown text to a daily note file.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name, optionally store-qualified. |
| `text` | string | yes | Note text; multiple lines and Markdown are supported. |
| `date` | string | no | Target `YYYY-MM-DD`; defaults to today. |

### `edit_note`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `note` | string | yes | Stable `nid:xxxxxxxx` or unambiguous text match. |
| `text` | string | yes | Replacement Markdown text. |

### `remove_note`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `note` | string | yes | Stable `nid:xxxxxxxx` or unambiguous text match. |

### `promote_note`

Copy a note into `FINDINGS.md` and mark the original as promoted without deleting it.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `note` | string | yes | Stable `nid:xxxxxxxx` or unambiguous text match. |
| `findingType` | enum | no | `decision`, `pitfall`, `pattern`, or `bug`. |

---

## Issues

Work lives in forge issues: gitboy repositories and GitHub. Phren reads and writes them through the forge layer described in [Forge issues](issues.md): a repository reference (`owner/name`, `domain/owner/name` or a URL) or a Phren project whose `issues:` setting or checkout names one. `list_issues` and `get_issue` are in the core profile; the rest are full-profile tools. `assignee: "me"` and `claim_issue` use the signed-in forge user, and a claim's computer name is this computer's Phren name. Forge failures come back as `{ ok: false, error, errorCode }` with `errorCode` one of `AUTH`, `NOT_FOUND`, `FORBIDDEN`, `RATE_LIMITED`, `UNAVAILABLE`, `INVALID` or `CONFLICT`; tokens never appear in the message.

### `list_issues`

List issues across one or more repositories, or a project's repository. Defaults to open issues, 50 results (maximum 200), newest update first. A successful response carries `repos`, `issues`, and typed per-repository `errors` in `data`. If every repository fails, the result has `ok: false`, a forge `errorCode`, and the per-repository errors in `data.errors`. With neither `repos` nor `project`, Phren reads every project that has a resolvable issue repository.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `repos` | string[] | no | Repository references: `owner/name`, `domain/owner/name`, or a URL. |
| `project` | string | no | A Phren project; its `issues:` setting or checkout origin names the repository. With `repos`, it supplies the forge domain for a bare `owner/name`. |
| `state` | enum | no | `open` (default), `closed` or `all`. |
| `assignee` | string | no | Only issues assigned to this user; `me` means the signed-in forge user. |
| `label` | string | no | Only issues with this label. |
| `search` | string | no | Only issues whose title or body contains this text. |
| `limit` | number | no | Maximum issues to return (1-200, default 50). |

### `get_issue`

Read one issue by repository and number. Returns its title, body, state, labels, assignees, claim (`claimedBy`: user and computer) and every Markdown checkbox parsed from the body.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `repo` | string | one of | Repository reference. |
| `project` | string | one of | Phren project whose issue repository to use. |
| `number` | number | yes | Issue number. |

### `create_issue`

Open an issue. `checklist` becomes the managed block between `<!-- phren:checklist -->` and `<!-- /phren:checklist -->` in the body; the rest of the body is kept exactly as given. Missing labels are created on demand.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `repo` | string | one of | Repository reference. |
| `project` | string | one of | Phren project whose issue repository to use. |
| `title` | string | yes | Issue title. |
| `body` | string | no | Markdown body. |
| `checklist` | string[] | no | Steps to add as an unchecked checklist. |
| `labels` | string[] | no | Labels to set. |

### `update_issue`

Change an issue's title, body, checklist, labels or state. `checklist` is the complete list and replaces the managed block; pass the items you want in that block. `add_labels` and `remove_labels` change individual labels; use `claim_issue` for a `working-on:<computer>` claim.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `repo` | string | one of | Repository reference. |
| `project` | string | one of | Phren project whose issue repository to use. |
| `number` | number | yes | Issue number. |
| `title` | string | no | New title. |
| `body` | string | no | New Markdown body. |
| `checklist` | `{text, done?}[]` | no | The complete checklist. |
| `add_labels` | string[] | no | Labels to add. |
| `remove_labels` | string[] | no | Labels to remove. |
| `state` | enum | no | `open` or `closed`. |

### `claim_issue`

Assign the issue to the signed-in user and label it `working-on:<this computer>` if no other computer holds it. A competing claim returns `CONFLICT` with the computer name. `release: true` removes this computer's label and the matching assignment. Phren verifies both changes with a fresh read. On a public repository no label is set: the assignee alone holds the claim, and an issue already assigned to anyone returns `CONFLICT`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `repo` | string | one of | Repository reference. |
| `project` | string | one of | Phren project whose issue repository to use. |
| `number` | number | yes | Issue number. |
| `release` | boolean | no | Release this computer's claim instead of taking one. |

### `comment_issue`

Post one comment on an issue and return its URL in `data.url`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `repo` | string | one of | Repository reference. |
| `project` | string | one of | Phren project whose issue repository to use. |
| `number` | number | yes | Issue number. |
| `body` | string | yes | Comment text. |

### `close_issue`

Close an issue, optionally posting one comment first. Closing an already closed issue returns it unchanged and still posts the comment.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `repo` | string | one of | Repository reference. |
| `project` | string | one of | Phren project whose issue repository to use. |
| `number` | number | yes | Issue number. |
| `comment` | string | no | Comment to post as the issue closes. |

---

### Hook issue routes

Forge issues live in `packages/cli/src/forge/` and reach the phone through the
Hook's owner-only routes, advertised as `capabilities.issues: 1`. The five
writes also require the paired phone's owner-proof signature once it has signed
one, and refuse peers and agent origins. See [Issues](issues.md) for repository
selection and credentials.

| Route | Inputs | Answer |
| --- | --- | --- |
| `GET /v1/issues` | `repos` (repeatable or comma-separated), `state`, `assignee`, `label`, `search`, `limit` (1-200) | `{issues, errors, truncated}`; without `repos`, every store project whose repository resolves, cached five minutes. |
| `GET /v1/issues/item` | `repo`, `number` | `{issue}` with the full body. |
| `POST /v1/issues/create` | `repo`, `title`, optional `body`, `checklist`, `labels` | `{ok:true, issue}`. |
| `POST /v1/issues/edit` | `repo`, `number`, optional `title`, `body`, `checklist`, `addLabels`, `removeLabels`, `state` | `{ok:true, issue}`. |
| `POST /v1/issues/comment` | `repo`, `number`, `body` | `{ok:true, url}`. |
| `POST /v1/issues/claim` | `repo`, `number`, optional `computer`, `release` | `{ok:true, issue}`. |
| `POST /v1/issues/close` | `repo`, `number`, optional `comment` | `{ok:true, issue}`. |

Lists stay under 256 KB: bodies are cut to 2,000 characters and marked
`truncated: true`, and rows are dropped with a top-level `truncated: true` when
the answer would be larger; `/v1/issues/item` has the whole body. Forge failures
map to `auth` 502, `not-found` 404, `forbidden` 403, `rate-limited` 429,
`unavailable` 503 and `invalid` 400, with a `forge-<code>` code.

---

## Finding Capture

### `add_finding`

Record a single insight to a project's FINDINGS.md. Call this the moment you discover a non-obvious pattern, hit a subtle bug, or find a workaround.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `finding` | string or string[] | yes | The insight, as a single bullet point (or an array of bullet points for batch capture). Be specific enough to act on without extra context. Line breaks become spaces: a finding is one line. |
| `citation` | object | no | Optional source citation: `{ file?, line?, repo?, commit?, name? }`. `name` links the finding to a function, type or variable; the older `symbol` spelling is accepted until 0.3.1. Used with a single finding, also when it arrives as an array of one. |
| `sessionId` | string | no | Full Phren session UUID from `session_start`. Pass it to include this write in session metrics. |
| `findingType` | enum | no | Prefix the finding, or each finding of a batch without a tag, inline with a type tag. One of: `decision`, `pitfall`, `pattern`, `bug`. |
| `scope` | string | no | Optional memory scope label (defaults to `shared`; for example `researcher` or `builder`). |

Active findings in `FINDINGS.md` use fuzzy duplicate detection. Topic archives (including `.older.md`) block only exact matches after normalizing case and whitespace, removing comments and confidence markers, and ignoring a leading type tag. Only archive bullets with status `active` block an add. A skipped archive duplicate names the original `fid` or file in the message; batch responses also include `duplicates` entries with `text`, `file`, and `fid` when present.

The finding is always saved as `active`. `add_finding` never auto-marks a finding as `contradicted`: instead it runs cheap lexical heuristics (no extra LLM/API call) and, when an existing finding looks like a possible duplicate or contradiction, returns it in the response as `potentialDuplicates` / `potentialConflicts` for the calling agent to judge. If a returned candidate is a genuine contradiction, resolve it explicitly with `resolve_contradiction` (or `supersede_finding`); if it is unrelated, ignore it. (Opt-in LLM-confirmed contradiction detection is still available via `PHREN_FEATURE_SEMANTIC_CONFLICT`.)

The stored citation names the repo by its `origin` remote (`github.com/owner/repo`) with a repo-relative `file`, so any computer with a clone can check it; `citation.repo` and an absolute `citation.file` are converted. With no `repo` or `file`, the project's checkout on this computer supplies the remote and `HEAD` commit, and a file only when the finding names exactly one file it tracks. A line is never inferred. See [store-format.md](store-format.md#3-metadata-comments).

`citation.name` names the function, type or variable the finding is about, as `Name`, `Type.member` or `name()`. When the project has a code index, the finding text is scanned for a name that resolves to exactly one declaration (four or more characters, and not a local variable unless exported) and that link is attached automatically; the finding text is never rewritten. An explicit `name` is validated against the index and stored either way: an unresolved one is kept and marked unresolved (the stored citation keeps its `symbol` and `symbol_unresolved` keys), the counterpart of an invalid file citation, and the trust filter treats it as `invalid_citation`.

### `supersede_finding`

Mark an existing finding as superseded by a newer finding.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `finding_text` | string | yes | Finding selector (supports `fid:`, exact text, or partial match). |
| `superseded_by` | string | yes | New finding text that supersedes the old one, or the `fid:` of a finding in any tier, whose text is used. The first 60 characters are stored. |

### `retract_finding`

Retract an existing finding and record the reason in lifecycle metadata.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `finding_text` | string | yes | Finding selector (supports `fid:`, exact text, or partial match). |
| `reason` | string | yes | Retraction reason. |

### `resolve_contradiction`

Resolve a contradiction between two findings and update lifecycle statuses.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `finding_text` | string | yes | First finding selector (`fid:`, exact text, or partial match). |
| `finding_text_other` | string | yes | Second finding selector (`fid:`, exact text, or partial match). |
| `resolution` | enum | yes | One of: `keep_a`, `keep_b`, `keep_both`, `retract_both`. |

These three tools (`revise_finding` actions `supersede`, `retract` and `resolve_contradiction`) also work on archived findings. A selector is matched in `FINDINGS.md` first, as before. When nothing there matches, it is looked up in the topic archives and their `.older.md` files by `fid:` or full text (case, whitespace, comments and a leading type tag aside; no partial matches), and that one bullet's line is rewritten with the same lifecycle comments; nothing else in the archive file changes. When the text matches more than one finding, nothing is changed and the error response carries `data.candidates`, each with `tier`, `file`, `line` and `fid` when it has one. Bullets inside a legacy `<details>` block in `FINDINGS.md` stay read-only. Responses include `tier` (`active`, `topic`, or `older`) and `file` for each changed finding.

### `get_contradictions`

List unresolved contradicted findings (status = `contradicted`) in one project or across all projects, including topic archives and their `.older.md` files. Each result keeps its existing fields and includes `tier` (`active`, `topic`, or `older`) and `file` (the absolute path to the containing file).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | no | Optional project filter. Omit to scan all projects. |
| `finding_text` | string | no | Optional finding selector (`fid:`, exact text, or partial match). |

### `edit_finding`

Edit a finding in place while preserving inline metadata such as `fid` and citations.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `old_text` | string | yes | Existing finding text to match. |
| `new_text` | string | yes | Replacement finding text. |

### `remove_finding`

Remove a finding from FINDINGS.md by matching text.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `finding` | string | yes | Partial text to match against existing findings. |

### `change_findings`

Merge two findings, or remove one, as a single step that can be undone. A merge keeps the first finding's id and metadata, writes one bullet and refuses a result over 2,000 characters, findings with different scopes and findings that are no longer active; nothing is changed when it refuses. The result's `undo` code works once, in the same server process, and puts the original lines back.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name, optionally store-qualified. |
| `operation` | `merge`, `remove` or `undo` | yes | What to do. |
| `findings` | string[] | for merge and remove | Two findings to merge or one to remove, each as `fid:xxxxxxxx` or its whole text. |
| `undo` | string | for undo | The code an earlier merge or removal returned. |

### `push_changes`

Commit and push any changes in the phren repo, and commits an earlier push could not send. Team stores follow: only their team paths, and never a readonly or pull-only store. While a merge or rebase is unfinished in a store, nothing is saved there and the message says so.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `message` | string | no | Commit message. Defaults to "update phren". |

Finding lifecycle and impact scoring notes:
- Lifecycle state is stored inline on finding bullets (for example: active, superseded, contradicted, retracted).
- Hook/context injection records which finding IDs were surfaced.

---

## Memory Quality

### `pin_memory`

Pin a standing rule only when the owner explicitly asks to remember it permanently. Truths are injected every session and never decay. Use `add_finding` for other knowledge, including decisions, current policies and workarounds. Pinning rejects clearly time-limited text and warns when wording could describe either a standing rule or a temporary instruction.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `memory` | string | yes | The standing rule the owner explicitly asked to remember permanently. |
| `ownerRequested` | literal `true` | yes | Confirm the owner explicitly asked to remember the rule permanently. |

### `unpin_memory`

Remove an exact truth from the project. In the core profile use `revise_finding(action: "unpin")`. Include the pin date or full Markdown bullet if the text could identify multiple entries. To keep the text as a finding, save the finding before unpinning.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `memory` | string | yes | Exact truth text, with optional bullet prefix and pin-date annotation. |

### `get_truths`

Read all pinned truths for a project. Returns the full list of truth entries from truths.md.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |

### `memory_feedback`

Record feedback on whether an injected memory was helpful or noisy.

Only explicit feedback moves the feedback multiplier in retrieval ranking: this tool (also available as `revise_finding action=feedback`), CLI `quality-feedback`, and CI failures tied to a finding. Each `helpful` adds 0.15, `reprompt` subtracts 0.2, and `regression` subtracts 0.4 from a starting multiplier of 1, clamped to 0.2–1.5. Impressions, recent use, and heuristic session counts do not affect it; entries without explicit feedback keep a multiplier of 1.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `key` | string | yes | Memory key to score. |
| `feedback` | enum | yes | One of: `helpful`, `reprompt`, `regression`. |

---

## Data Management

### `add_project`

Bootstraps a repo or working directory into phren and adds it to the active profile. Pass the path explicitly; when no `profile` is provided, phren uses `PHREN_PROFILE` or the current machine mapping from `machines.yaml`.
Creates or copies `AGENTS.md`, `summary.md`, `FINDINGS.md` under `~/.phren/<project>`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | yes | Project path to import. Pass the current repo path explicitly. |
| `profile` | string | no | Profile to update. Defaults to the active profile. |
| `ownership` | enum | no | Repo-file ownership mode: `phren-managed`, `detached`, or `repo-managed`. |

### `export_project`

Export a project's data (findings, summary, AGENTS.md) as portable JSON.
Use `phren export vault <dir>` to generate linked Markdown notes across projects. [Obsidian vault export](obsidian.md)

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name to export. |

### `import_project`

Import project data from a previously exported JSON payload. Creates the project directory if needed.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `data` | string | yes | JSON string from a previous `export_project` call. |

### `manage_project`

Archive or unarchive a project. Archive renames the directory with `.archived` suffix, removing it from the active index without deleting data.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `action` | enum | yes | `archive` or `unarchive`. |

In the core profile use `phren_admin(action: "manage_project", project, operation: "archive"|"unarchive")`: `phren_admin`'s own `action` names the tool, so the inner choice goes in `operation`.

---

## Fragment Graph

Phren indexes Obsidian-style wikilinks in findings and reference docs as mentions of the target note name. For example, `[[Guides/Deployment.md#Rollout|Release guide]]` links to the `deployment` fragment. Wikilinks inside fenced code, indented code, inline code, or HTML comments are ignored. Use the CLI to add a vault's notes as reference docs. [Obsidian vault import](obsidian.md#import-a-vault)

### `search_fragments`

Find fragments by name and count the linked documents.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | string | yes | Fragment name to search for (partial match). |
| `project` | string | no | Optional project filter. |
| `limit` | number | no | Max results (default 10). |

### `get_related_docs`

Compatibility: graph tools use the established `entity` / `entity_type` parameter
keys for fragments. `manual-links.json` retains `entity` / `entityType`, and the
rebuildable SQLite graph retains `entities`, `entity_links`, and `global_entities`.
These internal names do not introduce additional user-facing concepts. The
`canonical` document type and `search --type canonical` continue to mean
`truths.md`. Keeping these identifiers avoids breaking existing tools and filters.

Get docs linked to a named fragment, with snippets from the indexed documents in their stores.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `entity` | string | yes | Fragment name to look up related documents for. |
| `project` | string | no | Optional project filter. |
| `limit` | number | no | Max docs to return (default 10). |

### `read_graph`

Read the fragment graph for a project or all projects.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | no | Project name. Omit to read the graph across all projects. |
| `limit` | number | no | Max fragments to return (default 500, max 2000). |
| `offset` | number | no | Pagination offset (default 0). |

### `link_findings`

Manually link a finding to a fragment. The link persists to `manual-links.json` and survives graph rebuilds.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `finding_text` | string | yes | Text of the finding to link. |
| `entity` | string | yes | Fragment name to link to (e.g. "Redis", "Docker"). |
| `relation` | string | no | Relationship type (e.g. "mentions", "implements"). |
| `entity_type` | string | no | Fragment type label (for example `library`, `service`, `concept`, `architecture`). Defaults to `fragment`. |

### `cross_project_fragments`

Find fragments that appear in multiple projects. Useful for discovering shared patterns and dependencies.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `entity` | string | yes | Fragment name to search for (partial match). |
| `exclude_project` | string | no | Exclude one project from the result set. |
| `limit` | number | no | Max results (default 20). |

---

## Session Management

Pass the full Phren session UUID whenever supplying a `sessionId` to an MCP tool.

### `session_start`

Mark the start of a session. Returns the project's last summary, its five newest findings in force and its preferences. Designed for agents without native lifecycle hooks.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | no | Project name to scope the session to. |
| `agentScope` | string | no | Optional memory scope for the session (for example `researcher` or `builder`). |
| `connectionId` | string | no | Optional stable client identifier. Bind once at `session_start`, then use it instead of passing `sessionId` every time. |

### `session_end`

Mark the end of a session and save a summary for the next session. Reports duration and findings added.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `summary` | string | no | Free-text summary of what was accomplished. |
| `sessionId` | string | no | Full Phren session UUID returned by `session_start`. Required unless you pass `connectionId`. |
| `connectionId` | string | no | Stable client identifier previously passed to `session_start`. Required unless you pass `sessionId`. |

### `session_context`

Get the current session state including project, duration, and findings added so far.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `sessionId` | string | no | Full Phren session UUID returned by `session_start`. Required unless you pass `connectionId`. |
| `connectionId` | string | no | Stable client identifier previously passed to `session_start`. Required unless you pass `sessionId`. |

### `session_history`

List recent sessions, or drill into one session to return artifacts (findings) linked to that session.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `limit` | number | no | Max sessions to return (default 20). |
| `sessionId` | string | no | Full Phren session UUID for detailed artifacts. |
| `project` | string | no | Optional project filter for listing or artifact drill-down. |

---

## Skills Management

### `list_skills`

List installed skills with resolved metadata (name, command, aliases, scope, enabled/visible state, command registration state).
Discovery skips dangling symlinks and links to targets other than files or folders. The remaining skills are listed as usual.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | no | Filter skills to a specific project. Omit to list all skills (global + per-project). |

### `read_skill`

Read the full content of a skill file including parsed frontmatter.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `name` | string | yes | Skill name (e.g. "commit", "review-pr"). |
| `project` | string | no | Project scope. Omit to search global skills. |

### `write_skill`

Submit a skill change for owner approval. A successful response has
`ok: true`, `pending: true`, and the CLI approval command. Use
`phren skills pending` to find the local proposal file and review its contents.
Run `phren skills approve <name>` to apply it or `phren skills reject <name>`
to discard it. Add `--project <name>` for a project skill. After approving a new
skill, run `phren skills sync <project|global>` if you use a managed skill mirror.
Only one version can
be pending per skill. To submit a different version, resolve the current
proposal first.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `name` | string | yes | Skill name. |
| `content` | string | yes | Full skill file content (frontmatter + body). |
| `scope` | string | yes | Where to save: `global` or a project name. |

### `remove_skill`

Delete a skill file.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `name` | string | yes | Skill name to remove. |
| `project` | string | no | Project scope. Omit to remove from global skills. |

### `toggle_skill`

Enable or disable an installed skill without deleting its file. Pending changes require CLI approval.
Choices are stored in the synced `.config/skill-preferences.json` (schema 1,
`enabledSkills` keys `<source-scope>:<lowercase-name>`). An explicit shared
choice takes precedence over legacy machine-local `disabledSkills`; absent
keys keep that computer's existing preference. Selecting an inherited global
skill changes its global source setting for all projects. It does not create
a project override of the global skill. Updated desktop clients apply phone
changes to existing managed mirrors after pulling; agent reload boundaries
still apply.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `name` | string | yes | Skill name to toggle. |
| `enabled` | boolean | yes | `true` to enable, `false` to disable. |
| `project` | string | yes | Skill scope: `global` or a project name. |

Skill resolution behavior:
- Source precedence: project scope overrides global scope for same skill name.
- Alias/command collisions are detected and marked unregistered in generated command output.
- Visibility gating: disabled skills stay on disk but are hidden from active agent links.
- Generated artifacts: `.claude/skill-manifest.json` and `.claude/skill-commands.json`.

---

## Hooks Management

Add custom hooks from the CLI with `phren hooks add-custom <event> <command>`.
For a webhook, use `phren hooks add-custom <event> --webhook <url>` with optional
`--secret <secret>` and `--timeout <ms>`.

### `list_hooks`

Show hook enable/disable status for all tools (claude, copilot, cursor, codex), custom hooks, and config paths.

Integration model:
- Claude uses full native lifecycle hooks (`SessionStart`, `UserPromptSubmit`, `Stop`).
- Copilot/Cursor/Codex use generated hook config plus session wrappers that enforce start/stop lifecycle behavior around tool invocation.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | no | Include project-level lifecycle hook overrides from `<phrenPath>/<project>/phren.project.yaml`. |

### `toggle_hooks`

Enable or disable hooks globally, for a specific tool, or for a tracked project.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `enabled` | boolean | yes | Whether to enable or disable hooks. |
| `tool` | string | no | Specific tool to toggle (e.g. "claude", "cursor"). Omit for global toggle. |
| `project` | string | no | Tracked project name for project-level lifecycle hook overrides. |
| `event` | string | no | Optional lifecycle event for a project override: `UserPromptSubmit`, `Stop`, `SessionStart`, `PostToolUse`. Requires `project`. |

### `remove_custom_hook`

Remove custom hooks by event and optional command match.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `event` | string | yes | Hook event to remove. |
| `command` | string | no | Specific command to remove. Omit to remove all hooks for the event. |

---

## Operations and Review

### `health_check`

Return runtime health status (version, profile, project count, index status, MCP/hooks state) and consolidation status for all projects.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `include_consolidation` | boolean | no | Include consolidation status for all projects (default true). |

### `list_hook_errors`

Read recent hook/debug failures from runtime logs. Every line of
`hook-errors.log` counts; a JSON line of `debug.log` counts when its `level` is
`error` or `warn`, and any other line when it names a failure (error, failed,
timeout, ENOENT and the like).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `limit` | number | no | Max rows to return (default 20). |

### `get_review_queue`

Read review queue items for one project or all active-profile projects. The review queue is read-only.

The optional queue is retained for quarantined candidates and deliberate manual
triage (September 2026 decision). Normal agent memory capture does not require
the user to approve each finding. `memory_feedback` adjusts retrieval ranking;
it does not replace the trust boundary around unreviewed candidate content.
There is not sufficient usage evidence to remove the working queue safely.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | no | Optional project filter. |

### `manage_review_item`

Manage a review queue item: approve (**promotes** the queued line into FINDINGS.md through the same path a direct add uses, dedup, fid assignment, citation metadata, and the findings-cap auto-archive all apply; if the finding is already live or already archived to `reference/topics/`, approve just dequeues it), reject (removes from queue AND from FINDINGS.md), or edit (updates text in both).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name. |
| `line` | string | yes | The raw queue line text (as returned by `get_review_queue`). Max 10,000 chars. |
| `action` | enum | yes | Action to perform: `approve`, `reject`, or `edit`. |
| `new_text` | string | no | The new finding text. Required when action is `edit`. Max 10,000 chars. |

In the core profile use `phren_admin(action: "manage_review_item", project, line, operation: "approve"|"reject"|"edit")`: `phren_admin`'s own `action` names the tool, so the inner choice goes in `operation`.

### `doctor_fix`

Run doctor self-heal checks and apply fixes (missing files, broken symlinks, stale locks).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `check_data` | boolean | no | Also validate data files (findings) for structural issues. |

### `store_list`

List all registered phren stores and their sync status. Shows the primary store plus any team or readonly stores from the store registry.

*No parameters. Accepts an empty input.*

---

## Extraction

### `auto_extract_findings`

Extract candidate findings from session/transcript context for bulk capture workflows.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name to save findings to. |
| `text` | string | yes | Source text to mine for finding candidates (max 10,000 chars). |
| `model` | string | no | Optional Ollama model override. |
| `dryRun` | boolean | no | If true, return extracted candidates without writing findings. |

---

## Configuration

### `get_config`

Read current governance and policy configuration. Supports all config domains including topic.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `domain` | enum | no | Config domain to read: `proactivity`, `findingSensitivity`, `retention`, `workflow`, `access`, `index`, `topic`, `dreaming`, or `all` (default). |
| `project` | string | no | Project name. When provided, returns merged view with project overrides and `_source` annotations. Required for `topic` domain. |

### `set_config`

Update configuration for a specific domain. Unified setter for all config domains.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `domain` | enum | yes | Config domain: `proactivity`, `findingSensitivity`, `retention`, `workflow`, `access`, `index`, `topic`, or `dreaming`. |
| `settings` | object | yes | Domain-specific settings (see below). |
| `project` | string | no | Project name. When provided, writes to project's `phren.project.yaml` instead of global `.config/`. Required for `topic` domain. |

**Domain-specific settings:**

- **proactivity**: `{ level: "high"|"medium"|"low", scope?: "base"|"findings" }`
- **findingSensitivity**: `{ level: "minimal"|"conservative"|"balanced"|"aggressive" }`
- **retention**: `{ ttlDays?, retentionDays?, autoAcceptThreshold?, minInjectConfidence?, decay?: { d30?, d60?, d90?, d120? }, budgets?: { reviewEntries?, runtimeMB?, fanoutArchiveMB?, runtimeAgeOut?, runtimeAgeOutDays? } }`. With `project`, only `budgets.reviewEntries` is written.
- **workflow**: `{ lowConfidenceThreshold?, riskySections?, findingSensitivity? }`
- **index**: `{ includeGlobs?, excludeGlobs?, includeHidden? }`. Use relative patterns of at most 1024 characters without `..`, backslashes, or control characters.
- **topic**: `{ topics: [{ slug, label, description?, keywords? }], domain? }`
- **dreaming**: `{ enabled?, mode?: "propose"|"apply", cadence?: "nightly"|"idle"|"weekly"|"manual", window?: "HH:MM-HH:MM", idleMinutes?, lookbackHours?, maxChanges?, injectBudgetKB?, phases?: ("capture"|"correct"|"organize"|"prune")[], model?, clear?: string[] }`. Global values live in `.config/dreaming.json`, a project's in `config.dreaming` of its `phren.project.yaml`; `clear` (with `project`) removes that project's override of the named keys so they inherit again. Off by default; see [Dreaming](dreaming.md).

---

## Dreaming

An offline pass that reorganizes a project's memory between sessions ([Dreaming](dreaming.md)). The Hook starts scheduled dreams on its own when a project's `dreaming` config enables them; these tools run, inspect and read them. In the core profile they are reached through `phren_admin`. CLI: `phren dream run|apply|status|log`.

### `dream_run`

Run a dream now. Returns `busy` while another dream or proposal decision holds the project lock, and `disabled` while dreaming is off unless `force`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name, optionally store-qualified. |
| `dryRun` | boolean | no | Return the changeset without writing anything. |
| `mode` | enum | no | `propose` or `apply`; overrides `dreaming.mode` for this run. |
| `force` | boolean | no | Run even when dreaming is disabled for the project. |

### `dream_status`

Enabled, mode, cadence, window, last run (`dreams/last-run.json`), next eligible time and the last run's outcome counts. Without `project`, every project in the active profile. The next eligible time follows timing only; the Hook also waits while an agent works in the project.

`acceptance.runs` is the number of stored runs in the window. Each `acceptance.byOp` entry reports `proposed`, `applied`, `rejected`, `pending`, `conflicted`, `skipped` and `acceptRate` for a structured operation in propose mode. The rate is `applied / (applied + rejected)`, or `null` while no proposal has been applied or rejected. Structured `applied` and `skipped` outcomes from 0.3.97 are counted. Additions approved through the review queue are not counted. The acceptance trial covers `correct` and `prune`. `conflicts` lists unresolved proposals by `runId`, `index`, `op` and active decisions.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | no | Project name, optionally store-qualified. |
| `limit` | number | no | Most recent stored runs to summarize per project (1–500, default 20). |

### `dream_apply`

Apply or reject pending structured proposals from a stored dream (`dreams/<runId>.json`), or explicitly resolve opposing decisions. Applying rechecks its target findings and refuses missing or changed targets. A retry on the same computer uses the local intent to record a completed mutation, resume an untouched one, or report that its result could not be verified. After reconciling the memory changes for a conflicted proposal, use `resolve` to append a decision that supersedes its active decisions. A plain apply can retry publication of deferred additions through the ordinary review queue. The `pendingProposals` totals in status and log include those additions, while per-operation acceptance covers structured proposals only.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name, optionally store-qualified. |
| `runId` | string | yes | The dream's run id (`phren dream log` lists them). |
| `only` | number[] | no | Zero-based proposal indices. Omit to select all pending proposals. |
| `reject` | boolean | no | Reject the selected proposals. Defaults to `false`. |
| `resolve` | enum | no | `applied` or `rejected`. Supply one conflicted index in `only`. |
| `reason` | string | no | Reason to record with a rejection or resolution. |

### `dream_log`

The latest entries of the project's dream journal (`dreams/journal.md`), newest first.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name, optionally store-qualified. |
| `limit` | number | no | Entries to return (1–500, default 20). |

---

## Runtime Notes

### Governance identity and RBAC

- Actor identity is resolved from `PHREN_ACTOR` (in trusted/test contexts) or OS user identity.
- Access policy comes from `.config/access-control.json` with local augmentation from `.runtime/access-control.local.json`.
- RBAC is enforced before write/policy/delete operations.

### Web UI security model

- Web UI binds loopback-only (`127.0.0.1`).
- A random per-run auth token is required.
- Mutating routes require CSRF tokens (single-use, TTL-bound).
- CSP and anti-framing response headers are set by default.

### Telemetry model

- Telemetry is opt-in (`phren config telemetry on`).
- Data is stored locally in `.runtime/telemetry.json`.
- No external reporting is sent by default.

---

Maintenance tools (govern, prune, consolidate, extract) are CLI-only. See `phren config` and `phren maintain`.

---

## Topic Summaries

Summaries written by the agent itself, with the model it is already running as; no API key and no local model. Driven by the `/phren-summarize` skill. In the core profile both are reached through `phren_admin`.

### `get_topic_summaries`

Every `reference/topics` file of a project with its bullet count, its current `## Now` text and whether that text is structural or prose. Pass `topic` to also get that topic's newest bullets.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name, optionally store-qualified. |
| `topic` | string | no | A topic slug from the list; returns its newest bullets. |
| `bullets` | number | no | How many of the newest bullets to return for `topic` (5–200, default 60). |

---

### `set_topic_summary`

Store the paragraph you wrote as the topic's `## Now` block and refresh the project's `What phren knows` block. Refused, with the offending names returned, if the paragraph names anything the topic's bullets do not.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name, optionally store-qualified. |
| `topic` | string | yes | Topic slug, as listed by `get_topic_summaries`. |
| `text` | string | yes | Four to six plain sentences; only facts the bullets state, names spelled as the bullets spell them. |

---

## Code Index

Read tools over the local code index the `code` module keeps per project under `<store>/.runtime/code/<project>.sqlite`. The module is off by default; enable it with `phren modules enable code`, then build the index with `phren code index <project>` (`--repo <path>` for a checkout the project does not register). Results are compact text, one line per hit, not JSON. The `/code` skill drives them.

### `code_search`

Find functions, methods, types and variables by name, signature or doc comment. Use it instead of grep when you want a declaration rather than raw text. Ranking is exact name, then prefix, then FTS5 relevance, then how often it is used.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name, optionally store-qualified. |
| `query` | string | yes | A name, or words from its signature or doc comment. |
| `kind` | enum | no | `function`, `method`, `class`, `struct`, `enum`, `interface`, `type` or `variable`. |
| `limit` | number | no | Maximum hits (1-100, default 20). |

### `code_definition`

Go to where a function, method, type or variable is defined. Accepts `Foo`, `Foo.bar` and `bar()`; returns the file and lines, signature, doc, the last change (blame hash and date, never a name) and a source snippet of at most 40 lines. When a common name matches several declarations it prefers an exported, non-variable one and reports the candidate count. After the snippet it adds a `Findings` block, one line per finding linked to it (its id and first 160 characters), read from the project's FINDINGS.md and archived topic files.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name, optionally store-qualified. |
| `name` | string | yes | What to look up: `Foo`, `Foo.bar` or `bar()`. The older `symbol` spelling is accepted until 0.3.1. |

### `code_references`

Every place a function, method, type or variable is used, grouped by file, with a total and a candidate count when the name is ambiguous. Accepts the same name forms as `code_definition`. Only uses the index could resolve to exactly one definition are counted.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name, optionally store-qualified. |
| `name` | string | yes | What to look up: `Foo`, `Foo.bar` or `bar()`. The older `symbol` spelling is accepted until 0.3.1. |
| `limit` | number | no | Maximum reference lines (1-500, default 200). |

### `code_outline`

A file's functions, types and variables in source order, methods nested under their class or container, with line, signature and doc. Use it before reading a large file.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name, optionally store-qualified. |
| `path` | string | yes | Project-relative file path, as stored in the index. |

### `code_usage`

The most used and least used functions and types, by how many places use them, so rarely used code is visible too. Local variables are left out of the most-used list so a busy local or a one-letter loop name cannot dominate it.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | yes | Project name, optionally store-qualified. |
| `top` | number | no | How many most used and how many least used (1-100, default 10). |

CLI equivalents: `phren code search <project> <query> [--kind k] [--limit n]`, `phren code def <project> <name>`, `phren code refs <project> <name>`, `phren code outline <project> <path>`, `phren code usage <project> [--top n]`.

### Hook routes

The `code` module exposes these routes through Hook's private HTTP pipe. All
require `project`; GET routes accept optional `store` in the query, and POST
routes accept it in the JSON body. The selector must resolve uniquely to an
available registered store by ID, name or GitHub repository name. Omitting it
uses the Hook's base store. A selected read-only store rejects note and reindex
writes. A missing index returns 404 with the `phren code index` command.

| Method and path | Other inputs | Result |
| --- | --- | --- |
| `GET /v1/code/status` | None | File, declaration and use counts, languages, counts per kind, last index time and the most used functions and types. |
| `GET /v1/code/tree` | `directory`, optional relative directory | `{project, directory, entries}`; immediate indexed children with `path`, `directory`, descendant `files`, declaration count (`symbols`) and `languages`. |
| `GET /v1/code/search` | `q`, optional `kind`, `directory`, `limit` (1-500, default 20) | `{project, query, symbols}`: matching functions, types and variables, ranked by exact name, prefix, full-text relevance and usage. |
| `GET /v1/code/files` | `name` (filename or relative path suffix), optional `limit` (1-100, default 20) | `{project, name, files: [{path, language}], truncated}`: exact, case-sensitive filename/suffix matches in the index, including files without declarations. Exact paths come first, then shorter paths. `%` and `_` are literal characters. Advertised as `codeFiles`. |
| `GET /v1/code/outline` | `path`, relative file path | `{project, path, entries}` in source order with nested members. |
| `GET /v1/code/outline-summary` | `paths`, a JSON array of 1-200 relative paths | `{project, entries}` with declaration totals and up to three leading kinds per file or directory, including descendants. Kept for phones older than 1.0.3; newer phones use `change-counts`. |
| `GET /v1/code/change-counts` | `paths`, a JSON array of 1-200 relative paths | `{project, entries}`, one per path: `functions` and `types`, each `{changed, added}`, from the working-tree diff (an untracked file is new throughout), and `first`, the first function or type to open. The Changes tree's chips read like "2 functions changed · 1 new type". |
| `GET /v1/code/changed` | None beyond `project` | `{project, files}`: what changed, the functions, types and variables that today's agent sessions (the Hook's recorded edits in this checkout) and the last 10 commits touched, grouped by file, most recent work first. Each item has `name`, `kind`, `family` (`function`, `type` or `variable`), `file`, `line`, `endLine`, `parent`, `isNew` (every line was added) and `uses`. Only top-level or exported variables count. The repository's first commit is left out. |
| `GET /v1/code/file-references` | `path`, relative file path | `{project, path, references}`: every resolved use made from that file, in line order, each with `line`, `kind`, `name`, the declaration it names as a file-qualified `symbol` (`file::Container.name`), its `file`, `targetLine` and `targetKind`. At most 5000 rows. The phone's code viewer makes these names tappable. |
| `GET /v1/code/definition` | `name` (older phones send `symbol`) | `{project, definition}` with declaration, snippet, last Git change and the `findings` linked to it. |
| `GET /v1/code/references` | `name` (older phones send `symbol`), optional `limit` (1-500, default 200) | `{project, references}` with every resolved use, grouped by file. |
| `GET /v1/code/usage` | `top` (1-100, default 10) | `{project, usage: {hot, cold}}`, the older compact ranking of most and least used. |
| `GET /v1/code/usage-page` | Optional `kind`, `file`, `directory`, `offset` (default 0), `limit` (1-100, default 50), `end=0\|1` | `{project, entries, total, offset, limit, maxUses}` across every function, type and variable, including zero uses. `end=1` selects the last page. |
| `POST /v1/code/reindex` | None beyond `project` and optional `store` | Runs an incremental scan and returns status. |
| `POST /v1/code/note` | `name` (older phones send `symbol`), `file`, `line`, `text`, optional `target` | Remembers the note as a finding linked to that function, type or variable, then optionally delivers it to an agent. See below. |

Hook `kind` accepts the individual kinds above plus `types`, the family
of class, struct, enum, interface and type declarations. Directory scopes match
descendants by literal path boundary. Definition and reference queries accept
`Name`, `Type.member`, `name()` and `file::Type.member` to stay in one file.
Usage pages sort by descending reference count, then name, file, line and ID;
`maxUses` covers the filtered distribution, not only the current page.

#### Code notes

`POST /v1/code/note` takes this JSON shape:

```json
{
  "store": "personal",
  "project": "demo",
  "name": "src/parser.ts::Parser.parse",
  "file": "src/parser.ts",
  "line": 42,
  "text": "Keep this empty-input case in the regression tests.",
  "target": { "session": "<session-id>" }
}
```

Omit `target` to save only, or use `{ "harness": "codex" }` to dispatch a new
worker (`codex`, `claude`, `opencode`). A session target hands off locally;
a new worker uses conductor placement with `computer: "anywhere"`. Sending
requires the conductor module. The selected line must still belong to the
indexed declaration and its returned snippet; otherwise the route returns 409 and
asks the caller to refresh. Text is trimmed, nonempty and at most 4500 characters.

The result is `{ok: true, saved: true, findings, delivery?}`. Save happens before
delivery. A delivery error is returned inside `delivery` without undoing the
finding; callers must not treat `saved: true` as proof of delivery or retry an
uncertain send automatically. Session Code entry points keep their explicit
recipient instead of presenting another chooser.

See [Code index](code-index.md), [Phren Hook](phren-hook.md) and the
[connection contract](../packages/cli/src/bridge/AGENT_CONNECTIONS.md).

### Repository files and tree

`GET /v1/projects/files?project=&directory=&path=` browses a checkout discovered
by Hook. Optional `directory` must exactly match a discovered checkout; omitted,
the first candidate is used. `path` is relative and defaults to its root.
Directories return `{path, kind: "directory", truncated, entries}` with at most
500 entries, directories first. Files return `{path, kind: "file", size, data}`
with up to 2 MiB of file content encoded as base64. Symlinks, `.git`, traversal and paths
outside the selected checkout are refused. This route is read-only.

`GET /v1/files/resolve` takes the full session target in the query, `path`,
and optional `child` or `worktree`, validated like the session's Git routes.
It resolves relative paths against the selected pane/worker folder first, then
the repository root. Absolute paths must be in that repository. `..` may move
within the repository; escapes, `.git`, symlinks and non-files are refused.
Only a missing cwd-relative file permits a root-relative fallback. The reply
is `{path, size, contentType, version}`, with a repository-relative path that
can be passed to `/v1/files/range` with the same target/worktree. No file bytes
or absolute server paths are returned. Hook advertises `fileResolution`.

Hook also advertises `chatFileCandidates`. With `candidates=1`, the resolve
route returns `{files, truncated}` and an empty list for a missing file.
It tries the usual resolution first. A bare filename can also match files in
recent Git checkouts observed by the terminal provider for the selected
session, and an absolute or
`~/` reference can open a file at its exact path in one of those checkouts.
Windows drive paths on WSL resolve through the drive's mount.
Use `search=1` for a case-insensitive filename substring search. Results can
include a checkout label and a `fileToken`. Pass that token with the returned
path and the same session target to `/v1/files/range`. Tokens are scoped to
the selected file and can expire. The Hook verifies recorded directories and
rejects symlinked checkout history. Requests without either lookup flag retain
the single-file reply.

A chat client can also add `matches=1` to receive `{matches: [...]}` with up to 12
results. Exact hits in the pane's checkout still open directly. On a miss,
the Hook looks in the same terminal-observed checkouts. Bare filenames can match tracked and unignored files below a
checkout root. Absolute paths, including Windows drive paths and expanded home
paths, are looked up exactly. An empty array means no match. A result outside
the pane's checkout includes `recentRoot`, the checkout path with forward
slashes. Pass it along with the session target and relative `path` to
`/v1/files/range`. Hook rechecks the checkout against that conversation before
serving bytes. Explicit child and worktree lookups stay in the selected checkout.
When both flags are set, `candidates=1` takes precedence.

Pictures, audio and video (an `image/`, `audio/` or `video/` content type by
extension) also resolve outside the repository when they are in a media root:
the Hook user's home folder; on WSL (`/proc/version` says Microsoft, or
`WSL_DISTRO_NAME` is set) the Windows drives it mounts, `/mnt/<letter>`; and
each absolute folder listed one per line in
`~/.local/share/phren/bridge/media-roots` (`#` starts a comment; a folder that
does not exist is skipped; the file is read on each request). They resolve by
an absolute path in a root, or, when the pane's folder is in no repository, by
a path relative to that folder if it is in a root. A bare name (`clip.mp4`)
missing from that folder is looked for beneath it: at most four folders down,
400 folders and 500 ms, never inside a hidden or symlinked folder,
`node_modules`, `Library`, `AppData`, `$RECYCLE.BIN` or
`System Volume Information`, and the newest file of that name wins. A
literal `~/...` names the Hook user's home, inside or outside the repository.
On Windows a lower-case drive letter (`c:/`) matches as upper case.

Home files answer `path: "~/<path>"`; files in another root answer
`path: "~root/<root>/<path>"`, where `<root>` is the root's absolute path
without its leading `/` and a Windows drive is written without its colon
(`/mnt/d/Projects/clip.mp4` is `~root/mnt/d/Projects/clip.mp4`,
`D:\Renders\clip.mp4` under a listed `D:\Renders` is
`~root/D/Renders/clip.mp4`). `/v1/files/range` with the same session target
reads either form from its root in the usual bounded ranges (a repository's own
`~` or `~root` folder is tried first); a root taken off the list stops serving.
A picture, audio or video file named by an absolute path in no root, or relative
to a pane folder in no root, is refused with 403 and `code:
"media-folder-not-shared"` (the file may exist; its folder is not shared). With
`matches=1` or `candidates=1` the reply is the usual empty list plus
`refused: {code, error}` when nothing else matched, so an app can say the folder
is not shared instead of "not found".
No name part beneath the root may start with `.` (`~/.ssh`, `~/.config`), and
symlinks, `..` and other files are refused with the errors above (403 outside
the repository, 409 with no repository). Other files are never served from a
media root. A bare `Main.cs` can resolve from a recent checkout with `matches=1`.

`POST /v1/files/write` saves one text file in the session's repository for the
desktop editor. It takes the full session target, optional `child` or `worktree`
(as the Git routes), a repository-relative `path`, the file's UTF-8 `content`
(at most 4 MiB) and the `version` that `/v1/files/range` returned when the
editor read it. The write goes through a temp file and a rename in the same
folder and keeps the file's mode. A `version` that no longer matches answers
409 with `code: "file-changed"` and leaves the file alone. Leaving `version`
out creates a new file, refused with `code: "file-exists"` when one is there.
Absolute paths, `..`, `.git`, symbolic links on the way and missing folders
are refused. The reply is `{path, version, size, created}`. Hook advertises
`fileWrite`; it is part of the `git` module.

`POST /v1/files/search` is find in files for the desktop editor. It takes the
full session target (optional `child` or `worktree`), a one-line `query` (at most
200 characters), optional `regex` (extended), `caseSensitive`, `wholeWord`, up to
eight `include` path patterns (a bare `*.ts` matches in every folder) and `limit`
(1 to 1000, default 300). It runs `git grep` over tracked and untracked text files,
so ignored and binary files are skipped. The reply is
`{matches: [{file, lines: [{line, column, text, offset?}]}], files, total, truncated}`
with at most 50 matches per file; `text` is at most 300 characters starting at
`offset`. With `versions: true` each file also carries the `version` its range read has
(`null` when it could not be read), so a replacement can tell that the file changed.
An invalid expression answers 400 `search-invalid-regex`, output past
4 MiB 413 `search-too-broad`. Hook advertises `fileSearch`. `POST /v1/files/list`
(same target) returns `{files, total, truncated}`: every tracked and untracked,
not ignored, file path in the repository (at most 20,000), for quick open.

`POST /v1/git/tree` takes the session's full target, optional `child` or
`worktree`, relative `path` and optional `ignored: true`. It returns one directory
with descendant file counts and a snapshot version; with `ignored`, the level's
git-ignored folders and files are added, marked `ignored: true`.

`POST /v1/git/worktrees` lists the pane repository's other worktrees (`git worktree
list --porcelain`): `{worktrees: [{id, path, branch, head, ahead, behind, changed,
main?, locked?, worker?: {label, provider, child?, state?}}]}`. `ahead`/`behind`
are against the pane's HEAD, `changed` counts uncommitted files, and `worker`
names a fan-out job, this conversation's sub-agent or a Herdr agent (by its
agent name) editing there. Every other
`/v1/git/*` route, `/v1/diff`, `/v1/files/range` and `/v1/files/resolve` accept `worktree=<id>`,
resolved only against that listing. The bounded repository cache is keyed by HEAD and a file/status hash;
it expires after two seconds and is invalidated by status refresh and mutations.
Opening a directory does not collect diff statistics or upstream history.

`POST /v1/git/worktrees/remove/preview` takes `worktree` (a `/v1/git/worktrees`
id) and optional `server` and `pane`, or the full session target. It resolves
the id exactly as the listing does, against the requesting pane's repository,
and only a linked worktree qualifies: the main checkout and the pane's own
checkout answer 409 `worktree-not-removable`. The reply is `{token, repository, path,
branch, dirty, untracked, submodules, sessions, removable, reason?}`. `dirty`
lists up to 50 changed paths (rename pairs count once), `untracked` counts the
untracked paths Git reports (a collapsed directory once), and `submodules` is `[{path, unpushedCommits}]` for
nested submodules whose HEAD commit is on no remote branch. `sessions` is
`[{pane, title}]` for live panes on every running terminal server whose folder
is inside the worktree; any session makes `removable` false with `reason:
"sessions-open"`. A locked worktree is `removable: false` with `reason:
"locked"`, one without a branch whose commits are on no branch, tag or remote is
`removable: false` with `reason: "commits-on-no-branch"`, also when it has changed
files, and a clean worktree with initialized submodules is `removable:
false` with `reason: "initialized-submodules"` because Git refuses that removal
without force, which a clean worktree never gets. `token` is an opaque digest
of that exact preview state.

`POST /v1/git/worktrees/remove` takes the same `worktree`, `token`, and the preview's
absolute `repository` as `expectedRepository`. The Hook verifies the checkout
and recomputes the preview. A different token answers 409 `worktree-changed`
with `preview: {…new preview}` and leaves the checkout in place. A matching token runs `git
worktree remove`, with `--force` only when the preview showed dirty or
untracked files, and answers `{removed: true, branch}`. It never deletes the
branch. A live session in the worktree, a locked worktree, commits that are on no
branch, or a clean worktree with initialized submodules blocks removal with 409 `worktree-not-removable`
and the preview's `reason`. Session discovery reads every running terminal
server, including the requesting one even when discovery omitted it; if
discovery or any snapshot fails, the request fails rather than assuming the
worktree is unused. Hook advertises
`worktreeRemove`; both routes are part of the `git` module.
### Live repository changes

`WS /v1/git/watch` takes the same query as `GET /v1/git/status` (the full
session target plus optional `child` or `worktree`) and uses the same repository
resolution. It sends JSON text frames: `{type: "changed", at}` when the working
tree or index may have changed (at most one per second, trailing), `{type:
"ping"}` every 20 seconds, and `{type: "error", code, message}` followed by a
close when the checkout cannot be watched. `code` is `git-not-repository` for a
folder that is not a repository, `too-many-watchers` when 16 checkouts are
already being watched, and `git-watch-failed` for a watcher failure.

One watcher serves every subscriber of a resolved checkout root and stops 30
seconds after its last subscriber leaves. macOS and Windows use a recursive
`fs.watch` on the root; `.git/index` and `.git/HEAD` changes trigger it. Linux
polls `git status --porcelain=v2 -z` every 3 seconds with optional locks
disabled and emits when its hash changes, so the Hook never takes the index
lock. Advertised as `capabilities.gitWatch`.

### Repository status, diff and staging

`GET /v1/git/status` takes the full session target in the query; the existing
`POST /v1/git/status` takes it in the body. Both accept optional `child` or
`worktree`, and optional `untrackedPath`. All Git operations resolve the current
pane directory or the selected worker checkout. Missing worker checkout data,
a removed folder, or a Git failure is an error; the parent checkout is never
substituted. Inherited `GIT_DIR`, `GIT_WORK_TREE` and index/object overrides do
not redirect these reads or stage operations.

Status retains its existing fields and adds:

| Field | Meaning |
| --- | --- |
| `repository` | Actual, canonical Git top-level directory of the selected checkout. |
| `observedAt` | ISO 8601 time when collection finished; not an atomic Git snapshot. |
| `totalFiles` | Full known number of unique status paths before the response cap. A path appearing in both staged and unstaged sections counts once; a collapsed directory counts once. |
| `truncated` | More than 500 section rows exist; only the first 500 are returned. |
| `countsComplete` | False when rows were capped, directories remain collapsed, or a file could not be counted. Line totals then cover only the counted, returned rows. |

Files add optional `binary`, `directory` and `countsComplete`. Binary files have
zero additions/deletions and `binary: true`; those zeros are not text line
counts. A wholly untracked directory is one row with a trailing `/`, `status:
"?"`, `directory: true`, zero counts and `countsComplete: false`. This follows
Git's normal untracked mode. `.gitignore`, repository excludes and the user's
global excludes remain in effect. Oversized untracked files (over 5 MB) and
symlinks have incomplete counts; the Hook never reads through a symlink.

`untrackedPath: "new/"` expands one level of that untracked directory. It returns
the same status shape with only untracked files and collapsed child directories;
tracked/staged rows are absent. Paths remain repository-relative. Each request
revalidates the directory against current untracked state, rejects traversal,
`.git`, escaping symlinks and nested repositories, and applies the same 500-row
cap. Section counters (`staged`, `unstaged`, `untracked`) describe the full
selection before capping. Clients must not present partial line totals as exact.

`POST /v1/git/stage` takes `paths` (1–500 repository-relative paths) and optional
`confirmBulk: true`. Without confirmation, directories, untracked binary files,
untracked files with unavailable counts, and more than 100 unique paths receive
a descriptive 409 before any staging. Confirmation never force-adds ignored
files. Stage All clients must disable that action on incomplete/truncated status,
omit collapsed directories and untracked binaries by default, and label skipped
items. Explicit row actions can confirm the selection. Unstage and discard keep
their 64-path limit; discard does not recursively remove untracked directories.

The Git write routes `stage`, `unstage`, `discard`, `commit`, `push`, `pr`,
`pr/merge`, `host-token`, `checkout` (including branch creation), `fetch`, `pull`
and `apply` require `expectedRepository`. Send the last observed status
`repository` as an absolute string of at most 4096 characters without NUL. The
Hook selects the checkout through the request's pane, child or worktree and
compares its canonical Git root with that value. A mismatch returns 409
`git-checkout-changed` before any write. Refresh Changes before retrying. Edits
and branch switches can still occur within the same checkout.

Omitting `expectedRepository` returns HTTP 400 with
`{ "error": "This app is too old to change Git safely. Update it.", "code": "expected-repository-required" }`.
See [Hook health details](phren-hook.md#health-and-the-canary) for rejection
counts by client.

`POST /v1/diff` adds `repository`, `observedAt`, `totalFiles` and `truncated`.
Each repository listing is capped at 500 paths and one million patch characters;
sections cap patches at 200,000 characters and add `truncated`. A section omitted
by the aggregate patch budget has an empty patch with `truncated: true`; it is
not an empty diff. Related repositories carry their own totals and truncation.
The log's `uncommitted` summary uses the full status path count and also reports
`truncated` and `countsComplete`.

Git errors never produce a clean/empty success response. Error bodies include
`error` and a stable `code`: `git-failed` (503), `git-timeout` (504), `git-output-limit` (413, 4 MiB command output), `git-index-locked` (409),
or `git-not-repository` (409). Status, repository diff (including related
repositories), and worktree status collection each share a ten-second Git read
deadline across their nested commands. Every subprocess gets only the remaining
budget; expiry aborts active Git processes and stops further commands with
`git-timeout`, never a clean result. Other Git commands retain their per-process
limits; write operations are not retried or covered by this read deadline.
A no-index diff's exit 1 is accepted only without diagnostics or a termination
signal; a disappeared/unreadable file is an error. The Hook never deletes
`index.lock`. Tool-call change capture exposes a failed collection (`git-capture-failed`, such as Git
missing or a corrupt repository) instead of recording an empty success, on the
first tool call it hits in a conversation only. A capture that runs out of its
hook budget records no changes and no error. Transcript tool results remain visible
and carry `phren_change_errors: {toolUseId: {error, code}}` when capture fails;
clients can show that message beside the result. Its patch rows add `binary` and
`truncated`, and more than 40 changed files is an explicit output-limit error.

### Turn checkpoints and file restore

Advertised as `capabilities.turnCheckpoints: true` in Hook health/hello when the
Git module is enabled. These are **files-only** operations: they never rewind a
conversation or alter messages, HEAD, the branch, the user's index or stash list.
Only a pane whose repository is a linked Git worktree is eligible; the main
checkout and non-repository folders take no snapshots. Submodules and nested Git
repositories are unsupported. No installation, dependency or store is required
beyond the existing Hook/Git module.

All three routes use `POST`, JSON bodies, the same owner authentication and module
scope as the Git write routes, and the full session `target` (server, workspace,
tab, pane, source, session). The read-only list works with the session target
alone. Preview and restore require `expectedRepository` from the latest
Changes, list or preview response. `child` and `worktree` selectors are
400: checkpoints belong to this pane's own checkout and provider/conversation.
A checkpoint id from another checkout/conversation is 404. No client-supplied
filesystem path or Git ref is accepted.

| Route | Additional request fields | Success response (HTTP 200) |
| --- | --- | --- |
| `/v1/git/checkpoints` | none | `{state: "ready", repository, limit: 50, checkpoints: [...], skippedCaptures: [...]}`, newest first; or `{state: "not-isolated", limit: 50, checkpoints: []}` outside a linked worktree. |
| `/v1/git/checkpoints/preview` | `checkpointId` (UUID string), `expectedRepository` | `{state: "ready", repository, checkpointId, files: [{path, status}], token}`. `status` is `A` (would create), `M` (would replace bytes, mode or type), or `D` (would delete), relative to the **current** working tree. Renames appear as delete/add. `files: []` means no change. |
| `/v1/git/checkpoints/restore` | `checkpointId`, `token` (the opaque preview string), `expectedRepository` | `{ok: true, checkpointId, recoveryId, files: [{path, status}]}`. `recoveryId` identifies the pre-restore tree, for Undo restore. |

Every checkpoint row has these required fields:

| Field | Type and meaning |
| --- | --- |
| `id` | UUID string, opaque checkpoint selector; never a Git SHA. |
| `turn` | Nonnegative integer: this conversation's prompt event sequence from the Hook turn record (fallback: Stop event sequence when the prompt was not observed). Gaps are valid; this is not a transcript message index. Recovery rows carry the restored checkpoint's turn. |
| `boundary` | `"prompt"`, `"stop"` or `"recovery"`. |
| `at` | UTC ISO 8601 timestamp when the boundary was recorded (before background capture). |
| `prompt` | Prompt excerpt, at most 240 characters, control characters replaced by spaces; empty when unavailable. Stop snapshots use their turn’s prompt excerpt (empty if unavailable after restart). Recovery rows say `"Before restore"`. |
| `filesChanged` | Integer count of paths changed since the preceding retained snapshot at creation, or HEAD for the first snapshot. Renames count as two paths. This is historical metadata; use preview for the current restore delta. |

`promptEntryId` — Optional opaque string identifying the originating user prompt. Present only on prompt-boundary checkpoints with an authoritative harness identity. It equals the originating transcript entry’s `promptEntryId`; it is not `turn`, `line`, or the client’s message ID.

Captures are driven by `UserPromptSubmit`/`Stop` lifecycle callbacks; a harness
that supplies only activity stamps produces no checkpoints.
Prompt-submitted and turn-stopped callbacks try to capture tracked and untracked
non-ignored files, including raw binary/CRLF bytes, symlinks and executable modes,
without applying Git filters. Checkpoint Git commands enable Windows long paths
per process, without changing repository configuration. Empty directories are not represented. An authoritative
prompt identity creates a distinct prompt checkpoint even when file contents are
unchanged. Other unchanged captures reuse the previous checkpoint without changing
its metadata or assigning it to another prompt. The callback records the boundary's
identity, sequence and time, then queues capture in the background. Operations are
serialized per worktree; list, preview and restore wait for previously queued
captures before proceeding. Snapshot bytes reflect the files when capture runs,
which may be later than the callback. Capture has a 60 second safety cap on every
platform and never delays or fails the agent callback. Failed or timed-out captures
are logged and retained in the list response's `skippedCaptures` (boundary metadata
and a `reason`, at most 50 per conversation, in memory until Hook restart). Missing rows do not imply missing
messages. At most 50 rows/refs per worktree and conversation are retained, including
recovery rows; pruned ids return 404. Pruning removes the checkpoint and its prompt
association. Older checkpoints are not backfilled by inference. Stop and recovery
checkpoints do not participate in chat-prompt matching. Listings survive Hook restart;
preview tokens do not. The current tree token covers file contents, paths, types and modes, not
ignored files or index-only edits.

For “Restore files to here”, preview the selected id, show `files`, and pass the
returned `token` and id to restore. For “Undo restore”, preview `recoveryId`, then
restore it using its new token; undo uses the same guards. Restore replaces and
deletes non-ignored working files to match the snapshot, creates a recovery row
before any file writes (even for an empty delta), and leaves ignored files alone.
An ignored path that obstructs a replacement causes refusal. All returned paths
are repository-relative; absolute paths, traversal, `.git` components and symlink
parent escapes are prohibited. File/directory and symlink replacements are
supported without following symlinks outside the worktree.

Errors use `{error, code, ...}`:

| HTTP | `code` | Client action |
| --- | --- | --- |
| 409 | `checkpoint-not-isolated` | Preview/restore unavailable here; list instead returns `state: "not-isolated"`. |
| 409 | `checkpoint-working` | Wait for the agent, live awaited background work and running child agents to stop. Unknown/waiting/blocked pane status also refuses writes conservatively. |
| 409 | `checkpoint-stale` | Current files differ from preview, token missing/invalid, or Hook restarted; preview again. |
| 409 | `checkpoint-busy` | Another checkpoint operation holds this worktree; retry. |
| 409 | `checkpoint-obstructed` | Ignored files or unsafe parent paths obstruct restore; resolve locally, then preview again. |
| 409 | `checkpoint-unsafe-path` / `checkpoint-unsupported-tree` | Unsafe paths or nested repositories/submodules; no restore available. |
| 404 | `checkpoint-not-found` | Id was pruned or belongs elsewhere; refresh the list. |
| 413 | `checkpoint-output-limit` | Preparation exceeded 8 MiB per command/blob or 64 MiB of restored file data; restore locally. |
| 504 | `checkpoint-timeout` | Preparation exceeded its 15 second Git budget; retry when idle. |
| 503 | `checkpoint-failed` | Git/file preparation failed; retry when the repository is idle. |
| 503 | `checkpoint-restore-failed` | File I/O could not finish; response includes `recoveryId` for recovery through the same preview/restore flow. |

The ordinary `git-checkout-changed` precondition and request validation errors
also apply. Preparation reads are bounded to 15 seconds and 8 MiB per command/blob;
Restored file data also has a 64 MiB aggregate limit. Git/I/O failures never return an empty success. Guards are rechecked after
preparation and immediately before file writes. Turn records are considered only
when terminal, provider and session match the freshly validated pane. Background
work uses transcript completion evidence and the same two-hour stale-count limit
as session status; finishing work needs no additional Stop callback. A synchronous
activity-generation check after the final awaited guard refuses restore if work
or an input request arrived during preparation, even before status or turn records
reach disk. This includes `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
`PreCompact` and `PermissionRequest`, covering automatic work resumed without a
new prompt.
Restore is not an atomic
filesystem transaction against unrelated external editors: the phone must refresh
after an error; a recovery snapshot remains available if a write fails. A refused
restore during preparation can still leave a recovery row, which counts toward
the retention limit.

### Commit, push and pull request

Each takes the session's full target, optional `child` or `worktree`, and the
`expectedRepository` precondition described above, like the other
`/v1/git/*` write routes, and answers `{ok: true, ...}` or, when Git or gh
refused, `{ok: false, output}` with the output exactly as printed (stdout and
stderr interleaved, at most 64 KiB). Input errors are ordinary 400/409 errors.

| Route | Body | Answer |
| --- | --- | --- |
| `POST /v1/git/commit` | `message` (required, at most 20,000 characters) | `{ok, sha, short, subject, branch, output?}`. Commits the index only; 409 when nothing is staged. Hooks always run (never `--no-verify`), and a hook's refusal is `{ok: false, output}`. |
| `POST /v1/git/push` | `confirmDefault?: true`, `expectedBranch?`, `expectedHead?` | `{ok, branch, remote, upstream, setUpstream, output}`. Pushes the current branch to its upstream, or to `origin` with the upstream set. Never forced. The default branch (the remote's `HEAD`, else `main`/`master`) is 409 without `confirmDefault`; a detached HEAD or missing remote is 409. With `expectedBranch` or `expectedHead` (capability `gitPinnedPublish`), another branch or commit there now is 409 `git-branch-changed` or `git-head-changed`, and exactly that commit is pushed. `POST /v1/git/pr` takes both too; there `expectedHead` is compared with the pushed branch. |
| `POST /v1/git/pr` | `draft?: true`, `title?` (one line, 256), `body?` (60,000), `base?` | `{ok, url, branch, number?, draft?, existing?}` on the remote's host (see Git hosts): `gh pr create --fill` on GitHub; on GitLab and gitboy a title and body from the commits as `--fill` does. A `title`, `body` or `base` that is given wins (capability `gitRequestFields`); an empty one counts as not given, and a request that already exists is left as it is. `{ok: false, reason: "missing" \| "auth", message}` when gh is missing or a host isn't signed in; `reason: "failed"` with the host's `output` or `message` otherwise. |

### Commit detail, branches and sync

`POST /v1/git/show` and `/v1/git/branch-diff` only read. Checkout, fetch and pull require
`expectedRepository`. All take `child` or `worktree` like the routes above.

| Route | Body | Answer |
| --- | --- | --- |
| `POST /v1/git/show` | `sha` (4 to 64 hex characters) | `{sha, short, subject, body, author, authorEmail, date, committer, committed, parents, refs, files, totalFiles, additions, deletions, truncated}`. Each file is `{path, oldPath?, status, additions, deletions, binary, countsComplete, sections: [{id, kind: "commit", binary, loadState, patch, truncated}]}`, compared with the first parent (the empty tree for a root commit), renames detected. At most 300 files carry a patch, 200 KB per file and 1 MB in all; past that `truncated` is true. An unknown commit is 404. |
| `POST /v1/git/branch-diff` | none | `{base: {branch, sha}, branch, files, totalFiles, additions, deletions, truncated}`: what the branch changed since it left the default branch, read against the working tree, so uncommitted work counts. Files have the shape `show` uses; an untracked file has status `?` and no `sections`, and a new folder is listed file by file (at most 300 files in all; `truncated` says more exist). When the new files are too many for one Git answer (4 MiB of names), each new folder is one row instead, with `directory: true` and a path ending in `/`, and `truncated` is true. `base: null` without a base to compare with. Both this and `lastTurn` come with the capability `gitDiffChoice`. |
| `POST /v1/git/checkout` | `branch`, `create?: true`, `startPoint?`, `carryChanges?: true` | `{ok, branch, previous, changed, created?, upstream?, carried?}` through `git switch --no-guess`. With `create`, a new branch from `startPoint` (a local or remote-tracking branch; a remote one becomes its upstream) or HEAD; 409 `git-branch-exists` when it exists. Without it, an existing local branch; 404 otherwise. Uncommitted tracked edits are 409 `git-dirty` (with `changes`) unless `carryChanges` is true, and Git still refuses anything it would overwrite (`{ok: false, output}`). |
| `POST /v1/git/fetch` | `expectedRepository` | `{ok, remote, output?}`. `git fetch --prune --no-tags` of the current branch's upstream remote, else `origin`; 409 `git-no-remote` without one. |
| `POST /v1/git/pull` | `expectedRepository` | `{ok, branch, upstream, commits, output?}`. `git pull --ff-only --no-rebase` from the upstream; `commits` is how many arrived. A branch without an upstream or a detached HEAD is 409; a diverged branch is Git's refusal as `{ok: false, output}`. Never a merge commit or a rebase. |

| `POST /v1/git/file` | `ref` (`HEAD`, `INDEX` or a commit hash), `path` | `{path, ref, size, text}`; `missing: true` when that side has no such file, `binary: true` for bytes with a NUL, `tooLarge: true` past 2 MB, each with empty `text`. A diff editor compares whole files with it. |
| `POST /v1/git/apply` | `patch` (one file's text hunks), `reverse?: true`, `expectedRepository` | `{ok, path, staged}`. `git apply --cached` (with `reverse`, `-R`): stages or unstages those hunks in the index only, never the working tree. Rename, mode and binary patches and patches spanning files are 400; a hunk that no longer applies is `{ok: false, output}`. |
| `POST /v1/git/session-changes` | `lastTurn?: true` | `{root, calls, files, totalFiles, others, additions, deletions}`: this conversation's recorded edits in its repository, newest file first, each `{path, status, added, removed, redacted, binary, edits: [{toolUseId, status, added, removed, patch, truncated?}]}` (50 edits and 200 KB per patch at most). `others` counts edits in other repositories. With `lastTurn`, only the edits since the owner's last message, plus `turnStartedAt`; `null` there means the Hook does not know that moment, and no edits are listed. |

#### Git hosts

`/v1/git/pulls` and `/v1/git/pr` go through one provider per git host: **GitHub**,
**GitLab** and **gitboy**. The Hook picks the provider from the URL of the
branch's upstream remote, falling back to `origin`.

- `github.com`, `*.ghe.com` and a domain whose first label is `github` mean GitHub.
- `gitlab.com` and `gitlab.*` mean GitLab.
- `gitboy.*` means gitboy.

Any other domain needs an override in git config:

```sh
git config remote.origin.phrenHost gitlab               # one remote
git config --global phren.git.example.com.host gitboy   # every repository on a domain
```

Both answers carry `host: {kind, name, domain, webUrl, remote, source, terms: {short, long, ref}, supported}`.
`source` is `url`, `remote-override`, `domain-override` or `none`. `terms` is `PR`/`pull request`/`#`,
or `MR`/`merge request`/`!` on GitLab. A domain the Hook cannot place answers `reason: "unknown-host"`,
with the override command in `message`. The Hook declares the `gitHosts` capability.

- **GitHub** goes through `gh`, with `GH_HOST` set to the remote's domain, so GitHub Enterprise works.
- **GitLab** (gitlab.com or self-hosted) uses its REST API (v4). The token is `GITLAB_TOKEN`
  (for gitlab.com, or the domain `GITLAB_HOST` names), the Hook's stored one, or glab's own sign-in.
  Pipeline jobs are the checks, with the stage as `workflow`; an allowed failure or a manual job is `neutral`.
- **gitboy** uses its REST API (`/api/v1`) with a `gbp_` personal access token: `read:user` and `read:repo` to read (gitboy's "Phren Hook" token preset),
  `write:repo` to open and merge. The token is `GITBOY_TOKEN` for the domain `GITBOY_HOST` names, or the stored one. A gitboy with draft pull requests
  (gitboy #19 onward) opens a real draft; GitLab and an older gitboy get a `Draft:` title. The provider sends
  gitboy's `head_branch` and `sha` filters, which older servers ignore.
- A self-hosted API on another address: `git config --global phren.<domain>.api <url>`.

Without a token, `/v1/git/pulls` answers `reason: "auth"` with how to connect. Other reasons are
`not-found`, `unreachable` and `failed`, each with a `message`; with a token, `account: {source, user?}`
says where it came from (`environment`, `file` or `cli`) and who it signs in as.

With `mergeRule: true`, `/v1/git/pulls` also answers `mergeAllowed`: whether the release
rights say in writing (`actions.merge`, else the entry's `default`) that this repository
may be merged without a click. The repository is matched by the remote of the project's
own folder, never by a folder name; silence, two projects that disagree, or anything that
cannot be read is `false`. `POST /v1/git/pr/merge` with `automatic: true` asks the same
again at that moment and answers `reason: "not-allowed"`. It also reads the
host once more, past the cache, and answers `reason: "not-ready"` when the head, the
checks or the merge state are no longer what an automatic merge needs. `readAt` is when the host was
really read, since an answer can come from the cache. On GitLab, `current.checksCurrent:
false` means the pipeline shown is not the head commit's.

`/v1/git/pulls` `current` also carries `checkRuns: [{name, state, workflow?, url?, seconds?, detail?}]`
(state `failing`, `pending`, `passing`, `skipped` or `neutral`; failing first, at most 100) and, when the
host reports them: `reviewDecision` (`APPROVED`, `REVIEW_REQUIRED` or `CHANGES_REQUESTED`), `mergeState`
(GitHub's words: `CLEAN`, `BLOCKED`, `DIRTY`, `BEHIND`, `DRAFT`, `UNSTABLE`, `UNKNOWN`) with `mergeDetail`
(one sentence) and `blockers` (gitboy's reasons), `pipeline: {id, state, url?}`, `approvals: {given, required?}`,
`comments`, `ahead`, `behind`, `conflicts`, `author`, `updated` and `headSha`.

| Route | Body | Answer |
| --- | --- | --- |
| `POST /v1/git/pr/merge` | `number`, `method?` (`merge`, `squash` or `rebase`; default `merge`), `expectedHeadSha?`, `deleteBranch?`, `expectedRepository`, `expectedRemote?`, `automatic?` | `{ok: true, number, method, ...}`, or `{ok: false, reason, message}`. `reason: "blocked"` is the host's own refusal: failing checks, missing approvals, conflicts, or a head that moved past `expectedHeadSha`. `expectedRemote` is the pulls listing's `remote` the card came from; when the checkout's remote now names another repository, the merge is refused with 409 `git-remote-changed` before the host is asked (and the cached listing dropped, so a refresh reads it again); when the host's tool cannot say which repository it would merge in (gh signed out or offline), the answer is `{ok: false, reason: "failed"}` and nothing is merged. GitHub merges with `gh pr merge --match-head-commit` and never deletes the local branch; GitLab merges by the project's own method (squash per request). |
| `POST /v1/git/pr/watch` | `target`, `number`, `on`, `expectedRepository`, `expectedRemote` | `{ok: true, watch}`. Switches Watch on or off for one open request, for the agent in `target`. Capability `pullWatch`. A request of another repository than `expectedRemote` is refused. |
| `POST /v1/git/host-token` | `token` (empty disconnects), `expectedRepository`, `expectedHost`, `expectedAccount?` | `{ok, kind, domain, user?, agent?}`. Connects this repository's GitLab or gitboy host: the token is checked against the host's current-user API, then stored with that account in the Hook’s private `git-hosts.json` or `git-hosts.json.accounts` (mode 600, never the store). A gitboy `gba_` agent token also reports `agent_token: {name, repo_ids, expires_at}`; `agent: true` is stored and returned. A token the host refuses is `{ok: false, reason: "auth"}`; github.com answers `reason: "unsupported"` (it uses `gh auth login`). GitHub Enterprise can use a personal token. |

For capability `gitAccounts: 1`, see [Git accounts](git-accounts.md) for the owner-only `/v1/git/accounts/*` routes, the phone's yes to a change, unknown domains and how to pin writes with `expectedAccount`.

With the `pullWatch` capability, `/v1/git/pulls` answers `watch` for the current request: `{on, wakes,
limit, stopped?, last?, mine?, error?}`. `limit` is 3; `stopped` is `limit`, `merged`, `closed` or `gone`
(the agent is no longer there); `last` is `{at, number, cause, sha}`; `mine` says whether it wakes the
agent that asks; `error` is set while the host does not answer. The Hook looks about once a minute, waits
until the checks have finished (at most ten minutes after the first failure) and until the agent can take
a message, and then sends one. Its first line is fixed, so a chat can draw it as a card: `Watch woke you
(1 of 3) · Pull request #82 · Check "Date tests" failed · b4f28d1`, then the request's address, then what
to do. The message never carries what somebody wrote, and a check's name stands in quotes; for a branch from
a fork, whose author names the checks, only their number is told (`2 checks failed`).
Only people who may write to the repository can wake an agent, by the host's own answer: GitHub's permission
of a collaborator (`write` or `admin`), GitLab's access level (30 or more), gitboy's list of collaborators
(`access_mode`) with the repository's owner and the signed-in account. Whoever cannot be checked does not
wake: GitHub and gitboy tell another person's rights only to an account with enough rights of its own, and
gitboy's list leaves out rights that come from a team. After an error the Hook waits twice as long each time,
at most 15 minutes, before it asks the host about that request again. The number of wakes survives a restart (`<bridge>/pull-watch.json`). An overview row whose agent is
watched carries `watching: {number, ref, wakes}`.

### Reviewing a request

With the `requestReview` capability, a project's open requests can be reviewed with comments on their lines. A request
that names an agent or another computer's Hook as its origin gets 403. There is no owner proof on these routes, since the
desktop has no key to sign with: a local program that talks to the Hook's socket and hides what it is passes for the person.

| Route | Body or query | Answer |
| --- | --- | --- |
| `GET /v1/projects/:project/git/review` | `number`, `expectedRemote` | The request (`title`, `url`, `author`, `head`, `base`, `state`, `headSha`, `account`, the name that would send, and `own`), its `files` with patches (`truncated` when the host left some out), `remarks` on lines, the saved `draft` or `null`, `phone` (whether a phone is paired that can say yes) and, while one is asked, `confirm: {title, detail}`. |
| `POST /v1/projects/:project/git/review` | `number`, `expectedRemote`, `action: "save"`, `draft: {headSha, account, verdict, body, notes: [{id, path, side, body, text, from: {line, sha}}], rev}` | `{ok: true, draft, headSha?, account?}`; the last two are the request's, when it was read. `verdict` is `comment`, `approve` or `changes`. `rev` is the draft's number, 0 for a new one; another number than the saved one is refused with 409 `review-changed`. `text` and `from` are the line as it read where the comment was written. A draft is kept on its commit when the branch moved. Another `headSha` than the draft's moves it to that commit, another `account` hands it to that one. `{ok: false, reason}`: `moved`, `account`, or `sent` (what was changed had arrived; `draft` says what). |
| same | `action: "send"`, `rev`, `headSha`, `press` (a UUID, one per press), `resume?: true` | While the phone is asked `{ok: false, reason: "confirm", confirm: {title, detail}}`, after its yes `working`: ask again with the same `press`; a call waits up to 20 seconds for news. `resume` joins a press under way and never makes one (`over` when there is none). Then `{ok: true, sent, draft: null}` or `{ok: false, reason, message, draft}`. `reason` is `moved` (with the new `headSha`), `account`, `lines` (the lines read differently and were looked up again), `own`, `merged`, `closed` or `words` (the host wants a sentence), `place` (a comment fits several lines), `no-phone`, `denied`, `timeout` (two minutes), `cancelled` or `changed` (something else would go out than the card said): nothing was sent. Or `partly` or `unknown`. |
| same | `action: "cancel"` | Takes the card off the phone. `cancelled` is false when none was waiting. |
| same | `action: "discard"` | Deletes the draft, and takes the card off the phone. |

Drafts wait in `<bridge>/request-reviews.json` (mode 600), one per request, and survive a restart. Nothing is sent
without `action: "send"`. A send that stopped halfway, or whose answer was lost, marks the draft; until it is settled,
every save and send reads the request first and counts what is already there as sent, so no comment goes out twice. A
comment's `line` is `null` when no line, or more than one, can be the one it was written on. With more than one, `maybe`
lists them, and a save that gives the note `at` (one of them, or `null` for none) settles it.

The desktop cannot prove who pressed Send, so the Hook asks the paired phone with a card it writes from what will go out
(see `GET /v1/owner-confirms`). After the yes it reads the request again, and sends only when everything is as the card
said. A second press joins the first. A request that carries the phone's own signature (`X-Phren-Owner-Proof`) needs no
card. `GET
/v1/projects/:project/git` answers `reviews: {<number>: <comments waiting>}`, 1 for a draft without comments.

`phren bridge git-host [list | set <domain> gitlab|gitboy | remove <domain>]` connects a host from a shell, reading the token from stdin. With a paired phone both ask it first ([Git accounts](git-accounts.md)). A gitboy agent token prints `Connected <domain> (gitboy agent token as @<user>, expires <date>)` and `list` marks it `agent token`.

`phren bridge git-credential` is the git credential helper for a keyed dispatch's worktree. It answers `get` only, for `protocol=https` and a host with a stored gitboy agent token (`agent: true` and a `gba_` prefix), with `username=x-token` and `password=<token>`; `store` and `erase` do nothing. The token never appears in argv, the remote URL or a log.

`POST /v1/git/pulls` also returns `branch` and `current`: the checked-out
branch's pull request in any state, `{number, title, url, head, base, draft,
state, checks}`, where `checks` is `passing`, `failing`, `pending` or null.
It also names what it listed: `repository`, the checkout's root (what
`expectedRepository` is checked against), and `remote`, the hosted repository
the requests are listed from as `domain/owner/repo` in lower case (null with no
parsable remote). On GitHub that is the repository `gh` resolves, which for a
fork is usually its upstream or its `gh repo set-default`, read from the listed
requests' URLs; elsewhere it is the remote's. On merge the Hook resolves it again,
refuses a mismatch, and on GitHub names it to `gh pr merge --repo`, so `gh`
cannot pick another repository in between. Send `remote` back as listed. A phone binds
a reviewed card to both and sends them back on merge, so a remote retargeted
since, or a pane moved to another checkout, cannot merge a request with the same
number and head in a different repository. Hooks that check `expectedRemote`
advertise `capabilities.gitRemoteIdentity: true`; older ones ignore the field.
`POST /v1/git/status` returns `defaultBranch`, the branch a push asks to confirm.
It also returns `base`: `{branch, commits, additions, deletions}`, all work the
checkout has beyond that branch, committed or not, counted from where the two
parted. The remote's copy of the branch is used when there is one. `base` is
`null` without a base or a common history, and absent from older Hooks.

### Terminal sources and independent overviews

`GET /v1/muxes?typed=1` enumerates both Herdr and tmux sources in `{muxes: [...]}`.
Each source carries `id` (`herdr:default`, `tmux:tmux`, `tmux:tmux-work`),
`kind` (`herdr` or `tmux`), `session` (the existing server name) and `running`.
The hidden `tmux-phren` source remains visible when it is running alongside
Herdr; without Herdr it is also offered before its first phone launch.
A failed socket probe does not remove the other responding sources.

Read each source with `GET /v1/workspaces?mux=<id>`,
`GET /v1/workspaces/panes?mux=<id>&groupId=...&childId=...`, or
`WS /v1/overview?mux=<id>`. Overview and pane replies carry the actual `kind`
and `mux: {id, kind, session}`. Group, pane and target identities are unchanged;
`target.source` still names the agent harness. Clients combine successful
sources independently, preserving their rows if another source fails.
Installed clients require the historical Herdr envelope: without `typed=1`,
`/v1/muxes` retains `herdr:<session>` IDs and `kind: "herdr"`, with an additive
accurate `mux` descriptor for tmux entries. Legacy no-mux, `server=` and
`mux=herdr:tmux` workspace/pane/overview requests likewise retain top-level
`kind: "herdr"`; their `mux` descriptor still identifies the real source.
New clients opt in with `mux=tmux:<server>`. Older Hooks ignore `typed=1`, so
clients must accept legacy discovery aliases during upgrades. A typed tmux
selector that would resolve to Herdr returns 409 `mux-kind-mismatch`.

`GET /v1/terminals/resolve?ref=<token>&from=<pane>` opens a terminal reference
in chat text. A token is a Herdr pane id (`w2E:p1`) or tab id (`w2E:t1`),
optionally prefixed by a computer name (`MacBook/w2E:p1`). A bare token
resolves on this Hook; a prefixed one resolves on this computer (its own name
or alias) or on a verified `hooks.yaml` peer, whose Hook is asked over its
pinned SSH pipe. `from` is the pane the text came from and only chooses which
of this computer's Herdr servers to read first. The answer is
`{computer, server, pane, tab, workspace, title, agent, status}` for a pane or
tab that exists now; a tab answers with the pane it shows. A malformed token is
400, and a missing pane or tab, an unknown computer, or a peer that is not
linked is 404 `code: "terminal-not-found"`. A server whose snapshot cannot be
read reports its own error instead of claiming the terminal is absent. The
answer uses the
shared pane snapshots the Hook keeps for its streams, so a resolve adds no
per-pane Herdr call; a miss refreshes the server list once for a server that
started after discovery was cached. Advertised as
`capabilities.terminalResolve`; a computer without it predates the route.

Hooks advertising `capabilities.terminalAddresses` also resolve Herdr Core
addresses such as `t7` and `vps/t7` for owner requests. The Hook reads Core's live
terminal list through `hc`. A prefix names a machine connected to that Core.
For output shown in a Core terminal, send its address as `fromCore` so a bare
reference stays on the source terminal's machine. A Core result includes
`kind: "herdr-core"`, with the verified address in `pane` and empty `tab` and
`workspace`. To open it, request an SSH PTY on the same Hook with
`phren-hook v1 core-terminal <address> <coreEndpoint>`, using the endpoint ID
from the preview. The Hook checks the live address and refuses a changed endpoint.
The owner can pin an absolute Core socket with `{"socket":"/path/to/default.sock"}`
in `<bridge>/herdr-core.json`. When absent, both processes use the standard
Core socket for the user and OS, independent of inherited XDG settings. Missing addresses answer 404 `terminal-not-found`. If `hc`
cannot be run or read, the Hook answers 503 `terminal-core-unavailable`.

Each tab in the `/v1/workspaces` and `WS /v1/overview` replies carries
`agentStatus` and `title`. Newer Hooks also send `statusSince`, the ISO-8601
time that tab's `agentStatus` last changed; older Hooks omit it. Only a status
change resets it, not a title, label or activity-counter change, and a tab seen
for the first time gets the current time. The Hook persists it across restarts.
With `capabilities.agentErrors`, a Claude, Codex or OpenCode tab whose last turn
broke off carries `stopped: {reason, at, until?}`. `reason` is `usage-limit`,
`server`, `sign-in`, `killed` or `other`, and `until` is when a usage limit ends,
if the agent's record says so. The error's own text is never in it. `agentStatus`
stays `idle` or `done`, so an app that does not know the field shows the tab as
done; the phone may say why once it reads `stopped`. It is absent when the agent
got over the fault, when a person stopped the turn, and while helpers still run.
Show a `reason` you do not know as `other`.
`POST /v1/prompt/when-back` with `{target, at, on}` lets an agent that stopped on a
usage limit go on by itself: a minute after `until` the Hook sends it `continue`,
once. `at` is the `stopped.at` the person saw; 409 when the agent moved on since or
the record names no time. The reply and then the row's `stopped` carry `continueAt`.
`on: false` takes it back. Another computer or an agent gets 403. Nothing is sent if somebody wrote to the agent meanwhile,
its chat is gone, or the computer slept a day past the time.
A tab whose turn ended carries `lastReply` when the Hook has its final message.
The Hook uses the Stop reply or the final transcript reply when the Stop has
no text, as with OpenCode. The reply is one plain line of at most 240
characters with Markdown dropped. A live foreground turn has no `lastReply`.
An ended turn can keep its reply while background work runs. A finished
turn also carries `completion: {id, at, entry?}`: an opaque id of the latest finished
turn of the conversation now in the pane (the conversation id and its Stop's
sequence), and when it stopped. It is absent while a prompt is unanswered, when
a Stop has no prompt before it, or when the harness has no turn record.
`completion.entry`, when resolved, is the decimal string of the last transcript
entry's zero-based `line` key, exactly as WS transcript frames and history pages
identify and order rows. For Claude it names the turn's final assistant message;
for Codex and OpenCode it names the last public row written before the Stop.
It is absent when the Hook cannot resolve that row from the indexed recent tail.
Claude requires a transcript `stop_reason: "end_turn"` marker and, when both
the Stop and the row contain reply text, a match to the Stop’s complete final
reply. Matching progress text alone never identifies the completion.
Codex uses the stream’s projection, excluding
covered code-mode wrapper results.
`seenCompletion` is the completion id a person last marked seen on the phone or
the desktop, absent until one is. A row is unread while `completion.id` differs
from `seenCompletion`. A session whose main turn ended while background
work still runs is `agentStatus: "working"` with `backgroundTasks: <n>`.
`n` counts the session's running Codex or Claude sub-agents, teammates, workflow agents
and fanout jobs (`runningChildren`), plus, for Claude, the background shells
and monitors started since the owner's last prompt that still run. A shell
that follows a log, watches files or serves a dev build (`tail -f`,
`log stream`, `--watch`, `npm run dev`) never counts, and neither does a
shell left running from an earlier exchange. The shells counted are at most
the Stop hook's count of Claude background tasks less each task the
transcript shows finishing after that Stop (a task-notification with a final
status, including one still queued in an idle session), and none count two
hours after the Stop, so an old count never keeps a finished session working.
A command whose process is gone is not counted either, and a teammate only while
it works: Claude lists one as running until it is shut down. `backgroundTasks` is absent on a tab that is working, blocked or waiting
on its own turn, and such a tab has no `currentStep`. The Hook's `live_sessions`
list carries the same field. A tab whose turn ended can carry `waiting`.
It is `ci` or `queue` when its reply's closing sentence waits on CI or a
queue, else `background` while its background work runs, else `other` when the
sentence names something else. It is absent while a turn runs, on a `blocked` or
`waiting` tab, and when nothing is waited on. As with dispatch returns, an
owner question at the end of the reply takes precedence and suppresses the
wait. These kinds match a dispatch return's `waitingOn`. `title` is the dispatch label for a dispatched
worker (kept in `<bridge>/briefs/<id>/label`); a dispatch sent before labels
were kept uses its tab or workspace label. Otherwise it is the harness's own
title, except a title made from the brief launch's first prompt ("Read and
follow the brief...", a `/briefs/` path, "Brief" and a bare id), which is
dropped so the client falls back to `label`. `GET /v1/workspaces/panes` gives
each pane's `title` by the same rule.

#### Unread replies

Auto-mark a completion seen only when the open chat is bound to that pane's
conversation, the app is active and following the end, and it has displayed
`completion.entry` or a row ordered after it. Compare numeric line order, not
lexicographic string order. If `entry` is absent (an older Hook or an unresolved
row), never auto-mark; Mark seen/unread remains manual in the session menu.

`POST /v1/sessions/seen` records which finished turn a person has seen. Its body
is `{ server, pane, completion }`: the computer's terminal source, the pane id
from the session row, and the row's `completion.id`. Without `unread` it stores
that completion as the pane's `seenCompletion`, last writer wins. With
`unread: true` it clears `seenCompletion` only when the stored mark equals the
completion supplied, so a stale clear cannot remove a newer mark. The reply is
`{ ok: true }`; a malformed body is 400 and a pane this computer does not list
is 404. The mark is written atomically in the Hook's bridge folder and survives
a restart. Hook advertises `capabilities.sessionSeen`.

`POST /v1/upload/part` takes a video too large for `/v1/upload` (8 MiB) in
4 MiB parts. The body is the pane target plus `upload` (a lowercase UUID v4 the
phone picks per file), `index` (0-based), `count` (1-80), `size` (total bytes,
at most 300 MiB), `name` (the `/v1/upload` name rule, ending in `.mp4`, `.mov`
or `.m4v`) and base64 `data`. Every part but the last decodes to exactly
4,194,304 bytes and `count` must equal `ceil(size / 4 MiB)`. Parts may arrive in
any order and a part sent again replaces the one held. While parts are missing
the reply is `{ ok: true, received }`; the part that completes the set assembles
the file in index order into `uploads/<session>/<upload>-<name>`, removes the
parts and replies `{ ok: true, path }`, and any later part of that upload gets
the same reply while the file exists. A different `count`, `size` or `name` for
an upload id already held is 400. Held parts count toward the uploads folder's
1 GiB cap (413 when it would be passed) and are removed after 24 hours
untouched. Hook advertises `capabilities.uploadParts`.

Existing HTTP transcript lookup failures carry 404 `code: "transcript-unavailable"`
after route target validation. This code does not mean every 404 is a missing
transcript. An identified conversation whose transcript has not been written
yet still opens an empty transcript WebSocket and waits for it; startup does
not trigger terminal fallback merely because its file is absent.

Transcript entries may include `promptEntryId`. Clients may offer “Restore files to here” only when exactly one retained prompt-boundary checkpoint in the same conversation and repository has the identical value. Missing or ambiguous identity disables this action. Never match using prompt text, timestamps, transcript position, or a neighboring checkpoint.

The field appears on live WebSocket backlog and append pages, older pages and `GET /v1/transcripts/history` responses alike, and survives a Hook restart because it is read from the transcript. Codex and OpenCode omit it; their chat-turn restore stays unavailable.

### Transcript page size

Every transcript page carries at most 196,608 bytes of rows, so its frame
stays under 256 KB: the opening `backlog` (60 entries at most), a reconnect
with `afterLine`, a live `append`, an `older` page on the socket and
`GET /v1/transcripts/history` (200 entries at most). Larger frames knocked a
phone's Tailscale tunnel out.

- A reconnect or live delta of up to four pages is sent whole and in order,
  one page per 500 ms poll. Each page's `totalLines` is the line after its
  last row, not the file's length, so a phone that reconnects after
  `totalLines - 1` gets the rest.
- Every page may carry `revision`, a marker of the file it was read from. Send
  it back as `revision=` beside `afterLine`: when the transcript was replaced
  meanwhile, the answer is a full `backlog` with `reset: true` instead of rows
  of another history. Clients that send none get the same `reset` whenever
  the Hook cannot prove that their position is still valid.
- A larger delta, or one of more than 200 entries, is answered with its
  newest page as `type: "backlog"` with `reset: true`. Its `startLine` is the
  cursor for the older pages.
- A single line larger than a page has its long strings shortened to their
  start and end around `… (N characters left out)`. JSON kept as text (tool
  arguments) is shortened inside, so it still parses. A line of thousands of
  short items keeps the start and end of each long list. Only a line that
  still cannot fit (one object of thousands of short values) is left out;
  lines over 2 MB used to be. `GET /v1/transcripts/blob` is not paged: it
  returns one image's bytes, up to 8 MiB.

### Live transcript previews

The transcript WebSocket includes `preview: {turnStartedAt, text}` or
`preview: null` on backlog/append frames, or sends a standalone `type: "preview"`
frame with the same conversation identity. Claude previews come from pane text anchored to the current
prompt; Codex, OpenCode and phren's agent use their delta text. Updates arrive at most twice
a second.

A preview built from a harness's own deltas also carries `streamed: true` and
`delta`, the text appended since the previous preview frame on this socket:
`{preview: {turnStartedAt, text, delta, streamed: true}}`. Either field marks
`text` as the reply's own Markdown for the current assistant text block rather
than text read off a terminal. `delta` is the whole `text` on the first preview
frame of a block, after `preview: null`, and on the first frame of a new socket
(a reconnect resends the text so far once, then continues with deltas). A
block that does not extend the previous text (the next block in the same turn)
also starts over with `delta` equal to `text`. Frames without either field
(Claude's pane text) keep their old meaning. `text` is the source of truth:
`delta` is a hint for animating the new words, and a phone that finds
`text` does not start with what it already shows (a dropped frame, a block
that restarted) replaces its preview with `text`. Health advertises
`capabilities.previewDeltas`.

| Harness | Preview source | Streaming |
| --- | --- | --- |
| phren agent | provider text deltas in `<event log>.preview.json`, written at most every 100 ms | token-level, `streamed: true` |
| Codex | the thread's in-progress `agentMessage` (Hook app-server or `thread_history_1.sqlite`), else rollout `agent_message_delta` rows | as often as Codex records deltas, `streamed: true` |
| OpenCode | the plugin's `.preview.json`, flushed with its event log; for OpenCode 2 the unfinished answer the service holds, written to the same sidecar on each read | token-level (1.x) or per read (2.x), `streamed: true` |
| Claude Code | the pane, read at most twice a second, anchored to the prompt, until the turn's first entry lands | screen text, no `delta`; later blocks arrive per block as entries |
| Copilot | none (only its thinking state) | per block, as entries |

Preview text stays out of history and never advances the transcript
cursor. A completed entry clears the preview without the throttle delay. The
phone replaces it in place and keeps the reveal progress, avoiding duplicate
text. Reconnect history retains existing rows unless Hook explicitly resets
the conversation.

A background task's notification, a teammate message or a harness envelope
never becomes the preview and never changes its `turnStartedAt`: it belongs to
the owner prompt already running. Within a turn the preview is monotonic in
block identity and accepted content: a redraw may extend the accepted block, but a shorter,
notice-only or unrelated screen neither replaces it nor clears it, and a block
that already landed never comes back. `preview: null` is the one explicit
clear, sent when the accepted block lands or the turn genuinely ends; an
omitted `preview` field means unchanged. The status stream and the overview
share one resolved status: an unanswered owner prompt stays `working` even
while the terminal snapshot briefly says idle, and a notification's Stop does
not end it. Clients should not derive working/idle from preview presence,
length or spinner text, and must not let an older overview/status frame
override a newer one for the same conversation. A real held approval or
question takes precedence over working, while a genuine foreground Stop ends
the preview even when awaited background work keeps status working. Replyless
Stops and interruptions are boundaries too. Opening pages and cursor reconnects
recover only classified owner anchors from the verified transcript; when no
anchor is available, preview stays silent. Notification appends do not reset
history. Clients preserve the visible settled-row anchor when reading history
and follow growing output only when already following the tail.

Claude assistant entries may carry `phrenExecution: "background"`. This safe
category excludes them from foreground preview retirement and termination;
raw execution provenance is not published. Reconnect recovery includes bounded
landed-block and final evidence with the owner anchor; if continuity cannot be
established, the preview stays silent. A callback whose provenance is not yet
readable retains the previous owner anchor and is retried for up to 30 seconds
(at most 64 pending submissions). A verified owner row promotes that original
submission in sequence, preserving any later Stop. Foreground and held status
are applied independently of slow decoration, and optional stream status
enrichment has a bounded wait.

### Conversation search

`GET /v1/conversations/search?q=<text>&limit=<1..50>&cursor=<opaque>` searches
the settled user and assistant message text of the conversations this Hook can
read transcripts for: Claude Code, Codex, Copilot and OpenCode, through the same
readers the chat stream uses. Only messages whose harness wrote its turn end
are published; a partial reply and a prompt still queued for delivery stay out
of search until that turn settles. It answers `{results, cursor, partial?}` with the
newest conversations first. Each result is
`{conversation, source, title, cwd, pane, entry, at, role, snippet}`:

- `q` is 2 to 200 characters after trimming. Every query word must appear in
  the message (AND), case-insensitively; words are never silently dropped.
  Queries outside the character limits return 400.
- `limit` defaults to 20 and is 1 to 50.
- `cursor` is opaque; pass the previous answer's cursor for the next page. The
  last page answers `cursor: null`. A bounded scan may return fewer results
  than `limit`, including an empty page with a continuation cursor; keep paging
  until the cursor is null. Eviction or transcript replacement invalidates an
  older snapshot cursor with 400; start a fresh search.
- `conversation` is the harness session id, `source` is `claude`, `codex`,
  `copilot` or `opencode`, and `title` is the conversation's first user message.
  Search selects the same transcript as identity-based chat reads: a unique
  Codex rollout takes precedence over its materialized copy; ambiguous Claude
  account copies are omitted until a single transcript can be resolved.
- `entry` is the row id the `/v1/transcripts` stream gives that message (`line`
  as a string), so the phone can open the conversation at it.
- `at` is the message's ISO-8601 timestamp and `role` is `user` or
  `assistant`.
- `snippet` is at most 200 characters around the first match. After selecting
  the window, the Hook checks the complete original message for credentials
  and withholds the snippet if any are detected, even outside that window.
- `pane` is the pane that currently runs that conversation, checked against the terminal provider's live panes and terminal instance; a closed or reused pane, or a different conversation there, is null.
- `partial: true` means indexing, eviction recovery, or the bounded search
  scan has more work. Start a fresh search to advance indexing; follow the
  cursor to continue the current snapshot. All transcript sources rotate fairly
  by last check, with a separate bounded queue for SQLite materialization.
  The two queues alternate first position to prevent either from starving,
  with stat slots reserved for new materialized tails when that queue runs second.
  Legacy SQLite rows whose turn metadata is unavailable remain withheld and
  explicitly keep coverage partial; they do not block other completed rows.

The index lives at `<bridge>/conversation-search.sqlite`. It is advanced from
each transcript's size and mtime, discovers Codex threads that exist only in
its SQLite store by materializing them, and holds a stable snapshot watermark
in each cursor so growth and partial indexing cannot duplicate or skip pages.
An incompatible index layout is rebuilt from the original transcripts.
Directory enumeration, SQLite thread discovery, message publication (including
individual tokens), eviction, and result traversal share one 1.5-second work
deadline. Directory handles and SQLite identity cursors resume interrupted
discovery; SQLite discovery restarts periodically to find new identities.
Conversation activity is indexed independently of the matching words, and the
cursor freezes activity at its publication watermark. Completed SQLite turns
remain searchable while a newer turn runs. Forward materialization retains its
position while a separate cursored update pass and deferred-reply queue reconcile
changes. Queued text keeps its original entry and becomes searchable only after
consumption and completion of its delivery turn. Older materialized caches are
rebuilt beside their live file and replaced atomically to add turn identities
without exposing a partially rebuilt transcript. If storage pruning evicts a file's
index rows, it resets that file's scan offsets and reports incomplete coverage
until reindexing catches up. Long individual filesystem or SQLite operations
can still take longer than their surrounding budget check.
Capability `conversationSearch`.

### Computer memory

`GET /v1/store/head` returns the working-tree `sha`. When the store has a
GitHub origin and an attached branch, it also returns
`repositoryIdentity: { repository: "owner/repo", branch: "main" }`.
The repository name is lowercase; branch names retain their case. The remote
URL, embedded credentials and local paths are never included. The field is
absent for older Hooks, detached heads and other remotes. Phones use the
repository and branch together to recognize the same store through a computer
and GitHub; independent stores and branches remain separate.
For an origin on any Git host it also returns
`storeRemote: { host: "gitlab.com", repository: "owner/repo", branch: "main" }`,
so a store read from GitHub, GitLab or gitboy is recognized the same way.

`GET /v1/store/blob?sha=<sha>` reads blobs up to 4 MiB, matching the write
limit. Larger blobs return HTTP 413 with `code: "store-file-too-large"`,
`size` and `limit` in bytes. The recursive tree includes each blob's size so
clients can name oversized files before requesting them and continue syncing
other files. An incomplete pull must retain its previous successful head and
retry after the file is archived or shortened on the computer.

`POST /v1/store/blobs { shas: [...] }` (capability `memoryStoreBatch`, at most
256 shas) answers `{ blobs: [{ sha, encoding: "base64", content } | { sha,
error }] }` from one `git cat-file --batch`. `error` is `unknown`,
`too-large` (over 4 MiB, with `size`) or `later` (past the 9 MiB per-answer
budget: ask again). Phren desktop's store mirror uses it instead of one
request per blob.

### `GET /v1/usage`

Account limits and spend for the phone's Account usage screen: `{accounts: [...]}`, each account carrying `source` (`codex`, `claude`, `opencode`, `opencode-go`, `openrouter`, `copilot`, `elevenlabs`), `windows`, optional `updatedAt`, `message`, `spend`, `accountName`, `accountId`, for Claude `origin`, and `account: {id, label, key}` on Claude and Codex rows (Claude rows add `email` when the login names one). A Codex row carries `credits: {hasCredits, unlimited?, balance?, inUse?}` when Codex reports its credit balance: `balance` in Codex's credit unit (not dollars), and `inUse` when credits are enabled and a plan window is spent, so work draws on the balance. A Claude home with API credits the owner entered (`phren bridge accounts credit`) carries one `credit:<id>` window per unexpired credit with `usedUSD`, `limitUSD`, `remainingUSD` and `expiresAt` (also as `resetsAt`), and `apiCredit: {remainingUSD, limitUSD, usedUSD, expiresAt?, estimate: true}`, the credits added up with the soonest expiry among those with money left; both are estimates from the entered amount and Claude Code's own session costs (docs/accounts.md). A Claude window whose reset passed after its report is sent as `reset: true` without `usedPercent`, and Claude windows reported over three days ago are dropped. By default there is one `claude` row, the default home; `?accounts=all` adds one row per extra Claude home (`~/.claude-<id>`), default first, since a phone built before accounts refuses two rows of one source. Extra homes have no live read on macOS and use the status-line snapshot (`usage/claude-<id>.json`) plus their own `.claude.json`. The optional `?sources=` comma list names the sources the phone understands; an older phone that sends none gets the original four so it never meets a source it cannot read. `elevenlabs` appears only on a computer with the ElevenLabs key spoken replies use (`phren bridge speech-key set`): the Hook reads `GET /v1/user/subscription` on the `speech-region` endpoint (`api.elevenlabs.io` by default) with that key, sent only there, and reports one `elevenlabs:characters` window with `usedPercent`, `usedCharacters`, `limitCharacters` and `resetsAt`; the key never reaches the phone. `copilot` is GitHub Copilot's own quota report read through the GitHub CLI's sign-in (`gh api /copilot_internal/user`): one window per limited quota (premium requests) with its monthly reset, unlimited quotas named in `message`; the token never reaches Phren. OpenCode Go's windows come from Go's own account report (`GET https://opencode.ai/zen/go/v1/usage`, with the local Go key sent only there): `opencode-go:plan:5h|7d|30d` with `usedPercent`, `resetsAt` and `limited: true` while Go refuses requests on that window. They are account-wide, so they already count every computer. They carry no dollar amounts, and are sent only with `?goPlan=1`, since older phones reject a Go window with a percentage and no dollar limit. The Go account's `message` says which limit is reached and how many requests OpenCode's own log shows refused with "usage limit exceeded" in the last day. The log is read incrementally; the first read covers at most its last 64 MB. With `?peers=1` the answer adds `computer` and `peers: [{name, computer, accounts} | {name, error, code?}]`, each linked computer's own answer over its pinned SSH pipe.

Usage rows may also carry `subscription: { plan, startedAt?, renewsAt?, renewsEstimated?, checkedAt? }`. Dates are ISO 8601 UTC; missing metadata is omitted. Subscription freshness is independent of quota freshness and is preserved by `account_usage` when merging each account. See [subscription metadata](accounts.md#subscription-metadata) for provider fields and estimated renewals.

### `GET /v1/resources`

This computer's live resources, `{computer, resources}`, collected at most once per `PHREN_RESOURCES_MAX_AGE_MS` (10 s) by `bridge/resources.ts`: `cpu` (`cores`, `load1`/`load5`/`load15`, `loadPerCore`), `memory` (`totalBytes`, `availablePercent`, `pressure` normal/warn/critical, `swapUsedBytes`), `disk` (the home volume's `totalBytes` and `freeBytes`), `battery` (`percent`, `charging`, `onAC`) when there is one, `hardware` (`model` such as "MacBook Pro" or "Dell XPS 13 9310", `chip` such as "Apple M1 Max" or the CPU's model name, `memoryBytes`, `cores`; read once per Hook run from `system_profiler SPHardwareDataType` on macOS and DMI plus /proc/cpuinfo on Linux, never a serial number), `uptimeSeconds`, and `heavy`: simulators (one per `launchd_sim`, test clones named as such), Android emulators, xcodebuild, Gradle and Kotlin daemons, Java, Codex, OpenCode and Claude Code, each with its processes, CPU and memory and the Herdr or tmux pane that started it (`pane: {server, workspace, pane, agent, label}`) when one did; any other program whose processes together hold half a core shows as `busy`. `processes` counts OS processes, including helpers, never active agents or sessions. Known programs, including simulators and emulators, are included at 10% CPU or 200 MiB resident memory. Classification uses executable names and explicit interpreter launchers, not arbitrary command-line mentions. `resourceReason` is `cpu` or `memory` (`tracked` may appear from older Hooks): memory-only rows may be idle sessions or background services, and resource use alone does not establish session status. Codex app/MCP servers are named explicitly; an npm launcher and its native Codex child share one group, including both processes in CPU/RSS totals. Other processes count toward their nearest heavy ancestor, so a Codex worker running xcodebuild shows both without double-counting. CPU is the OS `ps` percentage (a lifetime average on Linux), and resident-memory totals may include shared pages. `pressure` (`cpu`, `memory`, `disk`, `overall`, 0 to 1) fills every client's gauge the same way, `level` is `ok`, `busy` or `stressed`, and `warnings` lists `load-high` (load above twice the cores), `disk-low` (under 10 GB free), `memory-low` and `battery-low`. macOS reads sysctl, pmset and ps; Linux reads /proc, /sys and ps. `budget` is the agent-work budget ([fan-out](fanout.md#computer-budget)) as it stands: `workers` and `heavy` (`slots`, `running`, `waiting`, and up to 8 `jobs` with `label`, `state`, `priority` and `sinceSeconds`), `minFreeBytes`, `maxLoadPerCore`, and `overBudget` (a sentence) when memory or load is past it. `cpu.busy` (0 to 1) is the share of all cores in use since the reading before; it is for display and does not affect `pressure` or placement. `gpus` lists up to 8 graphics cards: `id` (the PCI slot, or a position), `name`, `integrated: true` when the card shares the computer's memory, `busyPercent`, `memoryUsedBytes`, `memoryTotalBytes`, `temperatureC`, and up to 3 `jobs` per card (`name`, `pid`, `memoryBytes`, and `pane` when a pane started it) that hold 64 MiB or more on it. A value the driver does not give is left out. `state` is `asleep` for a card that is powered down, which the Hook leaves asleep, or `silent` when the driver has not answered for 90 s; neither carries numbers. Windows does not say whether a card sleeps, so on Windows, and on a computer with a battery in Linux inside Windows, cards are asked only within a minute of a phone or `GET /v1/resources` reading them; otherwise they are absent. Each maker's cards are read by themselves, so one broken driver does not hide the others. `gpus` is absent until the first reading and `[]` when there is no readable card. AMD cards on Linux are read from sysfs, busy averaged over ten samples; NVIDIA cards from nvidia-smi on Linux, on Windows and in Linux inside Windows (no `jobs` there); a Mac's graphics from ioreg. Cards are read in the background at most every 10 s, and a read never waits for them. With `?history=1` the answer adds `history: {everySeconds, cpu, memory, gpus}`: the last 60 minutes as whole percents, oldest first, `null` where nothing was measured, `gpus` keyed by card id. It is kept in memory and starts empty after a restart (`capabilities.resourceHistory`). With `?peers=1` it adds `peers`, as `/v1/usage` does. Advertised as `capabilities.resources`. A phone that opens `WS /v1/overview` with `resources=1` also gets `{type: "resources", resources}` first and every `PHREN_OVERVIEW_RESOURCES_MS` (12 s) after.


### `GET /v1/housekeeping`, `POST /v1/housekeeping/approve|dismiss|restore`

This computer's housekeeping view: `{computer, schema, revision, generatedAt, nextCheckAt, health, warnings, suggestions, kept, cleaned}` (plus `dismissed` with `?dismissed=1`). Warnings are machine-health findings with their ids and wording; suggestions and kept items carry a stable id over kind, target and state; `cleaned` covers 14 days with real statfs deltas. The POST routes are owner-only and owner-proof signed: approve re-runs a pass and re-checks safety against the disk before acting, dismiss hides items until their state changes, restore undoes it. The overview's `resources` frame carries `resources.housekeeping` (`revision`, `warnings`, `suggestions`, `worst`, `freedTodayBytes`). Advertised as `capabilities.housekeeping: 1`. With `?inventory=1` (`capabilities.housekeepingInventory: 1`) it adds `inventory`: every worktree, the largest space users and every agent pane, each row with an `action` (`id` for approve, `allowed`, a plain `reason` when not, a `confirm` sentence when it is); `POST /v1/housekeeping/scan` refreshes it. Types, fixtures and the safety rules: docs/housekeeping.md. `phren housekeeping [--dry-run] [--local] [--json]` reads it from a shell.

### `GET /v1/sudo`, `POST /v1/sudo/answer`

Pending `sudo -A` requests from this computer's askpass helper (`<bridge>/askpass`, see docs/phren-hook.md, *sudo from the phone*), and the phone's answer. `GET` returns `{requests: [{id, computer, command, account?, user?, cwd?, session?, askedAt, expiresAt}]}`, oldest first; `account` is whose password sudo asks for (the user running sudo), `user` who the command runs as; `command` is what sudo will run, read by the Hook from the sudo process itself, and `session` (`source`, `label`, `server`, `workspace`, `tab`, `pane`) names the pane that asked when the helper ran in one. `POST /v1/sudo/answer` takes `{id, password}` (1 to 1024 characters, no newline, carriage return or NUL) or `{id, deny: true}` and answers `{ok: true}`. With `outcome: true` next to a password it answers, within about `PHREN_SUDO_OUTCOME_MS` (6 s), `{ok: true, outcome}`: `rejected` when the same sudo process (pid and start time) asked again, `accepted` when it did not on an earlier try or is still running, `unknown` when it gave up after its last try or the password could not be handed over (capability `sudoOutcome`; the phone uses it to save a typed password or forget a saved one that failed). The request is then gone, and an unknown, answered or expired id is 404. A request lasts `PHREN_SUDO_TIMEOUT_MS` (120 s). The password is handed to the waiting askpass once and never logged, stored or sent anywhere else. A phone that opens `WS /v1/overview` with `sudo=1` gets `{type: "sudo", requests}` after the first overview and whenever the list changes, and phones registered for approval pushes get one push per request (category `PHREN_SUDO`, `phren.kind: "sudo"`, with `id`, `computer`, `command`, `expiresAt`, never a password). Advertised as `capabilities.sudo`.

### `GET /v1/secrets`, `POST /v1/secrets/answer`

Pending `phren secret-exec` requests (docs/phren-hook.md, *Other password prompts from the phone*). `GET` returns `{requests: [{id, kind: "secret", computer, command, prompt?, stdin, account?, cwd?, session?, askedAt, expiresAt}]}`: `command` is the process that will read the secret, read by the Hook from the process table; `prompt` is the agent's own text; `stdin` is `{format: "line"}` or `{format: "plist", key, fields?}`. `POST /v1/secrets/answer` takes `{id, secret}` (1 to 1024 characters, no newline, carriage return or NUL) or `{id, deny: true}` and answers `{ok: true}`; an unknown, answered or expired id is 404. A phone that opens `WS /v1/overview` with `secrets=1` gets `{type: "secrets", requests}` after the first overview and whenever the list changes. There is no push, and with no such phone open a request is refused at once. Advertised as `capabilities.secretExec`.
### `POST /v1/speech`

Voices `text` (1 to 2,000 characters) for talk mode with this computer's ElevenLabs key. Inputs: `text`, optional `timestamps` (answer JSON with the character alignment), `voice` (an ElevenLabs voice id) and `formats`, the output formats the phone plays, from `capabilities.speechFormats` (`pcm_44100`, `mp3_44100_192`, `mp3_44100_128`, `pcm_24000`). The Hook serves the first the phone plays and the ElevenLabs plan allows, learning refusals from ElevenLabs' `output_format_not_allowed` and skipping them for 6 hours; without `formats` it is always `pcm_24000`. The streamed reply carries `X-Phren-Audio` (e.g. `pcm_s16le;rate=44100;channels=1`), `X-Phren-Audio-Rate` and `X-Phren-Speech-Model`; the timestamped JSON is `{audio, audioFormat, sampleRate, format, model, alignment}` with alignment times in seconds. The model is `phren bridge speech-model` (default `eleven_v4_turbo`), replaced by `eleven_flash_v2_5` for 10 minutes when it errors or the median of its last three short replies took more than 1.5 s to start. With `timestamps` and `stream` (capability `speechTimestampStream`) the reply streams as `application/x-ndjson`, one `{audio, alignment}` line per ElevenLabs chunk. `phren bridge speech-region us|global` picks the ElevenLabs endpoint. A request ElevenLabs goes quiet on for 30 s, before its headers or between chunks, is given up on. See [spoken replies](phren-hook.md#spoken-replies-for-talk-mode).

### `WS /v1/speech/live`

Voices one reply while it is being written (capability `speechLive`). Query: optional `voice`, repeated `format` (as `formats` above). Send `{"text": "..."}` pieces and `{"done": true}`. Receive `{type: "start", model, format, audioFormat, sampleRate}` with the first audio, `{type: "audio", audio, alignment}` (base64 audio; alignment `{characters, starts, ends}` in seconds from the start of the socket's audio, or null), `{type: "done"}`, or `{type: "error", code, error}`. The model is `phren bridge speech-model` (v3/v4 models on ElevenLabs' text-to-dialogue WebSocket, others on text-to-speech stream-input with `auto_mode`), falling back to `eleven_flash_v2_5` before any audio when ElevenLabs refuses the model, answers an error frame other than the key, quota or rate limit, closes the socket, takes over 5 s to open it, or sends no audio 5 s after it must be voicing (the reply is done, or 300 characters of it are in). Frames sent while the socket is being set up are kept. A reply with nothing speakable ends with `{type: "done"}`; one past ten minutes ends with `speech-limit`; a phone that stops reading the audio (over 4 MB queued) gets `speech-failed`. `{type: "done"}` follows the phone's `{"done": true}`: when ElevenLabs ends a socket early (text-to-dialogue does after the text it had), the rest of the reply, including any words that socket never voiced, goes to a fresh socket, with alignment timed on from the audio so far.

## Computers and usage without memory

`phren computers mcp` is a separate stdio MCP server (`phren-computers`) for agents that should see the owner's computers and usage but not their memory: it never opens a Phren store and has only these read-only tools, all answered by the local Hook (and, through it, each linked computer). Register it with `claude mcp add phren-computers -- phren computers mcp` (or `codex mcp add phren-computers -- phren computers mcp`).

| Tool | Input | Returns |
|------|-------|---------|
| `list_computers` | none | Each computer: `online`, `platform`, `level`, `warnings`, `pressure`, `cores`, `load1`, `memoryFreePercent`, `diskFreeGB`, `heavyJobs`, a one-line `summary`; offline ones with `error`. |
| `get_resources` | `computer?` (name or prefix; omit for this one) | That computer's full `/v1/resources` reading, heavy jobs and their panes included. |
| `pick_computer` | `platform?` (`mac` default, `linux`, `any`), `exclude?` | `{pick, reason, ranked}`: the least-loaded online computer (stressed ones last, then overall pressure, load per core, free disk). It starts nothing. |
| `get_usage` | `computer?`, `view?` (`combined` default, `per-computer`, `both`) | Per harness (Claude, Codex, GitHub Copilot, OpenCode local spend incl. DeepSeek, OpenCode Go, OpenRouter): windows with `usedPercent`, `resetsAt` and `resetsIn`, `spend` where reported, and `message` when a harness reports nothing. Combined takes each account's freshest limits and sums OpenCode's per-computer spend. No key identities or credentials. |

The same readings from a shell: `phren computers` (one line per computer), `phren computers --resources [name]` (numbers and heavy jobs), `phren computers --pick [mac|linux|any]`, `phren usage` (combined) and `phren usage --per-computer`; each takes `--json`. They run without a store too. Without a Hook, `phren computers` reports this computer from its own reading and says so.

Each Claude number has one documented source:

- `five_hour` ("5-hour limit") and `seven_day` ("7-day, all models") come from Claude Code's documented status-line `rate_limits` payload, reported as `origin: "status-line"`, or from the OAuth usage endpoint when the computer's sign-in token is readable, reported as `origin: "oauth"`. The phone captions the card with that origin and the report's age ("from Claude Code status line, updated 6 s ago").
- A per-model weekly window such as `seven_day_fable` ("7-day, Fable") comes from Claude Code's own usage snapshot in `~/.claude.json` (`cachedUsageUtilization`, `kind: weekly_scoped`) when the status line does not carry it, and then carries its own `asOf` so the phone can show how old it is; the live endpoint reports the same window without `asOf`.

Every window carries its own `resetsAt`. A per-model window is its own allowance with its own denominator, not a subset of `seven_day`, so it can show a higher percentage than the all-models window without contradicting it; the phone labels it "only" (for example "7-day, Fable only") and shows its own reset time. The Live sessions header ring binds to `five_hour`, the window the Account usage page shows first, never a higher window.


Hand-off delivery: `text` is required for sending. `deliveryId` is optional
on the first call and required on retries. Use `status:true` with the id and
target or session, without text, to read the durable receiving-Hook record.
`queued:true` acknowledges a persisted message awaiting idle; `delivered:true`
confirms submission. `deliveryUncertain:true` never authorizes an automatic
retry with a new id. Working rows may carry `stalled:true`, `stalledSince` and
`stallFor` (seconds); dispatch returns use state `stalled` for that transition.

### `dispatch_report`

Worker tool, full profile or `phren_admin(action:"dispatch_report",prs)` in core.
`prs` is an array of `{url,repo,branch,tests,notes?}` bound to the caller's own
terminal and submitted turn. HTTPS URLs only, at most 16 rows and 24000 UTF-8
bytes. The done return carries the report and the Hook queues it to the
configured integrator. CLI: `phren dispatch report --prs '<JSON array>'`.
With an issue-bound dispatch or an explicit `issue`, `issueLinks: {linked, error?}` reports whether the Hook posted the PR links.

### `owner_inbox`

Full profile or `phren_admin(action:"owner_inbox",...)` in core. `operation` defaults
to `list`; optional `includeResolved` shows history (manual items, and automatic ones resolved in the last 14 days). `add` requires `title`, with
optional `project`, stable UUID `id`, `command` (a paste-able shell command,
at most 20 lines; phren runs it only when the owner taps a `run` action), `pr` (an HTTPS
pull or merge request URL, stored normalized), `issue` (the forge issue the item
carries out, `domain/owner/name#N`, at most 300 characters, for example
`github.com/alaarab/phren#42`), `key` (a dedupe key) and `blocks` (true only when
work is stopped until the owner acts: the item then counts on the phone's badge,
alerts and never expires). An item that doesn't block closes itself after 14
days with no change unless the same add is repeated. An `issue` identifies an
open item like a PR or `key` does, and a list shows one item per issue with the
others in `also`. Every `add` through the tool or the command also needs
`recommendation` (one sentence, at most 200 characters) and `suggest`, the
one-tap action: `{kind:"reply",label,text,session?}`, `{kind:"open",label,url}`
or `{kind:"run",label,folder?}`, with `confirm:true` for what costs money,
deletes something or cannot be undone (see [Suggest one action](conductor.md#suggest-one-action)).
A remote `add` needs `inboxActions` on the destination Hook.
`resolve` requires `id` and accepts `resolution`, `computer` (the item's
`inboxComputer`, omitted for local), and `ifUpdatedAt` (the item's `updatedAt`).
A stale `ifUpdatedAt` returns 409. Use the prompt's own route to answer or
approve it. Lists include local and linked computers' inboxes plus `unreachable`
entries. Add and list responses compute a `paste` for manual items with a
`command`. The paste chains a guarded resolve after successful execution,
runs multiline commands with `sh -e`, and routes to the owning Hook. Named
remote adds and resolves also return `inboxComputer`. Remote `command`,
`pr`, `key` and `ifUpdatedAt` require the destination Hook's `ownerInboxActions`
capability, and a remote `issue` requires `ownerInboxIssues`. Legacy adds and
resolves work during a rolling upgrade.

Manual adds match open items by normalized PR or `key`. A write whose identifiers
match different items returns 409. An explicit `id` naming a resolved manual item
reopens it when its fields change. An identical retry returns it unchanged, and
an explicit `id` naming an automatic item is refused. An `issue` link is stored
as part of the item's title and sent as a field only to a reader that asks for
it (`issues=1` on the Hook route, `issues:true` in a POST body); every other
reader, including older Hooks and phones, gets the link in the title, because
their item schemas reject unknown keys. A linked title is stored whole and never
trimmed: an add whose title and link exceed 500 characters together returns 400
and names the length that fits. Open manual items resolve
on the list tick when a GitHub or gitboy PR merges or closes (`done: PR merged`,
`done: PR closed without merging`). When the PR read supplies neither outcome,
a linked closed issue also resolves the item. GitLab
merge requests can be linked for reference. The PR probe refreshes in the
background. Unmerged closure evidence must come from a read after
the latest item update to clear a reopened or edited action. Automatic items
are deduplicated by pane, session and question and shown only while verified
live. Answered or disappeared sources resolve automatically on reads or the
five-second Hook tick. The first
reconciliation after upgrade resolves legacy stale automatic rows with
`stale: source gone`. Unreachable workers are hidden as unverified without
resolving their items.

Dispatch additions: optional `closeOnFinish` defaults to true, closing a
verified finished pane after delivery of its done notice or reading its return. False keeps it open unless explicitly closed.
Optional `integrator:{computer?,target}` overrides the configured default.
Done returns can carry `prs` and `integratorDelivery`; receipts also retain
`closedAt` and pending closes. CLI dispatch `--keep-open` opts out of closure.

### Finished conversation search results

`GET /v1/transcripts/history?historical=1&source=<provider>&session=<conversation>&beforeLine=<positive integer>` reads a bounded older page through the existing transcript reader. This owner-only variant has no live pane; do not send server, workspace, tab, pane or child. The reply includes `type: "older"`, `source`, `session`, `entries`, `startLine`, `totalLines` and `hasMore`. Files resolve from the provider's known transcript roots, never a caller-supplied path. Search `entry` is retained as returned; numeric entries identify the transcript row's `line`.
