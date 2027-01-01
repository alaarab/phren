# Fan-out workers

Enable `hook`, then `fanout`. Fresh stores enable memory only.

```sh
phren modules enable hook
phren modules enable fanout
phren fanout run --tier narrow --label parser --worktree /home/sam/work/parser < brief.txt
phren fanout usage
phren fanout list
phren fanout resume JOB < review.txt
phren fanout review JOB --model gpt-5.6-terra
phren fanout archive --dry-run
```

The launcher reads the local Hook's `/v1/usage`, including OpenCode Go. Without
Hook it uses the same account readers directly. Ordered candidates are selected
from `<store>/.config/fanout.yaml`. A printed reason is stored in the manifest.
Usage at or above the threshold is skipped. Recent OpenCode log errors saying
Go usage limit exceeded or Rate limit exceeded exclude that provider for 30
minutes. Unknown usage is reported explicitly and does not invent headroom.

Fan-out serves forge issues: a brief names the issue it serves, asks the worker
to post ONE summary comment on it when done, and its PR says `Closes <repo>#N`.
Pass the forge issue reference in the worker brief. Use the owner Inbox for actions only the owner can take. See [issues](issues.md).

```yaml
threshold: 80
computerCap: 6
providerCap: {codex: 3, claude: 2, opencode-go: 4}
swiftBuildCap: 2
tiers:
  narrow:
    - {provider: opencode, model: opencode-go/mimo-v2-flash}
    - {provider: codex, model: gpt-5.6-terra}
  wide:
    - {provider: codex, model: gpt-6-astra}
    - {provider: claude, model: opus}
  review:
    - {provider: codex, model: gpt-5.6-terra}
    - {provider: claude, model: sonnet}
```

Explicit `--provider` and `--model` choices still respect quotas and caps.
Reservation and concurrency checks share a store lock. Swift briefs check
running xcodebuild processes against a cap of two. All workers run at nice 15.
Codex, OpenCode and Claude own their argv and resume semantics in adapters.
Claude uses `claude -p --output-format stream-json`. OpenCode runs under
`opencode serve` and the launcher drives its session over HTTP (see
[permission asks](#permission-asks-reach-the-phone)). A fresh review uses the
provider's read-only or planning mode. Codex resumes retain their original
sandbox and worktree; a review prompt cannot change that inherited sandbox.

Every 30 seconds, the watchdog checks the last 60 OpenCode tool calls. Two or
fewer distinct inputs produce `looped.txt` and `blocked.json` and stop the worker.
Cancellation sends SIGTERM to the provider's process group on Linux and macOS,
then SIGKILL if it has not closed after five seconds. Cancelled jobs exit with
code 130. Refusals override an otherwise successful exit.
The existing external store scripts remain usable and are not removed.

## Computer budget

Every agent on a computer shares its memory and CPU. Measured on a 31 GB Linux
box: a worker's full vitest run takes 2 to 8 GB and an app stack (API, vite,
headless browser) 0.6 to 1 GB, and 5 to 10 agents at once ran it out of memory
three times in a day. So each computer has its own budget, never synced with
the store:

```yaml
# ~/.config/phren/budget.yaml ($XDG_CONFIG_HOME/phren/budget.yaml)
workers: 4          # phren fanout run workers at once (default: one per 7 GB)
heavySlots: 2       # phren heavy jobs at once (default: one per 12 GB)
minFreeGB: 3        # available memory floor (default: 10% of memory, at least 2)
maxLoadPerCore: 1.5 # one-minute load per core ceiling
```

`PHREN_FANOUT_WORKERS`, `PHREN_HEAVY_SLOTS`, `PHREN_MIN_FREE_GB` and
`PHREN_MAX_LOAD_PER_CORE` override the file. A waiting job reads the file again at
every check, so a change also reaches jobs already in the queue.

`phren fanout run` takes a slot in the computer-wide `workers` pool before it
starts a worker. With every slot busy, or while another worker runs and memory
is under the floor or load over the ceiling, it waits and says so on stderr:

```
phren fanout: queued: all 4 slots busy: parser (pid 4120, 12m), … (worker budget 4 on this computer)
phren fanout: started after waiting 6m (worker budget 4 on this computer)
```

The pool is ordered by priority (`--priority release|normal|low`, release
first), then arrival. `--wait <minutes>` (default 120) bounds the wait; after
it the launcher exits 75 without starting anything. The pressure gate only
holds while another job in the pool runs, so the first worker always starts
(with a warning when the computer is already pressed). The store's
`scripts/run.sh` joins the same pool through `phren heavy --pool workers`.

### Heavy jobs: `phren heavy`

`phren heavy status` marks live holders as `running (idle)` (`idle: true` in JSON) after 20 minutes without output and under 1% average CPU across their process tree. Set `idleMinutes` in budget.yaml to change the window. Sampling starts with new jobs. A dead PID loses its ticket on the next queue or status read. Live idle jobs keep theirs.

Piped output and fanout events reset the window. Terminals stay attached.
For terminal jobs Linux counts descendant writes, including files. Where
process counters are unavailable the monitor withholds the idle flag.

```sh
phren heavy -- pnpm test
phren heavy --priority release --label "0.3.80 RC" -- pnpm test
phren heavy status
```

A computer-wide counting semaphore for full test runs and native builds, in
place of a single shared `flock` (which made jobs wait over an hour). Up to
`heavySlots` jobs run at once; waiting jobs start release work first, then in
arrival order, and hold while memory or load is over budget and another job
runs. The command's exit code is returned (75 when `--timeout <minutes>`
passed before it started); messages go to stderr. Readers check the wrapper PID,
process start time and boot identity. A reboot frees the slot immediately.
If the wrapper PID was reused, readers check the original command group.
Surviving children can hold the slot for up to 10 minutes after command exit. If the
wrapper dies or its identity is unreadable, readers use the last ticket update
for that limit. The reader reports expiry on stderr. On Windows only immediate
children count. A grandchild can keep running after its parent exits without
holding a slot.

After a heavy command or fanout provider exits, the launcher drains stdout
and stderr for up to 10 seconds, then closes any remaining pipes. Fanout
records the provider's exit code in `exit.txt`. The manifest flags
`survivingDescendants` when a descendant remains or a pipe stays open
past the deadline. The job leaves the fanout concurrency count even if a
child still holds a computer slot.

State lives in `~/.local/state/phren/slots/<pool>/` (`PHREN_SLOTS_DIR`).

### Heavy runs on another computer

When `phren heavy` queues for memory or load, it asks the Hook for its
enrolled computers and names the least pressed one that is not stressed, with
the dispatch an agent can use: push the branch, then
`phren dispatch <computer> <project> --worktree --prompt "Check out <branch>, run <command>, report the exit code and failures"`
and `phren dispatch wait <id>`. The job itself still waits locally.
Use `phren heavy --anywhere -- pnpm test` or `phren fanout run --anywhere`
to try local admission first, then dispatch once to the peer with the most
free slots in that pool. Queued work counts against capacity. Both need a
worker slot. Only heavy jobs need a heavy slot. Check
`phren heavy status --fleet [--json]` for both pools and offline hosts.

Fleet status and placement use the worker and heavy slots from each computer's
own `phren heavy status`. An explicit worker count in `budget.yaml` or
`PHREN_FANOUT_WORKERS` replaces the memory estimate and its default limit of
six. An explicit `computerCap` in the store's `.config/fanout.yaml` limits
either count. For example, 20 workers with a cap of 8 gives 8 slots.
If a Hook omits its budget, the row says `(derived)` and uses memory-based
estimates with no known running or queued jobs.

The sender's `machines` entries in `budget.yaml` can restrict load, memory
and job type. Positive slot limits apply only to derived estimates. Set
`workers: 0` to exclude a computer from both pools or `heavySlots: 0` to
exclude heavy jobs. For example

```yaml
machines:
  mac: { lightOnly: true }
  laptop.local: { lightOnly: true }
  builder: { minFreeGB: 8, maxLoadPerCore: 1.2 }
  storage: { workers: 0 }
```

Push the clean branch to origin first. Dispatch uses the repository directory
name as the project slug. The receiving Hook reserves capacity before launch
and releases it on launch failure. An unused reservation expires after five
minutes. The agent clones the source branch inside a fresh dispatch worktree,
checks the commit and runs from the same relative directory. The destination
queue verifies the reservation, pressure and caps before the job starts.
A zero cap disables that pool for placement. Both Hooks need the fleet update.
Remote success means dispatch accepted. Use the printed receipt with
`phren dispatch wait <id>` for the result. The brief includes arguments and
fanout input. Shell stdin, local files and environment variables do not travel.
Without a suitable peer, jobs keep waiting locally unless marked light-only.

### Leftovers: `phren reap`

```sh
phren reap [--all] [--json]
```

A read-only report of what agents started and nobody stopped: dev servers
(vite, next/nuxt/astro/remix/storybook/wrangler dev, webpack, nodemon, tsx
watch), build daemons (Gradle, Kotlin, turbo, `tsc --watch`), test watchers
(vitest without `run`, `jest --watch`), headless browsers whose parent is
gone, shell wait loops on `pgrep -f` (which match their own command line and
never end) and Postgres databases cloned beside a test template
(`hub_test_797` beside `hub_test`, through `psql` with its usual `PG*`
settings). Each row has its age, memory (children included), idle time (how
long its CPU time has not moved, from the second report on), who started it
(the agent above it, or on Linux the agent session ids in its environment)
and the exact stop command (`kill <pid>`, `dropdb '<name>'`). It stops
nothing. Without `--all` it lists only work an agent started or whose parent
is gone.

## Job directory

Each job is a directory under the store's private runtime root:

```
<store>/.runtime/agent-fanouts/<job id>/
  manifest.json    # schemaVersion, id, parent, provider, taskLabel, worktree, eventLog, status, ...
  liveness.json    # launcher and provider process identities (see below)
  events.jsonl     # the worker's projected event log
  stderr.log       # bounded tail inspected for OpenCode refusals
  exit.txt         # the launcher's recorded exit code
  blocked.json     # present only when a permission was refused (see below)
```

`<store>` is `PHREN_PATH` when set, otherwise `~/.phren`.

A bare `claude -p` launched from a Codex or Claude session is registered by
Claude's SessionStart hook, even without `phren fanout run`. Its manifest has
`nativeTranscript` pointing to Claude's JSONL under `~/.claude/projects/` and
`unmanagedPid` for liveness; its `events.jsonl` is an empty compatibility file.
The Hook reads the native transcript for the phone. The wrapper's
`PHREN_FANOUT_JOB` marker and a matching session in an existing manifest
prevent a second row. The Stop hook marks this one-shot worker completed and
writes `exit.txt`. If its process disappears before Stop, the reader reports
the worker as gone. No usage routing or wrapper permission policy applies to
workers started directly with `claude -p`.

On Linux and macOS, `phren fanout run` records a private `liveness.json` sidecar
with `v: 1`, the computer id (or `null` when unknown), the launcher and
provider PIDs, their `ps` start times in the C locale and UTC, and the
manifest round (`startedAt`). Store supervisors can also record the process
group and native Codex process. On Linux they identify processes by boot id
and start ticks so clock corrections leave the worker live. The Hook reports a `queued` or `running` worker as `gone`
when the version 1 sidecar matches the local computer and current round and
all recorded processes have exited. Reused PIDs and zombies count as exited. This is
a read-only status in the Hook response.

Capacity accounting and archival for workers reported as `gone` still use the
on-disk manifest and exit stamp.

Claude's background `Task` and `Agent` children count as finished when the
parent records a successful, matching `TaskStop` result or a task notification
with status `completed`, `failed`, `cancelled`, `canceled`, `killed` or `stopped`.
Notifications can arrive in queue rows, user text or queued-command attachments.
A stop request, failed stop, unknown status or missing child transcript is not
evidence of completion. For launcher-managed fanouts, the manifest's terminal
states remain `completed`, `failed` and `cancelled`; failed and cancelled jobs
appear as `completed` with `failed: true` in the public child tree.

The session overview uses the background task list from the pane's latest
recorded Claude Stop to count its running children. The Hook keeps the Stop on
disk and reads it again after a restart.

## Environment the launcher sets

| Variable | Meaning |
| --- | --- |
| `PHREN_FANOUT_JOB` | The job id. Its presence tells the opencode plugin it is running headless. |
| `PHREN_FANOUT_DIR` | The absolute job directory. The plugin writes `blocked.json` here. |
| `PHREN_FANOUT_APPROVALS` | `1` for an OpenCode worker the launcher drives: the plugin leaves an ask it would refuse to the phone. |
| `OPENCODE_SERVER_PASSWORD` | A random password for this worker's `opencode serve`, so only the launcher can answer its asks. |

When `PHREN_FANOUT_DIR` is unset the plugin falls back to
`<store>/.runtime/agent-fanouts/<PHREN_FANOUT_JOB>`.

## blocked.json

A headless worker has nobody watching the phone's approval queue. The opencode
plugin grants `edit`, `bash` and `webfetch` in the worker's own worktree and
allows `external_directory` only under the worktree's grandparent (the scratch
root). Anything else is refused, which aborts the worker's turn. With
`PHREN_FANOUT_APPROVALS=1` it goes to the phone instead (next section), and
OpenCode 1.18 does not call this plugin hook at all.

When it refuses, the plugin writes `blocked.json` before returning the denial:

```json
{
  "type": "external_directory",
  "pattern": "/private/tmp/elsewhere",
  "message": "external_directory: /private/tmp/elsewhere",
  "at": "2026-09-20T18:04:11.000Z"
}
```

`type` is the opencode permission kind, `pattern` is the joined pattern (empty
when the ask named none), `message` is the human-readable ask, and `at` is when
the denial happened.

The launcher may record exit 0 even though the denied permission aborted the
turn. The Hook treats a job with `blocked.json` as failed regardless of
`exit.txt`. The public `/v1/subagents` state is `completed` for terminal jobs,
with the failure recorded in the reason
`blocked: <type> <pattern>`. Rows also expose `failed` and `finishedAt` so the
phone can distinguish failure and show its age. The worker row and chat header
read Permission refused with the refused type and pattern and a FAILED badge.

Agent work puts running jobs first, keeps failures for one hour and remembers
dismissed failures. Header counts match those visible rows. This phone policy
does not change the archive rules below or delete the job directory.

With direct APNs configured and a phone registered, the Hook sends one push
naming the worker and reason. Overlapping notification sweeps are coalesced.
The phone's local approval and schedule reminders are a separate path.

## Archiving finished jobs

Job folders do not pile up forever. A sweep the Hook runs at start and then
hourly moves a folder from `<store>/.runtime/agent-fanouts` to
`<store>/.runtime/agent-fanouts-archive/<job id>` when all of these hold:

- the folder contains `exit.txt`. A folder without it is still running, and
  the sweep never touches it, whatever its manifest says;
- its `manifest.json` status is `completed`, `failed` or `cancelled`; and
- its `finishedAt` is more than 24 hours old. When the manifest has no
  `finishedAt`, the modification time of `exit.txt` decides.

A folder with no manifest at all is moved once its `exit.txt` is more than 24
hours old. The sweep writes `{ "status": "failed", "reason": "no manifest" }`
as its manifest in the archive.

The archive holds at most 500 folders; the oldest beyond that are deleted. Its size is reported against 512 MB (retention `budgets.fanoutArchiveMB`, 0 for no byte ceiling) in daily store health; only once runtime age-out is on and past its week does the sweep also delete the oldest finished folders until the archive fits ([Budgets](governance.md#budgets)).
Each sweep that moved or deleted anything writes one line to the Hook's log.

Run the sweep by hand with:

```
phren fanout archive [--dry-run]
```

`--dry-run` reports what would move and what would be deleted without touching
anything.

`phren bridge fanouts archive` runs the same sweep and also takes
`--parent <session-id>`, which moves only the jobs that parent chat started,
and `--older-than <minutes>`, which replaces the 24 hours (`0` moves every
finished job). A job without `exit.txt`, with a `message-lock` or with queued
messages stays put either way; with `--parent`, a folder without a manifest is
left alone too.

The phone's agent tree folds finished workers into one "N finished" row and
offers Clear finished, which calls `POST /v1/subagents/archive-finished` with
`{ target }`: the Hook validates the live parent and archives that parent's
finished jobs at any age under the same checks, returning `{ ok, archived }`.

## Permission asks reach the phone

`opencode run` answers every permission ask itself: it prints `permission
requested: <type> (<pattern>); auto-rejecting` and rejects it, before any plugin
or phone can answer. So `phren fanout run` starts an OpenCode worker with
`opencode serve --hostname 127.0.0.1 --port 0` in the worktree, under a random
`OPENCODE_SERVER_PASSWORD`, and drives it over HTTP: it creates the session with
the rules `opencode run` gives one (`question`, `plan_enter` and `plan_exit`
denied), sends the brief with `prompt_async`, and follows `/event`, writing the
same `tool_use`, `step_start`, `step_finish`, `text` and `error` lines to
`events.jsonl` that `opencode run --format json` prints. The worker is done when
its session goes idle; the launcher then stops the server.

Routine reads never ask: a worktree's own `opencode.json` `permission` rules
decide those inside OpenCode. `doom_loop` is allowed, because the watchdog above
stops a real loop with a clearer reason. Any other ask for the worker's session
or one of its subagents is relayed, one at a time:

1. The launcher writes `<store>/.runtime/approvals/opencode-<worker session>.request.json`,
   the file the Phren plugin writes for a pane, with `id` (the OpenCode
   permission id), `type`, `title` (`Allow <type> for <label>?`), `message`
   (`<type>: <patterns>`), `fanout` (the job id), `createdAt` and `expiresAt`
   (one hour later; `PHREN_FANOUT_APPROVAL_MS` overrides it).
2. The Hook holds it once the named job's manifest confirms the worker session,
   a running status and a parent. It pushes it to registered phones and shows it
   as the pending approval of the parent conversation, so the phone's existing
   approval card answers it; the action id has the parent's shape (a UUID, or 32
   hex characters for an opencode parent). The worker row in `/v1/subagents`
   stays `running` with `reason: "needs-you: <type>: <patterns>"`, never blocked
   or finished.
3. The answer, from the card or the push, lands in
   `opencode-<worker session>.answer.json`. Allow replies `once` and the same
   session carries on to completion. Deny replies `reject` with a message telling
   the worker not to retry and to report what it could not do, which OpenCode
   hands the model as feedback instead of ending the turn, so the worker finishes
   and says so. With no answer before `expiresAt`, the same happens with a
   message saying nobody answered.

Each decision is also recorded in `events.jsonl` as a `phren/permission` line.
A denied ask leaves no `blocked.json`; the job ends `completed` unless the
session itself failed.

Workers started by older launchers with `opencode run` still refuse on their
own. The Hook reads only the final 16 KiB of their `stderr.log` when no
`blocked.json` exists, and the last matching refusal becomes the failure reason
`blocked: <type> <pattern>`. Explicit failed or cancelled manifest states are
also preserved internally even when an exit code is absent.

## Worker status and stop

A waiting worker has `queued: true` and a one-based `position` when the queue
provides one. After admission, `starting: true` lasts until Codex reports its
thread. The Hook accepts the ticket id while that ticket exists. Clients should
switch to the manifest row's id when it appears. The lead's target stays the same.

On Hooks advertising `fanoutStop`, send `POST /v1/subagents/stop` with
`{ target, child }` to the worker's computer. The Hook checks the live lead
and resolves the worker directory. For a supervised store job it runs
`run.sh --stop` with that directory. For a continuation it launched itself,
it cancels only that round. A successful request returns `{ ok: true }`.
Refresh the row for the final state. Queue tickets without a job have no
process to stop. A missing or stale local supervisor returns HTTP 409.

## Continue a worker from chat

The child tree includes `startedAt` for a tracked worker once its validated
manifest says it has started. Queued jobs and child agents without a reliable
launch timestamp omit the field, so clients do not invent an elapsed time.

The child tree publishes `fanout.resumable` for Codex and OpenCode jobs with a
saved session id. `POST /v1/subagents/resume` accepts `{ target, child, text }`:
the live parent target, opaque child id from that tree and a message. The Hook
checks the parent, child relationship and canonical store containment. The
client cannot supply a job path, worktree, worker session or another store.

A finished worker resumes its own session in the original worktree using the
fan-out provider adapter, with the prompt on stdin. Its original job and event
log stay in place. Each continuation records a prompt under `rounds/<id>`;
the current `prompt.txt` and manifest describe the latest round. Running jobs
keep messages under `messages/` until their manifest reaches a terminal state.
A per-job lock prevents overlapping continuation rounds. Archive maintenance
leaves queued or locked jobs in place.

`GET /v1/subagents/messages` takes the same target query and `child`, returning
receipts with `id`, `text`, `createdAt` and `status`: `queued`, `running`,
`completed` or `failed`. Queued receipts survive Hook restarts; running receipts
are never automatically replayed. The phone polls those receipts and follows
the existing child transcript stream. Pane-backed children open their full
session chat, while in-process children send a labeled message to the parent.
