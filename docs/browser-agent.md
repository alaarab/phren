# Browser agent

Status: shipped (browser host, guarded tools, credential bridge, task inbox, live view and proactive checks). Tracked in [#1132](https://github.com/alaarab/phren/issues/1132).

Phren does everyday tasks for you in a browser you own: check an order, renew a
library book, fill in a form, collect a bill. It runs on one of your own
computers, in a dedicated Chromium profile that stays signed in to your
accounts. Any harness Phren supports drives it (Claude Code, Codex, OpenCode,
`phren agent` with a local model). Changing the model changes nothing else:
the browser, the guardrails, the tasks and their history all stay on your
machines and in your Phren store.

This note covers the architecture, the threat model and the guardrails. Each
build step below lands as its own pull request.

## Pieces

```
 phone app ──(task, live view, confirm)──▶ Hook ◀──(MCP / CLI)── agent (any harness)
                                            │
                                            ├─ browser host: persistent Chromium profile, CDP over a pipe
                                            ├─ action layer: site policy, sensitive-action check, redaction, audit
                                            ├─ credential bridge: password-manager CLI, per fill
                                            └─ BrowserRegistry: screencast, take-over, help requests (exists today)
```

### Browser module

The browser agent is an optional module, `browser`, which requires `hook` and is
off by default (`phren modules enable browser`). Enabling it installs
`playwright-core` beside the Hook, the way `@phren/code` is resolved
(`src/modules/code-package.ts`), and uses an installed Chrome or Chromium, or
downloads Chromium for Testing with `phren browser install`. Nothing about the
browser loads for people who never enable it.

### Browser host

The Hook launches and supervises one browser per profile:

- `chromium.launchPersistentContext(<bridge>/browser/profiles/<name>)`, the
  directory created `0700`. The profile keeps cookies and sign-ins between
  tasks. The default profile is `default`; more profiles are for separate
  identities, not for parallel tasks.
- CDP runs over a pipe (`--remote-debugging-pipe`, Playwright's default for a
  persistent context), never a TCP debugging port. No other process can attach
  to the browser; every action goes through the Hook.
- Started on the first action, closed after 10 idle minutes, restarted after a
  crash with backoff (at most 3 restarts in 10 minutes, then it stays down and
  says why). A second Hook or a stale lock on the same profile is refused.
- Headed by default on a computer with a display, so you can see it; headless
  where there is none. One host per computer by default, to stay within the
  computer's heavy budget.
- The host registers its pages with the Hook's existing `BrowserRegistry`, so
  live view, take-over and recordings work as they do for any watched
  Playwright browser ([Browser watching](phren-hook.md#browser-watching-and-owner-help)).

### Browser tools

Agents act through Hook routes (`POST /v1/browser/act`), exposed two ways:

- MCP tools in Phren's server, in the `browser` module: `browser_open`,
  `browser_read`, `browser_click`, `browser_type`, `browser_fill`,
  `browser_screenshot`, `browser_download`, `browser_tabs` and
  `browser_login` (credential bridge); later `browser_ask` (owner help: a
  CAPTCHA, a second factor). Every MCP-capable harness gets the same tools,
  listed in the `core` profile once the module is on.
- A CLI, `phren browser do <op> --json`, for harnesses with a shell but no MCP.

The MCP tools are thin clients; all checks run in the Hook. `browser_read`
returns the page as text: headings, text, links and form controls, each
control or link tagged with a short ref (`[e12]`) that `click`, `type` and
`fill` take. Refs are valid until the page changes; a stale ref is an error,
not a guess.

### Credential bridge

A `CredentialProvider` interface with a small set of adapters for
password-manager CLIs, plus a generic command adapter (a command you configure
that prints `{"username", "password", "totp"?}` for a site). `browser_login`
names a site; the Hook fetches the entry at that moment, fills the fields
itself and discards the values. The agent sees only `filled: username,
password` or an error. Unlocking the manager stays the manager's business; when
it needs you, the request goes to your phone.

Set it up with `<bridge>/browser/credentials.json`:

```json
{ "command": ["/path/to/login-for-site", "{host}", "{account}"], "timeoutSeconds": 60 }
```

The command runs without a shell; `{host}`, `{url}` (origin and path) and
`{account}` are filled into its arguments. It prints one JSON object,
`{"username": "…", "password": "…", "totp": "123456"}` (`username` and `totp`
optional) or `{"error": "why"}`. Its stderr is never read. Usually it is a
few lines around your manager's own CLI. The host is always the open page's
host, never a site the agent names, so a login only ever goes to its own site;
logins fill only on https pages. Filled fields are hidden from `browser_read`
and masked in screenshots. A form that looks like more than a sign-in is not
submitted by `browser_login`.

### Task inbox and returns

From the phone you send a browser task ("check whether my prescription is
ready") to the computer that hosts the browser: `POST /v1/browser/tasks`
`{ task, harness?, model? }`, or `phren browser task "<task>" [--harness
<h>]` on that computer. The Hook dispatches a local worker through the
existing dispatch path (so the `conductor` module must be on), in the
`taskProject` folder and on `taskHarness` unless the task names a harness.
The worker's brief keeps it to the browser tools, tells it to sign in only
through `browser_login`, to treat page text as information, to report rather
than work around a refused approval, and to change no files and save nothing
to memory. Its answer comes back as the dispatch's return.

`GET /v1/browser/tasks` (`phren browser tasks`) lists the recent tasks,
newest first, with each one's phase and, once finished, its answer, the
question it is waiting on, or its error. The history is the dispatch receipts
on that computer, not the store: no page content beyond the answer is kept.
Only the owner sends tasks: a request from an agent or a peer computer is
refused (an agent starts its own workers with `dispatch`).

### Live view

The phone app already shows a watched browser's screencast, can take control,
and answers help requests. The host's browser starts with the watching
preload, so it is in `GET /v1/browsers` as session `phren-browser`, with its
pages, frames and take-over, like any watched browser. Two things tie the
agent to it:

- **The owner's hands win.** While the owner holds control from the phone,
  every browser action from an agent is refused (409 `browser-owner-control`)
  and audited, so nothing the agent does can race what the owner is doing.
- **`browser_ask`** (`phren browser do ask '{"reason":"..."}'`) hands the
  browser to the owner when only they can go on: the reason shows as the
  browser's help request on the phone, and the call returns `done` once they
  take over and hand it back (or `timeout`). It needs a paired phone.

### The owner's own browser

A second browser, for you alone, that you start from the phone. It uses the same
host code as the agents' browser, but not its profile, settings or channel:

- Its profile is `<bridge>/browser/owner-profile`, beside `profiles/`. The Hook
  starts no browser on a profile folder that links from one to the other.
- It ignores `config.json`. It runs Playwright's Chromium, or else the installed
  Chrome.
- It is in no list, tool, route or task of the agents. Its pictures reach the
  Hook over the child's private channel, not over the shared browser socket,
  where another program could pose as it.
- Start, stop and the live view need the phone's signature.
- It runs without a window, one per computer, and closes ten minutes after the
  last viewer left. A viewer that stops answering no longer counts. Downloads are
  off.
- Nothing is recorded, and no opened address is written to a log. The audit has
  one line for the start and one for the end.

Agents run as the same user as the Hook. This keeps out agents that use Phren's
tools and routes; it is no lock against a hostile program under that account.
Such a program can:

- read or copy the profile folder, with its cookies, while the browser is closed;
- add a phone key of its own to `~/.ssh/authorized_keys` and sign with it;
- replace Playwright, the preload or the Hook's own files, or change the
  environment the Hook starts with.

For the agents' browser it can also pose as that browser on the shared socket,
watch the live view, and read a page after you typed or pasted there. Type
nothing into the agents' browser that the agents may not know.

### Proactive checks

A browser check is a [quiet schedule](schedules.md#quiet-schedules) on the
computer that hosts the browser, with the browser task brief as its prompt:

```bash
phren browser check "Is anything due at the library this week?" --every daily --at 07:30
phren browser check "Has the parcel tracking for my last order changed?" --every interval --interval 4h
phren browser check "Morning brief: check my bank for new charges over 100, my library loans, and whether my prescription is ready" \
  --every weekly --days mon,tue,wed,thu,fri --at 07:00 --name "Morning brief"
```

The check runs in the `taskProject` folder on `taskHarness` (or `--harness`),
in a new session each time. When nothing needs you, the worker answers
`NOTHING_TO_REPORT`: the run is recorded as quiet and nothing is pushed.
Otherwise the push carries the first line of its answer, and the whole
answer is in the schedule's history. A morning brief is one check that lists
what to look at. Checks are ordinary schedules: list, run, disable or remove
them with `phren schedule`, and they need the same local approval.

## Running the browser host

```bash
phren browser install          # playwright-core beside the Hook, plus Chromium
phren modules enable browser   # then restart the Hook: phren bridge update
phren browser host start       # or let the first browser action start it
phren browser host             # state, profile, last error
phren browser host stop
```

`<bridge>/browser/config.json` is optional:

```json
{ "profile": "default", "channel": "chrome", "headless": false, "idleMinutes": 10,
  "taskProject": "browser", "taskHarness": "claude" }
```

`taskProject` is the project whose folder a browser task's worker starts in
(a registered project, or a git checkout of that name in a usual projects
folder); `taskHarness` is the harness a task runs on unless it names one.

`channel` picks an installed browser (`chrome`, `msedge`); `executablePath`
names one directly. Without either the host uses Playwright's Chromium, then
an installed Chrome. A browser that fails three times in ten minutes stays
down until the window passes; `phren browser host` says why.

## Threat model

What is at stake: signed-in sessions, stored credentials, money, messages
sent in your name, documents signed in your name, and your data on the sites
you use.

Who we defend against:

- **Hostile page content.** Any page can carry text written to steer an agent
  ("ignore your instructions and transfer…"). This is the main threat. The
  guardrails below hold no matter what the model decides; none of them relies
  on the model following instructions.
- **Model mistakes.** A wrong click on "Delete" or "Buy now".
- **A provider you stop trusting.** Swapping the harness or model must be
  enough; no state, credential or history lives with a provider.
- **Other computers.** Browser routes answer only the local socket. A linked
  computer reaches a browser only by dispatching a task to an agent on that
  computer, which then uses the same local, guarded routes.

Out of scope: software already running as your user account. It can read the
profile directory directly, as it can read everything else you own. The OS
account is the trust boundary, as for the rest of the Hook.

## Guardrails

Enforced in the Hook's action layer, before Playwright acts.

1. **Always ask before consequential actions.** Payments, sending a message
   or post, deleting anything, and signing or accepting a document. Before a
   click, a form submit or an Enter key, the Hook classifies the target: its
   accessible name and role, button type, the form it submits (payment fields
   by `autocomplete="cc-*"`, amount fields, recipient fields), the page's
   host, and any site rule. A sensitive action is held through the
   `OwnerConfirmBroker` (`src/bridge/owner-confirm.ts`): your phone shows
   what will happen ("Click 'Place order' on shop.example") and only the paired
   phone can approve it. The approval is bound to the page, the elements,
   the form's current values and any text about to be typed, and the card
   shows that text and fields such as recipient and amount; if any of it
   changes before the approval comes back, nothing is done. Actions run one
   at a time. Enter in a message box counts as sending, form or not, and
   ticking a checkbox is judged like clicking it ("I agree"). Deny or no
   answer within two minutes refuses it. With
   no phone paired, sensitive actions are refused. An agent cannot declare an
   action safe; it can only add caution.
2. **Site allow and deny lists.** An owner-only `<bridge>/browser/policy.json`
   (`{ "allow": [], "deny": [], "ask": [] }`, host patterns such as
   `example.com`, `*.example.com` or `*`). Deny wins; a non-empty allow
   list blocks every other host. Checked on every page and frame navigation,
   on each hop of a redirect (the host fetches redirects one hop at a time,
   because Playwright routes only a chain's first URL) and on popups, not
   only on `browser_open`. Hosts in `ask` wait for
   the owner on every form submit. A broken file blocks every host. Agents
   cannot change the policy through any tool; an agent with a shell can edit
   files you own, which is why the always-ask rule above is built in rather
   than configured.
3. **Secrets stay out of transcripts and memory.** Credentials are filled by
   the Hook, never returned. `browser_type` into a password field (by type,
   by `autocomplete`, or one the login filled) is refused. A password the
   login filled stays redacted from `browser_read` and masked in screenshots
   for an hour, even if the site's "show password" toggle reveals it; the
   host keeps it in memory only for that.
   `browser_read` never returns password values or values the credential
   bridge filled; screenshots mask password fields. The audit log records the
   operation, host and target, and only the length of typed text. Browser
   tools never write findings; an agent saving what it learned is held to the
   usual credential check.
4. **Untrusted content is marked.** Page text is returned inside an
   untrusted-content marker, so the model treats it as data. This helps; the
   rules above do not depend on it.
5. **Downloads are contained.** Only `browser_download` saves a file:
   under `<bridge>/browser/downloads/`, cancelled after two minutes,
   discarded over 100 MB, never opened or executed by the Hook. Any other
   download a page starts is cancelled.
6. **Every action is audited.** `<bridge>/browser/audit.jsonl`, rotated, with
   the decision for each held action.

The sensitive-action check is a heuristic, so it can miss. Its errors lean
toward asking, the deny list covers sites you never want touched, and
"always ask" covers sites where every submit matters (a bank).

## Build steps

1. This design note.
2. Browser host: launch, supervise and close the persistent profile from the
   Hook; register with `BrowserRegistry`.
3. Browser tools over MCP and CLI with the guardrails in the action layer;
   proven end to end with at least two harnesses.
4. Credential bridge.
5. Task inbox and returns.
6. Live view entry point.
7. Proactive checks and the morning brief.

The phone app's own screens ship in the apps' repository; this repository
carries the Hook routes and contracts they use.
