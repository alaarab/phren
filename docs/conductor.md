# Conductor

A conductor is an agent session that sends bounded work to other sessions.
The optional `conductor` module supplies `dispatch`, `dispatch_returns`,
`hand_off`, `live_sessions`, `account_usage`, standing grants and the shipped
conductor brief.
It requires `memory` and `hook`.

```sh
phren modules enable conductor
phren bridge update
```

Restart Hook and MCP after enabling the module. Full MCP exposes these tools;
core MCP reaches them through `phren_admin`.

## Local CI runner activity

Run `phren bridge busy` on the Hook computer under the same local account.
It reads machine pressure from the Hook's private socket and checks the
local terminal servers for working agent sessions. No forge or pairing
credentials are needed.

The command prints JSON with `working` (whether any interactive agent is
working), `pressure` (the Hook's CPU, memory, disk, and overall values),
and `level` (`ok`, `busy`, or `stressed`). A failed probe exits nonzero.
A CI runner can poll every 30 seconds and defer work when `working` is true.

On macOS the Hook samples busy CPU ticks over 250 ms for placement. The
load averages remain visible for diagnostics and serve as a fallback when
samples are unavailable. Limits up to one apply as CPU fractions. Higher
load limits use the stressed threshold of 90% CPU.

## Enroll computers

For a fleet sharing a **private, owner-only store**, run
`phren bridge migrate-computers` on each computer in turn, syncing the store
between imports. The command selects `PHREN_PATH` or `~/.phren`. Anyone who
can write this store can change SSH destinations and pins. Keep separate
stores for separate sets. The Hook reads `computers.yaml` on each lookup
and excludes itself by SSH host key. The first imported name and address
win. Other names for that key remain aliases. Conflicting pins for a name
or address stop the import. Use an address reachable from all members.

Until migration, the Hook uses its private `<bridge>/hooks.yaml`. Migration
leaves that file as a backup. Later links update the registry. Each pair
still needs SSH authorization. Run `phren bridge remove-computer <name>`
once and sync to remove a member by name or alias. The removed pin stays
recorded so late imports cannot restore it. An explicit link can restore it.
Revoke SSH access separately on the receiving computers.

Enrollment uses a dedicated ed25519 key, pinned SSH host
keys and the restricted `phren-hook v1 pipe` command. The directory holds at
most 32 peers. OpenSSH multiplexes channels to the same peer and keeps the
connection for 60 seconds after its last channel closes. Changing the
destination, host pin or dispatch key selects a separate control socket.
A peer's name selects its configured address, user, port, pin
and Herdr server; a tool argument cannot supply a new connection.

`phren bridge enroll-computer Desk` prints the enrollment material. The
`--accept <public-key-file>` form installs the supplied restricted computer key
on the receiving computer. Verify the peer and its host key during setup.
Phone connections are enrolled separately and do not come from worker reports.

Most owners already reach their computers over plain ssh. `phren bridge
discover` probes the concrete hosts in `~/.ssh/config` and the names in the
store's `machines.yaml` with your own ssh login (batch mode, 5 s) and lists the
ones that run Phren Hook and are not linked yet. It only reports; a reachable
computer is never treated as linked. `phren bridge link <host>` links one in a
single step after you confirm (`--yes` skips the question): over that same
login it enrolls each side's dispatch key on the other, reads each side's
ed25519 host key (never keyscanned) and pins it in the other's `hooks.yaml`,
then has each side dial the other to check the link. `--name` sets what this
computer calls the host, `--as` what the host calls this computer, and
`--back-address` the address the host dials back (by default, this computer's
address as the host's ssh session saw it). Rerunning `link` is safe: keys and
pins that already match are kept. Link a new computer with every computer
already in the group, so each one reaches the whole group in one hop.

## Launch a conductor

The phone launch sheet offers an Agent or Conductor role, a harness, model and
effort. `POST /v1/workspaces/launch` accepts `role: "conductor"` with Claude,
Codex, OpenCode or phren-agent (Copilot is refused with 400), loads the shipped brief and gives Herdr an agent name
starting with `conductor-`. Effort is `low`, `medium` or `high`.

The Hook also restores a concise role reminder and the local brief path on
Claude and Codex `SessionStart` and `UserPromptSubmit`. This covers fresh and
resumed sessions, compaction, and the next prompt after **Make conductor**;
changing a model keeps the conversation's context. OpenCode's transcript plugin
adds the reminder when building the current root conversation's system prompt.
Phren-agent reads the same socket path before each turn, adding the reminder
and brief to the system prompt outside compacted history. A quick chat made
conductor is promoted to agent mode on its next turn.
The Hook checks its current foreground process and conversation before replying.
Worker callbacks, child sessions and reused terminal IDs receive no conductor
instructions. A role change does not send a message or start work by itself.

Phren-agent loads its bundled Phren MCP server in the core profile by default.
Its `mcp_phren_phren_admin` tool reaches `dispatch`, `hand_off`, `live_sessions`
and `dispatch_returns` when the conductor module is enabled. Explicit MCP
configuration can replace that server; `--strict-mcp-config` disables defaults.
Tool requests that require approval go through the Hook's existing grants and
phone approval path, falling back to the terminal when the Hook is unavailable.
Explicit deny rules still win, and the role grants no additional permissions.

### Skill discovery and worker setup

Under the managed preset, `phren init` and `phren link` mirror enabled global
skills into `~/.agents/skills/` for Codex as well as `~/.claude/skills/` for
Claude. The source stays in the store's `global/skills/`; disabling a skill
removes its managed mirrors while preserving user-owned files. Existing mirrors
refresh on store pulls and skill switches. Assisted and manual installs use
`phren snippet` or MCP `read_skill` instead of creating home mirrors.

The conductor and fanout modules are opt-in. Enable `conductor` on each
participating computer and `fanout` on a lead's computer when local parallel
workers are wanted. The Claude marketplace plugin intentionally excludes these
two orchestration skills; the Hook's conductor brief works independently of the
marketplace skill list. An owner-disabled fanout skill stays disabled.

For a conductor → remote lead → local workers → integrator workflow, link the
computers in both directions, dispatch a bounded lead brief naming its project,
branch, tests and delegation limit, and have the lead report verified PRs with
`dispatch_report`. Configure the integrator with `phren conductor integrator`;
read `dispatch_returns` before recording work as complete. A phone-started agent
is a worker unless its role was explicitly set to Conductor. The owner's current
delegation and release restrictions apply at every level.

An agent (not a conductor) can start in a new worktree. The sheet's Work in a
new worktree switch is off by default; turned on, it takes a branch name,
suggested from the brief's first line or `phren/<short-id>`. The Hook sends
`worktree: { branch }` to `git worktree add`, from the project's current HEAD
into `<repo>/.claude/worktrees/<name>`, and starts the agent there. It refuses
a folder that is not a Git repository and a branch that already exists, with a
message the phone shows. A Claude or Codex agent's new worktree is marked
trusted for that harness first, so it does not stop on the folder-trust screen
(see [footprint](footprint.md#folder-trust-for-launches-the-hook-places)). The worktree then appears in the session's Changes >
Workers tab, named for the agent working in it.

A computer runs at most one conductor, and a set of linked computers shares
one. Two computers are linked when each one's `hooks.yaml` lists the other
(what `phren bridge link` writes); a set is the computers joined that way.
Before launching a conductor the Hook checks its own record, then asks each
peer's `GET /v1/conductor` over the pinned connection. A live conductor on
this computer or any member refuses the launch with 409, naming the computer
and the existing target. A peer that does not list this computer back is in
another set and does not refuse it. A member that cannot answer (offline, or a
Hook too old to have the route) does not block the launch; its name comes back
in the launch result's `unchecked` list, as does a computer a member links that
this computer does not. The phone also offers an existing conductor it can
associate with the store. Workspace overviews and chat show the conductor role.

The Hook, not the terminal, holds the role. It records the conductor's pane in
`<bridge>/conductor-role.json`, and the role stays with that pane when its
agent restarts or the owner logs in again. The pane closing ends it. The Herdr
agent name (`conductor-*`) or tmux `@phren_agent` is a label for people; a
conductor from before the record is recognized by that name once and recorded.
A worker's name never starts with `conductor`, whatever its label says, and a
worker asked to open in the conductor's workspace gets its own workspace, so it
is never listed under the conductor's name. `live_sessions` names a worker
already in the conductor's workspace by its own tab.

```sh
phren conductor make              # the agent in this pane becomes this computer's conductor
phren conductor stop              # it keeps running, without the role
phren conductor sets              # sets, their computers, reachability and conductors, plus unlinked computers
phren conductor sets name Home    # name this computer's set on every reachable member
```

A conductor dispatches only within its set: a peer that does not link back is
refused by name and skipped by `anywhere`. Design and routes are in
[Conductor sets](conductor-sets.md).

Conductors coordinate through forge claims. Use `claim_issue` or `phren issue claim` to assign an issue and record the computer working on it.

On the phone, hold a project or computer for 0.4 seconds to open the computer
chooser. It lists names, colors, reachability and project session counts, puts
reachable and recently used computers first, and offers the last-used computer.
Long lists are searchable; offline rows explain why they cannot open. The
Open agent accessibility action reaches the same flow. Harness, model and
effort choices follow the computer choice.

`dispatch` and `hand_off` take `account` for Claude accounts (`phren dispatch ... --account work`).
`anywhere` places only on a computer whose reported accounts include it, and lists the rest in
`skipped` with the reason. See [accounts](accounts.md).

## Siri and the Action button

The phone exposes three conductor shortcuts: Tell my conductor sends a line,
Ask my conductor sends a question and speaks the next reply, and What is Phren
doing reports working, waiting and idle sessions plus the conductor's current
step. They use the running conductor across connected computers. If none is
running, they ask the owner to open Phren and start one.

Ask waits up to 20 seconds and speaks up to 300 characters. A longer response
or one that arrives later remains in chat. Settings > Siri and the Action
button lists the phrases and opens Shortcuts, where one can be assigned to the
Action button. These use the existing Hook prompt and transcript paths.

## See what is running

```sh
phren dispatch sessions
```

`live_sessions` (MCP) and `phren dispatch sessions` list every live agent on
this computer and on each computer in this Hook's `hooks.yaml`, with project,
harness, status, role and the target `hand_off` takes. A peer that does not
answer is listed under `unreachable`; a `hooks.yaml` that cannot be read or
parsed leaves only this computer's agents and says why in `peerError`.
Computers in the store's `machines.yaml` with no link come back in `notLinked`.
A registered name is compared by its first DNS label, ignoring case, so
`Desk.local` and `Desk.example.net` are this computer when it is Desk, and a
peer matches through its name, address or the aliases its Hook reports. Names
sharing a first label are one entry with `aliases`.
Enrollment is one-way: a computer sees
only the peers in its own `hooks.yaml`, so a conductor on each computer needs
the others enrolled there too; Settings → Health on the phone and `phren status`
flag a link that runs only one way (see [Phren Hook](phren-hook.md#health-and-the-canary)).
A conductor starts in the phren store and has no
project; its Herdr name is `conductor` (or `conductor-<label>`).

For Codex's shared daemon, a lone pane launched with `codex resume <id>` can
recover a conversation created before the terminal started. Its matching
conversation must still be open in the daemon and have advanced since launch;
competing panes or multiple active older conversations leave it unresolved.
A newer conversation takes precedence over the original launch arguments.

```sh
phren dispatch usage
phren dispatch usage --json
```

`account_usage` (MCP) and `phren dispatch usage` read agent usage from this
computer and each computer in `hooks.yaml`, merged by account: one row per
Claude login, Codex, OpenCode, OpenCode Go, OpenRouter and GitHub Copilot, with
each window's percent used and left and its reset time, `leftPercent` (the least
room on any window, an account's API credits counted as one balance with their
limits and spend summed, as dispatch counts them), `nearLimit` (under 20% left), `exhausted` (a window at
100% or refusing requests, with `availableIn`), freshness (`age`, `stale`) and the computers where it is signed in. A window
whose reset passed says `reset` with no percent, and a report over 15 minutes
old is stale. Unreachable and unlinked computers are listed apart, as in
`live_sessions`: their usage is unknown, not zero. Fields are in the
[API reference](api-reference.md#account_usage).

### Choosing by usage

Check usage before dispatching. The one hard rule is never to dispatch to an
`exhausted` account (a window at 100%, or refusing requests). Low quota is
information, not a reason to steer away: the owner often wants quota used up
before it resets, so an account with quota left that resets soon is a good
pick. Name the choice in the dispatch line (for example "Codex has the parser
checks, using its last 15% before the week resets tomorrow"). When every
account is exhausted, tell the owner before sending work. The owner's explicit
choice of harness or account always wins. `anywhere` follows the same rule: it
skips a computer whose account for the dispatch is exhausted, and otherwise
ignores quota.

Pools and roles bind dispatch too ([accounts](accounts.md#account-pools-and-roles)).
A Claude account outside the project's or the computer's `allowedPools` is
refused even when named (`code: "account_pool"`). With none named, the
dispatching Hook picks the account itself once pools or roles apply there,
never an `off` account or a Console login with no role, and a `last-resort` one
only when nothing else has room. `anywhere` skips a computer with no account
that fits, and the receipt's `skipped` says why.

## Dispatch new work

```sh
phren dispatch Desk demo --harness codex --label Checks --prompt 'Run the assigned checks' --issue 'github.com/example/widgets#42'
phren dispatch status
```

`dispatch` accepts an enrolled computer name, this computer's own name (its
hostname, the hostname's first label, its Bonjour name, or `local`) or
`anywhere`, a project slug, harness (`codex`, `claude`, `opencode`), optional
model, label and prompt. The receiving Hook resolves the project's checkout.
Callers do not pass a checkout path. This computer needs no `hooks.yaml` entry
and no SSH enrollment: its placement goes through its own Hook's socket, and
the returns loop reads its workers in process. `anywhere` chooses the computer with the most free worker slots,
including this one. It skips computers over their memory or load budget and
subtracts queued workers and launches in progress. Fewer working agents,
then computer name, break ties. Older Hooks without slot counts rank behind
confirmed free slots. If none has room, the error lists the skipped computers
and their reasons. Use `local` with `--idempotency-key`. Keyed dispatches
run on this computer only and fail if `anywhere` selects a peer. A
computer whose account for the dispatch (Codex's, or the named Claude home,
`default` when none) has no quota left sits out; low quota does not. Capacity preflight requires a compatible Hook and the configured Herdr
server. Peers that fail it sit out and are named with their reason in the
receipt's `skipped` list (and in the error when none is left). Placement
currently requires Herdr.

Only computers with a usable requested harness qualify when the Hook checks
launches. A busy computer may not have its list ready in time and answers
`harnessesPending: true` with an empty `harnesses`: `anywhere` passes it over, and a
dispatch that names it asks once more, then lets the launch there decide, or is
refused when it names an account. `phren heavy status --fleet` shows both pools as zero without usable
Codex, the harness used for remote fleet jobs. To disable workers on a NAS,
set `workers: 0` in its local `$XDG_CONFIG_HOME/phren/budget.yaml`
(default `~/.config/phren/budget.yaml`).

Pass `issue` to the MCP tool or `POST /v1/dispatch` as `"domain/owner/name#N"`
or `{"repo":"domain/owner/name","number":N}`. The brief includes the issue
reference and URL and asks the worker to post one summary comment when it
finishes, using `comment_issue` or `phren issue comment`. It also gives the
forge's closing syntax for a PR in that forge. GitHub uses
`Closes owner/name#N`. A gitboy PR against the issue's repository uses
`Closes #N`. Leave room for these instructions within the 32768-character
brief limit.

Each placement writes a private receipt in `<bridge>/dispatches/<id>.json`
without retaining the prompt. States are `launching`, `sending`, `accepted`,
`uncertain` and `failed`. `accepted` confirms first-prompt delivery, not worker
completion; completion arrives as a return (see [Returns](#returns)).

Issue bindings live in `<bridge>/dispatch-issues/<id>.json` on the placing and
receiving Hooks. A separate directory keeps the receipt and worker observation
formats compatible with older Hooks. Older worker Hooks receive the brief text.
Automatic PR comments require an updated worker Hook.

Before a Claude, Codex or Copilot worker starts, the receiving Hook marks the project's
resolved folder trusted for that harness (`PHREN_PRETRUST=off` turns this off;
see [footprint](footprint.md#folder-trust-for-launches-the-hook-places)), so the
folder-trust screen does not appear.

Claude and Codex workers start with the brief as their first prompt, so nothing
is typed into a starting pane. The receiving Hook writes the brief to
`<bridge>/briefs/<dispatch id>/brief.md` (0600) and starts the harness with one
short argument, `Read and follow the brief in <path>`; Claude also gets
`--add-dir` for that folder so reading it needs no permission, and the Hook
trusts `<bridge>/briefs` in that account's Claude config so the added folder
does not stop the start at Claude's trust screen. The pane's
environment carries `PHREN_DISPATCH_ID=<dispatch id>`, and the worker's
SessionStart and UserPromptSubmit hooks send it back: the receipt turns
`accepted` when the worker's own UserPromptSubmit names that id, never on a
text match. A Codex hook run by its shared app-server daemon ignores the
inherited variable and is matched by the brief path in the prompt instead. A
worker held on a startup screen (Claude's folder trust, a sign-in) keeps the
brief queued as its first prompt: the receipt is `uncertain` with a `needs-you`
return naming the pane, the Hook never answers that screen, and once the owner
does the harness submits the brief itself. An unconfirmed brief is asked about
again on each returns poll, so the receipt turns `accepted` when the worker
confirms it. Briefs are kept for seven days (at most 256).

### Local, idempotent dispatches (gitboy's runner)

gitboy's runner starts one agent on the computer that runs Phren and follows
that dispatch to its end:

```sh
phren dispatch local gitboy --harness claude --idempotency-key "gitboy:<host>:<session id>" \
  --worktree --prompt-file -
phren dispatch wait <dispatch-id> --json
phren dispatch close <dispatch-id>
phren dispatch stop --dispatch <dispatch-id>
phren dispatch stop --session <local-session-id>
phren dispatch close --idempotency-key "gitboy:<host>:<session id>"
```

`local` is this computer, the same placement as its own name or `local` in the
general form. `--prompt-file -` reads the brief from stdin (a path reads that
file); exactly one of `--prompt` and `--prompt-file` is allowed, and a brief
over the 32768-character schema limit is refused. The brief is never put in
argv. For `local`, `--label` defaults to the first 60 characters of the
idempotency key, or `gitboy agent` without a key.

The output is the receipt plus a stable `dispatch` field (the id) and
`existing` (`false` for the placement that started the agent, `true` when a key
returned an earlier one):

```json
{ "dispatch": "<uuid>", "existing": false, "id": "<uuid>", "state": "accepted", "...": "receipt fields" }
```

`--idempotency-key` is 1 to 200 characters of `[A-Za-z0-9:._@/-]`. The Hook
stores key to dispatch id under `<bridge>/idempotency/<sha256>.json` (0600), so
it survives a restart and expires after 30 days. The dispatch id is generated
before the reservation; the full record is written to a temp file and published
with `link`, which is atomic and never lets a concurrent caller reclaim an empty
or half-written file. Expiry and replacement happen only under an in-process
per-key mutex in the Hook server, and updates/deletes check the owner nonce.
Leftover lock files from an older Hook are deleted on start.

A reservation that stays `reserved` or `launching` for five minutes with no
recorded target and no live worker is reconciled. Before declaring it
interrupted, the Hook looks for the launch's arrival record and live starting
token; if either names the worker, its target is recovered and the dispatch
continues as launched. Only with no evidence does it become a failed receipt
with `error: "launch interrupted"`; nothing is relaunched automatically. A
repeated key returns that receipt with `existing: true` and `state: "failed"`.

`--worktree` starts an unkeyed worker in a fresh `git worktree add` of the
project's checkout, never reused. A keyed `--worktree` dispatch instead gets a
fresh clone under `<bridge>/clones/<dispatch id>`, created with
`git clone --no-checkout --reference-if-able <checkout> --dissociate` and
checked out with `--attr-source` set to Git's empty tree, so no repository hook,
smudge filter or process filter can run before the agent starts. LFS files stay
as pointers until the agent fetches them itself. The branch is
`agent/<key-slug or dispatch id>`, or `--branch <name>` when the caller names it
(gitboy's brief does; it is validated as a Git branch name).

The clone uses a per-dispatch managed global Git config (0600) containing only
a cleared `credential.helper`, the host's `!phren bridge git-credential` helper,
`useHttpPath=false`, `core.sshCommand=false`, `core.hooksPath=/dev/null`, and
the user's `user.name`/`user.email` values. Its environment is
`GIT_CONFIG_GLOBAL=<that file>` with `GIT_CONFIG_NOSYSTEM=1`, so the user's
global, system or repository URL-specific helpers and headers cannot apply. The
clone's own `.git/config` is ours; its remote is the credential-free
`https://<host>/<owner>/<repo>.git`, and a remote whose owner/repository cannot
be derived is refused. The helper answers HTTPS `get` from this computer's
stored gitboy token with `username=x-token` and `password=<token>`; `store` and
`erase` do nothing. Only a `gba_` token stored with the `agent: true` marker is
used; if it is missing the dispatch fails with `No gitboy agent token for
<domain>. Run phren bridge git-host set <domain> gitboy with a gba_ token.`
The token never goes into argv, a remote URL or a log. For the API the agent
gets only `GITBOY_TOKEN_FILE`, a 0600 file in the clone's git dir. A keyed
dispatch requires `--worktree` and runs on this computer only: a keyed dispatch
to a peer, or an `anywhere` placement that resolves to one, is refused with
`Keyed dispatches run on this computer only.` Its clone, managed config and
token file are registered before the worker starts. A keyed launch writes a
durable worker identity file `<clone>.worker` before the harness execs: the
explicit command records the shell's PID and start time, then `exec`s the
harness, so the recorded PID is the harness's. The launch handler holds
`<clone>.launching` from before clone preparation until it returns or fails.
Cancel and reconciliation never finalize while that lock's owner is alive: the
Hook verifies the recorded PID and start time, then sends SIGTERM to the
worker and descendants. After 1.2 seconds it sends SIGKILL to survivors
whose process identities still match. A replacement process in the same pane has another
PID or start time and is never touched. A gone worker finalizes and its token
is removed; an unknown liveness keeps the token and stays pending. The token is
removed only on confirmed termination; a failed or interrupted return alone
never removes it. A completed clone is removed only when `closedAt` is set or
the worker is confirmed gone, and never for a keep-open dispatch before it is
closed. Failed, cancelled and interrupted clones are kept as recoverable work;
`retainedUntil` starts from `endedAt`, recorded only once the worker is
confirmed gone. The Hook that created the clone owns this cleanup; a
dispatching computer never touches a peer's files. A gitboy `gba_` token is
stored as an agent token: `phren bridge git-host set` prints the agent identity
and expiry, and `phren bridge git-host list` marks it `agent token`.

`wait` prints NDJSON, one line per state change, and leaves every other return
unread for a conductor on the same Hook:

```json
{"dispatch":"<id>","state":"running","at":"2026-11-08T10:00:00.000Z"}
{"dispatch":"<id>","state":"needs_you","question":"Which branch?","at":"2026-11-08T10:01:00.000Z"}
{"dispatch":"<id>","state":"done","final":true,"final_reply":"All checks passed","prs":[{"url":"https://gitboy.example.com/o/r/pulls/1","repo":"o/r","branch":"agent/42","tests":"passing"}]}
```

`wait` keeps following after `needs_you` or `waiting`. The worker needs a new
turn to continue, such as an answer in Phren or a `hand_off` after CI passes.
A return from before the worker was last seen working is historical. Live
worker state is polled on every tick, and a worker that resumed emits
`running` again. `--json` and `--follow` are accepted, and
the output is always JSON. `prs` comes from the worker's `phren dispatch
report`. It polls about every 2 s at first, backing off to 10 s with jitter,
peeks at `/v1/dispatch/returns?peek=1`, and reads `/v1/dispatch/workers` to tell
a gone pane from one still working. It survives transient Hook errors, but
failures of any polled route count toward one 5-minute continuous-unavailability
deadline, then it ends `failed`. A targetless or pending receipt keeps
`running` until the Hook records a terminal outcome. If the receipt
watch expires with a parked return still on record, `wait` ends `failed` with
an expiry message and leaves the worker open. An id the Hook does not know
after a 30 s grace period ends `failed` with `error: "unknown dispatch"`. The
default and maximum timeout is 7 days. If a worker resumes and then stops
without a matching return for 30 seconds, the wait fails with the last known
return state and timestamp. It leaves the unmatched return unread. Exit codes: 0 `done`, 1
`failed` or `gone`, 124 `timeout`. When the result is final it acknowledges only
that dispatch's return (`POST /v1/dispatch/returns/ack`).

`close` cancels a running dispatch by id, or by its idempotency key with
`--idempotency-key`: the Hook looks the key up in the same durable store,
records `cancelRequestedAt`, and closes the pane only after re-resolving it and
confirming the exact recorded binding (session id, or a starting target's
starting token). Missing identity evidence fails closed and stays pending; a
different session is never closed. It retries the close up to three times with
backoff, and writes `closedAt` and the terminal `cancelled` return only after a
successful snapshot shows the pane gone. A failed snapshot stays pending. A
close that cannot be confirmed answers
`{"dispatch":"<id>","closed":false,"pending":true}` and exits 1, leaving the
intent for a later retry. Every placement write re-reads the receipt under its
lock, so `cancelRequestedAt` is never lost; after each placement step the
launcher uses the same close path as `dispatch close`. A cancellation during
placement records the intent on the receipt; the launcher closes the pane it
just created and finalizes it, and the close call reports pending until a later
close confirms. Reconcile settles any leftover launching/sending receipt and
runs the close path immediately when a cancel is pending. Its `wait` then ends
`failed` with `error: "cancelled"`. Closing an already-closed or vanished
dispatch answers `{"dispatch":"<id>","closed":false}` and exits 0; an unknown key
answers `{"closed":false}` with no id.

Every dispatch records a `startingToken` before its launch request, and the
pane the launch creates carries it. A launch whose reply was lost is
`launchOutcome: "ambiguous"` (timeouts including 504, 5xx, network or socket
errors, a lost reply or a crash). A refusal before anything was created
(`harness_unavailable`, policy or validation errors) is `"not-started"`, and a
known target or arrival makes it `"started"`. The runner still sees a failed
return for an ambiguous launch, but cancel and cleanup never treat it as gone
without proof: `close` recovers the binding from the arrival record, then scans
a successful snapshot for the starting token. A pane carrying it is adopted and
closed; a successful snapshot with no pane carrying it confirms no worker, so
the launch finalizes and its token is removed. A failed snapshot, or a launch
still placing, stays pending and keeps the token. Interrupted-launch
reconciliation marks the receipt failed for the runner but removes secrets only
for `"not-started"` or after 24 hours of successful scans with no pane carrying
the token; until then it keeps `launchOutcome: "ambiguous"` and rescans on later
passes.

A dispatch with an idempotency key follows an execution policy enforced by the
Hook:

- It runs only `claude` or `codex`, in that harness's supervised, approval-requiring
  mode (`--permission-mode supervised`, Claude's `default`, Codex's untrusted
  read-only). Any other harness or permission mode is refused with 400. The
  receiving launch boundary checks the resolved arguments again and refuses
  skip-approval or allow-all flags (`--dangerously-*`, `--allow-all*`,
  `--yolo`, `--full-auto`, `bypassPermissions`, Codex `-a never` /
  `danger-full-access`) before spawning.
- The agent does not inherit the caller's environment. The launch request is
  JSON, and `startSession` (`packages/cli/src/bridge/server-launch.ts`) builds
  the agent's environment itself from the sudo askpass, `PHREN_DISPATCH_ID`, the
  served OpenCode environment and the Claude account home. The runner's
  variables never cross the Hook's HTTP socket. A keyed launch gets an explicit
  environment only: `HOME`, `USER`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `LANG`,
  `LC_ALL`, `TMPDIR`, the harness config dirs when set, and our
  `GITBOY_HOST`, `GITBOY_TOKEN_FILE`, `GIT_CONFIG_GLOBAL`,
  `GIT_CONFIG_NOSYSTEM=1` and `GIT_TERMINAL_PROMPT=0`. tmux runs the harness as
  `exec env -i ...` after shell init; Herdr and the Codex server receive that
  exact set. Nothing else from the Hook's or caller's environment is inherited.
- In a keyed dispatch's gitboy checkout the worker gets this computer's stored
  `phren-agent` token for Git and the API, and no other: `gitHostLaunchEnv`
  (`packages/cli/src/bridge/git-credential.ts`) reads `git-hosts.json` with
  `resolveHostToken("gitboy", domain, { env: {}, cli: false })` and sets
  `GITBOY_HOST`/`GITBOY_TOKEN`; a fresh worktree also gets the credential helper
  in its own config (see above), with inherited helpers for that host cleared
  first.
- A worktree is created with repository hooks disabled, as above.

### Copilot workers

`harness: "copilot"` starts GitHub Copilot CLI in the new pane, the same way the
phone's launch does. `model` goes to `--model` and `effort` to
`--reasoning-effort`. Copilot asks before every tool by default and has no
automatic reviewer, so `permissionMode` maps to its launch flags:

| Mode | Copilot flags |
|------|---------------|
| `supervised` | none (Copilot asks for each tool) |
| `auto-edits` | `--allow-tool=write` |
| `auto` | `--allow-all-tools` (file access stays inside the project folder; URLs still ask) |
| `full-access` | `--allow-all` (tools, paths and URLs) |

The grant and release-authority ceilings apply as they do to Claude and Codex.
Copilot takes no first prompt the Hook can confirm, so its brief is typed into
the pane once it reads ready (`brief: "typed"`), and the folder is pre-trusted
through `trustedFolders` in `~/.copilot/settings.json`. Its returns come from
its session log (`~/.copilot/session-state/<id>/events.jsonl`): the turn is done
at the `assistant.turn_end` that follows the reply marked `final_answer`, failed
on `session.error`, and interrupted on `abort`. Copilot has no accounts in the
Hook, and it cannot be a conductor.

A Codex worker runs on its own Phren-owned `codex app-server` instead (see
[Phren Hook](phren-hook.md#codex-panes-on-a-phren-owned-app-server)). The
receiving Hook starts the server, starts the thread in the project folder with
the dispatch's model and effort, and sends the brief text as the thread's first
turn; the receipt turns `accepted` on the server's acknowledgement of that turn
(its turn id), before the pane has even started. The pane then runs
`codex resume <thread> --remote unix://<socket>` and shows the brief already
running. The worker's approvals reach the phone as ordinary approval cards with
no 55-second hold, and the Hook records each finished turn's status for the
returns loop. When the server cannot start, the worker falls back to the
launch-argument path above.

An OpenCode worker gets its brief over its own HTTP API instead: the receiving
Hook starts it with `--port` and a server password, creates a session, sends the
brief, moves the TUI onto that session, and records the arrival (`accepted`
when the brief's user turn appears), so its receipt confirms like Claude's and
Codex's. If its server never answers, it is typed as below.

Copilot, and a receiving Hook too old to take the brief at launch, get it
typed as before, with a `deliveryId` of `dispatch-<id>` so the receiving Hook
types it at most once. A new agent that has not written a conversation yet
takes it on its starting binding, as the phone's first message does. One held
on a startup screen gets no brief: its receipt is `failed` with a `needs-you`
return naming the pane. An agent that never shows a target is `failed` with the
brief unsent and its pane left open. A typed brief that never shows (the pane
still idle on its starting binding) is typed once more under its own delivery
id, but only after the pane is read again: a conversation, or the agent
working, blocked or waiting, means the first copy landed late, and nothing is
typed twice. After two tries the receipt stays `uncertain` with a `failed`
return, and stays watched, so a brief that lands later still brings the
worker's own return. A lost acknowledgement leaves an uncertain receipt and is
never automatically retried. Receipts survive restart; interrupted placement
states are reported as uncertain. Only one placement (choosing a computer and
launching) runs at a time per service; confirming the brief runs outside it,
and a launch still being confirmed counts toward its computer's load for
`anywhere`.

An optional `parent` and `parentTarget` must be supplied together. The Hook
checks the parent against its own computer and live pane. Receipts retain the
remote computer's immutable ID and target. `/v1/subagents` projects those remote
leads and their local children, bounded to depth four and 128 rows, with public
computer identity and navigation descriptors rather than private checkout paths.
The phone uses its own enrolled connection to open a remote session.

Agent work puts running jobs first. Failed jobs remain visible for one hour
with their age and can be dismissed; dismissals persist on the phone. Counts
follow the visible rows. A refused permission reads Permission refused with
its type and pattern and a FAILED badge. Phone visibility does not change the
Hook's 24-hour archive policy. Remote rows retain their computer identity and
open chat, changes and questions through that computer's enrolled connection.

## Hand work to an existing session

```sh
phren hand-off local --session <session-id> --text 'Continue the review'
phren hand-off Desk --session <session-id> --text 'Review the tests'
phren hand-off Desk --session <session-id> --mode now --replace-queued --text 'Stop and report progress'
```

`hand_off` takes exactly one of a complete `target` or a `session` to resolve
from the selected Hook's workspace overview. Omit `computer` for the local
Hook. A remote target must belong to the configured Herdr server. Delivery uses
the ordinary `/v1/prompt` path and returns `ok`, `delivered`, `target` and an
optional matching grant label. It does not launch a new agent. The MCP input
also accepts `project` for project-scoped grant matching.

The default `mode: "queue"` waits for idle unless the harness can queue the
message itself. A working Claude session takes it with Enter. For a busy Codex turn,
the Hook sends ordinary text through `turn/steer` with the active turn ID
or uses Enter on a verified empty terminal composer. While a question is
pending or the Hook cannot verify the composer or active turn ID,
the message stays queued and can still arrive during that turn. An unsent draft, an
unconfirmed earlier send to the busy pane, or a refused steer fails the
new hand-off immediately. Automatic notices and PR reports wait behind a draft or
an unconfirmed send. They also retry when the final pane check is unavailable
or the server explicitly refuses the message as a turn ends. Acknowledging
the turn ID leaves submission pending
until the hook or transcript confirms the message.
For Claude the Hook waits for the paste to register before pressing Enter. With `mode: "now"`, the receiving
Hook interrupts a working turn once, using Escape in Claude and Codex panes.
The receipt shows `state: "interrupted"` while the Hook waits for the idle
prompt. Codex must leave its mid-turn Tab prompt before the Hook submits
with Enter. Check status with the same delivery ID. A confirmed receipt
shows `state: "delivered"` and retains `interrupted: true` and `interruptedAt`.

Immediate messages take priority over ordinary queued work. Add
`replaceQueued: true` to retire earlier messages from the same sender to
this session while they are still queued. The CLI outside an agent pane
identifies the sender by the invoking shell. A standalone MCP client keeps
its identity for the life of its connection. Already typed messages remain.
The sender gets no notice about the messages it replaced.

A Claude session at an empty prompt takes a hand-off at once, also while its
helpers or background commands still run. A dialog on its screen holds it back.

A queued message keeps waiting as long as its session lives, up to 12 hours, and
messages to one session arrive in the order they were sent. After ten minutes the
sender gets one notice that names the session and counts its waiting messages.
Do not send them again.

`delivered: true` requires the harness to acknowledge the prompt, through its
submission hook or its API. While the agent holds the text, the receipt shows `state: "typed"` and
`submitted: false`. Poll with the same delivery ID. Acknowledgement changes
the receipt to `state: "delivered"` and `submitted: true`.
A terminal paste without confirmation leaves
`ok: false`, `delivered: false`, `deliveryUncertain: true`, including when a busy
pane may have queued the text. A Codex `resume --remote` composer can retain the
paste without submitting it. The Hook does not resend that text or press Enter
again for Codex. Inspect the pane before sending another hand-off. If the prompt
route reports `unsubmitted`, hand-off preserves that flag. An older Hook that
returns only `ok` cannot confirm delivery either.

After `phren bridge update`, running MCP servers reload tool schemas and
handlers from their CLI installation and notify clients of the changed tool
list. Servers started before this feature need a one-time restart.

Text in a Claude pane's empty input box is not a message from the owner.
After a turn, Claude Code draws its own guess at the owner's next message
there, dim. A plain-text screen read such as `herdr pane read` shows it like
typed text, and Enter does not send it. The owner's phone messages each have a
delivery record on the receiving Hook, so none needs rescuing from a pane. The
receiving Hook refuses a hand-off whose words match the target pane's current
suggestion with `409 prompt-suggestion`, before typing anything. A message the
owner sends from the phone is never refused this way, even when it repeats the
suggestion.

A freshly dispatched session may appear before Herdr accepts prompts for its
named agent. On the explicit `agent_not_ready` refusal, the receiving Hook
retries every half second for up to 20 seconds. Each retry checks the same
conversation and terminal instance, its status and any input reservations.
A changed target or an input screen stops the retry. Once text may have reached
the pane, a lost reply or missing submission acknowledgement is never retried.

## Standing grants

Grants live in private `<bridge>/conductor.yaml`, outside the synced store.
A grant specifies `scope: global` or `project:<slug>`, one or both actions
`dispatch` and `hand_off`, optional computer names and an optional expiry.
Expired grants do not match. A computer restriction does not cover an
unspecified computer or `anywhere` before a peer has been selected.

`computers` accepts any name a computer answers to: its hooks.yaml name, its
hostname or Bonjour name, a peer's address, or a name machines.yaml registers
for it (see `GET /v1/computers` below). A grant for `Sams-Mac-mini.local`
matches a dispatch to `Mac`, the same computer. Adding a grant stores each name
as the computer's canonical one (the hooks.yaml name, or this computer's short
hostname) and keeps names it cannot resolve as written; `grants list` and
`GET /v1/conductor/grants` show canonical names, and grants already in the file
keep matching under their old spelling.

### Computers

`GET /v1/computers` returns one row per real computer:
`{ id?, name, aliases, profile?, local, linked, reachable? }`, this computer
first, then linked peers, then unlinked, alphabetical inside each group and at
most 64 rows. `name` is what `dispatch`, `hand_off` and grants accept. A
machines.yaml name joins a computer when its first label matches any name that
computer has, or when it shares a profile with names already folded into
exactly that one computer; a profile two computers claim folds nothing. Names
left over become unlinked rows, one per label or shared profile, shortest name
first. `reachable` is whether the peer's Hook answered its health read within
8 seconds; it is absent on unlinked rows. `live_sessions` reports the same
unlinked rows as `notLinked`.

The names a peer's own Hook reports about itself only label its row. A
reported name, or its first label, that another computer already answers to is
dropped, and grants match only names the owner wrote: this computer's own
names, hooks.yaml names and addresses, and machines.yaml. A name that two rows
answer to resolves to no computer.

```sh
phren conductor grants list
phren conductor grants add --scope project:demo --actions dispatch,hand_off --computers Desk
phren conductor grants remove --scope project:demo
phren conductor grants add --scope project:demo --actions dispatch --max-permission-mode full-access
```

A grant also caps the permission mode an agent may start a dispatched worker
in (`maxPermissionMode`: `supervised`, `auto-edits`, `auto` or `full-access`).
Without a grant, or with one that names no ceiling, an agent may ask for up to
`auto`; `full-access` needs a grant that names it. A call above the ceiling
fails with 403 before any receipt is saved. The owner, dispatching from the
phone or the CLI without a pane, is never capped. A grant that differs only in
its ceiling is the same grant: remove it and add it again to change the ceiling.

The phone exposes grants from conductor chat options. A conductor permission
card can approve once, allow for its project or allow everywhere. The latter
two save a grant and approve the pending call. Matching grants auto-approve
conductor permission callbacks; they do not enroll peers or grant general shell
access. Dispatch receipts and hand-off responses name the matching grant.

Hook routes are `GET`, `POST` and `DELETE /v1/conductor/grants`. Add sends the
grant object. Delete accepts an index or a scope; the phone includes the
expected grant with the index so a changed list returns 409 instead of removing
the wrong row. Mutations are serialized and locked across local processes.

Failed saves keep the grant editor open. Chat permissions use the provider's
asking sentence and ordered radio options, with action arguments folded under
Action details and terminal access in the header. Conductor grant choices use
the same phren controls as other permissions.

## Release authority

The owner's release authority policy (`<bridge>/authority.yaml`) says per
project which release actions (`merge`, `publish`, `deploy`, `app-store`,
`github-admin`) a conductor may send a worker to do on its own and which are
ask-first. Read it with the `authority` tool or `phren authority show
<project>`, quote its `line` in the brief, and declare the actions in
dispatch's `releaseActions`. An ask-first action is refused with 403 until the
owner confirms it; ask them. An ask-first project also lowers the permission
mode an agent may start its workers in. Only the owner changes the policy.

The policy only restricts. Lifting a worker's own permission checks, such as
Claude Code's auto mode refusing a merge or an App Store upload, is only
possible through the owner's own Claude Code settings (or Codex's and
OpenCode's own config); phren never installs permission rules for a worker.
See [authority.md](authority.md).

## Returns

```sh
phren dispatch returns
phren dispatch returns --watch
phren dispatch returns --watch --json
phren dispatch returns --watch --consume
```

After placement the dispatching Hook follows each worker and records what
comes back. `dispatch_returns` (MCP) and `phren dispatch returns` list the
unread returns, oldest first, and mark them read. For a conductor in a plain
terminal, `--watch` keeps printing them as they land, one line each (local
time, label, computer, state, and the last 120 characters of the final reply,
the question asked, or why it failed or is blocked), until Ctrl-C; with
`--json` each return is one JSON object per line, the same object
`phren dispatch returns` lists. The watch reads the Hook's collected returns
every 5 seconds without marking them read. Large `?peek=1` replies include a
`next` offset. The watch and `dispatch wait` follow it with `&offset=<next>`
to keep each response within 1 MiB. The conductor on the same Hook can
still collect those returns. The watch prints each return once and prints
again when the worker returns anew. One the
agent takes within those 5 seconds, before the watch read it, is not printed. With
`--consume` the watch takes them as it prints, for a terminal that is the
conductor itself. Peers are polled by the
Hook alone, as always. A Hook that doesn't answer is said once on stderr; the
first Ctrl-C ends the watch after the read in flight, a second at once (exit
code 130). A return is one of:

- `done`: the worker finished its turn. `reply` is its final reply, from the
  harness's Stop hook or its transcript, capped at 4000 bytes (`truncated`
  when cut). `background` counts background tasks it left running (see below);
  a pane with one still running is not closed.
- `needs-you`: the worker finished by asking the owner something, or stopped
  mid-task. `question` is the question line, or why the turn is not done: its
  closing paragraph announced a step it never ran ("Let me install
  dependencies.", "I'll resolve it on the follow-up branch."), or it left
  tracked uncommitted files and reported or named no PR. A reply that hands
  over to the owner ("I'll wait for your review", "I'll leave the merge to
  you") is done. Uncommitted files are counted only in a checkout no other
  pane works in. A turn whose checkout git could not read in time is returned
  `done` but its pane is not closed, and one turn is returned once even when a
  later poll reads it differently or saw the worker working in between. A
  question is returned `needs-you` at once, with `background` set while a task
  still runs. A reply longer than the 4000-byte cap is
  read by its whole text, or by the last 1000 bytes the turn record keeps of
  it (`stop.closing`), so its closing line still counts.
- `waiting`: the worker's turn ended waiting on something with nothing left
  running ("Now waiting on CI.", "I'll push once it passes."). `waitingOn` is
  `ci`, `background`, `queue` or `other`, and `waitingFor` is the sentence. It
  is not an owner action: it never becomes an owner inbox item or a "needs
  you" notice, and its pane is not closed. A question for the owner in the
  same reply makes the return `needs-you` instead. When CI passes, a parked
  worker still needs a new prompt, such as a `hand_off`, to continue.
- `failed`: the harness ended the turn on an error instead of a reply, such
  as Codex's usage limit, or the owner interrupted the turn in the worker's
  terminal. `error` is the message.
- `blocked`: the worker waits on terminal input, such as a permission prompt.
- `gone`: its pane closed or another conversation took the pane over.

Each row, and each receipt `GET /v1/dispatch` lists, also carries a `phase`
for a badge. `working` covers active or stalled work. `waiting` covers parked
returns and ended turns with live background tasks (`worker.waitingOn: "background"`).
`needs-owner` covers needs-you, blocked, failed and gone. `done` marks completion.

Each row names the dispatch ID, computer, project, label and the worker's
`target`, so an answer or follow-up goes back with `hand_off`. A worker that
takes more work and finishes again produces a new return. The receipt keeps
the worker's last observed state in `worker` and the latest return in
`returned`, so `phren dispatch status` shows them too, and a finished lead
reads as completed in `/v1/subagents`. `phren dispatch status` lists the 100
receipts with the newest activity, fewer when they exceed 256 KB; `total` and
`truncated` say whether the ledger holds more.

The dispatch `label` is also the worker's session name: the receiving Hook
keeps it in `<bridge>/briefs/<id>/label` and shows it as the session's title
in place of the harness's own, which for a brief launch is only "Read and
follow the brief...". A session with background work still running is listed
as `working` with `backgroundTasks`, in `live_sessions` and on the phone.
The phone overview reads branch, model, current step and child activity in
separate bounded queues. A slow Git or model read cannot hide running agents.
The overview still answers within its five-second enrichment budget; a child
tree that finishes later is reused by the next read.

How it works: the receiving computer's Hook answers
`POST /v1/dispatch/workers` from what the worker's harness reported about its
own turns. Claude, Codex, Copilot and phren-agent send SessionStart,
UserPromptSubmit and Stop to the Hook, which keeps one small record per pane
(`turns/<server>/<pane>.json` beside the pane bindings): when the last prompt
was submitted, when the turn stopped, the Stop's final message and, from
Claude Code, how many background tasks (shells, subagents, monitors) were
still in flight. phren's OpenCode plugin stamps the same turn start and end
into its per-process status file. From that record:

- a submitted prompt with no Stop after it is `working`, however long the
  pane looks idle. If the pane is idle and the transcript shows the owner
  interrupted the turn (no Stop comes then), the return is `failed`; if the
  transcript shows a finished turn whose Stop never reached the Hook, it is
  `done`.
- a Stop after the prompt is `done` (or `needs-you`, or `failed` when the
  transcript shows the turn ended on an error). When background tasks were
  still in flight the worker stays `working`: the harness wakes it with a new
  prompt when a task ends, and that turn's Stop decides. A task whose
  task-notification the transcript records after the Stop no longer counts,
  even when no new turn follows (a notification can wait in an idle session's
  queue), and the worker is `done` once none is left. A worker still
  waiting on background work two hours after its Stop (a dev server it left
  running) counts as `done`, with `background` set. The tasks waited on are
  shells and monitors the turn started, and any started earlier that the
  agent looked at again since the last prompt (read its output, named its
  id): a dispatcher's message arriving mid-run does not turn a run the agent
  looks at again into a leftover, and a return or hand-off notice the Hook
  types never does. A worker whose reply says it waits on a task ("Now waiting on the
  MacBook rerun.") stays `working` while any non-stream task still runs. The wait is measured from
  the latest Stop and every task that finishes wakes the worker with a new
  Stop, so it only runs out when no task has finished for two hours. The
  dispatching Hook remembers the most background tasks it saw the worker
  waiting on and, when the worker returns with none still running, sets
  `waited` and the notice reads "done (after 7 background tasks finished)". Older Claude Code builds
  leave the count out of Stop; the Hook then counts background tasks the
  transcript started and did not end.
- automatic input after the Stop, such as a finished task's notification,
  starts a turn of its own: the worker is `working` until that turn's Stop, and
  its reply is the one returned. If that Stop never comes, an idle pane's
  transcript decides 30 seconds after it shows the turn finished; an idle pane
  that shows none for two hours returns its earlier reply.
- a conversation with no prompt yet has not taken its brief and stays
  `working`.

Only a record from the dispatched conversation, in the terminal still in the
pane, counts; when the worker's hooks named a `PHREN_DISPATCH_ID`, it must be
this receipt's. With no record (hooks not installed, an older Hook or plugin),
the Hook falls back to the Herdr snapshot it already shares with the phone
and the transcript readers: idle with a finished turn is `done` (or `working` while that turn left background
tasks running, a wait bounded at two hours as well: the dispatching Hook counts it from when it first saw the
worker waiting, and then returns `done` with `background` set), and idle
after being seen working is `done`. There is no time-based guess: a worker
never seen working with no finished turn stays `working` until the receipt's
watch ends.

The dispatching Hook asks each enrolled computer about all of its open
dispatches in one request, at most every 15 seconds, and follows a dispatch
until nothing has changed on it for 7 days, however long ago it started, so a
worker that takes hand-offs for days keeps reporting. A gone worker is asked
about again every five minutes: when its pane is back with the same
conversation (its terminal restarted), it is followed as before. A computer that does not answer
records nothing; silence is never a transition. When a turn parks, the worker
Hook sends both `waiting` and the legacy `unfinished` reason. A 0.3.96
conductor records `needs-you`, and a 0.3.97 conductor interprets either field
as `waiting`. The receiving computer needs the conductor module, as it already
does for placement.

When `dispatch` is called by an agent running in a Herdr pane, the receipt
keeps that pane as `origin`. While that agent is idle, the Hook types one line
into it through the ordinary hand-off path, for example:

```text
Return: Devbox parser checks done, tests passed. Pane w1:p2 (dispatch <id>). Call dispatch_returns.
```

Use `--no-notify` or MCP `notify: false` to silence notices for one dispatch.
Its return stays available. An agent reading returns sees its own and unowned
dispatches, leaving other leads’ notices pending. A read outside a pane sees all.

Several waiting returns share one line. The Hook never types into a working
or blocked agent, nor into a pane now running another terminal, and sends at
most one notice per pane every two minutes. A return recorded while the
dispatching agent was working is tried on every activity tick (5 seconds), so
the notice lands as soon as the agent stops rather than on the next poll. A
notice that was not delivered is tried again after the two-minute wait. Every
attempt carries the same `deliveryId`, so a first attempt that did reach the
pane is not typed twice. Returns stay unread until `dispatch_returns`
takes them, so a missed notice loses nothing.

Remote ancestry and phone navigation are wired independently through receipts
and `/v1/subagents`. There is no headless dispatch fallback: placement
requires Herdr on the receiving computer.

See [API reference](api-reference.md#cross-computer-dispatch) for fields and
[Fan-out workers](fanout.md) for the separate local worker manifest protocol.

## Worker approvals

A dispatched worker that hits a permission prompt is no longer stuck until
someone opens its computer. While a dispatching Hook follows a worker, each
poll keeps that pane's permission requests held on the worker's Hook for
about 45 seconds, and the Hook forwards what the worker waits on in its
`POST /v1/dispatch/workers` answer as `approval`: the tool, a short request
line and whether it is a terminal dialog (a trust prompt or a numbered choice
the pane draws itself). The request's full text is not sent.

The Hook tracks the worker as blocked. In `dispatch_returns` a live request
appears as `needs-you` with `questions` (titles and options) and `approval.actionId`.
For Codex input questions pass an ordered array of labels or text as
`decision` to `dispatch_approve`. The worker's Hook replies to the pending
app-server request even before a terminal attaches. A question seen only in
the rollout has no answerable action until the RPC is available.

For a permission request, `dispatch_approve` (MCP, `POST /v1/dispatch/approve`) answers it
with `approve` or `deny`; the answer goes to the worker's Hook through its
`/v1/approvals/answer`, which types the pane's own keys for a terminal dialog.
Your [standing grants](#standing-grants) already answer the `dispatch` and
`hand_off` requests they cover, on the dispatching computer, before any return
is recorded. When this Hook has a paired phone, it also pushes the request
there (unless the worker's Hook already pushed it), and the notification's
answer takes the same path.

Only the dispatching agent (or the owner's phone) can answer, and the call must
name the approval's `actionId`, so one that changed since you read it is
refused. The worker cannot approve itself: a `dispatch_approve` from its own
pane, or from any pane other than the dispatch's origin, fails with 403. A
worker dispatched from the phone or the CLI records no origin pane, so no
agent can answer for it; only the owner, calling without a pane, can. The pane
is the one the caller names, so this keeps agents apart on a trusted computer;
it is not a boundary against code that can already reach the Hook's socket.

A terminal dialog is answered only if the pane's screen, read just before the
keys are typed, still shows the same question and command that was forwarded.

A request that ends in the worker's terminal (answered there, or its hold ran
out) clears `approval`; answering one that is gone returns 409.


With `capabilities.moveToComputer: true`, the owner can continue an ordinary
chat on another verified computer. `GET /v1/sessions/move/computers?project=<name>`
returns `{computers, localClaudeLogins}`. Each computer has `name`, `self`,
`online`, `hasCheckout`, and `harnesses` (`source`, `usable`, optional `accounts`
with `id`, `label`, `email?`, `plan?`, `fiveHourLeft?`, `weekLeft?`,
`fiveHourResetsAt?`, `weekResetsAt?`, `usable`, and `current`). Every Claude
login is included, including unusable logins and logins on this computer.
Pass `session=<current-session-id>` (and `server` when needed) to mark its
account `current: true`; other accounts have `current: false`. Percentages are
remaining usage from the hand-off overview's Claude usage. Offline peers stay
in the list, disabled; a missing checkout also disables a destination.

`POST /v1/sessions/move` accepts `to.computer`, an exact verified hooks.yaml
peer name. Omitted or self uses the local move. A peer forces `mode: "new-chat"`:
the source writes its hand-off and the peer starts in its own registered
checkout of the project, over the existing pinned SSH launch path. The full
hand-off is sent inline, with credential values redacted;
login credentials, environment and checkout files are never copied. The new
conversation must confirm its first brief and be running before `state: "moved"`.
The old chat stays open, including on failure. The record has `to.computer`,
`placement: "peer"` and `handedOffTo: {computer,target}`. Unknown peers return
404; offline peers, missing checkouts and unusable harnesses/accounts return
409 before the hand-off request. Peer calls have bounded timeouts.

Cross-harness moves on this computer and peers save history before the source
exits. `continuation: "saved-history"` skips asking the source immediately;
`"agent-summary"` requests an optional summary while healthy. Omitted or
`"handoff"` automatically uses saved history when the Hook's account-limit
state or the transcript reports exhaustion. Any summary failure or timeout,
including an ended source session, uses the saved-history fallback.
The full route contract is in [Session moves](phren-hook.md#session-moves).
The destination receives a durable `conversation.md` beside its brief even
when a healthy source writes a summary, plus instructions to read further
history as needed and inspect its checkout. Native Claude account `resume`
is unchanged.

A source agent whose Claude account is out of usage cannot write a hand-off.
When the source transcript ends on Claude's usage-limit reply, or the request
says `continuation: "summary-by-target"`, the Hook skips the hand-off request.
Instead it sends the peer the newest turns of the conversation, along with the
branch, HEAD and changes it saw. Up to 8000 characters of the original dispatch
brief are kept first. Each long turn is cut to its end, and the excerpt is
measured after redaction so the whole brief fits in 32768 characters.

The new agent on the peer is told why the previous agent wrote no hand-off: it
ran out of usage, or the owner asked. It writes its own short hand-off from
the excerpt, checks the checkout and continues. The record has
`continuation: "summary-by-target"` and a `handoff` with `source: "fallback"`
and that reason.

The whole conversation is copied too, since the brief only has room for its
newest turns. The source reads the whole transcript, or its last 64 MiB with a
note that earlier messages are missing. It saves every prompt and reply, oldest
first, redacted like any other peer hand-off and with its checkout path
replaced, as `<bridge>/move-intents/<move-id>.conversation.md`. That file is
written once per move. At most 2,000,000 characters are kept, the newest
messages first, with a note saying how many were left out. The file is
removed once the move has moved or failed, by then the destination has read
it, and after seven days in any case (`docs/footprint.md`).

For a summary-by-target brief to a harness launched with a brief file (Claude
or Codex), the destination's launch pulls the copy through
`GET /v1/sessions/move/intent?id=<move-id>&conversation=<offset>`. That route
admits only the move's verified destination, as the intent does (its enrollment
is checked again at most once a minute while it pages), and answers
`{conversation: {text, offset, next, total, sha256}}` one page at a time, each
under 1 MiB of JSON. The destination checks the length and hash, redacts the
text again, and writes it as `conversation.md` in the new agent's brief folder,
which Claude may read (`--add-dir`). The brief gets one more line saying where
it is; the source leaves 400 characters free for that line.

The prompts and replies are not withheld, only redacted. When either Hook
predates the copy, or the copy doesn't arrive whole, the launch goes ahead with
the excerpt alone. `capabilities.moveSummaryByTarget` says a Hook accepts the
explicit `continuation`, which older Hooks answer with 400, and
`capabilities.moveConversationCopy` says it sends and takes the copy. An
explicit request whose transcript cannot be read fails the
move rather than launch an agent with nothing to go on. `summary-by-target` on
a move within this computer is refused (409); switch accounts there with
`continuation: "resume"`.

Listing destinations and starting a cross-computer move require the owner.
Scoped gitboy keys, MCP agents (including dispatched workers), and peer-originated
requests cannot start one. `GET /v1/sessions/move/availability?project=<name>`
is a local-only facts probe for the owner and verified peers; it never fans out
or launches a chat. A dispatched worker moved by its owner re-points its receipt
to the destination computer so future returns and approvals follow it.

Peer hand-offs omit process command lines (only a child-process count is
included). Control characters are normalized, then the whole outbound prompt
(including fallback conversation text) is structurally redacted: password,
passwd, pwd, token, secret, api-key/api_key, auth and bearer values in flags,
assignments and mappings, Authorization/Bearer headers, and URL userinfo become
`[redacted]`. Recognizable credential values are redacted in place; a long path or other
base64-looking text does not refuse the move. Redaction applies to prose fields,
never opaque protocol tokens, capabilities or other structural metadata. Copilot is unavailable for cross-computer
moves because it has no launch-brief arrival signal: its peer listing has
`usable: false` and a `reason`; local Copilot moves still work.

An omitted Claude account selects any usable login with room, preferring the
most five-hour headroom and then weekly room, as the launcher does. The Hook
pins that choice in `to.account`, records `accountChoice`, and advertises the
listing's `selectedAccount`, so the receiving launcher uses the reported login.
With [account pools and roles](accounts.md#account-pools-and-roles) set, the
choice skips logins the project's or that computer's `allowedPools` rule out
(each listed login carries `poolRefused` with the reason), `off` logins and
Console logins with no role, and takes a `last-resort` login only when no other
has room. A named login with `poolRefused` is refused.

Moved-worker observations carry `computerFingerprint`, derived from the
verified SSH host key and enrolled SSH username, and `computerId`, advertised by
the destination Hook's local availability endpoint. A destination matching the
dispatching Hook's own stable ID is routed locally, so A→B→A moves preserve
returns and approvals without listing self as a peer. The dispatching Hook
resolves it against its own pinned peer directory and records its own destination name. It never treats another
Hook's alias as a local address. An absent or ambiguous identity retains the
previous receipt routing and reports an error; it cannot send returns or
approvals to a different computer that happens to share the alias.

With `moveConductorToComputer: true`, a conductor can move with its role.
The original Hook A keeps its receipts, pending approvals, standing grants and
serialization. B prepares an inactive successor; only after its exact conversation
is confirmed running does A compare the captured role generation and atomically
commit ownership to B's pinned SSH account, Hook ID and target. A fences the old
chat, forwards late returns and proxies the successor's dispatch, hand-off,
approval and grant operations. Approval action IDs are preserved, and return
notices use the durable hand-off queue's stable delivery IDs. During preparation,
returns remain pending on A instead of being acknowledged to the old chat after
its hand-off was written. B fails closed
with a clear error while A is unreachable. A stays required for coordination.

Prepare, commit and status are persisted by move ID on both Hooks under
`conductor-role.json` and `conductor-moves/`. A pending move blocks new conductor
dispatches/hand-offs and role make/start/stop; it also refuses to begin while an
existing conductor operation is in flight or a worker computer is unreachable.
Before commit the original chat keeps authority. Failures before commit abort
preparation and tell the successor it is not the conductor. An uncertain commit
is reconciled from A's durable generation, never rolled back. Restarts reuse the
same move and launch IDs. Private source recovery data is withheld from peer
status replies. Local conductor moves retain their existing CAS and
receipt re-pointing behavior.

For a projectless conductor, pass `conductor=1` to destination discovery
(`project` may be omitted); its
successor starts in B's own Phren store. No checkout or credentials are copied.
The peer protocol uses `POST /v1/conductor/move/prepare`, `/commit`, `/operate`,
`/ack` (return acknowledgement), and `/notice`, with `GET /v1/conductor/move/status`, `/launch`, `/operation`,
and `/notification`. Local agents use `POST /v1/conductor/call`; peer-originated
calls to that local route are refused. A peer's claimed alias and generation
are insufficient authorization: each write fetches the canonical prepared
intent back over the receiver's own pinned SSH account and verifies the Hook ID.
Generic peer dispatch, approval, return-read and grant-write requests are
refused; only the authenticated conductor routes accept those operations. Unacknowledged operations
keep their persisted operation ID across restarts for mutations; a lost peer reply
cannot dispatch a second worker. Read operations (returns, grants-list and hand-off
status) use fresh operation IDs after an uncertain attempt. Returns stay unread
on A until B durably receives the result and acknowledges its exact version; a
failed read never consumes them. Confirmed refusals allow a new intent, while
uncertain mutations fail closed.
Credential-bearing text is withheld from peer operation replies. The owner can end delegation with conductor stop on A; B
reconciles that revocation and neither previous chat regains the role.

Owner-only actions use the existing owner request envelope: owner phone,
desktop and CLI calls carry no agent or peer origin. Scoped gateways rebuild
the envelope and stamp peer requests, so peers cannot impersonate that owner
path. Existing session move listings keep their normal behavior. Peer move-status
reads require the recorded source/destination identity. Peer availability omits
account emails and plans; owner discovery includes them.

Newly enrolled computer keys use `dispatch-scoped peer:<name>` instead of
`dispatch-scoped peer`; the restrictions, public key and comment are unchanged.
Install never rewrites existing computer keys. An unknown named enrollment
retains legacy peer behavior on existing routes. The new continuation launch
and conductor succession routes require a known verified reverse enrollment;
explicitly re-enroll a legacy key to use them. Conductor operations and status
check the recorded counterpart's host-key/SSH-account identity and pinned Hook ID.

A forwarded dispatch or hand-off without `computer` means the successor's
computer B. Named destinations are translated to pinned identities and resolved
through A's verified directory, so local aliases need not match. Unknown
identities are refused. `anywhere` explicitly uses the original Hook A's
directory and placement policy. All receipt workers, including legacy receipts,
must resolve to the same host-key/SSH-account and Hook identity in B's directory.
Automatic account failover obeys the move fence and, after commit, verifies the
successor generation before dispatch. Hand-off completion notices follow the
successor with stable delivery IDs. Returning a worker home requires its exact
move's local arrival and a matching live pane; a peer's claimed home ID alone
cannot change routing. Existing brief IDs cannot be overwritten.

Clients list Claude accounts first across self and linked computers, with email
(or label), plan, computer, both usage windows and reset times. The current login
is marked and disabled; same-computer choices use `to.account`, peer choices use
`to.computer` plus `to.account`. Other harnesses follow in a secondary section;
model and effort controls are secondary. Offline computers and missing checkouts
stay visible with their reason. Without the conductor capability, peer conductor
rows say “Update <computer>'s Hook to move the conductor”.

`claudeAccountAdd: true` enables owner-only `POST /v1/accounts/claude/add`
with `{slug}` (`^[a-z0-9][a-z0-9-]{0,31}$`, lowercase, not existing). It opens a new pane
running `phren bridge accounts add -- <slug>` and returns `{target, terminalOnly:true}`.
The target has server/workspace/tab/pane/source, with no invented conversation ID.
Open that pane's terminal view so the owner can complete the interactive Claude
login. Phren never types or forwards credentials. The single-login hint can also
offer this action.

Peer launches use `POST /v1/sessions/move/launch` with a stable brief/move ID and
the expected destination `computerId`; `GET` on the same route reads its placement.
The receiver persists an uncertain intent before creation and replays the saved
target on retry. After the pass over the moves removes a settled move's intent, a
duplicate launch `POST` can get 404; the placement `GET` still returns the saved
result. A peer launch first pulls the canonical, owner-admitted source
intent from `GET /v1/sessions/move/intent?id=<move-id>` over the receiver's own
verified reverse enrollment; knowing an id cannot authorize an arbitrary launch.
That intent route admits only the move's recorded destination. A never-received
launch reports `not-placed` only after that same source-intent verification.
An interrupted creation is reconciled through that brief's
arrival, never by creating a second pane. After ten minutes, a successful terminal
inspection that confirms the unique creation label and recorded pane are both
absent reports `not-placed`; A then fails the uncommitted move and releases the
original conductor. Transient recovery errors use persisted exponential backoff, starting at five
seconds and capped at ten minutes. Refusals (4xx) fail with their reason; recovery
gives up after the ten-minute absence window. A committed conductor generation
is never rolled back, even when the move record fails. Legacy intents
without enough placement metadata require the owner to abort before commit. The owner may
`POST /v1/sessions/move/abort` with `{id}` before commit. A committed or uncertain
ownership switch is reconciled instead of rolled back. Continuations also record whether
the chat is a dispatched worker, so an ordinary continued chat remains movable
without requiring a dispatcher. The source persists an `uncertain`
placement immediately and reconciles it across Hook restarts using the same ID.

A dispatched worker's cross-computer move first requires its original dispatcher's
`workerRelocation: 1` capability from its original dispatcher, checked with
`GET /v1/dispatch/relocation?id=<dispatch-or-move-id>&session=<session>`.
A compatible dispatcher may not yet have observed the preceding relocation.
The receiving launch preserves the original receipt ID as `workerDispatch`, so
`knownDispatch: true` proves the dispatcher recognizes that receipt even while
the new session is still unknown. An unrelated Hook advertising the capability
cannot authorize relocation. This allows an immediate move home before the
next poll. Without compatibility, the move refuses with “Update the dispatching computer's Phren Hook
first”. Destination routing verifies host key, SSH username and the destination
Hook's ID over the dispatcher's own pinned connection. Polls, approvals and
cleanup re-verify that tuple after relocation; changing an enrollment retains
the old receipt and pending approval instead of sending it to a replacement Hook.
Without `moveToComputer`, existing clients and local moves are unchanged.

## Move a session to another agent

`move_session` (or `phren move <session-or-pane> --to <harness>`, for example
`phren move wC9:p1 --to codex --model gpt-6.1-sol`; `--computer <name>` for another computer)
hands a live session to another harness on the same computer: Claude under
another signed-in account, Codex, OpenCode or Copilot, with an optional model
and effort. The Hook:

1. Checks the target harness and account are signed in and usable there, and
   refuses a pane already moving or a move to the same place.
2. Asks the agent, through the same queue `hand_off` uses, to reply with a
   hand-off between two marker lines: goal, done, current state, decisions,
   next steps, open questions and key files. A reply never waits on a
   permission prompt, which writing a file outside the checkout would in a
   supervised session. The Hook reads the reply from the transcript.
3. If no hand-off arrives within four minutes (`handoffTimeoutMs` on the route),
   builds one from the last messages of the transcript and the original
   dispatch brief, the same way an account failover continuation does.
4. Appends what it saw itself: the branch, HEAD, every uncommitted change, and
   the processes the agent had running. Nothing is committed, stashed or reset.
5. Writes the hand-off to `<bridge>/briefs/<move-id>/handoff.md`, whole.
6. Types the agent's own exit command (`/exit`, or `/quit` for Codex). An agent
   still there after 20 seconds gets two Ctrl-C; one still there after that is
   sent SIGTERM, then SIGKILL. The pane's shell is never signalled.
7. Starts the target in the same pane and folder. Its first prompt is the
   hand-off and "continue from here"; a hand-off over 32768 characters is read
   from its file instead. Herdr gives a pane its variables only when it is
   created, so a Claude account the pane's shell does not already carry starts
   in a new tab of the same workspace and the old pane is closed. tmux always
   uses the same pane.

### Switch a Claude conversation to another account (no hand-off)

With `capabilities.moveResume: true`, `POST /v1/sessions/move` takes
`continuation: "resume"` (`move_session` `resume: true`, `phren move <pane>
--to claude --account <id> --resume`). It needs a Claude session on this
computer, a Claude target with another account, and `mode: "replace"`. Nothing
is asked of the old agent, so an account at 100% of its usage can still switch:

1. The Hook types `/exit` (then Ctrl-C and signals, as above) and waits for the
   agent to leave the pane.
2. It copies the conversation's transcript, now final, from its Claude home to
   the same `projects/<folder key>/<session>.jsonl` path under the target
   account's home (`~/.claude-<slug>`, or `~/.claude` for `default`), with the
   session's folder (subagent transcripts, tool results) when there is one. An
   older copy there is replaced.
3. It starts `claude --resume <session>` under that account's
   `CLAUDE_CONFIG_DIR`: in the same pane on tmux, in a new tab of the same
   workspace on Herdr (whose panes get variables only when created), closing
   the old pane.

The record has `continuation: "resume"` and no `handoff`; the conversation
keeps its session id. If the copy or the launch fails after the old agent
exited, the error names the `claude --resume` command to run by hand. The
conductor is refused for now (409): its role transfer waits on a hand-off
brief, so it switches accounts through a new-chat move.

The conductor can move too, including an account switch from the phone. With
`capabilities.moveConductor: true` in `/v1/health`, every conductor move uses
`mode: "new-chat"`, even when the request asks for replacement. The record
includes `modeForced: "conductor"`. The old chat stays running and open on both
success and failure. On success it shows the same hand-off link as other new-chat
moves. Only the owner, through the phone/desktop gateway or their local CLI,
may move the conductor. Agent `move_session` calls, peer Hook requests and
scoped keys receive 403 "Only the owner can move the conductor."
Computer keys use the peer scope of `dispatch-scoped`; installing or updating
the Hook migrates existing `phren-computer` key lines while preserving owner
device keys. Conductor start, make and stop use the same owner request check.
Copilot cannot be a conductor.

The launch prompt says: "You will become the conductor when the Hook confirms
the hand-over; until then don't dispatch or answer workers." The new pane must
be idle or working, have a linked conversation without `linkPending`, and have
its first brief confirmed by UserPromptSubmit for this move’s brief and target.
A startup dialog, link timeout or missing brief acknowledgement fails the move
and leaves the old conductor in charge. The Hook waits up to 30 seconds for the
brief acknowledgement after linking. It sends a confirmation prompt only after
the role commits. On failure, it sends: "The conductor hand-over failed; you
are not the conductor. The previous conductor keeps coordinating." The move’s
`notice` reports delivery or why it could not be confirmed.

At landing, the Hook compares the role with the exact record captured when the
move started, inside the role writer’s serialized queue. A stop, reassignment,
session change or competing hand-over refuses the move with
"The conductor changed during the move; nothing was transferred." The current
role is left untouched. Before committing the role, the Hook re-points open
dispatch receipt origins under the receipt writer’s lock, including the new
harness and terminal identity. Existing workers’ returns and approval requests
then reach the new conductor; unread returns announced to the old chat are
announced again. Closed and unrelated receipts keep their origins. An in-flight
dispatch already recorded as placing must settle before its conductor can move.
The same lock covers receipt readers, so they see the routing before or after
the entire hand-over. Only dispatch operations already in flight when hand-over
completes inherit an origin alias; this includes ones still awaiting capacity
or origin resolution. The alias is applied under the receipt lock and expires
when that operation finishes. New dispatches from the retained old chat keep
their own origin. Every conductor record change removes aliases pointing away
from the newly selected conductor, so stopping B and making A conductor again
after A → B cannot send A’s new workers’ returns or approvals to B. Aliases live
only in memory; a Hook restart has no in-flight dispatch operations to resume.
Legacy `dispatch-origin-handovers.json` files are ignored.

An ordinary move also rechecks its source immediately before exit actions,
replacement, pane closure and the role step. If the owner promoted that pane
during the hand-off, the move aborts without touching the conductor:
"The pane became the conductor during the move; nothing was changed."
Only a move started by the owner as a conductor move can transfer that role.

A launch, receipt update or role-write failure records `state: "failed"` and a
clear `error`; receipt updates are rolled back and the old conductor keeps
running with its role. Once the role and routing have committed, a move-status
save failure reports `state: "moved"` with a warning in `notice`, rather than
claiming the old pane still holds the role. If the status file remains
unwritable, the running Hook retains that moved-with-warning status in memory.

Each move is recorded in `<bridge>/moves/<id>.json`: `state` (`handing-off`,
`exiting`, `launching`, `linking`, `moved`, `failed`), `from`, `to`, `handoff` (`path`,
`source` `agent` or `fallback`, `reason`), `exit` (`clean`, `interrupted`,
`killed`), `placement` (`same-pane`, `adjacent-pane`), the new `target`,
`movedAt` and `error`. A failure after the old agent exited says so and names
the hand-off file, so the owner can start the new agent by hand. With
`mode: "new-chat"`, first-prompt delivery failure leaves the launched pane open
and the old chat unannotated. A slow new conversation stays `linking` for up to
three minutes; timeout settles as `moved` with `linkPending: true`, a `notice`
and `paneTarget` naming the pane. See the [Hook route contract](phren-hook.md#session-moves).

Before each step that stops the old agent the Hook checks that the pane still
runs the conversation, terminal and process the move was asked about; another
agent there is left running and the move fails. A move on this computer that a
Hook restart cut off settles from what runs then: `moved` when the new agent
arrived, else `failed` with where the hand-off is. Nothing is started again.

A dispatched worker keeps its dispatch. The new agent gets the same
`PHREN_DISPATCH_ID`. While the move runs, the worker reads as working, so the
hand-off turn is never returned as done. Afterwards `/v1/dispatch/workers`
answers for the new agent with `moved`, and the dispatching Hook updates the
receipt: `target`, `harness`, `account`, `model` and `effort` become the new
agent's, and `moves` records each move with `from`, `to`, `at` and the hand-off
path. `dispatch_returns` rows carry `moves`.

## Queued hand-off and stalled workers

`hand_off` uses the receiving Hook's durable queue. A busy worker returns
`{ok:true, queued:true, delivered:false, deliveryId, state:"queued", target}`.
A pane that shows another conversation than the named one refuses the hand-off.
The Hook waits for idle or done in the same conversation and terminal, then
attempts the message once. It does not wait for a working Claude session: Claude
Code keeps text typed during a turn in its own message queue and takes it at its
next step, so the Hook types it there unless it holds an approval or question
for the session or the screen shows a dialog or cannot be read. A slash command,
a `mode: "now"` message and a session move's request still wait for the turn to
end. A queued message waits as long as the session lives, at most 12 hours.

For those that wait, a Claude session whose turn ended while its
background agents still run ("Waiting for N background agents to finish")
counts as done though Herdr reads it working, unless the Hook holds an
approval or question for it or its screen shows a dialog. Two hours after that
turn's Stop, a lead still waiting on background work is held until idle again.
Return notices to a dispatching agent follow the same rule. Keep `deliveryId` on any retry. Query it with
`hand_off(target|session, computer?, deliveryId, status:true)` and no text,
or `phren hand-off local --session <id> --status --delivery-id <id>`.
The sender's chat hears only when a hand-off failed or stayed uncertain, in one
line with the session's name, the message's first line and the reason. A
delivery sends nothing, since a notice starts a turn there.
A message whose text is in the conversation counts as delivered, also when it
went out in one line with another message. When the Hook only could not check
the input box, the state is `uncertain`, not `failed`, and the sender hears it
after three minutes, since a compacting agent takes messages late.

The queue is private to the receiving computer under `<bridge>/hand-offs/`.
It survives service restarts and retains delivery tombstones for 7 days, so a
retried delivery id replays its outcome instead of typing again. Settled
records past that age are pruned, and the directory is capped at 512 records,
oldest settled first; a queued or attempting record is never pruned. The Hook writes
an attempting marker before input. A restart in the acknowledgement gap or
an unconfirmed input yields `state:"uncertain", deliveryUncertain:true` and
is never retried automatically. Only Herdr's `agent_not_ready`, which guarantees
no input was written, is retried at a later idle. A replaced conversation or
terminal produces a retained failed record. An offline worker remains queued.

Working sessions whose visible screen and transcript both stay unchanged for
`PHREN_STALL_MS` (default 300000, zero disables) carry `stalled:true`,
`stalledSince` and `stallFor` in seconds in the overview and `live_sessions`.
Their dispatch produces a `stalled` return with the same fields. When the
transcript identifies an outstanding shell call, `waitingFor` names the
command. The same call produces one notice across clock resets. Progress resets
the flag. Failed reads do not count as inactivity. Awaited background work
(a build, a running child agent) restarts the clock for at most two hours, so
work that never ends does not hide a stall. A stall is a supervision
signal; it does not interrupt the worker or authorize a replacement.
A dispatching Hook on 0.3.100 or later reports a detected unsent Claude draft once as `needs-you` and keeps the text private.
Restarting the worker Hook resets draft deduplication, so the same draft may be reported once more.

## Finish cleanup and PR-ready reports

Dispatches default to `closeOnFinish:true`. Pass `closeOnFinish:false` or CLI
`--keep-open` for a worker you will reuse. Delivery of the done notice or a read
of the done return schedules a close on the sender's Hook. The full return
remains available until read. Run `phren dispatch close <id>` on the sender
to explicitly close a remote worker. Its Hook checks the dispatch's recorded
arrival and current conversation. A Codex worker can request closure for its
current turn with `phren dispatch close-self`, including a keep-open worker. The worker's Hook rechecks the conversation,
terminal and ended turn before closing only that pane. New work, background
work, queued messages and uncertain hand-offs keep it open. If a Codex
hand-off lacks a hook acknowledgment, the Hook checks up to 512 KiB from
the saved input position for a matching, unclaimed user message before
deciding whether delivery is still uncertain. Offline close
requests remain pending across restarts. Intentional pane, tab and workspace
closes are recorded before the terminal action and never produce gone returns.
Auto-close checks that the Claude composer is empty on worker Hooks at 0.3.100 or later. This fresh check is best-effort because typing can occur between the read and the close.

Before ending its turn, a worker calls `dispatch_report(prs)` or
`phren dispatch report --prs '<JSON array>'`. Each entry has `url` (HTTPS),
`repo` (`owner/name`), `branch`, `tests` (summary) and optional `notes`.
At most 16 PRs and 24000 UTF-8 bytes are accepted. The report belongs to that
submitted turn and terminal. If the Hook lost the turn record (a nested
`claude -p` run in the worker's pane replaces it), a worker whose brief arrived
in that pane still reports, and the report belongs to its current turn. It is evidence supplied by the worker, not a
verification by the Hook.

The worker's Hook posts a separate `PR <url>` comment for each reported PR on
the dispatch's issue. A report can supply `issue` (CLI `--issue`) when a launch
has no binding. Each Hook keeps a local ledger that deduplicates issue and PR
pairs across retries and restarts. The report's `issueLinks` says whether
linking succeeded. If the forge does not confirm a comment, check the issue
before posting that link again. Test summaries and notes travel with the
return. The forge closes issues through the PR's closing line.

Configure the default integrator on the dispatching Hook with
`phren conductor integrator --session <id> [--computer <name>]`; show it with
`phren conductor integrator`, or clear with `--clear`. A dispatch can override
it with `integrator:{computer?,target}`. The Hook forwards a done return's `prs`
through the durable hand-off queue, with one stable delivery id. Receipts carry
`integratorDelivery:{deliveryId,state,at,integrator?}`. A saved pending delivery
keeps its original integrator target on retries, even if the default changes.
Queued forwarding is checked until
delivered; uncertain forwarding stays uncertain. A restarted integrator needs
its new target configured. For issue-bound work the brief asks the worker to post one summary comment when finished.

## Owner inbox

The owner inbox is the one list of actions only the owner can take: merges,
releases, logins, tokens, root-only steps and decisions, plus needs-you
returns and blocked prompts. `owner_inbox(operation:"list")` and `phren
owner-inbox list` show it across the linked computers. The owning Hook persists
each item. An item's `inboxComputer` tells clients where to resolve it; its
`computer` can instead name the remote worker. Unreachable inboxes are
reported. `add` takes `title`, optional `project`, an optional stable UUID `id`
to keep on retries, and for an owner action a paste-able `command`, an `issue` reference, a `pr` URL and an optional dedupe `key`. The generated
`paste` clears the item on its owning Hook after the command succeeds and
only if its `updatedAt` still matches. Multiline commands run with `sh -e`.
The same normalized PR or `key` matches an open item. Conflicting identifiers
are rejected. Posting a resolved item again under its id with changed fields
reopens it. A manual item resolves itself when its GitHub or gitboy PR merges
or closes. GitLab merge requests can be saved
as links. A closed unmerged PR needs a fresh read after the item
is edited or reopened. `resolve` takes `id`, optional `computer` (the
`inboxComputer`, omitted for local), `resolution` and `--if-updated-at`.
For remote adds with the new fields and guarded remote resolves, the
destination Hook must support `ownerInboxActions`.

Three rules keep the list short:

- **Only blockers count.** Add `--blocks` (`blocks: true`) when work is stopped
  until the owner acts. Those items count on the phone's badge and send an
  alert. Everything else waits in the list without either. Needs-you returns
  and blocked prompts always count.
- **Quiet items expire.** An open item that doesn't block closes itself after
  14 days with no change, with the resolution `expired: nothing happened in 14
  days`. Posting the same add again keeps it for 14 more days, so a check that
  still fails stays listed. `list --all` shows expired items; adding one again
  under its id reopens it.
- **One item per issue.** An `issue` link identifies an open item the way a PR
  or `key` does, so a second add for the same issue updates the first. A list
  also shows one item for each issue across computers: the newest, with the
  others in its `also`. A title that opens with `name#N` counts as naming that
  issue.

A remote add with `blocks` needs `ownerInboxRules` on the destination Hook.

### Suggest one action

Every item an agent adds carries one sentence of advice and one button, so the
owner can settle it with a tap. The `owner_inbox` tool refuses an add without
them. `phren owner-inbox add` never does, since a script may be sending an alarm:
an item with a title is always added, the parts that are missing or unusable are
named as warnings on stderr, and the phone shows the item as incomplete.

| Action | What the tap does |
| --- | --- |
| `--action reply --reply "<answer>"` | Sends the answer to the session that asked, as the owner's own message. `--session` names another session on the same computer. |
| `--action open --url <address>` | Opens an https page (http only for a computer's own address). |
| `--action run --command "<command>"` | Runs the command in the owner's login shell on the computer that holds the item, in `--folder` or the home folder, for at most ten minutes. |

`--label` is the button, at most 24 characters. Add `--confirm` when the action
costs money, deletes something or cannot be undone: the phone then asks once
more. A command phren cannot read as harmless always asks once more. A pane that
waits for a permission gets its own Allow button.

The tap needs the paired phone's signature, counts once, and only for the action
exactly as the phone showed it: the same text, on the same computer. No agent
and no other computer can send one. If the text changed since, the phone shows
it again. A done action closes the item. If the agent has
moved on, nothing is sent and the item goes. A failed command stays listed with
the end of what it printed.

To give an older item its action, add it again under its `--id`. `list --actions`
shows what the phone gets.

For example, run these commands from a shell.

```sh
phren owner-inbox add "Turn on the new header for everyone?" --recommend "Yes: it ran a week without a report." --action reply --label "Turn it on" --reply "Yes, turn it on for everyone."
phren owner-inbox add "Merge phren#940: owner inbox" --recommend "Merge it: every check passed." --action run --label "Merge" --command "gh pr merge 940 -R alaarab/phren --squash" --issue github.com/alaarab/phren#940 --pr https://github.com/alaarab/phren/pull/940
phren owner-inbox list --all
phren owner-inbox resolve <id> --computer <name> --resolution "Restarted"
```

Reading dispatch returns does not resolve inbox items. Automatic items resolve
when their pane or session disappears or stops waiting, or their question is
answered. This is checked on inbox reads and on the Hook's five-second tick.

A dispatch on this computer is checked live, without SSH. A dispatch on another
computer is not asked about on each tick:

- While the returns loop watches it (7 days from its last change), its item comes from what that
  loop last observed and stored on the receipt, refreshed every 15 seconds. It
  shows while the worker waits on an approval, is blocked, or stopped with a
  question, and goes once the loop sees the worker back at work or gone. If
  that computer can't be reached, the item keeps the last stored state. On
  upgrade, re-observing a turn recorded as `needs-you` with `Stopped waiting: …`
  updates it to `waiting` and resolves its automatic inbox item. The return
  keeps its read status and notice timestamp.
- After that, the inbox asks the computer about all such receipts in one
  request at most once an hour, and waits out a failed request for an hour. An
  item shows only while that answer confirms the wait. An unanswered one is
  hidden, not resolved, so the owner can still read and dismiss it.

A worker reported closed, or gone after the loop stopped watching it, has its
receipt closed so it stops being checked at all. The exception is a return
that is still unread, which stays open so a conductor taking over is handed
it. Manual items remain until the owner resolves them. Repeated observations
update one item per pane, session and question. `live:true` requires a current
source; a dispatch whose worker can't be read is hidden, without being resolved. Resolving does
not approve or answer an agent; a dismissed wait stays dismissed until it ends.
The first read after upgrade retires legacy stale automatic items with
`stale: source gone` and collapses duplicates. History remains available with
`--all`. Inbox writes use a file lock and atomic rename across processes.
The phone UI uses the contract in
[Phren Hook](phren-hook.md#owner-inbox-phone-contract).

## Owner command approval rules (stricter-only slice)

Owner decision, 2026-10-06: rules are opt-in restrictions, with only `always-ask`
and `deny`. No rule can grant execution. Empty, missing or broken policy preserves
existing agent permissions and phone approvals; load errors appear in Settings.
Signed add, individual enable/disable and revoke mutations use
`GET`, `POST` and `DELETE /v1/approval-rules`. Saving never answers a held request.

Only Claude `PermissionRequest` for `Bash` inputs carrying a shell `command` is
covered. Deny wins; always ask follows the ordinary phone/terminal approval flow.
Conductor dispatch/hand-off, MCP and commandless tool calls are not covered;
existing standing-grant answers continue unchanged. The Hook rejects creation of
rules for those tools and the iOS editor offers only Bash shell-command rules.
Native allowlists, auto-run and bypass/full-access modes can skip this callback.
Rules cannot intercept those commands. Codex, Copilot, OpenCode, phren-agent and
terminal dialogs have no rule enforcement. Health advertises version 2, effects
`always-ask`/`deny`, Claude `PermissionRequest`, `tools: ["Bash"]`,
`inputField: "command"`, `conductorTools: false`, `mcpTools: false`,
`preExecution: false`.

Signed envelopes retain base64 raw payload/signature/publicKey and domain
`phren-approval-rules-v1`. Operations are `add` with a complete rule, `set-enabled`
with `id`/boolean `enabled`, or `revoke` with `id`; each has UUID `nonce` and ISO
`at`. Strict schemas, paired restricted phone keys, five-minute timestamps and
nonce replay checks remain. Rule effects are `always-ask`/`deny`; tool, command,
match, scope, projectName and optional until retain their format. Project scope
binds registered worktrees; optional scope fields intersect; expiry is checked
at enforcement time. Disabled/revoked rules have no effect.

A security review found same-user self-enrollment, policy rollback, arbitrary code
behind allowed commands, coverage gaps and erasable audit. Auto-allow is deferred
until a protected OS user enforces rollback-protected policy and durable audit.
Tampering can remove restrictions back to today's behavior, never grant beyond it.
