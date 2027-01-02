# Phren Hook

Phren Hook connects the phren iPhone and Android apps to agents already running
on your computers. New users: [Get started](get-started.html) walks through the
whole setup. It is part of the open-source Phren CLI and runs independently of
other phone or terminal applications.

## Install on each computer

Requires macOS or Linux, Node 22.19 or newer, Herdr or tmux 3.0+, SSH, and `lsof`.
Linux uses a systemd user service; macOS uses a LaunchAgent in your signed-in
user session. Without Herdr the Hook uses tmux; see [Without Herdr: tmux](#without-herdr-tmux).

```sh
npx --yes @phren/cli@latest bridge install
npx --yes @phren/cli@latest bridge doctor
```

Keep Tailscale connected on the iPhone and computer for remote access. Funnel and
public ports are unnecessary.

### Connect the phone: `phren pair`

```sh
phren pair
```

`phren pair` turns on the Hook module, installs Phren Hook if needed, and prints
a QR code. In Phren, choose **Agents → Add computer → Scan pairing code**. The
phone makes its own SSH key and sends the public half to this computer, which
adds one restricted `phren-iphone` line to `~/.ssh/authorized_keys`. Can't scan?
Choose **Enter code** and type the address and six-character code the terminal
shows. The phone then shows a check code (the first eight characters of the
computer's host key fingerprint); confirm it matches the `Check:` line the
terminal prints. A typed code alone could be guessed by someone on your network
during pairing, so the phone saves the computer only once you confirm, and the
terminal asks you to allow the phone (its key check is on the phone's screen)
before adding its key.

The QR code carries the computer's Tailscale and LAN addresses, the SSH user,
the SSH host key fingerprint (pinned by the phone), a one-time code and a longer
scan secret that only a phone that scanned can prove. Neither
crosses the network: the phone proves it with an HMAC over its public key,
and the computer answers with an HMAC over its host fingerprint, so a phone that
typed the code by hand pins the right host key too. The listener (port 47291)
accepts one phone, stops taking typed codes after five wrong ones (a scan
still pairs, so nobody on the network can cancel pairing), refuses requests
from web pages, and times out after five
minutes (`--minutes` up to 30). SSH itself must be on: Remote Login on macOS,
`sshd` on Linux. Under WSL, Windows can also block inbound 47291 and SSH from
the phone; `phren pair` then prints the one-time admin PowerShell
`New-NetFirewallHyperVRule` that allows both.

To remove a phone, run `phren unpair`. It lists the paired phones by key
fingerprint; `phren unpair <number>` (or the fingerprint, or `--all`) takes that
phone's line out of `~/.ssh/authorized_keys` and ends the open SSH connections
that run only Phren. Removing the line by hand is not enough on its own: a
connection the phone already has open keeps working until it drops. Phones and
computers that are still paired reconnect on their own. It also removes this
computer's notification registrations, so the removed phone gets no more alerts
from it; a registration is not tied to a key, so they all go, and phones that
are still paired register again within an hour of opening Phren.
An alert already on its way when you run it can still arrive.
`phren unpair --notifications` does only that step.

The manual route still works: in Phren, choose **Enter details** under Add
computer and type the address, port and user. Then choose how this phone gets in:

- **Password**: after you confirm the computer's SSH fingerprint, the phone
  signs in once with your password and runs `~/.local/share/phren/bridge/enroll`,
  which adds the same restricted `phren-iphone` line `phren pair` adds. From
  then on the phone connects with that key. The password is not kept unless you
  choose to save it, and then only in the phone's Keychain. The computer must
  allow SSH password sign-in; keyboard-interactive prompts such as one-time
  codes are not supported.
- **This phone's key**: copy the SSH authorization line into that user's
  `~/.ssh/authorized_keys`, then verify the computer's SSH fingerprint.

A computer the phone can't reach directly can sit behind a jump host
(**Advanced → Connect through a jump host**, like ProxyJump). The phone checks
the jump host's SSH fingerprint, then the computer's, and reaches the computer
by running `nc <computer> <port>` on the jump host. The jump host needs `nc` but
not Phren Hook. Its `authorized_keys` line for the phone only runs that `nc`
command: `restrict,command="nc <computer> <port>" ssh-ed25519 … phren-iphone-jump`.
Sign in to the jump host with its password once to add the line, or copy it from
the form.

Either way, Phren Hook must already be installed (`npx -y @phren/cli@latest pair`
or `phren bridge install`). Existing Phren device keys are migrated with a
backup by the installer.

### Memory without GitHub

A paired computer also serves its phren store to the phone (`memoryStore` in
`/v1/health`): the Projects and Memory tabs read the store's working tree
through the Hook, and edits are written back with a compare-and-swap on each
file's git blob sha. Files the store ignores stay off the phone. GitHub is only
needed for sync away from the computer and for team stores.

Updated web previews require a helper advertising `webPreview: "ssh-exec"`.
Released 0.2.14 builds without that capability need an updated CLI build before
running `bridge install`; repeating the released command above does not add it.
The installer removes generic forwarding from recognized device keys. Previews
then use the dispatcher's loopback TCP command, keeping private Unix sockets
inaccessible through SSH forwarding. Update the helper and authorization lines
on every computer before installing the updated phone app, then reconnect SSH.
An older helper produces an explicit update instruction in the app.

On macOS the installer loads the LaunchAgent into `gui/<uid>` when someone is
logged in at the screen. Over an SSH login with no screen session that domain
does not exist, so it loads into `user/<uid>` instead and says so; run
`bridge install` again after a screen login to move it into `gui/<uid>`. When
launchd refuses the job or the Hook does not become ready, the error prints the
`launchctl bootout`, `bootstrap` and `kickstart -k` lines for the domain it
used.

The forced command is a small POSIX shell gateway. For the phone's byte pipe it
hands off to `socat - UNIX-CONNECT:<socket>` when socat is installed, or to
`nc -U <socket>` when that nc understands Unix sockets, and only otherwise
starts the node gateway. The installer detects the forwarder and records the
choice in `installed.json`, so a loaded computer does not pay for a fresh node
process on every connection. Every other SSH command (loopback web previews,
project shells, Herdr terminals) always uses the node gateway. The service is
installed at a lower nice value (`Nice -5` in the launchd plist and the systemd
unit) so the Hook daemon keeps the CPU ahead of the workers it supervises.

For unreleased fixes from a local checkout, build and install that checkout's
helper instead of reinstalling the published package. If the `code` module is
enabled, build its workspace package first:

```sh
pnpm --filter @phren/code build
```

Then build the CLI:

```sh
pnpm --filter @phren/cli build
```

If `code` is enabled, link that built package into the store before installing
the Hook. The installed Hook runs from a copied bundle, so it needs the store
link even when the CLI can see the workspace sibling directly:

```sh
node packages/cli/dist/index.js modules enable code
```

Then install and check the Hook:

```sh
node packages/cli/dist/index.js bridge install
node packages/cli/dist/index.js bridge doctor
```

Install the helper on every connected computer before updating the phone app.
The installer restarts its user service and preserves existing authorization and
agent configuration. Review new or changed Codex hook definitions in `/hooks`;
Phren does not answer Codex's or Claude's trust screens. It marks a folder trusted
only when the Hook chose it: a dispatched or scheduled project's folder and a
worktree it created, before starting Claude or Codex there (see
[footprint](footprint.md#folder-trust-for-launches-the-hook-places));
`PHREN_PRETRUST=off` turns that off. Scheduled headless Codex runs also pass
`--skip-git-repo-check` (see [schedules](schedules.md)).

### Gitboy read-only memory

Gitboy, a self-hosted Git server, shows a read-only Phren tab per repository
(that project's findings and truths), marks files and PRs Phren has
findings about, looks up CI failures it has seen before, `git push`, and can save a fix as a finding. Phren stays the source of truth;
gitboy stores nothing. Gitboy's server reaches the Hook over SSH with keys
scoped to these routes:

| Scope | Key comment | Routes |
|---|---|---|
| `gitboy-read` | `phren-gitboy` | `GET /v1/projects/:project/memory`, `/memory/files`, `/memory/search` |
| `gitboy-write` | `phren-gitboy-write` | `POST /v1/projects/:project/findings` |
| `gitboy-ci` | `phren-gitboy-ci` | `POST /v1/ci/failures` |

Each scope is its own key with its own forced command, so a read key can never
write and the write key reads nothing.

**Pair gitboy.** Gitboy generates one ed25519 key per scope and shows the public
halves. On the computer that holds the store:

```sh
phren pair --scope gitboy-read  --key gitboy-read.pub    # or: --key - < file
phren pair --scope gitboy-write --key gitboy-write.pub   # only if gitboy should save findings
phren pair --scope gitboy-ci    --key gitboy-ci.pub      # on the Hook that hosts the originating session
```

Each adds one line to `~/.ssh/authorized_keys`:

```
restrict,command="sh ~/.local/share/phren/bridge/dispatch-scoped gitboy-read" ssh-ed25519 AAAA… phren-gitboy
restrict,command="sh ~/.local/share/phren/bridge/dispatch-scoped gitboy-write" ssh-ed25519 AAAA… phren-gitboy-write
restrict,command="sh ~/.local/share/phren/bridge/dispatch-scoped gitboy-ci:<reporter-id>" ssh-ed25519 AAAA… phren-gitboy-ci
```

and prints the SSH user, this computer's host key fingerprint (pin it in gitboy)
and its addresses. Options on the supplied line are discarded and rebuilt; a key
already authorized for anything else is refused, so each scope needs its own
key. Pairing installs or updates the Hook first if `dispatch-scoped` is missing
(`--no-install` refuses instead). Revoke by deleting the key's line.

**What the gateway enforces.** The keys have no PTY and no forwarding. Their
forced command always runs the node gateway, never the raw socket pipe. It
accepts only the SSH command `phren-hook v1 pipe` and reads one HTTP/1.1
request (head up to 256 KiB, at most 32 headers of 8 KiB). It admits only the
scope's routes, each with a strict grammar:

- `<project>` matches `[a-z0-9][a-z0-9_-]{0,99}`.
- Query keys are exactly the route's; unknown, repeated (except `path`) or
  missing keys are refused. Values must be percent-encoded (`+` reads as a
  space) and are checked after decoding.
- A repository path is `/`-separated segments of letters, digits, space and
  `._@+~,=()[]{}#!$&'-`, with no empty, `.` or `..` segment and no leading `/`,
  at most 1024 characters.
- A branch is `[A-Za-z0-9._/+-]{1,200}`, with no `..`, `//`, leading `-` or
  `/`, trailing `/`, `.` or `.lock`, or segment starting with `.`.
- Read routes take no body. The finding write route needs `Content-Type:
  application/json` and a `Content-Length` body of 1 to 8192 bytes, with
  nothing after it; `Transfer-Encoding`, `Upgrade` and `Expect` are refused.
  The [CI failure hand-off](#ci-failure-hand-off) uses the same framing with a
  different body limit.

It then sends the Hook a request it builds itself from the validated values
(a canonical query string, and for the write route a re-serialized JSON body
holding only the schema's fields), so client headers, unknown fields, bodies
and pipelined requests never reach the Hook. Dispatch, store writes, sudo,
terminals, shells, web previews and every other route are refused: other SSH
commands exit non-zero; other requests get a gateway-written HTTP error with
`{"error": "...", "code": "scope-refused"}`: 403 for a route outside the scope,
400 for a malformed request, query or body, 413 for an oversized body, 415 for
a body that is not JSON, 408 when the request does not arrive within 10 s. A
stopped Hook answers 503 with `"code": "hook-unavailable"`.

**Connect.** One SSH exec channel per request, as the phone does:

```sh
printf 'GET /v1/projects/my-app/memory HTTP/1.1\r\nHost: phren.local\r\nConnection: close\r\n\r\n' \
  | ssh -i gitboy-read -o IdentitiesOnly=yes -T me@my-computer 'phren-hook v1 pipe'
```

With the `ssh2` npm library: `conn.exec("phren-hook v1 pipe", …)` without a PTY,
write the request (head, then the body for the write route; ending the write
side afterwards is fine), and read until the channel closes. The bytes are one
HTTP/1.1 response (`Content-Length` set, `Connection: close`): split at the
first `\r\n\r\n`, check the status line, and parse the body as JSON. Send no
second request on the channel.

### CI failure hand-off

Enable the conductor module on the computer that runs the originating agent
session. The Hook advertises `capabilities.ciFailureHandoff: 2` on
`GET /v1/health`.

**At submission.** Pair a dedicated `gitboy-ci` SSH key on the originating
computer. Pairing prints the reporter ID, the lowercase hex SHA-256 of that
key's SSH public-key blob. If you already paired the old `gitboy-ci` forced
command without a reporter ID, remove that authorized key entry and pair it
again. Before submitting each run attempt, call this command in the submitting
agent's terminal pane:

```sh
phren bridge ci-origin <reporter-id> gitboy.example/team/widgets --attempt run-42-attempt-2 --commit <full-sha> --branch fix/parser
```

Choose a unique attempt ID before submission. It accepts 1–100 letters,
digits, underscores, or hyphens and starts with a letter or digit. For a
snapshot use `--snapshot <id>` in place of `--commit`. Capture the
command's JSON `{originToken}` into the private run metadata. Treat it as a
credential and keep it out of logs and public CI metadata. Use a fresh token
per run attempt and the same token for all failed steps and retries of that
attempt. The token is the Hook-signed submission record. It expires seven
days after issuance and binds the paired reporter, attempt ID, repository, change, branch
if supplied, and original conversation and terminal.

**Report a failure.** Over that paired key, use the same
`phren-hook v1 pipe` command with one `POST /v1/ci/failures` and no query
parameters. Send `Content-Type: application/json` and an explicit byte
`Content-Length` of at most 65,536. The scoped gateway adds proof over the
request itself. The raw owner pipe and the other scoped keys cannot submit a
report. Gitboy does not send any `X-Phren-*` headers.

```json
{
  "repo": "gitboy.example/team/widgets",
  "branch": "fix/parser",
  "commit": "dd0c4367fa1400a5948fcf9cc7e70e536ad17e8a",
  "eventId": "run-42-attempt-2.unit",
  "originToken": "<opaque token from ci-origin>",
  "step": "Unit tests",
  "failedTests": ["parser handles empty input"],
  "logTail": "AssertionError: expected an empty list"
}
```

- Use the full `host/namespace/repo` (up to 300 characters), including any
  GitLab subgroups. GitHub repository names compare case-insensitively. Send exactly one of
  `commit` (40 or 64 hex digits) or `snapshotId`, and the same optional
  `branch` (up to 250 characters) as at submission. The optional
  `sessionId` is checked against the signed origin when supplied.
- `eventId` is required and identifies one failed step of one run attempt.
  Start it with the registered attempt ID and a dot (for example
  `run-42-attempt-2.unit`). Use a nonempty suffix per failed step and keep
  the full ID stable for retries. Both `eventId` and `snapshotId` accept 1–200 characters
  from letters, digits, dots, underscores, colons, and hyphens, starting
  with a letter or digit.
- `step` and each failed test name are single lines of 1–200 characters. Send
  up to 40 failed test names, or `[]` for failures outside a test. Keep
  `logTail` to 12,000 characters and compact JSON excluding `originToken` to
  24 KiB. Remove secrets before sending. The Hook redacts recognizable
  credentials and strips terminal sequences before trimming for storage.

HTTP 200 returns `{deliveryId,state}`. Resend the same report and token with
the same `eventId` to get the same `deliveryId`, its current state and
`replayed: true`. Reusing an event ID with different content returns 409
(`ci-event-conflict`). An invalid or mismatched origin returns 403. An
origin whose conversation or terminal is gone returns 404
(`ci-session-not-found`). A queue with 32 pending CI reports returns 429
(`ci-queue-full`). Settled receipts share the hand-off queue's seven-day
retention and size cap. Retries also need a token within its seven-day
submission window.

States are `queued`, `delivered`, `uncertain`, or `failed`. Reports wait
for the original conversation to become available. Delivery uses a
session-addressed Codex app-server or served OpenCode connection. A session
without a supported connection can still have a card, but its prompt delivery
fails so the Hook never pastes CI diagnostics into a replacement conversation.
An uncertain result can settle when the originating conversation acknowledges it.

**Phone session card data.** When `ciFailureHandoff` is present, the owner app
can fetch `GET /v1/ci/failures?server=…&workspace=…&tab=…&pane=…&source=…&session=…`
with the open chat's target over the owner connection. The response is
`{failures:[…]}` with up to 20 reports for that conversation, newest first.
Each entry has the report fields except `originToken`, plus `deliveryId`,
`createdAt` (ISO 8601), and the current `state`. Use `deliveryId` as the card key
and refresh the list to discover new reports and delivery states. The
[session card fixture](../packages/cli/fixtures/conformance/ci-failure-cards.json)
shows a response with a queued report.

**Shared shapes.**

```
F = { "id": string, "text": string, "type": string|null,
      "status": "active"|"superseded"|"contradicted"|"retracted"|"stale"|"invalid_citation",
      "created": string|null,
      "citation": { "file": string|null, "line": number|null, "commit": string|null, "name": string|null } | null }
```

- `id` is `fid:<8 hex>` when the entry has a stable id, else a
  positional id (`L3`) that can change between reads.
- `type` is the finding's leading tag (`decision`, `pitfall`, `pattern`, `bug`,
  `workaround`, `context`), removed from `text`; `null` when untagged.
- `created` is a `YYYY-MM-DD` date. `citation` carries the file, line, commit
  and the cited function or type (`name`); the local checkout path never leaves.
- Text that trips phren's credential detector is withheld whole and replaced
  with `[redacted: withheld, contained <kind>]`.
- Every route needs the `memory` module (`404` otherwise). An unknown project is `404`, an invalid name `400`, a wrong method
  `405`. `/v1/health` advertises `projectMemory: true`.

**`GET /v1/projects/:project/memory`** returns the whole project:

```
{ "project": string, "store_id": string|null, "remote": string|null, "truncated": boolean,
  "findings": [F], "truths": [{ "text": string }],
  "tasks": { "active": [], "queue": [], "done": [] } }
```

From 0.4.0, the task groups are always empty. Findings come newest first and are capped at 500. `truncated` is true when the list was cut. `store_id` is the portable store ID when present.

**`GET /v1/projects/:project/memory/files?path=<p>&path=<p>…`** (1 to 500
paths) returns the findings about those files, for PR annotations and gutter
markers:

```
{ "project": string, "store_id": string|null, "symbols": "indexed"|"unavailable", "truncated": boolean,
  "findings": [F & { "match": "file"|"symbol" }] }
```

`file`: the finding's `citation.file` is one of the paths. `symbol`: its
`citation.name` is a function, type or variable the project's code index places
in one of the paths (resolved as a citation resolves it). `symbols` says
whether the code index was used (`code` module on, index built, `@phren/code`
new enough); when `unavailable`, only file matches are returned. Newest first,
at most 500. Up to 500 paths fit the 256 KiB request head, which the Hook
accepts too.

**`GET /v1/projects/:project/memory/search?q=<text>&limit=<1-20>`** (`limit`
defaults to 5; `q` up to 1000 characters, tabs and newlines allowed) ranks the
project's findings and truths against `q`, for "Seen this before" on a CI
failure:

```
{ "project": string, "query": string,
  "results": [{ "kind": "finding"|"truth", "score": number, "matched": number, "text": string, "finding": F|null }] }
```

It uses phren's retrieval tokenizer and best-chunk matcher (the hook's
relevance floor), weighting each query token by how rare it is across this
project's findings and truths (the normalised IDF the hook uses), so the common
words of a stack trace count for little. `score` is the matched share of that
weight, 0 to 1, halved for findings that are no longer active; `matched` is how
many distinct tokens matched. An entry must match at least two of the tokens
the project knows (one, if it knows only one). It reads only this project's
files; it does not open the store-wide search index.

**`POST /v1/projects/:project/findings`** (`gitboy-write` only) saves a finding,
for "save this fix as a finding". Body, at most 8192 bytes:

```
{ "text": string, "type"?: "decision"|"pitfall"|"pattern"|"bug",
  "citation"?: { "file"?: string, "line"?: number, "commit"?: string, "name"?: string } }
```

`text` is 1 to 5000 characters; whitespace runs (newlines included) collapse to
single spaces and other control characters are refused. `citation.file` is a
repository path, `line` 1 to 10,000,000, `commit` 7 to 64 hex digits, `name` up
to 200 characters. No other fields are accepted. The Hook saves it through the
`add_finding` path: the project's write permission, the secret scan (a finding
carrying a credential is refused with 400), duplicate detection, conflict
annotations, and validation of `citation.name` against the code index. It is
recorded with provenance `tool:gitboy`. Reply (`200`):

```
{ "project": string, "status": "saved"|"duplicate", "finding": F|null }
```

`duplicate` means an equivalent finding already exists and nothing was written.

**Matching a repository.** Add an optional `remote:` with the repository's clone
URL from any host to `<store>/<project>/phren.project.yaml`:

```yaml
remote: ssh://git@gitboy.example/me/my-app.git
```

The `/memory` route returns it as `remote`. `https://`, `http://`, `ssh://`,
`git://` and scp-style `user@host:path` URLs are accepted; passwords (and
http(s) user names) are removed, and local paths, `file:` URLs and URLs with a
query read as `null`.

**No notifications.** There is no gitboy scope for pushing notices to the
owner's phones. Phones register for named notification kinds (approvals and
schedule events) and the app renders each kind; a gitboy kind would need an app
release to register for it and to open its link. Sending gitboy notices under
the approval kind would present them as approvals.

## What connects

Workspace snapshots optionally include `contextUsedPercent` for a tab with one
verified Codex agent. The helper reads the latest reported token count and
context-window limit from a bounded transcript tail, caches unchanged files,
and limits concurrent lookups. Optional enrichment returns partial results after
1.5 seconds; later requests omit metrics while the bounded pending work drains.
Missing limits, ambiguous panes, and unavailable observations omit the metric.

Claude rows in workspace snapshots, the overview socket and `GET /v1/workspaces/panes`
carry `account: { id, label, key }` when the Hook knows which Claude account the
pane runs under: the home of the transcript the pane holds open or that its hook
payload names, else the account recorded at launch (see [accounts](accounts.md)).
No extra request per iPhone row is needed.

A Claude session's running sub-agents (`GET /v1/subagents`, and `runningChildren`
on its row) count a background agent as running while the lead's latest Stop
lists it so: Claude Code's Stop hook names each background task by id and status
(an agent's task id is its agent id), and the Hook keeps that list in the pane's
turn record (up to 256 tasks, running ones first). One that Stop lists as finished
has ended, unless SendMessage resumed it since; a Workflow run it lists as finished
ends the run's agents. One it does not list, a Stop more than four hours old, a Stop
before a resume or `/clear` in the same pane, or a Stop outdated by a newer record
of the conversation (a resume in another pane) goes by the agent's own transcript
as before: finished once it ends on a finished reply or sits unchanged for 30
minutes. For an agent SendMessage resumed, only a reply written after the resume
counts, and the quiet time starts at the resume. So an agent in a long build or a
queue for a shared machine is still counted, as Claude counts it.

- Codex, Claude Code, and Copilot conversations, with exact pane/session identity.
  phren's coding agent (`phren agent` or `phren-agent`) is wired the same way:
  its `.runtime/sessions` event log is the transcript, and it reports
  SessionStart/UserPromptSubmit/Stop to the Hook itself. Under tmux it is
  recognized from its process whichever entry point started it; under Herdr it
  switches on once Herdr reports the `phren` agent kind.
  opencode is supported too: its session ids are `ses_…`, identity comes from
  Herdr's opencode integration, and a Phren-installed opencode plugin mirrors the
  session into the same `.runtime/sessions` event log.
  Codex 0.157 and later run conversations in one shared background daemon
  (`codex app-server`), so the pane's own `codex` process holds no rollout and
  Codex's callbacks run inside the daemon with the environment of whichever
  pane first started it. For such a pane the Hook reads the rollouts the
  daemon holds open (else today's and yesterday's in `~/.codex/sessions`) and
  picks the conversation whose `session_meta` folder is the pane's and that
  began after the pane's Codex started. The only Codex pane in a folder follows
  its most recently active conversation, so `/new` and `/resume` follow too;
  several Codex panes in one folder each take the earliest conversation begun
  after they started. A callback from inside the daemon is placed on the pane
  that shows its conversation and never records a pane binding.
  Codex 0.155.1 and later run tools from a JavaScript script (code mode) and
  record each action as its own item. The chat shows those items as the calls
  the terminal shows: commands with their folder, output (last 4,000
  characters) and exit code, edits as patches, MCP calls under
  `mcp__<server>__<tool>`, and viewed images with the picture. The script
  itself is hidden when every tool it called is recorded as an item; a failed
  script stays with its error.
- Chat history, incremental transcript updates, real token counts, image uploads,
  stop, and project context from Phren's memory and skills.
- Conversation search across the settled user and assistant text of Claude,
  Codex, Copilot and OpenCode transcripts (`GET /v1/conversations/search`),
  with a bounded local index, newest conversations first and cursor paging.
- Native Herdr terminals, named servers, workspaces, tabs, and pane navigation.
- Without Herdr, tmux: Claude Code, Codex, OpenCode, Copilot and phren-agent
  sessions in your own tmux servers, and sessions the phone starts in a hidden
  tmux server (see below).
- Without Herdr or tmux: "Open a terminal instead" starts a shell or the chosen
  agent straight over SSH in the project folder. Terminal only; it ends with the
  connection and has no chat, transcript, or approvals.
- Codex/Claude approvals through Phren's lifecycle callbacks while you watch a
  conversation or the foreground session overview. Codex asynchronous questions
  can be answered in chat. A Codex pane the Hook runs on its own app-server
  gets the answer in its running turn (see below). Any other Codex pane needs
  the installed Codex's exact-thread inbox command (`codex queue --thread …
  --message …`), which holds the answer until the turn ends. The Hook runs the
  real `codex` binary for this, skipping the session wrapper `phren init` can
  put at `~/.local/bin/codex`. On those other panes, synchronous questions and
  unsupported provider interactions open in Phren's terminal.
- Git diffs, local HTTP app discovery, and SSH browser previews. Changes uses the
  selected pane or worker checkout, collapses untracked directories with optional
  expansion, and marks binaries and incomplete counts. Git failures and timeouts
  are errors. Folder, untracked binary and large staging selections require
  confirmation; ignored files are never force-added. See the
  [status, diff and staging protocol](api-reference.md#repository-status-diff-and-staging).
- The project's code index, when the `code` module is on and the project has
  been indexed: what changed, finding functions and types by name, file outlines,
  definitions, where each is used, and the most and least used.
- Local project activity history, retained on the computer.

From a project, the iPhone can open a new session on a computer:
A general agent can start without a project or a folder. With
`agentFolder: true` on `POST /v1/workspaces/launch`, the Hook creates a private
directory under `<PHREN_PATH>/.runtime/agents/<UTC-date>-<label-slug>-<unique-suffix>`.
It uses this computer's configured Phren directory, the same root used for a
conductor launch, and returns the actual `cwd` with the pane identifiers.
The runtime directory stays local and is excluded from project discovery and store sync.
Separate launches get separate directories; retries with the same `launchId`
reuse the first pane and directory. This also works with `kind: "phren",
mode: "chat"`. Do not combine `agentFolder` with a project, a nonempty `cwd`,
a worktree or the conductor role. An unavailable harness is refused before
the directory is created. The Hook advertises `capabilities.agentFolder`;
older Hooks require an explicit folder, so the phone labels its home-folder
fallback. `capabilities.launchPermissionMode` advertises launch-time
permissions using `supervised`, `auto-edits`, `auto` and `full-access` for
Claude, Codex and Copilot workers.

`POST /v1/workspaces/launch` creates a Herdr workspace (or a tab in one) in
the project's directory and starts Codex, Claude Code, Copilot, OpenCode or
phren's own agent (`kind: "phren"`) in its pane, returning once Herdr has
detected it ready. Herdr cannot start or detect phren-agent itself, so for
`phren` the Hook types `phren agent -i` (plus `--model`, `--reasoning`, and
`--mode chat` / `--session <id>` for a quick chat or a resumed one) at
the pane's login shell, waits for it to be the foreground program, and reports
it to Herdr as agent `phren` under the launch name; its own lifecycle hooks then
keep the pane's status, and the typed line releases that report when the agent
exits. Under tmux it runs like the others, `respawn-pane` under a login shell. `account` (`default`
or a slug) runs Claude under that account's config home: the pane and agent get
`CLAUDE_CONFIG_DIR` (Herdr at pane creation, tmux on the agent's `respawn-pane -e`),
folder trust is written to that home's `.claude.json`, and the reply echoes
`account`. Before any pane exists the Hook answers 409 `harness_unavailable`
(not installed) or `account_unavailable` (unknown, signed out, or an account for a
harness without accounts); see [accounts](accounts.md). Otherwise
the helper does not start coding agents for you. Text updates depend on when
that agent writes its transcript; usage numbers are never estimated. In Codex,
review the installed Phren callbacks in `/hooks`. Resume existing sessions if
needed to load new callbacks. Ambiguous conversation identities disable sending.

With capability `launchStore: true`, a project launch can send `store` alongside
`project`. Use the store's portable `id` from `GET /v1/store/directory`.
The Hook resolves that ID locally. Unknown, unavailable or ambiguous stores
and missing projects stop the launch. The Hook uses the registered folder on
this computer. Only a unique project name can fall back to a usual checkout
such as `~/Projects/<name>`. Desktop sends the ID for every registered copy,
including the main store and projects with unique names.

The Hook sets `PHREN_LAUNCH_PROJECT` to the local `store/project` for the
folder it opened, even when the caller omitted `store`. A unique project
can still start without a pin if its store has no usable local name.
Inside a worktree, Phren keeps the path relative to the checkout. For example,
`packages/shop` still belongs to the package registered there. The closest
registered folder wins. A nested repository or submodule starts a new
boundary, so an unregistered one gets no parent project.

A pin breaks a tie between copies in the same folder. A bare project name
uses the session's copy. An explicit `store/project` selects that copy.
Without a matching folder, a single team store that claims the project in
`projects` can receive its findings. If the choice is still unclear, Phren
lists the copies and refuses the write. Automatic capture skips it and
warns once. Unfiltered memory searches still include
other projects and exclude the other copies of the pinned project.
`PHREN_PATH` stays unchanged so the Hook can still read session logs and
approval requests. A `launchId` reused across stores starts separate sessions.

Omit `store` for the usual lookup. Older Hooks ignore the field. Desktop
omits it for unique names on older Hooks and requires an update before
starting a secondary copy of a duplicate name.

`GET /v1/projects/locate?project=<name>` says where a project lives on that
computer, existing folders only: the activity journal (every folder an agent
session ran in, newest first), Herdr's saved workspaces, phren's registered
path, then the usual project roots. The phone's "Open on a computer" fills its
folder from this rather than from the store's `sourcePath`, which belongs to
whichever machine added the project. With `launchStore`, adding `&store=<id>`
uses the same folder and fallback rules as launch.

`GET /v1/projects/repos` lists the git checkouts on that computer for the
phone's "Add project": where agents have worked, Herdr's saved workspaces,
then one level under the usual project roots, each marked whether phren there
already tracks it. `project` is the project a checkout belongs to in any store of
that computer, by its registered folder before its own name, and `worktree: true`
marks a worktree. `POST /v1/projects/add` with `{"directory"}` enrolls an
existing checkout, or with `{"cloneUrl"}` (https or `git@` GitHub-style URLs
only) clones it into `$PROJECTS_DIR` or the first usual root first, with the
computer's own git credentials, never a token from the phone. Either way it is
`phren add` with the store's default ownership, followed by a commit and, when
the store has a remote, a pull and push so the phone can fetch the new project.
The reply says `store: pushed | committed | unchanged | error`.

`GET /v1/projects/:project/git` answers like `POST /v1/git/pulls` (host,
branch, open pull requests with checks, the branch's own request) plus
`project` and `directory`, for a project rather than a pane: it reads the
checkout this computer recorded for the project, else the first folder
`/v1/projects/locate` finds. With no checkout here it is `404` with
`code: "no-checkout"`. It needs the `git` module. Phren desktop's Projects page
shows it as the project's Code block.

`POST /v1/projects/:project/git/host-token` takes `{ token, expectedHost, expectedRepository }`,
all required. Use the `directory` from the project Git read as `expectedRepository`.
The route uses the same checkout lookup and returns `404` with
`code: "no-checkout"` as that GET. It needs the `git` module and is advertised
by `capabilities.projectHostToken: true`. No chat pane is needed.

The pane route `POST /v1/git/host-token` accepts optional `expectedHost` alongside
`token`, the pane target and `expectedRepository`. Both token routes resolve the
API destination fresh, including the global `phren.<remote-domain>.api`
override, and, when `expectedHost` is supplied, compare its host and port
case-insensitively with the destination the client displayed (for example
`other.example:8443`). The resolved API URL is pinned through token validation;
a config change after the check cannot redirect that validation call.
Project git info, pane git status and pull-list responses include `host.apiHost`
for this destination, alongside the remote's `host.domain`. API URL credentials
are never exposed. Clients show “Sends the token to <api host>” and submit that
`apiHost` as `expectedHost`. A difference, including a missing remote host, returns
HTTP `409` with `code: "host-changed"` before any token-bearing network call or
save. The client must reopen Connect to review the new host. Clients should
always send `expectedHost`; omission remains compatible on the pane route only.
Tokens are validated with the resolved GitLab or gitboy host and saved privately
on that computer, never logged or returned. Credential temp files are created
with mode 0600 and removed even when a write fails partway through. An empty token disconnects, with the
same host guard. GitHub continues to use `gh auth login` on the computer.

The `code` module serves the phone's indexed file tree, search, outlines,
definitions with linked findings, where each function or type is used, what
changed, the full most-used ranking and per-file change chips. Code opens from the project, a session's Changes band or chat
header. Reads accept a registered store selector; notes and reindexing use POST.
A dossier note saves a finding before optional conductor delivery and retains
the originating session when opened from chat. Missing indexes return 404 with
the indexing command. Recorded file changes trigger a 500 ms debounced refresh;
a HEAD change requests a full scan. See [Code index](code-index.md) and the
[complete route table](api-reference.md#hook-routes).

`GET /v1/projects/files` reads files inside a discovered checkout, capped at
2 MiB per file and 500 directory entries. `POST /v1/git/tree` browses one
directory of a session's working tree, with descendant file counts and a
snapshot version. Its bounded cache expires after two seconds; status refresh
and mutations invalidate it. Indexed projects add per-file change chips
without making an index a requirement for file browsing.

`GET /v1/harnesses` reports which harnesses (Claude, Codex, OpenCode, Copilot, phren) are
installed and usable on this computer, and each Claude account's sign-in state; the
same list rides on `GET /v1/dispatch/capacity` as `harnesses`, next to `usage` (the
room left on Codex and each Claude account, and whether it is exhausted, which `anywhere` uses to skip an account with no quota left). `phren bridge accounts`
prints it, `phren bridge accounts add <slug> [--label <name>]` creates another Claude
home, `phren bridge accounts label <id> <label>` names one, and
`phren bridge accounts credit <id> --amount <usd>` enters an API credit to estimate. See
[Accounts](accounts.md).

`GET /v1/models?source=claude` reads Claude Code's own cached model catalogue,
preserving names, order and default and filtering out rows requiring a newer
client. Codex uses app-server model discovery; OpenCode uses `opencode models`.
The phone waits for this response before drawing its picker. See
[model catalogue](api-reference.md#model-catalogue) and
[files read by Hook](footprint.md#hook-reads-from-installed-agents).

The iPhone explicitly renews a 25-second approval watch with
`GET /v1/workspaces?watchApprovals=1`. Ordinary overview reads do not hold prompts.
Pending tabs expose `approvalPending`; the exact conversation's status stream
provides the action ID, input and expiry. Requests wait at most 55 seconds (a
Codex pane on a Phren-owned app-server has no limit, see below), then
return to the agent's terminal prompt without approving anything. Answers are
single use and validated against the exact provider conversation. An opencode
permission ask is not a lifecycle callback: the plugin writes it under the
store's `.runtime/approvals` (OpenCode 1.18 never calls the plugin's
`permission.ask` hook, so the plugin takes the ask from its `permission.asked`
event, keeps the card up to 30 minutes while the TUI's own prompt waits, and
replies to the phone's answer through the process's own API; an answer in the
TUI withdraws the card), and the Hook watches that directory, maps the ask
to its pane through the recorded session binding or Herdr's opencode session id,
and pushes it to registered phones with the ask's title and message. The same
`POST /v1/approvals/answer` route writes the plugin's answer file. The card's
`options` offer once, "Allow for this project", "Allow everywhere" and Deny;
both grant scopes map to OpenCode's `always` reply (which lasts the running
session), and "Allow everywhere" also adds the tool to
`~/.config/opencode/opencode.json` as an allow rule under a lock with an atomic
rename.

An OpenCode the Hook launches serves its own HTTP API: it runs as
`opencode --port <free port>` with a random `OPENCODE_SERVER_PASSWORD`, and the
Hook records the pane under `<bridge>/opencode-panes/`. For that pane the Hook
sends prompts and dispatch briefs over the API (confirmed by the user turn
appearing in the session), follows its event stream for permission asks and
questions, answers them over the API with no 55-second hold (an ask stays on
the phone for as long as OpenCode waits, and leaves it when the TUI answers
first), and stops a working turn from the phone's Esc with `session.abort`.
The pane stays the owner's live view of the same conversation. An OpenCode
started by hand keeps the typed path and the plugin's approval files.

OpenCode 2 (`@opencode/cli`) is different: one background service per user
(`opencode serve --service`) holds every conversation, and the `opencode` in a
pane is only its client, so no plugin runs in the pane. The Hook reads the
service's address and password from `~/.local/state/opencode/service.json` and
treats every OpenCode 2 pane, started by hand or by the Hook, like a served
one. It finds the pane's conversation by its terminal title (`OC | <title>`;
one conversation with that title in the pane's folder) or by the `--session`
the pane was started with, writes the conversation out as the plugin's event
log under `<bridge>/opencode-sessions/`, sends prompts with
`POST /api/session/{id}/prompt`, lists permission asks and question forms for
the pane's folder and answers them on the conversation that asked (a
subagent's asks reach its parent's pane), interrupts with
`/api/session/{id}/interrupt`, renames with `PATCH /api/session/{id}` and
switches the model with `/api/session/{id}/model`. "Allow everywhere" is
OpenCode's own `always`, which the service saves; no config file is written.
A launch creates the conversation first, with the model, agent and effort, and
starts the pane with `opencode --session <id>`. A pane whose title names no
conversation, or two, has no chat until it is started on one or its title
becomes unique. `PHREN_OPENCODE_SERVICE=off` turns all of this off.

On iOS, a request received in an open chat or discovered from the foreground
session overview can create a Live Activity with Deny and Approve on the Lock
Screen and Dynamic Island. Tapping either authenticates
and opens Phren, which uses its existing pinned SSH connection and protected
Keychain key. The widget contains no credentials or executable tool input.
Expired requests lose their buttons. The phone also offers local notifications
for approvals and the next scheduled prompt, with separate switches in Settings.
It checks saved computers during a brief background lease and optional iOS
background refreshes. These need no APNs key or relay, but cannot promise
delivery while the phone is suspended. Approval IDs are deduplicated on the
device, and tapping rechecks the live request. Direct APNs remains an optional,
separate path for owners with their own credentials.

### Codex panes on a Phren-owned app-server

A Codex worker the Hook launches (a dispatch, a scheduled run, or a phone
launch with role `agent`) runs on its own `codex app-server`, one per pane,
instead of a Codex the Hook types into. Conductors keep the typed path.

- **Launch.** The Hook creates the pane, then starts
  `codex app-server --listen unix://<bridge>/codex-servers/<id>/app.sock`
  (folder 0700) detached, with the pane's own terminal variables (so Codex's
  hooks inside the server report that pane) and `PHREN_CODEX_SERVER=<id>`.
  It starts the thread itself (`thread/start` with the folder, the model and
  `config.model_reasoning_effort`), and the pane runs
  `codex resume <thread> --remote unix://<socket>`: the TUI is a second client
  of the Hook's thread. A brief is sent as the thread's first turn before the
  pane starts, and its acknowledged turn id is the dispatch receipt.
- **Sending.** The Hook sends plain text directly to the thread. A new turn
  uses `turn/start`. During a turn a hand-off uses `turn/steer` with the
  expected turn ID. A refusal ends that hand-off without a second attempt.
  Codex can accept input while a tool runs and read it at the next step.
  The Hook keeps delivery pending until the submission hook or a matching
  transcript entry confirms it. Slash commands still go through the TUI.
- **`/new` and `/resume`.** The Hook follows the pane's TUI to the thread it
  switched to, so the phone's messages, approvals and Escape go where the pane
  is.
- **Approvals.** Command, file-change and permission requests arrive as server
  requests and become the same approval card and push as a held
  PermissionRequest, answered over RPC (`accept` or `decline`, a permission
  grant or none) with no 55-second hold: the card stays until someone answers.
  Answered in the pane's TUI first, the card goes away. The PermissionRequest
  callback for these threads returns at once, so there is one card, not two.
- **Questions.** An async question (`request_user_input_async`) is answered by
  a `turn/steer` into the running turn with Codex's own
  `<send_user_message_question_reply>` message, as the TUI sends it (a new
  turn when none is running). A synchronous `request_user_input` and a form MCP
  elicitation with single-value fields (text, number, yes/no, one choice) are
  question cards in chat, answered as the reply to that server request.
  Secret inputs, URL elicitations and multi-select fields stay in the pane.
  Chat shows a question reply as the question and its answer.
  Each server starts with `-c features.default_mode_request_user_input=true`
  and a developer instruction to ask with the blocking `request_user_input`,
  not the async tool or a plain-text question, so a worker waits for the
  owner's answer instead of carrying on without it
  (`PHREN_CODEX_BLOCKING_QUESTIONS=off` leaves both out).
- **Sign-in.** Every Codex process on the computer shares `auth.json`, and the
  refresh token rotates on use. The Hook checks it hourly and, once the sign-in
  is six days old, refreshes it once (`account/read` with `refreshToken`, on a
  running server or a short-lived one), so the other processes find it fresh
  instead of refreshing together and spending a used token
  (`PHREN_CODEX_AUTH_REFRESH=off` turns this off).
- **Escape.** `/v1/keys` Escape on such a pane with a running turn declines the
  thread's parked requests, then interrupts the turn (`turn/interrupt`).
- **Restart.** Servers outlive the Hook, and a turn keeps running while the
  Hook restarts. On Linux the Hook starts each server in its own systemd scope
  (`systemd-run --user --scope`, unit `phren-codex-<id>.scope`), because
  stopping `phren-hook.service` kills every process in its cgroup, detached or
  not; without systemd-run the server runs in the Hook's service and stops
  with it. On macOS the detached server leads its own process group, which
  launchd leaves alone. A restarted Hook reads
  `<bridge>/codex-servers/*/server.json`, reconnects to each live server and
  rejoins its thread; Codex replays requests still waiting, so their cards come
  back. Each 5-second tick forgets a server whose process ended and stops one
  whose pane closed, or whose pane or terminal server has shown no Codex for
  two minutes. A server that ended during a turn (it crashed, or stopped with
  an older Hook) cannot finish it, so the pane's dispatch returns `failed`
  with that reason instead of working forever.
- **Returns.** Each registered thread's running turn and its last finished turn
  (id and status: `completed`, `interrupted`, `failed`) are kept in its
  `server.json` for the returns loop.

`PHREN_CODEX_APP_SERVER=off` in the Hook's environment keeps every Codex launch
on the typed path. A server that fails to start falls back to it for that
launch.

Known gap: all servers share one `CODEX_HOME` (one sign-in, one refresh token).

### Approval push with your own APNs key

Instant approval and schedule alerts while Phren is suspended come from the
Hook straight to Apple (APNs), with no relay. They need an APNs key from the
Apple developer account that signs the app, set up on each computer:

1. In the developer account, open Keys, create a key with Apple Push
   Notifications service enabled and download `AuthKey_<KEYID>.p8`. Note its
   Key ID and your Team ID.
2. Copy the `.p8` into the Hook's directory
   (`~/.local/share/phren/bridge/`, or `$PHREN_BRIDGE_HOME`) and make it
   readable only by you: `chmod 600 AuthKey_<KEYID>.p8`.
3. Write `apns.json` beside it, also mode 600:

   ```json
   {
     "keyId": "<KEYID>",
     "teamId": "<TEAMID>",
     "topic": "com.phren.ios",
     "privateKeyPath": "AuthKey_<KEYID>.p8"
   }
   ```

   `keyId` and `teamId` are the 10-character IDs from the developer account.
   `topic` is the app's bundle id. A relative `privateKeyPath` is resolved
   from the directory of `apns.json`. `PHREN_APNS_CONFIG` points the Hook at
   a different file.
4. Restart the Hook (`phren bridge install`) and run `phren bridge doctor`.

The Hook loads the key at startup. Files that other users can read, or that
belong to someone else, are ignored. Until a key loads, the Hook still accepts
phones that register for push (the reply to `POST /v1/push/register` carries
`configured: false`), but it leaves `approvalPush` out of its capabilities,
`GET /v1/push/status` and `/v1/health/details` report `configured: false`,
`phren bridge doctor` prints these steps as a warning, and the phone's
Settings → Notifications says "Instant approval alerts need an APNs key on the
computer" with the computer's name.

The transcript socket also carries live reply previews. Claude reads pane text
after the current prompt, with its styles, and turns Claude's bold back into
Markdown `**bold**`; Codex and OpenCode supply delta text. Updates are capped at
twice a second, stay out of history, and give way to the completed entry. For
Claude each reply block previews on its own: a block that landed as an entry stops,
and the next one written after a tool call or thinking previews in turn, until the
turn's final entry. Chat
sends steering to working harnesses immediately and reads their queued state
from transcripts. Local pending bubbles identify a connection, startup or held
prompt that prevents delivery.

### Without Herdr: tmux

When no Herdr server answers and `tmux` (3.0 or newer) is installed, the Hook
drives tmux instead. Install tmux, run `phren bridge install`, and the phone
lists your tmux servers:

- `tmux`: your own tmux server (the default socket), while it runs. Agent
  sessions you start there with `ssh server` then `tmux` then `claude` show up
  in the phone's list with chat, status, approvals and the terminal.
- `tmux-<name>`: any other tmux server of yours that answers, such as one
  started with `tmux -L work` (`tmux-work`). The Hook looks for sockets in
  `$TMUX_TMPDIR/tmux-<uid>/` and `/tmp/tmux-<uid>/`: the 16 most recently
  active servers that answer, so stale sockets left by killed runs never hide a
  live one. A server started with
  `tmux -S <path>` elsewhere is not found.
- `tmux-phren`: a hidden tmux server on its own socket, where sessions the phone
  starts run. It starts with the first launch. Each launch is a tmux session
  named after it, with the agent started under your login shell in the project
  folder; when the agent exits the pane keeps a shell. To look at it on the
  computer: `tmux -L phren attach` (detach with `Ctrl-b d`; the agents keep
  running).

With Herdr running as well, your own tmux servers (`tmux`, `tmux-<name>`) are
listed beside it, so an agent started over ssh with `tmux new -s app` then
`codex` shows up next to your Herdr sessions. Phone launches still go to Herdr,
and an already-running `tmux-phren` remains listed so its sessions stay reachable.
Each source is identified as `herdr` or `tmux`; tmux is not a Herdr server.

What works:

- Discovery: the Hook lists every pane with `tmux list-panes -a` and names the
  agent from the pane's foreground processes (`ps`), not from tmux.
- Identity: from the SessionStart, UserPromptSubmit, Stop and PermissionRequest
  callbacks Phren installs for Claude Code and Codex, which record the pane's
  conversation, from the transcript the agent's process holds open (`lsof`),
  from the rollout a Codex app-server daemon holds for the pane's folder,
  from the conversation phren's OpenCode plugin records per process, and from
  Copilot's process log.
- Conductor context: Claude and Codex turn-start hooks restore the role and
  shipped brief path after startup, resume or compaction. OpenCode's system
  prompt plugin checks the current process and root conversation. See
  [conductor setup](conductor.md#skill-discovery-and-worker-setup).
- Status, per harness:
  - Claude Code, Codex and phren-agent: the last callback event. A submitted
    prompt or a tool call is working, a finished turn or a new session idle, a
    permission request blocked until it is answered from the phone or its
    dialog leaves the terminal. Before the first event (a folder-trust screen,
    or a session started before the Hook was installed) Claude and Codex show
    unknown and sending waits; type anything in the terminal, or answer the
    screen from the phone, to start it. phren-agent shows idle until its first
    event.
  - OpenCode: what phren's OpenCode plugin records for the process
    (`.runtime/sessions/opencode-status-<pid>.json` in the store) from
    OpenCode's own busy/idle and permission events. Restart OpenCode sessions
    started before this update so they load the new plugin; until then they
    show idle.
  - Copilot: its session log (`~/.copilot/session-state/<id>/events.jsonl`).
    A prompt is working, a permission request blocked until it completes, the
    turn that ends with the final answer (or `session.idle`, an abort) idle.
- Dialogs without a callback: Claude's auto-mode fallback and Codex, OpenCode
  and Copilot terminal dialogs have no PermissionRequest behind them. While a
  pane is working, the Hook checks its screen every 350 ms by default
  (`PHREN_DIALOG_THROTTLE_MS`). A positive read gets a separate confirmation
  after 300 ms, with a 400 ms read budget independent of polling. Phone status
  updates every 500 ms. Only the harness's active dialog counts: Claude's
  permissions and plan confirmations (including "Ready to code?") with their
  numbered options, selection marker and cancel footer; Codex's and Copilot's
  choice rows; OpenCode's "Permission required" prompt. Wrapped prompts, option
  labels and question footers are joined into logical lines before matching.
  A newer composer or working hint clears the blocked state; an empty, partial
  or unparseable screen preserves it and any live hold.
- A fresh Codex: Codex runs its SessionStart hook only with its first turn, so
  a Codex that has just opened has sent no lifecycle event. Until it does, the
  Hook reads its screen on the same throttle: a startup menu (folder trust,
  hooks to review, sign-in) is blocked, its composer idle, its interrupt hint
  working. The phone's first message then goes through without a visit to the
  terminal.
- Chat, sends (pasted as one bracketed paste, then Enter), keys, approvals, the
  terminal (`phren-hook v1 terminal tmux` attaches the phone's SSH terminal to
  the server), and launching Claude Code, Codex, Copilot, OpenCode or phren-agent into
  `tmux-phren`.
- Scrolling the phone's terminal: tmux draws on the alternate screen, so the
  phone keeps no history of its own. With `set -g mouse on` tmux turns on the
  phone's mouse reporting and a swipe is a wheel event, as under Herdr. With
  tmux's default `mouse off` the phone asks `POST /v1/workspaces/scroll`
  (`paneId`, signed `lines`, positive for older output; without `paneId`, the
  pane of the last active client), which does what tmux's own wheel binding
  does: an app tracking the mouse (Claude, Codex) gets the wheel events, and
  any other pane scrolls in `copy-mode -e`, which ends at the bottom. `lines: 0`
  leaves copy mode, which the phone sends before typing. The reply's `history`
  says whether the pane is still in copy mode. Refused for Herdr servers.
- Dispatch: `phren dispatch` and the `dispatch` MCP tool, run from an agent in
  a tmux pane, remember that pane (from `TMUX` and `TMUX_PANE`) for the
  workers' return notices, as they do in Herdr.
- Diagnosis: `phren bridge doctor` prints a `terminal` section (the provider
  each running server uses, the tmux version, whether it can start agents, the
  owner's servers and whether the hidden server runs), and `phren status` and
  the Hook's `/v1/health/details` carry the same. `phren canary` starts its
  test conductor in `tmux-phren` when there is no Herdr.

Not verified yet: a real Claude Code, Codex, Copilot or OpenCode on tmux end to
end with the phone (automated tests drive a real tmux with stand-in agents), and
the phone's terminal attach over SSH. `PHREN_TMUX=off` keeps the Hook on Herdr
alone.

## Pull and merge requests: GitHub, GitLab and gitboy

See [Git accounts](git-accounts.md) for the per-computer account list, GitHub Enterprise tokens, GitLab device sign-in and how the Hook remembers a host and an account.

The Changes screen shows the branch's pull or merge request with its checks or
pipeline, review and merge state, and can open and merge it. The Hook reads the
host from the remote's URL; name a self-hosted one with
`git config remote.origin.phrenHost gitlab|gitboy|github`.

- **GitHub** uses the GitHub CLI's sign-in: `gh auth login` on the computer.
  For a GitHub Enterprise server, sign in with `gh auth login --hostname <server>`. An Enterprise key in the Hook's environment needs `GH_HOST` with that server's name beside it.
- **GitLab** uses `GITLAB_TOKEN`, glab's sign-in, or a token you connect.
- **gitboy** uses a personal access token with `read:user`, `read:repo` and `write:repo` (the "Phren Hook" preset in gitboy's Settings → Access tokens).

Connect GitLab or gitboy from the desktop's Changes pane, or on the computer:

```sh
phren bridge git-host set gitlab.example.com gitlab   # paste the token when asked
phren bridge git-host list
phren bridge git-host remove gitlab.example.com
```

The token is checked with the host first and stays on that computer, in the
Hook's own folder (mode 600), never in your Phren store.

## Maintain and diagnose

```sh
npx --yes @phren/cli@latest bridge status
npx --yes @phren/cli@latest bridge update
npx --yes @phren/cli@latest bridge rollback
npx --yes @phren/cli@latest bridge uninstall
```

`update` installs the version of the CLI you invoke; choose an explicit newer
version when upgrading. It then brings the `phren` command to the same version:
every older global npm install on your PATH (or beside the Node that runs it) is
updated where it is. For a source checkout or another package manager it prints
what to run. A newer command is left alone. If npm fails the Hook update still
stands, and the line to run yourself is printed. `--hook-only` or
`PHREN_UPDATE_COMMAND=off` skips the command. Running sessions keep working with
the version they started with. `phren status` and `phren doctor` say so when the
two versions differ. On Linux, Codex workers started by an earlier Hook
(before scoped servers) run inside the Hook's service and stop when it restarts: `install` and
`update` name them and wait up to ten minutes for their running turns to
finish (`--force` restarts at once). The systemd unit uses `Restart=always`,
so a Hook that exits on its own comes back; `systemctl --user stop` still
stops it. The standalone bundle survives npm cache cleanup.

On SIGTERM or SIGINT, the Hook closes its listeners and stops its in-flight
subprocess probes before exiting. These include sign-in, version, model and
usage checks, terminal and machine inspection, Git reads and peer SSH calls.
Agents running in panes and their app servers keep their own lifetimes.

`rollback` activates the prior installed version; it leaves migrated key
restrictions in place. Rolling back to a helper without `ssh-exec` previews
therefore keeps previews unavailable until the helper is updated again.
`uninstall` stops the service
and removes Phren's agent callbacks, retaining local data and backups. Remove
Phren's public keys from `authorized_keys` to revoke phone access.

If the phone cannot connect, check Tailscale and SSH first, then run `bridge doctor`
on that computer. Verify Herdr is running and the device's current authorization
line includes the Phren dispatcher and `pty`. On Linux, enable user lingering if
you need the service to continue after logout. Hook errors on macOS are recorded
in `~/.local/share/phren/bridge/service.log`; on Linux use
`journalctl --user -u phren-hook`.

`GET /v1/health` reports the computer's 1-minute load average and CPU count
(`load`) and, when the node gateway was the path, its own cost from process
start to the first response byte (`gatewayMs`). The iPhone shows a computer as
"Slow to answer" when the load is more than four times its CPU count or the
gateway took over 1.5 seconds, keeping the last snapshot visible instead of
calling it unreachable.

### Offline reasons

When the Hook cannot reach this computer's Herdr or a linked peer, its error
response keeps the human `error` text and adds a stable `code`, so a client can
say why without matching sentences. A remote Hook's code travels on unchanged
through the peer that asked it. The same `code` appears on unreachable rows in
`/v1/health/details` `peers` and in `live_sessions`' `unreachable` list.

| `code` | Meaning |
| --- | --- |
| `herdr-not-running` | Herdr's socket does not exist: Herdr is not running. |
| `herdr-stale-socket` | The socket exists but nothing listens on it. |
| `herdr-permission` | The socket belongs to another user or is not a socket. |
| `herdr-unreachable` | Any other socket failure; the text names the errno. |
| `herdr-timeout` | Herdr accepted the request but did not answer in time. |
| `ssh-unavailable` | This computer could not start `ssh`. |
| `dispatch-key-missing` | This computer has no private dispatch key; run `phren bridge enroll-computer`. |
| `peer-offline` | SSH to the peer failed; the text keeps ssh's first line and exit code. |
| `peer-timeout` | The peer's Hook did not answer within the wait. |
| `peer-key-not-enrolled` | The peer refused this computer's dispatch key. |
| `peer-host-key-mismatch` | The peer's SSH host key does not match its pin. |

### Peer reads

A Hook reaches a linked computer over one SSH login per request. The reads
that go to every peer (`/v1/sets`, `/v1/computers`, `/v1/owner-inbox`,
`/v1/health/details`, and `/v1/usage`, `/v1/resources` and `/v1/housekeeping`
with `peers=1`) share that cost:

- **A peer that is off is remembered.** After SSH fails to connect, or a wait
  runs out and the peer's SSH port does not answer a TCP connect, these reads
  answer for that peer at once with its last error (`code: "peer-offline"`)
  instead of waiting out the SSH timeout again. The wait before the next check
  starts at 5 seconds and doubles to 2 minutes. The check is one TCP connect to
  the SSH port, no login; when the port answers, the next read dials. Any
  answer from the peer's Hook forgets it.
- **Reads arriving together share one login** per peer and route.
- **Answers are reused for 5 seconds**, except the owner inbox and health
  details, which are read fresh each time. The identity directory `/v1/sets`
  asks peers for is reused for a minute.
- **`refresh=1`** on any `GET` forgets all of this first, so every peer is
  dialed. Send it for an explicit refresh; an older Hook ignores it.

The memory is per Hook process and never written to disk. At start the Hook
logs in to each peer once in the background (`/v1/health`), so a peer that is
off is already known when the first read comes. A dispatch, a
hand-off, a link and every other request the owner makes still dial every
time, and their outcome updates the same memory. Response shapes are
unchanged. `GET /v1/metrics` counts logins by route under `peers`, and reads
answered without one as `saved.offline`, `saved.shared` and `saved.cached`.

A short-lived process starts with none of this memory, so `live_sessions`,
`account_usage` and `phren dispatch sessions|usage` ask the local Hook to read
the peers for them: `GET /v1/peers/read?route=<route>` (1 to 4 `route`s, each
`/v1/workspaces`, `/v1/health` or `/v1/usage` with its query) answers
`{ peers: [{ peer, answers: [{ route, data } | { route, error, status, code? }] }], peerError? }`.
Each read goes through the memory above (without reuse), and `/v1/workspaces`
names the peer's own Herdr server. Peers may not call it. On a 404 (an older
Hook) the caller dials each peer itself.

### Store sync

The Hook reconciles every store this computer has with its remote every five
minutes (the first pass a minute after it starts; `PHREN_STORE_SYNC_SECONDS`
changes it, `0` turns it off; the manual preset and project-local installs never
sync), so schedules and findings converge on a computer nobody is typing
on. Each pass removes abandoned state (a Git index lock older than ten minutes,
a merge left open for an hour whose files nobody touched, Phren lock files whose process has
exited, backup refs older than 14 days, worktree records whose folders are
gone), commits pending store writes, merges the remote and pushes. A readonly or
pull-only store only pulls.

When both sides moved, the pre-merge HEAD is kept as `refs/phren/backup/<ms>`
and the merge resolves findings and notes by stable ID. Generated parts take the remote's copy and are
regenerated: summary.md's "What phren knows" block and the topic `## Now`
blocks. Conflicting `dreams/last-run.json` files keep the newer record.
Conflicting retired `tasks.md` files take the upstream version, including a
deletion, and sync logs the resolution once per merge. A conflict that needs
manual resolution aborts the merge and is listed by `phren doctor` and in the
sync log. The owner inbox shows the affected store and file count until sync
recovers. The next scheduled pass retries, and `phren doctor --fix` can
retry immediately. Other stores continue to sync on schedule. One
computer at a time, the holder of `.config/maintenance-writer.json` (renewed
daily, taken over after three idle days), rewrites generated files in
background maintenance, so two computers do not regenerate the same lines.

If GitHub refuses this computer's SSH key for a `git@github.com:` remote and
`gh` is signed in, the store switches that remote to HTTPS with `gh` as its
credential helper and says so in `background-sync.log`. A store blocked on
credentials is checked hourly with `git ls-remote`. When the check succeeds,
normal sync resumes. After an hour, the phone shows a warning in machine
health and a blocked item in the owner Inbox. Both clear when the block clears.
`phren doctor` and `background-sync.log` show the first Git error with
credentials removed, whether `SSH_AUTH_SOCK` was set, and a summary of the
configured credential helper.

### Health and the canary

The Hook requires `expectedRepository` on Git write requests so it can catch a
pane moving to another checkout. Requests that omit it get HTTP 400 with code
`expected-repository-required`. Update phone or desktop builds that omit the
field. The read-only checkpoint list works without it. See the full
[Git route contract](api-reference.md#commit-push-and-pull-request).

The Hook logs one warning per client and write route per run and counts refused
requests that omit `expectedRepository` in
`GET /v1/health/details` as `gitWrites` rows (`client`, `count`, `warning`):
`N git writes without expectedRepository from <client>`. Counts reset at Hook
restart. Available client/version and user-agent headers identify the request;
the raw SSH pipe does not expose the paired key label. Missing identity is
reported as `unknown client`.

`GET /v1/health/details` answers whether phren is healthy on this computer, and
the phone's Settings → Health (or Health on a computer's page in Agents) shows one
section per computer from it. `phren status` prints the same data under Health.
It reports:

- `versions`: Phren Hook, Herdr, Claude Code, Codex, Copilot and OpenCode, each
  from `--version` (3 second limit, cached 5 minutes), or `missing` when absent.
- `stores`: each registered store's branch and ahead/behind against its upstream
  as last fetched (nothing is fetched here), the last push outcome,
  `lastSuccessfulPullAt` and `lastSyncedAt` (newest successful pull or push),
  `diverged` (both sides have commits the other lacks), `stale` (a store with a
  remote that has not synced for over an hour), the failure while it is
  failing, and `warning`, one line to show as is whenever the store is
  `degraded`. The overview socket and `GET /v1/workspaces` carry the same lines
  as `storeWarnings` (absent when every store is fine), so a computer list can
  flag the computer without asking for health.
- `schedules`: whether the scheduler is ticking and the newest run in
  `schedule-runs.jsonl` (schedule name, project, status, reason, time).
- `peers`: every computer in `hooks.yaml`, probed through its verified Hook with a
  5 second limit. `listsBack` is false when that computer's own `hooks.yaml` does
  not list this one (matched by pinned host key or name), so a one-way link
  shows; it is null for a Hook too old to say.
- `push`: whether direct APNs is configured (`apns.json`).
- `canary`: the last `canary.json`.
- `gitWrites`: counts and warnings for requests refused for missing
  `expectedRepository`, per client for this Hook run.

Nothing in it is a secret, a file's contents or a store path.

`phren canary` (or `POST /v1/canary`) exercises the real paths once: it launches
a Claude conductor named `phren-canary` in a temporary folder through the same
launch path the phone uses, then closes that workspace and deletes the folder,
even on failure; checks that every `schedules.yaml` parses and the scheduler
ticked in the last two minutes (no schedule runs); reads one idle session's
transcript, read only; and lists live sessions everywhere, failing on an
unreachable computer. Each step records `ok`, `failed` or `skipped` with the
reason and duration in `canary.json` in the bridge directory. It never types into
an existing pane and never touches schedules. The Hook runs it once a
day when `PHREN_CANARY_DAILY=1` is in its environment or after
`phren canary --daily on` (`--daily off` stops it).

### Terminal approvals reach a closed phone

Some approvals have no hook behind them: an agent draws a numbered dialog in
its terminal (Claude Code's fallback prompts, Codex's command approvals,
OpenCode and Copilot dialogs). Every five seconds the Hook looks at each pane
that is waiting or blocked; when push is configured it reads that pane's
dialog and sends one notification per dialog ("Codex needs your approval"
with the dialog's text), whether or not a phone is watching. Approve from the
notification types the dialog's yes or allow row, Deny its no or deny row (or
Escape), after checking the pane still shows the same dialog. A pane that stops
waiting withdraws its notification; an answer after that is refused.

A permission the Hook held for the phone does not go dead when its 55-second
hold ends and the agent falls back to its terminal prompt. The Hook reads the
Yes and No rows the agent draws and keeps the request's own details (the
command, the tool's fields), so the tab stays marked as waiting on a permission
(`approvalPending` in `/v1/workspaces`) instead of plain "blocked". The
notification already on the phone keeps working for ten minutes: Approve or
Deny held on the lock screen (behind Face ID or the passcode) types that
dialog's row, and no second notification is sent. For Claude only the row's
digit is typed, since Claude takes a digit at once and an Enter after it could
land on the next permission. Tapping the notification opens the session's
details on the phone, led by the request, through `POST /v1/push/target`,
which names the session without answering it.

### iOS simulators on a Mac

On a Mac the phone can pick, boot and drive the Mac's iOS simulators. The
routes are listed in `packages/cli/src/bridge/AGENT_CONNECTIONS.md`.

- `GET /v1/simulators` lists the booted devices. With `?all=1` (capability
  `simulatorDevices`), it lists every available iOS device instead, each with
  its `state` (`Booted`, `Shutdown`, `Booting`…). Booted devices come first,
  then the newest runtime, then by name, at most 64. A phone without the
  capability keeps the booted-only answer.
- `POST /v1/simulators/action` with `boot` or `shutdown` takes any available
  device's `udid`. A device already in that state answers `ok`, and an unknown
  `udid` answers 404. `boot` also opens the device's window in the Simulator
  app, because taps, drags and keys go to that window.
- `drag` (capability `simulatorDrag`) is a swipe or scroll. It takes `x1, y1`
  to `x2, y2` as fractions of the screen, like a tap's `x, y`, over
  `durationMs` (50 to 5000, default 300). The input helper presses at the
  start, moves in steps of about 16 ms, and releases at the end. It uses the
  same window and Accessibility grant as a tap.

Updating the input helper rebuilds it, and macOS ties the Accessibility grant
to the binary. So after this change macOS asks once more: switch simtap on
again in System Settings → Privacy & Security → Accessibility.

### Mac windows on a Mac

On a Mac the phone can list the Mac's own windows, see a still snapshot of one,
tap a point in it and type into it. It is off on every Mac until the owner turns
it on there; work machines simply never do.

```bash
phren mac-windows on       # writes <bridge>/mac-windows.json (0600)
phren mac-windows status   # on/off, plus the Screen Recording and Accessibility grants
phren mac-windows off
```

The routes are listed in `packages/cli/src/bridge/AGENT_CONNECTIONS.md`; the
`/v1/status` capability is `macWindows` on macOS. Every route is owner-only.
The HTTP endpoints return 403 with code `mac-windows-owner-only` to MCP agents,
peers and scoped gitboy keys.

- `GET /v1/mac/windows` answers `{ enabled, permissions, windows }`. When off
  it answers 200 with `enabled: false` and an empty list, so the phone can explain
  how to turn it on. When Screen Recording is missing the list is empty and
  `permissions` says so.
- `GET /v1/mac/windows/snapshot?id=<1..2^32-1>&size=<160..2400, default 1600>&quality=<30..90, default 70>`
  answers one JPEG (`image/jpeg`). 409 `mac-windows-disabled` when off, 403
  `mac-windows-screen-recording` when the grant is missing (it asks macOS once
  per Hook run), 404 when the window is gone.
- `WS /v1/mac/windows/stream?id=<id>&codec=<h264|hevc>&tier=<0..3>` streams
  live video on macOS 14 or later. The stream route refuses non-owner requests,
  requests without valid owner proof, and requests marked as agent or peer
  traffic with HTTP 403 before the WebSocket upgrade.
- `POST /v1/mac/windows/action` takes `{ id, action: "tap", x, y }` (fractions
  of the snapshot), `{ id, action: "type", text, submit? }` (1–2000 characters;
  `submit` types Return), `{ id, action: "key", key, modifiers? }` or
  `{ id, action: "raise" }`, and answers `{ ok: true }`. 403
  `mac-windows-accessibility` when the grant is missing. Inputs run one at a
  time; typed text goes on the helper's stdin, never its arguments.
- `POST /v1/mac/windows/permissions` with `{ permission: "screen-recording" }`
  or `{ permission: "accessibility" }` asks macOS for that grant and answers the
  current `permissions`.

A session starts at the first request and ends after 120 seconds without one.
Every request is appended to `<bridge>/mac-windows/sessions.jsonl` (folder 0700,
file 0600) with its session id, action, window id, result and error; typed text
is never written, only `chars: <length>`. The `winbadge` helper shows a red
"Your phone is controlling this Mac" pill and a menu-bar item for the whole
session; its "Stop phone control" item ends the session and refuses requests
for 60 seconds with 409 `mac-windows-stopped`.

`phren mac-windows off` does not wait for the Hook: it writes the file, and an
open session re-reads it every half second and again before every input, so
control stops within half a second. Stop in the menu-bar indicator is immediate.

**Trust boundary.** Every Mac window route requires the paired phone's
signature (owner proof); the first request already needs one, and a signed Mac
request does not change the signing requirement of any other route. The
snapshot's `id`, `size` and `quality` query is not covered by the signature: it
travels inside the SSH channel the phone already authenticates, and each proof
nonce is single-use. The helpers live under the Hook user's bridge folder, so
code running as that user could replace them. Screen Recording and Accessibility
are granted by macOS to each helper binary, and a rebuilt helper is a new
binary, so macOS asks again.

Screen Recording is for `wincap` (listing and snapshots); Accessibility is for
`wininput` (taps, keys, typing). A rebuilt helper is a new binary, so macOS asks
for its grant once more. `phren mac-windows status` reports a helper that cannot
build or run as `helper unavailable: <reason>`, separately from a missing grant.

The three helpers compile on demand from `packages/cli/src/bridge/native/*.swift`
(they also ride inside the Hook bundle, and the CLI build copies them beside the
compiled CLI). Their commands and exit codes:

- `wincap check` exits 0 when Screen Recording is granted and 3 when not;
  `wincap prompt` asks macOS; `wincap list` prints one JSON object
  `{ "windows": [ { id, app, bundleId, pid, title, frame, onScreen } ] }`;
  `wincap snapshot <id> <maxSide> <quality 0.1-1>` writes one JPEG to stdout.
- `wininput check` and `wininput prompt` are the Accessibility equivalents.
  `wininput tap <id> <fx> <fy>` taps a fraction of the window,
  `wininput type <id>` reads the text from stdin (a trailing newline is Return),
  `wininput key <id> <name> [cmd] [shift] [option] [control]` presses one key,
  and `wininput raise <id>` only activates and raises the window.
- Both exit 2 on bad usage, 3 on a missing grant (stderr `screen-recording` or
  `accessibility`), 4 on another failure and 5 when the window is gone (stderr
  `no window`). A `wininput` that loses focus before the input lands exits 6
  (stderr `focus`), and one whose parent died exits 7 (stderr `orphaned`).
- `winbadge` shows the indicator and prints `ready` once its panels are on
  screen; it exits 10 when the person presses Stop, and on SIGTERM, stdin EOF
  or after four hours.

### The whole screen of a Mac

The paired phone can watch the whole screen of a Mac live, one monitor at a time.
It is off until the owner switches it on at that Mac. That allows viewing only;
mouse and keyboard are a second switch, `--control`.

```bash
phren screen on       # macOS asks for the login password in its own window
phren screen on --phone 1a2b3c4d="Sample phone"   # with several paired phones, or to name one
phren screen on --control    # also mouse and keyboard; `on` without it takes that back
phren screen status
phren screen off      # at once; the password is only asked to remove the file too
```

Nothing else in Phren switches it on: no route, no MCP tool, not the phone's
screen. Writing the setting takes root, so whoever can use `sudo` can write it
too, also with a [sudo that was answered from the phone](#sudo-from-the-phone).
`on` refuses over SSH because macOS shows its window on the computer's own
screen; that is a convenience, not a barrier. It needs macOS 14 or later and Xcode's command line tools.
Phones registered for alerts get a notice when it was switched on.

`phren unpair` of a phone that may view switches viewing off for all phones, so
pairing the same key again does not bring it back; run `on` again for the ones
that stay. `phren bridge uninstall` switches it off as well and leaves the
protected setting for `phren screen off` to remove. Taking a key out of
`authorized_keys` by hand only ends viewing while it is gone.

**macOS permission.** The `screenview` helper needs Screen Recording. Phren never
asks macOS for it, neither from the Hook nor from the command. The owner adds the
helper in System Settings, Privacy & Security, Screen & System Audio Recording:
press +, then Shift-Command-G, and enter
`~/.local/share/phren/bridge/native/screenview` (with `PHREN_BRIDGE_HOME` set,
`native/screenview` there; the phone and the command name the real place). It is a helper of its own so
that Macs which already allowed `wincap` are not asked for that one again. A
rebuilt helper needs the permission again. For mouse and keyboard the same helper
also needs Accessibility, added in the same way; without it the phone can still view.

**Mouse and keyboard.** With `--control` a phone can do at this computer what you can
do there, and the prompt, the command and the notice say so. Any program that runs as
the same user, an agent too, can then also click and type through Phren's helper: it is
an ordinary program of that user, and the signature is asked for by the Hook, not by the
helper. The red sign shows then as well. Leave `--control` off where agents should not
be able to do that. A phone asks for
"view" or "control" anew each time, and that word is signed: a view can never turn
into control. The sign then says "is using this screen". Before every press the
helper checks again that the computer is not locked and that its sign is there, and
it is the same process that shows the sign, so without the sign nothing is pressed.
Nothing is pressed before the phone had its first picture. A button that is held is
let go on every way out, and after three seconds without a move. What is typed is
passed on and written nowhere, neither in the log nor in an error. There is no clipboard.

**The sign.** While somebody watches, every monitor shows a red sign above other
windows with the phone's name and Stop, and the menu bar has the same Stop. The
sign can be moved, but not off its monitor, and a long name is shortened so that
Stop stays visible. The
sign and the capture are one process: if the sign cannot be shown, disappears,
no longer reacts or its process ends, so does the picture. After Stop, or when
somebody ends that process, nobody can start again for five minutes, also after
a Hook restart.

**When it ends.** One phone watches at a time. It ends when the phone leaves,
after ten minutes without a touch (acknowledging pictures is no touch), when the
Mac is locked, a screen saver starts or the login session changes, when it is
switched off or the phone is unpaired. A locked Mac, or one with a screen saver
running, shows nothing, and the phone cannot unlock it.

**What is kept.** `<bridge>/screen/log.jsonl` (folder 0700, file 0600) gets one
line at the start and one at the end: time, phone, `view` or `control`. No picture is written
anywhere, and no monitor or window is named. Without its line in the log nothing
is shown.

**Routes.** `POST /v1/screen/status` (body `{}`) answers `state`, the reason when
it is not `ready`, and the monitors; 503 `screen-helper` means the helper did not
answer and may be asked again. `WS /v1/screen/view/<display id>` is the
picture: H.264 in the binary layout of the Mac window stream with the magic
`SCV1`, at most 262,144 bytes per message, the next one only after the phone's
`ack`. The phone may send `ack`, `keyframe`, `set` (quality 0 to 3) and `use`;
anything else ends the view. `WS /v1/screen/control/<display id>` is the same and also
takes `{type: "input", id, do}`, where `do` is `move`, `click` (`button`, `count`), `drag`
(`phase` down, move or up), `scroll` (`dx`, `dy`), each with `x` and `y` from 0 to 65535 on
the monitor, `text` (up to 500 characters) or `key` (`key`, `mods`); each is answered with
`{type: "did", id, ok}`. The status names the allowed `modes`, and in `controlFix` what is
missing for control. The capability is `screenView: 1`, on every system,
so the phone can also show `unsupported`. Every request, the first included,
needs a signature of the paired phone. The monitor and `view` or `control` are part of the
signed path, a query is refused, and a signature works once.

**What this protects against, and what not.** The switch and the keys of the
allowed phones are in `/Library/Application Support/Phren/screen-<uid>.json`.
That file and the folders above it must belong to root and have modes that let
only root write, otherwise the setting counts as off. (Access control lists are
not read; `phren screen on` removes them from the folder and the file.) A program
running as the same user can therefore not switch viewing on or add a phone there
without root, and a phone added to `authorized_keys` later is refused. The rest is not protected from such a
program: the Hook, its helpers and `authorized_keys` belong to that user, so it
could replace the Hook, remove the note that `phren screen off` leaves when the
password was not entered, or use a permission macOS gave to another program. The
prompt also shows only what `phren` tells it. While viewing is on, such a program
can start `screenview` itself: the sign, the switch, the lock and the screen saver
are checked in the helper too, but the line in the log and the five minutes after
Stop are the Hook's and are missing then. A program of the same user can also load
its own code into the helper. It is protection against mistakes,
not a lock, and the phone and the command say so.

`screenview status` prints one JSON line (grant, locked, monitors).
`screenview view <display>` shows the sign, then takes `PULL <tier> <reset>` and
`STOP` on stdin; `screenview control <display>` also takes `INPUT <id> <act>`. It exits 2 on bad usage, 3 without the grant, 4 on another
failure, 5 when the monitor is gone, 6 when viewing is not switched on, 9 without its sign, 10 on Stop, 11 when
the Mac is locked and 12 without the Accessibility grant.

The tests run the Hook against a stand-in for `screenview`, and on macOS the
compiler checks its types. They do not show that the sign, the switch and lock
checks in the helper, the encoder and its restart after a change of the monitor
work: that takes a Mac.

### The whole screen of a Linux desktop

The same view works on a Linux computer that runs Hyprland, with the same switch,
routes and rules as on a Mac, mouse and keyboard included. Another desktop, or a Hook inside WSL, says
"unsupported".

- **Switching on.** `phren screen on` asks for the password in the desktop's own
  window (polkit). The setting is `/etc/phren/screen-<uid>.json`, which only root writes.
- **The helper** is a Python program that the system's own Python runs, so nothing is
  compiled. It needs `ffmpeg` with libx264, GTK 4, its layer shell and PyGObject:
  `sudo pacman -S --needed ffmpeg gtk4-layer-shell python-gobject`.
- **The sign** is above every window, also a full-screen one, on every monitor. The
  helper asks Hyprland each second whether it is still there. It cannot be moved.
- **Locked.** Hyprland itself says whether the desktop is locked. When it does not
  answer, the desktop counts as locked. A window whose class names a screen saver counts too.
- **Mouse and keyboard** use the desktop's own virtual pointer and keyboard. Before a click
  the helper asks Hyprland whether the pointer really is where the phone meant it; when the
  person at the computer moved it meanwhile, nothing is pressed.
- **Any program of the user can already take a picture of a Hyprland desktop** unless
  Hyprland's own permissions are switched on. These rules guard the way through Phren
  and do not make the desktop itself safer.

### sudo from the phone

A `sudo` with no terminal, such as a Claude Code `!` command or an agent's
shell tool, fails with "a terminal is required to read the password". The Hook
installs an askpass helper so the phone can answer it instead:

```bash
phren sudo killall -HUP mDNSResponder     # manual use, and inside a `!` command
sudo -A killall -HUP mDNSResponder        # what an agent runs; SUDO_ASKPASS is already set
```

`phren bridge install` writes `<bridge>/askpass` (mode 0700), a short script
that clears `NODE_OPTIONS` and preload variables and runs the installed
bundle's `askpass`. `sudo -A` runs it with its prompt, and it asks the Hook
over the owner-only `agent.sock`. Before the phone hears anything, the Hook
checks the whole chain, so the password can only reach sudo:

- the asker is the Hook's own node running its bundle's `askpass`, with no
  node flags (and, on Linux, no `NODE_OPTIONS` or `LD_PRELOAD` in its
  environment);
- its parent is `<bridge>/askpass` itself, not some other `SUDO_ASKPASS`;
- that script's parent is `sudo` running as root (effective uid 0, which no
  program of yours can fake);
- the asker's stdout is a pipe that no other process of yours holds, so the
  password goes to sudo and nowhere else (`lsof` on macOS, `/proc` on Linux);
- the request came from that process: on macOS the other end of the
  connection must be held by the asker alone, and on Linux the Hook writes the
  password straight into the asker's stdout rather than back over the
  connection, so a program that names another process gets nothing.

It then reads that sudo's command line itself (`ps`, or `/proc/<pid>/cmdline`
on Linux) and shows the phone the computer, the command without sudo's own
flags, the target user when not root, and the session that asked when the
helper runs in a Herdr or tmux pane. The
phone gets an approval push ("sudo on Mini", the command) and, while Phren is
open, a sheet with a password field, Approve and Deny.

The password goes from the phone to the Hook to askpass's stdout, which only
sudo reads. It is used once: the request is forgotten as soon as it is
answered, and the password is never logged, written to disk, put in a push, a
transcript or a frame, or shown to the agent. A wrong password makes sudo ask
again, which is a new request; the Hook tells the phone the last one was refused,
and after a password sudo accepted the phone can offer to keep it in its
saved passwords (on the phone only, behind Face ID). Deny, no answer within two minutes
(`PHREN_SUDO_TIMEOUT_MS`), the asker going away, or no phone that can answer
(no approval push set up and no Phren app open) makes askpass exit 1, so sudo
fails with a short reason instead of hanging.

The answer route trusts its caller the way every Hook route does: the phone
reaches it over its paired SSH key, and a call that names an agent's pane is
refused. Anything else that can already reach this computer's Hook socket
(a process running as you, or a linked computer over its SSH key) could deny
a pending request or answer it, but an answer carries a password, so it only
gets sudo to run if it already knows your password. The password itself never
passes through anything another process can read.

Agents the Hook starts (dispatched workers, conductors, scheduled runs, and
headless schedules) get `SUDO_ASKPASS` in their environment, so `sudo -A`
works in them without setup. sudo only uses the helper when asked: plain
`sudo` with no terminal still fails, so agents must pass `-A`. In your own
shell, `export SUDO_ASKPASS=~/.local/share/phren/bridge/askpass` makes
`sudo -A` work there too.

- **macOS**: works with the system sudo as installed. sudo caches the
  credential as usual (per terminal, or per parent process when there is no
  terminal), so a second `sudo -A` soon after may not ask again.
- **Linux**: the same with sudo 1.8 or newer. A sudoers `Defaults requiretty`
  refuses every sudo without a terminal, askpass or not; drop it for your user
  to use this. PAM setups that ask for a second factor still ask for it.

Any program running as your user can ask for a sudo, as it could type `sudo`
in a terminal, so the phone always shows the exact command before you type
the password: deny what you did not expect. The chain check stops a program
from simply collecting the password; one that attaches a debugger to the
askpass process is beyond what a Hook running as you can prevent.

### Other password prompts from the phone

Some commands read a password on stdin rather than through sudo, such as
`fdesetup disable -inputplist` or `sysadminctl ... -password -`. For those:

```bash
phren secret-exec --prompt "Login password for FileVault" --plist Password --field Username=me -- sudo -A fdesetup disable -inputplist
phren secret-exec --prompt "Login password" -- sudo -A sysadminctl -autologin set -userName me -password -
```

`secret-exec` starts the command with a fresh pipe on its stdin, then runs
`<bridge>/askpass --secret-exec` with its stdout on that pipe and closes its
own copy, so the agent that ran it never holds the pipe. The helper asks the
Hook, which checks the chain before asking the phone: the helper is the Hook's
node running its bundle as `askpass --secret-exec`, its parent is the
installed script, that script has exactly one sibling (the command), and no
process of yours reads the pipe except that command and what it started. The
phone shows the computer, the command line as the Hook read it from the
process table, the agent's prompt text (as the agent's words), how the secret
is written (a line, or a plist key and its other fields) and the session that
asked, and needs an approval each run. The helper writes the secret, or the
plist with it, into the pipe and wipes its buffer; the secret never reaches
the agent's output, the Hook's log, a frame or a file. Deny, a timeout or the
command exiting first stops the command, and `secret-exec` exits 1.

Only a phone app that subscribes to these requests (`secrets=1` on the
overview socket) can answer, and there is no push: with none open the request
is refused at once. The same caveat as sudo applies, more so: the phone shows
what will read the secret, and a command such as `sh -c 'cat > file'` would
keep it. Approve only commands you recognise.

### Spoken replies for talk mode

The phone's talk mode reads an agent's replies aloud. `POST /v1/speech` with
`{ "text": "…" }` (1 to 2,000 characters, usually one sentence) voices the text
with ElevenLabs and streams the audio back. The Hook advertises it as the
`speech` capability.

The model is this computer's setting, else `eleven_v4_turbo`. Set it with
`phren bridge speech-model set <model-id>` (`show` prints it, `clear` goes back
to the default); it is stored next to the voice in `speech.json` and install
and update keep it. When the model fails (an ElevenLabs error that names the
model, or a 5xx) the Hook retries the reply with `eleven_flash_v2_5` and keeps
using Flash for 10 minutes. It does the same when the median of the model's
last three short replies (200 characters or fewer) took more than 1.5 s to
start: the first streamed byte, or the whole timestamped reply talk mode waits
for. Measured on 2026-09-28 with a 95-character reply, v4 Turbo started
streaming in 200-400 ms and finished a timestamped reply in about 1.1 s, Flash
v2.5 in 180-460 ms and about 0.4 s. A key, quota, voice or rate-limit error
never switches model.

The audio format is the best the phone plays and the ElevenLabs plan allows,
tried in this order: `pcm_44100` (16-bit little-endian mono PCM at 44.1 kHz,
Pro plans and above), `mp3_44100_192` (Creator and above), `mp3_44100_128`,
then `pcm_24000` (every plan, the base). The phone lists what it plays in
`formats` (names from the `speechFormats` capability); a phone that sends none
gets `pcm_24000`, as every phone did before. A format the plan refuses (403
`output_format_not_allowed`) is skipped for 6 hours. The streamed reply names
what it sends in `X-Phren-Audio` (`pcm_s16le;rate=24000;channels=1`,
`pcm_s16le;rate=44100;channels=1`, `mp3;rate=44100;bitrate=192000;channels=1`
or `mp3;rate=44100;bitrate=128000;channels=1`) and `X-Phren-Audio-Rate`
(`24000` or `44100`), and the model in `X-Phren-Speech-Model`.

With `"timestamps": true` (the `speechTimestamps` capability) the Hook calls
ElevenLabs' `with-timestamps` endpoint instead and answers JSON: `{ "audio":
"<base64>", "audioFormat": "pcm_s16le;rate=24000;channels=1", "sampleRate":
24000, "format": "pcm_24000", "model": "eleven_v4_turbo", "alignment": {
"characters": [...], "starts": [...], "ends": [...] } }`, the times in seconds
from the start of the audio whatever its sample rate, or `alignment: null` when
ElevenLabs sent none. The alignment covers the words spoken, after the Hook
strips the reply's markdown, so `characters` joined is the spoken text. The
phone uses it to highlight the word being read in the chat.

With `"timestamps": true, "stream": true` (the `speechTimestampStream`
capability) the Hook calls ElevenLabs' `stream/with-timestamps` and streams
`application/x-ndjson`: one `{ "audio": "<base64>", "alignment": {...} | null }`
line per ElevenLabs chunk, with the same `X-Phren-*` headers as the audio
stream, the alignment times in seconds from the start of the sentence. The
first line arrives in about 0.3 s with v4 Turbo; the plain timestamped reply
waits for the whole clip, about 0.9 s (measured 2026-10-01).

How fast the first audio arrives. The Hook passes ElevenLabs' body through as
it arrives, sending the headers before the first byte. It reaches ElevenLabs
over its own keep-alive connection pool, so the next sentence skips the TCP and
TLS handshake even after a pause of up to a minute. `phren bridge speech-region
us` sends every ElevenLabs request this computer makes (spoken replies, the
live socket, the voice list, Scribe dictation and the usage read) to
ElevenLabs' US-only endpoint (`api.us.elevenlabs.io`), and `global` (the
default) to `api.elevenlabs.io`. It is stored in `speech.json` like the model
and read on every request. A request ElevenLabs goes quiet on for 30 s, before
its headers or between two chunks of audio, is given up on, and a pooled
connection ElevenLabs closed while idle is retried once on a fresh one.

`WS /v1/speech/live` (the `speechLive` capability) voices a reply while it is
still being written. Open it with optional `voice` and repeated `format`
query parameters, send `{ "text": "<more of the reply>" }` as the reply grows
and `{ "done": true }` when it is complete. The Hook speaks it a sentence or
line at a time, as soon as each one is complete, and sends back `{ "type": "start", model,
format, audioFormat, sampleRate }` with the first audio, then `{ "type":
"audio", audio, alignment }` frames (alignment in seconds from the start of
the socket's audio), then `{ "type": "done" }`, or `{ "type": "error", code,
error }`. v4 Turbo works on ElevenLabs' text-to-dialogue WebSocket (its
text-to-speech WebSocket refuses v4 models), where the first audio came about 140 ms
after ElevenLabs had the first complete sentence (2026-10-01); Flash v2.5 is the fallback, on
the text-to-speech WebSocket with `auto_mode`. One socket voices one reply.
Before any audio, Flash takes the reply over (with everything said so far)
when ElevenLabs refuses the model, sends an error frame other than the key,
quota or rate limit, closes the socket, takes over 5 s to open it, or sends
no audio within 5 s once it must be voicing: the reply is done, or 300
characters of it are in (a shorter piece can sit in ElevenLabs' buffer while
the agent thinks). Text the phone sends while the Hook reads its settings is
kept. A reply with nothing to say (only code, say) ends with `done`; one past
ten minutes ends with the error `speech-limit`; a phone that stops reading the
audio (4 MB queued) is closed with `speech-failed`. `done` comes only after the
phone's own `done`: text-to-dialogue ends its socket after the text it had, so when
ElevenLabs finishes a socket early the Hook voices the rest on a fresh one,
replaying the words the ended socket never voiced (by its alignment), with the
alignment timed on from the audio so far; the phone needs no socket per paragraph.
A socket that ends before any audio falls back to Flash as above.

The key is this computer's ElevenLabs key (see [the ElevenLabs key](#the-elevenlabs-key)),
used only in the request to ElevenLabs and never returned, even in errors.

The voice is, in order: the request's own `voice` (an ElevenLabs voice id the
phone picked), this computer's setting, else River (calm, neutral). Set it with
`phren bridge speech-voice set <voice-id>` (`show` prints it, `clear` removes
it); it lives in `~/.local/share/phren/bridge/speech.json`, is read on every
reply (no restart), and install and update leave it alone. The old
`PHREN_SPEECH_VOICE` environment override is still read when nothing is
stored, and copied into the setting then; `phren bridge update` also moves it
from the LaunchAgent, and keeps every environment key it doesn't manage.
`GET /v1/speech/voices` (capability `speechVoices`) answers `{ voice, source,
defaultVoice, voices: [{ id, name, category?, description? }] }` from the
account's ElevenLabs voices, for the phone's picker. Failures answer JSON with a
`code`: `speech-unconfigured` (503, no key), `speech-unreachable` (502),
`speech-rejected` (502, key refused), `speech-quota` (402), `speech-voice` (502,
unknown voice), `speech-invalid` (400), `speech-busy` (429) or `speech-failed`
(502). ElevenLabs' own error text is not passed on. When the phone hangs up, the
ElevenLabs request is cancelled. Each call is billed to that ElevenLabs account.
When the route fails, or the phone is offline, the phone uses its best
installed Apple voice.

The helper exposes a private Unix socket, not a public HTTP port. SSH keys stay
in the iPhone Keychain. Images and activity remain local to the computer; see the
[protocol and storage limits](../packages/cli/src/bridge/AGENT_CONNECTIONS.md).


### Dictation through ElevenLabs Scribe

When the phone's Settings > Voice > Input is ElevenLabs Scribe, dictation goes
through the computer the chat is on. `WS /v1/speech/transcribe` takes 16 kHz
mono 16-bit PCM as binary frames and relays it to ElevenLabs' `scribe_v2_realtime`
model with voice-activity commits, using the same ElevenLabs key as
`/v1/speech`. The query can carry `language` (an ISO 639 code) and up to 50
`keyterm` values, the phone's project vocabulary. The Hook answers with text
frames `{"type":"partial","text":…}` and `{"type":"committed","text":…}`; the
phone's one text frame, `{"type":"commit"}`, commits what's left when the
person stops. Errors arrive as `{"type":"error","code":…,"error":…}` with fixed
messages (`transcribe-unconfigured`, `transcribe-rejected`, `transcribe-quota`,
`transcribe-busy`, `transcribe-limit`, `transcribe-failed`), never ElevenLabs'
own text. `{"type":"ready"}` says ElevenLabs answered and audio is flowing.
A socket lasts at most ten minutes. The Hook never closes it without saying
why: an `error` frame, or `{"type":"end","reason":…}` with `session-limit`
(the ten minutes ran out; open a fresh socket) or `upstream-closed`
(ElevenLabs hung up). The phone ignores frame types it does not know. The Hook advertises it as the
`transcribe` capability; each use is billed to that ElevenLabs account.

### The ElevenLabs key

Spoken replies and Scribe dictation use one ElevenLabs key per computer. The
Hook looks for it, per request, in this order:

1. `ELEVENLABS_API_KEY` in the Hook's environment. This is ElevenLabs' own
   variable, which its SDKs and the ElevenLabs MCP server (`elevenlabs-mcp`)
   read too.
2. `~/.local/share/phren/bridge/elevenlabs.json`, `{"apiKey": "…"}`, mode 600.
   Like `apns.json`, it is machine config: it never goes into the synced store,
   and a file other users can read is ignored.

The Hook runs as a LaunchAgent or systemd service and doesn't see your shell's
environment, so store the key in the file:

```sh
phren bridge speech-key set            # paste the key; it isn't echoed
printf %s "$ELEVENLABS_API_KEY" | phren bridge speech-key set
```

The key is read from stdin, never from the command line, so it stays out of
`ps` and shell history. To use one key for phren, the SDKs and an MCP server,
export `ELEVENLABS_API_KEY` in your shell profile and pipe it into
`phren bridge speech-key set` once, as above. `phren doctor` (the `speech-key`
check) and `phren bridge doctor` (`speechKey`) say whether this computer has a
key and where it comes from, without showing it. Neither route changes the
`speech` and `transcribe` capabilities: a computer without a key still offers
them and answers `speech-unconfigured` or `transcribe-unconfigured`.

### Conductor hand-off queue

`POST /v1/hand-off` takes `{target, text, deliveryId?, origin?}` and returns
`{ok, target, deliveryId, state, queued, delivered, deliveryUncertain?, error?}`.
`origin` is the sending session's full target, for a notice when the hand-off
fails or stays uncertain. A delivery sends no notice.
`POST /v1/hand-off/status` takes `{target, deliveryId}` and returns the same
record without sending input, even after the worker's pane closes. States are
`queued`, `delivered`, `uncertain`, and `failed`. A reused id with different
text or target is a 409. These routes require the conductor module. The phone
can show the queued message, then its confirmed or uncertain outcome by id.

The overview and `/v1/dispatch/workers` observations carry `stalled:true`,
`stalledSince` (ISO time) and `stallFor` (seconds) when both the screen and
transcript are unchanged while working for `PHREN_STALL_MS`.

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
Each computer's own Claude usage read gets at most 5 s, and this computer's read
runs beside its peers' (each peer has 10 s), so one slow computer never holds the
list. A computer whose read had not answered carries `usagePending: true`, and one
whose read failed carries `usageError`; its accounts are listed without room.
A computer too busy to say in time what it can run carries `harnessesPending: true`
and cannot be picked yet.
A Claude move to a peer whose usage is still pending is refused with 409 (try
again): without its room an exhausted login would look usable.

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
with `{slug, email?}` (`^[a-z0-9][a-z0-9-]{0,31}$`, lowercase, not `default`, not existing).
A slug that isn't one is refused with 400 and `suggestedSlug`, a valid one derived from
`email` when given (its user and the first part of its domain) or from the slug itself. It opens a new pane
running `phren bridge accounts add -- <slug>` and returns `{target, terminalOnly:true}`.
The target has server/workspace/tab/pane/source, with no invented conversation ID.
Open that pane's terminal view so the owner can complete the interactive Claude
login. Phren never types or forwards credentials. The single-login hint can also
offer this action.

Peer launches use `POST /v1/sessions/move/launch` with a stable brief/move ID and
the expected destination `computerId`; `GET` on the same route reads its placement.
The receiver persists an uncertain intent before creation and replays the saved
target on retry. A peer launch first pulls the canonical, owner-admitted source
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

### Session moves

With capability `sessionMove`, `POST /v1/sessions/move` takes
`{target, to: {harness, account?, model?, effort?}, mode?: "replace" | "new-chat", continuation?, id?, handoffTimeoutMs?}`
and answers once the move is checked and recorded, with `{ok, move}`. The
hand-off, exit and relaunch continue after the answer. `GET
/v1/sessions/move?id=<uuid>` returns `{move}`, and `GET /v1/sessions/moves`
the 50 most recent moves on this computer. A harness or account that is not
usable here is refused with 409 `harness_unavailable` or `account_unavailable`;
a pane already moving with 409 `move_in_progress`. The phone and desktop offer
only harnesses `/v1/harnesses` reports as usable, and follow a move by polling
its id. The record's fields and the steps are in docs/conductor.md.

`continuation` accepts `"saved-history"` for immediate continuation without an
outgoing-model call, or `"agent-summary"` to request an optional summary from a
healthy source. Omitted or `"handoff"` chooses automatically: an exhausted
source (account usage state or a quota error in its transcript) is skipped,
on this computer as well as a peer. Summary delivery failures, a session ending,
and timeouts fall back to saved history. Existing `"resume"` (Claude account
resume) and `"summary-by-target"` (peer continuation) retain their meanings.

Every cross-harness move saves a durable `conversation.md` beside its hand-off
before exiting the source. The Hook reads the full transcript (at most 64 MiB,
with a truncation notice), preserves the original request and recent exchanges,
and gives the destination a bounded excerpt with branch/HEAD, dirty files and
observed processes. The destination is told to read more history from the file
as needed and inspect its checkout before continuing. The conversation copy
keeps at most 2,000,000 characters, with omitted messages marked. A healthy
source's summary supplements this history. Failure to save context prevents
the source from being exited. Phones that omit `continuation` need no changes.

A move that changes nothing is refused with 400.

While a move is `handing-off`, its hand-off request waits for the agent's step
to end. The phone's "Stop <agent> and hand off now" sends the owner-only
`POST /v1/sessions/move` with `{id, interrupt: true}` (not a plain Escape on
`/v1/keys`). The Hook sends Escape to the old agent only while that request is
still held, not yet typed. The check runs under the same lock that types the
request, and under the move's own lock, which also ends its hand-off wait. So
the Escape stops the step, never the hand-off the agent then writes, and never
the exit or launch the move goes on to once the wait is over. It goes only for
a move this Hook is waiting on: one whose request reached the queue and is
still held there, so not after a restart, not before the request is queued,
not for a summary-by-target move, and not once the owner aborted. It goes only
to the agent the request is for: the same harness and terminal, and the
conversation the queued request follows. An agent whose conversation can't be
read is not taken for it. When the move then exits the old agent soon after
the interrupt, it waits a few seconds and looks again before sending its own
Escape. It answers
`{ok: true, interrupted: true}`, or `{ok: true, interrupted: false, state}` with
one of these `state` values:
- `idle`: the agent is on no step, so its request goes in without one.
- `typed`: the request is being or was typed.
- `writing`: the agent took it and is writing its hand-off.
- `finished`: the move is past its hand-off, or its request can no longer be
  delivered and the move builds a hand-off itself.
- `replaced`: the pane now runs another agent or conversation, which is left
  alone.

The Escape goes the way `/v1/keys` sends one: over a served OpenCode pane's
API, as a turn interrupt on a Codex pane the Hook runs on its own app-server,
else as the key. A question the Hook holds is declined first, and the turn is
still stopped: on a served OpenCode pane the decline is followed by an abort.
There is one Escape per move. A marker beside the move's record is written
before the key goes, so a crash in between counts as sent.

When the move stops waiting for the hand-off (the wait ran out, the wait
failed, or the owner aborted the move), it takes its request back while the
request is still queued. So the old agent, which a new-chat move leaves
running, is never later asked for a hand-off nobody reads; the row fails with
the reason. A request already typed is left alone. An interrupt that was
checking when the wait ran out still sends its Escape, though the move has
already gone on to build the hand-off itself. A second interrupt (a double tap, two at once)
answers `interrupted: true` without another Escape, which Claude and Codex
would take as "go back to an earlier message". An older message for the same
pane is still typed first. A Hook
without this answers 400 to `{id, interrupt: true}`; the phone then falls back
to a plain Escape.

`capabilities.moveConductor: true` advertises conductor moves alongside
`sessionMove` and `moveNewChat` in `/v1/health`. The old pane retains its role
until the new agent lands. Conductor moves always use `mode: "new-chat"` and
record `modeForced: "conductor"`, regardless of the requested mode. The old
chat stays running and open. Conductor moves are owner-only, using the same
request class as conductor start/make/stop. MCP agents, peer Hooks and scoped
keys are refused with 403 "Only the owner can move the conductor." Computer keys
are forced through `dispatch-scoped peer`, which stamps the request origin and
strips client-supplied origin headers; install/update migrates existing keys.
A checked role hand-over also re-points open
worker receipt origins, so returns and approvals reach the new conductor.
The launch prompt withholds conductor authority until the Hook confirms the
hand-over. The destination must be idle or working, fully linked, and its
brief must have a matching UserPromptSubmit acknowledgement within 30 seconds
after linking. The Hook sends a confirmation after commit or a failure prompt
on refusal; the move’s `notice` reports notification failures. Receipt readers
and late saves share the hand-over lock. Only dispatch operations already in
flight at completion inherit aliases; new dispatches keep their own origin,
and conductor changes invalidate aliases pointing elsewhere. An ordinary move
aborts if its source becomes conductor before exit or replacement. Copilot
cannot be a conductor.
A changed role refuses the hand-over without modifying it; other transfer
failures keep the old role and report `state: "failed"` with an `error`.
A status-save failure after role and routing commit reports `state: "moved"`
with a warning in `notice`. See [moving the conductor](conductor.md#move-a-session-to-another-agent).

`mode` defaults to `"replace"`: the old agent exits and the target replaces it
in place (or in an adjacent tab when its account needs a different shell).
With `capabilities.moveNewChat: true`, apps may send `mode: "new-chat"`, for
example when switching from Claude to Codex, OpenCode or Copilot. The Hook asks
for the same hand-off, retaining the transcript fallback, and launches a new
tab/pane in the same project folder through the launch-brief path. The old
agent stays running. The first prompt carries the goal, current state, branch,
open/changed files and next steps, plus a `Previous chat` section with its title
and full JSON target `{server,workspace,tab,pane,source,session}` for app links.
Open files come from the agent's note; the Hook also appends observed Git changes.
A long note is supplied by a hand-off file referenced in the first prompt.

The finished `{move}` has `mode: "new-chat"`, `placement: "adjacent-pane"`,
`target` naming the new chat, `handedOffTo: {target}` and
`handedOffFrom: {target: <old target>, title: <old title>}`. Polling
`GET /v1/sessions/move?id=<uuid>` returns that record when the launch lands.
Overview tab and pane rows for the old conversation show `handedOffTo: {target}`
and a title ending in ` (handed off to <harness>)`; rows for the new conversation
show `handedOffFrom: {target,title}`. These annotations use the move record and
match the conversation, so a later chat in the old pane does not inherit them.
A failed launch leaves the old chat running without a hand-off annotation.
If the harness starts but delivery of its first prompt throws or is refused,
the move is `failed` with an `error` explaining that the new chat started but
did not receive the hand-off. The launched pane is left open, its location is
kept in `paneTarget`, and the old chat gets no hand-off annotation.

A new chat without a conversation id remains in `state: "linking"` while the
Hook probes on its existing poll tick for up to three minutes. Once identified,
`target` becomes the full conversation target and both hand-off links are recorded.
If identity never arrives within that window, the move settles as `moved` with
`linkPending: true` and a `notice` explaining that the conversation link is pending.
`target` retains the starting target when supplied by the launcher; `paneTarget`
always names the launched pane as `{server,workspace,tab,pane,source}`. The new
row's conversation link remains unavailable until identity has been resolved.
This option adds no CLI flag or store format change.

### Worker report and finish contract

With the conductor module enabled, health capabilities `queuedHandOff`,
`workerReports` and `ownerInbox` are true. Older Hooks omit them. The phone must
check the relevant capability before offering the new surface. The same module
gate adds `ownerInboxClose` (the signed close route) and `ownerInboxPush` (the
`ownerInbox` push kind) when `ownerInbox` is true.

- `GET /v1/dispatch`: `{dispatches,total,truncated}`. `dispatches` holds the
  receipts with the newest activity (the later of a return and the last
  update), newest dispatch first: 20 by default, `?limit=1..1024` for more,
  and never more than 262,144 bytes of receipts. `total` counts the whole
  ledger. `?id=<dispatch id>` answers with that one receipt, or none, wherever
  it sits in the ledger. A phone that wants the latest dispatch or return for
  a card should send `limit=1`. Hooks up to 0.3.87 ignore both parameters and
  send every receipt, a megabyte once the ledger holds a few hundred.
- `POST /v1/dispatch/close-self` accepts `{origin:{server,workspace,tab,pane},dispatch?}`
  from an agent closing its own pane. The CLI command is `phren dispatch close-self`.
  Codex supplies `thread` from `CODEX_THREAD_ID` or `CODEX_SESSION_ID` and
  `pane` from `HERDR_PANE_ID` when available. If the full origin is missing,
  the Hook requires a unique matching conversation. A dispatched Codex worker
  sends the close request with that prompt's observation to the receipt owner.
  The CLI supplies `PHREN_DISPATCH_ID` when present, and the Hook can also identify a
  dispatch from the turn record or a matching local receipt. The Hook anchors a
  deferred close to the terminal, conversation and prompt recorded when the
  request arrives. OpenCode uses the busy timestamp for its prompt. A new prompt
  or conversation cancels the close. The Hook rechecks the binding and idle
  status after gathering turn evidence and holds the hand-off queue guard through
  closure. Background tasks, child agents and queued hand-offs keep the pane open
  while the Hook rechecks, for up to ten minutes.

  A dispatched pane answers `{ok:true,closed:false,pending:true,dispatch}`. The
  conductor can close it after reading the done return. With a verified prompt,
  the local fallback also rechecks every 15 seconds and can close once the local
  receipt records a done return for that turn. A pane without a dispatch answers
  `{ok:true,closed:false,pending:true}` when the Hook can verify its conversation
  and prompt. Otherwise it stays open and answers `{ok:true,closed:false}`. The
  same response applies to a pane already gone. The Hook records a successful
  close as intentional so it does not produce a gone return.
- `POST /v1/dispatch/report`: `{origin:{server,workspace,tab,pane},prs:[{url,repo,branch,tests,notes?}],dispatch?}`.
  The Hook resolves the live conversation, requires its submitted turn record,
  and returns `{ok:true,target,prs}`. Without that record, `dispatch` (the
  worker's `PHREN_DISPATCH_ID`, sent by the tool and CLI) is enough when this
  Hook saw that brief arrive in the same pane and conversation; the report then
  belongs to the current turn. A missing or changed binding is a 409.
  Done worker observations and returns include `prs`. The evidence is limited
  to 16 entries and 24000 UTF-8 bytes total.
- `GET /v1/conductor/integrator`: `{integrator:{computer?,target}|null}`.
  `POST` on the same path accepts `{integrator:{computer?,target}|null}`.
  The target is a complete live session target. Dispatch can set its own
  `integrator` override. Forwarded receipts have
  `integratorDelivery:{deliveryId,state:"pending"|"queued"|"delivered"|"uncertain"|"failed",at,integrator?}`.
- `POST /v1/dispatch/close`: `{target,dispatch,turn}`. `turn` is the done
  return's opaque fingerprint. It returns `{ok:true,closed:boolean}`; true may
  carry `replayed:true`. The route rechecks the ended turn, terminal, current
  status and pending hand-offs. False means the worker has resumed or cannot
  safely close. An unreachable Hook leaves the sender's close request pending.
  A recovered Codex completion requires a fresh matching transcript timestamp.
  Explicit remote cancellation uses `{target,dispatch,cancel:true}` and requires
  a matching launch arrival and live conversation on the worker computer.
  It never closes another pane in the same tab.

### Owner inbox phone contract

`GET /v1/owner-inbox` or `POST /v1/owner-inbox` with `{action:"list"}` returns
`{ok:true,items:[Item],unreachable:[{computer,error}]}` across linked computers.
`GET ?local=1` reads only this Hook (used by peer aggregation, no recursion).
`includeResolved=true` in GET, or `includeResolved:true` in POST, includes history: every manual item, and automatic ones resolved in the last 14 days.
`issues=1` asks for an item's issue link as a field.
A linked computer name in a POST list reads only that Hook's inbox.

`Item` is `{id,kind:"manual"|"needs-you"|"blocked",title,state:"open"|"resolved",
createdAt,updatedAt,inboxComputer,project?,computer?,target?,dispatch?,actionId?,
source?,live?,resolvedAt?,resolution?,command?,pr?,issue?,key?,paste?}`. All times are ISO timestamps. `target`
is a full session target or a starting target for a startup dialog. `id` is a
UUID; `source` is opaque. `inboxComputer:"local"` means the connected Hook owns
it; another name means send the action to that Hook. `computer` describes the
worker, which can differ from the inbox owner.

`issue` is the forge issue the row carries out, `domain/owner/name#N` (at most
300 characters). It is stored only as `" (issue: <ref>)"` appended to the row's
title, so a Hook or phone from before it existed still reads every stored row
with its strict item schema. A linked title is stored whole and never trimmed:
an add whose title does not fit beside the link (500 characters together) is
refused with 400 `Title too long with an issue link: shorten it to N
characters.` A reader that asks for the field (`?issues=1`, on a read or a
write) gets the plain title and `issue` instead; every other reader gets the row
as stored.
Send the flag in the query, not the body: a Hook that predates the field refuses
a body key it does not know and ignores the query flag. The suffix is applied
once, so an add that repeats a row already carrying the link writes nothing.

Add accepts `{action:"add",title,project?,id?,computer?,command?,pr?,issue?,key?,blocks?}`.
Resolve accepts `{action:"resolve",id,resolution?,computer?,ifUpdatedAt?}`.
Both return `{ok:true,item}`. `computer` routes to the named linked Hook. Omit
it for local. Remote responses include the row's `inboxComputer`. The generated
`paste` uses the owning Hook and sends the row's `updatedAt` as `ifUpdatedAt`
after the command succeeds. An `ifUpdatedAt` mismatch returns 409 and a missing
resolve id returns 404. Resolve changes only inbox state.

`blocks:true` says work is stopped until the owner acts. An add that omits it
keeps what is stored; `blocks:false` clears it. An open manual item that does
not block is resolved as `expired: nothing happened in 14 days` once 14 days
pass with no change and no repeated add; a repeated identical add restarts
the 14 days without changing `updatedAt`. Sending `blocks` to another Hook
needs `capabilities.ownerInboxRules` there (409
`owner-inbox-rules-unsupported` otherwise). Only blocking manual items alert.

`rules=1` on a read or a write (a query flag, like `issues=1`) adds two fields.
`blocks:true` marks a blocking manual item. `also:[{id,updatedAt,inboxComputer,title}]`
lists the other open manual items about the same issue, which the read then
leaves out: one row stands for each issue, the newest, and it blocks when any
of them does. An item is about an issue when it carries the link, or when its
title opens with `name#N` or `owner/name#N`. Close each `also` row on its own
Hook with its own `updatedAt`. Readers that omit the flag get every row and
neither field.

Adds match open manual items by normalized PR, `key` or issue link. An add may name a
resolved manual id with changed fields to reopen it. Writes that match
different items return 409. Identical adds and resolves without a precondition
are idempotent. To send `command`, `pr`, `key` or `ifUpdatedAt` to
another Hook, its `/v1/health` must advertise `capabilities.ownerInboxActions`;
an `issue` needs `capabilities.ownerInboxIssues`.
An older Hook still accepts legacy adds and resolves. Requests with new fields
return 409 with `code: "owner-inbox-actions-unsupported"` (or
`"owner-inbox-issues-unsupported"` for the issue link).

`compact=1` on either read form (the aggregate or `?local=1`) answers each item
with only `{id,title,kind,state,createdAt,updatedAt,inboxComputer?,project?,
computer?,target?}`, plus `issue?` when the reader also sent `issues=1` and
`blocks?` and `also?` when it sent `rules=1`.
The aggregate always carries `inboxComputer`. The flag is
forwarded to peer reads and the aggregate is projected again here, so older
peers that ignore it still answer safely. A compact peer read also carries
`reconcile=1`, which adds `live`, `source` and `actionId` so the reading Hook can
filter and dedupe before it strips them again; a phone never receives those
keys. Compact peer reads use a six-second deadline, so one slow Hook lands in
`unreachable` while the other sections stay. Full reads and history keep their
current shapes.

`POST /v1/owner-inbox/close` takes the strict body
`{"id":"<uuid>","ifUpdatedAt":"<exact wire string>","decision":"resolve|dismiss"}`
and answers `{ok:true,item}` with the stored item and `inboxComputer:"local"`.
`issues=1` on the route peels the issue link off that item's title into `issue`
and answers the plain title, like every other inbox read; without it the item is
the stored row, link in the title. The decision body never carries `issues`, so
a Hook that predates the field still reads it.
Send it to the Hook that owns the row. The id matches case-insensitively, since
a legacy add may have kept an uppercase UUID; two stored rows that differ only
by case are ambiguous and answer 409. An unknown id is 404; a changed revision
or an already closed row is 409. Resolve means handled, dismiss removes the row
from the shared list for everyone reading that Hook; both set `state:"resolved"`,
bump `updatedAt`, and record `resolvedAt` and `resolution:"done"|"dismissed"`.
Neither action answers a question, changes an approval, runs housekeeping, and a dismissed live wait stays suppressed until that wait
ends. The route requires a valid paired-phone signature from its first request
(`capabilities.ownerInboxClose`), accepts no terminal confirmation, and refuses
a peer origin; a linked-only computer is listed through the aggregate but needs
phone pairing for actions and pushes. It is gated by the conductor module like
the rest of this contract.

### One-tap actions

With `capabilities.inboxActions: 1`, `actions=1` on a read (it includes
`issues=1` and `rules=1`) adds to each row:

- `recommendation`: one sentence, at most 200 characters.
- `action`: `{kind,label,confirm?}` plus `text` and `session` for `reply`, `url`
  for `open`, `command`, `folder` and `computer:{id,name}` for `run`, and
  `decision:"approve"` for `approve`. `label` has at most 24 characters.
- `question`: what the agent asks in its own chat, while it waits:
  `{toolUseId,questions:[{question,header?,multiSelect?,kind?:"text",options:[{label,description?}]}]}`,
  with one to eight questions of at most 12 options. Labels are whole, descriptions
  are cut at 300 characters, and `kind:"text"` takes a typed answer. Answer with
  `POST /v1/questions/answer` on the Hook that owns the row, with the row's
  `target`, `toolUseId` and `questions`; 409 means it was answered or changed, and nothing
  was sent. Such a row has no `action`. `updatedAt` does not tell one question
  from the next, so compare the whole `question` before answering. A row without
  it, also from an older Hook, is answered in the chat.
- `category`: `owner`. Rows about the machine itself are left out.
- `blocking`: how many of the row's items have work stopped on them.
- `issue`: `{repo,number}` in place of the link.
- `actionState` (`running`, `done` or `failed`), `actionStartedAt` and
  `actionResult` (at most 2,000 characters) after a tap.

`approve` appears only while the approval is still open on the Hook that answers.
An add takes `recommendation` and `suggest`, the same action without the fields
the Hook fills in.

`POST /v1/owner-inbox/act` takes `{id,ifUpdatedAt,tap,action,confirmed?}`, where `tap`
is a new UUID for each tap and `action` is the row's `action` exactly as it was
shown, every field unchanged. The signature so covers the command, folder and
computer the owner saw, and the Hook runs only that. It answers `{ok:true,state,result?}`. It needs the
phone's signature like a close, and goes to the Hook that owns the row. The same
`tap` again gets the first answer, also after a Hook restart. These answer 409 and
do nothing: a changed or handled row, `action-changed` (show it again), `confirm-required` (send `confirmed:true`
after asking), `already-running`, `no-action`, and `no-longer-waiting`, which
also takes the row off the list. A command still running after two seconds
answers `running`; `WS /v1/overview?inboxActions=1` then sends
`{type:"inboxActions",rows:[{id,actionState,actionStartedAt,actionResult?}]}`.

`POST /v1/owner-inbox/reopen` takes `{id,ifUpdatedAt}`, signed the same way, and
puts a closed row back with its action.

Each Hook sends Inbox alerts for rows it owns: manual adds accepted by that
Hook, prompts from its panes and sessions, dispatch returns for workers running
on that Hook, and its housekeeping and machine-health warnings. The Hook where
the worker runs owns the ask. Mirrored returns on a dispatching Hook appear only
in the Inbox list when the worker runs on a peer. Rows from the synced Phren
store, also appear only in the
list. Alert eligibility is independent of peer names and versions. Retries use
the row's collapse ID, `inbox-<id>`.

The follow-up phone screen should show one open list with source, project,
computer, question and a link to `target`; show unreachable computers as
unknown. A Done action sends resolve to `inboxComputer`, with optional notes.
Keep permission and question answers on their existing routes. Automatic items appear only while verified live; answered questions and ended
or closed sources resolve on reads or within the five-second activity tick.
Repeated observations update the same item per pane, session and question.
Manual items also resolve on a merged or closed GitHub or gitboy PR. GitLab merge-request links are for reference. Evidence of unmerged closure must be fresh for the item's latest edit. Show history on demand,
retain ids across retries, and refresh after actions. On upgrade, stale automatic
items resolve with `stale: source gone`; an unreachable worker is hidden as
unverified rather than resolved. No phone UI changes are included here.

## Store directory

`GET /v1/store/directory` lists available stores, their project names, and the portable repository identities used for store pulls. `GET /v1/tasks/stores` is a read-only alias kept for older phones that verify the store before reading finding freshness. Both paths return the identity flags older phones decode (`identityReady` and `ambiguous`), with `metadataWritable: false`. `remote` is `{ host, repository }` of the store's remote on any Git host, without credentials: two computers hold the same store when its `id` or its `remote` is the same. When two stores have a project of one name, `GET /v1/projects/:project/memory` and `/memory/search` take `?store=<id>`; the restricted `gitboy-read` key cannot send it.

## Issues from the phone

With `capabilities.issues: 1` the Hook serves the owner's forge issues from its
memory stores. All routes are owner-only: a peer computer and an agent's MCP
call are refused with 403, and the five writes also require the paired phone's
owner-proof signature from the first request (`owner-proof.ts`). The service
behind them is `packages/cli/src/forge/`; the Hook only shapes requests and
answers. See [Issues](issues.md) for repository selection, Gitboy and GitHub
credentials, and claims.

| Route | Inputs | Answer |
| --- | --- | --- |
| `GET /v1/issues` | `repos` (repeatable or comma-separated), `state` (`open` default, `closed`, `all`), `assignee` (`me` or a user), `label`, `search`, `limit` (1-200, default 50) | `{issues, errors, truncated}` through the same bounded fan-out as the CLI: up to four repositories at a time, typed per-repository failures in `errors`, and only issue rows. When all repositories fail the response has a forge error status plus `errors`. |
| `GET /v1/issues/item` | `repo`, `number` | `{issue}`, with the full body. |
| `POST /v1/issues/create` | `repo`, `title`, optional `body`, `checklist` (strings), `labels` | `{ok:true, issue}`. |
| `POST /v1/issues/edit` | `repo`, `number`, optional `title`, `body`, `checklist` (`{text,done}`), `addLabels`, `removeLabels`, `state` | `{ok:true, issue}`. |
| `POST /v1/issues/comment` | `repo`, `number`, `body` | `{ok:true, url}`. |
| `POST /v1/issues/claim` | `repo`, `number`, optional `computer` (defaults to this computer) and `release` | `{ok:true, issue}`. |
| `POST /v1/issues/close` | `repo`, `number`, optional `comment` | `{ok:true, issue}`. |

Without `repos`, a list covers every project in every store this Hook reads
whose repository resolves (`repoForProject`, the same checkout lookup as the
code index); that set is cached for five minutes. A project takes its
repository from `issues:` in its `phren.project.yaml`, else its checkout's
`origin`, preferring a `gitboy` remote for a GitHub origin.

List responses, including errors, are capped at 256 KiB of serialized JSON.
Bodies show up to 2,000 characters and checklists show up to 16 KiB per row.
A row carries `truncated: true` when either was shortened. Use
`/v1/issues/item` for the full body and checklist. The top-level
`truncated: true` indicates that rows or error details were cut.

Forge failures carry a stable status and a `forge-<code>` code: `auth` is 502,
`not-found` 404, `forbidden` 403, `rate-limited` 429, `unavailable` 503 and
`invalid` 400. Claim conflicts return 409 with `forge-conflict`. A malformed body or query is 400. The route never returns a
token or a forge response body.

## Schedule editing

All schedule routes use authenticated JSON `POST` requests:

| Route | Body and response |
| --- | --- |
| `/v1/schedules` | `{}`; returns `{ computer, timeZone, schedules }`, including each schedule's stored `updatedAt`. |
| `/v1/schedules/update` | `{ project, id, expectedUpdatedAt, changes }`; returns `{ ok: true, schedule }` after a locked merge and atomic write. |
| `/v1/schedules/run` | `{ project, id, expectedUpdatedAt? }`; returns `{ ok, run, runs }`. |
| `/v1/schedules/history` | `{ project?, id?, limit? }`; returns `{ runs }`. |

`capabilities.scheduleUpdate: true` advertises the update route when the schedules
module is enabled. Clients should use their legacy edit path on older Hooks.
`expectedUpdatedAt` is the per-schedule timestamp from `/v1/schedules`, with
an ISO 8601 time zone; the exact stored string must match, including all
fractional digits. New revisions use canonical UTC form
(`YYYY-MM-DDTHH:mm:ss.sssZ`). A mismatch returns HTTP 409
with `{ error, schedule }`, where `schedule` is the current stored definition.
A missing project or schedule returns 404. Invalid body fields, types, or merged
schedule validation return 400 with `{ error }`. These failures write nothing.

`changes` accepts `name`, `prompt`, `enabled`, `computer`, `harness`, `model`,
`account`, `notify`, `projects`, `session`, `every`, `at`, `days`, `interval`,
`once`, and `cron`. Only supplied keys change; unknown stored keys remain.
`null` removes optional fields, but cannot remove a required field, including
one required by the selected timing form. Identity and timestamps are not
editable, and unknown request keys are refused. For example:

```json
{"project":"acme","id":"7f3a2c1d","expectedUpdatedAt":"2026-09-20T21:00:00Z","changes":{"enabled":false,"model":null}}
```

The Hook reads fresh under the CLI schedule writers' lock, validates the merged
schedule, assigns a new `updatedAt`, and writes atomically. See
[scheduled prompts](schedules.md#hook-routes) for timing and serialization details.

## Instant sync from gitboy pushes

This is off by default. Configure the receiver only on the computer running
both gitboy and the Hook. Create `<bridge>/gitboy-webhooks.json` (normally
`~/.local/share/phren/bridge/gitboy-webhooks.json`) with mode **0600**, then
restart the Hook:

```json
{
  "listenPort": 47392,
  "stores": [
    {
      "storeId": "1234abcd",
      "owner": "alice",
      "name": "memory",
      "branch": "main",
      "secretFile": "gitboy-memory.secret"
    }
  ]
}
```

Use the store's portable primary ID from its own `stores.yaml`. A local
attachment ID from `phren store list` is also accepted in this computer's receiver
config and translated to that portable ID for peer nudges. `secretFile` is an absolute
path or a path relative to the private bridge directory; it must be a private
regular file (0600), with the secret as text (surrounding whitespace is removed).
Alternatively, supply `"secret": "your-webhook-secret"` in the config, using
exactly one of `secret` and `secretFile`. Keep both files on this computer,
outside the synced store. Invalid or unsafe config leaves the receiver disabled.
Remove the config and restart to turn it off.

In gitboy's repository webhook settings:

- URL: `http://127.0.0.1:47392/gitboy/push` (use your configured port).
- Add this destination computer to gitboy's `GITBOY_WEBHOOK_ALLOWLIST`.
- Secret: the same signing secret configured above.
- Events: **push**.
- Branches filter: the configured store branch, such as `main`.

The listener always binds to `127.0.0.1`. It accepts bodies up to 1 MiB with a
five-second body deadline and verifies `X-Hub-Signature-256` over the exact bytes
against every configured secret before parsing JSON. Unknown repositories and
invalid signatures both receive the same empty 401 response. Requests must have
Host `127.0.0.1:<port>` or `localhost:<port>`, Content-Type `application/json`
(optionally with a charset), and no Origin or Sec-Fetch-* headers. This endpoint
is for gitboy's server, not browser pages.
Recent `X-Gitboy-Delivery` IDs and SHA-256 digests of authenticated bodies are
deduplicated in memory (reset on Hook restart); changing the unsigned delivery
header cannot replay a remembered body.
A matching delivery receives 202 promptly while sync continues in the background.
Other verified Hooks in this computer's private `hooks.yaml` get nudged over
pinned SSH through `POST /v1/store/pull-now` with
`{ "storeId": "1234abcd", "repository": "alice/memory", "branch": "main" }`.
The ID comes from the store's own `stores.yaml`, not the machine-local attachment
entry. The repository is a lowercase `owner/name`; SSH and HTTP remote URLs
resolve to the same repository path. Each peer checks that portable ID, repository
and upstream branch against its local checkout. The primary checkout always uses
this computer's configured store root, even if synced metadata names another path.
Missing or mismatched stores return 404 without details.
Owner requests are also allowed; scoped gitboy keys and agent requests are refused.
Peer fan-out and local pulls each coalesce to one pending round per store, with
at most one start every ten seconds. Busy Git operations (including index locks
and merge state) get three pull attempts at 0, 10 and 30 seconds; the Hook never
clears another operation's state. Polling remains the fallback after that budget
or if a peer is offline or a delivery fails.
`GET /v1/health/details` reports `gitboyWebhooks`: configured/listening state,
port, and last delivery time/outcome, without secrets or payloads.

### Browser watching and owner help

Browser producers and `phren browser ask` connect over a private Unix socket on macOS/Linux and a named pipe scoped to the Hook root on Windows.

Run `eval "$(phren browser env)"` in bash or zsh before launching Playwright Chromium to watch it from the phone, including in sessions started before the Hook update or outside the Hook. The command prints quoted exports and appends to existing `NODE_OPTIONS`. `--session <name>` overrides the inherited `PHREN_BROWSER_SESSION`, Herdr pane id, tmux pane id, or `manual-<parent-pid>` fallback, in that order. `--json` prints only the environment object; for fish use `phren browser env --fish | source`.

Bun 1.4.2 was checked locally: it ignores `NODE_OPTIONS --require`, accepts [`BUN_OPTIONS --preload`](https://bun.sh/docs/runtime/environment-variables), and loads this CommonJS shim, but bypasses the shim's `Module._load` interception. Bun setup is opt-in per runner: use `bun --preload '<shim>' scripts/page-review/run.mjs` with the path printed in the comment lines from `phren browser env`. The shared pane environment and shell exports leave `BUN_OPTIONS` untouched. Bun runners must explicitly attach each page after creating it:

```js
import shim from "<shim>"; // The absolute phren-playwright.cjs path in env output.
const page = await browser.newPage();
await shim.initPage({ page });
```

The Bun probe verified preload handling and `initPage` instrumentation against a browser fixture; real Chromium streaming under Bun remains unverified. Newer Bun versions may behave differently. Preloading alone does not enable automatic watching on the verified version.

The prompt hook offers the eval command once per session when a prompt mentions Playwright, browser, UI walk or screenshot, the Hook's `browser.sock` exists, and the session has no `PHREN_BROWSER_SOCKET`. Low/off proactivity or `PHREN_BROWSER_WATCH=0` suppresses it. Bun prompts also receive the explicit attach hint. Running eval affects subsequent commands and their children; it cannot change an already running agent or sibling subagent's environment.

Live session rows in `GET /v1/workspaces` (single-agent tabs), `WS /v1/overview` and the pane list include optional `browserWatch: "on" | "off" | "unknown"`. This reports environment readiness, not a connected browser. Successful Hook launches are remembered by PID, terminal, harness and conversation; replacement retires that evidence. Otherwise Linux reads an already resolved agent PID's `/proc/<pid>/environ` asynchronously and caches it for 30 seconds. Missing socket/session/preload or an explicit watch opt-out is `off`; unreadable environments, pending probes and sessions without a cheap PID are `unknown`. macOS adds no `ps` subprocess to the list path, so pre-existing sessions generally remain `unknown`. No environment contents are returned.

Use `phren browser ask "Log in" [--browser <id>] [--timeout <seconds>]` to request owner help and wait (default 900 seconds); it prints one outcome line and exits 0 after take + release, or 1 on timeout, browser end, cancellation, or no live browser.

The phone explicitly takes control, can take over from another device, and releases with Done; disconnect or 120 seconds without input also releases it. Hook browser rows include `control: {held, since}` and `help: {reason, t} | null`. Recordings retain take, release, and help handoffs in `meta.handoffs`. Input applies to the streamed page, is limited to 60 messages per second and 1000 characters per text message, and uses normalized frame coordinates. Only Chromium supports input. A new help request for the same browser supersedes the previous request with a timeout outcome.

### Commands, paste and recording in the live view

`WS /v1/browsers/stream` says in its `start` message what the browser can do:
`can: ["nav", "paste"]` and `pasteMax: 32768`. Both are missing when the program
started with an older preload, and from an older Hook. Only the connection that
holds control may use them, and they count as input for the 120 seconds.

- `{"type":"nav","id","action","url"?}` with `open`, `back`, `forward`, `reload`
  or `stop`. `url` is a complete http or https address of at most 8192
  characters without a name or password; the Hook does not guess a scheme.
- `{"type":"paste","id","page","text"}`: at most 32,768 bytes as UTF-8, whole or
  refused. `page` is the page the person saw. Enter is never pressed.
- Each is answered once with `{"type":"result","id","ok":true}` or
  `{"ok":false,"code"}`: `take-control`, `bad-address`, `no-history`,
  `load-failed`, `stopped`, `no-page`, `page-changed`, `too-long`, `busy` or
  `unknown` (it may have arrived). A command that still waits when control is lost is
  dropped and answered with `take-control`. Taps and typing that a busy page has
  not taken a second after control ended are dropped too.
- `start` and `page` carry `loading`, `canGoBack` and `canGoForward`.

`control` messages carry `recording: {state, reason}`: `on`, `paused`
(`password`, `paste` or `unknown`) or `off`. After each picture the preload
looks where the focus is, through frames of other sites too, and a picture is
kept only when the looks before and after it found the same document without a
password field in focus, also between the two. Fields marked `current-password`,
`new-password` or `one-time-code` count as well. Once text was entered into any
of them, or into a part of the page the look cannot see into, nothing more is
kept until the page moves on, whatever the page then shows. When the look fails,
or the preload is older, nothing is kept.

A paste pauses the recording of that browser before the text leaves the Hook.
It goes on once control is handed back and every page has left the document that
got the text; going back to it, or reloading it, pauses again. A paste answered `unknown`
is withdrawn and keeps the pause until the page answers. Once a person typed or
pasted from the phone, the recording and the browser agent's audit keep only the
site of an address. The text itself is written nowhere. Phren cannot keep it from the program that
owns the page, or from the picture when a later page shows it again.

### The owner's own browser

`GET /v1/browser/owner` answers with the browser module off too, so the phone can
say what is missing: `{ready, missing: [{code, fix}], state, startedAt, closesAt,
idleMinutes, lastError}`. `code` is `module-off`, `restart-needed`,
`playwright-missing` or `browser-missing`. `POST /v1/browser/owner` with
`{"action":"start"}` or `"stop"`, and `WS /v1/browser/owner/stream`, need the
phone's signature from the first request; the stream's is checked before the
upgrade. It is the same live view with no `browser` parameter. A start may name the
page size in points, `"viewport": {"width": 402, "height": 700}`, whole numbers
from 320 to 1400 (else 400 `bad-viewport`); without it the page is 820 by 1180.
A running browser keeps its size, which the status names in `viewport`. Its
pictures have twice the points, at most 1600 pixels per side. The capability is
`ownerBrowser: 1`. See [browser-agent.md](browser-agent.md#the-owners-own-browser).

## Lists and chats open from memory

Finding out what a computer's panes show takes several questions to the
terminal server and, on a Mac, a process per pane. Under load that is seconds,
so nothing a person opens waits for it:

- `GET /v1/workspaces` builds a new list, and answers with the last one when
  that is not ready within `PHREN_OVERVIEW_PATIENCE_MS` (40 ms). The new one is
  there for the next request. `WS /v1/overview` sends the last list first and
  the new one when it is built, if it differs. A list older than 90 s, or from
  before a pane was opened, closed, moved, renamed or answered, is never sent;
  nor is one from when other approvals, questions or dialogs were open than the
  Hook knows of now. For 12
  hours after someone looked, the Hook rebuilds the list every 30 s.
- `WS /v1/transcripts` sends the first page at once when the Hook saw that
  conversation in that pane within the last 12 s, and checks the pane right
  after; a pane that holds another conversation closes the stream. Anything
  that types into a pane, and the first frame of `WS /v1/status`, is checked
  before it happens.
- A chat opens from the end of its transcript, whatever its size. Where its
  lines start is kept in `transcript-positions/` for each conversation over
  8 MB, and used after a restart when the file is still the same one and reads
  the same where the positions end; otherwise the lines are counted again.
