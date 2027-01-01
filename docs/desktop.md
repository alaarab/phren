# Phren desktop

Phren desktop is a cockpit for all your computers. It shows
what needs you, the agents that are working, and the conductor, and it does
everything the phone app does. It also adds tiled chats and consoles, a
review station and a code editor.

It is a client of each computer's Phren Hook, like the phone. Nothing new
listens on the other computers: the desktop reaches them over SSH with its own
key.

Installers are on GitHub releases. The computer needs a current Phren Hook. When a
Hook is too old for something, the desktop shows that control disabled, with the reason.

## Install

Download the newest build from the
[latest release](https://github.com/alaarab/phren/releases/latest):

- macOS, Apple Silicon:
  [Phren-mac-arm64.dmg](https://github.com/alaarab/phren/releases/latest/download/Phren-mac-arm64.dmg).
  Open it and drag Phren to Applications.
- Windows, x64:
  [Phren-win-x64.exe](https://github.com/alaarab/phren/releases/latest/download/Phren-win-x64.exe).
  Run it; it installs for your user. The build is not code-signed yet, so
  SmartScreen asks first: choose **More info**, then **Run anyway**. Uses
  Windows' own OpenSSH client, which has no connection sharing, so each Hook
  request opens its own connection. With the Hook in WSL, see
  [WSL](#wsl).
- Linux, x86-64:
  [Phren-linux-x86_64.AppImage](https://github.com/alaarab/phren/releases/latest/download/Phren-linux-x86_64.AppImage).
  `chmod +x` it and run it. It carries its own FUSE runtime.

The app brings its own Node. It needs this computer's Hook (the `phren` CLI
with its Hook running), plus `ssh` for other computers and Herdr or tmux for
consoles.

The macOS build is not signed with a Developer ID yet, so macOS blocks the
first open. Open it once, then choose **Open Anyway** in System Settings ›
Privacy & Security (on macOS 14 and earlier, Control-click the app and choose
Open). Or clear the quarantine flag:
`xattr -dr com.apple.quarantine /Applications/Phren.app`.

Updates: the AppImage and the Windows install download a new release in the
background and install it when you restart. The macOS app checks every six hours and offers the
download; it will update itself once the builds are signed. A new version
shows as a chip in the list on the left: click it for What's new (that version's
section of `packages/desktop/CHANGELOG.md`) and Download or Restart to update.
`PHREN_DESKTOP_UPDATES=off` turns the check off.

### Release it

Bump `version` in `packages/desktop/package.json` and add its section to
`packages/desktop/CHANGELOG.md` (the release notes and the app's What's new;
the workflow fails without one), then push a
`desktop-v<version>` tag or run the **Release desktop app** workflow with that
version. The app shows only a section's first 12 lines that start with `- `,
so put what matters most first. The commit needs a green CI run with
`release_candidate=true` first. The workflow builds the three installers and
publishes them, with the `latest*.yml` files the updater reads, as the
repository's latest release. To build locally after building the packages
below: `node packages/desktop/scripts/package.mjs --mac` (or `--linux`); the
files land in `packages/desktop/release/`.

macOS signing and notarization turn on when the repository has these secrets:
`MAC_CSC_LINK` (a base64 `.p12` of a Developer ID Application certificate),
`MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and
`APPLE_TEAM_ID`. Without them the app is signed ad hoc.

## Run it from a checkout

```bash
pnpm install
pnpm --filter @phren/desktop-kit build
pnpm --filter @phren/desktop build
pnpm --filter @phren/desktop app      # the Electron window
# or the daemon alone, opened in a browser:
node packages/desktop/dist/src/main.js
```

The Electron shell starts the daemon on the system Node (it needs `node-pty`)
and passes it a session token over a private pipe. The daemon listens on
`127.0.0.1` and serves the UI as `http://localhost:<port>`.

The VS Code editor host is a separate Vite build:
`pnpm --filter @phren/desktop-editor build`. Without it, files open in plain
Monaco.

## Link computers

The desktop has its own SSH key, separate from the phone's and the
conductor's dispatch key. It is revocable per computer.

```bash
node packages/desktop/dist/src/main.js enroll                  # create the key, print its authorized_keys line
node packages/desktop/dist/src/main.js link user@host --name Devbox
node packages/desktop/dist/src/main.js revoke Devbox
node packages/desktop/dist/src/main.js list
```

`link` installs the key with your own SSH login and pins the computer's
ed25519 host key in `<bridge>/desktop.yaml`. Computers › Add computer can also
link and revoke computers. Without `desktop.yaml`, the desktop falls back to
the Hook's `hooks.yaml` peers and the dispatch key.

### WSL

On Windows the Hook runs inside WSL, so the desktop finds it there the way VS
Code's WSL option does. Each WSL distribution with the Hook installed
(`~/.local/share/phren/bridge/dispatch`) is a computer named `WSL: <distro>`.
The desktop runs the Hook's gateway commands with `wsl.exe -d <distro>`, the
same commands SSH would carry, so there is no key, no sshd and nothing to
link or revoke. Docker Desktop's distributions are skipped. When WSL has a
Hook and Windows does not, the "This computer" row is left out.
`PHREN_DESKTOP_WSL=off` turns discovery off.

## Sections

The list on the left has the pages, then your agents by project, and at the foot
your computers, account limits and Settings. A project's code, pull requests and
checks are tabs of its page; the same across all projects (Code, CI, Trains) and
all computers (Previews, Browsers) opens from ⌘K. ⌘1 to ⌘8 open the pages of the list, ⌘9
Code and ⌘, Settings. ⌘[ and ⌘] go back and forward.

An agent that asks for you has two lines: its title, and under it the branch and
why: its question, a result you have not looked at, or what stopped it, such as
**Stopped: usage limit, back 5:10 PM**. On Home such an agent has the button that
fits: **Continue at 5:10 PM**, **Try again** or **Sign in**. A working agent has one line. What is finished and looked at, or idle with nothing new, stands in
one line at the foot of the agents, such as **12 done**. Press it to see them; a
row comes back by itself when something happens. Pinned chats, chats with a draft
and the open chat stay where they are.

| Section | What it holds |
|---|---|
| Home | Who needs you (Enter approves, P allows for this project, D denies, O opens), finished work to check (Looks good, or Send back with your words), working agents, open requests, outstanding checks, issues, the scheduled prompts due in the next 12 hours (Next) |
| Agents | In the list: sessions by project, status or computer. On the page: centre tiles, the panel on the right (Result, Files, History, Memory, Preview, and Helpers when it has some), a bottom terminal |
| Computers | A card per computer with its agents, CPU, memory, disk and graphics cards; the chosen one with its agents, health, connections, activity and files, its open pages and browsers, and recording for a bug report |
| Finished work | Opens from a finished row on Home: reports and diffs, line comments sent back as one prompt |
| Trains | Open pull requests per repository with checks and release authority |
| Conductor | The running conductor, dispatches and returns, the owner inbox, and the computers it works across |
| Projects | Every project of your stores, once each, with its agents and the computers it is checked out on; its page has an overview (today, issues, memory, skills, knobs), its pull or merge requests with the next version, its checks and its code |
| Memory | What was saved today, findings, the review queue (approve, reject, edit), notes, truths, topics and the 3D graph, for any computer's store |
| Code | What changed, most used and code notes from the code index |
| Schedules | Scheduled prompts, the next runs, history, run now, edit |
| Previews | Every computer's local web servers and simulators |
| Studio | Phren Studio from one of your computers over Tailscale, in a view of its own |
| Settings | One page: appearance, accounts, notifications, approvals, release rights and what the conductor may do, keys, extensions, Studio |

On Home, **All** filters requests, checks and issues together when you use several
servers. A GitLab project shows **Merge requests** and **Pipelines**. Open a
request to see its checks. Open an issue to read it on its server.

In **Settings › Accounts**, select an account to check it or disconnect it from
its computer. **Add account** can add another login on the same server. For your
own server, choose **Self-hosted** and enter its address, including any port.
You can also sign in from a project or Changes. For GitHub.com, run
`gh auth login` on the named computer and return to Phren. For GitLab.com,
follow the sign-in code when offered. Otherwise, use the link to make a token
and paste it into the password field. If Phren asks which service runs on an
unfamiliar server, **Not now** leaves local Git commands available.

Check the account shown before opening or merging a request. If the account
changes, review the new name before trying again. Older computers keep their
existing Connect button until you update them.

On Home, **All** filters requests, checks and issues together when you use several
servers. The marks identify each server. A GitLab project shows **Merge requests**
and **Pipelines**. Checks lists running and failed checks only when the visible
request does not already show their state. Open an issue to read it on its server.

Home reads issues from computers that support them when it sees multiple servers
or a server other than GitHub. A GitHub-only workspace keeps its usual reads.
Older computers can still show requests without an issue list.

In **Settings › Appearance**, choose **Daylight** for a light workspace or turn on
**Follow the computer**. Phren switches to Daylight in light mode and returns to
your last dark theme in dark mode (Charcoal by default). Turning the switch off
keeps the current theme. Picking a theme also turns the switch off. The editor
follows along unless you chose a separate editor theme. To have it follow again,
choose **Same as the app** under **Settings › Extensions › Color theme**.
Your choice applies across open windows. The terminal stays dark.

Studio shows the web page of Phren Studio running on one of your computers.
Set its Tailscale address in Settings › Studio: only an address ending in
`.ts.net` or in `100.64.0.0/10` is accepted, over http on port 8470 unless
another port is given, and Studio is reached only from devices signed in to
your Tailscale account. Tailscale must be on, on this computer too, and the
name must lead to a Tailscale address; Studio is not opened otherwise. The app
looks for this computer's address on Tailscale's own interface (`tailscale…`,
`utun…`), so Tailscale under another interface name counts as off. The page
runs in its own in-memory session, only from that address, with no preload and
no permissions; it keeps its page while you look at another section and hides
while a dialog, menu or the palette is open over it. When the page has unsaved
work, the app asks before a reload, another address or quitting lets it go, and
a page that does not answer is closed only when you say so. In the desktop app
it opens there; in a browser it says to use the app.

Result starts with a Git card: the computer, the branch, the lines changed
against the base branch (committed or not, counted by the Hook; an older Hook
gives only the uncommitted ones) and the checks. Its one button is the next
step, in the Git host's own words: Commit, Push, Open pull request, Fix it,
Merge, or Merge when checks pass. **⋯** holds the rest. Commit opens a window
with the files to tick; the checkout is read again before the commit, and a
change since the list was shown comes back for another look. **Do all steps in
one go** runs commit, push, open and merge in order, never on the default
branch. It publishes only the commit you saw: another commit or branch there stops it.
It merges only when the release rights of this repository's project say `go`
for merging in writing, asked again right before the merge, and only after the
same checks, at least one of them a real success, were green in two reads a
minute apart. The steps and the target branch
are listed first and asked about once. Stopping or a failure keeps the steps
already done, and **Continue** goes on from there.

Changes shows a **Phren remembers** card over the changed files, like
gitboy's pull request card: the findings that cite those files or a function
in them, with a count on each file that has some. A citation opens the file at
that line. A failing check on the branch's pull request shows **Seen this
before**: the findings and truths that match it, with **Ask the agent** to
put the failure and the finding in the chat. **Fix it** (there and on the
project page's Code block) opens the launch sheet for a new agent with a first
prompt you can edit: the request, its branch, each failing check with its
message and link, and what Phren remembers about them.

**Watch** is a switch on the branch's open request. While it is on, the Hook
looks at the request about once a minute and wakes this chat's agent when a
check fails, the branch conflicts, or somebody who may write to the repository
reviews or comments. Comments by others never wake it, and no comment's text is
put in the message. The chat shows the wake as a card with its cause; an eye in
the agent list and on the Git card marks a watched agent. After three wakes
Watch stops until you switch it on again, which allows three more. It also ends
when the request is merged or closed, or its agent is gone. **Fix it** is left
out while Watch is on, so that two agents do not work on the same failure.

**Review** on a project's **Pull requests** tab opens one request: its files and
the whole branch's diff, with what others wrote on its lines. Press a line's
number to comment. Comments stay drafts on that computer, also after a restart,
until you press **Send review**, which sends them as one review: Comment,
Approve or Ask for changes. The list shows how many drafts wait, with **Go on**.
On your own request you can comment, not approve. Under the button stands the
account it goes out as. A review written with one account is not sent with
another until you press **Go on as** that account. If the branch moved
meanwhile, nothing is sent and you look at the new commit first; a comment whose
line is gone is kept and goes out in the review's own text. One that fits several
lines waits until you pick its line. If the host stops halfway, **Send the rest** reads
the request again, so nothing is sent twice. What you change after it had
arrived stays beside it as new words. It needs a Hook with this feature on that
computer.

Every review needs a yes on your paired phone. **Confirm on your phone** shows
what was asked, and **Cancel** takes it back. The phone's card says what goes out,
where and in whose name. A notice tells you that a card waits; it names only the
computer. The yes counts for exactly that: if the review, the
request or the account changed meanwhile, nothing is sent and the page says why.
Without an answer in two minutes nothing is sent either, and your draft stays. On
a computer without a paired phone you can read and write drafts, not send. This
guards what goes out through Phren: a program running as you can still use the
`gh` you are signed in to.

The desktop also notifies you when the pull request of a working (or recently
active) session's branch turns failing or passing. It asks each project's Hook
every two minutes, at most six projects. Turn it off in Settings ›
Notifications.

Hold Ctrl and press Tab to switch between your last eight chats: a tap
jumps to the previous one, holding shows them with their status, Tab / Shift+Tab
move, releasing Ctrl opens, Esc cancels. Turn it off in Settings › Keys;
Prefix+n / Prefix+p still step through every session in order.

⌘K opens the palette (sessions, the open pull requests on watched sessions,
projects on every computer, files, commands). From any other app,
⌘⇧Space (Ctrl+Shift+Space on Linux and Windows) brings Phren forward with the
palette open; change or turn off that key in Settings › Keys. A menu bar icon
(system tray on Linux and Windows) shows how many sessions need you and lists
them; choose one to open it, or Allow / Deny an approval from its submenu. On a Mac, closing the window while the icon is on
keeps Phren running there. Turn it off in Settings › Notifications. Clicking a "needs you"
notification opens that session; on a Mac, one for an agent that finished and
waits on you takes a typed reply, sent as its next prompt. Come back after a
minute or more away and Home's "Since you left" lists the turns agents
finished meanwhile, the pull requests whose checks passed or failed and accounts
whose limits reset. The same feed collects while another section is open.
Recovered accounts show two-line titles and an underlined Usage tag that opens
account usage. Hand-offs stay on their existing session row without an extra item. Dismiss clears these entries together. The Computers page shows each Hook's version and flag
one older than the newest seen, with its update command to copy. A working
session that has shown no output for five minutes reads "stalled" on Home and
in the sidebar, with a notification. Settings › Notifications sets quiet
hours, when no notifications are shown (the badge and the menu bar still count).
A session's sidebar menu has Continue in…, which hands it to another harness or
Claude account in the same pane with a written hand-off (Hook `sessionMove`).
Quick chat (a project's page, or ⌘K) starts phren's own agent with no tools, to
ask about a project from its memory (Hook `quickChat`). A Needs you row on Home
whose agent is simply waiting has a reply box that sends its next prompt. The launch sheet
("+ New agent") recommends a computer from its load and account quota.

## Chats, consoles and tiles

A session opens as a chat: the phone's timeline, tool cards, approval and
question cards, and the phone's composer. The composer has attach, console,
subagents, workers, the model menu, dictation, talk mode and stop. The
**Terminal** button at the top shows the agent pane's own terminal instead. On the right,
**Result** has the changes and, for finished work, **Looks good** and **Send back**. Hold F5
anywhere to talk to the conductor.

The centre is tiled like Herdr's panes, and every tile has its own tabs.
Herdr's key names apply, so overrides in `~/.config/herdr/config.toml` (and
`~/.config/phren/desktop.toml`) carry over:

| Keys (prefix ⌃B) | Action |
|---|---|
| v / minus | Split side by side / top and bottom |
| h j k l | Focus the tile in that direction |
| ⇧ + h j k l | Move the tab to the tile in that direction |
| ⌃ + h j k l | Swap with that tile |
| ⌥ + h j k l | Move the divider |
| z | Zoom the tile |
| t | Chat / terminal |

× on a plain shell ends it, and asks first when a command is running. × on an
agent only closes its tab: **End agent** in the tab's or the sidebar's menu
ends the agent.

⌘\ and ⌘⇧\ split too. You can drag a tab onto a tile's edge to split there.
**Mirror tab** rebuilds the tiles like the focused session's Herdr tab. The
layout is saved and restored, and the window itself opens where you left it,
at the size you left it.

A reply appears as it is written: the text flows in at the pace it arrives
rather than in blocks, already formatted. With Reduce Motion on it appears as
it lands.

## Desk first

While you type or move the mouse in the focused desktop window, the desktop
tells each Hook that you are at the desk. Approval alerts then wait instead
of buzzing the phone. An alert reaches the phone only if it is still pending
once the desk has been idle for 60 seconds.

## Trust and safety

- The daemon refuses writes without `Content-Type: application/json`, the
  `X-Phren-Desktop` header and a same-origin `Origin` or `Sec-Fetch-Site`. It
  refuses any `Host` but its own, so other local web pages cannot drive it.
- The session cookie lives on `localhost` only. Web previews are served from
  `127.0.0.1` relay ports, so a previewed app never receives it.
- Remote store data is untrusted. The memory mirror accepts only canonical
  blob ids, and every download must hash to its id.
- VS Code web extensions run in an isolated `{{uuid}}.localhost` frame.
  **Node extensions run as you**, so they are off until you turn them on in
  Settings › Extensions. Their host starts with no desktop secrets in its
  environment, its own HOME and temporary folder, and a connection token made
  fresh on every start. On macOS it also runs under `sandbox-exec`, which
  denies the bridge folder (the desktop key), the SSH connection sockets, the
  Hook, Herdr and tmux sockets and the SSH agent. They can still read and
  change your other files. On Linux and Windows only the environment and
  folders are separate, so the key stays readable there.
- Electron grants notifications, the clipboard and the microphone to the
  app's own origin only.

## Packages

- `packages/desktop`: the daemon (`src/`), the plain-ESM UI (`ui/`, see
  `ui/CONTRACT.md`) and the Electron shell (`electron/`).
- `packages/desktop-kit`: client logic ported from the Android kit
  (transcripts, the chat timeline, tool presentation), tested against the
  Kotlin tests and the conformance fixtures.
- `packages/desktop-editor`: VS Code's editor and extension host
  (monaco-vscode-api), built with Vite into `packages/desktop/ui/editor-host`.

Tests: `pnpm vitest run packages/desktop packages/desktop-kit`, and the UI
smoke tests against a fake Hook with
`pnpm exec playwright test -c packages/desktop/playwright.config.ts`.

The RC-only `browser-test` job in `.github/workflows/ci.yml` runs both the CLI
and desktop Playwright suites when dispatched with `release_candidate=true`, and
a scheduled nightly on main runs the same suite without counting as release
evidence.
Before the desktop suite, it builds `@phren/desktop-kit`, `@phren/desktop` and
`@phren/desktop-editor` (including the Monaco host) with
`pnpm --filter <package> build` from the repo root. On failure, the desktop HTML
report, traces and screenshots in `coverage/desktop-playwright/` are uploaded
as the `desktop-playwright` artifact with one-day retention. PR CI continues
to run builds, lint and docs only.
