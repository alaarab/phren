# Changelog

All notable changes to phren are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]

### Changed

- `phren secret-exec` tells you to update the Hook when the Hook is older than phren and cannot say whether the secret was given. Before, it only ended with an error code.

## [0.4.24] - 2027-01-01

### Added

- The Hook can show your paired phone the whole screen of a Mac, view only. Off until you run `phren screen on` at that Mac, where macOS asks for your password. While somebody watches, a red sign with the phone's name and Stop is on every monitor; without the sign there is no picture. A locked Mac shows nothing, and no picture is stored. Unpairing an allowed phone or uninstalling the Hook switches it off. It needs Screen Recording, which only you can allow. See `docs/phren-hook.md`. The phone apps get their screen later.
- The Hook can show your paired phone the whole screen of a Linux desktop with Hyprland too, view only, under the same rules as on a Mac: off until you run `phren screen on` at that computer, a red sign with Stop on every monitor, and nothing while it is locked.
- Your paired phone can also use the mouse and keyboard of a Mac or a Hyprland desktop it views. This is a switch of its own: `phren screen on --control`. The sign then says that the phone is using the screen, and nothing that is typed is stored.

### Fixed

- **Hook:** `phren secret-exec` works again. It was refused with "could not check where the secret goes", because the command's input was not a pipe the Hook can look up. The check itself is unchanged. When nobody answers, the message now says that the request shows only in an app connected to the same computer.
- **Hook:** a worker that ended in the very moment it was looked up could count as still running and keep a place taken until the next look.
- **Web UI:** dragging the edge of the graph's contents pane works from the moment the pane appears. It slid in before, and a press on its narrow edge could miss.

## [0.4.23] - 2027-01-01

### Added

- **Hook:** a private chat with your own model server. Nothing of it is written on the computer: the words pass through the Hook and are kept only in the memory of a small process that ends with the chat, with the Hook, or after half an hour without a screen. It has no tools, reads no shared memory, appears in no list, can be read only by the screen that started it, and runs only on the computer the model server is on. Phren does not check whether the model server keeps a log of its own, and says so. Before the first one the Hook gives up its own crash image, as the small process and the phone's connection do; where that cannot be done, also on Windows, there is no private chat. The screens are in the desktop app 0.3.3; the phone apps follow.

### Fixed

- **Hook:** a Codex that states no reasoning levels for a model leaves them unknown instead of saying the model takes none.

### Known limits

- **Hook:** a shell that waits for input with its own `read` command looks idle, so ending idle shells ends it.

## [0.4.22] - 2027-01-01

### Changed

- **Hook:** a shell with a paused or background job no longer counts as idle when it is ended (`shell: "idle"`, capability `shellJobs`), nor does one that runs a loop of its own commands.
- **Hook:** the changes and the history of a repository with many changed files are read faster: Git is asked about several files at once, and the history no longer runs a whole status for its first line.
- **Hook:** a chat with a model that takes no reasoning levels starts again. Models of an own server, and others known to take none, are listed so (`supportedReasoningEfforts: []`).

## [0.4.21] - 2027-01-01

### Added

- **Hook:** `/v1/projects/:project/git/review` reads a request with its files and line comments, keeps a review as a draft and sends it as one review on GitHub, GitLab and gitboy. It goes out after a yes on the paired phone, for exactly what its card says. A send that stopped halfway never sends a comment twice. The capability is `requestReview`.
- **Hook:** an agent's row says when its last turn broke off and why: a usage limit, with the time it ends where known, a server fault, a lost sign-in or another error (`stopped`, capability `agentErrors`). A Claude agent that stopped this way no longer reads as working.
- **Hook:** `POST /v1/prompt/when-back` lets an agent that ran into its usage limit continue by itself when the limit ends, once.
- **Hook:** `/v1/git/accounts/*` lists, adds, checks and removes accounts on GitHub, GitLab and gitboy, also on servers of your own. The paired phone says yes to each one added or removed, also from `phren bridge git-host`. The capability is `gitAccounts`.
- **Hook:** a phone you pair while another is paired confirms things for you once you say yes to it on the earlier phone. Phones paired so far stay as they are.
- **Hook:** when a card waits for a yes, the paired phone gets a notice, "<computer> asks for your yes". It never says what the card is about.

### Fixed

- **Hook:** the live preview of an agent no longer shows the text of the command it runs.
- **Hook:** a store is recognized on any Git host.

## [0.4.20] - 2027-01-01

### Fixed

- **Hook:** Ask glab only about hosts it is signed in to.
- **Hook:** Use an Enterprise key only for its own host.

## [0.4.19] - 2027-01-01

### Added

- The Hook accepts a store ID for launches and folder lookup. Projects with the same name use their own checkout and memory while session logs and approvals stay in the main store.
- **Hook:** `/v1/store/directory` names each store's remote on any Git host, `/v1/projects/repos` says which project a checkout belongs to and whether it is a worktree, and project memory can be read from a chosen store (`?store=<id>`) when two stores have a project of the same name.
- **Hook:** `/v1/workspaces/close` can be asked to end a plain shell only (`shell: "idle"` or `"any"`). It refuses a pane that runs an agent, and with `idle` a shell that runs a command. The capability is `shellClose`.
- **Hook:** the Git status counts a branch's lines against its base. Push and open request can name the branch and commit a client looked at, and refuse when another is there now. An automatic merge needs a written yes in the release rights of the project with this remote.
- **Hook:** opening a request takes a title, a body and a base branch on GitHub, GitLab and gitboy (capability `gitRequestFields`).
- **Hook:** `/v1/git/branch-diff` answers everything a branch changed since it left its base, committed or not, and `/v1/git/session-changes` can answer the last turn alone (`lastTurn`). The capability is `gitDiffChoice`.
- **Hook:** `POST /v1/git/pr/watch` watches an open request for an agent and wakes it at most three times when a check fails, the branch conflicts, or somebody with write access reviews or comments. `/v1/git/pulls` answers `watch` and an agent's row `watching`. The capability is `pullWatch`.

### Fixed

- **Hook:** Ask glab only about hosts it is signed in to.
- Cancelling a message that waits for the end of the turn answers with the state it had (`from`), so an app does not send again what may already have been typed.
- **Windows:** starting a program such as `pnpm` waits up to 30 seconds for Windows to find it, and says so when the search does not finish. On a busy computer it gave up after 5 seconds and failed with `spawnSync pnpm ENOENT`.
- **Windows:** `phren heavy` recognises the process that holds a slot even when Windows is slow to answer the first time.
- **Hook:** Codex is no longer started a second time while its first start is still under way.
- **Hook:** discarding, committing and pushing act on what was reviewed. They stop when a file, the staged changes or the branch's commit changed since. Unstaging a renamed file unstages both of its names.
- **Hook:** sending a message again after a lost answer compares its exact text and leaves it out when it has already arrived.
- A worker job ends when its own program ends, even if something it started keeps the output open. Its slot stays taken while work runs, is freed afterwards, and survives a restart or a reused process number.
- A worker's reply is matched to the turn it belongs to, and waiting for a worker always has a limit.
- An interrupted import, topic split or summary no longer leaves half of its changes or overwrites edits made meanwhile. Project backups include the team journal.
- Installing and updating keep your computer's name, profile, services and links. An update that was interrupted brings the previous Hook back, and uninstalling works without a service manager.
- `phren doctor` names launchers that Phren does not manage.
- **Phren Code:** resuming stays in the current project or folder, long answers arrive whole, a subagent that did not finish says so, and no model is asked once the budget is used up. Cancelling on Windows ends everything the command started.
- **Code index:** `@phren/code` 0.2.16 keeps accented file names, shows the newest change of each file after a commit, and stays within its time limit in large repositories.

## [0.4.18] - 2026-12-31

### Added

- The Hook reports graphics cards with a computer's resources: how busy, memory, temperature and the programs on them, for AMD and NVIDIA on Linux, NVIDIA on Windows, and Macs. On Linux a powered-down laptop card stays asleep; Windows does not say whether a card sleeps, so there the Hook asks only while someone looks. `GET /v1/resources?history=1` adds the last hour.
- The manual and the website describe every feature, and a check keeps each command documented.

### Fixed

- A job waiting in `phren heavy` keeps its place when the queue is busy, instead of ending with a lock error. If the queue stays busy for a minute, the job says which process holds it and where.
- Global skills are always listed in the same order.
- On a computer, the groups in the side bar of the docs page open, so every link can be reached.

### Security

- The Hook's connections use ws 8.23.4. It closes two ways in which somebody who can reach the Hook could overload it from outside ([GHSA-8862-65x6-997w](https://github.com/websockets/ws/security/advisories/GHSA-8862-65x6-997w), [GHSA-25qv-j4h4-x525](https://github.com/websockets/ws/security/advisories/GHSA-25qv-j4h4-x525)).

### Maintenance

- Updated dependencies, among them glob 15, which makes indexing a store faster. Separately versioned work, not part of this package: Phren Studio inside the desktop app, and a VS Code extension without the settings and commands that never worked, where a click opens a review item.

## [0.4.17] - 2026-12-27

### Added

- Choose an MCP profile by client and model size. The `small` profile lists two tools and waits for an explicit search. Use `phren_admin` to discover other enabled tools and request their input schemas.
- The local model guide includes a loopback probe and a benchmark for first-word latency and prompt reuse. The offline exam in `scripts/model-exam` checks 60 expression edits and 20 tool calls.

### Changed

- Claude Code, Codex and OpenCode now default to `lean`, with four tools and shorter memory replies. Existing profile settings take precedence. Other clients keep `core`. See [profile settings](docs/api-reference.md#choosing-a-profile).

### Fixed

- A hand-off can reach a running Codex turn. Phren checks the active turn or an empty terminal input, protects unsent drafts and reports refusals without pasting again.
- Dispatch follows the current turn when an older completion arrives. Large lists of unread returns are paged, and split panes can be addressed individually.
- Housekeeping refuses to delete `node_modules` containing a Git checkout, even a clean clone or linked worktree added after the scan.
- OpenCode transcripts retain tool failures and context overflow messages. Token totals include cached input and reasoning. Claude quota follows the active login.

## [0.4.16] - 2026-12-27

### Added

- The Hook can offer the phone a program on this computer that makes videos: choose, start, follow, watch, stop and delete. Off until you configure it on that computer, only for your paired phone, one at a time, and a video continues after the Hook restarts. See `docs/studio.md`. The phone apps get their screen later.

### Changed

- Claiming an issue on a public repository only assigns it. The `working-on:<computer>` label, which showed the computer's name to everyone, stays for private repositories. An issue that is already assigned counts as claimed there.

### Fixed

- A finished worker stays open while messages wait for its next turn.
- When the Hook restarts as a session starts, the first message keeps its delivery ID so a retry cannot send it twice.
- Moving a chat carries over Phren Agent conversations and reports unreadable history before replacing a session. A move to Copilot waits for the hand-off to be typed before reporting success.

- A model on your own server keeps its real context size while a `llama-server` router has it unloaded. phren assumed 32,768 tokens then, forgot the known size and shortened long chats too early. It now reads the size from the router's start arguments, or uses the last one the server gave.

## [0.4.15] - 2026-12-26

### Added

- Use a model on your own graphics card from the phone: `phren model-server set <url>` tells every linked computer where your `llama-server`, Ollama, LM Studio or vLLM runs. Its models appear for phren agent with the computer's name, and as unavailable while the server is off. Only private network addresses are accepted; a key is optional, stays on each computer and goes to that server alone. Guide: `docs/own-model-server.md`.

### Fixed

- phren agent no longer lists a "DeepSeek V4.1 Flash" that does not exist for an OpenAI-compatible server that is off.
- The list of a session's helpers and workers comes within seconds also when other computers are slow or off. They were asked one after another, up to 15 seconds each, and the phone gave up on the whole list. Now they are asked together, with six seconds for all; a computer that did not answer shows its worker as unavailable.

## [0.4.14] - 2026-12-26

### Fixed

- Messages to a Claude session with more helpers than its list shows ("↓ 2 more" under the input) no longer pile up in the queue. The Hook did not recognize the empty input line there and held every message back until the list was shorter.

### Changed

- A sender hears once when its message still waits after ten minutes, with the session's name and how many of its messages wait. They stay queued in their order.

## [0.4.13] - 2026-12-26

### Added

- The live view of a browser opens addresses, goes back and forward, reloads and stops, for the one in control. Only http and https addresses open. Programs that started before the update show no address bar until they start again.
- A browser only for you, apart from the agents' one: started, watched and closed from the phone with its signature, with its own profile. Agents' tools, tasks and lists do not contain it, nothing of it is recorded, and it closes after ten minutes without a viewer.
- Pasting into a watched browser is its own message: it arrives whole or is refused, and its text is in no log, error, audit line or recording.

### Changed

- Browser recordings pause while a password field has the focus, also in a frame of another site, after a paste from the phone, and when Phren cannot tell. After a password or a one-time code was entered they stay paused until the page moves on. Programs that started before the update are not recorded until they start again.
- Once you typed or pasted into a watched browser from the phone, its recording and the browser agent's audit keep only the site of each address, not the whole address.
- `phren owner-inbox add` no longer refuses an item without a recommendation or a button, or with an unusable part. It adds the item, marks it as incomplete on the phone and warns the sender, so an alarm from a script is never lost.

### Fixed

- On Windows, an Inbox command with quotes in it runs instead of failing at once.
- A hand-off is no longer reported as failed when its text is in the conversation: two messages that went out as one line, or the same message sent twice, are found there. When Phren only could not check, it says "uncertain", and only after three minutes, as a compacting agent takes messages late.
- Moving a session to another agent waits for the pane's shell to be ready, so a slow shell profile no longer makes the move fail.
- Moving a session never starts or closes anything in a pane that got a new terminal or a running program meanwhile.
- Cancelling a move while its hand-off is being written stops it for good; the move could go on and start the new agent.
- A dispatched worker without a known conversation yet is matched only by its own launch, so another agent opened in the same pane is no longer reported as that worker.
- A dispatch interrupted by a Hook restart is followed again, and so is a worker whose pane was missing during the restart, without reporting old work twice.
- An agent started in tmux always starts in the folder it was given. When tmux was still opening the pane, it could start in the folder the tmux server runs in.
- A fleet job sent to another computer starts. It used to stop before the launch and vanish from the dispatch list.
- Two launches at the same moment with the same label each get their own pane.
- A schedule that continues an old session only closes older panes it can prove are its own and finished.
- A schedule that runs once stays done after its history is trimmed, and runs again when you give it a new time.
- Cron days work as in cron itself: with a step such as `*/2` for the day of the month or the week, both day fields must match.
- A stuck lock beside Claude's settings no longer blocks a launch without end.
- A tap or a key for a simulator reaches the one you chose. With "iPhone 17" and "iPhone 17 Pro" open, the first window that matched got it.
- Turning off code search for a project really removes its index, also while it is being built.
- What changed today no longer counts yesterday's edits of a conversation that goes on, and a Git failure is shown as one instead of as "nothing changed".
- Asking for fresh data from another computer is no longer answered by a request that was already on its way.
- Playing back a long browser recording reads its index once, not for every frame.
- `phren agent`: `/rewind` stops when it could not save the current state first, and keeps what you had staged. It went on and could delete files.
- `phren agent`: a worker's own folder and branch are removed only when everything in them is saved and merged. A failed check counted as "nothing to lose". When the folder cannot be made, the worker does not start; it used to work in your checkout.
- `phren agent`: a patch that cannot be written completely changes nothing, files that are not UTF-8 are refused instead of damaged, and an edit of an empty line no longer hangs.
- `phren agent`: stopping a background task also stops the programs it started, and says so when it cannot be sure.
- `phren agent`: after `/fork` the model reads the new conversation. It went on reading the old one.
- `phren agent`: a conversation stays readable after a failed write, also one that already has a gap, and `--resume` skips empty ones.
- `phren agent`: a broken connection to Codex no longer runs the edits of the attempt it gave up, and a ping from an MCP server is not taken for a tool's answer.
- `phren agent`: resuming with `--input-format stream-json` waits for your first message.
- **`phren` shell editor** no longer overwrites a file that changed on disk while you were editing. Your draft stays open.
- **New skills in the shell** are created in the store the project belongs to and linked at once.
- **Dispatched workers**: receipts and briefs written by older versions are read again, a renamed computer keeps its workers, and unread returns that do not fit one answer stay unread for the next.
- **A worker's closing question** is found in replies of any length, so a worker that asks is not reported as done.
- **`phren dispatch wait`** keeps its time limit while a computer answers slowly, and no longer reports an earlier turn's result while the worker is on a newer one.
- **Links you made between findings** survive a search in a profile that hides one side.
- **Feedback on injected findings** is not lost when two sessions save at once or the score file cannot be read.
- **Search and recall** no longer show a finding after its store is switched off, or skip its visibility when a file imports others. A file that changes during indexing cannot leave a half-built index.
- **A prompt never waits** for another process to finish its bookkeeping.
- **Read-only shared stores** are no longer committed to when a session starts.
- **Projects at another path on this computer** are linked and repaired there, not at the path another computer recorded.
- **Text piped into an agent** reaches the agent. The start hook could swallow it.
- **Recall at prompt time** answers sooner: checks of cited files come from the last sweep, embeddings have one time limit, and only what was really shown counts as shown.
- **Code index**: untracked files no longer cost a Git call each.
- **Web UI sync** commits only store files, leaves other staged work alone, tells you when a push failed and sends the waiting commit on the next try.
- **Web UI editing**: a slow answer can no longer save a skill, hook or topic over another one you opened meanwhile. A finding that changed in the meantime is not overwritten; your draft stays.
- **Web UI graph**: actions on several findings apply to the store you filtered by, and to the ones you picked, also after a refresh. All projects are shown.
- **Web UI notes** you are typing survive a live refresh, and the page no longer keeps the processor busy.
- **Shared stores**: finishing an interrupted merge no longer publishes files you had staged outside the team folders, and a side that cannot be read is no longer taken for deleted.
- **Findings** that mention "consolidated:" keep their id and source when older ones are archived. New findings land outside archived blocks, and replacing one marks exactly the finding you meant.
- **Two processes** can no longer hold the same store lock after one of them crashed.
- **Moving `stores.yaml`** to its newer form waits until the whole file can be read.
- **Windows**: hook settings saved with a byte order mark are kept instead of replaced, launchers return after a `.cmd` program and are removed on uninstall, the MCP server starts without a shell, and `phren heavy` and `phren fanout` start programs with spaces and quotes in their arguments.
- **A store used from Windows and WSL at once** no longer takes the other side's lock for a dead one.
- **Files with Windows line endings** can be saved from the phone and desktop app without a false "changed on this computer", and notes merge without doubling.
- **Renaming a project with an invalid name** puts it back when the second step fails.
- Uninstall removes only what Phren wrote and names every file it leaves. Git settings, ignore rules, hooks and MCP entries of your own stay as they are.
- Phren commits and pushes only in its own store, never in an application checkout that merely holds one.
- **`phren uninstall`** removes a store only when it can prove the folder is one. A home folder, or any folder that merely contained a similar name, could be deleted whole.
- **`phren init` keeps your files.** An existing starter file, launcher, linked file or hook that Phren did not write stays as it is. Before, a personal launcher or a hook mentioning "phren" could be replaced or removed.
- **Codex settings** outside Phren's own table keep every byte, also with multi-line values.
- **A store inside another Git repository** is saved as files only. Phren could commit and push the surrounding repository.
- Only one install, update, rollback or uninstall of the Hook runs at a time. If an update fails, every step of going back is tried, and a copy that could not be put back is kept and named.
- Uninstall says so when the Hook could not be stopped, instead of reporting success.
- Turning hooks off also removes Phren's callbacks from Copilot and Cursor, and leaves other commands there alone.
- **A failed Hook update or rollback** puts the working version back completely, with its service file, launchers and store, starts it and checks that it answers. Before, the computer could be left without a Hook.
- **Presets without launchers** (`assisted`, `manual`) no longer point agents at a launcher that is removed, or at a temporary npx folder.
- Usage snapshots and the cost list of a Claude account no longer share a file name, so an account named `cost` cannot overwrite the other. Existing files are taken over.
- After a new sign-in, the usage of the previous login is not shown for the new one.
- An account's usage shows the newest reading of each window with its age, and a credit counts as used up only when no money is left.
- A model is checked against the list of the Claude account that runs in the pane.
- A scheduled prompt for a session that is already open counts as run only once that session took it, also after a restart. Turning a schedule off while an event is being handled keeps it from running.
- Saving a file in the editor reports a conflict when another program replaced the file at the same moment, instead of overwriting it with the next save.
- A store file sent with damaged content is refused and the old file stays.
- A scheduled run that is reported as failed is also taken out of the queue, so it cannot start hours later, and a worker that did start is followed even if its status could not be written.
- An event waits for a retry when schedules cannot be read at that moment. A project with a broken schedule file no longer matters for the others.
- Reading many store files either gives all of them or an error, never a part.
- A message waiting for a tmux pane checks once more, right before it is typed, that the same conversation is still there.
- Keys pressed for an OpenCode question that has been replaced meanwhile are refused instead of answering the new one.
- A message from the phone reaches the agent it was written for. Two Codex or OpenCode sessions started close together, or with the same title in two projects, could be mixed up, and two messages sent at the same moment to tmux panes could be swapped. When Phren cannot tell, it asks you to try again.
- Permission requests and questions of OpenCode 2 can be answered from the phone again.
- OpenCode conversations of more than 20,000 messages are shown completely, and opening one shows the newest part at once.
- A reconnecting phone or desktop gets each message once and in order, also after a conversation was rewritten or the Hook restarted.
- Very long Codex conversations open without loading everything into memory, continue where they stopped after a Hook restart, and no longer show parts twice.
- When an agent rewrites its transcript while the phone is away, the phone gets the new history instead of a mix of old and new. Transcript pages carry an optional `revision` for this; a client can send it back when it reconnects.
- An idle conversation costs the Hook almost nothing to watch, and subagents in very long transcripts are found without reading them again.
- An answer from the inbox that arrived late after all can not be sent a second time. An answer or approval that could not be sent keeps its row, so it can be tried again.
- An inbox command that starts something in the background succeeds and says that it is still running.
- An inbox entry and its buttons are written together, also when the Hook stops halfway. Entries added by hand are never dropped to make room.
- An answer from the inbox stays open until the agent has it. If it does not arrive, the entry says so and can be answered again, and a second tap never sends it twice.
- A command started from the inbox that runs past its time limit is ended with everything it started, or the inbox says that this could not be confirmed.
- The inbox never drops its buttons or closes blocking entries because a file could not be read, and two questions in a row show as two.
- **Inbox**: an action that finishes late no longer closes a newer request with the same name. The new one stays open with its own button.
- **Scheduled prompts** that clean up an earlier run leave a pane alone when another conversation has started in it.
- Search in conversations finds OpenCode 2 chats, and finds the right text after an agent rewrites a transcript.
- A search interrupted halfway no longer leaves messages out or lists them twice.
- A later phone message with the same words no longer confirms a failed send after a Hook restart. Delivery receipts reuse saved line positions when available. The first lookup in a long chat may still read the whole transcript.
- The MCP tool **`hand_off`** checks the account of an exact target before sending, including in split tabs.
- Housekeeping keeps a folder that holds another repository, a commit only a local tag points to, or files the project tracks. It ends only the exact programs it showed, and closes a session only when that is known to be finished and its input is empty.
- Housekeeping no longer offers a folder for removal when a checkout inside it, also one inside `node_modules` or on a branch without commits, has work that is nowhere else.
- Housekeeping closes a pane only while it still shows the same conversation, and ends a process only after every terminal has said which processes are its own.
- A worker that keeps taking hand-offs reports every finished job. Phren stopped following it 24 hours after its start, however busy it was, so a lead working for days went silent. It now follows a worker until nothing has changed for 7 days.
- A worker whose terminal restarted is followed again when its pane is back. It was marked gone, or closed, for good a few seconds after the restart.
- A dispatch to a very busy computer is no longer refused with "Not installed" when that computer needs longer than 2.5 seconds to list its agents. It is asked once more, and then its launch decides; a dispatch that names an account is told to try again. Moving a session there says that the computer is busy.
- Pruning refuses an impossible retention time instead of deleting by it: `retentionDays=-1` removed every finding. It takes 30 to 3650 whole days, checked on every way to set it and again before the first deletion. A smaller number set by hand in the policy file now stops pruning until it is corrected.
- Consolidating leaves a file alone when it holds findings written as headings, which it used to drop.
- Moving old findings to the archive no longer removes one that only looks archived: a similar line in a reference document of yours, or a finding that mentions "consolidated:".
- Sync no longer overwrites a note or finding saved while it was merging, and leaves a conflict open when it cannot read one side of it instead of taking that side as deleted.
- A dream leaves a finding alone that was edited while the dream ran, and moves a truth of several lines as a whole.
- Editing or rejecting a review entry acts on its own finding only, not on another with similar or the same words. Approving one saves the finding again if it was pruned meanwhile.
- Two first entries of a day in a team journal, and one written while the journal is processed, are all kept.
- Removing a note by its ID never removes another note that mentions that ID.
- A note that says the opposite of a saved finding is saved when you promote it. A note is only marked promoted when its words are saved.
- Changing two access settings at the same moment keeps both changes.
- A job waiting in `phren heavy` or `phren fanout run` follows a changed `budget.yaml` at its next check. It kept the limits it started waiting with.
- Finishing an old merge in a team store never commits other files that were staged there.
- Pruning a team project follows that store's retention time, and the profile this computer uses.
- Lock files that phren left behind after a crash are cleaned up and never synced to other computers.
- Cleaning up never deletes a folder that holds a repository with commits or stashes that are nowhere else, also on other branches, under local tags, in submodules (deinitialized ones too) and inside `node_modules`. A `node_modules` with changed files that Git tracks stays as well.
- Closing a finished worker keeps its checkout when a file was changed after its last check.
- Approving "Close" in the inventory closes only the session you chose, not another one that took its pane meanwhile.
- Two saves of one file at the same moment can no longer overwrite each other when its name is written in two ways, and a saved file keeps its permissions.
- A search result says which version of the file it was read from only when that is certain, so a replace never works on a file that changed in between.
- A large video that arrives damaged can be sent again without starting over, and old unfinished uploads make room first.

## [0.4.12] - 2026-12-25

### Added

- MCP tool `change_findings` merges two findings or removes one, and can undo it.
- An inbox row for an agent that asks a question carries the question's choices (`question`, with `actions=1`), so a phone can answer it from the list.

### Fixed

- A question the Hook holds no longer shows "Allow" on its inbox row, and a question that waits longer than 15 minutes keeps its text there.
- A hand-off reaches a Claude session at an empty prompt while its helpers still run, also with a status line under the prompt or a footer that names no mode.
- A sender no longer gets an "uncertain" notice for a message that arrived meanwhile, or that a busy Claude still holds after a Hook restart.
- `--replace-queued` no longer sends a "failed" notice for each older hand-off it drops.
- `phren bridge update` also updates the `phren` command, which used to stay on its old version without a word. `phren status` and `phren doctor` say so when the command and the Hook differ. `--hook-only` leaves the command alone.
- Merging, editing, deleting and undoing in the memory graph act on exactly the finding you picked, in its own store. A merge keeps both findings' words, and undo never overwrites newer changes.
- In the shell, removing a finding takes the one you name, undo leaves newer edits alone, and skill actions apply to the skill shown in a filtered list.
- `/resume` starts fresh when this project has no saved conversation, instead of opening another project's.
- Team stores: automatic sync commits only the team's own files. Private files in the folder, staged or not, stay on your computer. Pull-only stores are never pushed.
- Sync never cancels or commits a merge you are resolving by hand, and `push_changes` never publishes conflict markers. It also sends commits an earlier failed push left behind.
- Consolidation no longer loses findings in files with Windows line endings.
- Findings accepted while the file was busy, or during a crash, are kept and written later.
- A finding you add again after retracting it is no longer lost when old findings are archived.
- When two computers reword the same finding, both versions stay and each has its own ID.
- An empty or unknown ID never edits or removes another finding or note.
- Rejecting an expired finding in the review queue removes it.
- Dreaming keeps a truth unless its exact words are saved as a finding.
- Findings and notes are no longer written into read-only stores, or into your personal store when the list of team stores cannot be read.
- Sync always uses this computer's store folder, even if the synced settings name another computer's path.
- A single finding saved by an agent keeps its type, citation and "supersedes" link. Text of several lines becomes one finding.
- Memory scopes hold everywhere: search, archives, prompt recall (with `PHREN_SCOPE`), memory detail, search summaries and team journals.
- Search filters by date, tag and status look at each finding. `include_history` finds superseded and retracted ones. Notes and review entries can be found again.
- Recall no longer shows a finding you just retracted, removed or reworded, nor projects outside the current profile.
- `get_project_summary` with `store/project` answers from that store only.
- Starting a session shows that project's own last summary and its five newest findings still in force.
- A write that times out finishes before the next one starts, and a leftover lock file that cannot be deleted no longer hangs phren.
- A computer without the Hook no longer turns the Hook off for the others on the same store.
- Restoring a backup waits for running writes. `phren doctor` renames a badly named project in all profiles, or changes nothing and says why.
- An approval answered from the phone is tied to the command on the screen. A newer question with the same choices is refused instead of being approved by the older one.
- An approval denied or expired while "Allow for this project" was being saved no longer leaves a standing permission. Of two answers to one OpenCode approval the first counts, also after a Hook restart. An answer to Codex while its connection is down says so and the approval stays.
- Two retries of the same phone message send it once. A message for an OpenCode session is recorded before it goes, so a restarted Hook does not send it again.
- A hand-off is refused when its pane shows another conversation than the one it names. A queued one still follows its pane, and the answer names the conversation that got it.
- Moving a session stops the old agent only while the pane still runs that conversation. It waits for an agent that was slow to confirm the hand-off request, and a move cut off by a Hook restart settles by itself instead of blocking the pane.
- A queued prompt whose sending was cut off no longer holds back another terminal in the same pane, and it can be cancelled.
- A worker is followed by its computer's identity, not only its name, and a sleeping computer no longer delays approvals and returns from the others.
- A message to a Claude session that switched account is no longer reported as failed because both accounts hold the conversation.
- A crash no longer repeats rows in a Codex chat, and a long OpenCode chat is no longer written again for every word of a reply.
- Housekeeping never deletes a cache or scratch folder that holds a Git checkout with work that is nowhere else.
- The version `phren bridge rollback` goes back to is kept, and checked before the running Hook stops. Scheduled runs left open by a restart are picked up even when the first read fails.

## [0.4.11] - 2026-12-25

### Added

- Every "Needs you" row can carry a recommendation and one button that carries it out: send the answer to the agent, allow what it waits for, open a page, or run a command. One tap on the paired phone does it once, for exactly the row it showed, and the row is gone. Only what costs money, deletes something or cannot be undone asks once more. A row closed by mistake can be put back. (`capabilities.inboxActions`; the phone app shows the buttons in a later version.)

### Changed

- `phren owner-inbox add` and the `owner_inbox` tool need a recommendation and an action (`--recommend`, `--action reply|open|run`, `--label`).
- Notices about swap, load, memory and a filling disk stay on the computer's page and in the conductor's hourly check. Only a disk with less than 5 GB free becomes a "Needs you" row and a push, once and in plain words. Open rows of the other kinds close by themselves.

### Fixed

- A dispatched session keeps the name it was dispatched under after `claude --resume` in another terminal, unless someone renamed it since.
- A session no longer shows agents "working in background" that finished long ago: the count is the agents working now, the same in the session list and in the agent list. Claude teammates count only while they work, and a background command only while its process runs. Finished agents carry the time they ended.

## [0.4.10] - 2026-12-25

### Added

- Every prompt a session shows (approval, question, dialog, password) has its own id, `agentStatus.promptId`. An answer from the phone that names it is refused when another prompt has taken its place, and nothing is typed. Older apps work as before.

### Changed

- The list of sessions and the first page of a chat come from memory, so they open at once on a loaded computer; the current state follows as soon as it is read.
- A chat's size no longer decides how fast it opens. The Hook keeps a small file of positions for each long conversation, so a restarted Hook also opens it from its end.

### Removed

- The size hint for very large chats: `transcriptBytes` on transcript frames, `fresh: true` on `POST /v1/sessions/move` and the capability `moveFresh`. A long chat needs no fresh start.

### Fixed

- Claude setup dialogs now show as blocked even when the terminal reports idle. Hand-offs wait and phone messages are refused until the dialog closes.

## [0.4.9] - 2026-12-24

### Changed

- Hooks answer sooner: on large stores the tool-call and end-of-turn hooks take about half as long, and prompts, `phren status`, `phren search` and `phren add-finding` are faster too. These commands now load from bundled files under `dist/short-lived/`.
- The Hook uses far less CPU on computers running many agents in tmux, and open chats no longer reload when more than 32 conversations are in use.
- Searches with few direct matches return several times faster on large stores, with the same results.
- The shell's Projects view responds at once on large stores, and its Graph view no longer rebuilds each time an agent's prompt is logged. The memory graph loads faster and stops drawing while its tab is hidden.

### Fixed

- Finished helpers no longer keep a session in the phone’s working count when the helper list arrives late.
- A hand-off typed into Claude is submitted also on a loaded computer: Enter waits until the text shows in the input box. If it still stays there, the sender is told at once that it was not sent, instead of "typed".
- Queued hand-offs reach Claude while its background task list is visible. Open dialogs still block delivery.
- An answer sent from the phone to a question Claude has already left is refused, also when Claude asks the same words again. Nothing is typed. The phone names the question by its `toolUseId` on `POST /v1/questions/answer`.
- An approval, an answer or a first message is refused when another agent has taken over the pane at that moment, instead of reaching it.
- The shell's Graph view shows new findings in team stores without being reopened.
- Starting a session no longer rewrites the global instructions file and rebuilds the search index when nothing changed.

## [0.4.8] - 2026-12-24

### Added

- Start a very large chat over with the same agent and account: `fresh: true` on `POST /v1/sessions/move` (capability `moveFresh`) has the agent write a hand-off and continue from it in a new conversation. Transcript frames carry the chat's size as `transcriptBytes`.

### Fixed

- A dispatched lead that ended its turn waiting for background work, such as a build in a queue, is no longer reported as stalled every few minutes.
- A worker's question for you comes back as "needs you" even while background work it started still runs, instead of as done.
- A worker that a finished background task has set to work again is no longer reported done with its previous reply. Its return waits for the new one.
- One finished turn is returned once, also when the worker was seen working in between.
- A worker that returned done and whose pane ends later is closed quietly instead of being reported gone.
- A lead that got a return or hand-off notice while its build runs is no longer reported done before the build ends.
- A worker that ends with "I'm now waiting for…", or says what it does after such a wait, is shown waiting instead of needing you.
- Without the optional code package, the Hook no longer searches for it, npm included, after every file change. That search could hold up everything else it does.
- The coding agent no longer reports a syntax error in a valid TypeScript file with an `enum` or namespace on older Node versions such as 23.5.
- A hand-off to a busy session no longer fails after 15 minutes. It waits as long as the session lives, up to 12 hours, and a working Claude session gets it in its own message queue at once.
- The notice of a failed hand-off names the session and the message's first line. A delivered hand-off no longer starts a turn in the sender's chat; `hand_off` with `status: true` still answers it.
- Listing sub-agents and matching prompts in a very long chat no longer parses every row of it: rows that cannot matter, such as tool output and pictures, are skipped by their bytes.
- A message a Claude session took as its turn ended, or just before a large picture or a lot of output, is no longer reported as failed or left waiting: the Hook reads the transcript from where the message was typed before it says so.
- `phren heavy --slots N` with fewer slots than the computer's budget no longer holds up the whole queue: while such a job waits for others to end, the jobs behind it may start, for up to 30 minutes.
- When a store cannot sync, the log, `phren status` and the session notice give Git's own reason, such as "Could not resolve host", instead of only the command that failed. Credentials in URLs are left out.
- The Hook no longer risks stopping when a file-change capture is given up while it still waits in line.
- A session that starts while another Phren sync is running skips its own pull instead of reporting that the store did not sync.

## [0.4.7] - 2026-12-20

### Added

- Browser agent (optional `browser` module, off by default): everyday tasks done in a Chromium profile on your own computer that stays signed in, driven by any harness. The Hook supervises the browser, and agents act through guarded tools over MCP (`browser_open`, `browser_read`, `browser_click`, `browser_type`, `browser_fill`, `browser_screenshot`, `browser_download`, `browser_tabs`, `browser_login`, `browser_ask`) or `phren browser do`. See [docs/browser-agent.md](docs/browser-agent.md).
- Browser logins come from your password manager through a command you configure. The Hook fills the fields itself on https pages of the open site, and agents never see the values.
- Send a browser task from the phone or with `phren browser task`; the answer comes back as a dispatch return. Watch the browser live from the phone and take over: while you hold control, the agent's actions are refused, and `browser_ask` hands you the browser when only you can go on.
- Proactive browser checks (`phren browser check`): quiet schedules that message you only when something needs you, including a morning brief.
- Send phone videos up to 300 MiB: `POST /v1/upload/part` takes an MP4, MOV or M4V in 4 MiB parts, in any order and safe to retry, and assembles the file when the last part arrives (capability `uploadParts`). The uploads folder's cap rises from 256 MiB to 1 GiB, counting held parts, which are removed after 24 hours untouched.

## [0.4.6] - 2026-12-14

### Added

- List live sessions across the fleet, including headless fanout and heavy workers under their parent sessions. See which slots are idle and which workers have questions. Answer parked requests, interrupt a busy session or stop a selected worker and its validated child processes.
- Place heavy jobs and fanout overflow on other computers. Anywhere dispatch checks each computer's own budget, current load and available harnesses. On macOS, placement now samples CPU use.
- Share verified Hook peers through a private store. Use the configured computer name in live sessions and Claude account listings.
- Resolve bare repository names from the project's remote, including GitLab. The Hook also recognises Ogg Opus audio in shared media folders.

### Changed

- Dispatch returns go to the lead that launched the worker. Leads can request silent dispatches. Return notices skip prompt recall, and a worker waiting for CI reports that it is waiting.
- Large conversations open on the last page without parsing the full history. Peer reads reuse SSH connections and skip offline computers. Status reads health from the running Hook.
- Faster prompts reuse compiled bytecode, load fewer modules and overlap Git status with index loading. Index updates reuse unchanged files and cached project topics.
- CLI and MCP errors suggest likely commands and actions and identify invalid options or missing projects. Doctor explains ignored topic settings, distinguishes missing links from repository-owned files and suggests a next step.
- npm releases try trusted publishing first and verify clean installs of every package before tagging, including when resuming a partial release.

### Fixed

- Hand-offs confirm submission before closing a worker. Codex checks the saved transcript position, recovers missed turn endings and uses rollout activity during long turns. Stale snapshots no longer lose starting workers, and launch failures reach the lead.
- Queued fanout workers stay accessible when they start. Status, messages, cancellation and stop follow the selected worker to its Hook. Launchers handle early termination and avoid re-entering Phren wrappers. Codex attach arguments and retries stay out of Herdr pane input.
- Bridge updates refresh tools in live MCP sessions and recognise a successful launchd restart after an I/O error. Dispatch repairs missing repository links and ignores unstaged submodule drift. Claude can read the launch brief folder.
- Unfinished-work warnings wait for background jobs and ignore older edits. Secret command cancellation stops descendant processes. Hook errors respect JSON log levels, and image errors identify unshared folders.

### Maintenance

- Updated dependencies and expanded cross-platform coverage for live Hook sessions, OpenCode discovery, MCP refresh and Gitboy's loopback listener. Separately versioned work includes desktop chat audio playback in message order and a guard against indexing the current directory for a project without a checkout.

## [0.4.5] - 2026-11-29

### Changed

- The owner Inbox counts only what blocks work. `phren owner-inbox add --blocks` (`blocks: true` in `owner_inbox`) marks an item work is stopped on. Only those items alert the phone; agent questions and blocked prompts still do.
- An open Inbox item that doesn't block closes itself after 14 days with no change. Posting the same add again keeps it. `phren owner-inbox list --all` shows what expired.
- One Inbox item per issue: an add with the same `--issue` updates the open item, and a list shows one row for each issue across computers with the others in `also`.

## [0.4.4] - 2026-11-29

### Fixed

- `GET /v1/sets` sends each linked computer's pinned SSH host key fingerprint (`sshFingerprint`), also while that computer is off. A phone that saved the same computer under another name can now recognise it instead of listing it a second time as "Not on this phone".

## [0.4.3] - 2026-11-28

### Added

- Paired CI reporters can send a failed step, test names, and a redacted log tail to the session that produced the change. The Hook waits for the session to become idle and exposes the failure as session card data for the phone. (#789)
- `phren bridge busy` reports interactive agent activity and machine pressure for a runner on the same computer. (#788)
- The Hook clears old, unused entries from allow-listed caches daily and when free disk space drops below 20 GiB. Housekeeping shows how many entries it removed and how much space the volume gained. (#975)

### Security

- Git changes from the phone or desktop now require the app to name the repository it expects. Update older phone or desktop builds that don't send it. Worktree removal uses the checkout from its preview, and project host connections use the checkout shown in Projects.
- Agents can no longer add custom hooks over MCP. Use `phren hooks add-custom`. Skills written by agents over MCP wait for `phren skills approve`.
- Phren no longer uses a store found in a parent folder until you accept it with `phren store accept`.
- The Hook runs a schedule only after it was approved on that computer: schedules you create or edit from the phone, desktop or `phren schedule` there are approved automatically; one that arrives by store sync waits in the Inbox (`phren schedule approve`).

### Changed

- Phren reserves pinned truths for explicit requests to remember a standing rule and rejects temporary text. Use `phren unpin` to remove a truth and `phren maintain review-truths` to review old or temporary entries. (#980)
- Recurring schedules created with `phren schedule add` continue the same agent session by default. Use `--session new` to start fresh each time or `phren schedule update <project> <id> --session reuse|new` to change an existing schedule. (#970)
- The npm release workflow supports trusted publishing and keeps the token fallback during setup. It verifies that each exact package version installs before continuing, and resumes partial releases from the same commit. (#974)

### Fixed

- Store sync retries credential failures hourly with a lightweight remote check. After an hour, the phone shows the block in machine health and the owner Inbox. Doctor keeps the first Git error with credentials removed. (#972)
- The Hook marks interrupted `phren fanout run` workers as gone once both the launcher and provider have exited on Linux or macOS. (#973)
- Cancelling a fan-out job stops providers that ignore SIGTERM and records the job as cancelled with exit code 130. (#973)
- The session overview uses the latest recorded Stop when counting running children, including after a Hook restart. (#973)

## [0.4.2] - 2026-11-28

### Fixed

- Claude and Codex launches from the owner's phone pretrust the resolved folder the owner chose, so startup can get past the harness's folder-trust screen. `PHREN_PRETRUST=off` still disables this.
- Store sync keeps the newest dream last-run marker and takes the upstream version or deletion of conflicting retired `tasks.md` files. It logs the retired-file resolutions once per merge.
- Doctor and the owner inbox report unresolved store conflicts while automatic sync keeps retrying. The inbox item closes when the store integrates the upstream changes.

## [0.4.1] - 2026-11-28

### Fixed

- Treat `tasks` as a retired module name in `.config/modules.yaml`: it is ignored without the "unknown module" warning, and every write by phren drops it, so computers still on 0.3.x can no longer bring the warning back.
- Publish `@phren/code` 0.2.15 to npm: its package now names the repository, which npm's provenance check requires, so the 0.4.0 release stopped before it.

## [0.4.0] - 2026-11-28

### Added

- Manage GitHub and gitboy issues through `phren issue`, MCP, and the owner-only `/v1/issues` Hook routes. Create and edit issues with checklists, claim them for a computer, comment, and close them.
- Dispatches can carry a forge issue. The worker brief asks for one summary comment and a closing reference in its PR. Dispatch returns show the issue and `dispatch_report` posts each PR link once.
- Owner Inbox items can link to a forge issue through the CLI, MCP, and Hook.

### Fixed

- Publish `@phren/code` 0.2.15 with support for the 0.4 CLI series.

### Removed

- Phren's local Tasks feature across the CLI, Hook, editor extension, desktop, and plugins. Existing `tasks.md` files stay on disk and are unused. The Tasks screen in older phone apps stops working when connected to a 0.4.0 Hook.

## [0.3.101] - 2026-11-27

### Added

- The owner Inbox on the phone. `GET /v1/owner-inbox?compact=1` returns a compact cross-computer read, with peers read compact under a 6 s deadline. The new owner-signed `POST /v1/owner-inbox/close` resolves or dismisses an item, checked against its revision. The new capabilities are `ownerInboxClose` and `ownerInboxPush`. A paired phone is alerted (push kind `ownerInbox`, category `PHREN_OWNER_INBOX`) when an open item it owns first appears on a computer, once per phone, with a send ledger in `<bridge>/owner-inbox-push.json`. Items from the shared store, such as stale tasks, and mirrored remote asks are listed but never pushed. After the upgrade, the first sweep alerts at most three open items updated in the last 24 h; `PHREN_OWNER_INBOX_BACKFILL_ID` names one more regardless of age. (#956)
- An owner Inbox item can link the forge issue it is about (`domain/owner/name#N`): `phren owner-inbox add --issue`, `phren_admin owner_inbox` and the Hook's add route. The link is stored as a title suffix so an older Hook still reads the store, and clients that send `?issues=1` get a structured `issue` field. (#959)

### Fixed

- Two tests that failed on Windows under load: the pane-probe deadline in search and the five-claim sync test. (#945, #946)

## [0.3.100] - 2026-11-27

### Added

- Phone control of a Mac's windows (macOS 14+, off by default; `phren mac-windows on|off|status` per computer). The phone lists windows with Screen Recording and Accessibility state, sees a still or a live H.264/HEVC view of one window (`WS /v1/mac/windows/stream`, paced for a phone's Tailscale link), and taps, types, presses keys, scrolls and drags in it. Every route requires the paired phone's owner-proof signature. A red indicator and a menu-bar Stop show on the Mac while a session runs; sessions end after 120 s idle. Requests are logged to `<bridge>/mac-windows/sessions.jsonl` without typed text. Capabilities `macWindows` and `macWindowStream`.

### Fixed

- Hook WebSocket eviction gives the 1008 close frame up to one second to reach the client before cutting the socket.
- The Hook reports a fan-out worker as gone, instead of running forever, when its `liveness.json` sidecar shows that both its launcher and its provider have exited on this computer. The store's launcher scripts that write the sidecar ship separately; jobs without one read as before.
- `@phren/code`: code lookups now find citing findings in the oldest archive halves (`.older.md`) too.
- `@phren/cli`: the Hook now prunes each move's saved launch intent (`<bridge>/move-intents/<id>.json`) like its conversation copy, so settled moves no longer leave them behind.
- `WS /v1/overview` now bounds each tick with one deadline, so a hung snapshot or read closes the socket with 1011 for a fresh reconnect instead of holding a stale overview indefinitely; a stalled resources read frees its slot after the same deadline. Hung shared Herdr snapshots and resource probes are retired after 30 s, unblocking their waiters with a stall error so a later read starts a fresh request; the overview's housekeeping badge read is bounded to 2 s with the last good badge as fallback.
- Dispatching Hooks on 0.3.100 or later report detected unsent Claude drafts once as `needs-you` and keep the text private. Worker Hooks on 0.3.100 or later keep occupied or unreadable composers open during auto-close.

## [0.3.99] - 2026-11-27

### Added

- `phren export vault <dir>` writes the store's findings, fragments and projects as a linked Obsidian vault (MQ 4.2). Every tier of findings is included, with lifecycle status in frontmatter; supersedes, contradicts and fragment links become wikilinks, and citations are text. The vault must be outside every Phren store and the source checkout. Running it again refreshes the generated notes in place and never touches your own files. `--project` narrows it, `--dry-run` prints counts, and `--force-unlock` clears a lock left by an interrupted export. See [Obsidian](docs/obsidian.md).
- `phren import vault <dir> --project <name>` copies an Obsidian vault's Markdown notes into the project's reference docs, where they are searchable and synced with the store (MQ 4.3). Re-importing updates changed notes and leaves the rest alone; `--prune` removes copies whose source notes are gone; notes the exporter generated are skipped. Wikilinks in reference docs and findings now link to fragments, ignoring code and comments.
- Dream proposals record accept and reject decisions: `phren dream apply --reject` and `--resolve`, alongside `--only`, write append-only decision files, and `phren dream status` shows proposed, applied, rejected, pending and conflicted counts per operation (MQ 3.13). Additions approved through the review queue are not counted. Run records and decision files sync with team stores.

### Fixed

- A process that changes `PHREN_PATH` now resolves the new store; changing directory alone still keeps the store it started with.

## [0.3.98] - 2026-11-27

### Changed

- Prompt recall in a session with no detected project (a conductor, or a session outside any project folder) holds every finding to the stricter cross-project relevance floor, so it injects less on loose word overlap (MQ 2.3).
- Findings are ranked by score first; a newer finding wins only when two scores are within 0.01 of each other (MQ 2.6). Other documents rank as before.

### Fixed

- Two flaky release-candidate tests: the agent's shell-checker tests use a fresh repository per test, and the 64-conversation search test batches its inserts.

### Tests

- Resolving a contradiction on an archived finding has conformance fixtures for topic archives and `.older.md` files, starting from a contradicted pair (MQ 3.5).
- The public recall eval has 7 new cases for project-less sessions and score-before-date ranking.

## [0.3.97] - 2026-11-27

### Added

- The owner inbox is the one place for owner actions (#932). An item can carry the command to paste, the task (`bid:`) and the pull request it is about, and a `key` that updates the same item instead of adding another. Its paste line ends with the `phren owner-inbox resolve` command for it. An item resolves itself once its pull request is merged or closed or its task is Done. The conductor and fanout skills tell workers to post merge commands, logins, tokens and decisions there.
- A dispatched worker that ends its turn waiting on CI, its own background work or a queue now returns `waiting`, with `waitingOn` (`ci`, `background`, `queue` or `other`) and the sentence it waits on, instead of needs-you (#933). A waiting worker is never an owner-inbox item and is never closed, and `dispatch wait` keeps following it. Return rows and `GET /v1/dispatch` carry `phase`: working, waiting, needs-owner or done.
- The Hook's session overview gives each tab whose turn ended but is not done a `waiting` field (`ci`, `queue`, `background` or `other`), so the phone can tell a session waiting on CI from one that needs the owner. A tab still running background work keeps its last reply.

### Fixed

- A pane that finished its turn is no longer closed 500 ms after replying while it still has background work. Close-self waits for the turn to end with nothing running, for up to 10 minutes, and a new prompt cancels it. A refused close of a dispatched worker is retried.
- A worker waiting on CI with an open task stays `waiting` instead of returning needs-you for the task. Stale-task rows in the owner inbox link their task.
- A 0.3.96 conductor no longer reads a 0.3.97 worker's CI wait as done: waiting workers also send the older "Stopped waiting" reason, and a stored needs-you return for a wait is corrected in place after the upgrade.
- Close-self never closes a pane that took a new prompt or has a queued hand-off while it waited, and leaves the pane open when it cannot verify the conversation and its prompt. OpenCode's second turn no longer cancels its own close.
- An owner-inbox paste resolves the item only after its command succeeds and only if the item has not changed since it was copied. A Done task resolves an item even while its linked pull request is still open; adding the same pull request with or without a key no longer makes a second item; items added on another computer paste with `--computer`, and a 0.3.96 peer gets a clear error for the new fields. GitLab links are kept for reference but do not resolve items.
- `dispatch wait` exits with an error when the Hook's 24-hour watch ends while the worker is still parked, instead of waiting forever.

### Changed

- The release candidate runs the macOS tests in two shards (#940), and pull requests run the tests that import a changed source file, on Linux (#941).

## [0.3.96] - 2026-11-27

### Added

- Agents now settle the tasks they take on (#934). A session that claims a task or moves one to Active has it recorded, and when its turn ends with such a task still open, the Claude Code and Codex Stop hook asks it once to complete the task with evidence, park it (`Blocker: …; Next: …` in its context) or return it to the Queue. `PHREN_TASK_STOP_CHECK=off` turns this off.
- Dispatch returns list the tasks the worker's session took on and how each stands (done, queue, parked or open). A finished turn that leaves one open returns needs-you, naming the task.
- An Active task untouched for a day appears in the owner inbox, and the next scheduled dream for its project moves it back to the Queue with a note. `PHREN_TASK_STALE=off` turns both off.
- `phren task audit` checks a project's open tasks against its code with the helper model. It closes the tasks shown done with evidence and adds a dated note to partial or obsolete ones. The Hook runs it weekly for projects with dreaming enabled, 40 tasks at a time, starting with the tasks audited longest ago. `PHREN_TASK_AUDIT=off` stops the weekly run.
- Task tools warn when a session holds more than three Active tasks, and when a task title runs past 80 characters. The title warning suggests a short title and the context to move the rest into.

### Fixed

- A merged pull request whose body says `Closes bid:<id>` now closes the task even when another pull request was linked to it first, on GitHub and gitboy. Every task write records its last activity, and moving a task out of Active releases its claim.

## [0.3.95] - 2026-11-26

### Added

- The recall eval reports judged precision: how many injected snippets were useful for their prompt, from cached relevance judgments (partial counts half), with the number of pairs not judged yet. It never calls a model. `--list-unjudged <file>` writes the pairs a judge still has to answer, `--judgments <file>` points a private run at its own cache, and `--check` fails when precision drops more than 2 points. The public fixture's judgments are committed beside its cases.
- Daily store health counts the ids clanker mode injected and how many of them the same session opened with `get_memory_detail`. The prompt hook's trace now keeps each printed id, and `get_memory_detail` calls in a Claude Code session are logged to `.runtime/memory-detail-opens.jsonl`.
- `phren status` shows the latest daily store health snapshot. It counts budget breaches, names them when there are at most three, and shows citation coverage, retired bullets, duplicate texts and IDs, and the size and largest class of `.runtime`. It flags snapshots older than three days.

### Changed

- The prompt hook now shows which prompt words matched the memories it injected, up to eight words with a count of the rest. Clanker mode shows the same words in one short line after its index.
- The prompt hook no longer injects a memory that matches the prompt much more weakly than the best one. A memory whose matched words carry less than 60% of the best memory's weight (rare words weigh more) is left out, and the recall trace records it as `below-best`. On a real store this raised judged precision from 57% to 64% and cut the tokens injected per prompt by 14%, with the same hits and false injections.
- The prompt hook now finds a prompt's words inside a memory's joined names: "allowlist" matches `lint-allowlist.txt`, "audit" matches `audit_log` and `install-hooks` matches `--install-hooks`. When two bullets in one file match the same words, it shows the shorter one rather than a long note that mentions them in passing. On a real store this raised hit@3 from 80% to 90% and judged precision from 64% to 66%, with the same false injections.
- The prompt hook no longer counts a word that appears in about half the store's memories or more ("work", or the store's own folder name) as one of the two prompt words a memory must match. A prompt about another product no longer pulls in a memory that only mentions the product's name next to such a word. On a real store this cut false injections from 5.0% to 3.3%, with the same hits and judged precision up from 66.5% to 67.2%.

### Fixed

- When two identical phone messages are queued in Claude Code, a delayed hook no longer marks the second delivered after the transcript has already confirmed the first. Claude can confirm a message before its transcript row arrives, and joined messages keep their confirmation across a Hook restart.
- The prompt hook now uses an archived finding's creation date or, when it has none, the date of its archive section. Old bug notes expire after 30 days, and a recently written finding whose cited code changed can still reach the prompt. Untagged findings in topic archives last up to 365 days.
- After Claude's reply, the phone keeps a session working while the background agents its Stop listed may still be running, instead of briefly showing idle before the Hook has found them. The overview, activity clock and dreaming use the same rule, and a child lookup that hangs or fails is retried rather than counted as zero.
- Phren Hook stops background checks such as Claude sign-in discovery when it shuts down, so a slow check no longer delays a restart. Agents already running in panes keep working.
- `phren shell` stays open when a skill folder contains a dangling symlink. Skill listing and linking skip symlinks whose targets are missing or are neither files nor folders.

## [0.3.94] - 2026-11-26

### Added

- Daily store health reports citation coverage: how many active findings have a citation this computer could check, how many of those name a file, and the share of each store's active findings that is.
- Budgets for what phren adds on its own, in the retention policy (`phren config policy set --budgets.openTasks=150`, an explicit 0 turns one off, and a value that isn't a valid number is refused). Past 150 open tasks, the prompt hook files no new task for that project and its trace line says so; a prompt that asks for a task, `add_task` and the apps still add one. Past 150 review entries, governance, TTL review, extraction, the tool hook, the coding agent's compaction and dreams queue nothing more for that project; an entry you or an agent queue still goes in. Extraction tries a held-back candidate again on a later run, and a dream keeps a held-back addition deferred until `phren dream apply` queues it. A project can set its own task and review budgets. Nothing is ever removed for a budget.
- Daily store health says which projects and folders are over budget and what that stops, groups `.runtime` by kind (code indexes, fanout archive, live fanouts, sessions, packages, logs, other), flags `.runtime` past 1 GB, and counts the prompts that filed no task because of a budget. `phren doctor` shows the latest over-budget list as a warning.
- Runtime age-out, off by default (`--budgets.runtimeAgeOut=true`): it removes a code index whose checkout is gone from this computer once it hasn't been rebuilt for 30 days, and fan-out folders that finished 30 days ago, and turns on the fan-out archive's 512 MB ceiling. It waits a week from the day this computer first sees it on, and for seven daily store health lines. Until then, the health line says what it would remove.

### Changed

- A finding's citation now names its repo by its clone URL, like `github.com/owner/repo` (a user name or token in the URL is left out), with the commit and a path inside the repo, instead of a folder on the computer that saved it. Any of your computers with a clone of that repo can check it, so a finding saved on the Mac checks on Linux. A finding saved without a citation, in a project with a checkout on this computer, now cites that checkout and its current commit, plus a file when the finding names exactly one file the repo tracks. Phren no longer guesses a file and line from the cited commit. A project whose `phren.project.yaml` names its `remote:` only cites a checkout of that remote, and a project registered at a folder inside a repo cites that repo. Older citations with another computer's folder are checked against a same-named checkout here when it has the cited commit. A clone other than the one a citation was written in may be behind or on another branch, so a cited file there counts as changed or gone only when the cited commit is in the history that clone has checked out. The prompt hook starts no git process for these citations: it uses what the daily check last recorded on this computer.

### Fixed

- `phren dispatch close-self` in a dispatched worker no longer loses the worker's report. The pane now stays open until the Hook records the worker's final return, then closes the usual way after the conductor reads it. The reply says `pending: true`; if no return is recorded within ten minutes the pane is left open. A pane with no dispatch still closes right away.
- The prompt hook now captures tasks and runs custom pre-prompt hooks even when no memory is relevant. It prints their notices and output, and otherwise stays quiet.
- On Windows, a finding saved with a file path that uses a short folder name (like `RUNNER~1`) now gets a portable citation, the repo's clone URL plus a file relative to it, instead of the absolute path.
- Hook install and update now remove old versions after a successful install, keeping the current version and the two most recently installed others. Versions still running or referenced by a launch script or service file are kept too.
- A finding with an older citation, one that names a folder on the computer that saved it, is now checked by the prompt hook and `search_knowledge` the way a new citation is: from what the daily check last recorded on this computer, with no git process. Before, they never looked at these citations. A cited file that's gone now keeps the finding out of your agent's context, and a cited line that changed lowers its confidence. A finding that cites code also no longer loses confidence as if it cited nothing; one saved with only its date still counts as uncited.

## [0.3.93] - 2026-11-25

### Added

- Background maintenance records daily store health counts in a local log, keeping the newest 400 entries.
- A store opened as an Obsidian vault no longer syncs Obsidian's own workspace state: the store's `.gitignore` now lists `.obsidian/`, added to existing stores the next time `phren init` or a relink runs.
- Superseding, retracting and resolving a contradiction now work on findings that have moved to the topic archives, including `.older.md`, found by fid or full text. Only that finding's line changes. If the text matches more than one archived finding, nothing changes and the matches are listed so you can pick one by fid. The finding a supersede points to can also be given as a fid from any tier.

### Changed

- `phren maintain gc` preserves commit history, and old session files and runtime logs are now pruned daily in the background.

### Fixed

- A finding whose citation points at a repo this computer doesn't have (a Mac path on Linux, say) is no longer hidden from your agent or flagged as a conflict. The same goes for a cited commit this checkout doesn't know (often a squash-merged or unfetched branch) while the cited file is still there. Only a citation known to be wrong here, a cited file that's gone, hides a finding, and only the computer that maintains the store files it for review. A cited line that changed since the finding was written now just lowers its confidence.
- Contradiction checks now include archived findings and show where each one lives. Adding a finding also catches exact duplicates in active archive bullets and names the original; similar wording and retired archive bullets do not block new findings.

## [0.3.92] - 2026-11-25

### Added

- Tasks show the work hanging off them. A task's new `Work:` record links its worker (dispatch id, computer, session, label, state), its branch or worktree, its pull request and its issue, on GitHub, GitLab or gitboy. The links fill themselves: a dispatch whose brief names a task (`bid:<id>`, its stable id, or its quoted title) records its worker there and the state follows the dispatch, a worker's `dispatch_report` records its pull request and branch, and every five minutes the Hook links pull requests whose body closes the task (`Closes bid:<id>`, as gitboy reads it) or whose branch names it; a body that only mentions a task links nothing. A merged linked pull request or a closed linked issue moves the task to Done once, with the reason in its history; nothing is ever reopened. `GET /v1/tasks` adds live state to open tasks with work (worker live, waiting or done; CI and mergeability; issue open or closed; a one-line `status`), and the new `GET /v1/tasks/detail` returns one task with fresh live state. A task's `GitHub:` issue link counts as its issue. Capability `taskWork`; `PHREN_TASK_WORK=off` turns the sweep and the recording off.
- The prompt hook keeps a local record of every prompt it saw in `.runtime/recall-trace.jsonl`: the prompt's keywords, which memories passed or failed the relevance floor and why (with the words that matched), what was injected, or why nothing was, including another agent's message it skipped. It is how injection quality gets measured over real use; it stays on the computer and is trimmed to the newest 5,000 lines past 4 MB.

### Changed

- The prompt hook no longer injects the same memory over and over in one conversation. Once a bullet has been shown, it stays out for the next 12 prompts of that session and the slot goes to the next relevant memory; it can come back after that, or straight away once Claude Code compacts or clears the conversation. In two days of one computer's history, 241 of 413 injected snippets were ones the same session had already been given, and one bullet was injected 62 times in a single session.
- Memory ranking now uses only explicit feedback and CI failures tied to a finding. Being injected often or recently, or being repeated in a session, no longer raises or lowers a memory's ranking.

### Fixed

- Memory in the `global` folder (rules and preferences that hold in every project) now reaches prompts asked inside a project. Search inside a project covered only that project and the shared team folders, so a global finding arrived only by luck. On one store, 3 of 4 questions about global findings now get them, against none before. The search inside a project also no longer stops early when a shared file happens to contain every word of the question.
- Long prompts now search for distinctive words that appear later, instead of filling every search slot with the first few words.
- The prompt hook no longer injects a memory because two everyday words happened to share a bullet. A question like "be honest, is this a good idea" matched a bullet containing "honest" and "good", and "compare these and tell me which you think is better" once pulled in an unrelated bullet with "give" and "think". A bullet that matches only two of the prompt's words now needs one of them to be a word the store rarely uses. Bullets matching three or more words are judged as before. On one store this cut false injections on everyday prompts from 7 in 60 to 3 in 60, without losing any memory a real question found.
- The prompt hook now shows the bullet that made a memory relevant. Deciding whether a document was relevant weighed rare words above common ones, but picking which bullet to show from it did not, so it could show a different bullet of the same document, matched on common words. On one store a quarter of injected snippets change to the bullet that actually matched.
- Words such as "projects", "prefix" and "latest" no longer make phren mistake a prompt for a code review, bug fix or build request, which could select unrelated memories or tasks. It now recognizes whole words and common forms such as "fixing", "reviewing" and "releasing", and treats a question about something that exits, crashes, hangs or times out as a debugging question. Fewer prompts are filed as tasks by accident: "check the latest config" no longer counts as a build request.
- The README and the governance guide now describe how findings age as the code does it: per-tag age limits (a decision never expires, a bug note lasts 30 days) and the real confidence curve. The README promised a 14-day expiry for "observations", which do not exist.
- Daily memory upkeep now covers attached team stores, using each store’s retention settings and a separate writer lease so only its maintenance computer changes its files. Missing and read-only stores are skipped.
- The prompt hook no longer injects memory into messages from other agents. A sub-agent's hand-back (`<agent-message>`), a message from another session (`<cross-session-message>`) and the harness's idle or delivery notices arrive as prompts, and the hook searched the store for each one: in two days of one computer's lookup log, 135 of 228 prompts that got memory were such messages. The hook now skips them the way it already skips background task results, so it adds nothing to them and spends no search time on them. Text the owner types, including pasted text that quotes an agent's message, is answered as before.
- The prompt hook no longer injects findings that were superseded or retracted. The index already left them out of `FINDINGS.md`, but once a finding moved to a topic archive (`reference/topics/*.md`) its status was ignored, so an agent could be handed a rule next to the finding that replaced it. On one store, 71 archived bullets carried such a status, and 4 of 5 questions about them got the retired bullet injected; now none do. Findings marked contradicted are still injected for now, because most of those marks need review first.
- The prompt hook now finds the right bullet in large topic archives. It ranked each document by how well its first 5,000 characters matched the prompt, but a topic archive or `.older.md` file holds hundreds of bullets, so the one a question was about usually sat further down. The archive then tied with unrelated documents, was ordered by file name, and lost its place to shorter documents that matched fewer words. Documents are now ranked by their best-matching bullet, the same one the hook checks for relevance and shows. On one store, questions answered by an older archive bullet went from 5 in 9 to 8 in 9, with no more false injections. The hook also splits a document into bullets once per prompt instead of once per step, and skips bullets that share no word with the prompt, so the slowest prompts got about 30 ms faster.

## [0.3.91] - 2026-11-23

### Fixed

- A video, audio file or picture an agent links from a Windows drive under WSL now opens on the phone. A render at `/mnt/d/Projects/andz/builds/ad/showcase/andz-combos-r1.mp4`, linked by a session in the WSL home folder, showed "Video not found on pj", because media outside the pane's repository was served only from the home folder. On WSL the Hook now also serves media from the mounted Windows drives (`/mnt/c`, `/mnt/d`), and on any computer from the folders listed one per line in `~/.local/share/phren/bridge/media-roots`. These resolve as `~root/<absolute path>` (`~root/mnt/d/Projects/...`) and stream in the usual bounded ranges, read-only, with the same rules as home: pictures, audio and video only, no name starting with `.`, no symlinks, no `..`. Works with the phone as it is.
- A chat link written `~/videos/out/clip.mp4` resolves to the Hook user's home folder even when the phone cannot tell where home is from the pane's folder.
- A bare media name such as `clip.mp4`, linked by a session whose folder is in no repository (home, for one), is found beneath that folder: the newest file of that name at most four folders down, within 400 folders and half a second, skipping hidden and symlinked folders, `node_modules`, `Library` and `AppData`. Other files are still not served outside a repository.
- On Windows, a path with a lower-case drive letter (`c:/Users/pj/...`) now matches the repository and home folder, which are spelled `C:/`.

## [0.3.90] - 2026-11-22

### Fixed

- A linked computer that is off no longer slows every other Hook. With one of six computers asleep, `GET /v1/sets` took 12 s, `/v1/owner-inbox` 10 s, `/v1/computers` 8 s and `/v1/health/details` 5 s on each of the others, on every read, because each read waited out the SSH timeout again; the phone waits on these. A Hook now remembers a peer that did not answer and answers for it at once with the same error. It checks again after 5 seconds, doubling to 2 minutes, with one TCP connect to the peer's SSH port instead of a login. Measured against the same computers the reads take about 3 s, which is the slowest computer that is on. A dispatch, a hand-off and a link still dial every time.
- A Hook makes fewer SSH logins to its peers. The phone reads `/v1/sets`, `/v1/computers` and `/v1/usage?peers=1` from every linked computer, and each Hook opened one login per peer per read: on one day a single computer took 4,786 logins from three other Hooks, up to 104 in a minute. Reads of the same peer that arrive together now share one login, an answer is reused for 5 seconds (the owner inbox and health details are still read fresh), and the identity directory `/v1/sets` asks peers for is reused for a minute, since asking made that peer log in to every peer of its own. `GET` routes take `refresh=1` to forget all of this and dial every peer. `GET /v1/metrics` counts peer logins by route under `peers`.

## [0.3.89] - 2026-11-22

### Added

- A video, audio file or picture linked in a chat opens on the phone from anywhere in the computer's home folder, not only from the pane's repository: an absolute path such as `~/videos/out/promo.mp4` outside the repository, or any relative path when the pane's folder is in no repository. Such files resolve as `~/<path>` and stream in the usual bounded ranges, read-only. Only pictures, audio and video; no folder or file whose name starts with `.` (`~/.ssh`, `~/.config`), no symlinks, no `..`. Other files outside the repository are refused as before. Works with the phone as it is.

## [0.3.88] - 2026-11-18

### Fixed

- `GET /v1/dispatch` no longer sends the whole receipt ledger, which reached a megabyte at about 550 receipts. A phone reads it every 20 seconds for the conductor card's one line, and on iOS that dropped Tailscale while the app was open. It now answers `{dispatches,total,truncated}` with the 20 receipts that have the newest activity, `?limit=` for up to 1024, `?id=` for one receipt, and at most 256 KB of receipts in any answer. `phren dispatch status` lists the newest 100. `phren dispatch wait` asks for its receipt by id; it used to fail with "Hook response is too large" once the ledger passed 1 MB.
- Every transcript page (opening, reconnect, live append, older, `GET /v1/transcripts/history`) carries at most 192 KB of rows, so a frame stays under 256 KB. It was 1 MB for the opening page and 4 MB for the others. A reconnect or live delta larger than a page arrives in order, a page per poll. A single row of several megabytes is shown with its start and end; rows over 2 MB used to be left out.

## [0.3.87] - 2026-11-17

### Fixed

- A Claude chat's live reply on the phone is no longer cut to about 20 characters a line, with a finished paragraph and the running command repeated under it. The Hook separates Claude's diff sidebar from the reply before previewing it, and took aligned, styled tool output (a test table, a diff) for that sidebar. A sidebar now has to be drawn in bold or dim/italic, at least 40 columns in.

## [0.3.86] - 2026-11-17

### Added

- OpenCode 2 (`@opencode/cli`) panes open in the phone's chat. OpenCode 2 runs one background service per user and the `opencode` in a pane is only its client, so the 1.x plugin never saw those panes: they sat on "Starting OpenCode…" and "Restore checkpoints could not be loaded". The Hook now asks the service which conversation a pane shows (by the pane's `OC | <title>` terminal title, or the `--session` it was started with), reads its transcript and live reply from the service, sends prompts over the service's API, shows its permission asks and questions on the phone and answers them there, stops a turn from the phone's Esc, renames the conversation, and reports when a turn starts and ends. Read on OpenCode 2.3.0; `PHREN_OPENCODE_SERVICE=off` keeps the Hook on the 1.x paths alone.
- An OpenCode 2 chat's model can be switched from the phone: the Hook sets it on the conversation over the service, for the turns after the current one, and confirms what the service holds. OpenCode 1.x still answers 422 with a direction to its `/models` picker.
- Launching OpenCode on a computer with OpenCode 2 works: the Hook creates the conversation in the service with the launch's model, agent and effort, starts the pane on it (`opencode --session <id>`), and sends the brief over the API. The 1.x flags it used to pass (`--port`, `--model`, `--agent`, `--variant`) do not exist in OpenCode 2's TUI.

### Fixed

- Switching a Claude chat's model from the phone works again once the chat has history. Claude Code 2.1.326 asks "Switch model?" before a switch that makes it re-read the conversation; the Hook never answered, timed out after 4 seconds and pressed Escape, so Claude kept its model. The Hook now chooses "Yes, switch to <name>" when the name is the model that was picked, and reports "Claude kept <model>" when Claude does not switch.
- A model switch reads only its own reply. An earlier "Set model to" line for the same model, still on screen, used to confirm a switch that had not happened yet.
- A switch that fails before Claude takes the command no longer leaves `/model …` in the terminal's composer, where it refused every later switch with "There's unsent text in the terminal".

## [0.3.85] - 2026-11-16

### Security

- `phren init` writes the store's `.gitignore` itself and adds any secret-bearing line an existing one lacks. The starter template's `.gitignore` never reached installs from npm (npm leaves `.gitignore` files out of published packages), so a store created with `npx @phren/cli init` ignored nothing: `.env` (where API keys go), `.runtime/` (credentials) and `.sessions/` could be committed and pushed. Run `phren init` again on such a store to repair it.

## [0.3.84] - 2026-11-16

### Added

- Housekeeping lists the programs holding the most memory, swap and CPU (`processes` in `GET /v1/housekeeping?inventory=1`, read live), with an End action: TERM, then KILL after 5 seconds. A program's helpers are one row, so ending Chromium ends its renderers too. Refused for other users' processes, Phren Hook, the conductor, an agent pane's own process, credential agents (ssh-agent, gpg-agent, keyrings) and programs the computer or your session needs. Command lines are shown with tokens and passwords redacted. `phren housekeeping` prints the list.

### Changed

- The swap warning fires on memory pressure, not on how much swap is used. Compressed swap (zram, macOS) holding idle pages is normal, so 19 GB of swap with half the memory free no longer warns. It warns when memory is nearly full, when the computer is reading pages back from swap while memory is short, or when swap is 75% full.

## [0.3.83] - 2026-11-16

### Security

- Event schedules fence webhook text in the prompt: each `{{payload…}}` value arrives inside `<webhook-value>` tags under a line telling the agent it was written by whoever triggered the event and is data, not instructions. A branch name, commit message or pull request title could otherwise read as instructions to an agent running with your tools.

## [0.3.82] - 2026-11-16

### Added

- Owner actions from the terminal work again once the phone signs owner actions: `phren conductor make`, `phren conductor stop`, `phren housekeeping --apply` and `--scan` wait for you to confirm in Phren on your phone, instead of failing with `owner-proof-required`. The phone shows what will happen and its answer carries its signature, so an agent cannot approve its own request. Needs a Phren app with owner confirmations.

### Security

- A linked computer can no longer change Git or remove worktrees on another computer through its Hook key (discard, checkout, commit, push, merge, checkpoint restore, worktree removal). No Hook-to-Hook flow uses those routes; before, a compromised linked computer could discard uncommitted work or force-remove a worktree directly, without going through an agent and its permission mode.

## [0.3.81] - 2026-11-15

### Fixed

- The Hook advertises `housekeeping` and `housekeepingInventory` in `/v1/health`. 0.3.80 served the routes but left both out, so the phone hid its Housekeeping screen.

## [0.3.80] - 2026-11-15

### New

- Housekeeping on every computer (`docs/housekeeping.md`). The Hook checks every 15 minutes, when disk first drops under 20 GB, and when the computer first becomes stressed. It serves `GET /v1/housekeeping`: warnings (machine-health findings), suggested cleanups, what it keeps and why, and 14 days of what it cleaned. With `?inventory=1` it adds every worktree, the biggest space users and every agent pane, each with an action or the reason it is kept. Approve, dismiss, restore and scan are owner-only routes the phone signs. One safety module decides every cleanup and never deletes work: no uncommitted, unpushed or stashed changes, no live process or pane, no `reset`, `clean` or `--force`. `phren housekeeping` reads it from a shell.
- Agent work respects each computer's memory and CPU. A per-computer budget (`~/.config/phren/budget.yaml`: workers, heavy slots, free-memory floor, load ceiling; defaults from the memory size, 4 workers and 2 heavy jobs on 31 GB) gates new work. `phren fanout run` (and the fanout skill's `run.sh`) queues a worker past it and says why, release priority first; `--wait` bounds the wait.
- `phren heavy [--priority release|normal|low] -- <command>` runs a full test suite or native build once the computer has one of its heavy slots, N at once instead of one shared lock; `phren heavy status` shows who runs and waits. When memory or load holds a job back, it names an enrolled computer with room and the dispatch that would run it there.
- `phren reap` lists dev servers, build daemons, test watchers, orphaned headless browsers, `pgrep -f` wait loops and test database clones agents left running, with age, idle time, memory, who started each and the command that stops it. It stops nothing.
- Dispatch to `anywhere` passes over computers past their memory or load budget (`overBudget` on `/v1/dispatch/capacity`); with none left it fails with `over_budget`, as does an agent's dispatch that names such a computer.
- The phone sees each computer's agent budget: `/v1/resources` (and the overview's resources frame) carries `budget`, with worker and heavy slots in use and waiting, the jobs holding them, and why the computer is over budget when it is.
- The fanout and conductor skills say how to share a computer: `phren heavy` for heavy jobs, stop what you started, never wait with a `pgrep -f` loop, commit in small steps, and `git stash` and rerere are shared by every worktree.

## [0.3.79] - 2026-11-15

### Security

- Owner-only Hook actions (release authority and its confirmations, raising a pane's permission mode, making or stopping the conductor, registering for alerts, linking computers) accept a request signed by the paired phone's key (`X-Phren-Owner-Proof`, capability `ownerProof`). After the Hook has seen one valid signature it refuses unsigned requests to those routes, so an agent on the same computer can no longer raise its own permission mode or change release authority through `hook.sock`. Phones that don't sign yet keep working until then. After the switch, make these changes from the phone; the terminal commands (`phren authority`, `phren bridge link`) are refused.
- Push relay: the per-address registration limit reads the address the proxy wrote, not one the client sent, so it can no longer be dodged per request; all phones together are capped at `PHREN_RELAY_SENDS_PER_MINUTE` sends a minute (default 6,000), so free registrations can't turn the relay's APNs key into a spam source; and the replay memory is bounded.

## [0.3.78] - 2026-11-14

### New

- `phren secret-exec [--prompt <text>] [--plist <key> [--field K=V]...] -- <command...>` answers a password prompt that is not sudo's from the phone, such as `fdesetup disable -inputplist` or `sysadminctl ... -password -`. The command gets the secret on its stdin (one line, or a plist with the secret under `<key>`); the agent that ran it never sees it. The phone shows the exact command (read from the process table), the agent's prompt, the input format and the session, and asks each time. The Hook checks that the secret can only reach that command, again right before it is sent. Needs a phone app with secret requests (`secrets=1` on the overview socket); with none open the request is refused.

## [0.3.77] - 2026-11-14

### Security

- Hook: approval and sudo alerts hide more kinds of credentials, matching the phone: `curl -u name:password`, other `Authorization` schemes, key, token and cookie headers, `sshpass -p`, registry logins and passwords in form data.
- Hook: what an agent changed is no longer shown on the phone when the change holds a credential. A diff with a private key, a known token format (AWS, GitHub, Slack, npm, JWT and others) or a password or token assigned in code is withheld and the file shows as redacted, and changes saved earlier are checked the same way. More secret files are recognised by name too: `.p8` keys, `id_ecdsa` and other SSH keys, `prod.env`, `.git-credentials`, `.pgpass`, keystores, `.tfvars` and `kubeconfig`.
- Dependencies: `@hono/node-server`, which the MCP SDK brings in, is now 2.1.8, past two moderate advisories (GHSA-jpvv-r467-5p4w, a backslash in a request path read as a separator; GHSA-qv5m-9pm6-hqp3, an unhandled connection reset during a WebSocket upgrade).

## [0.3.76] - 2026-11-13

### Security

- `phren unpair` lists the phones paired with a computer and removes one. It takes the phone's key out of `authorized_keys` and ends the open SSH connections that run only Phren, so a connection the removed phone already held stops working too; before, removing the line by hand left such a connection usable until it dropped. Phones and computers that are still paired reconnect on their own.
- `phren unpair` also removes the computer's notification registrations, so a removed phone stops getting approval, sudo and schedule alerts from it. Before, a phone whose key was removed kept receiving them. A registration is not tied to a key, so all of them go; phones that are still paired register again within an hour of opening Phren. `phren unpair --notifications` does only this step.
- Browser watch: a page in a watched browser can no longer grow a recording's metadata without limit. The recording keeps at most 500 navigations (ten new ones a second) and 100 pages, cuts each URL to 1,024 characters and each title to 200, and writes its frame counters at most once a second, not on every frame. Before, a page that navigated in a loop made the Hook rewrite an ever larger file each time.
- `phren pair`: nobody on the network can cancel pairing any more. Five wrong codes used to close the listener, so five requests from anyone who could reach the port ended it. They now turn off typing the code for that pairing, and a phone that scans still pairs. Requests from a web page are refused and not counted.
- Hook: only the owner's phone can register for notifications. A linked computer or an agent could register its own destination and receive this computer's approval alerts.

## [0.3.75] - 2026-11-12

### Security

- `phren pair`: the six-character code alone no longer authorizes a phone. The QR code and pairing link now carry a second, long secret that is never typed or sent, and only a phone that proves it pairs at once. A phone that proves just the code waits for you to allow it at the computer, whatever its request says; before, a request that left out the "typed" mark skipped that question, so someone who captured one pairing request on the network could work out the code and add their own phone. Scanning needs Phren for iPhone 1.0.59 or later; an older app is told to update or to choose Enter code, which still works.
- Hook: the routes only the owner may use (changing the release authority policy, answering a sudo request, sending or withdrawing queued messages, changing a session's permission mode, linking a computer) now also refuse a request that arrives through another computer's key. They already refused an agent's call.
- Hook on tmux: session, window and folder names that contain `#` are passed to tmux as plain text. tmux reads these arguments as formats, so a name could be read as a tmux variable or command instead of being used as written.
- Hook file routes and the store routes treat every spelling of a repository's `.git` folder as `.git` (other letter case, `GIT~1`, trailing dots or spaces), not only the exact name.
- `session_end` and `session_context` take only a session id: anything else names no session.
- Index globs must stay inside each project folder: `phren config index` and `set_config` refuse an absolute pattern, `..` or a backslash, and a stored policy holding one is ignored.
- Desktop: a store path from a linked computer is checked under Windows path rules too before it is laid out in the local mirror.
- Phren agent: the Python syntax check after an edit runs Python in isolated mode, so it loads only the interpreter's own modules.
- Dependencies with published advisories moved to their fixed releases: DOMPurify 3.4.17 (the desktop's editor), ip-address 10.7.6 (through the MCP SDK), Vite 8.3.7 and @azure/msal-node 7.2.1 (build tools).

## [0.3.74] - 2026-11-09

### Added

- Messages that other agents send a Claude session (teammates, subagent hand-backs, other sessions) now reach the phone's chat view with the sender's name, as the terminal shows them.

### Fixed

- Answers sent from the phone to Claude's questions are checked in full before submission; unexpected cursor positions, existing text, and incomplete redraws now stop with a clear error.

## [0.3.73] - 2026-11-08

### Added

- `phren dispatch local <project>` places a worker on this computer, with the prompt from stdin (`--prompt-file -`), a durable `--idempotency-key` (a repeated key returns the same dispatch with `existing: true`), and `--worktree [--branch <name>]` for a fresh isolated clone per dispatch.
- `phren dispatch wait <dispatch-id> [--timeout <seconds>] [--json]` streams one dispatch as NDJSON (`running`, `needs_you`, then a final `done`, `failed`, `gone` or `timeout`) and exits 0, 1 or 124.
- `phren dispatch close <dispatch-id>` (or `--idempotency-key <key>`) cancels a dispatch, stops its agent and closes its pane; a repeated close answers `closed: false`.
- Keyed dispatches are built for gitboy's runner: local only, Claude or Codex in supervised mode, a clean environment with no inherited tokens, SSH keys or credential helpers, and Git authenticated only by a stored gitboy `gba_` agent token passed as a file. Launches survive crashes without relaunching, and clones are cleaned up once the worker is confirmed gone (failed ones are kept for seven days). Requires Git 2.40.
- `phren browser env` takes `--session`, `--json` and `--fish`, so sessions started before a Hook update can opt in to browser watching. The prompt hook suggests it once per session when a prompt mentions Playwright or a browser.
- Live session rows report `browserWatch` (`on`, `off` or `unknown`) so the phone can tell whether an agent's browsers will stream.

### Changed

- Bun runners opt in to the browser shim explicitly with `--preload` and `initPage`; the Hook no longer sets `BUN_OPTIONS` in every pane.

### Fixed

- The Hook no longer burns a core on a busy computer. Its overview re-read every session's whole transcript (over 100 MB for a long one), probed every project folder through throwing lookups, and re-parsed every fan-out manifest and turn record per session; transcripts are now read from where the last read stopped and the rest are cached until their files change.
- Claude's status line runs one small forwarder that reports to the running Hook instead of loading the Hook bundle on every refresh. Installs under different node versions had wrapped the previous wrapper, so one refresh ran several bundles; any such chain is collapsed to the owner's own status line on the next install.
- `hook-prompt` skips background-agent notifications and teammate messages, and the hook commands start faster.
- The phone's streamed Claude reply preview no longer mixes in text from Claude's diff sidebar, and a long reply that already landed is not shown again as a preview.

## [0.3.72] - 2026-11-07

### Added

- Watch agents' Chromium Playwright browsers live from the phone and replay them. Panes the Hook starts load a small shim (`NODE_OPTIONS`, `PHREN_BROWSER_SOCKET`, `PHREN_BROWSER_SESSION`) that streams screencast frames and navigations to the Hook (`GET /v1/browsers`, `/v1/browsers/stream`); recordings are kept for replay. `phren browser env` prints the environment for a shell the Hook did not start.
- Drive a watched browser from the phone with an explicit handoff (tap, scroll, type and keys, one holder at a time, released after 120 s idle), and `phren browser ask "<reason>"` lets an agent wait for the owner to log in or solve a captcha.
- Citation freshness checks GitHub-hosted citations against their gitboy mirror.

- Dreaming: an offline pass, off by default, that reads a project's recent transcripts and corrects, merges, captures and reorganizes its memory with evidence for every change. Configured as the `dreaming` domain (store-wide or per project), it applies and logs its changes or proposes them (new findings to the review queue, the rest for `phren dream apply`), writes one page per subject under `reference/pages/`, keeps truths and always-injected context under `injectBudgetKB`, and ships an eval (`phren dream eval`) scored against a fixture project. See `docs/dreaming.md`.
- Private repository-qualified task links and `phren tasks reconcile`: preview merge completion before opting in, retain merge evidence, flag closed PRs and work needing verification, and capture links from dispatch reports without publishing task identities to GitHub.

### Fixed

- A sub-agent's stream waits for its transcript to appear instead of going silent.
- Cross-harness session moves continue from saved history and keep a held brief's publication.
- Fewer repeated snapshot scans and status frames in the Hook.

## [0.3.71] - 2026-11-02

### Fixed

- Answer Claude's multi-question dialog when a narrow pane wraps its tab bar: the wrapped rows are rebuilt (including a split inside Submit or a label, emoji and wide characters, and a trimmed wrap space), so answers no longer fail with "Nothing was sent".

## [0.3.70] - 2026-11-02

### Fixed

- Recognize every supported Claude permission-mode footer when clearing resolved dialogs, including accept-edits and bypass-permissions, so question cards, tmux blocked status and permission holds retire at the empty composer.

- Restore Claude plan confirmations and wrapped Claude/Codex dialogs in narrow panes, including AskUserQuestion footers. Resize and incomplete screen reads preserve pending permissions. Screen confirmation now takes a separate 300 ms second read with a 400 ms read budget; default discovery is 350 ms and phone status updates every 500 ms.

- Hook question cards require an active harness dialog at the bottom of the live screen. Screen-only blocking requires two consecutive observations and clears on disappearance; ordinary numbered output, quoted dialogs and stale rows no longer become questions. Released Claude permissions that disappear between reads retire after their initial draw grace. Transcript questions resolve by identity on their result, the next assistant turn, Stop or an owner prompt, even when the result never arrives.

## [0.3.69] - 2026-11-01

### Fixed

- Unnamed Claude phone launches and schedules enforce account pools and roles even without a usage reader. Headless schedules use their owning store for project pool rules. Helper runs require the owner’s explicit `role: helpers`, including accounts named by a team project.

- Hook delivery follow-up observes legitimate working turns without expiring at 30 seconds, then waits up to 30 seconds after the pane finishes for confirmation. It never sends delayed Enter keys: tmux and Herdr cannot atomically verify Claude's full composer and submit it. Unconfirmed messages remain reviewable with a reason and may still settle from a late submission hook. Recorded Claude nonbreaking prompt separators are recognized without normalizing message whitespace; wrapped or collapsed inputs are reported as unverifiable rather than submitted. Starting panes receive no blind recovery keys.

## [0.3.68] - 2026-11-01

### Added

- Claude queued phone messages carry `phrenDeliveryId`, the Hook’s own delivery id bound to that individual enqueue occurrence after the send’s transcript cursor (never Claude’s `deliveryId`/`commandUuid`), on the enqueue, its accepted removal, `popAll`/cancellation withdrawal, dequeue, and the submitted turn that replaces it, so a client can join the queued and sent copies of one message without retiring an earlier identical turn; bindings are kept beside the delivery records in `deliveries.json.queue.json`.
- Checkpoint rows and Claude transcript entries now carry an optional `promptEntryId` for an exact chat-turn file restore. It is the Claude hook payload’s normalized `prompt_id`, also persisted on the matching user transcript row, and never replaces the existing turn, line or message ids. Codex and OpenCode omit it.
- Isolated-worktree turn checkpoints with preview-token guarded file restore and recovery checkpoints for undo, advertised by the Hook’s `turnCheckpoints` capability.
- Event-triggered schedules: version 2 definitions with payload equality filters, capped prompt templates, coalescing and persistent delivery dedupe; authenticated schedule event ingestion and signed GitHub workflow/check completions, bounded decision history, and the `scheduleEvents` Hook capability. A file with an event schedule requires this event-capable Hook version on every computer that reads it; upgrade all of them before adding events, because older Hooks skip the entire version 2 file, including timed schedules.
- Hook-held “After this turn” prompts: a persisted, conversation-bound FIFO queue that sends one item per confirmed turn boundary while the phone sleeps, with edit/cancel routes, delivery settlement, safe restart handling, `afterTurnQueue` capability and `queuedPrompts` session counts.

- `GET /v1/conversations/search` searches the settled user and assistant text of Claude, Codex, Copilot and OpenCode conversations this Hook can read. It matches all query words case-insensitively, returns the newest conversations first with a 200-character snippet, the transcript row the chat stream numbers, the live pane (or null) and the source, and pages with an opaque cursor. The Hook keeps a bounded SQLite index beside its other state, advances it from each transcript's size and mtime within a shared request deadline and per-request file and byte budget, publishes only messages from finished turns (queued prompts retain their entry IDs and wait for consumption and completion), and marks a first search `partial: true` until indexing catches up. Codex threads that exist only in its SQLite store are discovered with a resumable cursor and materialized fairly alongside ordinary transcripts; completed history stays searchable while a newer turn runs. Capability `conversationSearch`.
- `GET /v1/terminals/resolve?ref=<token>&from=<pane>` opens a terminal reference from chat text: a Herdr pane (`w2E:p1`) or tab (`w2E:t1`) id, optionally prefixed by a computer (`MacBook/w2E:p1`). A bare reference resolves on this Hook, this computer's own names resolve locally, and a verified peer's reference is forwarded over its pinned SSH pipe. The answer names the live terminal's computer, server, pane, tab, workspace, title, agent and status; a malformed reference is 400 and a missing terminal or unknown computer is 404 `terminal-not-found`. Advertised as `capabilities.terminalResolve`.
- Safe worktree removal: `POST /v1/git/worktrees/remove/preview` describes a linked worktree's dirty and untracked files, submodule commits no remote branch contains, and live sessions on every running terminal server, and returns a token for that exact state; `POST /v1/git/worktrees/remove` removes it only when the recomputed token matches, using `--force` solely for changes the preview showed. The main checkout and the requesting pane's own checkout are refused, live sessions block removal, as do locked worktrees and clean worktrees with initialized submodules, failed or incomplete session discovery refuses the request, and the branch is never deleted. Hook advertises `worktreeRemove`.
- Unread replies across the phone and the desktop: session rows from `GET /v1/workspaces` and the `/v1/overview` socket carry `completion: {id, at, entry?}` for a finished turn and the `seenCompletion` a person last marked seen (capability `sessionSeen`). The optional `entry` is the transcript row’s `line` key as a string; clients auto-mark only after displaying that row or a later one in the active conversation. Without it, seen/unread stays manual. `POST /v1/sessions/seen` stores that mark per pane beside its turn record, or clears `seenCompletion` with `unread: true` only when the stored mark equals the completion supplied.
- `WS /v1/git/watch` streams live Changes: a debounced `changed` frame when a pane's checkout, a child's worktree or a listed worktree may have changed, with `ping` heartbeats, one shared watcher per checkout and a 16-checkout cap. Advertised as `capabilities.gitWatch`.
- Session rows carry `statusSince`, the ISO time the agent status they send last changed, so the phone can say how long a session has been waiting rather than how long ago its tab last changed. It follows background work that turns idle into working, is not reset by a title, label or activity-counter change, survives a Hook restart, and older Hooks omit it.

### Fixed

- Chat-turn file restore can select checkpoints through an exact prompt identity. Unsupported or unavailable identities disable the action instead of matching prompt text or time.
- Claude live reply previews exclude background notifications and terminal chrome; task-notification user rows are normalized as background notices.
- Claude approvals answered in the PC terminal now clear on the phone even when Git change capture is disabled.
- Tool completion matches the approval's tool-use ID, or inputs regardless of key order when IDs are unavailable, so unrelated calls cannot clear it.
- A tmux pane blocked by a permission request returns to working after its observed dialog disappears; unreadable screens keep it blocked.
- Claude approval cards and notification actions clear when their confirmed terminal dialog disappears, even without a later lifecycle callback, after tmux reports the pane working, or after the hold expires.

- A Herdr socket reply that keeps trickling bytes without a newline no longer keeps the phone's terminal spinning forever: the request now has an absolute deadline instead of an inactivity timeout, so it fails with `herdr-timeout` as intended.
- Claude pane chats follow the foreground conversation after a clear or resume even when Herdr and the Hook's binding still name the old session, using the existing cached process probe.
- Shell cards no longer show Git capture errors from abandoned before-snapshots. A repository’s capture error appears on only the first affected card across conversations, until capture succeeds again.
- Secret scanning names an AWS secret access key written as `AWS_SECRET_ACCESS_KEY=...` correctly; it was caught before, but only as a generic long base64 secret.
- A transcript stream no longer spins re-reading the pane when the phone asks for older history before the agent has written its transcript.
- The Hook no longer accepts a forwarded peer identity whose fingerprint or id is not a string (an array holding a valid value used to pass the format check).

## [0.3.67] - 2026-10-31

### Added

- Machine health findings: `GET /v1/resources` and the overview socket's resource frames carry named health findings (memory growth, swap and disk trends, load against cores, orphaned processes, simulators left running), and slower probes check restart loops, backup age, pending updates, recent crashes and out-of-memory kills, GPU and stale locks. A new high-severity finding is pushed to the phone once. The `machine_health` MCP action reads every linked computer's findings, and the conductor's hourly watchdog uses it.

### Fixed

- Claude account choice on Windows: the `claude auth status` probe now runs through a shell there, so an npm-installed `claude.cmd` answers instead of reading as unknown and letting a lone Console (API) login be chosen automatically without a role.
- Account pools: when the harness inventory is slow or fails, this computer's `accounts.yaml` roles and pools still apply instead of falling back to the default account, and an unreadable file keeps enforcing the last policy that restricted anything. A lone API (Console) login is never chosen automatically without a role. The login-type check is bounded and remembers each account's last known type, tied to a hash of that login rather than the whole config file. The helper tool now requires `role: helpers`.
- A PR report the integrator keeps refusing is retried with back-off instead of on every tick.

## [0.3.66] - 2026-10-31

### Fixed

- Shell tool cards in a busy, large checkout no longer show "Changes unavailable: Git change capture failed or timed out" under most calls, including read-only ones like `grep` or `git log`. Each shell call started one Git process per path its command named, plus four per repository, in turn through two shared slots, so parallel calls queued past the 2.5 s hook budget (8 parallel calls naming paths in five worktrees under load: 12 of 24 failed, p90 2.5 s). Repositories are now found without Git and remembered, and calls that overlap share one read of each repository's working tree and one scratch object store (same load: none failed, p90 0.7 s). A capture that still runs out of time shows no changes rather than an error; a real failure (Git missing, a corrupt repository) is shown once per conversation, not on every row.
- A broken repository's "Git change capture failed" warning no longer repeats when a Git-backed shared store is captured alongside it: a failed capture now marks only the repository that failed, so a later success in another repository that also captured the store cannot clear the broken one's mark.
- On Windows, saving a governance config file (such as a retention policy) or the memory scores could fail with `EPERM` when another process was reading it at that moment. Those writes now use the same bounded rename retry as task and finding writes, and remove their temporary file if it gives up.

## [0.3.65] - 2026-10-31

### Fixed

- A computer whose Claude homes are signed in to the same login no longer fails the phone's whole usage answer with "returned invalid account usage": `/v1/usage?accounts=all` sends one row per login, named after the default home with the freshest report, while account choice and failover still see every home.

## [0.3.64] - 2026-10-30

### Fixed

- Launching a projectless agent from the phone right after the Hook started could fail with "could not complete this request": the launch needed the store folder that startup was still creating. It now creates the folder itself.
- On Windows, saving a task or finding could fail with `EPERM` when another process was reading `tasks.md` or `FINDINGS.md` at that moment. The write now retries the rename briefly, and removes its temporary file if it gives up.
- On Windows, taking a store lock (such as the owner inbox's) could fail with `EPERM` when the previous holder released it at the same moment. It now retries for a bounded time.

## [0.3.63] - 2026-10-30

### Fixed

- `phren pair`: when two phones typed the code at once and the first was allowed, the second could still be asked about, and refused, while the first phone's key was being written. Pairing now closes the moment a phone is allowed, so the second phone is told pairing is closed and never asked.

## [0.3.62] - 2026-10-30

### Added

- `POST /v1/prompt/queue` sends a working Claude Code pane's queued messages to the running turn now, or withdraws them unsent, with Claude Code's own keys (send now, then pull back into the input and clear it). It acts only when the pane's input box is empty and nothing is held there, and says so when the input did not clear. Capability `queuedMessageActions: ["claude"]`.

## [0.3.61] - 2026-10-28

### Fixed

- The owner inbox no longer opens an SSH login to another computer every five seconds. With the conductor module on, each open blocked or needs-you dispatch on another computer was re-checked over SSH on every activity tick, with no age limit: a receipt days old was polled forever, about 17,000 logins a day to one computer, which loaded it and crowded out phone connections. For a dispatch the returns loop watches (24 hours), the item now comes from what that loop already stores, refreshed every 15 seconds. An older one is asked about at most once an hour per computer, and a failure is waited out as long. A worker reported closed, or gone after the returns loop stopped watching it, now closes its receipt unless its return is still unread. Each peer request's `peer-*` known_hosts folder is removed on every exit path, and folders left by a Hook stopped mid-request are swept.

## [0.3.60] - 2026-10-28

### Fixed

- A summary-by-target move's saved conversation (`<bridge>/move-intents/<id>.conversation.md`, up to 2,000,000 characters) no longer stays on the source computer for good. It is removed on the next pass over the moves once the move has moved or failed, or when its move record is gone, and after seven days in any case. It is now listed in the Hook module's local files and in `docs/footprint.md`.
- A phone message to a Codex 0.155 session (whose history the Hook copies out of Codex's thread store) can now be confirmed from that copy, without an earlier identical message standing in for it. Each copied message row is stamped with when Codex created it (or when its turn started), so an earlier "yes" is never taken for a new one. A message waiting in Codex's queue counts as taken only once its consumption marker is written, matched by key as the chat timeline already does.
### Added

- A phone message's receipt names the transcript row it landed as, so the phones can stop matching a pending send to the transcript by its text. `POST /v1/prompt/status` and the stream's `delivery` frames carry `landed: {line, uuid?}` once the message is delivered and its row is found: the row's line as the conversation stream numbers it, and Claude's row `uuid`. A Claude message settled by its hook before its row was written claims that row when it appears, as a Codex one already did, and the frame is sent again when `landed` is known.
- A summary-by-target move now copies the whole conversation, not just the excerpt that fits in the brief. The source reads the whole transcript (up to 64 MiB), not the 512 KiB tail the hand-off reads. For a Claude or Codex destination, the receiving launch pulls the copy page by page from the source's intent route (`?conversation=<offset>`), checks its length and hash, redacts it again and puts it in the new agent's brief folder as `conversation.md`, and the brief says where it is. Either Hook being older leaves the excerpt alone. `capabilities.moveSummaryByTarget` and `capabilities.moveConversationCopy` tell clients which Hooks take the explicit continuation and the copy.
- `POST /v1/git/pulls` now names the checkout (`repository`) and the hosted repository (`remote`, as `domain/owner/repo`) it listed, and `POST /v1/git/pr/merge` takes `expectedRemote`. A merge whose checkout's remote has since been pointed at another repository is refused with 409 `git-remote-changed`, so a phone cannot merge a same-number, same-head pull request in a different repository after a remote retarget or a pane move. On GitHub the repository is the one `gh` resolves, and the merge names it with `--repo`. Advertised as `capabilities.gitRemoteIdentity`.
- API credit left and expiry in usage. Each entered credit's usage window now says `remainingUSD` and `expiresAt`, and a Claude row with credits carries `apiCredit` (dollars left, total, used, and the soonest expiry among credits with money left). `phren dispatch usage` adds a total line and `account_usage` names each account's credit left. A credit that expires after its report is dropped instead of shown as reset. Still the owner's entry and a local estimate: Claude Code exposes no Console balance.

### Fixed

- A spent API credit no longer marks its account out of quota, or near its limit, in `phren dispatch usage` and `account_usage` while another credit still has money. An account's credits are one balance there, as dispatch already counted them: a spent $20 promo beside $95 left of $100 reads 79% left, not "low, 0% left". When the credits are the tightest room, the summary names the soonest expiry among credits with money left, never a spent credit's, and never as a reset.

## [0.3.59] - 2026-10-28

### Added

- Account pools and roles, opt-in, recorded and reported but not yet enforced. A Claude account slot can carry a `pool` tag and a `role` (`helpers`, `last-resort`, `off`), and a project or a computer can list its `allowedPools`. Set them with `phren bridge accounts pool|role|allowed-pools` or the owner-only `POST /v1/accounts/claude/settings` and `POST /v1/accounts/allowed-pools` (capability `accountPools`). `/v1/harnesses` reports them.

- A `helper` MCP tool (conductor module; not a core tool, so `phren_admin(action: "helper")` in `core`) runs one small task as a headless `claude -p` under the project's helper account and model (`helper: { account, model }` in `phren.project.yaml`, haiku by default) in the lead's project folder, and returns the reply. It bills that account, not the lead's login, which Claude Code's own subagents can't: the lead's login, routing and pane variables are removed. Read-only unless `allowEdits`, no MCP servers, bounded by `timeoutSeconds` and cancellable. Refused outside a project's folder, without a helper, for a role `off` account, a pool the project or computer leaves out, or an unreadable `accounts.yaml`. Each run's cost counts against the account's entered API credits (the cost ledger is now written under a lock) and is logged to `<bridge>/usage/helper-runs.jsonl`.

- Account pools and roles are enforced in dispatch placement, Continue in… and a stopped worker's continuation. An account outside the project's or computer's `allowedPools` is refused even when named (`code: "account_pool"`). An automatic choice never takes an `off` account or a Console (API) login with no role, and takes a `last-resort` account only when no other has room. With pools or roles in play, dispatch names the chosen account in the launch and says why in `accountChoice`. Continue in… availability lists each login's `pool`, `role`, `console` and `poolRefused`, and the sending computer checks the project's list again. Same-computer moves and `resume` account switches check a named account's pool. `/v1/harnesses` marks Console logins `console: true` and an unreadable `accounts.yaml` `poolsUnreadable: true`; a config that can't be read allows no pool. Nothing changes without pools, roles or Console logins; account failover stays off unless enabled. Launches from the phone and schedules don't apply pools yet.

- The phone can pick and boot a Mac's iOS simulators, and swipe and scroll in them.
  - `GET /v1/simulators?all=1` (capability `simulatorDevices`) lists every available iOS device with its state, booted first.
  - `boot` and `shutdown` take any available device and treat one already in that state as done. `boot` opens the device's Simulator window, which taps need.
  - A `drag` action (capability `simulatorDrag`) moves from point to point over `durationMs` (default 300) through the input helper.
  - The helper is rebuilt, so macOS asks for its Accessibility grant once more.

- A chat whose Claude account is out of usage can now move to another computer. When the source transcript ends on Claude's usage-limit reply, or the request says `continuation: "summary-by-target"`, the Hook no longer asks the exhausted agent for a hand-off. It sends the peer the newest turns of the conversation, fitted to the brief, with the branch, HEAD, changes and original brief, and the new agent writes the hand-off itself and continues. The move records `continuation: "summary-by-target"`. On the same computer this is refused; `continuation: "resume"` switches accounts there.
- Signing in a signed-out Claude account slot from the phone: `POST /v1/accounts/claude/add` with `{slug, mode: "sign-in"}` opens a pane running `claude /login` under that slot's own home (the default slot included), refusing a slot already signed in; `{slug, mode: "sign-in-status"}` says when it is signed in. `/v1/harnesses` marks signed-out slots `signInAvailable`.
- A conditional interrupt for a held hand-off: `POST /v1/sessions/move` with `{id, interrupt: true}` sends Escape to the old agent only while the move's hand-off request is still waiting for its step, checked under the lock that types the request, and answers `{interrupted: true}` or why not (`idle`, `typed`, `writing`, `finished`). It sends one Escape per move, the way `/v1/keys` does for served OpenCode and app-server Codex panes. The phone's "Stop <agent> and hand off now" can no longer interrupt the hand-off it is waiting for.
- `phren dispatch returns --watch` no longer takes returns away from an agent conductor on the same Hook: it reads them with the returns route's new `?peek=1`, which leaves them unread, and prints each once (again only when the worker returns anew). `--consume` keeps the old behaviour of marking them read.
- `phren dispatch returns --watch` prints worker returns as they land, one line each (time, label, computer, state and the end of the final reply), until Ctrl-C, for a conductor in a plain terminal; `--json` prints one JSON object per line. It reads the returns the Hook already collects, so no second poller runs.

### Fixed

- Signing in two Claude account slots from the phone at the same moment no longer fails on both with "The new account pane could not be identified safely", leaving two unused panes. Herdr and tmux now say which pane they created. A terminal that doesn't say is checked one account pane at a time per terminal server.
- A move that stops waiting for its hand-off (the wait ran out or failed, or the owner aborted it) now takes back its request while it is still queued. Before, the request stayed queued, and the old agent a new-chat move leaves running was asked for a hand-off later.
- A move's "Stop <agent> and hand off now" is tighter:
  - It sends its Escape only to the agent the move asked: the same harness, conversation and terminal. When the owner has started another agent in the pane since, it answers `state: "replaced"`.
  - It can no longer land after the move's hand-off wait ran out and the move went on to exit the old agent.
  - It goes only while this Hook waits on the move's queued request: never after a restart, before the request is queued, for a summary-by-target move, or after an abort.
  - It still sends at most one Escape per move, and the move's own exit waits a few seconds after it before sending another.
  - On a served OpenCode pane asking a question, it declines the question and also aborts the turn.
- Signing in a Claude account slot from the phone now runs `claude /login` under that slot's home even when the pane's shell exports another account's `CLAUDE_CONFIG_DIR`. Its status is asked afresh while the sign-in pane is open.
- Moving an out-of-usage chat to another computer:
  - The original brief is cut to 8000 characters after it is redacted.
  - A newer owner message with an image or other blocks now counts as the chat going on past an old usage limit.
- phren agent's `auto-confirm` has a second set of fixes.
  - It now asks for:
    - a read of a path outside the project (`cat /tmp/x`, or a link that points out);
    - a `git diff`, `git log -p` or `git show` that would print a changed secret file's patch (git lists those paths for the same revisions and pathspecs);
    - `git log -L`, `$[…]` arithmetic, and a printf `%n` format, which assigns a variable;
    - a `cd -P` through a link, now followed to where it really leads;
    - a quoted `'~/x'`, now checked as the file it names rather than one in the home directory;
    - `git status -v`, `git log --binary` and `-C -C` copy detection, which print patches;
    - a pickaxe `git log -S` with a textconv configured;
    - a `REV:PATH` outside the project (read from the repository's top);
    - a known git read with an option the checker can't read, even after the session approved that git subcommand.
  - It no longer asks for:
    - `git grep TOKEN -- src` when the secret is elsewhere;
    - `grep -r --exclude=…` when the exclusion skips the secret (grep lists its own selection);
    - jq programs that only mention `.import` or `"include"`;
    - a plain `git log -5` in a repository with a textconv or clean filter configured.
- phren agent's `auto-confirm` ran some read-only commands unprompted with options that write or run programs, because it kept a list of the bad options and every review found another (`git grep -O`, `sort -ro`, `rg --pre`, `rg -e -- --pre=x`, `uniq IN OUT`). Each read-only command now takes only its listed safe options, read by a real option parser. A command approved for the session still asks before it reads a secret file or runs outside the project, a word the shell expands into file names (`cat config/*`) asks, and paths through a symlink and `..` are checked where they really lead.
- phren agent's `auto-confirm` closes ten more ways to run a command unprompted that it should have asked about. It no longer takes an inherited name like `git constructor` for a known subcommand. It asks for `jq -f`, whose first operand is then an input file. It sees `--fix` after `--` (`npm run lint -- --fix`). It requires a redirection to be exactly `>&1`, `>&2` or `/dev/null` (`>&1name` writes a file). It treats a backslash-newline as something to ask about. It checks the paths after a `cd` from where the `cd` went. It looks below a recursive read (`grep -r`, `rg`, `diff -r`, `git grep`) for secret files. It asks for options that take filenames from a list (`--files0-from`, `sha256sum -c`, `file -f`) and for `printf -v`. Agent shells now run git with fsmonitor, the pager and signature checks off, and a git read asks when git's config sets an external diff, a textconv or a filter other than git-lfs's and git-crypt's. A review of these fixes closed more: a `\"` inside double quotes no longer ends the quote, which had let a second command on the line run unprompted. A `cd` in a pipeline, before `||` or to a missing directory asks, as do `~name` words, `git diff --no-index`, `%G` formats, jq `import`, `lint:fix`-style scripts and `grep -d` values other than `read`/`skip`. A second review closed further gaps:
- A `#` comment asks, since a quote inside it could hide a command on the next line.
- So does a `cd` that may be skipped.
- An rg run is checked against rg's own `rg --files` listing.
- Recursive roots resolve `..` after symlinks.
- Asking for a directory such as `~/.ssh` no longer needs a trailing slash.
- `git grep` of a revision asks.
- A configured `%G` log format asks.
- An auto-confirm edit under `.git` asks.
- A difftool in your config no longer makes `git status` or `git rev-parse` ask.
- A Claude permission the owner answered in the pane's own terminal stayed on the phone as a waiting card with Approve and Deny, often under "Approved. Claude asked again.": Claude moves on without ending the Hook's hold, so the card lasted until the hold timed out, then as a remembered terminal prompt while the pane still read as waiting. The Hook now drops the held or remembered request once the conversation's next callback shows it was answered: the held call's own PostToolUse, the turn's Stop or a new prompt, or a different permission request.
- The phone showed fewer running sub-agents than Claude itself (2 against "Waiting for 9 background agents"): the Hook took a background agent whose transcript sat unchanged for 30 minutes, in a long build or waiting for a shared machine, as finished. The Hook now keeps the background tasks Claude's Stop hook lists, by id, and counts an agent running while the lead's latest Stop says it is, and finished once it says so; without such a Stop the transcript decides as before.
- Four gaps in that Stop-based count: a `claude --resume` in the same Herdr pane kept the dead agents of the last Stop running for up to four hours (the fast hook never said how the session started); an agent resumed with SendMessage could show finished at once from the reply it ended on before the resume, and stay finished; a Workflow run the Stop listed as finished kept its agents running; and a Stop listing more than 64 tasks dropped the ones past 64, running agents included. The Hook now clears the list on a same-pane resume, counts only what a resumed agent writes after its resume, ends a finished workflow's agents, and keeps up to 256 tasks with running ones first.
- A spoken reply with the default v4 voice could stop after its first paragraph: ElevenLabs' text-to-dialogue ends its socket after the text it had, and the Hook passed that end to the phone as the reply's `done`. The Hook now tells `done` only after the phone's own, and voices the rest of the reply on a fresh ElevenLabs socket, with the words the ended one never voiced and the timing carried on.
- A Claude reply written after a tool call or thinking no longer appears on the phone only once the whole message lands: the live preview stopped for the rest of the turn at its first entry. Each reply block now previews until it lands, still at most twice a second, and a block that already landed, or an older turn's reply still on screen, is never shown again as the preview.
- The phone's "Continue in…" computer list could wait up to its 30 s deadline on one slow computer: the Hook read this computer's Claude usage with no time limit, and only then asked its peers. Each computer's usage read now gets 5 s and runs beside the peers', and a computer whose read is late or failed is still listed, marked `usagePending` or `usageError`, without its accounts' room.
- `phren bridge accounts add` with a name that isn't a valid account name (`Buildbox`) now suggests one that is (`buildbox`, or from the account's email when `--label` is one), and the phone's add-account request gets the suggestion as `suggestedSlug` in place of a generic error. Run over ssh on a Mac whose login keychain the session can't use, it now says so plainly and gives the command to run on the Mac itself, before creating a home whose login could never be saved.
- Typed findings that are meant to last were dropped as stale at the global 120-day TTL: a `[pattern]` or `[pitfall]` (365 days) or a `[decision]` (no limit) never got past day 120, because the TTL was checked before the type's own age limit. A finding's leading type tag now sets its age limit in place of the TTL, and a type named inside a finding's text no longer counts as its tag.
- Merging a GitLab merge request with "delete branch" turned off still deleted the source branch: the Hook sent the choice only when it was on, so GitLab kept the merge request's own remove-source-branch setting, which the Hook turns on when it opens one. The choice is now sent either way.
- A phone message to a Codex pane could be reported delivered when it was not: the transcript check counted any row with the same words in the five seconds before the send, so a "yes" sent moments after another "yes" took the first one's row. Now only a row written after the message was typed, and not claimed by another message with the same words, confirms it, and a Codex turn's two copies of the prompt count as one row.

## [0.3.58] - 2026-10-26

### Added

- Phren Hook streams a booted iOS simulator's screen to the phone live (`WS /v1/simulators/stream`), at about 24 frames a second, with no Screen Recording permission. The phone falls back to screenshots when a Hook doesn't offer it.

### Fixed

- Simulator commands the Hook runs (listing, screenshots, building its helpers) are killed outright when they time out, so one that hangs can't hold a simulator stream's slot.

- A computer could take another machine's name in its own linked set: a machines.yaml name that shares this computer's profile but none of its names (a MacBook Air set up with a Linux box's profile) became one of its names, and the Linux box listed itself as "air". Such a name is now another computer.

- The phone's Computers screen could show linked computers as unlinked. Each Hook's sets view waited up to 8 s for every peer, so one unreachable peer slowed every reading, and the phone gave up on the slow ones. The view now waits at most 4 s per peer; conductor checks keep their 8 s.

## [0.3.57] - 2026-10-24

### Added

- Switch a Claude chat to another Claude account on the same computer without a hand-off (`phren move <pane> --to claude --account <id> --resume`, `move_session` `resume: true`, `continuation: "resume"` on the Hook's move route): the old agent exits, its transcript is copied into the other account's home and the same conversation resumes there, so an account that is out of usage can still switch. Not for the conductor yet.
- `phren pair` asks before allowing a typed pairing. A phone that pairs by typing the code has no QR code to prove which computer it reached, so the terminal now prints a check code under the pairing code. The phone shows the same code and asks the person to compare them, and the terminal asks once more before allowing the phone's key. Without a terminal to ask, a typed pairing is refused. A phone's name is shown without control characters.

### Fixed

- Phone messages sent while Claude Code is busy are each confirmed when Claude takes them together. Claude submits the messages it held as one turn, joined by newlines, and the Hook matched only the whole prompt, so every one of them stayed "Queued in the agent" and could later be reported as not taken. Each held message whose words are whole lines of the submitted prompt now settles delivered; a short reply never settles inside a longer line ("yes" inside "yes, but later").
- A `hand_off` can no longer pass Claude Code's own prompt suggestion off as the owner's message. After a turn Claude draws a dim guess at the owner's next message in its empty input box. A plain screen read shows it like typed text, and Enter doesn't send it. A conductor took three of these for unsent phone messages and handed them to their panes, one of them a merge instruction the owner never gave. The receiving Hook now refuses a hand-off that repeats the pane's current suggestion (`409 prompt-suggestion`) before typing anything, and the conductor skill says not to relay input-box text. A message sent from the phone is never refused this way.
- A message from the phone's Agent Chat to a dispatched worker no longer fails with "is not an active named agent (HTTP 409)". Herdr's `agent.prompt` takes only agents it holds as named and ready, and a worker that went straight to work on its brief, or an agent restarted in its pane, can stay outside that list. When Herdr refuses such a pane and the harness it detects there is the pane's foreground program, idle or working, the Hook now types the message into the pane and submits it, as the terminal view does, and tracks it by its delivery id like any other message.
- A phone message reaches Claude's conversation when the pane shows a subagent's view. Text typed there went to the subagent, and the phone reported "The agent finished its turn without taking the message." The Hook now presses Escape to leave that view (only there, at most twice) before typing, and retypes once if the view opened after the message was sent.
- Dictation keeps its opening words. The phone sends the audio it held while connecting the moment the socket opens, and the Hook dropped it while reading the ElevenLabs key. It now holds those frames and sends them in order. A phone that hangs up during that wait no longer opens an ElevenLabs session.
- A short spoken reply that ends before ElevenLabs answers is still transcribed: the phone's stop is held in its place behind the waiting audio instead of being dropped.

## [0.3.56] - 2026-10-17

### Fixed

- A message typed into a Claude Code pane is confirmed as soon as the agent submits it. Claude writes the message to its transcript only after its own UserPromptSubmit hooks return, so the Hook waited 4 to 9 seconds for a transcript row. By then the phone showed "Queued in the agent" and every `hand_off` came back "uncertain".
- Messages a working Claude took into its running turn after another queued message are no longer reported as failed. Claude writes the earlier message's attachment rows after the removal that took the later one, and the transcript scan stopped at the first of those older rows. On 2026-10-17 three voice messages from the phone were reported "not taken" and were sent again.
- A `hand_off` reported "uncertain" now becomes delivered or failed once the agent takes the message or the Hook knows it won't. The sender hears that outcome instead of an early "uncertain".
- The hand-off queue doesn't type the next message into a pane while the last one is still waiting to be taken. Herdr shows the pane as idle while the agent runs its hooks, and messages sent 5 seconds apart piled up unsent in one input line.
- A message that will never be confirmed no longer holds a pane's hand-offs: one Herdr refused is forgotten at once, and one typed into a pane whose agent sends no hooks (Copilot, Codex or OpenCode without them) holds it for 45 seconds at most, after which the sender hears "uncertain".
- A Claude lead whose turn ended while its background agents or shells keep running ("Waiting for N background agents to finish") now receives hand-offs, queued phone messages and worker-return notices. The Hook used to wait for full idle, which never came, so messages to a busy orchestrator stayed queued for over an hour. It still never types while the agent holds an approval, a question or an on-screen dialog.
- Repeating a short reply ("yes") is confirmed correctly: a message settled by its hook keeps the transcript row written after it, so a later identical message that was dropped is no longer reported delivered, and one absorbed into a running turn no longer leaves the next identical reply "queued".

## [0.3.55] - 2026-10-17

### Changed

- The Hook answers repeat pull-request polls in a few milliseconds instead of about 85 ms by reusing a checkout's root, branch and host while HEAD and git config are unchanged, and finds local web servers in one probe round instead of groups of eight (cold scan 2.0 s to 1.4 s).

### Fixed

- The Hook limits WebSocket connections per signed-in identity, so one client can't use up the connections other devices need.

## [0.3.54] - 2026-10-16

### Added

- Continue a chat on another computer. The Hook lists every Claude login on this and linked computers, with email and plan for the owner, 5-hour and weekly remaining, and the current login (`moveToComputer`). It then launches the new chat in that computer's checkout with a full hand-off over pinned SSH, and links it from the source chat. Peers are verified by host key and SSH username.
- `phren bridge accounts add <name>` opens a sign-in pane for another Claude login on this computer (`claudeAccountAdd`); the phone and desktop offer it from the Continue in… sheet.
- Conductor chats move to another computer with their role (`moveConductorToComputer`) instead of refusing. Receipts, approvals and grants stay on the original Hook, which forwards to a fenced successor. Returns and approvals are kept, and the move fails closed if the original is unreachable.

### Changed

- Computer enrollment lines name the peer (`dispatch-scoped peer:<name>`), so moves can verify who is calling. Existing keys keep working unchanged.

### Fixed

- Credentials in hand-off text sent to another computer are redacted, without touching protocol fields.

## [0.3.53] - 2026-10-16

### Fixed

- Session moves wait for the marked hand-off reply when prompt delivery is uncertain. Codex launches disable startup updates and retry once if Codex exits during startup, reporting the last screen line if it exits again.

## [0.3.52] - 2026-10-16

### Added

- Optional instant store sync from signed gitboy push webhooks. A private, default-off receiver on 127.0.0.1 (`<bridge>/gitboy-webhooks.json`) verifies each delivery's signature before reading it, ignores browser requests and duplicates, pulls the pushed store right away and nudges verified peer Hooks over SSH (`POST /v1/store/pull-now`, at most once per store every 10 s). Periodic polling stays the fallback; health details report the receiver and the last delivery.

## [0.3.51] - 2026-10-15

### Added

- Move the conductor chat to another harness or account from the phone or desktop (`moveConductor` Hook capability). Owner-only; the move always opens a new chat, keeps the old conductor running until the new one is ready, transfers the conductor role with a check that nothing changed meanwhile, and hands existing workers' returns and approvals to the new chat. On failure the old conductor keeps its role.
- The gitboy push-webhook verification core (signature, delivery de-duplication, store branch matching) is in the CLI for upcoming webhook sync; not wired yet.

## [0.3.50] - 2026-10-15

### Added

- Citation freshness against gitboy: findings whose cited file changed on gitboy since the cited commit are marked "may be out of date" in `search_knowledge` (bounded 1.5 s check, cached), and the Hook's project memory routes return an optional `citationFreshness` per finding for the desktop and phone. Prompt injection reads the cache only. `PHREN_CITATION_FRESHNESS=off` turns the checks off.

## [0.3.49] - 2026-10-15

### Fixed

- Hook Connect confirms and pins the actual API destination, including global overrides; Changes submits the host shown on its rendered card. Failed credential writes remove partially written private temp files.

### Added

- Hook project token Connect (`POST /v1/projects/:project/git/host-token`, `projectHostToken` capability) and an `expectedHost` guard on token saves that refuses changed remotes before sending credentials.

## [0.3.48] - 2026-10-14

### Fixed

- Hook new-chat moves report first-prompt delivery failures without marking the old chat handed off, and wait up to three minutes for a slow conversation to link, reporting a pending link on timeout.

### Added

- Hook session moves accept `mode: "new-chat"` to continue with another harness in a new chat, keeping the old agent running and linking both chats in overview and move status (`moveNewChat`).

## [0.3.47] - 2026-10-14

### Fixed

- In the core MCP profile, `phren_admin` reaches review-queue approve/reject/edit and project archive: pass the inner choice as `operation`, as `owner_inbox` already does.
- Once-schedule consumption leaves a row edited or rescheduled during launch admission unchanged; Run now rejects revisions that differ below a millisecond or use a different timestamp spelling.
- A message that opens with "Conductor:" or "Conductor," is a relayed message, so the prompt hook no longer files it as a task.
- Hook schedule edits and once-schedule consumption release their file lock before yielding, preserve edits accepted during launch admission, and reject stale update revisions differing below a millisecond.

### Added

- `phren doctor` warns when the shared Codex ChatGPT sign-in was last refreshed more than 9 days ago (`codex-signin`), before every Codex worker starts failing with 401.
- Hook: `POST /v1/schedules/update` merges client edits under the schedule lock, preserves untouched fields, and returns the current schedule on a revision conflict; advertised by `scheduleUpdate`.

### Changed

- Hook Git writes without `expectedRepository` still run, but warn once per client and route and report omission counts in health details. Refusal is planned no earlier than the first Hook release on or after 2026-11-15, once warning counts show no older clients; current iOS, Android and desktop already send it.

## [0.3.46] - 2026-10-14

### Added

- `phren pair` from WSL prints the Hyper-V firewall rule the Windows side needs.
- `phren status` marks a schedule's last run when the schedule is paused.

### Changed

- The Hook answers pull-request and web-server lookups from a short cache, refreshing in the background (session open and Previews no longer wait on the forge or a port scan). Cached listeners are revalidated, and a repository's pull lookups are invalidated on their own.

### Fixed

- A usage reader that never answers no longer blocks every `/v1/usage` poll (phone usage, `phren usage`, dispatch capacity) until the Hook restarts; each read gives up after 30 s with a "did not answer in time" row.
- A phone message the agent takes into its running turn is settled as delivered instead of waiting for the next turn.
- Questions: a `409` from questions/answer says whether keys were already sent; questions Claude cut at 2000 characters, or whose labels it collapsed or wrapped, still match; a tall Claude question is read far enough to find its tab bar.
- Hook callbacks from headless `claude -p` runs inside a pane are ignored, so they no longer rebind the pane.
- An old Codex that cannot listen on a unix socket is reported as unsupported once instead of as an hourly warning.
- Schedules refuse and flag a prompt with no words in it.
- `phren task list` uses the active profile, accepts a project name, and names an argument that is neither.
- `phren dispatch` names a missing or invalid flag instead of printing schema JSON.
- A module command run before `phren init` says to run init.
- Auto-captured task titles no longer end at a dot inside a version or file name.
- `phren maintain summarize --llm` and `set_topic_summary` no longer drop findings archived into a topic while they were writing its summary, and splitting a large topic no longer brings back a finding just rejected from its older archive.
- A store sync no longer brings back a finding one computer archived or deleted while the other left it unchanged.
- A store sync merges daily notes per note, so a note edited on one computer no longer keeps its old text alongside the edit, and notes removed on one computer stay removed when the other added to the same day.
- Concurrent changes to the retention, workflow and index policies no longer overwrite each other.
- Rejecting a review item removes only that exact finding (a type tag aside), never a different finding that merely contains its text.
- `phren agent` sandbox: `apply_patch` writes to the path it validated (a `link/../..` path can no longer land outside the project) and no longer moves onto an existing file it has not read; file tools and the permission check refuse a harmless name that links to a secret file; auto-confirm asks before `git` with `-c`, `-C`, `--exec-path`, `--git-dir`, `--work-tree` or `--config-env`, `sort -o`, `tree -o`, `rg --pre`, `uniq IN OUT`, and any command naming a secret file (an approved `git status` no longer covers `git -c… status`); an MCP server that closes its stdin no longer crashes the agent with an unhandled EPIPE.
- Hook: two editor saves of one file through different spellings (`f.txt`, `./f.txt`) take one lock, so neither overwrites the other; a timed-out `/v1/git/commit` or push kills its whole process group, escalates to SIGKILL, and answers at its deadline even when a hook's child keeps the output open; concurrent `hooks.yaml` links take a cross-process lock and keep every peer; staging a hunk whose removed or added text starts with `--`/`++` no longer reads it as a file header; discarding a directory is refused instead of reverting everything in it; a scoped (gitboy) SSH session ends when the Hook stays silent for a minute or the SSH side goes away.
- Hook: `/v1/store/file` and `/v1/store/delete` check the sha and write or delete under the CLI writers' file lock, so a CLI append in between is never overwritten or erased; a timed-out git command's SIGKILL reaches a hook child that ignored SIGTERM even after git exits; discarding a deleted tracked directory is refused too.
- `phren schedule add/remove/enable/disable` hold a `schedules.yaml` lock across read and write (shared with Phren desktop's schedule editor), so concurrent edits keep each other's changes.
- On Windows, a lock file another process is still deleting counts as held (EPERM/EACCES/EBUSY with the file present), so MCP calls during an index rebuild retry instead of failing.
- A late UserPromptSubmit hook belongs to the phone message the transcript already settled, so it can no longer confirm a later identical message; panes without lifecycle callbacks still settle their messages.

## [0.3.45] - 2026-10-13

### Added

- Overview rows (`/v1/workspaces`, `WS /v1/overview`) carry `lastReply`, a one-line excerpt of what a finished turn said last, so a waiting session can say what it waits for.

### Fixed

- `phren doctor --fix` replaces dangling symlinks into the retired `~/.cortex` store instead of keeping them as foreign links, so older machines stop failing the AGENTS.md symlink check.
- `phren agent`: a command's full-output file stops exactly at its size cap instead of overshooting by up to one pipe chunk.

## [0.3.44] - 2026-10-13

### Added

- `phren dispatch close-self`: an agent closes the pane it runs in once its work is committed and reported, the sanctioned form of `herdr pane close`. Only the caller's own pane is closed.

### Fixed

- A schedule with `session: reuse` continues the newest live pane of its target instead of a stale one, and a firing dismisses Claude's "Teach auto mode" dialog rather than stalling behind it.
- "Run now" on a schedule waits out a `409` while the store syncs instead of failing, and schedules that can never fire are flagged with the reason.

## [0.3.43] - 2026-10-13

### Added

- `GET /v1/projects/:project/git` on the Hook: a project's git host, branch and open pull requests with their checks, read from its checkout on that computer (this computer's recorded source folder, else the folders `/v1/projects/locate` finds), without a session running there; `404` with `code: "no-checkout"` when there is none. Phren desktop shows it as the project page's Code block.
- `POST /v1/projects/:project/tasks/complete` with `{"id": "bid:xxxxxxxx"}`, on the `gitboy-write` scope only: gitboy can complete the tasks it listed for a branch when its pull request merges. Exact stable ids only; a retry answers `already-done`.

### Fixed

- A conductor keeps its role when its pane is recreated: before ending the role, the Hook re-adopts the one live pane whose agent reports the recorded session, so a resumed conductor no longer shows under "No project" with "Start a conductor" offered on the phone.

## [0.3.42] - 2026-10-12

### Added

- A schedule can continue one session instead of starting a new one each firing: `session: reuse` in `schedules.yaml`, `phren schedule add ... --session reuse`, or "Continue the same session" in the desktop editor. A firing types its prompt into the session the target's last run used, through the Hook's hand-off queue, and follows that turn to its own history row; a session that is still working or waiting on you skips the firing with the reason, and a closed one is replaced by a new session that later firings continue. The default stays `new`.

## [0.3.41] - 2026-10-12

### Fixed

- Stores no longer stay diverged from their remote. A store merge refused any `tasks.md` that held one task id twice, and a duplicate that reached the remote made every later sync on every computer abort; a task archive past 1 MiB was read through a 1 MiB buffer and left the merge unresolved too. Repeated ids now collapse to the completed, then Active, then longest record, conflict sides are read whole, and a knowledge file whose smarter merge refuses falls back to a lossless line union. The pre-merge HEAD is kept as `refs/phren/backup/<ms>` for 14 days.
- A failed store sync is said at session start (at most daily) with its real reason and `phren doctor --fix`, instead of once ever and only with `syncIntent: sync`. A failed session-start pull no longer erases the last successful pull time, and a Stop with unpushed commits and a clean tree retries the push (at most every ten minutes).

### Added

- The Phren Hook syncs every store with its remote every five minutes (`PHREN_STORE_SYNC_SECONDS`), cleaning up abandoned merge/rebase state, index and Phren locks, old backup refs and missing worktrees first. `/v1/health/details` stores carry `lastSuccessfulPullAt`, `lastSyncedAt`, `diverged`, `stale` (no sync for over an hour) and a `warning` line; the overview carries `storeWarnings`, which the desktop's computer list shows as "Store out of sync". `phren doctor` reports each store's sync and repeated task ids; `--fix` collapses them and reconciles.
- A GitHub SSH remote whose key GitHub refuses switches to HTTPS with `gh` as its credential helper when `gh` is signed in, or the store's health says what to do.
- Background maintenance rewrites generated files (topic `## Now` blocks, summary.md's "What phren knows", task archives, pruning) on one computer at a time, the holder of `.config/maintenance-writer.json`.

## [0.3.40] - 2026-10-12

### Added

- `POST /v1/sets/link` (capability `setLink`): the phone links a computer its set lists as indirect or one-way with one tap. The Hook runs the owner's `phren bridge link <name>` over its own ssh login, one link at a time, and refuses calls from agents.

### Fixed

- `GET /v1/projects/repos` ran one `git rev-parse` per activity event, one after another, so a folder where git stalls (macOS can hold `~/Downloads` from a background process) cost its 5 s timeout every time it appeared. On one MacBook that was 81 s, past the desktop's 60 s Hook timeout, which left the file editor blank. Each folder is now looked up once, eight at a time: 5 s there.

## [0.3.39] - 2026-10-11

The first published release since 0.3.37: it also ships everything under 0.3.38, which was never published to npm.

### Added

- Move a session to another agent. `move_session` (also `phren_admin` action `move_session`), `phren move` and the Hook's `POST /v1/sessions/move` hand a live session to Claude under another account, Codex, OpenCode or Copilot, with an optional model and effort. The agent writes a structured hand-off and exits with its own exit command, and the new agent starts in the same pane and folder with the hand-off as its first prompt. If the agent writes none in time, the hand-off is built from the transcript's tail, the git state and the original brief. Nothing is committed; the hand-off lists the uncommitted changes. Only harnesses signed in and usable on that computer are accepted. A dispatched worker keeps its dispatch id, and its receipt records each move under `moves`.
- Codex credits on the usage report: the Codex account carries its purchased credit balance and whether credits are in use, read from the same Codex limits answer as its windows. The desktop's usage popover shows them.
- `phren bridge accounts credit <id> --amount <usd> [--expires <date>] [--label <name>]`: an opt-in API credit estimate for Claude homes signed in with a Console login, shown on the account's usage as remaining balance from Claude Code's own per-session cost.

### Fixed

- Claude usage: one login in two organizations (a personal plan and a Team seat) is two accounts, keyed by login and organization. Merging an account across computers keeps each window from the newest report that has it, so the weekly window is never dropped. Plan names come from the organization type (Pro, Max 5x, Max 20x, Team, Enterprise) instead of internal tier codes, with `claude auth status` as the fallback, and the newest fetched profile wins when computers disagree.

## [0.3.38] - 2026-10-10

### Added

- Hook routes for Phren desktop, each advertised in `/v1/health` so an older Hook shows a disabled control instead of an error:
  - `POST /v1/files/write` saves a repository file with a revision check (409 when it changed since it was read), one write per file at a time; `POST /v1/files/search` is find-in-files over Git (literal or regular expression, case and whole-word switches, include patterns); `GET /v1/files/list` lists a checkout (`fileWrite`, `fileSearch`).
  - `phren-hook v1 pane` attaches one Herdr pane's own terminal over SSH (`paneTerminal`).
  - `GET /v1/workspaces/layout` returns a Herdr tab's split layout (`paneLayout`).
  - `POST /v1/push/presence` reports that the owner is at the desk: approval alerts then wait, and reach the phone only if still pending after 60 seconds of desk idle (`deskPresence`).
  - `POST /v1/store/blobs` returns many store blobs in one request, checking sizes before reading (`memoryStoreBatch`).
- A client that sends `X-Phren-Client` gets its own pool of Hook sockets, so the desktop and the phone never evict each other's connections.
- `phren bridge install` writes `~/.local/share/phren/bridge/enroll`, which adds one phone's restricted key to `authorized_keys` (the same line `phren pair` writes) and prints one JSON line. The phone runs it once over an SSH session the user signed into with a password, then connects with the key. It is never the phone key's forced command, so a phone key cannot add more keys.
- `@phren/cli` exports `./client/*` entry points for clients built on the CLI's parsers.
- Hook: a client's Changes view can open a commit, switch and create branches, fetch and fast-forward. `POST /v1/git/show` returns one commit's message, author, parents, refs and every changed file with counts and its patch against the first parent. `POST /v1/git/checkout` switches to a local branch or creates one from HEAD or a local or remote branch (a remote one becomes its upstream); uncommitted tracked edits need `carryChanges: true`. `POST /v1/git/fetch` fetches the upstream remote with `--prune`, and `POST /v1/git/pull` fast-forwards only, never merging or rebasing. Git's refusals come back verbatim as `{ok: false, output}`. `/v1/git/pulls` `current` adds each check (`checkRuns`), the review decision and the merge state.
- Hook: pull and merge requests come from one provider per git host: GitHub, GitLab or gitboy. The host is read from the remote's URL. A self-hosted domain is named with `git config remote.<name>.phrenHost github|gitlab|gitboy` or `git config --global phren.<domain>.host <kind>`. GitHub works through `gh`, including GitHub Enterprise via `GH_HOST`. GitLab (REST v4; `GITLAB_TOKEN`, a stored token or glab's sign-in) and gitboy (REST `/api/v1`; a `gbp_` token) list requests and read the branch's own with its pipeline jobs as checks, approvals, review decision and merge state, and open requests. `/v1/git/pulls` and `/v1/git/pr` now carry `host` with the host's name and terms (pull request `#`, or merge request `!`).
- Hook: merge from a client. `POST /v1/git/pr/merge` merges a pull or merge request on GitHub, GitLab or gitboy, only at the head commit the client showed (`expectedHeadSha`); the host's own refusal comes back as `reason: "blocked"` with its words. `POST /v1/git/host-token` connects a GitLab or gitboy host with a token checked against the host and kept in the Hook's `git-hosts.json` (mode 600), and `phren bridge git-host set <domain> gitlab|gitboy` does it from a shell. The Hook declares the `gitHosts` capability.
- Desktop: the PRs/MRs view shows the host and the account it reads as, a Connect panel for GitLab and gitboy, and a card for the branch's request with its pipeline as a bar and checks grouped by stage with durations, the review decision and approvals, the merge state with its blockers, and Merge with a method and a confirmation naming the head commit.
- Hook: `POST /v1/git/file` returns a file's text at HEAD, in the index or at a commit, so a diff editor can compare whole files. `POST /v1/git/apply` stages or unstages single hunks in the index only. `POST /v1/git/session-changes` lists one agent session's recorded edits by file with each edit's patch. The Hook declares the `gitReview` capability.

### Fixed

- Summaries survive the store's union merges. When two computers each wrote a `## Now` or "What phren knows" block, the merge left duplicate start markers and a doubled block; readers now take the newest copy, and writers and the sync conflict resolver replace the whole span with one clean block.
- A `.git` path is refused whatever its case (`.GIT/config`) on case-insensitive file systems.
- The Hook's health check waits 8 seconds for a harness's `--version` instead of 3. On a busy computer a healthy OpenCode took 2.4 seconds just to start, so the check kept reporting it as not answering.

## [0.3.37] - 2026-10-10

### Added

- Claude account choice at launch, and an opt-in to continue on another signed-in account. A Claude launch, dispatch or schedule that names no account, on a computer with more than one signed-in Claude account, runs under the one with the most room: the most left on the 5-hour window, then on the weekly window. A named account always wins. The Hook logs the choice and why, and a dispatch receipt carries it as `accountChoice`. A dispatched Claude worker that stops at its usage limit now returns failed with that limit as its error (Claude Code's `rate_limit` error row is read like Codex's). With `phren config account-failover on` (or `PHREN_ACCOUNT_FAILOVER=on`), off by default, the dispatching Hook then continues it on another signed-in account with room, on the same computer first, else on another connected computer. The new worker gets a brief with the original brief, the stopped worker's last reply and its checkout and branch. The stopped return comes back in `dispatch_returns` with `continued` and "Continued on account X". The login that reached its limit is not chosen again, on any computer, until its window resets. Every account runs only the official Claude Code, signed in through its own /login in its own home. Phren reads, stores and forwards no token, and runs no proxy.
- `account_usage` lists each Claude account's 5-hour and weekly room with its reset time. `live_sessions` adds `quota` to each Claude session and `claudeAccounts` for every signed-in account per computer.

## [0.3.36] - 2026-10-10

### Added

- Clanker mode, a compact keyword-first way to retrieve memory. With `phren config clanker on` (or `phren config set clanker on`, `phren init --clanker on`, `PHREN_CLANKER=on`), the prompt hook, `search_knowledge`, `get_tasks` and `get_findings` return one row per hit: an id, a title, a few keywords and, for searches, a 0–1 score. The agent fetches the full text by id with `get_memory_detail`, which now takes a finding's `fid:` or a task's `bid:` and returns just that entry instead of the file it lives in. On a copy of a real store this cut the prompt hook's injection by 49%, `search_knowledge` by 84% (60% counting one entry opened per search), and project task and finding lists by 80–90%. New installs start with it on; existing installs keep their current output until switched. It replaces `PHREN_FEATURE_PROGRESSIVE_DISCLOSURE`, which still works as an alias.
- Gitboy integration: `phren pair --scope gitboy-read --key <file|->` authorizes a `phren-gitboy` SSH key whose forced command (`dispatch-scoped`) admits only gitboy's read routes; every other SSH command and route is refused by the gateway, which rebuilds each admitted request (canonical query, re-serialized body) before it reaches the Hook.
- Phren Hook `GET /v1/projects/:project/memory`: a project's findings (status, type, citation), truths and tasks in a fixed read-only JSON contract, capped (500 findings, 200 Active/Queue, 50 Done) with `truncated`; `/v1/health` advertises `projectMemory`.
- `GET /v1/projects/:project/memory/files?path=…` (up to 500 paths): findings citing those files, or citing a function, type or variable the code index places in them (`match: "file" | "symbol"`). `@phren/code` gains `resolveSymbolFiles`; the Hook accepts request heads up to 256 KiB for this.
- `GET /v1/projects/:project/memory/search?q=&limit=`: the project's findings and truths ranked against an error excerpt with the retrieval tokenizer and chunk matcher, with a 0 to 1 `score`.
- `GET /v1/projects/:project/tasks?branch=`: open tasks naming the branch or the issue number in it.
- `phren pair --scope gitboy-write` authorizes a separate `phren-gitboy-write` key for `POST /v1/projects/:project/findings` (JSON body up to 8 KiB, validated in the gateway), saved through the `add_finding` path with provenance `tool:gitboy`.
- `phren.project.yaml` takes an optional `remote:` clone URL from any host, returned by the memory route (credentials stripped) so a Git server can match a repository to its project.

### Fixed

- `phren bridge link` now works with an Asustor NAS. It used to read the host key only from /etc/ssh; it now asks `sshd -T` for the host keys and falls back to /etc/ssh, /usr/etc/ssh, /usr/local/etc/ssh and /opt/etc/ssh, and says plainly when a computer has no ed25519 host key. Remote commands also find an Entware phren in /opt/bin.
- Shell tool cards show "Changes unavailable" less often when several agents run shell commands at once. All of the Hook's change captures shared two Git slots, one Git process at a time, so under load every waiting capture finished late and all of them overran the 2.5 s budget together (16 at once: all 16 failed). Each capture now holds one slot for all of its Git work, so captures finish in turn and only those at the end of a long queue miss the budget.
- The phren repository ignores `.worktrees/`. Leftover folders there that aren't Git worktrees were rehashed by every change capture before and after each shell call, about 2 s of the 2.5 s budget on a busy machine.
- `dispatch_report` no longer refuses a dispatched worker with "The Hook has not recorded this worker's submitted turn yet" after the worker runs `claude -p` (or another Claude) from its own shell. The nested run inherits the pane's variables, so its hooks replaced the pane's turn record with its own conversation. The tool now sends the worker's dispatch id, and the Hook accepts the report when that brief arrived in the same pane and conversation, binding it to the current turn.
- MCP tool calls no longer fail with "Could not refresh the local index; retry shortly." while another process rebuilds the index. With many agents writing at once, every other session's server and every hook's background reindex kept re-taking the shared rebuild lock, and any call that found it held failed at once, including tools that never read the index (`account_usage`, `live_sessions`, `manage_task`). Now only tools that answer from the index (search, summaries, findings lists, the fragment graph) refresh it; they wait up to 5 seconds for the other rebuild (`PHREN_INDEX_BUSY_WAIT_MS`), sharing one wait per server, and then answer from the last good index. A rebuild lock left by a process that died mid-rebuild is cleared at once instead of blocking for 30 seconds.
- Projects in an attached team store work in their repositories. The session hook recognises the folder (it used to say "This project directory is not tracked by phren yet" unless the machine's profile happened to list the project), and `phren link` and post-pull refreshes link the project's skills into `<repo>/.claude/skills`. Skills were only ever read from the primary store, so a skill like `personal-conf/safety/skills/ql.md` never reached Claude Code.
- Single-file skills (`skills/<name>.md`) load in Claude Code. They were linked into `.claude/skills` as `<name>.md`, which Claude Code ignores; it only loads `<name>/SKILL.md`. Each now gets a `<name>/` folder holding a `SKILL.md` link to the file, and the next `phren link` or refresh replaces the old links. Folder skills are unchanged.
- SessionStart no longer says a team-store project's memory is empty when its findings and tasks are in the team store.
- Team-store commits reach the remote without `push_changes`. The session-start pull commits a team store's local writes, and nothing then pushed them, so a store could sit dozens of commits ahead. Background sync now pushes every team store that is dirty or ahead, and session start schedules it when a team store is ahead. `push_changes` also pushes a team store whose tree is clean but ahead.

- `phren uninstall` removes the links it made in a project repository (AGENTS.md, CLAUDE.md, skills) when the store sits behind a symlink (on macOS, any store under /var or /tmp). It compared each link's resolved target with the store's unresolved path, so it kept them.

## [0.3.35] - 2026-10-10

### Fixed

- A shell tool card no longer shows "Changes unavailable: Git change capture failed or timed out" in a large repository on a busy machine. Each capture made Git rehash every tracked file, about 3 s for 6,000 files under load, past the 2.5 s hook budget; it now rechecks only the files Git itself would (about 100 ms).

## [0.3.34] - 2026-10-09

### Fixed

- `search_knowledge` no longer returns results too large for the client. Snippets were five lines, but task Context lines and consolidated reference lines run to several KB, so a `limit: 6` search could come back at 85 KB and Claude Code rejected it. Each snippet is now an excerpt around the match within a shared budget (about 6,000 characters per response), and each result carries an `id` and `truncated` flag for `get_memory_detail`. `phren search` uses the same budget.
- `get_tasks` lists show the latest 300 characters of each task's Context and shrink their page size to fit one response; across all projects, a list that cannot fit becomes the summary view. `get_tasks` with no project was over 1.7 MB on a large store.
- `get_memory_detail` pages documents over 16,000 characters (`offset`, `next_offset`), `get_findings` shrinks its page to fit and takes `offset`, and `get_project_summary` cuts a long summary and truths list.
- Any MCP response over 60,000 characters is replaced by a shortened message saying how to narrow the call, so a tool call no longer fails outright on size. `export_project` is exempt.
- The Hook runs `opencode stats` at most once every ten minutes and shares the result across every spending key. It used to run it on every 60-second usage refresh, once per key, and each run scans OpenCode's whole database (about 5 CPU-seconds on a large one), so a phone polling usage kept a core busy.

## [0.3.33] - 2026-10-06

### Fixed

- A Mac's Hook recognises its own schedules by every name the Mac goes by, including the Sharing name ("Sam’s Mac mini") and the Bonjour name, ignoring punctuation. It used to compare only the network hostname, so on a Mac whose hostname reads "Mac" its schedules showed no next run, never fired, and Run now answered "owns this schedule; run it from that computer."
- Each schedule status says whether this computer owns it (`owned`), and the computer a Mac's Hook names for its schedules is its Sharing name, which stays put, not the network hostname. A schedule may also name the Hook's computer id.

### Changed

- When a model or settings switch can't type into the terminal, the Hook says why, with a `code`: unsent text (`terminal-draft`), an open menu (`terminal-menu`), or no input line it can read (`terminal-unreadable`). It used to answer "a draft or an unreadable prompt" for all three.

## [0.3.32] - 2026-10-06

### Added

- Approval rules: from the phone, add signed "always ask" or "deny" rules for shell commands, per project, harness, session or computer, and switch them off or revoke them. With no rules set nothing changes. Rules can only make approvals stricter; nothing is ever approved automatically. Only Claude permission requests that carry a shell command are covered today, and rules signed by a key other than the paired phone are flagged on the phone.
- An agent started without a project gets its own folder under the Phren directory (`.runtime/agents`), kept out of project discovery and store sync.
- `/v1/projects/add` takes a target project name, so a project whose name differs from its repository clones onto another computer under the right project.
- Schedules can launch one agent per target project, with per-project launch history kept in compatible storage.
- phren-agent can run as a conductor, and its model picker discovers each provider's models and sends the reasoning level it shows.

### Fixed

- A store auto-save never commits an unfinished merge or conflict markers.
- Locating a project never offers the home folder or its parents, so sessions under home are no longer all labelled with the account's name.
- Integration tests tear down their private tmux servers, so leftover test sessions no longer show on the phone.
- Git status accepts line-ending conversion warnings, expands untracked folders across platforms, and keeps the Git module ownership of the status route. DeepSeek reasoning aliases are mapped before checking advertised levels.
- Git status and repository diffs report the checkout they read, partial results and Git failures. Untracked folders stay collapsed until expanded, binary files retain their classification, and risky staging selections require confirmation. A child with no known checkout no longer silently uses its parent repository.

### Changed

- The Hook's release authority policy restricts nothing until you write one. It used to start from built-in defaults that named specific projects. If you relied on those defaults, write them with `phren authority set <project> --default ask` before upgrading.
- The ElevenLabs key is read only from `ELEVENLABS_API_KEY` or the Hook's `elevenlabs.json`. The one-time copy from an older config file is gone.
- Tests, fixtures, docs and examples use neutral computer, project, account and path names, and CI fails if one of a hashed list of private strings comes back (`pnpm run check-private-strings`, also in `scripts/pre-commit`).

## [0.3.31] - 2026-10-05

### Fixed

- Phone chat messages no longer get lost when the pane's conversation changes while the agent holds them. A message is now bound to its pane: the conversation there when the agent takes it receives it, where the Hook used to refuse it as "sent to a different conversation" and the agent dropped it. Queued `hand_off`s follow their pane's conversation the same way instead of ending "This pane's conversation changed".
- A `codex exec` or a Codex subagent started inside a Codex pane (fanout workers, review runs, the guardian reviewer) no longer takes over the pane: its hook callbacks used to rebind the pane and the Hook's Codex app-server to that thread, so phone sends were refused, queued hand-offs failed and dispatch returns reported the worker gone. Callbacks from those threads are ignored, and the pane's own next prompt moves a server that was taken back to its thread.
- Codex panes on the Hook's own app-server: a phone message during a turn is steered in, as the TUI's Enter does, and is reported queued until Codex's UserPromptSubmit says the model took it (Codex 0.160 merges text sent during a turn into it and reads it only at the model's next step, after the running tool call). It used to be reported delivered on the turn id while the agent had not seen it. The server no longer follows Codex's auto-review guardian or a `codex exec` thread started in the pane's folder (`thread/started` with a subagent or exec source), which moved the pane off its conversation and onto another model; a message still pending when the pane moves to another thread fails loudly. A resumed worker pane keeps its dispatched model and effort for a later `/new`.
- Delivery states are kept for 24 hours and across Hook restarts (a hash of the words, never the text), not ten minutes in memory, so a long Codex turn no longer turns a queued message `unknown`.

### Added

- `POST /v1/prompt` and `/v1/prompt/status` report `state` (`queued`, `delivered`, `failed` with a `reason`) and the conversation that took the message; capability `paneDeliveries`. A message the agent never takes fails loudly: its pane closed, its agent restarted, or the agent finished its turn without it. A retry under the same `deliveryId` answers with the current state and types again only a failed message.

## [0.3.30] - 2026-10-03

### Added

- Phren Hook `POST /v1/files/delete` removes one file the phone uploaded outside a conversation, by the path the listing gave.
- Resources report each computer's `hardware`: model ("MacBook Pro", "Dell XPS 13 9310"), chip or CPU, memory and cores, read once per Hook run, so the phone can say which machine each computer is.

### Fixed

- Simulator touches and keys: when macOS refuses the helper, the Hook now asks for the Accessibility grant (the helper appears in the Accessibility list and the system dialog shows), the 403 names the switch to turn on and how to add the hidden helper path, and a new `accessibility-settings` simulator action opens the Accessibility pane on the Mac. The helper's source changed, so a grant given to an older build must be given once more.
- Hand-offs and dispatch returns no longer stop on two Hooks that owe each other hand-off notices. Each Hook sent its notices while holding its own hand-off queue, so each waited on the other, and its 5-second ticks queued up behind that wait. After that, every `hand_off`, hand-off status and `dispatch_returns` call ended with "Hook did not confirm the request" until the Hook restarted. A Hook now runs one tick at a time and sends notices to other computers after releasing its queue.

## [0.3.29] - 2026-10-03

### Added

- Tasks can carry Human or Agent responsibility and stable prerequisites across registered stores, with readiness derived from current dependencies and coordinated writer adoption required before metadata edits.
- Hook task APIs support revision-checked text, context and metadata saves, plus task-bound launch reservations that preserve uncertain outcomes without automatic retries.

## [0.3.28] - 2026-10-02

### Fixed

- Existing Codex conversations stay discoverable when new per-pane servers start. The bounded daemon probe counts launcher wrappers and native servers once and keeps the shared managed daemon in view, so opening new agents does not hide the conductor's history.

## [0.3.27] - 2026-10-02

### Fixed

- Long-lived MCP connections refresh summaries and project discovery after local file, store attachment or profile changes, including uncommitted changes with remote polling disabled. Unchanged reads use a bounded metadata check; concurrent refreshes preserve active tool calls and respect existing index writers.

## [0.3.26] - 2026-10-02

### Fixed

- A lone Codex pane launched with `codex resume <id>` can recover its older conversation from the shared daemon, so the phone and conductor can address it. The Hook requires the matching open conversation to have advanced since launch and leaves ambiguous matches unresolved.

## [0.3.25] - 2026-10-02

### Added

- Hook resolves chat file references against the session's folder and repository through `/v1/files/resolve`, including selected child-agent and worktree scopes.
- `/v1/code/files` finds indexed files by their literal filename or path suffix, including files without declarations, with bounded choices and capability discovery.

## [0.3.24] - 2026-10-02

### Fixed

- Graph taps use current object and camera transforms after Focus, filtering or a refresh, including taps that land over a link.
- New and reused graph objects take their positions directly from the deterministic layout, keeping the visible dots, labels and selection aligned between render ticks.

## [0.3.23] - 2026-10-02

### Fixed

- Conductors recover their role instructions when a Claude or Codex session starts, resumes or compacts, and on the next prompt after Make conductor. OpenCode restores the role for its verified root conversation. Worker sessions do not inherit it.
- Managed installs expose enabled global skills in Codex's standard discovery directory, including skill switches, store refreshes and cleanup of managed links.
- Session overviews keep reporting background workers when a branch or model lookup stalls. Slow worker reads are shared between refreshes, and late answers leave expired responses unchanged.

## [0.3.22] - 2026-10-02

### Fixed

- Oversized memory files return a named size error with a 4 MiB limit instead of exhausting the Hook's blob buffer and returning an unexplained 503.
- Updating a task with its existing context plus a new note no longer duplicates the whole history. Retrying the same latest note is idempotent.

## [0.3.21] - 2026-10-02

- Keep a newly started conductor reachable when an identity lookup on a busy computer outlasts its cache window.

### Added

- phren agent attaches images named in a prompt: a png, jpeg, webp or gif path, typed or dropped onto the terminal, goes to a vision-capable model as the image itself (up to 5, 5MB each).
- `phren agent --no-network` runs shell commands without network access, through bubblewrap's network namespace on Linux and a Seatbelt outbound-IP deny on macOS, failing closed where neither works; subagents inherit it.
- `phren agent --json-schema <schema>` (inline or a file) ends a headless run with a JSON value validated against the schema in the result's `structured_output`, retrying with the validation errors; subtype `error_structured_output` when it can't.
- `docs/agent-stream-json.schema.json`: a JSON Schema for every phren agent stream-json line, output events and input messages, checked against the agent's real output in the test suite.
- phren agent's `/resume` picks from recent sessions: an arrow-key picker in the terminal UI, or `/resume <n>` / `/resume <id>`, over this project's event logs (or this directory's without a store). It used to load only the last session's legacy snapshot.
- MCP prompts are phren agent slash commands, `/mcp__<server>__<prompt> [args]` as in Claude Code, in the terminal UI, the REPL and one-shot tasks: the agent fetches the prompt and sends what it says.
- phren agent type-checks after editing TypeScript, JavaScript or Python (a `typecheck`-style package script, `npx tsc --noEmit`, or `mypy .`, `--typecheck-cmd` to override) before its lint and test checks, and skips the tests while the types fail. A failed check now shows the model the start and the end of its output, where test runners put their summary.
- phren agent switches models without the picker: `/model <id>`, `/provider <name> [model]` to change provider mid-session, and `/reasoning [level]`. A switch now reports why it failed instead of silently keeping the old model, and the cost tracker prices what follows at the new model.
- `phren agent --input-format stream-json` (with `--output-format stream-json`) reads user messages as JSON lines on stdin, in Claude Code's shape, and runs each as a turn on the same session with its own `result` line, so a script can drive a multi-turn session.
- phren agent loads MCP servers without flags: `~/.phren-agent/mcp.json` always, and a project's `.mcp.json` or `.phren-agent/mcp.json` once the project is trusted with `--trust-project-mcp` (remembered); `--strict-mcp-config` uses only the flags. MCP tool results over 100,000 characters are cut with a note (`PHREN_AGENT_MCP_MAX_OUTPUT_CHARS`).
- phren agent hooks follow Claude Code's convention: exit code 2 blocks a `UserPromptSubmit` prompt (headless subtype `error_hook_blocked`), sends the model back to work from `Stop` (at most 5 times a turn, `stop_hook_active` after the first) and returns a `PostToolUse` hook's stderr to the model; exit 0 stdout from `UserPromptSubmit` and the new `SessionStart` event is added as context. New `PreCompact` event before automatic compaction.
- phren agent permission rules: `permissions.allow`, `ask` and `deny` lists in `~/.phren-agent/settings.json` or the project's `.phren-agent/settings.json`, and `--allowedTools` / `--disallowedTools` on the command line, in Claude Code's syntax (`read_file`, `shell(git log *)`, `edit_file(src/**)`, `mcp_github_*`). Deny wins in every mode, a shell line is allowed only when each command on it is, and subagents inherit the rules. A headless run can now allow exactly what a task needs instead of all or nothing.
- phren agent checks the syntax of each file it edits, writes or patches and adds any new parse error to the tool result: TypeScript and JavaScript through Node's built-in parser, Python through `ast`, JSON through `JSON.parse`. Errors the file already had are not reported. `PHREN_AGENT_SYNTAX_CHECK=off` turns it off.

### Changed

- phren agent keeps resumable sessions without a phren store, in `~/.phren-agent/.sessions`: `--resume`, `--session <id>` and `--list-sessions` work for the sessions run in the current directory, and headless output's `session_id` is one `--session` accepts. They used to need a store.
- phren agent plans with the read-only tools: under `--plan` or `/plan` it can read, search and check git before proposing the plan, and approval is asked once it presents one. Edits, writes and shell commands named before approval are answered with an error, not run. The planning turn used to get no tools at all, so it planned blind (and on Claude a mid-session `/plan` sent tool history without tools, which the API rejects).
- phren agent won't write over a picture of a file that is out of date: `write_file` refuses to overwrite an existing file it hasn't read in the session, and `write_file`, `edit_file`, `multi_edit` and `apply_patch` refuse a file that changed on disk since the agent last read or wrote it, asking the model to read it again. `PHREN_AGENT_FILE_GUARD=off` turns it off.
- phren agent's `grep` and `glob` use ripgrep when it is installed: `.gitignore` is honoured (no more descending into `dist/` or `coverage/`), hidden directories such as `.github/` are searched, and lines are cut at 500 characters. `grep` is now case-sensitive unless `-i` is set. Without ripgrep the JS fallback skips the same directories and reports when it stopped at its file cap instead of answering "No matches." `PHREN_AGENT_RIPGREP=off` forces the fallback.
- phren agent's system prompt now has an environment block (working directory, platform, shell, today's date, git branch) and lists the tools actually registered in the session, MCP tools as a count per server, instead of a fixed list.
- phren agent measures its context with the provider's own token count (the prompt size the last response reported, cache included, plus an estimate for what came after) instead of a chars/4 guess that ran sessions into the window. Past 75% it first clears old bulky tool output, outside the newest 8 results, and compacts only if that frees too little. `/compact <focus>` says what the summary must keep.

### Fixed

- The memory head reports its GitHub repository and branch so phones can recognize duplicate stores, without exposing the remote URL or credentials. Quick-chat retries also share one replacement after a pane closes and preserve the original launch when the terminal is temporarily unavailable.

- A quick chat started twice from the phone (a double tap, or a retry after a slow launch) opens one pane: `POST /v1/workspaces/launch` takes a `launchId`, and the same id again returns the first launch's pane with `reused: true`.
- phren agent's quick chat banner no longer prints the phren store's path (`~/.phren`) under the version.
- Approval notifications from a pane in the phren store (a quick chat, the conductor) no longer name ".phren" as the project, and a phren agent's approvals say "Phren" instead of "Your agent".
- A phren agent subagent that names no provider runs on its parent's provider and model, with the parent's reasoning effort for the same model. Only DeepSeek and OpenAI-compatible parents passed theirs on; a child of an Anthropic, OpenRouter, OpenAI or Codex session auto-detected a provider from whatever keys the environment had.
- phren agent's compaction request carries the session's tools. Without them, Anthropic rejects a history that holds tool calls, so compaction on Claude always fell back to the regex summary, and the cached prefix never matched.
- A Claude Code teammate that has shut down is a finished child: its `shutdown_approved` reply no longer flips it back to running, and the system's `teammate_terminated` notice ends it too, so the phone's Background tray and the session's running count drop it.
- phren agent's permission modes mean what they say:
  - `auto-confirm` runs only shell commands that read, build or test (`git status`, `npm test`, `cargo test`…) and asks about anything else (`rm -rf src`, `git push`, `npm publish`, `npm run deploy`, a redirect into a file). It used to run every command its blocklist missed.
  - `--yolo` allows command substitution, `env` and `sudo` instead of asking, which a headless run turned into a denial. The blocked commands stay blocked.
  - A subagent never gets more than its parent's mode.
  - A shell approval covers only that subcommand for git, npm and the like, and every command on a line must be approved.
- A dispatched worker that ends its turn waiting on its own job is no longer returned done with its pane closed. A background shell started before the dispatcher's message still counts once the agent reads its output again, a reply that says it waits on a task ("Now waiting on the MacBook rerun.", "I'll push once it passes.") keeps the worker working while one runs and returns needs-you when none does, a next step announced anywhere in the closing paragraph is needs-you, and a pane is never closed while a background task other than a log tail or dev server runs.
- `watch` counts as an endless command only as a command, so `grep watch file` run in the background is waited on, and a running background skill is rechecked without rereading its parent's whole transcript every 5 seconds.
- Test runs no longer leave a Codex managed daemon behind. The vitest config sets `PHREN_CODEX_BINARY=off`, which makes the Hook's own helper calls (model catalogue, usage limits, queue) resolve no `codex`, and the global teardown runs `codex app-server daemon stop` and kills any `app-server` or `pid-update-loop` process naming the throwaway HOME before deleting it.
- GitHub Copilot is a dispatch, schedule and code-note harness (`harness: "copilot"`), alongside Codex, Claude and OpenCode. It starts with `--model` and `--reasoning-effort`, `permissionMode` maps to its tool approval flags (`--allow-tool=write`, `--allow-all-tools`, `--allow-all`), the Hook pre-trusts the project folder in `~/.copilot/settings.json`, and returns and scheduled runs read the end of its turn from its session log. The phone's launch route now takes `permissionMode` for Copilot instead of refusing it.
- A phone message to a Claude pane is followed by its `deliveryId` from the moment it is typed, not by its words. The Hook's typed record carries the id and holds only a SHA-256 of the words, and the conversation's own UserPromptSubmit settles that id. A message whose hook arrived while the Hook was still checking the pane's identity is now answered `delivered` (or 409 when another conversation took it) instead of `queued` with an untracked id that `/v1/prompt/status` called `unknown`, and a message answered `deliveryUncertain` turns `delivered` there once Claude submits it. A `/v1/transcripts` stream opened with `deliveries=1` (capability `deliveryFrames`) pushes `{ type: "delivery", source, session, deliveryId, state }` when a message's state changes, so the phone need not poll `/v1/prompt/status`.
- Scribe dictation sockets (`WS /v1/speech/transcribe`) are never closed silently: the Hook sends `{type:"end", reason:"session-limit"}` at the ten-minute limit, `{type:"end", reason:"upstream-closed"}` when ElevenLabs hangs up, and a `transcribe-failed` error when the relay cannot start, and `{type:"ready"}` once ElevenLabs answers, so the phone can keep its first-frame wait short.
- A Claude sub-agent or teammate whose end the session never recorded (because the session was restarted or continued) stops showing as running in the background: its own transcript decides, by a finished reply or 30 minutes without change.

## [0.3.20] - 2026-10-01

### Added

- Live reply text for talk mode: transcript socket preview frames built from a harness's own deltas (phren agent, Codex, OpenCode) carry `delta` (the text appended since the socket's previous preview frame, the whole text when the block is new to the socket) and `streamed: true`. Claude's pane text keeps the old frame. Capability `previewDeltas`.
- phren agent streams the reply it is writing to a `.preview.json` sidecar beside its event log, at most every 100 ms, removed once the message is logged; the Hook reads it like OpenCode's.
- Quick chat: `phren agent --mode chat` has no tools and reads the project's truths, summary and newest findings into its system prompt up front (no search index), on the configured provider including the ChatGPT/Codex subscription. `/promote` continues the same conversation as an agent with tools. The Hook launches it with `kind: "phren", mode: "chat"`, and `resumeSession` resumes a chat or, with `mode: "agent"`, promotes it. Capability `quickChat`.
- Talk mode's spoken replies start sooner. `POST /v1/speech` takes `stream: true` with `timestamps: true` (capability `speechTimestampStream`) and streams `application/x-ndjson` lines of `{audio, alignment}` as ElevenLabs makes them: about 0.3 s to the first line with v4 Turbo, where the whole-clip timestamped reply took about 0.9 s. The streamed audio reply flushes its headers before the first byte.
- `WS /v1/speech/live` (capability `speechLive`) voices a reply while it is still being written: the phone sends text pieces and gets audio frames with alignment back. v4 Turbo runs on ElevenLabs' text-to-dialogue WebSocket, which started speaking about 140 ms after it had the first complete sentence; Flash v2.5 on the text-to-speech WebSocket is the fallback.
- `phren bridge speech-region us|global` sends spoken replies to ElevenLabs' US-only endpoint (`api.us.elevenlabs.io`) or the global one (default), stored in `speech.json`.
- `phren-agent models [--json]` lists the models of the providers with credentials on this computer, and `GET /v1/models?source=phren` serves them to the phone's Quick chat model picker (cached like the other sources). Launching `kind: "phren"` with an `anthropic/`, `deepseek/`, `ollama/` or `openrouter/` model passes `--provider` and `--model`.

### Changed

- The Hook reaches ElevenLabs for `/v1/speech` over its own keep-alive pool, keeping idle connections for 60 s instead of fetch's 4 s, so the next sentence skips the TLS handshake.

### Fixed

- File changes from a tool call are captured again. The Hook dropped every PreToolUse snapshot as if the callback had hung up, because it read `req.destroyed`, which Node sets once a request body has been read. It now drops one only when the caller closed the connection before its answer.
- Live spoken replies (`WS /v1/speech/live`) keep the text the phone sends while the Hook reads its settings, and open nothing for a phone that hung up meanwhile. Before the first audio, a socket that won't open within 5 s, sends no audio 5 s after it must be voicing, closes, or answers a generic error frame now falls back to Flash instead of ending the reply. A reply with nothing to say ends with `done`, the ten-minute limit with a `speech-limit` error, and a phone that stops reading the audio is closed instead of buffered without bound. Unfinished text is cut at 2 KB.
- `POST /v1/speech` gives up on ElevenLabs after 30 s of silence, before the headers or mid-reply, retries a pooled connection ElevenLabs reset once, and no longer throws on a bodiless status.
- `phren bridge speech-region` now covers Scribe dictation and the ElevenLabs usage read, not only spoken replies.
- A phren agent session that used tools can no longer be resumed as a quick chat (`mode: "chat"` with `resumeSession`), which providers such as Anthropic refuse: the launch answers 400 `chat-has-tools` before any pane exists.
- A brief typed into a starting worker pane is never typed twice. Before typing it again, the dispatch reads the pane: a conversation, or the agent working, blocked or waiting, means the first copy landed after its window, and the receipt is accepted. Before, a slow Codex start got the brief a second time, and an agent blocked on an approval was reported as a startup screen. A brief still lost after two tries leaves an `uncertain` receipt with a `failed` return that stays watched, so a late arrival still brings the worker's return.
- A brief being confirmed no longer holds the dispatch lock: other dispatches are placed meanwhile instead of getting 429 for up to a minute and a half, and `anywhere` counts the launch toward its computer's load.
- Finished replies no longer read as stopped mid-task. "I'll wait for your review", "I'll stop here", "Let's merge once CI is green", "Now passing: 42 tests" and the like return `done`; "Let me run:" before a closing code block returns `needs-you`.
- A worker's uncommitted files are read only in a checkout no other pane works in, a reply naming a PR counts as one, and a `git status` that times out is no longer read as clean: that turn returns `done` but its pane is not closed, and the read is not cached. A finished turn is returned once, even when a later poll reads its checkout differently.
- Awaited background work that never ends (a build deadlocked on a lock, a child agent that died without its completion record) holds a worker's stall clock for at most two hours.
- A PreToolUse callback that gave up leaves no file-change diff for its tool call, instead of one taken after the tool ran.
- A turn record with a field a newer Hook added is read with that field dropped, instead of being thrown away.
- The Hook found no transcript for a phren agent pane: it looked for the agent's event log in `<store>/.runtime/sessions`, but the agent writes to `<store>/.sessions`.
- phren agent: a foreground shell command still running when the agent exits, gets Ctrl+C, SIGTERM or a closed terminal (SIGHUP) is killed with everything it started; it ran on in its own process group before. Full-output log files are removed at exit and capped at 200 MB per session (`PHREN_AGENT_SHELL_SPILL_TOTAL_BYTES`).
- phren agent: an Anthropic `overloaded_error` or `api_error` event mid-stream is retried. Anthropic cache reads and writes are counted (writes priced at 1.25x input, `cache_creation_input_tokens` in the headless result), subagents' cache tokens reach the parent's total, and a failed attempt's reported usage counts toward `--budget`. An OpenAI-compatible stream that drops after its `finish_reason` is kept instead of being requested again.
- phren agent: a retried model call drops the abandoned text before the backoff wait instead of after it, in the terminal UI, the phone's live preview and subagents' panes; the REPL ends the abandoned line and says the reply starts again.
- phren agent: `/promote` that fails (an MCP server that won't start) leaves a working quick chat with no tools, instead of a session that claimed to be an agent and could not be promoted again.
- phren agent: preview sidecars a killed agent left in `<store>/.sessions` are removed after 30 minutes, when the next interactive session starts.
- phren agent: `--context-window` and `--price-*` apply only to the model they were given with, including in subagents on that model, instead of following a `/model` switch through the environment.
- phren agent: subagents of an `openai-compat` or `deepseek` session run on the parent's endpoint and model with its key (`PHREN_AGENT_API_KEY`, `DEEPSEEK_API_KEY`, passed in the child's environment only); before, they got neither and fell back to auto-detecting another provider.
- phren agent: a `/model` switch in a session started on a DeepSeek proxy (`--provider deepseek --base-url …`) stays on that proxy instead of going to api.deepseek.com. `PHREN_AGENT_BASE_URL` sets DeepSeek's endpoint when `PHREN_AGENT_PROVIDER=deepseek`; an `openai-compat` session's relay URL is never used for DeepSeek.
- phren agent: `--reasoning none` is sent only to DeepSeek and OpenAI's GPT-5.1 and later; other models, which reject it, get no reasoning effort.

## [0.3.19] - 2026-10-01

### Added

- The Hook launches phren's own coding agent from the phone: `POST /v1/workspaces/launch` takes `kind: "phren"` and runs `phren agent -i`, with `model` as `--model` and `effort` as `--reasoning` (`minimal` becomes `low`). Herdr's `agent.start` does not know phren-agent, so on Herdr the Hook types the command at the pane's login shell, waits for it to be the foreground program and reports it to Herdr as agent `phren` under the launch name; the typed line releases that report when the agent exits. tmux runs it like the other harnesses. Prompts and keys to such a pane go through Herdr's pane calls, since its agent calls take only agents Herdr started. A conductor role and `permissionMode` are refused with 400 for `phren`.
- The phone's project shell without Herdr (`phren-hook v1 shell <folder> phren`) starts `phren agent -i` on the SSH PTY.
- `GET /v1/harnesses` (and `harnesses` on `/v1/dispatch/capacity`) lists `phren`, installed when `phren agent --version` answers with a version and usable whenever installed.
- A Herdr pane running phren-agent that the Hook reported takes its status (working, idle) from the agent's own lifecycle hooks. The tmux provider also recognises `phren agent` run from a workspace checkout's `packages/cli/dist/index.js`.

## [0.3.18] - 2026-09-30

### Added

- The chat status stream reports a Claude pane's permission mode (`agentStatus.permissionMode`, Claude's own names: `default`, `acceptEdits`, `plan`, `auto`, `bypassPermissions`) and the modes its Shift+Tab cycle offers (`permissionModes`), both only when the footer read is confident.
- `POST /v1/agents/permission-mode { target, mode }` changes that mode for the phone's mode picker by pressing Shift+Tab, re-reading the footer after each press, for at most one cycle plus one press. A working pane or an open dialog is 409, another harness or an unavailable mode is 422. Only the owner can make this change: a request naming a pane as `origin` (an agent's call) is refused with 403, whatever the mode, so no agent can lift itself or another pane past its `maxPermissionMode` ceiling or into `bypassPermissions`.

## [0.3.17] - 2026-09-30

### Added

- The Hook records each dispatched or scheduled worker it launches (`<bridge>/jobs.json`) and resolves its process group, so the resources report names the agent that owns a heavy process, including detached servers and builds. `POST /v1/jobs/cleanup` ends a leftover worker's process group only when every terminal server listed its panes and the worker's pane isn't among them, its 5-minute lease has passed, a process in the group still runs the launched command, and the group's leader (if still running) is the same process that was recorded, checked by its start time. It never touches the Hook's own group, the owner's sessions or any unregistered process.
- The chat status stream carries Claude's suggested next prompt as `agentStatus.suggestion`, so the phone can offer it in its composer. Claude Code draws the prediction as dim text in its empty input box after a turn and writes it nowhere else, so the Hook reads it from the same styled screen read that already gives the footer's settings (no extra pane reads). It is sent only between turns, dropped as soon as a turn starts or the owner types in the pane, and never for Claude's own placeholders or a suggestion a narrow pane cut short. Codex, OpenCode and Copilot have no equivalent and send nothing.

### Changed

- `/v1/speech` also serves `mp3_44100_128`: it is tried after `mp3_44100_192` and before `pcm_24000` when the phone plays it and the plan allows it, so a plan below Creator that refuses the 192 kbps tier still gets mp3 at 44.1 kHz instead of plain 24 kHz PCM. A phone that names no `formats` still gets `pcm_24000`, and `X-Phren-Audio` reports the 128 kbps format.
- `phren init` probes for installed tools once per run instead of several times, and its post-init check reads the running Node version in-process. A full init spawns fewer child processes, which matters most on Windows where each process creation is slow.

### Fixed

- A Codex chat's sub-agents are found again after its rollout file was rewritten in place and then grew past the size the Hook had cached. The Hook used to resume reading from its old offset, in the middle of unrelated rows, and missed the new sub-agent; it now checks the bytes before that offset before treating the growth as an append.
- The phone's OpenCode approval card offers "Allow for this project" and "Allow everywhere" instead of leaving them greyed out. The card now advertises the scopes as its `options` list, and both grant answers map to OpenCode's `always` permission reply (which lasts the running session). "Allow everywhere" also adds the tool to `~/.config/opencode/opencode.json` as an allow rule, under a lock with an atomic rename that keeps every other key. The plugin and fan-out launcher now carry `always` alongside `once` and `reject`.

## [0.3.16] - 2026-09-29

### Fixed

- The phone's chat no longer loses its most recent turns when it scrolls up. `/v1/transcripts/history` reads with a fresh reader, so every older page it returned said `reset: true` and counted the whole file in `totalLines`. The phone took that page as a replacement: it dropped every recent row it held, kept only the older page, and moved its resume cursor to the end of the file, so a reconnect never brought the dropped rows back. The terminal still showed them. An older page is now never a replacement.
- A live transcript page that holds a Bash result while its diff is taken no longer counts the held rows in `totalLines`. The phone resumes after `totalLines - 1`, so a socket that dropped before the next poll skipped that result and the reply after it.

## [0.3.15] - 2026-09-29

## [0.3.14] - 2026-09-29

### Fixed

- A Hook restart no longer kills the Codex workers it runs. Each pane's `codex app-server` was detached, but systemd stops `phren-hook.service` by killing its whole cgroup, so every Hook restart or stop ended every Hook-run Codex worker mid-turn along with the commands its turn ran: the rollout stopped, the pane was left without its server, `hand_off` came back "delivery not confirmed", and no dispatch return ever came. On Linux the Hook now starts each server in its own systemd scope (`phren-codex-<id>.scope`), so it keeps running across a Hook restart and the restarted Hook rejoins its thread. A server that ends mid-turn anyway (it crashed, or was started by an older Hook) makes its dispatch return `failed` with the reason instead of staying `working`.
- `phren bridge install` and `update` name the Codex workers still running inside the Hook's service, which a restart would stop, and wait up to ten minutes for their running turns to finish. `--force` restarts at once.
- The Hook no longer stops itself when a test suite runs inside one of its workers. The worker inherited the Hook's `PHREN_BRIDGE_HOME`, the test setup did not sandbox it, and `phren init` and `link` tests on scratch stores then ran a real `systemctl --user stop phren-hook.service`. The test setup now unsets the Hook's service variables, and `init` and `link` leave the Hook alone unless they reconcile the store it was installed with (`installed.json` now records it).
- The systemd unit restarts the Hook whenever it exits (`Restart=always`, was `on-failure`), matching launchd's `KeepAlive`. An explicit `systemctl --user stop` still stops it.

## [0.3.13] - 2026-09-29

### Fixed

- Codex no longer loses the owner's trust in Phren's own hooks when a Hook install changes them. Codex 0.158+ runs a `hooks.json` callback only when `config.toml` holds its `trusted_hash`, which covers the timeout; the 0.3.12 install raised Phren's Codex SessionStart, UserPromptSubmit and Stop timeouts from 3 s to 15 s, so Codex skipped all three and every new Codex opened on "Hooks need review". Install, update, rollback and module reconcile now write the new hash for a Phren callback when the owner had trusted Phren's callback for that event (the same command at a timeout Phren has shipped, or the entry that stood there before the rewrite), including on a computer an earlier install already left untrusted. Callbacks the owner never trusted and anyone else's callbacks are left alone. `PHREN_PRETRUST=off` turns it off.
- A Codex started in tmux takes the phone's first chat message without a visit to its terminal. Codex runs its SessionStart hook only with its first turn, so a fresh tmux pane had sent no lifecycle event and stayed `unknown`, which held the phone's message and made the Hook refuse it ("This agent needs input in the terminal first"). Until its first event the Hook now reads the pane's screen, at most once per `PHREN_DIALOG_THROTTLE_MS`: a startup menu (folder trust, hooks to review, sign-in) is `blocked`, Codex's composer `idle`, its interrupt hint `working`.
- Session titles drop the spinner and status glyphs a harness spins around its terminal title (Codex's Braille frames, Claude's star, bullets, circles, checks) and a separator left dangling by them, on Herdr and tmux alike.
- The tmux provider passes `-u` on every call. Without a UTF-8 locale, as under a service manager, tmux 3.7 prints a list format's tabs as `_` and the Hook saw no tmux panes at all.
- Swiping in the phone's terminal scrolls a tmux pane when tmux's `mouse` option is off, its default. tmux draws on the alternate screen and then never turns on the phone's mouse reporting, so a swipe had nothing to scroll. The new `POST /v1/workspaces/scroll` does what tmux's wheel binding does: an app tracking the mouse (Claude, Codex) gets wheel events, any other pane scrolls in `copy-mode -e` and returns to live output at the bottom, and `lines: 0` leaves copy mode before the phone types. With `set -g mouse on` the phone keeps sending wheel events itself.
### Added

- Account usage reports and `account_usage` include known subscription plans, start dates and renewal dates. Claude monthly anniversaries are marked estimated. Codex claims stay local and ElevenLabs reuses its existing subscription read.

- `account_usage` (MCP, conductor module) and `phren dispatch usage [--json]` show agent usage on this computer and every computer in `hooks.yaml`, merged by account the way the phone's cards are: one row per Claude login, Codex, OpenCode, OpenCode Go, OpenRouter and GitHub Copilot, with each window's percent used and left and reset time, `leftPercent` (the least room on any window), `nearLimit` (under 20% left, shown as information), `exhausted` (a window at 100% or refusing requests, with `availableIn`), freshness (`age`, `stale` after 15 minutes or once a window resets) and the computers where it is signed in, with the Claude account id `dispatch` takes there. The freshest whole report stands; OpenCode and OpenCode Go spend adds up across computers and OpenRouter counts once per key. A Claude login with no identity stays per computer. Unreachable and unlinked computers are listed apart, since their usage is unknown. ElevenLabs is left out because each read spends quota. In core MCP use `phren_admin(action: "account_usage")`.

### Changed

- `GET /v1/dispatch/capacity` also returns `usage: [{ source, account?, leftPercent?, exhausted?, until? }]` for Codex and each Claude home, read within 2.5 seconds alongside the harness inventory. `dispatch` to `anywhere` still picks the least busy computer, and now skips one whose account for the dispatch (Codex's, or the named Claude home) is exhausted, naming it in `skipped`; with none left it fails with code `out_of_quota`. Low quota never steers placement, since the owner often wants quota used before it resets.
### Added

- sudo from the phone. `sudo -A` (and the new `phren sudo <command...>`) asks the phone for the password when there is no terminal, such as a Claude Code `!` command or an agent's shell. `phren bridge install` writes the `<bridge>/askpass` helper; the Hook checks the chain (its own node and bundle, under that script, under a sudo running as root, writing to a pipe only sudo reads, on a connection only it holds), reads the exact command from that sudo, pushes it to the phone (category `PHREN_SUDO`) and lists it at `GET /v1/sudo` and in `{type: "sudo"}` overview frames (`sudo=1`). `POST /v1/sudo/answer` hands the password to askpass once; deny, a two-minute timeout (`PHREN_SUDO_TIMEOUT_MS`) or no reachable phone makes askpass exit 1. The password is never logged, stored or shown to the agent. Dispatched workers, conductors and scheduled runs get `SUDO_ASKPASS`. Capability `sudo`. Requests name the `account` whose password sudo wants, and `outcome: true` on an answer reports whether sudo accepted it (it asks again when it did not), so the phone can save or forget a password (capability `sudoOutcome`).
- A session row's "N in background" counts only work someone is waiting on: running sub-agents, teammates, workflow agents and fanout jobs, and background shells and monitors started since the owner's last prompt. Shells left running from earlier exchanges, and log tails, watchers and dev servers, no longer keep a finished session working (on the Mini, tabs showed 6 and 8 in background with every turn done).
- `/v1/subagents` and `runningChildren` find more of Claude Code's child agents, so the phone's running-agents icon shows for them again: an agent resumed with SendMessage runs again until its next final notification, background skills (`/code-review` run as `@code-review`) are listed until their transcript ends on a finished reply or goes quiet for 30 minutes, Workflow runs list their agents from the run's journal, and a named teammate is found by the name in its `.meta.json` (Claude Code 2.1.2xx no longer puts the name in the file name).

## [0.3.12] - 2026-09-29

### Added

- A release authority policy (`<bridge>/authority.yaml`, private like `conductor.yaml`) lists per project which release actions (`merge`, `publish`, `deploy`, `app-store`, `github-admin`) are `go` and which are ask-first. It only restricts. `harbor` and `beacon` start ask-first, and `orbit` is `go` for `app-store`. An ask-first project lowers the permission ceiling for workers an agent dispatches there (`auto-edits` unless it names one), and a worker with no mode starts at that ceiling. An agent's dispatch that declares an ask-first action in the new `releaseActions` is refused with 403 until the owner confirms it once, on the phone or with `phren authority confirm`. The owner's own dispatches are not checked. Conductors read the policy with the `authority` tool, `phren authority list|show` or `GET /v1/authority`, and quote its `line` in briefs; receipts carry it as `authority`. Only the owner writes it: the phone (`POST`/`DELETE /v1/authority`, `POST /v1/authority/confirm`, refused when the call names an agent pane) or `phren authority set|clear|confirm` at an interactive terminal outside an agent's shell. Phren never lifts a worker's own permission checks; that is only possible through the owner's own harness settings. See docs/authority.md.
- An ElevenLabs usage row on `GET /v1/usage` for phones that ask for the `elevenlabs` source: characters used this billing period against the plan's limit and the reset time, read from `/v1/user/subscription` with the key spoken replies already use. The key never leaves the computer.
- The Hook owns the conductor role. It records the conductor's pane (server, pane and terminal id) in `<bridge>/conductor-role.json` and keeps the role when the agent in that pane restarts or the owner logs in again, on Herdr and tmux alike; the Herdr agent name or tmux `@phren_agent` is only a label. A conductor from before the record is recognized by its `conductor-*` name once and recorded. `POST /v1/conductor/make` and `POST /v1/conductor/stop` (and `phren conductor make`, `phren conductor stop`, `phren conductor status`) give or end the role for an agent already running.
- Linked computer sets: two computers are linked when each one's `hooks.yaml` lists the other, and a set is the computers joined that way. One conductor per set instead of one per connected group: a peer that does not link back is in another set and no longer refuses a conductor launch, and a conductor dispatches only within its set (a one-way peer is refused by name and skipped by `anywhere`). `GET /v1/sets` and `phren conductor sets` list each set's computers with reachability, link state and conductor, plus unlinked computers; `POST /v1/sets/name` and `phren conductor sets name` name a set on every reachable member. `GET /v1/conductor` now also reports the peers, the set name and, when asked, whether this computer links the caller back. Capability `conductorSets`. Design: docs/conductor-sets.md.
- `dispatch` takes a `permissionMode` (`supervised`, `auto-edits`, `auto` or `full-access`) next to `model` and `effort`, and `phren dispatch` a `--permission-mode` flag. The receiving Hook starts a Claude worker with `--permission-mode` and a Codex worker with the matching approval and sandbox settings, including on its own app-server. OpenCode, Copilot and conductors are refused before any pane exists. The launch reply repeats the mode, and a receipt notes when an older Hook ignored it.
- A conductor grant caps the permission mode an agent may start a dispatched worker in (`maxPermissionMode`, and `phren conductor grants add --max-permission-mode`). Without one an agent may ask for up to `auto`; `full-access` needs a grant that names it, and a call above the ceiling fails with 403. The owner, dispatching from the phone or the CLI, is not capped.
- A dispatched worker's permission requests reach the dispatching Hook. While a dispatching Hook follows a worker, its polls keep that pane's requests held on the worker's Hook, which forwards them (tool, short request line, terminal dialogs under `dialog-<uuid>` action ids) in the `POST /v1/dispatch/workers` answer. The dispatching Hook records each as a blocked return with an `approval` and pushes it to its own phone unless the worker's Hook already did. The new `dispatch_approve` tool and `POST /v1/dispatch/approve` answer it through the worker's `/v1/approvals/answer`; `actionId` is required and only the dispatching agent (or the owner's phone) can answer, never the worker itself, and standing grants answer covered `dispatch` and `hand_off` requests first.
- `POST /v1/prompt` answers `{ ok: true, queued: true }` when the agent holds the message and has not submitted it yet (a busy turn queues it) but the pane still shows the same conversation in the same terminal. Before, that reply was a bare `{ ok: true }`, which the phone read as not confirmed. `POST /v1/prompt/status { target, deliveryId }` (capability `promptStatus`) then says `queued`, `delivered`, `blocked` or `unknown` for a message sent with that `deliveryId`, so the phone can follow a queued message by its id instead of matching its text. The same words sent to two conversations in one pane now settle by conversation instead of blocking the second. Design and next steps: docs/claude-delivery.md.
- Task mutation tools return `data.write` with the absolute `tasks.md` path and a verified store commit when one was created by the call. Uncommitted writes return `commit: null`; dry runs and no-ops return `write: null`.
- The phone's composer can show and change permission mode, plan mode and Claude's fast mode. Transcripts now pass Claude's `permission-mode` rows and Codex's approval, sandbox and collaboration settings, `capabilities.settings` says what each pane offers, and `POST /v1/settings` holds the change for a Hook-run Codex pane's next turn or, on an idle Claude pane, steps Shift+Tab to the wanted mode and checks the footer under Claude's composer, which also feeds `settingsState` in the stream.
- Talk mode speaks with ElevenLabs' `eleven_v4_turbo` by default, on both the streamed and the timestamped `POST /v1/speech`. `phren bridge speech-model [show | set <id> | clear]` stores another model in `speech.json` next to the voice, and install and update keep it. When the model errors, or the median of its last three short replies took more than 1.5 s to start, the Hook uses `eleven_flash_v2_5` for 10 minutes. Measured with the owner's voice on a 95-character reply: v4 Turbo 200-400 ms to the first streamed byte and about 1.1 s for a timestamped reply, Flash v2.5 180-460 ms and about 0.4 s.
- `POST /v1/speech` serves the best audio the phone plays and the ElevenLabs plan allows. The phone lists what it plays in `formats` (advertised as `capabilities.speechFormats`: `pcm_44100`, `mp3_44100_192`, `pcm_24000`), and the Hook learns which the plan refuses from ElevenLabs' `output_format_not_allowed` (a Creator plan refuses `pcm_44100` and allows `mp3_44100_192`). The reply names the format and sample rate it sends (`X-Phren-Audio`, `X-Phren-Audio-Rate`, and `audioFormat`, `sampleRate`, `format` and `model` in the timestamped JSON). A phone that sends no `formats` still gets 24 kHz PCM.
- The phone can show the model and effort an agent is really using: Claude's transcript rows now pass their `effort` through next to the model, and Codex's `turn_context` passes `effort` next to `model`. A model switch on a Codex pane the Hook runs on its own app-server no longer walks the TUI's `/model` menu. The model and effort go with the pane's next turn (`turn/start` overrides) and the reply says `applies: "next-turn"`, so the switch also works while the agent is busy.
- `GET /v1/computers` returns one row per real computer instead of every name machines.yaml, the hostname and hooks.yaml know it by: `{ id, name, aliases, profile, local, linked, reachable }`, this computer first. machines.yaml names fold into a computer by first label or by a profile only that computer claims; the rest are unlinked rows. `live_sessions` `notLinked` uses the same folding, so `MacBookPro` no longer shows as unlinked next to the linked `MacBook`.
- Standing grants accept any alias of a computer in `computers` (a grant for `Sams-Mac-mini.local` now matches a dispatch to `Mac`) and are stored, listed and revoked by canonical name. Before, a grant only matched the exact hooks.yaml name.
- `dispatch` takes an `effort` (`minimal` to `max`) next to `model`, so the conductor can choose each worker's reasoning effort. The receiving Hook starts the harness with it (Codex `model_reasoning_effort`, Claude `--effort`, OpenCode `--variant`), and the receipt keeps it.
- An answer to a Codex question from the phone can carry files and pictures uploaded for that conversation (`attachments` on `POST /v1/questions/answer`, advertised as `capabilities.questionAttachments`). On a Codex pane the Hook runs, pictures reach the model as images, and every file is listed with its path. A question answered with attachments leaves the phone like any other.
- `phren bridge speech-voice [show | set <voice-id> | clear]` stores the ElevenLabs voice talk mode speaks with in the Hook's own directory (`speech.json`). The Hook reads it on every reply and install and update keep it. `POST /v1/speech` takes a `voice` the phone picked, and `GET /v1/speech/voices` (capability `speechVoices`) lists the account's voices for a picker. New computers still speak with River.
- Codex workers the Hook launches (dispatches, scheduled runs, and phone launches that are not conductors) run on their own Phren-owned `codex app-server`, and the pane joins it with `codex resume <thread> --remote unix://<socket>` (or `codex --remote` when there is no brief yet). The Hook starts the thread with the chosen model and effort, sends the brief as its first turn and confirms the dispatch receipt from the turn id Codex acknowledges. A phone message to such a pane becomes a turn on the thread with its turn id as the receipt, nothing typed. Command, file-change and permission approvals reach the phone as ordinary approval cards with no 55-second hold, answered over RPC; answering in the pane clears the card. Escape declines parked requests and interrupts the turn. `/new` or `/resume` in the pane is followed to the new thread. Servers survive a Hook restart: the Hook reconnects, and waiting approvals come back. Each thread's last turn status is recorded for the returns loop. `PHREN_CODEX_APP_SERVER=off` keeps the typed path. Servers live under `<bridge>/codex-servers/<id>/`.
- OpenCode panes the Hook launches are driven over their own HTTP API instead of typed keys. The TUI starts as `opencode --port <free port>` with a random `OPENCODE_SERVER_PASSWORD`, and the pane is recorded in `<bridge>/opencode-panes/` (0600). Phone prompts go in with `prompt_async` and are `delivered` once the user turn appears in the session, with no Enter to lose. Dispatch and schedule briefs go the same way into a new session the TUI is moved onto, and the dispatch receipt turns `accepted` on that turn. Permission asks and questions come from the pane's event stream as the same approval card, push and AskUserQuestion-shaped question the phone already answers, answered over HTTP with no 50 s deadline and cleared when the TUI answers first. The phone's Esc on a working pane calls `session.abort`. The pane stays the owner's live view, and an OpenCode started by hand keeps the typed path.

### Changed

- Codex workers the Hook runs on its own app-server ask the owner with Codex's blocking `request_user_input`, which waits for the answer from the phone or the terminal. Before, a worker asked either as a plain-text message, which never became a question card, or with the async tool and carried on without waiting for the answer. Each server now starts with `features.default_mode_request_user_input` on and a short developer instruction to use it, as T3 Code does. `PHREN_CODEX_BLOCKING_QUESTIONS=off` turns both off.

### Fixed

- Claude usage no longer shows stale numbers. A saved window whose reset time has passed is sent as `reset: true` with no percent, windows reported over three days ago are dropped, and every Claude row carries the login's `account.email` next to its key so one login on several computers merges into one named card.
- A Claude session no longer shows "working, N in background" after its background tasks finish. The Stop's count stood until the next Stop, and a task that finishes while the session is idle can leave only a queued task-notification with no new turn (plugin-builder read "4 in background" 7.5 hours after its tasks ended). Session rows and dispatch returns now subtract each task the transcript shows finishing after the Stop, queued notifications included, and clear the count at zero; a session row also ignores a count older than two hours. Codex rows already count running children live and are unchanged.
- Hand-offs retry a fresh agent that is not yet named for up to 20 seconds. Each retry checks the conversation and terminal again; potentially delivered writes are never retried.
- Hand-offs require explicit submission confirmation before reporting delivered, so text left in a Codex remote pane composer is reported uncertain.
- Claude background children finish after a successful matching TaskStop result or a stopped or killed notification, including text blocks and queued-command attachments.
- Heavy jobs use executable names and explicit interpreter launchers for classification. All known jobs, including simulators and emulators, must use at least 10% CPU or 200 MiB resident memory to appear.
- Task auto-capture ignores relays with long sender names and parenthesized handles, and commit or push reports whose hash occurs before the end of the message.
- A Claude or Codex session whose main turn ended but which still runs background shells or subagents is listed as working, not idle. Each tab in `/v1/workspaces` and `/v1/overview` (and `live_sessions`) keeps `agentStatus: "working"` and gains `backgroundTasks`, from the pane's last Stop count or the running subagents and fanout jobs, whichever is larger.
- Dispatch returns wait for background work to settle: a stopped worker still running background tasks stays working for up to two hours after its latest Stop (was 30 minutes), and an idle pane with no turn record but a finished turn that left background work is no longer counted done. A worker that finishes after waiting reports `waited` in its return and notice ("done (after 7 background tasks finished)").
- Dispatched workers are titled by their dispatch label on the phone, not "Read and follow the brief..." or "Brief d35c6189". The receiving Hook keeps the label beside the brief (`<bridge>/briefs/<id>/label`); `/v1/workspaces` and `/v1/workspaces/panes` drop harness titles made from the brief prompt.
- Claude Code's Phren Hook callbacks no longer time out on a loaded computer. Each event started node on the whole ~2 MB Hook bundle within a 3 s limit, so under heavy load Claude printed "UserPromptSubmit hook timed out after 3s" and dropped the result, losing delivery confirmation, dispatch returns and turn records. Claude's callbacks now run `<bridge>/current/claude-hook.mjs`, a small forwarder each version ships next to its bundle, that sends the same event to the running Hook over `agent.sock` and loads the bundle only for a pane it cannot place itself (tmux). SessionStart, UserPromptSubmit, Stop and PreCompact callbacks get 15 s. `phren bridge install` and `update` rewrite existing entries in place and leave other hooks as they were. `rollback` points them back at whatever the earlier version runs.
- Codex workers no longer fail together with "refresh token was already used". Every Codex process on a computer shares one sign-in whose refresh token rotates on use, so a batch of workers (or the Hook's per-pane app-servers) that reached Codex's refresh age at the same moment raced, and all but one failed. The Hook now refreshes the sign-in once, after six days, through Codex's own flow, and the other processes find it already fresh. `PHREN_CODEX_AUTH_REFRESH=off` turns this off.
- A Hook-run Codex pane's registry record (`<bridge>/codex-servers/<id>/server.json`) keeps the thread and turn it last saw. Writes could overlap and finish out of order, so after `/new` then `/resume` the file could keep the earlier thread, and a restarted Hook rejoined the wrong one. Writes for one server now run in order.
- A permission ask from an OpenCode started by hand reaches the phone again. OpenCode 1.18 stopped calling the plugin's `permission.ask` hook, so those asks showed only in the terminal. The plugin now takes the ask from OpenCode's `permission.asked` event, shows it on the phone as before, and answers through OpenCode's own API when you approve or deny there. Answering in the terminal first withdraws the card. OpenCode panes the Hook launches already went through their own server.
- A Codex question answered from the phone reaches a dispatched Codex worker straight away. Workers the Hook runs on its own `codex app-server` got the answer through `codex queue`, which Codex holds until the turn ends. A worker in one long turn never saw it, so the question stayed open until someone answered in the terminal. The answer now goes into the running turn with `turn/steer`, as the Codex TUI sends it. Codex's synchronous `request_user_input` and form MCP elicitations with single-value fields are question cards in chat, answered as the reply to that request; secret inputs, URL elicitations and multi-select fields stay in the pane. A question answered in the terminal leaves the phone, and chat shows Codex's `<send_user_message_question_reply>` message as the question and its answer.
- Task auto-capture no longer files a dispatched or scheduled worker's first prompt ("Read and follow the brief in <file>") as a task. The dispatch already tracks that work; since briefs became the launch argument, every dispatched Claude worker filed one.
- A launch brief's folder appears in `<bridge>/briefs/` only with its `brief.md` already inside. It is filled in `<bridge>/briefs-staging/` and renamed into place. Before, the folder existed for a moment before the file, and a reader that listed `briefs/` then (the dispatch test on a loaded CI runner) found no brief.
- A dispatched or phone-opened Codex that Herdr has not finished starting gets its first prompt once it is ready. Herdr refused it with "agent w34:p1 is not an active named agent" (`agent_not_ready`, nothing typed). The Hook gave up at once, so the dispatch came back "uncertain" and the worker sat at its prompt with no brief. The first prompt now retries that refusal for up to 20 s, as scheduled runs already did.
- `phren bridge update` on macOS keeps every LaunchAgent environment variable it doesn't manage. It rewrote the plist and dropped the owner's `PHREN_SPEECH_VOICE`, so talk mode fell back to the default voice. The value moves into the new voice setting, as it also does the first time the Hook reads it from its environment.
- A picture sent from the phone to a Claude agent is confirmed as delivered. Claude Code takes each attached picture's path line out of the text and puts an `[Image #N]` label in front before running UserPromptSubmit, so the text the Hook typed never matched what the hook reported. Every picture send came back as a bare `ok` and the phone showed "Not confirmed in chat". Delivery matching now ignores picture path lines and `[Image #N]` labels on both sides.
- A message sent from the phone to a Claude agent that is mid-turn is confirmed as delivered again. Since phren-apps #62 the phone needs `delivered: true`, but the Hook waited only 300 ms on a working pane and Claude runs UserPromptSubmit about 340 ms after a mid-turn message is typed. Every such send came back as a bare `ok`, and the phone showed "Delivery wasn't confirmed" and "Not confirmed in chat" until the queued row landed. A working Claude now gets the same 1.5 s wait as an idle one; the wait ends when the hook arrives.
- Dispatched Claude and Codex workers start with their brief as the first prompt instead of having it typed into a starting pane. The receiving Hook writes the brief to `<bridge>/briefs/<id>/brief.md` (0600, kept seven days) and starts the harness with `Read and follow the brief in <path>` (Claude also gets `--add-dir` for that folder). Scheduled Herdr runs do the same. There is no Enter to lose, no 15 s wait for a session and no 20 s retry while Herdr still reads the pane as `unknown`, which had left receipts "uncertain" with the brief never delivered.
- Dispatch receipts are exact. The worker's pane gets `PHREN_DISPATCH_ID` (Herdr `workspace.create` `env`, tmux `respawn-pane -e`), its SessionStart and UserPromptSubmit hooks send it back, and the receipt turns `accepted` on that echo through the new `GET /v1/dispatch/arrival`. A Codex hook run by its shared daemon ignores the inherited variable and is matched by the brief path in its prompt. A worker held on a startup screen keeps the brief queued, so its receipt is `uncertain` with a `needs-you` return rather than `failed`, and the returns loop marks it `accepted` once the owner answers the screen and the worker confirms. Copilot, and a receiving Hook that predates this, still get the brief typed; OpenCode takes it over its own server (see Added).
- A typed dispatch brief carries `deliveryId` `dispatch-<id>`, and a return notice typed into the dispatching agent carries one named by the returns it reports, so the receiving Hook's once-per-delivery-id check applies and a retried notice is never typed twice.
- A dispatched or scheduled Claude or Codex, or one started in a new worktree, no longer stops on its folder-trust screen ("Quick safety check: … trust this folder", default "No, exit"). Before the launch the Hook marks exactly that folder trusted: `projects["<folder>"].hasTrustDialogAccepted` in Claude's `.claude.json` (under Claude's own lock, from a fresh read, one key only) and `[projects."<folder>"] trust_level = "trusted"` in Codex's `config.toml`. A folder the phone names and any parent are never written. `PHREN_PRETRUST=off` turns it off; a failure is logged and the launch reports the screen as before.
- Trusting a Codex folder whose `[projects."<folder>"]` table already existed without a `trust_level` line wrote the line onto the header (`[projects."/x"]trust_level = …`), which Codex cannot parse. It now goes on its own line.
- Dispatch returns come from the worker's own turn events instead of a guess. The worker's Hook records each pane's SessionStart, UserPromptSubmit and Stop (and OpenCode's busy/idle through its plugin), and `/v1/dispatch/workers` answers from that: `done` only once a Stop arrived after the prompt, `working` while a prompt has no Stop. The "idle for 5 minutes and never seen working means done" rule is gone. A Claude worker whose Stop reports background shells, subagents or monitors still in flight stays `working` until the harness wakes it and it stops again (or 30 minutes pass, when the return notes the tasks left running); older Claude Code builds are read from the transcript. A turn the owner interrupted is `failed`. A turn record also keeps the `PHREN_DISPATCH_ID` its hooks named, so another dispatch's worker in the same pane is never read as this receipt's return. Return notices to a busy conductor are retried every 5 s tick instead of the next 15 s poll.
- Dispatch resolves a project to this computer's folder the way the rest of phren does: the store's `sourcePaths` entry for this machine wins over the shared `sourcePath`, and with neither here a `~/Projects/<name>` git checkout is used. Devbox had refused project `phren` with "Project is not on this computer" even after `sourcePaths: workstation:` was added.
- A dispatched Codex or Claude that has no conversation until its first prompt now gets its brief on its starting binding. Before, the dispatch waited 15 s for a session and left the pane idle with the brief unsent and the receipt "uncertain".
- A dispatched agent held on a startup screen (Claude's "Quick safety check: do you trust this folder", a sign-in) is reported as `failed` with a `needs-you` return that names the pane, instead of "uncertain". The brief is not sent and the Hook never answers the screen: its default choice is "No, exit".
- A launch retries Herdr's `agent_pane_busy` ("is not an available shell") for up to 15 s (`PHREN_SHELL_READY_MS`) while the new pane's login shell starts. Three Devbox dispatches and one MacBook dispatch failed on 2026-09-27 because a loaded machine had not reached its shell prompt yet.
- A picture sent from the phone while a Claude agent is mid-turn no longer shows "Not confirmed in chat". Claude queues it as a bare `[Image #N]` label, which matched none of the phone's receipts. The Hook now exports that queued row as `[Image attachment]` and keeps its queue key.
- Hook approval pushes now show the agent, project and computer, plus a redacted one-line command, tool, edit or question; watched approval state carries the same request for the phone's local activity.
- Hook bridge integration tests inject fixed model catalogues and usage readers, so a developer's installed Codex, Claude, OpenCode or GitHub CLI cannot delay or change the HTTP results.
- CLI init integration tests now verify a second init and an existing install's dry-run in separate cases, avoiding three synchronous CLI launches under one Windows test deadline.
- A Hook installed from a source checkout can load a built `packages/code` workspace sibling through the store link; direct checkout runs resolve the sibling too. A missing build now names `pnpm --filter @phren/code build` in the Code route's 503 response.
- `phren bridge update` on macOS retries the LaunchAgent with a fresh bootout/bootstrap when launchd accepts the first start but the Hook remains on the old version. It checks the running Hook's version after each start and reports the last kickstart error if neither brings up the update.
- The Claude plugin now offers first-run store setup at SessionStart and ignores unrelated settings text when deciding whether its memory hooks should stand down. Its documentation and eval suite cover directory submission and onboarding.
- Bare headless `claude -p` workers launched by Codex or Claude now register from Claude's SessionStart hook, appear beneath their launcher with the native transcript on the phone, and finish on Stop; a vanished process is reported as gone.
- The overview socket sends its first overview before collecting resources, keeps resource reads from overlapping, and logs their failures. Usage reads skip Copilot when the caller did not ask for it, and a GitHub 404 reports that the account has no Copilot subscription.
- Task auto-capture skips relayed computer and agent status reports, dispatch return notices, and completed commit, push or PR reports typed into an agent's prompt.
- Codex chats on the phone clear a live commentary preview when that message lands in the transcript, even if the turn continues into a shell call and the delta source briefly repeats the old text.

## [0.3.11] - 2026-09-26

### Fixed

- OpenCode Go usage now shows what Go enforces. The Hook reads Go's own account report (percent used, status and reset for the 5-hour, weekly and monthly windows, covering every computer), marks a window Go is refusing requests on (`limited`), and adds how many requests OpenCode's log shows refused with "usage limit exceeded" in the last day. The old meter summed only `phren fanout` runs and read the report's percentages as dollar caps. That produced figures like "$0.44 of $100 (7d), $54 (30d), $10.80 (5h)", with the 30-day cap below the 7-day one, while Go was refusing requests. Fan-out routing now skips every Go model while a plan window is limited. Phones get plan windows only when they ask with `goPlan=1`, because older builds reject them.

### Added

- Each computer's resources: the Hook reports load against cores, memory, free disk on the home volume, battery, uptime and the heavy jobs (simulators and test clones, emulators, xcodebuild, Gradle, Codex, OpenCode, Claude Code, anything else holding half a core) with the pane that started each, at `GET /v1/resources` and as `resources` frames on the overview socket for phones that ask. It warns when free disk is under 10 GB or load is above twice the cores.
- `phren computers` and `phren usage` read computers and agent usage from the Hook without Phren memory: `phren computers --resources`, `phren computers --pick mac` for the least-loaded Mac, `phren usage` combined across computers or `--per-computer`. `phren computers mcp` serves the same as four read-only MCP tools (`list_computers`, `get_resources`, `pick_computer`, `get_usage`) for agents that must not see the memory store.
- GitHub Copilot usage (premium requests and their monthly reset) through the GitHub CLI's own sign-in.

### Fixed

- Claude workers a Codex session starts now show under that Codex conversation on the phone. The fanout skill's wrapper had no Claude provider, so a Codex agent fell back to a bare `claude -p` that wrote no manifest. The wrapper now has `run.sh --provider claude`, and the fanout skills tell Codex agents to use it or `phren fanout run --provider claude`.
- A worker started from a Claude that itself runs under Codex (or the reverse) is filed under the agent that actually launched it, not whichever id the environment inherited first.
- `phren fanout run --provider claude` workers can edit their worktree (edits are accepted; commands still need `--allowedTools`), no longer pass `--model default` when no model was named, and are reported as blocked when Claude refused a tool. The phone can send a finished Claude worker a follow-up, and that message shows in its chat.

## [0.3.10] - 2026-09-26

### Changed

- The fanout and conductor skills say plainly that workers start only through `phren fanout run` (or the fanout wrapper), never a hand-written `opencode run` or `codex exec`: those have no manifest, so the phone and the conductor cannot see them.

### Fixed

- Codex chats on the phone show the commands, edits, MCP calls and viewed images the terminal shows. Codex 0.155.1 and later run tools from a JavaScript script and record each action as its own item, which the Hook used to hide, so the phone showed only an opaque "Script completed" card. The Hook now sends each command as a shell call with its folder, output and exit code, each edit as a patch, each MCP call under its server and tool name, and each viewed image with its picture. The script and its "Script completed" result are hidden when every tool it called is recorded this way; a script that failed still shows with its error. Reasoning stays on the computer.

## [0.3.9] - 2026-09-26

### Fixed

- Answering Claude's question from the phone after its hold has ended no longer reports "not confirmed" when Claude took the answer but redrew slowly (a busy computer): the Hook waits up to 8 seconds for the terminal to move on instead of 2.

- Codex questions can be answered from the phone again when phren's session wrapper is installed at `~/.local/bin/codex`. The Hook checked for `codex queue` through that wrapper, which runs phren's session hook first and took about 8 seconds, longer than the check allows. The phone then said "This connection needs its question answered in the terminal." The Hook now runs the real `codex` binary the wrapper names, for questions, the model list and Codex limits.
- A Codex question no longer counts twice. Codex records it as a tool call and as a delivered message with the same id, and the phone showed "2 pending questions" for one question.

## [0.3.8] - 2026-09-26

### Fixed

- Hook: agents in your own tmux sessions show up on the phone while Herdr is also running. The Hook used to look at tmux only when no Herdr server answered, so `tmux new -s app` then `codex` over ssh stayed invisible on a computer with Herdr. Phone launches still go to Herdr, and the hidden `tmux-phren` server is listed only without Herdr.
- Codex 0.157 chats open on the phone again. Codex now runs conversations in a shared background daemon, so the pane's own `codex` process holds no transcript and the chat stayed on "Starting Codex" or failed with "This pane's conversation changed. Reopen the chat." The Hook now finds the conversation the daemon runs for the pane by its folder and by when the pane's Codex started, and follows `/new` and `/resume` in the only Codex pane of a folder.
- Codex callbacks that run inside that daemon no longer bind the conversation to the pane that first started the daemon. Approvals and prompt checks go to the pane that shows the conversation, and a wrong binding left by an earlier Hook is ignored.

## [0.3.7] - 2026-09-26

### Changed

- Copilot chat on the phone: a skill Copilot loads opens to its SKILL.md behind the skill chip (Copilot's `skill.invoked` body, instead of "Skill loaded successfully"), and an MCP call carries its server and tool names so phren's own tools draw as phren cards instead of "Phren-Get Tasks" with raw JSON.
- Copilot chat on the phone shows Copilot's thinking: the summary Copilot prints under "Thought for Ns" in its own terminal (`reasoningText`) now reaches the phone with the message. Its encrypted and opaque reasoning (`encryptedContent`, `reasoningOpaque`, `reasoningBlocks`) still never leaves the computer.

### Fixed

- OpenCode permission requests reach the phone as what they ask ("Access external directory ~") with the paths they cover underneath, instead of the dialog's raw lines ("Permission required", "←", "Patterns", "- ").

## [0.3.6] - 2026-09-25

### Added

- Claude Code plugin, ready for the Claude plugin directory. The plugin now carries phren's real memory hooks (SessionStart context, recall on every prompt, PostToolUse, save at Stop) through `hooks/phren-hook.sh`, instead of a Stop reminder, so a plugin-only user gets memory injection. The hooks never start a cold `npx` (installed `phren`, the `~/.local/bin` wrapper, or the pinned release already in npm's cache, offline), and fail open.
- `phren mcp`: the MCP server as the plugin starts it, finding the store itself. With no store it serves one `phren_setup` tool that explains setup and, once the user agrees, runs `phren init --yes`. Launched by the plugin when `phren init` already registered its own server, it serves no tools.
- No double hooks or tools with the plugin and `phren init` together: each plugin hook stands down when the settings file Claude Code reads already runs phren for that event, and the plugin's MCP server stands down when `.claude.json` has `phren init`'s server.
- `evals/`: a `claude plugin eval` suite (recall from memory, save a finding, add a task) against fixed MCP mocks. See `docs/claude-code-plugin.md`.

### Changed

- The plugin's skills are read from `packages/cli/starter/global/skills/`, the set `phren init` provisions, instead of a stale copy in `global/skills/` (removed). `conductor` and `fanout` stay out of the plugin: they need the Hook and enrolled computers. Six skill descriptions were rewritten to say when to use them, and `/phren-init` now creates a missing store with `phren init` instead of `mkdir`.
- Plugin metadata: marketplace description, plugin description and keywords for directory search, pinned MCP server (`@phren/cli@<version>`), rewritten `docs/claude-code-plugin.md` (install, what it brings, coexistence with `phren init`, privacy). `validate-docs` fails when the plugin versions or pins drift from `packages/cli/package.json`.

### Fixed

- The plugin's MCP server never started: `.mcp.json` ran `npx -y @phren/cli mcp-mode`, which prints the MCP mode and exits.
- A task-claim test pinned its claims to fixed times and started failing once they were a day old; its clock is now pinned too.

## [0.3.5] - 2026-09-25

### Added

- `phren agent`: phren's coding agent is now a released package. `@phren/agent` (moved from `experimental/agent` to `packages/agent`) is published with `@phren/cli` at the same version and pins that exact CLI. Install it with `npm install -g @phren/agent`, then run `phren agent -i` or the package's own `phren-agent` binary. The CLI loads it only when the command runs, so its cold start and install size are unchanged; without the package, `phren agent` prints the install command. Under tmux the Hook recognizes the agent whichever way it was started, and `phren init` and `phren bridge install` mention it when it is installed. See `docs/agent.md`, now a user guide covering providers (ChatGPT/Codex subscription, OpenAI, OpenRouter, Anthropic, Ollama), MCP servers, permissions, memory, headless runs and the phone app.
- Hook: tmux support for computers without Herdr. When no Herdr server answers and tmux 3.0+ is installed, the phone lists `tmux` (your own tmux server) and `tmux-phren` (a hidden server on `tmux -L phren` that phone launches start). Claude Code panes in either get chat, status, approvals, sends, the SSH terminal and launch. The agent in a pane is read from its foreground processes, its conversation from Claude's lifecycle callbacks and open transcript, and its status from the last callback event. See "Without Herdr: tmux" in `docs/phren-hook.md` for what does not work yet.
- Hook: offline reasons as codes. When the Hook cannot reach this computer's Herdr or a linked peer, the error keeps its text and adds a stable `code` (`herdr-not-running`, `herdr-stale-socket`, `herdr-permission`, `herdr-timeout`, `peer-offline`, `peer-timeout`, `peer-key-not-enrolled`, `peer-host-key-mismatch`, `dispatch-key-missing`, `ssh-unavailable`). A remote Hook's code passes through the peer that asked it, and unreachable peers in Health, `live_sessions` and a conductor launch's `unchecked` list carry it too. See "Offline reasons" in `docs/phren-hook.md`.
- Hook on tmux: status for every harness. OpenCode panes follow what phren's OpenCode plugin now records per process (`opencode-status-<pid>.json`, from OpenCode's busy/idle and permission events; restart OpenCode to load it), Copilot panes follow their session log (a prompt is working, a permission request blocked, the final answer's turn idle), and phren-agent reports its lifecycle events from a tmux pane as it does in Herdr. They no longer always read idle.
- Hook on tmux: a permission dialog drawn in the terminal with no callback behind it (Claude's auto-mode fallback, Codex, OpenCode and Copilot dialogs) marks a working pane blocked, so the question reaches the phone, and clears when the dialog is gone. The screen of a working pane is read at most once every 3 seconds, and only a harness's own dialog counts.
- Hook on tmux: every tmux server of yours that answers is listed (`tmux -L work` is `tmux-work`), found in `$TMUX_TMPDIR/tmux-<uid>/` and `/tmp/tmux-<uid>/`, not only the default one and the hidden `tmux-phren`.
- `phren dispatch` and the `dispatch` MCP tool remember the tmux pane they run in (from `TMUX` / `TMUX_PANE`) for return notices, as they do in Herdr.
- `phren bridge doctor`, `phren status` and the Hook's `/v1/health/details` report the terminal: the provider each running server uses, the tmux version and whether it can start agents, the owner's tmux servers and whether the hidden server runs. `phren canary` starts its conductor in `tmux-phren` on a computer without Herdr, and fails with a plain reason when there is neither.
- CI installs tmux on the Linux and macOS runners, so the tmux integration test runs there.

### Docs

- `docs/maturity.md`: each major feature (conductor, enrollment, store sync, chat, schedules, notifications, offline reasons, files and code, graph, App Store) scored on works, reliable, visible, real-tool tested and documented, with evidence and the gaps left, including the owner decisions.
- Site: a phone app section. New `get-started.html` takes a new user from installing the app to a first chat, with what to do, what you should see and what to do if it fails at each step, and says plainly what works without Herdr. New `android.html` beside a rewritten `ios.html`. `privacy.html` is now one policy for iPhone and Android, dated 25 September 2026, and `support.html` covers both phones. The site nav, home page and docs page link "Get the app" to the guide.

### Fixed

- Hook: a schedule no longer stops for good after the Hook restarts in the middle of one of its runs. The run stayed `running`, which kept the schedule from ever starting again. The new Hook process now follows a Herdr run to its real end, settles a headless run from its job manifest, and otherwise records the run as failed with the reason, then notifies as usual.
- Hook: a brand-new chat is reported as starting (so the phone can send its first message) even when `lsof` is slow. The process probe that proves it has no conversation yet was dated from when it started, so on a busy Mac it was already stale when read; it is now dated from its answer.
- Hook: the OpenCode model list and the Claude Code version check read their command's output to the end instead of stopping at process exit, which could return an empty model list.
- Hook: the fan-out archive sweep reads its up to 500 folders in parallel batches rather than one at a time.
- `phren doctor --fix` reports the state its repair leaves. It used to check the Copilot, Cursor and Codex hook files and the wrappers before its relink wrote them, so a first `--fix` on a machine missing `codex.json` wrote the file and still failed `codex-hooks`.
- Hook: a Claude Code skill's chat chip shows what the skill loaded. Claude Code answers a Skill call with only "Launching skill: <name>" and writes the skill's text as a hidden row pointing back at the call; the Hook now sends that one row as the call's second result. Other hidden rows stay private.
- Hook: OpenCode's permission prompt in the terminal ("Permission required", Allow once / Allow always / Reject) reaches the phone as a card with the request and its patterns. Allow once moves OpenCode's cursor there (read from the prompt's colors) and confirms it; Reject presses Escape. Allow always stays in the terminal, where OpenCode asks to confirm it.
- Hook: OpenCode chat works on a computer without Herdr's OpenCode integration. phren's OpenCode plugin records which conversation each OpenCode process is showing (subagent sessions excluded), and the Hook binds the pane from that when Herdr reports no session. Restart OpenCode sessions started before this update so they load the new plugin.
- Hook: an OpenCode `read` of an image shows the picture in the phone's chat, as a Claude Code read does. phren's OpenCode plugin now copies the read's image attachment into the tool result as an image block, which the Hook's image route already serves. Images over about 3 MB, or past 18 MB in one conversation, show a "too large" note instead. Restart OpenCode sessions to load the updated plugin.
- Hook: a phone message is typed once even when the phone retries it. When the connection dropped after the Hook had typed a prompt ("The connection closed before Phren received confirmation"), Retry typed it a second time. `/v1/prompt` now takes an optional `deliveryId` (the `promptOnce` capability); a repeat with the same id for the same pane and text gets the first attempt's reply, marked `replayed`, and nothing is typed again. A first attempt that failed before typing can still be retried. The phone needs to send the id to benefit; requests without one behave as before.

### Changed

- Internal: the Hook drives its terminal multiplexer through a `TerminalProvider` (`bridge/terminal.ts`), with Herdr as the one implementation (`bridge/terminal-herdr.ts`), as a first step toward running without Herdr. Pane reads, keys, prompts, process lookups, pings, launches, focus, rename and close go through it and send Herdr the same requests as before. Herdr's agent and session reports become optional pane hints. No behavior change.
- Internal: `TerminalProvider.snapshot` returns a server's panes in the Hook's snapshot shape (Herdr's `session.snapshot`), and every Hook server name routes to its provider (`tmux` and `tmux-<socket>` to tmux, all others to Herdr, unchanged). "Agent not ready" is recognized from either provider's error code. Lifecycle binding files also record the last event and its time.

## [0.3.4] - 2026-09-25

### Fixed

- Hook: Copilot CLI's permission dialogs reach the phone as a real choice card. Copilot draws each select inside a box (and a scrollbar beside it), so the dialog's rows were never read and the chat only said "Waiting for your answer". The Hook now strips the frame, shows the whole dialog (title, command, question) and answers by moving Copilot's cursor to the chosen row, as it does for Codex.
- Hook: the chat shows when Copilot is thinking. While a Copilot turn runs, the Hook reads Copilot's reasoning headers ("Thought for 16s") and sends `thinking` / `thoughtFor` on the activity row, as it does for Claude. The reasoning text itself never leaves the computer.
- Hook: a slash command sent to a working agent (`/yolo`, `/compact`) is refused with "Slash commands run between turns; send it again when this turn ends." instead of the model-switch message. `/model` keeps its own message.

## [0.3.3] - 2026-09-25

### Added

- Hook: `/v1/speech` with `"timestamps": true` (the `speechTimestamps` capability) answers JSON with the audio and ElevenLabs' character alignment instead of streaming, so talk mode can highlight each word as it is read. The alignment covers the spoken text after markdown is stripped.

### Fixed

- `phren store sync` pushes after it merges. A writable store now pushes whatever the sync leaves ahead of the remote, including a merge commit that resolved conflicts; before, the store sat commits ahead of origin until a manual `git push`. A failed push prints `PUSH FAILED` with Git's reason. On the primary store the push is recorded in runtime health, so `phren doctor`'s runtime-auto-save check clears after a good sync.

## [0.3.2] - 2026-09-24

### Added

- Hook: approval, schedule and fan-out alerts can go through the phren push relay. A phone that registered with the relay sends `{url, relayId, secret, key}` in `POST /v1/push/register` (field `relay`) instead of an APNs token. The Hook encrypts each alert's title, body, category and routing with that phone's key (ChaCha20-Poly1305, CryptoKit's `SealedBox(combined:)` layout), shortens a long body to fit the relay's 2,800-character limit, and signs the send with the phone's secret. The relay can't read the alert. A relay `410` drops the phone until it registers again. A Hook with its own `apns.json` still sends direct, and `approvalPush` reports `relay` when only relay phones are reachable, which `phren bridge doctor` accepts as configured.

### Changed

- Talk mode speaks a reply's words, not its markdown. The Hook reduces emphasis, headings, bullets, tables, links and inline code to plain text before ElevenLabs reads it, skips code blocks, and says "a link" for a bare URL. A reply with nothing speakable left is refused (`speech-invalid`).
- `get_findings` labels a finding's citation `name=`, not `symbol=`, and the init walkthrough says "function names" instead of "symbols".
- turbo 2.11.4.

### Fixed

- Hook: the phone's Esc on an AskUserQuestion the Hook is still holding declines it at once, so Claude moves on. Before, the held question had no terminal choice to release, and the terminal stayed frozen until the hold timed out.
- Store sync no longer aborts on files phren writes in normal use. Notes, journal entries, `review.md` and topic archive bullets merge as a union of both machines' lines, and `summary.md` takes the incoming file when its hand-written part conflicts (the next summarize pass restores anything only this machine had). Before, any of these conflicting aborted the merge, and every later auto-save committed locally and failed to push.
- `phren store sync` relinks the home and repo mirrors after the primary store pulls, the way SessionStart does, so new skills or a changed global `AGENTS.md` don't show as drift in `phren doctor` until the next session.
- After a pull, a project `AGENTS.md` that an older release generated as a snapshot is replaced with a symlink to the store's `AGENTS.md`, matching `phren link` and `doctor --fix`. Before, the pull regenerated the snapshot and doctor turned it back, so the file flipped between the two on every run.
- `phren link` under the assisted and manual presets no longer writes `~/.phren-context.md` or Claude Code's root `MEMORY.md`. Only presets with self-heal create these, as repair and doctor already assumed.

## [0.3.1] - 2026-09-24

### Added

- `phren pair` connects a phone in one scan. It turns on the Hook module, installs Phren Hook if needed, and prints a QR code (plus an address and six-character code for typing by hand). The phone sends its public key with an HMAC proof of the code and gets back an HMAC over the SSH host fingerprint, so it pins the right host key either way; this computer then adds one restricted `phren-iphone` line to `~/.ssh/authorized_keys`. The listener (port 47291) takes one phone, closes after five wrong codes, and times out after five minutes.
- Hook: `/v1/store/head|tree|blob` and `/v1/store/file|delete` serve the store's working tree to the phone in git terms (tree and blob shas, compare-and-swap writes), advertised as `memoryStore`. The phone's Projects, Tasks and Memory tabs can read a paired computer's memory without GitHub. Ignored files stay off the phone.

### Changed

- `phren init` asks one question (recommended settings), then offers to sync memory to a private GitHub repo when `gh` is signed in (it creates `<login>/my-phren` and pushes) and to connect your phone. `--advanced` goes straight to every setting. The closing "Next steps" list is down to what is left to do, and Ctrl-C in a prompt says "Setup cancelled" instead of Inquirer's error.
- `phren bridge install` turns the Hook module on instead of refusing with "module hook is disabled", which is what the phone's own setup command hit on a fresh store.

- Hook: the ElevenLabs key for spoken replies and Scribe dictation is phren's own machine config. The Hook reads `ELEVENLABS_API_KEY` first (ElevenLabs' own variable, shared with its SDKs and MCP server), then `~/.local/share/phren/bridge/elevenlabs.json` (`{"apiKey": …}`, mode 600, never synced; a file other users can read is ignored). `phren bridge speech-key set` stores it from stdin. `phren doctor` (`speech-key`) and `phren bridge doctor` (`speechKey`) say whether the computer has a key without showing it.
- The conductor skill has a Voice and pace section: lead with the outcome, keep replies to one to four short sentences, keep paths, SHAs, PR numbers and run IDs in Phren instead of the chat, one line per dispatch or return, dispatch an engineer for every task the owner gives, one question at a time, and delegate reading to workers. A message starting with `[voice]` (sent by the phone's talk mode) gets one or two plain spoken sentences.

### Fixed

- Hook: Claude Code's AskUserQuestion is answered in its terminal dialog by a walk that reads the pane before and after every key. Before, the Hook sent each question's digit then Tab, but a single-select digit already moves to the next question, so the Tab skipped one and the later keys landed on the wrong tab or cancelled the review. A lone multi-select question got a stray Enter that toggled its first box. The dialog was left half-answered with the phone saying "answer in terminal". Several digits sent in one write are also ignored by Claude, so boxes are now toggled one at a time and checked.
- Hook: `/v1/questions/answer` answers a Claude question for any 1–4 question set, single- or multi-select, with typed "Other" answers, and the status frame reports `capabilities.questions: true` for Claude. The phone no longer depends on the Hook remembering a released hold, so auto mode, a hold that expired after 15 minutes, or a restarted Hook still get choice rows. The Hook answers only a pane showing exactly the questions the phone names, and it no longer publishes Claude's question dialog as a numbered terminal choice.

- Hook: phone messages reach a Copilot CLI pane again. Copilot (1.0.88) switches conversation inside one process (`/new`, `/clear`, `/resume`) and runs its `sessionStart` hook only when that conversation's first prompt is submitted, so Herdr's reported session and the Hook's recorded binding kept naming the previous conversation. The phone sent there, the new conversation's `UserPromptSubmit` check refused the text ("Phren sent this message to a different conversation in this pane"), and because the refused prompt never started the conversation, every later send was refused too. The Hook now names a Copilot pane by the last `Registering foreground session` line in Copilot's own process log (`~/.copilot/logs/process-<time>-<pid>.log`, by the pane's foreground PIDs), with Herdr's report as the fallback. A conversation nothing was sent to yet has no transcript, so the pane shows as starting and the phone's first prompt goes through the starting binding.

## [0.3.0] - 2026-09-24

### Changed

- Code talks about functions, types and variables, never "symbols". `code_definition` and `code_references` take `name`, and so does the `add_finding` citation. `symbol` is still accepted until 0.3.1, marked deprecated, and a stored citation keeps its `symbol` key. Every `code_*` description, the `/code` skill, the notes sent to agents, `phren code` help and output, and the docs are reworded. `code_usage` and `phren code usage` report the most and least used functions and types instead of hot and cold.
- Hook: `GET /v1/code/changed` returns what changed: the functions, types and variables that today's agent sessions (the Hook's recorded edits in the checkout) and the last 10 commits touched, by file, with `isNew` and `uses`. Only top-level or exported variables count, and the repository's first commit is left out. `GET /v1/code/change-counts` gives each changed file's function and type tallies for the phone's Changes chips. `/v1/code/recent` is gone. The note, definition and references routes take `name`, and older phones' `symbol` still works.
- The code index includes untracked files git does not ignore (`git ls-files --cached --others --exclude-standard`), so an agent's new file is known before it is committed.

### Fixed

- `phren doctor` reports `@path` import lines in store-managed `AGENTS.md`/`CLAUDE.md` (`context-imports`). The repo file is a symlink into the store, so Claude Code resolves those imports to `~/.phren/<project>/...` and blocks on its "Allow external CLAUDE.md file imports?" dialog; `--fix` rewrites each run as a plain reference list.
- `phren uninstall` without a terminal (an agent shell, a CI step, a pipe) no longer counts as consent: it refuses, deletes nothing and says to re-run with `--yes`. Before, a non-interactive run deleted the whole store with nothing to confirm.
- Retention prune (`phren maintain prune` and background maintenance) reads `retentionDays` and `ttlDays` per project. It used the global window for every project, so a project's longer retention override was ignored and its findings were deleted on the global schedule.
- `phren config policy set` and `phren config workflow set` take only `--key=value`. A bare value (`set ttlDays 90`) or a flag without `=` (`set --ttlDays 90`) now exits 1 and writes nothing; before, it wrote the config unchanged and printed it as if the change had applied. `docs/governance.md` shows the real flag form and the three real roles (admin, contributor, reader).
- Profiles: adding or removing a project keeps the profile's `defaults:` block (finding sensitivity, proactivity, retention, workflow), any other keys and the header comment. Before, every `:profile add` or `remove`, and a project rename, rewrote the file with only its name, description and projects.
- Machines: mapping a machine refuses to rewrite a `machines.yaml` phren cannot parse (usually git conflict markers) and says why, instead of rebuilding it from an empty map and dropping every other machine's mapping. A comments-only file, like the shipped starter, is still written into.
- Profiles: a project named `my-api` or `my-frontend` is no longer removed from profiles on every session start. Only an entry with no project folder in the store is treated as the old starter sample.
- Presets: `assisted` and `manual` no longer re-create `~/.phren-context.md` and the generated `MEMORY.md` in Claude Code's memory directory on every session start; only `managed` self-heals them, and doctor does not report them missing under the other presets.
- `phren update`: the health check and `--refresh-starter` run `dist/index.js` instead of the `mcp/dist/index.js` path removed in 0.1.40, which failed with MODULE_NOT_FOUND. A source checkout is found at the monorepo root, and the staged starter files are cleaned from the store instead of the package.
- Hook: the live reply preview no longer shows Claude Code's tool summaries as reply text. Claude Code 2.1.x draws a tool group as an unbulleted line under the reply ("Ran 1 shell command", "Called phren, ran 1 shell command", "Running 1 shell command… <command>"); the preview now treats that line and its wrapped command as tool activity.
- Review queue: expiring a stale review item no longer deletes the finding it asks about. `phren-agent` expired items with `rejectQueueItem`, which also removes the finding from FINDINGS.md and `reference/topics/`, so a governance question about a live finding timing out deleted the finding. Expiry now uses the new `dequeueQueueItem` in `@phren/cli/data/access`, which removes only the queue line, and its notice names the items it dropped. `/review expire 0` now means never instead of falling back to 14 days.
- Agent (experimental): `edit_file` writes a replacement containing `$` exactly as given. It used `String.replace`, which expands `$$`, `$&`, `` $` ``, `$'` and `$1`, so shell variables, template literals and regex source were changed on write. An empty `old_string` is now refused.
- Agent (experimental): a session can be compacted more than once. A compaction summary took the seq of its own replace event, larger than every message after it, so the second compaction failed with "replace range outside surface". The summary now takes the seq of the first message it replaces.
- Topics: phren accepts its own topic configs again. The built-in software, music, writing and creative catalogs gave one keyword (`plugin`, `schema`, `model`, `token`, `arrangement`, `voice`) to two topics, so the `topic-config.json` that `phren init` writes was rejected on every read and the project silently fell back to the default topics. Each keyword now has one owner, and `get_config topic` reports `configError` when a config on disk is being ignored.
- Sync: the automatic merge of a conflicted `FINDINGS.md` no longer drops content. It kept only the local side's preamble, sections without a date and archive blocks, ended a finding at its first indented detail line (losing that line and any citation after it), and could move an archived finding back into the live section. It now keeps both sides' content, and it checks its own result: if any line of either side would be missing, it throws `FindingsMergeLossError` and the conflict is left for you to resolve.
- Team stores: `push_changes` commits and pushes team stores. The team step sat after a block that always returned, so it never ran while the tool reported "Pushed to remote". It now runs whatever happens to the primary store, and each team store's result is in the reply (`teamStores`). `add_finding` into a team store now applies the primary store's secret scan and its 5000-character and 100-finding caps, indexes the journal file, and returns an `error` naming each rejected finding when nothing was written.
- Web UI: Sync commits again. `/api/sync` staged six extensions in one `git add`, and git exits 128 when any one of them matches nothing; a normal store has no tracked `.yml`, `.jsonl` or `.txt`, so every Sync on a changed store failed with a git fatal. Each extension is now staged on its own.

## [0.2.16] - 2026-09-24

### Changed

- iOS: Memory no longer drops to Connect project memory after the phone restarts. Before the first unlock after a restart the Keychain refuses every read, and iOS can launch phren in the background then (background refresh, a notification action, a Live Activity); the app read that refusal as "no token" and stayed signed out until it was quit. It now waits for the unlock and reads the token again. The token was never deleted.
- Stores: joining a team store attaches it on this machine only. Team and readonly stores are listed in `.runtime/attached-stores.yaml`, which never syncs; the synced `stores.yaml` keeps only the primary store's entry. Before, `phren team join` wrote the team store into the synced `stores.yaml`, so every machine on the same personal store inherited it and `phren doctor` failed there forever ("declared but not attached", "needs credentials"). On first run a machine moves the synced team entries whose folder exists there into its own file and ignores the rest; the synced file is left for machines on older versions, and doctor names the entries it ignores. `phren team join` and `team init` say the store is attached on this machine only.
- Doctor: the phren, Cursor, Codex and Copilot wrapper checks no longer report an installed wrapper as missing when doctor runs without the user's shell setup (over SSH, from a hook or a LaunchAgent) and `~/.local/bin` is added only by `.zshrc`. Such a wrapper is reported as installed but unconfirmed. Doctor fails only when the wrapper file is missing, or when another binary runs before it on a PATH that includes `~/.local/bin`, and then names that binary.

- Hook: `POST /v1/speech` voices a sentence for the phone's talk mode with ElevenLabs (`eleven_flash_v2_5`, the River voice unless `PHREN_SPEECH_VOICE` names another) and streams it back as 24 kHz 16-bit mono PCM. The key comes from local machine configuration, is used only toward ElevenLabs and never returned; failures answer fixed messages with a `code` (`speech-unconfigured`, `speech-rejected`, `speech-quota`, `speech-busy` and others). Advertised as the `speech` capability.
- Hook: `GET /v1/code/file-references?project=&path=` lists every resolved use made from one file, in line order, with the declaration each names as a file-qualified symbol (`file::Container.name`), its file and line, at most 5000 rows. `@phren/code` exports it as `fileReferences`; a Hook with an older `@phren/code` answers 503 with the update hint. The phone's code viewer uses it to make names tappable.
- Conductor: dispatch returns. The dispatching Hook follows each dispatched worker's pane and records when it is done (with its final reply from the transcript, capped at 4000 bytes), needs you (its reply ends with a question), is blocked on terminal input, or is gone. The new `dispatch_returns` MCP tool and `phren dispatch returns` list unread returns and mark them read. When the agent that dispatched is idle, the Hook types one line into it ("Return: Devbox parser checks done, tests passed (dispatch <id>). Call dispatch_returns."), at most once every two minutes per pane and never into a working agent. The receiving Hook answers `POST /v1/dispatch/workers` from its shared Herdr snapshot; the dispatching Hook asks each computer once per 15 s for all of its open dispatches. The conductor brief now uses returns instead of promising manual supervision. The tested but unwired headless receiver, report outbox, report streams and question relay (about 1,320 lines) are removed.

- Hook: a finished session can be committed, pushed and opened as a pull request from the phone. `POST /v1/git/commit` takes a required `message` and commits only what is staged (never `-a`, never `--no-verify`); a hook's refusal comes back as `{ ok: false, output }` with the hook's own output, interleaved as printed. `POST /v1/git/push` pushes the current branch to its upstream, or to `origin` with the upstream set, never forced; pushing the default branch (the remote's `HEAD`, else `main` or `master`) is refused with 409 unless the phone sends `confirmDefault: true`, and a rejected push returns Git's output. `POST /v1/git/pr` runs `gh pr create --fill` (optionally `draft`) and returns the URL, `existing: true` when the branch already has one, or `reason: "missing"` / `"auth"` when gh is not installed or not signed in. All three take `child` or `worktree` exactly like the other `/v1/git/*` routes. `/v1/git/pulls` adds `branch` and `current`, the checked-out branch's pull request in any state with its checks rolled up to `passing`, `failing` or `pending`, and `/v1/git/status` adds `defaultBranch`.
- Hook: `WS /v1/overview` pushes the phone's overview instead of the phone polling `/v1/workspaces`. It sends the overview when its rows change, rebuilt from the shared Herdr snapshot (at most one 5 s tick old, so a connected phone adds no snapshots) when that snapshot changed or every 10 s, and a heartbeat every 20 s otherwise; `watchApprovals=1` renews the approval lease each tick. Advertised as `capabilities.overviewStream`. `GET /v1/workspaces` and the stream share one reader (`workspacesReader` in `server-routes.ts`); the stream is `server-overview.ts`.
- iOS: phone performance work, measured in `docs/performance.md`. Every view reads live preferences through one store decoded once per change (preference reads in an idle heavy chat: 67.5 to 0 a second). One shared clock drives only elapsed-time labels; card, computer, details and project-session timelines are gone and freshness flips when an answer lands or ages out. The phone follows each computer's overview stream and polls only while it is down; the remaining periodic reads (usage, web servers, simulator screens, sub-agent trees, worker messages, reminders) share one timer. The chat screen reads no model fields in its body: header, transcript and composer each observe their own, and far rows fold without per-frame scroll work (hitch time during six heavy swipes: 860 to 208 ms). The code viewer colors only the lines it shows, once (2,000-line file: 49 lines on first render instead of 2,000 per render).
- Hook: the Claude spinner line is read whole ("✻ Whirlpooling… (34s · ↓ 3.1k tokens · thinking)") and sent beside transcript frames as `activity: { verb, elapsed, tokens: { count, direction }, thinking, thoughtFor }`; `activityVerb` stays for older phones. A change of verb, tokens or thinking state sends a frame of its own (at most twice a second); the clock alone does not. The live reply preview also skips a spinner line drawn with `*` or `✦`.
- Hook: Copilot transcript rows keep `phase` (Copilot 1.0.87 marks its final answer with `phase: "final_answer"` and writes no `session.idle`) and a tool run's `success`. A sanitized real 1.0.87 session is in `bridge/fixtures/copilot/1.0.87/`, and the backlog frame the Hook makes from it is the phone's `copilot-1.0.87-backlog.json` fixture (`PHREN_UPDATE_FIXTURES=1` rewrites it).
- Hook: approval push is honest about its setup. `approvalPush: "direct-apns"` is advertised only while the Hook has loaded `apns.json` and its `.p8` key; phones may still register, and `POST /v1/push/register` answers `configured: false` until a key loads. `phren bridge doctor` reports `approvalPush` under checks and, when it is not configured, prints the exact setup steps as a warning. `docs/phren-hook.md` documents `apns.json` (`keyId`, `teamId`, `topic` `com.phren.ios`, `privateKeyPath`).
- Hook: the live preview stops reading the pane as soon as the transcript ends the turn (a Claude reply with `stop_reason: "end_turn"` or a `turn_duration` record), even while the shared snapshot, up to 2.5 s old, still says working, and resumes on the next prompt. Codex stops its delta reads at `task_complete` until the next `task_started`. On a chat stream benchmarked against the previous build side by side, `agent.read` fell from 100.6 to 14 and from 99.2 to 37 a minute in two five-minute runs (`docs/performance.md`). `scripts/bench-hook.mjs --target` also takes commas, since Herdr tab and pane ids contain a colon.
- Sync: a store merge that conflicts in `tasks.md` resolves it per task id against the merge base instead of leaving the store diverged. The side that changed a task wins; when both changed it, a completed side wins, then an edit over a removal, then the incoming side. Tasks added on either side stay in their section, and a task removed on one side and unchanged on the other is removed. The generated `## Now` block in `reference/topics/*.md` and the `What phren knows` block in `summary.md` take the incoming side while the rest of the file still merges line by line; `FINDINGS.md` and `.config/task-archive/*.md` keep both sides. Any other conflicted file aborts the merge, and `background-sync.log` names every such file.
- Hook: `POST /v1/git/worktrees` lists the pane repository's other worktrees, where workers (sub-agents, fan-out jobs) keep their edits: branch, HEAD, commits ahead of and behind the pane's HEAD, uncommitted file count, and the worker when it can be named (a fan-out manifest whose `worktree` is it, or a Claude sub-agent from its `.meta.json` or sidechain `cwd`). Each row has an opaque `id` that the other `/v1/git/*` routes, `/v1/diff` and `/v1/files/range` accept as `worktree`, resolved only against `git worktree list`, never a phone-supplied path. A Claude sub-agent's relation now carries its own worktree, so its Changes shows that checkout instead of the parent's. `POST /v1/git/tree` takes `ignored: true` to add git-ignored folders and files, marked `ignored`.
- Hook: a model switch sets Claude's effort too. With `effort` the Hook confirms `/model <id>`, then sends `/effort <level>` (Claude Code 2.1.280 takes low, medium, high, xhigh or max, as the model allows) and waits for "Set effort level to" below that model line. A cap's lower level is reported as the effort set; an override by `CLAUDE_CODE_EFFORT_LEVEL`, a refusal or no reply fails the switch. A level the catalogue does not list for the model is refused before anything is typed. Codex's effort is still chosen in its `/model` menu's reasoning step. Claude's `/model` and `/effort` save the choice as the default for new sessions, as they do when typed.
- Hook: Claude's model confirmation also matches a line drawn with Claude's `⎿` result marker.
- Hook: Claude Code's `/btw` side questions work from the phone, including while Claude is working. Claude 2.1.280 writes nothing of a side question to its session file, so the Hook reads the answer panel from the pane, scrolls a long answer to its end, closes the panel with Escape (only while it is drawn) and streams `{type: "side-answer", id, question, state, answer}` on the conversation's transcript socket when the phone opens it with `sideAnswers=1`. Other slash commands are still refused while a pane works, and every other input waits while a side question is open. `POST /v1/side-question/dismiss` cancels or forgets one. The recorded panel is in `bridge/fixtures/claude/2.1.280/`.
- Hook: the Claude live preview also stops at a narrow pane's titled rule (a single dash above the input prompt) and skips running tool lines that carry a suffix ("Calling phren… (ctrl+o to expand)").
- `live_sessions` recognizes this computer by its hostname, the hostname's first label and its Bonjour name, and a peer by its hooks.yaml name or address, so only computers that really have no link show as `notLinked`.
- Hook: `POST /v1/workspaces/launch` takes `worktree: { branch }` for an agent launch. It runs `git worktree add -b <branch> <repo>/.claude/worktrees/<name>` from the project's current HEAD and starts the agent in that worktree (in the project's own subfolder when the project is part of a larger repository), and the reply names `worktree: { path, branch }`. A folder that is not a Git repository, a repository with no commits, a branch or worktree folder that already exists and an invalid branch name are refused before Herdr creates anything; a conductor never starts in a worktree. `/v1/git/worktrees` names a worktree's worker from the Herdr agent running in it too, and a worker inside a nested `.claude/worktrees/*` checkout no longer labels the primary checkout around it.
- `live_sessions` and `phren dispatch sessions` compare a registered computer by its first DNS label, ignoring case, so `Desk.local` or a DHCP name such as `Desk.example.net` counts as this computer or as a linked peer (its name, address or the aliases its Hook reports). Registered names that share a first label are one `notLinked` entry, `{ name, aliases }`, instead of one per name.
- Hook: less polling of Herdr, git and the disk, measured with `scripts/bench-hook.mjs` against the 2026-09-22 baseline. Open chat and status streams share one `session.snapshot` per Herdr server per 2.5 s (`PHREN_SNAPSHOT_SHARE_MS`) instead of taking one each every 500 ms: 131.6 to 20 a minute with one chat open, and more chats add none; a pane that disappears or changes conversation still closes the stream within that window. The overview skips `pane.process_info` for panes whose agent reports its session id (60 to 0 a minute), the activity timer reuses the Herdr server list for 30 s (`ping` 60 to 10 a minute), and a pane's branch is kept while its HEAD file is unchanged (git spawns during overview 15 to 0.6 a minute). All Herdr calls: idle 72 to 22, one chat 277 to 129, overview polling 152 to 30 a minute. The opencode approval sweep reads request files asynchronously and its backup poll skips when no opencode pane is running; the MCP server's periodic pull reads HEAD once per tick instead of twice. Details in `docs/performance.md`.

- Internal: the Hook's largest files are split along their seams, with no behavior change and the original modules re-exporting what callers import. `server.ts` keeps startup wiring and timers; the HTTP routes live in `server-routes.ts` and `server-pane-routes.ts`, the WebSocket stream in `server-stream.ts` and workspace launches in `server-launch.ts`. `agent-hooks.ts` keeps the `AgentHooks` class, with terminal-choice parsing in `terminal-choice.ts`, opencode approval files in `opencode-approvals.ts` and the binding and push stores in `agent-hook-stores.ts` (which also removes the `agent-hooks`/`herdr` import cycle). `schedules.ts` keeps the `Scheduler`, with `schedule-format.ts`, `schedule-launch.ts` and `schedule-watch.ts` beside it, and `transcripts.ts` dispatches to one reader per harness (`transcript-claude.ts`, `transcript-codex.ts`, `transcript-opencode.ts`, `transcript-copilot.ts`).
- Hook: `GET /v1/metrics` returns in-memory counters since start (Herdr RPCs by method, identity probes, git child processes by caller, timer ticks by name) with totals and per-minute rates. `scripts/bench-hook.mjs` samples it with the Hook's CPU and RSS while idle, with one chat stream open and with overview polling, read-only; an opt-in iOS UI test (`PHREN_RUN_PERF=1`) times opening and swiping the heavy chat and opening Agents. Baselines are in `docs/performance.md`.
- Internal: one implementation per helper. `stripTerminal` removes CSI, OSC and carriage returns for the shell, the scheduler, the live preview, OpenCode usage and the model switch; `home-paths.ts` resolves the home, Claude config and Codex home directories; the bridge's temp-and-rename writes go through `atomic`; `findPane` and `readPaneText` are the only Herdr pane lookup and pane-text reader; the three tokenizers are named for what they do.
- Hook: a scheduled run whose agent finishes its turn is recorded as finished again. Herdr reports a finished turn as `done` until someone looks at the pane, and the watcher counted that as the agent stopping early ("The scheduled agent stopped before the prompt finished."). When the finished turn's last reply asks the owner something (a closing question, or numbered options introduced as a choice), the run is recorded as `needs-you` with the question's first line as its reason; `/v1/schedules/history` returns it and the finish notification says "needs you".
- Conductor: `live_sessions` and `phren dispatch sessions` return `notLinked`, the computers in the store's `machines.yaml` with no `hooks.yaml` link, so an unlinked computer reads as not checked rather than idle, and each session's `idleFor` (seconds since its tab last changed). The conductor brief starts by checking `phren --version` and `command -v phren` and says so when the install is stale.
- CLI: `phren --help all` (and `-h <topic>`) prints the same help as `phren help all`. `update_task` / `manage_task` with `item` placed inside `updates` says that `item` is a top-level parameter instead of "item is required".
- Fan-out: `phren bridge fanouts archive` takes `--parent <session-id>` and `--older-than <minutes>`, and `POST /v1/subagents/archive-finished` archives one live parent's finished workers now, both under the sweep's checks (exit stamp, no message lock, no queued messages).
- Hook: the Claude live preview also skips a running tool group ("⏺ Running 2 agents…") and its sub-agent tree.
- Hook: failures say their real cause. A broken `hooks.yaml` no longer hides remote agents silently: `/v1/subagents` and `live_sessions` keep working with local agents and return `peerError`. `anywhere` dispatch lists peers that could not report capacity, with the reason, in the receipt's `skipped` (and in the error when none is left). A transcript stream closes with "The conversation changed" only on a real target change; I/O, parse and git errors close with their own bounded message. Herdr socket errors name the errno (ENOENT: not running, ECONNREFUSED: stale socket, EACCES: permissions); an offline peer keeps ssh's first stderr line and exit code; a scheduled run's watch failure reports its actual error instead of "Herdr disconnected"; OpenCode usage says whether it is not installed, not signed in or failing. Optional pane reads, the dispatch ledger listing and Codex folder trust log their failure reason instead of dropping it.
- Sync: every background sync, periodic pull and session-start pull writes its outcome to `background-sync.log` (ok or failed, the error's first line, and ahead/behind from `git rev-list --left-right --count HEAD...@{u}`), and runtime health keeps `ahead`/`behind` per store. `phren doctor`'s `runtime-auto-save` check and `phren status` now say, for example, "sync failed: merge conflict in phren/tasks.md (ahead 23, behind 140)". A corrupt `pull-poll.json` is logged and moved aside instead of silently resetting.
- Tests: the Hook's fake Herdr now answers in shapes recorded from Herdr 0.9.1 (agent names in the snapshot's `agents` list, `pane.read`, string error codes, schema-checked requests) and draws Codex 0.155.1's recorded `/permissions` screens. `PHREN_IDENTITY_CACHE_MS` and `PHREN_DIALOG_THROTTLE_MS` let tests shorten the 2 s and 3 s windows instead of sleeping through them, and the suite no longer writes into the developer's real `~/.phren/.runtime/debug.log`. A launch's shortest agent start timeout is now 3001 ms, since Herdr 0.9.1 refuses 3000. iOS UI tests run serially, and the store and trailer tours run only with `PHREN_RUN_TOURS=1`.
- Hook: `GET /v1/health/details` reports tool versions, store sync (ahead/behind without fetching, last sync failure), the last scheduled run, each peer's reachability and whether it lists this computer back, approval push and the last canary. `phren status` prints the same data under Health.
- Hook: `phren canary` and `POST /v1/canary` launch and close a Claude conductor in a temporary folder, check schedules parse and the scheduler ticks, read one idle transcript and list live sessions everywhere, saving each step's outcome to `canary.json`. Daily when `PHREN_CANARY_DAILY=1` or `phren canary --daily on`.
- Conductor: new `live_sessions` MCP tool and `phren dispatch sessions` list live agents on this and every enrolled computer, with the target `hand_off` takes. The conductor brief now names the whole store as its scope and lists its tools, so it stops probing the CLI. A conductor labeled "Conductor" is named `conductor` in Herdr, not `conductor-conductor`.
- Hook: a conductor is recognized by the name Herdr keeps in its `agents` list as well as on the pane, so it pins to the top of Agents again and a second conductor is refused.
- Hook: a Claude conductor reads its brief with `--append-system-prompt-file` (Herdr refuses a multi-line argument for zsh); the Claude live preview also skips collapsed tool groups (a `⏺` line followed by `⎿`) and stops at the input box's titled rule.
- Hook: the Claude live preview skips tool-call lines and reads Claude's spinner verb, sent beside transcript frames as `activityVerb` (older phones ignore it).
- Hook: a launch whose label matches a live agent gets its own Herdr name (`docs-review-2`) instead of colliding; a scheduled run waits for the agent to finish starting before it sends the prompt; Herdr's own error text reaches the phone.
- Hook: an agent that Herdr reports as held at a first-run screen (Claude's folder trust, for one) counts as launched, so its pane comes back to the phone to answer instead of failing and stranding the workspace.
- Hook: agent launches take `effort` too (`--effort`, `model_reasoning_effort` or `--variant`), with minimal, xhigh and max accepted; `/v1/models` gives Claude models their `--effort` levels and default from Claude Code's catalogue.
- Hook: `/v1/workspaces/launch` with `role: "conductor"` and no `cwd` or `project` starts the conductor in this computer's phren store.
- Git tree routes share a bounded repository snapshot keyed by HEAD and a status hash, return one directory with descendant file counts, and avoid full diff statistics on folder opens. Status refresh and mutations invalidate the cache; external edits expire after two seconds.
- iOS: a finished chat turn that changed files ends with a "N files changed +A −B" row that opens the turn's combined diff, one card per file, each opening its own full diff. The change set is read from the transcript (edit tool patches and the Hook's `phren_changes` under shell calls), not from git, so another agent editing the same checkout is not counted. No new Hook route.
- Tasks: the prompt hook no longer files or touches tasks from prompts nobody typed. Sub-agent hand-backs (`<agent-message>`), `[SYSTEM NOTIFICATION]` lines, `<task-notification>` and `<system-reminder>` frames are skipped anywhere in the prompt. The Stop hook no longer marks the session's auto-captured task Done after each saved turn, which had closed real work as soon as the next prompt arrived; the task stays open until it is completed explicitly.
- Tasks: text inside `<pasted_content>` wrappers (a paste, a phone message, a message relayed into the pane) and messages relayed from another agent ("From the conductor, a correction: ...", "From tidy-phren: ...") no longer file a task; only what was typed outside a paste counts. A prompt that matches an existing task, including the session's tracked one, moves it to Active but no longer rewrites its Context or GitHub link (a relayed message had replaced an Active task's Context three times).
- Store: every commit Phren makes in the store (session auto-save, sync pulls, `push_changes`, team sync, the web UI's sync, projects added from the phone) ends with the machine's name in brackets, as in `phren: demo(findings) [Desk]`, so `git log` on a synced store shows which computer wrote each change.
- MCP: composite tools (`manage_task`, `revise_finding`, `session`, `phren_admin`) keep array and object arguments intact, and decode the JSON strings a host sends for arguments the composite leaves untyped, so `manage_task` completes every item of `item: ["bid:a", "bid:b"]` and takes `updates: {section: "Queue"}`. A stringified number or boolean is decoded where the target field needs one.
- Hook: `phren bridge install` over SSH on a Mac with no one logged in at the screen loads the LaunchAgent into `user/<uid>` (there is no `gui/<uid>` domain then) and says to run it again after a screen login; with a screen session it still uses `gui/<uid>`. It kickstarts the job after bootstrap, boots out both domains before an update, and when launchd refuses or the Hook does not become ready the error prints the `launchctl bootout`, `bootstrap` and `kickstart -k` lines for that domain.

### Added

- Child worker messages use `POST /v1/subagents/resume`, validated against the live parent and the Hook's own store. Finished Codex and OpenCode workers resume their saved sessions in the original worktree as another round of the same job. Running workers keep durable queued messages, exposed by `GET /v1/subagents/messages`.
- `GET /v1/files/range` reads up to 4 MiB from verified project checkouts, pane repositories or bridge uploads, including git-ignored output. Zero-length reads check existence; total size, content type and version tokens support resumable phone downloads. Traversal and symlink escapes are rejected.

- Code home opens on indexed files with directory counts, languages, index time and reindex. New Hook routes provide tree summaries, paged usage across every symbol and recent symbol changes; search accepts a directory scope and a type family. Symbol fingerprints retain change times across unchanged scans.

- Live reply previews on the transcript socket: Claude pane text and Codex/OpenCode delta text update at most twice a second, stay out of history, and give way to the completed entry.

- `GET /v1/code/outline-summary?project=&paths=` batches symbol totals and leading kinds for files and directories. Code reads and notes accept a registered store selector; file-qualified symbol queries keep a tree dossier on the selected file, and notes retain their explicit session recipient.

- Code dossier notes save symbol-cited findings and optionally hand off to a live session or dispatch a worker through `POST /v1/code/note`.

- Finished fan-out jobs archive after 24 hours when an exit code and terminal
  state are present. The archive keeps 500 folders; missing manifests gain a
  failure record. Run `phren bridge fanouts archive [--dry-run]` manually.
  See `docs/fanout.md`.
- The `code` module provides a per-project SQLite symbol and reference index
  for TypeScript, TSX, JavaScript, Swift, Python, Rust, Go, Ruby and Bash, with
  a line-based fallback for other files. `phren code index|status` maintains
  it; five MCP tools and `search|def|refs|outline|usage` commands query it.
  Six `/v1/code/*` Hook routes expose it to clients. File changes trigger a
  500 ms debounced reindex and HEAD changes trigger a full scan.
  See `docs/code-index.md`.
- Finished fan-out jobs archive themselves. The Hook sweeps the store's
  `.runtime/agent-fanouts` at start and then hourly, moving a folder whose
  manifest status is completed, failed or cancelled and whose `finishedAt`
  (or `exit.txt` mtime when there is none) is more than 24 hours old into
  `.runtime/agent-fanouts-archive/<job id>`. A folder with no manifest goes
  there too once its `exit.txt` is that old, gaining a synthesized manifest
  `{ "status": "failed", "reason": "no manifest" }`. A folder without
  `exit.txt` is still running and is never touched. The archive keeps at most
  500 folders, deleting the oldest beyond that, and one log line records each
  sweep that moved anything. Run the sweep by hand with
  `phren bridge fanouts archive [--dry-run]`. See `docs/fanout.md`.
- The `code` module now serves its symbol index to the phone. Phren Hook adds
  `GET /v1/code/status`, `/v1/code/search`, `/v1/code/outline`,
  `/v1/code/definition`, `/v1/code/references` and `/v1/code/usage`, gated by the
  module like the other routes and advertised as the `code` capability. The Hook
  re-indexes a project after the git module records a file change, debounced 500
  ms, and runs a full re-index when the repository's HEAD moves. The iPhone adds
  a Code cell to the project page, symbol search and a symbol dossier. See
  `docs/code-index.md`.

### Changed

- The graph dossier's Edit and Delete are icon buttons in its header beside
  Close (pencil; trash in the danger tint) instead of text buttons in the
  actions row, and Previous and Next chevrons in the same header walk the
  current ranked list: the project's findings newest date first, then its
  tasks, the order the list mode shows, wrapping at both ends. `←`/`→` on the
  keyboard do the same walk while a node dossier is open. Every target stays
  44px; the buttons are labelled `Edit`, `Delete`, `Previous node` and
  `Next node`.

- Phren Hook's Claude model catalogue is Claude Code's own `/model` menu, kept
  as a maintained table in the Hook: Fable 5.1 (the default), Opus 5, Sonnet 5,
  Haiku 4.5 and Fable 5.1 (1M context), each with the exact display name and id
  the terminal shows, instead of ids scanned from local transcripts plus family
  aliases. Codex and OpenCode keep their live catalogues in the same shape.

### Fixed

- Memory viewer: the camera stays on the node it was sent to when the graph is laid out again. The layout depends on which nodes are shown, so a Focus neighbourhood, a refresh, a filter or a delete moved every node while the camera kept its old pose: after Focus the focused node was left off screen. A selected node is recentred in the free space above the dossier and a revealed node is flown to again, until the user pans, orbits or pinches.
- Memory viewer: a tap selects the node under the finger. force-graph resolved a click to the object it last hovered, which it updates on a throttled render tick and which a touch never moves before it lands, so a tap selected the node under the previous tap, or nothing. The viewer now picks at the tap's own position, and of overlapping dots it takes the one whose centre is closest.
- Project counts mean the same thing on every surface: everything a project
  holds (live findings, team journal findings and the whole archive) and every
  open task, from one shared count (`projectMemoryCounts`). The web UI graph,
  its project list, VS Code's graph (through a new `counts` field on
  `get_project_summary`), the shell's graph and projects dashboard all showed
  only the findings they happened to draw, so most projects read 20. The
  `summary.md` archived count now includes the older halves of split topic
  files (`<topic>.older.md`), which it skipped.
- Claude's narration now reaches the phone. Opus 5.5 writes its short progress
  notes (the lines Claude Code's terminal shows between tool calls) as thinking
  blocks marked as narration, and the Hook dropped every thinking block, so
  those lines were missing from the chat. Narration now passes through as text;
  private reasoning, which Claude Code stores without text and marks as
  thinking, stays redacted.
- Model switches use a verified `/v1/model` route. Codex walks its model and reasoning menus and checks the status line, Claude keeps its alias command, and unsupported OpenCode selection is refused. Working panes reject slash commands before typing them.
- Store sync remembers authentication failures locally, backs off retries from one hour to one day, and reports "needs credentials" with the exact remote in status and doctor. All phren Git commands disable terminal and askpass prompts. `phren doctor --fix` asks before unregistering a non-primary store whose authentication has failed for more than a week; local files are kept.

- The phone's Claude model picker reads Claude Code's own cached `/model`
  catalogue (`~/.claude/cache/model-catalog/*-cc.json`), so a new model such as
  Opus 5.5 appears as soon as the terminal knows it, with the terminal's names,
  order and default, a 1M row for the default, and nothing the installed client
  is too old for. The built-in table is only the fallback when no catalogue is
  cached on that computer.
- Codex terminal menus without shortcut keys use Up or Down from the live highlighted row, verify the target before Enter, and retry movement once. Unreadable selections offer Open terminal; failed verification reports an error without confirming a different option.

- The Hook separates numbered terminal option labels from descriptions, including structured option descriptions. Held Codex MCP approvals keep arguments in details, resolve matching terminal choices and keys, and flag unresolved prompts for terminal access.
- Worker rows include finish timestamps and a failure flag so phone lists can age out failures without changing the Hook's 24-hour archive policy.

- The SSH gateway no longer forwards the client's EOF as a half-close: node's
  HTTP server aborts a half-closed connection whose reply has not started, so a
  large upload whose sender closed its write side right after the body came
  back empty. The gateway now waits for the Hook to close the socket after its
  answer. Covered by a gateway test that uploads 400 KB with and without EOF.
- A Codex prompt drawn in the pane, such as "Would you like to run the
  following command?", reaches the phone as a choice card again: the Hook reads
  Codex's own numbered rows (including the `>` cursor marker), keeps the key in
  trailing parentheses (`y`, `p`, `n`, `esc`, a digit) as the option's key and
  the row number otherwise, and joins every non-empty line above the first row
  (the `$ command` line included) as the title. Answering sends that key through
  `/v1/keys` and clears the card, which also clears when the pane leaves waiting.
  The status frame flags `passwordPrompt` only when the pane's last non-empty
  line is a password read (`Password:` or `[sudo] password for`), so the phone
  stops offering its secret sheet for a prompt that never asked for one.
- A store pull's union merge of `tasks.md` recognized the stable ID only in the
  short `<!-- bid:HASH -->` comment, so real lines carrying `rank:`, `created:`
  and the rest were keyed by their whole bullet: the same task came back twice
  when the two sides differed, and the `GitHub:` continuation line was dropped
  from the merged file. The merge now reads the full metadata comment for the
  stable ID and preserves every indented continuation line, so a task keeps its
  identity, its context and its issue link across a pull.
- A blocked fan-out worker's `blocked:` reason now reaches the phone in the
  `/v1/subagents` projection, so a refused permission draws as failed with the
  type and pattern rather than as a completed worker.
- The optional `@phren/code` loader now works from the Hook bundle, which runs
  with no node_modules: it resolves `PHREN_CODE_PACKAGE`, the bridge's own
  node_modules, `<store>/.runtime/packages/node_modules/@phren/code`, a plain
  import, then `npm root -g` searched with the mise and Homebrew shims, and
  reports the path that worked in `/v1/health` as `codePackage`. `phren modules
  enable code` links a workspace checkout at `packages/code` or installs into
  the store's `.runtime/packages`, so enabling no longer depends on a global
  install a service-manager PATH can hide.
- The phone reaches a loaded computer in milliseconds: the SSH forced command
  is a small POSIX shell gateway that forwards the phone's byte pipe straight to
  the Hook socket through `socat` or `nc -U` when the installer finds one, and
  only falls back to the node gateway otherwise. The installer records and
  prints the choice in `installed.json`. The launchd plist and systemd unit now
  run the Hook at `Nice -5` so the daemon wins the CPU against its workers.
  `GET /v1/health` reports the 1-minute load average and CPU count (`load`) and
  the node gateway's own startup cost (`gatewayMs`), and the iPhone shows such a
  computer as "Slow to answer" instead of unreachable, keeping the last
  snapshot visible.
- Codex 0.155 code-mode tool calls (one generic JS source that invokes
  `tools.apply_patch`, `tools.shell` or `tools.read`) no longer draw as an opaque
  Tools pill with `+0 -0`. The Hook resolves each invocation into an ordinary
  `apply_patch`, `shell` or `read` call, unescaping the JS string and keeping the
  original source under `input.source`; several calls in one source emit several
  in order, and the result stays with the first.
- Claude Code's AskUserQuestion that falls back to the terminal is now asked on
  the phone as its own question card instead of raw JSON: the Hook remembers the
  normalized questions and answers each one with the option's digit, advancing
  with Tab and submitting the last with Enter. The transcript's AskUserQuestion
  tool row is no longer drawn beside the card.
- Codex 0.155's own subagents (a Codex thread spawning Codex threads) are back in
  the agent tree, the worker counts and hand-off targets: the thread-store
  materializer now carries the subagent activity rows and each child's parent link.
- A `.config/modules.yaml` key for a module this Hook build does not know (a
  newer CLI enabled it) no longer makes `phren-hook ssh` and `serve` exit with
  `Unknown module`, which showed every phone Offline on every computer. The
  unknown key is ignored with one warning line on stderr naming the key and the
  Hook version, and every known module keeps its value. `phren modules enable
  <name>` now also warns, without refusing, when the installed Hook recorded in
  `<bridge>/installed.json` is older than the module's version in the manifest.

- The chat /model picker no longer flashes a built-in list (or another harness's)
  before the computer answers: it holds a "Loading models from <computer>" row
  until `/v1/models` replies, then shows that catalogue with the models this
  phone used for the harness recently first (a remembered id the catalogue
  dropped still leads as its own row) and the default marked with its chip.
  The row checked is the session's exact model id, so the 1M context variant
  is never mistaken for the plain one. The per-harness built-in list appears
  only when the route fails or answers empty, each row marked "built-in"
  beside its default chip.
- An opencode permission ask reaches the phone as a push. The Hook watches the
  approvals directory, maps a new request to its pane through the recorded
  session binding (or Herdr's opencode session id), sends the same kind of
  binding-backed alert a held Claude request sends, and writes the plugin's
  answer file when the phone approves or denies it. The alert carries the ask's
  title and message, so an external_directory ask reads
  `external_directory: <pattern>`.
- A fan-out worker whose permission the plugin refused no longer looks
  finished. The plugin writes `blocked.json` when it denies under
  `PHREN_FANOUT_JOB`, and the Hook reports the child as failed with the reason
  `blocked: <type> <pattern>` even when `exit.txt` says 0, carries the reason on
  the child row, and pushes a notification naming the blocked worker.
- The phone's agent tree lists the newest fan-out workers first, so a computer with more
  than 128 finished jobs on disk no longer hides the ones running now.
- A Codex approval or terminal dialog whose command and options the Hook could
  read is published to the phone as a structured question instead of a bare
  approval, so the chat can ask it with its real choices and answer by the
  option's own key (`y`, `p`, `Esc`); the `p` answer is accepted by `/v1/keys`.
- A dispatch whose remote agent had not written its session yet when the launch
  returned reported an uncertain delivery without sending the brief; the dispatch now
  waits up to fifteen seconds for the pane's session before sending.
- Launching an agent from the phone or a dispatch with a label Herdr cannot use as an
  agent name (spaces, capitals, more than 32 characters) failed with "Herdr reported an
  error"; the Hook now derives a valid agent name from the label.
- Git run by phren never prompts for credentials. A store with an HTTPS remote and
  no credential helper used to make the session-start sync ask for a GitHub username
  in the agent's pane, so Codex and OpenCode never reached their first prompt on that
  computer and every launch from the phone or a dispatch reported a failure.
- Account usage no longer breaks a phone that predates OpenCode Go: the phone names the
  sources it understands and an older one keeps getting the original four.
- A Claude subagent the orchestrator stopped leaves the phone's running count; its
  "killed" notification now counts as finished like a completed one.
- A store that was never set up stays that way: the modules migration no longer creates
  `.config` on it, so `phren add` still says to run `phren init`, and module gating
  falls back to the unscoped view while `phren init` is creating the profiles.
- Store sync now merges divergent commits with union handling for findings and
  tasks, aborts unresolved merges cleanly, and leaves existing Git operations
  untouched. Module migration backups now stay under `.runtime/`.
- The Hook's OpenCode plugin updates with the Hook. The plugin now rides inside the
  Hook bundle, carries an "Installed by Phren Hook" first line, and an installed copy
  with that line is replaced on update while a copy you wrote yourself is left alone.
- OpenCode fan-out workers no longer stall on permission prompts. A headless worker's
  edits, commands and fetches in its own worktree are granted by the Hook's OpenCode
  plugin and anything else is refused at once instead of timing out after 50 seconds.
- The Claude model list the phone shows matches Claude Code's own /model menu:
  exact models, default first, an alias only for a family with no exact id.
- The menu window the Hook opens after a bare slash command stays open through
  Enter, so a choice that opens a second confirmation (Codex full access) can
  still be answered from the phone; Escape closes it.
- The periodic store pull commits uncommitted writes (a task from `add_task`,
  a new finding) before it fetches or merges, so a managed sync can no longer
  discard or block on a write that arrived moments earlier; a divergent remote
  is merged instead of deferred, and conflicting `tasks.md` and `FINDINGS.md`
  keep both sides' bullets. Each pull records what it did in
  `background-sync.log`.
- `phren code index` no longer fails with "repository path does not exist" on a
  computer whose checkout sits at a different path than the store records. The
  indexer, the Hook's re-indexer and the CLI resolve the repository the way the
  Hook locates a project's checkout: this machine's registered path first, then
  the store's sourcePath, with `--repo` still overriding, and the index records
  the checkout it used in `repo_root` when it differs.

### Added

- Conductor sessions can be launched from the phone with a chosen Claude,
  Codex or OpenCode harness and effort, are marked in workspace overviews, and
  are limited to one running conductor per store. The new `hand_off` MCP tool,
  `phren_admin` action and `phren hand-off` command send work to an existing
  local or enrolled-computer session.
- Code findings can carry `symbol:` citations. An unambiguous symbol name
  attaches automatically; explicit unresolved citations remain marked for
  review. Definitions list citing findings and memory tools return citations.
- Schedule notifications: a schedule's optional `notify` list (`start`, `finish`,
  `failure`; finish and failure when absent) makes the Hook push each run's
  start, finish or failure to registered phones through the approvals' APNs
  configuration, one collapse id per run and notification kind. A run records `notified` and, when
  nothing was sent, `notifyReason`; a missing push configuration is logged and
  never interrupts the scheduled agent.
- Modules: phren's features are switchable per store and profile. Memory and
  tasks stay on; conductor, schedules and the rest can be turned off, the MCP
  and CLI surfaces shrink to match, the Hook reports its capabilities so the
  phone hides what a computer does not run, and `phren modules list` shows
  what is on and why. Existing installs migrate once.
- Internal conductor adapters cover headless workers, question relay and a
  durable report outbox. They are not connected to dispatch placement yet;
  see `docs/conductor.md` for the current integration boundary.
- The workspace overview reports each pane's running fan-out workers and
  their providers, so the phone can count them.
- Phren Hook records OpenCode Go spend per model over 5 hours, 7 days and
  30 days, with limits when the plan reports them.
- Conductor dispatch receipts can retain a validated local conversation parent
  and durable remote computer identity, while `/v1/subagents` projects remote
  leads and their bounded local fan-out trees without exporting checkout paths.
- Computer enrollment for Phren Hook with reusable private ed25519 keys and
  restricted public-key acceptance, pinned peers in `hooks.yaml`, and remote
  placement through `/v1/dispatch`, `phren dispatch` and the `dispatch` MCP
  tool. Placement resolves projects on the receiving computer and keeps
  uncertain deliveries in `phren dispatch status` without retrying.
- Scheduled prompts: project `schedules.yaml` files, local-time interval,
  daily, weekly, once and cron evaluation, Herdr or headless execution, Hook
  list/run/history routes, and `phren schedule` management commands.
- Phren Hook reports a Codex thread whose history stopped persisting.
- Phren Hook accepts answer keys for a prompt it remembered (a permission
  request it could not hold) even while Herdr still reads the pane as working;
  the phone no longer gets 'This agent is not waiting for an answer'.
- Phren Hook serves git status, log, branches, pull requests, a working tree
  listing and stage, unstage and discard for the phone's Changes screen,
  bound to the pane's repository.
- Phren Hook reports each agent pane's model in the workspace overview and
  keeps temp paths and shell variable prefixes out of the lock screen step.
- OpenCode worker transcripts keep MCP tool inputs and show changed-file
  diffs under edit, write and patch calls.
- The Hook model catalogue lists OpenCode Go models first and marks the
  configured default for OpenCode sessions.
- Phren Hook reports a compacting Claude Code conversation to the phone and
  exports compaction as a marker row instead of the full summary.
- Phren Hook follows a spawned agent's transcript live: `WS /v1/transcripts`
  and `GET /v1/transcripts/history` take `child=<id>` from `/v1/subagents`,
  bound to the parent conversation. Child rows are served as that
  conversation's own turns, so a completed Claude Code subagent's transcript
  no longer arrives as sidechain rows the phone hides; a launch whose file
  has not been written yet is rechecked instead of cached as missing.
- Direct APNs delivery for agent permission requests while the iPhone app is
  suspended. Phones register over the authenticated SSH gateway; notification
  actions use one-time expiring bindings and never expose commands or provider
  action identities to APNs.
- opencode joins Codex, Claude Code, and Copilot as a supported agent. Phren
  Hook can launch it, and `phren bridge install` writes an opencode plugin that
  mirrors sessions into the store's `.runtime/sessions` so the iOS app can read
  them. Identity needs `herdr integration install opencode` on the computer.
- Codex CLI fan-outs now appear as child agents beside OpenCode ones: a
  `provider: "codex"` manifest with a `codex exec --json` event log is read as
  a child transcript.
- `/v1/diff` takes `child=<id>` from `/v1/subagents` to return that spawned
  agent's whole repository diff: its own worktree for a fan-out, the parent's
  checkout otherwise.

### Changed

- The phone Hook bundle carries only what the Hook runs: `phren init`, the agent hooks
  installer, governance policy, the doctor and the FTS indexer left it (86 source files
  and the glob package), 1.5 MB down to 1.25 MB. One definition each for the git, path,
  atomic-write and task-text helpers that had two or three copies.
- Codex fan-out child transcripts export the shell command, a bounded output
  tail, and the changed paths, and `/v1/subagents` reports a fan-out's model
  when its manifest names one.
- Fan-out children returned by `/v1/subagents` report their worktree folder
  name and attached branch without exposing the filesystem path.
- `phren config proactivity <level> --scope findings|tasks` sets the
  findings-only or task-only auto-capture level; `proactivity.findings` and
  `proactivity.tasks` now appear in `phren config --help` and the command
  registry. `set_config` domain `proactivity` already took `scope`.
- Tasks the prompt hook picks up on its own go to Queue, not Active, with a
  `Queued task` notice. A prompt that asks to be tracked ("add this to
  task"), or one matching a task already in Active, still goes to Active.
- iOS CI runs only by manual dispatch; the full native UI suite requires an
  additional opt-in. Bound job/test runtime, cancel superseded runs, and retain
  native UI artifacts for three days. Regular CI jobs have 10-minute limits.

### Fixed

- Incremental code indexing retains references from unchanged callers when
  definitions move, become ambiguous or disappear. Prepared inserts run in
  one transaction; concurrent writers cannot overwrite another index.
  Qualified lookups reject other containers and `$` identifiers are searchable.
- Hook approval and fan-out notification sweeps no longer overlap. Approval
  records are bounded and validated; simultaneous grant writes are serialized
  and stale grant revocations fail instead of deleting another row.
- Concurrent Codex history reads share one materialization. Scheduled-run
  completion errors and closed child input streams are handled, long run IDs
  preserve notification-kind collapse keys, and `bridge doctor` stops after
  printing its result.
- Claude Code's own terminal dialogs no longer show up on the phone as a bare
  "Waiting for your answer" key strip. When a claude or opencode pane waits
  with no held approval, no model question, and no remembered prompt, the Hook
  reads the pane's last lines (at most once per three seconds per pane, ANSI
  stripped) and publishes a numbered dialog as `terminalPrompt.choice`: the
  question above the first `1.` row as the title, each `> 1. Yes` style row as
  an option keyed by its digit with its text cut at the first ` · `, plus
  `Cancel`/`Escape` when a line offers "Esc to cancel". The choice clears when
  the pane leaves waiting or the dialog lines vanish, and answering a dialog
  digit from the phone now sends Enter after it so the selection submits.
- Fan-out permission refusals from the plugin (`blocked.json`) or OpenCode
  itself (`stderr.log`) retain a blocked failure reason even with exit code 0.
  The Hook pushes the reason and inspects only the final 16 KiB of stderr.
- Choosing Full Access under Codex's `/permissions` no longer leaves the
  terminal sitting on "Enable full access?". The Hook's menu walk reads the
  pane's terminal lines for that second confirmation, answers it with `1` then
  Enter, and only then reports the menu closed; if the confirmation never
  appears within three seconds the step is reported as still waiting with the
  visible prompt as the phone's terminal choice card.
- Claude's account usage numbers each name one source. The Hook now reports
  which Claude feed produced the account (`origin`: the status-line
  `rate_limits` payload or the OAuth usage endpoint), and a per-model weekly
  window such as `seven_day_fable` keeps its own reset time and its own `asOf`
  from Claude Code's usage snapshot. That window is its own allowance with its
  own denominator, so it can show a higher percentage than `seven_day` without
  contradicting the all-models window. `/v1/usage` documents the source of
  every number; see `docs/api-reference.md`.
- A transcript resume whose cursor sits past a replaced (shortened) file is a
  full snapshot flagged `reset: true` instead of an empty delta that left the
  phone on the old conversation; an in-range resume is a delta and reports
  `reset: false`, so only a real replacement is ever treated as one. The phone
  merges reconnect backlogs by line and keeps the newest rows, and replaces the
  conversation only on that explicit reset.
- A Codex 0.155 queued follow-up question (the terminal's "Queued follow-up
  inputs / 1 question / alt+up to answer") reaches the phone as a real question
  card instead of a bare waiting line and key strip. The Hook reads the pending
  `question` / `requestUserInput` thread item's text and options from
  `thread_history_1.sqlite`, publishes them as the same choice shape a terminal
  dialog uses, and answering sends alt+up (to open Codex's queue) followed by
  the option's number key through `/v1/keys`. The materializer also shows the
  asking sentence in the transcript. When no question text can be read, the
  key row remains the fallback.
- A `.config/modules.yaml` key for a module this Hook build does not know (a
  newer CLI enabled it) no longer makes `phren-hook ssh` and `serve` exit with
  `Unknown module`, which showed every phone Offline on every computer. The
  unknown key is ignored with one warning line on stderr naming the key and the
  Hook version, and every known module keeps its value. `phren modules enable
  <name>` now also warns, without refusing, when the installed Hook recorded in
  `<bridge>/installed.json` is older than the module's version in the manifest.
- A scheduled run no longer dies on an agent's own startup prompt with nothing recorded. Headless launches pass the prompt-skipping flags each harness has: Claude runs from the project directory with `--settings` pre-answers for project MCP servers (Claude has no settings key for the external CLAUDE.md import dialog; headless `-p` drops those imports instead of blocking), Codex runs with `--skip-git-repo-check` and a quoted trusted-project entry written to its config (dotted project paths included), and OpenCode needs none. When a Herdr run's first 90 seconds (open for classification until 95) show no transcript activity, where a transcript first seen after 30 seconds counts as activity, and the pane is `blocked` or `waiting` on input, the Hook reads the pane's last rows at most three times, records the run as `blocked` with the visible prompt text, and pushes a `scheduleBlocked` notification carrying `Blocked at startup: <prompt>`. Each schedule notification has its own APNs collapse id and a delivered blocked alert suppresses the later finished/failed alert, so the blocked alert is not replaced. The phone decodes the `blocked` state and `blockedStartupPrompt`, opens the session as waiting rather than idle, and shows blocked runs on the schedules list and history. Run history rows and `/v1/schedules/history` carry the state and text.
- Finding and task labels no longer draw over project group labels on the
  Memory map (phone, web UI, VS Code) at the default zoom. The shared 3D
  renderer resolves label rectangles every frame: group labels always win,
  leaves rank by focus then stickiness then node degree (including
  `refCount`) then recency, hysteresis stops labels from flickering as the
  camera moves, and the per-frame draw cap (groups included, floor 40)
  scales with viewport area. See `docs/graph-viewer.md`.
- An opencode permission ask reaches the phone as a push. The Hook watches the
  approvals directory, maps a new request to its pane through the recorded
  session binding (or Herdr's opencode session id), sends the same kind of
  binding-backed alert a held Claude request sends, and writes the plugin's
  answer file when the phone approves or denies it. The alert carries the ask's
  title and message, so an external_directory ask reads
  `external_directory: <pattern>`.
- The phone's agent tree lists the newest fan-out workers first, so a computer with more
  than 128 finished jobs on disk no longer hides the ones running now.
- A Codex approval or terminal dialog whose command and options the Hook could
  read is published to the phone as a structured question instead of a bare
  approval, so the chat can ask it with its real choices and answer by the
  option's own key (`y`, `p`, `Esc`); the `p` answer is accepted by `/v1/keys`.
- A dispatch whose remote agent had not written its session yet when the launch
  returned reported an uncertain delivery without sending the brief; the dispatch now
  waits up to fifteen seconds for the pane's session before sending.
- Launching an agent from the phone or a dispatch with a label Herdr cannot use as an
  agent name (spaces, capitals, more than 32 characters) failed with "Herdr reported an
  error"; the Hook now derives a valid agent name from the label.
- Git run by phren never prompts for credentials. A store with an HTTPS remote and
  no credential helper used to make the session-start sync ask for a GitHub username
  in the agent's pane, so Codex and OpenCode never reached their first prompt on that
  computer and every launch from the phone or a dispatch reported a failure.
- `/v1/usage` filters sources to those a client understands, preserving the
  original four sources for clients that do not send a source list.
- A Claude subagent the orchestrator stopped leaves the phone's running count; its
  "killed" notification now counts as finished like a completed one.
- A store that was never set up stays that way: the modules migration no longer creates
  `.config` on it, so `phren add` still says to run `phren init`, and module gating
  falls back to the unscoped view while `phren init` is creating the profiles.
- Store sync now merges divergent commits with union handling for findings and
  tasks, aborts unresolved merges cleanly, and leaves existing Git operations
  untouched. Module migration backups now stay under `.runtime/`.
- The Hook's OpenCode plugin updates with the Hook. The plugin now rides inside the
  Hook bundle, carries an "Installed by Phren Hook" first line, and an installed copy
  with that line is replaced on update while a copy you wrote yourself is left alone.
- OpenCode fan-out workers no longer stall on permission prompts. A headless worker's
  edits, commands and fetches in its own worktree are granted by the Hook's OpenCode
  plugin and anything else is refused at once instead of timing out after 50 seconds.
- The Claude model list the phone shows matches Claude Code's own /model menu:
  exact models, default first, an alias only for a family with no exact id.
- The periodic store pull commits uncommitted writes (a task from `add_task`,
  a new finding) before it fetches or merges, so a managed sync can no longer
  discard or block on a write that arrived moments earlier; a divergent remote
  is merged instead of deferred, and conflicting `tasks.md` and `FINDINGS.md`
  keep both sides' bullets. Each pull records what it did in
  `background-sync.log`.
- `phren code index` no longer fails with "repository path does not exist" on a
  computer whose checkout sits at a different path than the store records. The
  indexer, the Hook's re-indexer and the CLI resolve the repository the way the
  Hook locates a project's checkout: this machine's registered path first, then
  the store's sourcePath, with `--repo` still overriding, and the index records
  the checkout it used in `repo_root` when it differs.
- Composite MCP tools (`manage_task`, `revise_finding`, `session`,
  `phren_admin`) accept a nested object argument that the host passed through
  as a JSON string. Claude Code did this for `manage_task action=update`
  (`updates`) and `phren_admin action=set_config` (`settings`), which then
  failed with "expected object, received string". The decode also unwraps a
  string wrapped twice, and a decoded value that misses its own schema now
  fails at the inner field (for example `updates.priority: invalid option`)
  instead of the misleading object-type error.
- The prompt hook no longer files conversation as tasks: replies ("Yep
  /herdr the phren agent is there"), questions, and frames from another
  agent or the harness (`<cross-session-message>`, delivery notices,
  `<task-notification>`, `<system-reminder>`) are skipped, and the
  `<pasted_content>` wrapper Claude Code puts around pasted or phone input is
  read through instead of landing verbatim in the task.

## [0.2.15] - 2026-09-24

Released from `release/0.2.15`: 0.2.14 plus this fix only.

### Fixed

- `phren init`: the setup walkthrough works with Inquirer 13 and later. It asked for the `list` prompt type, which Inquirer 13 removed (now `select`), so `phren init` on a fresh install failed at its first choice with `Prompt type "list" is not registered`.

## [0.2.14] - 2026-09-10

### Added

- Compact iPhone task controls: status menu, optional search, creation-age and
  priority filters, project/store filters, and saved date/priority/task-order sorting.
- Direct Start/Backlog/Done task actions and bulk selection across stores. Tasks
  remembers the last workload view and begins on Backlog for first use.
- A single compact Herdr terminal header combines back, computer/status, and
  reconnect, removing the separate title and computer strip.
- Photos, Camera, and Files in the Herdr Ctrl-hold Uploads panel. Attachments
  open as a draft in the currently focused agent, verified through Phren Hook;
  older Hooks offer an explicit session picker. Nothing sends automatically.
- Creation dates in task rows and details. Older tasks without a recorded date
  are labeled Date unknown and sort after dated tasks.

### Fixed

- Conversation opening shows a centered loading circle above the composer.
- Single and bulk task creation now record timestamps by default. iPhone tasks
  preserve their original creation time through offline retries and sync conflicts.
- iPhone chat gives each tool call its own expandable row, pairs parallel
  results by provider call ID, and limits output to a six-line preview with
  a separate full-output viewer. Tool patches start with eight lines.
- Upgrade js-yaml 4 to 4.3.2 in the VS Code packaging dependency chain.
  The full workspace dependency audit now reports zero vulnerabilities.

## [0.2.13] - 2026-09-10

### Added

- Agents and terminals work without a GitHub sign-in. New users start on
  Agents; GitHub setup and account recovery are scoped to project memory.
- iPhone appearance settings with Charcoal, Amethyst, Graphite, and Slate
  presets and named custom themes. Edit background, text, panel, accent, and
  link colors with swatches or hex values; preview, save, duplicate, and delete
  themes. The default Charcoal palette uses white text and dark neutral panels.
- Agent switching beside the chat Terminal control, including conversations
  on other computers and agents within the current tab, with separate drafts.

### Changed

- Smaller chat tool boxes and a smaller combined Send/Stop control. An empty
  composer shows Stop during a running turn; a new draft brings Send back.
- Phren purple actions on the default charcoal theme. Tool details unwrap
  known result envelopes; patches share a compact, numbered diff renderer with
  repository changes, with semantic addition/deletion colors and folding.
- Token details distinguish cached and uncached input and identify their scope
  as the latest reported model response, with included reasoning output.

### Fixed

- Removed accumulated space below the last chat message and blank transcript
  lines around tool activity. Keyboard dismissal and upward history loading
  retain the compact conversation layout.
- Sparse transcript indexing, direct older-history reads, and queued requests
  during polling make long conversations faster to open and page backward.
- Completion/abort compatibility and current activity precedence prevent old
  working events from keeping Stop visible after an agent finishes.
- Ordered background draft writes avoid UI-thread file work; theme decoding
  preserves unreadable original data for recovery.
- Web preview relays require a fresh per-preview credential and restrict
  forwarding to the selected service. Assets, uploads, and WebSockets retain
  their shared origin.
- Upgrade transitive Hono to 4.13.5; production dependency audit is clean.

## [0.2.12] - 2026-09-10

### Fixed

- Phren Hook image uploads now include the success flag expected by the iPhone
  app. New app builds also accept the original protocol-v1 path response, so
  images work with computers still running 0.2.11.

### Changed

- Removed the status/token row above the iPhone chat composer. Activity stays
  in the existing header; token details and reconnect live in its options menu.

## [0.2.11] - 2026-09-10

### Added

- **Phren Hook**: an independent computer helper for the iPhone app. Install,
  update, diagnose, roll back, and uninstall with `phren bridge`. It runs as a
  user service on macOS/Linux and serves a private socket through pinned SSH.
- Native Herdr terminals now use SSH PTYs with receive backpressure. Chat,
  images, history, real token counters, diffs, and local web-server discovery
  use Phren's versioned protocol. Codex, Claude Code, and Copilot share exact
  computer/server/workspace/tab/pane/conversation targeting.
- Agent lifecycle callbacks and explicit Codex/Claude approval responses;
  a bounded local activity journal records project status changes.

### Changed

- Chat loads earlier messages automatically as you scroll upward, retaining the current reading position.
- Removed external terminal app actions and the external-chat preference. Project
  actions open Phren chat or its native Herdr terminal.
- The installer preserves existing device keys, project mappings, and drafts.
  Recognized Phren SSH keys are migrated with a backup; other keys and other
  applications' hooks remain intact.


## [0.2.10] - 2026-09-06

### Security

- `qs` is pinned to **>= 6.16.0**, closing two advisories. The previous floor of
  `>= 6.15.2` resolved to 6.15.3 — still inside the vulnerable range, which is why
  the alerts persisted behind an override that looked like it covered them.
- Transitive dependency pins moved to `pnpm-workspace.yaml`. They had been sitting in
  `package.json`'s `pnpm.overrides`, which pnpm 10 no longer reads, beside an
  npm-style top-level `overrides` block that pnpm never read at all. The pins applied
  only because they were already resolved into the lockfile; the next resolve would
  have silently dropped every one.

### Added

- **phren for iOS can edit skills and browse the memory graph.** Skills sync and edit
  in both shapes the CLI recognises (`<scope>/skills/<name>.md` and
  `<scope>/skills/<name>/SKILL.md`), under `global/` as well as per project. The graph
  runs the same renderer as the web memory UI and the VS Code webview, with the
  payload built on-device since the app is serverless; edits made in it become
  ordinary pending ops.

### Fixed

- The browser e2e suite no longer rots by wall clock. Its fixtures dated findings to
  fixed days, so once those aged past the retention TTL the trust filter stripped the
  bullet bodies and two specs began failing on a calendar date rather than a code
  change. Also fixed two races against deferred renderer work and two assertions that
  turned on fixture arithmetic instead of behaviour.


## [0.2.9] - 2026-09-05

### Added

- A **release workflow for the VS Code extension** (`Release VS Code
  extension`), matching the CLI's: dispatch with the version you expect, it
  verifies `packages/vscode/package.json` and `packages/vscode/CHANGELOG.md`,
  builds, lints and tests the workspace, packages the `.vsix`, attaches it to
  the run, publishes to the Marketplace, and tags `vscode-vX.Y.Z`. Publishing
  needs a `VSCE_PAT` repository secret; without it the run fails after
  attaching the `.vsix`, so a missing token costs a manual upload rather than
  a rebuild.
- A test that **fails when the CLI stops registering a tool the VS Code
  extension calls**. The extension names 45 tools as strings from a package
  with no dependency on this one; 0.2.0's core profile hid them and every
  sidebar action broke, which nothing caught. The failure now names the tool
  and the file that calls it.


## [0.2.8] - 2026-09-05

### Added

- **Summaries written by the agent you already have.** Two admin tools,
  `get_topic_summaries` and `set_topic_summary`, hand the agent a topic
  archive's newest bullets and store the paragraph it writes back as the
  topic's `## Now` block, refreshing the project's `What phren knows`. The
  same identifier check applies: a paragraph naming anything the bullets do
  not is refused with the names. The `/phren-summarize` skill walks a project
  or the whole profile with them. No API key, no local model: the model
  running the session does the writing. `phren maintain summarize --llm`
  remains for machines with a local model.


## [0.2.7] - 2026-09-05

### Fixed

- **A model's summary paragraph is kept only if it invents nothing.** Every
  identifier the paragraph names must appear in the findings it summarises;
  a local 8B model described a TypeScript project as "built on argparse", so
  any paragraph naming things the findings do not is dropped for the
  structural one. The prompt also now forbids naming languages, libraries or
  components the findings do not name.
- **Hand-written documents under `reference/topics/` get no `## Now` block.**
  The summarizer stamped every markdown file there, including reference docs
  with no archived bullets, with "Nothing archived under this topic yet"; those
  are skipped now, and a block left on one before is removed.


## [0.2.6] - 2026-09-05

### Fixed

- `phren maintain summarize --llm` loads the store's `.env` before asking the
  model, so `PHREN_LLM_ENDPOINT` and `PHREN_LLM_MODEL` set there are honoured
  from the CLI, not only from hook paths that had already touched a feature
  flag. Without it, `--llm` silently produced the structural text.


## [0.2.5] - 2026-09-05

### Fixed

- **Summaries from a local model no longer time out.** Every LLM call shared a
  ten-second budget sized for YES/NO dedup checks against a hosted model; a
  paragraph from an 8B model on a laptop CPU takes longer, so `--llm`
  summaries silently fell back to the structural text. Callers with real
  output to wait for now pass their own budget (summaries wait up to two
  minutes), and `PHREN_LLM_TIMEOUT_MS` raises the floor for everything.


## [0.2.4] - 2026-09-05

### Added

- **The graph shows what phren knows about a project.** Select a project and
  the pane lists, under its counts, the first lines of its `What phren knows`
  block; `space` opens the whole block in the bubble. The Omarchy panel shows
  the same first line under each project. Both read the block that
  `phren maintain summarize` writes; a project without one shows nothing extra.


## [0.2.3] - 2026-09-05

### Fixed

- Topic summaries decide "unchanged, leave it" from a fingerprint of the file's
  bullets carried in the block marker, not from the file's mtime against the
  clock, which re-summarised on some machines and skipped on others.
- **VS Code extension 0.6.3**: the extension calls MCP tools by their full
  names, which the server's default `core` profile (0.2.0) no longer exposes,
  so every action from the sidebar failed against a 0.2.x phren. The extension
  now starts its server with `PHREN_MCP_PROFILE=full`. Needs a Marketplace
  publish (`pnpm --filter @phren/vscode publish:extension`).


## [0.2.2] - 2026-09-05

### Fixed

- **A project whose recorded source path differs from the real directory only
  in case is found again.** A `sourcePath` written on macOS
  (`/home/me/projects/x`) and synced to Linux (`/home/me/Projects/x`) made the
  project invisible to the prompt hook on that machine, with nothing to say
  why: no project context, no summary, no project-scoped findings. Detection
  now falls back to a case-insensitive match after the exact one.
- Topic summaries pluralise tags like a person would: "2 architecture notes",
  not "2 architectures"; "1 code-quality note", not "1 code-qualitys".


## [0.2.1] - 2026-09-05

### Added

- **The archive has a shape.** `phren maintain summarize [project] [--llm]
  [--force]` writes a `## Now` block at the top of every
  `reference/topics/<topic>.md` — how many findings, which tags, what keeps
  being mentioned, the newest headlines; a prose paragraph when a model is
  configured and `--llm` is passed — and a `What phren knows` block at the end
  of `summary.md`. The prompt hook injects that block once per session for the
  project at hand, before any individual bullets, so an agent gets what a
  project's archive amounts to rather than bullet 312. Blocks sit between
  markers and are replaced, never accumulated; the bullets themselves are not
  touched. A topic file past 400 bullets is split, oldest sections first, into
  `<topic>.older.md`, still indexed. Background maintenance refreshes the
  structural summaries for files that changed.
- **`phren status` shows the store's weight** — words in findings, the archive,
  tasks and skills, and the global AGENTS.md — and **`phren doctor` has a
  `context-cost` check** that warns when the global AGENTS.md passes 600 words,
  the MCP profile is `full`, or the median hook injection passes 1,500 tokens.
  None of the tidying stays done unless it is visible.

### Changed

- **Tasks are a backlog, not memory.** The prompt hook injects task items only
  when the prompt is about building or asks about the work (`backlog`, `what's
  left`, `priorities`, …). A to-do list in a debugging question was costing
  findings their budget. Background maintenance also moves done items past
  thirty into `.config/task-archive/<project>.md`, so `tasks.md` holds open
  work.


## [0.2.0] - 2026-09-05

### Changed

- **The MCP server has two tool profiles, and `core` is the default.** The
  server used to hand every client 59 tools — about 53k characters of schema,
  roughly 13k tokens, before a session said a word, and 59 similar verbs to
  pick the wrong one from. `core` exposes ten: `search_knowledge`,
  `get_memory_detail`, `get_project_summary`, `add_finding`, `revise_finding`,
  `get_tasks`, `add_task`, `manage_task`, `session`, and `phren_admin`, which
  reaches everything else by name (`phren_admin(action: "list_actions")` lists
  them with parameters). About 17k characters. `full` keeps every tool under
  its own name, plus the composites. Switch with `phren config mcp-profile
  core|full` or `PHREN_MCP_PROFILE`, then restart the client.

  Migration for anything scripted against the old names:

  | Old tool | Now |
  |----------|-----|
  | `add_note` | `add_finding(kind: "note", …)` |
  | `supersede_finding`, `retract_finding`, `edit_finding`, `remove_finding`, `link_findings`, `resolve_contradiction`, `pin_memory`, `memory_feedback` | `revise_finding(action: supersede \| retract \| edit \| remove \| link \| resolve_contradiction \| pin \| feedback, …)` |
  | `complete_task`, `update_task`, `remove_task`, `pin_task`, `tidy_done_tasks` | `manage_task(action: complete \| update \| remove \| pin \| tidy, …)` |
  | `session_start`, `session_end`, `session_context`, `session_history` | `session(action: start \| end \| context \| history, …)` |
  | every other tool | `phren_admin(action: "<old name>", …)`, or `phren config mcp-profile full` |

  A composite validates against the target tool's own schema and returns the
  parameter list on a miss, so the old parameters are unchanged.

- **Skills are no longer indexed as memory.** The default index policy excludes
  `**/skills/**` and `.claude/skills/**`. Skills are instructions you invoke by
  name; indexed, they were crowding findings out of the prompt's context budget
  (nine of twelve injections in one session were skill files). They stay
  reachable through `list_skills` and the global AGENTS.md. Existing stores
  keep their own `index-policy.json`; `phren config index` shows it.
- **Claude's own memory directory is indexed only when asked.**
  `PHREN_FEATURE_NATIVE_MEMORY=1` turns it back on; by default phren indexes
  phren.
- **The shipped `global/AGENTS.md` is written to the agent, not to a new
  user.** Under 400 words: how to recall, what to save and what not to, tasks,
  sessions, where things are. The template comments that every session was
  reading are gone.
- **`/phren-sync` and `/phren-profiles` are thin wrappers around the CLI**
  (`phren profile switch`, `phren init`, `phren add`, `phren skills sync`)
  instead of walking the agent through hand-made symlinks, which is how an
  agent ended up fighting `phren init`.

### Removed

- `packages/cli/skills/`, the older un-prefixed copies of the store skills that
  nothing read. The maintainer-only `docs` skill moved to the repo's own
  `.claude/skills/docs/`.


## [0.1.53] - 2026-09-04

### Fixed

- **What a prompt pulls in now counts as a recall.** The prompt hook, by far
  the most common way memory gets read, never wrote to the live lookup log:
  only `phren search` and the MCP search tool did. So the terminal graph's
  watch mode, and anything else tailing that log, lit up for searches and sat
  dark while an agent actually worked. Every snippet the hook injects is
  recorded now, with the prompt as the query and `source: "hook"`, resolved to
  its graph node when it is a finding.

### Added

- **phren for Omarchy** (`integrations/omarchy/`). A bar widget for Omarchy's
  shell: the icon lights while phren is recalling, the panel lists every
  project with its counts and the last recalls as they land, and three buttons
  (or `s` `g` `w`) open the shell, the terminal graph, or the 3D web viewer,
  starting phren's server the first time. The installer also registers `phren`
  and `phren graph` in the app launcher. Follows Omarchy's `manifest.json`
  plugin contract and validates with `omarchy plugin validate`.


## [0.1.52] - 2026-09-04

### Fixed

- **`npx @phren/cli init` no longer wires Claude's MCP server to the npx
  cache.** Init wrote the path of its own `dist/index.js` into the MCP
  server entry, and under `npx` that file lives in `~/.npm/_npx/…`, which npm
  evicts. The server then stops starting with no error anyone sees, which is
  how an init that "worked" ends up not working a week later. An npx install
  now routes the MCP server through the `~/.local/bin/phren` wrapper init
  already writes, which knows how to find or fetch phren; a real install still
  points at its own entry script.
- The no-entry-script fallback named a package that does not exist on npm
  (`phren@…` instead of `@phren/cli@…`). It uses the real package spec now.


## [0.1.51] - 2026-09-03

### Added

- **The terminal graph in 3D.** `v` lifts the same graph into a sphere:
  projects on it in a stable order, clusters keeping their shape and gaining
  depth, shared fragments in the middle, the far side fading and shrinking.
  It turns slowly on its own when left alone, because depth only reads in
  motion. Drag to turn, wheel to zoom, click to select; `HJKL` and `+`/`-`
  without a mouse. Selection, search, the neighbour numbers, the bubble,
  watch mode and phren all keep working, and selecting a node turns the
  sphere to face it. The flat map stays the default.
- **The mouse works in the Graph view.** Drag pans the map or turns the
  sphere, the wheel zooms, a click selects the node under it. Mouse reporting
  is on only while the Graph view is showing, so every other view keeps the
  terminal's own text selection.


## [0.1.50] - 2026-09-03

### Fixed

- **Small projects no longer sit alone at the edge of the terminal graph.**
  The project ring gave every project an equal slice regardless of size, so a
  one-finding project got the same forty degrees as a fifty-finding one and sat
  by itself in empty space at full ring distance, while the heavy clusters ran
  together in the middle — "most of it in the centre, a few way out", with the
  camera fitted to the few, so everything looked small. Each project's slice is
  now proportional to its cluster, and small clusters sit a little inside the
  ring so their outer edge lines up with their neighbours'. Same store, same
  deterministic map; it just fills the screen evenly now.


## [0.1.49] - 2026-09-03

### Added

- **Read a whole finding from the graph.** `space` on a selected node opens its
  full text in a bubble on the canvas, wrapped wide enough to read, with the
  project, topic and date underneath. It sits beside the node, or above or
  below when there is no room to the side, and never covers it. `space` or
  `esc` closes it. Works on narrow terminals too, where the strip under the
  graph only had room for two lines.
- **Recalls appear where they live.** In watch mode, a lookup that just landed
  gets a small bubble at its node for a few seconds — the snippet, titled by
  what caused it, threaded to the node, fading as it ages. The feed in the
  pane keeps the history; the bubble points at the one happening now.

### Changed

- The graph's side pane takes a share of a wide terminal (36%, between 34 and
  58 columns) instead of a fixed 34, and the selected node's text gets a share
  of the pane's height instead of four lines. On a 124-column terminal a
  300-character finding now fits in the pane; before, you saw the first third
  and an ellipsis. When it still does not fit, the pane says `␣ read all of it`.


## [0.1.48] - 2026-09-03

### Added

- **phren walks the terminal graph.** The web viewer has always had him; now the
  little purple `◕` walks to whatever the store just touched, perching beside
  the node with a cyan sparkle as he lands, and wandering off on his own after a
  quiet spell. Watch mode had been showing you pulses; now it has a face.

### Fixed

- **Focusing a project no longer bounces on arrival.** `[` and `]` warm-started
  a force simulation, framed the half-settled positions, then let the physics
  play out under a fixed camera, so the whole cluster jiggled for a second every
  time and could end up off-centre. The layout now settles before it is drawn
  and the focus is a clean cut; only camera flights animate. Settling is under
  10 ms for a couple of hundred nodes.
- **Selecting a project no longer turns its whole cluster yellow.** Every edge
  touching the selection was painted solid amber, so the more a node connected,
  the less the highlight said — a project with thirty findings became a solid
  yellow fan. Edges keep their own colour now, lifted toward amber, and a hub is
  lifted least.
- The agents overlay ships off, and nothing ever mentioned it, so agents running
  on the machine went unseen. Opening the graph now offers it once when there is
  actually something to show.


## [0.1.47] - 2026-09-03

### Added

- **Edit skills and project instructions from the shell.** `e` in the Skills or
  Projects view opens the file in `$EDITOR` — your own editor, your config —
  with the shell releasing the terminal and taking it back when you quit. `E`
  opens phren's own modal editor instead, with a deliberate subset of vim:
  `hjkl`, `w b`, `0 $`, `gg G`, `i a I A`, `o O`, `x`, `dd`, `yy`, `p P`, `u`,
  `/` with `n`/`N`, and `:w :q :wq :q!`. In Skills it edits the skill's
  markdown; in Projects it edits that project's `AGENTS.md`, which the store
  owns and symlinks into the repo, so one edit reaches every linked checkout.
  Saving refuses a skill whose frontmatter no longer parses, refuses to write
  through a symlink, lands atomically, and rebuilds the skill manifests when the
  frontmatter changed.

### Fixed

- **`$EDITOR` values carrying arguments no longer fail.** The editor helper
  passed `$EDITOR` straight to `execFileSync`, which takes a binary rather than
  a command line, so anything like `code --wait` or
  `omarchy-launch-editor --inline` failed with ENOENT. It is now parsed the way
  git parses `core.editor`, splitting rather than going through a shell.
- **The Skills view could not find its own files.** The list packed each skill's
  path into a display string and recovered it by splitting on `·`, which broke on
  any path containing that character and pointed at the wrong store for team
  skills. Rows carry the real path now.
- **Toggling a global skill did nothing.** Its enabled flag was written under the
  project's scope while the reader looked under `global`.
- **The help overlay silently hid more than half of itself.** At 37 lines it
  needs a 50-row terminal; on 24 rows twenty lines were simply dropped. It now
  scrolls with the arrows and says where you are in it.

### Changed

- The docs site's VS Code tab showed the old extension's own graph. VS Code now
  hosts the same viewer as the web UI, so it shows that, which also drops an
  8.5 MB animation from the site. Unused screenshots removed, and the README
  trimmed to one.


## [0.1.46] - 2026-09-03

### Added

- **Watch mode in the terminal graph.** The Graph view now tails
  `.runtime/lookup-events.jsonl`, so a graph open in one terminal lights up as an
  agent works in another: the node a search lands on pulses cyan with a ring, the
  camera flies to it, the finding's full text fills the details pane, and the
  event joins an activity feed with its age, source and snippet. Writes appear in
  green alongside reads. The camera yields while you navigate and resumes a few
  seconds after your last keypress. On by default; `w` toggles it and
  `--live` / `--no-live` set it at launch.
- `phren search` and `add_finding` now record the same lookup events the MCP
  `search_knowledge` tool already did, so CLI searches and finding writes are
  visible to a watching graph (previously only agent searches were).


- **Running coding agents on the knowledge graph** (`PHREN_FEATURE_AGENTS=1`, off
  by default). phren asks whatever is already running your agents — a Herdr
  workspace, `phren-agent --multi` — and joins each one onto a project by the
  directory it is working in, using the same detection the hooks use. Each
  project with an agent gets a marker coloured by status, the details pane lists
  them, `a` toggles the overlay, `Tab` cycles and flies to them, and `↵` brings
  one to the front through its own host. The provider contract is a small JSON
  record, so a tmux or Zellij user needs a few lines of shell rather than a
  change to phren. With no provider available the overlay never appears.

- **phren installs as a Claude Code plugin again.** The manifests in
  `.claude-plugin/` predated the monorepo layout and pointed at directories that
  no longer existed, so `/plugin install phren@phren` produced an empty plugin.
  They now point at the real skills, an `.mcp.json` for the MCP server and a
  `hooks.json` for the session hook, with the version kept in step with the
  package. See `docs/claude-code-plugin.md`.
- `phren-agent --multi` publishes its running agents to `.runtime/agents/`, so
  phren's agents overlay sees agents phren itself spawned alongside any other
  host's.

### Fixed

- **Labels stopped overwriting each other on a busy graph.** Glyphs and labels
  were drawn per node in one pass, so a later node's glyph landed inside an
  earlier node's label: at twelve projects the canvas read `sear◉hweb` and
  `◉ime◉◉a◉◉edge`. Glyphs now go down in their own pass, labels route around
  them and keep a clear cell either side, and only as many projects are named as
  the canvas can carry rather than all of them.
- **The graph stopped stranding its clusters.** Projects were laid out on a ring
  sized only by how many there were, never by how big their clusters actually
  are, so the same gap sat between every pair at every scale and the graph never
  covered more than about a seventh of its own bounds. Dense stores hid it by
  growing into the gap; sparse ones looked marooned. The ring is now packed to
  carry roughly one cluster per project, and a radial spring holds it there —
  seeding alone was not enough, since forty projects pushing on each other
  expanded it to nearly twice its seeded size.
- **The node cap no longer misrepresents the store.** It took the globally
  highest-ranked nodes, so on a forty-project store two projects took the whole
  budget and thirty-eight showed as bare dots. Every project now gets a share,
  with unused share redistributed, and within a project the budget is spent
  across kinds in turn — which is what stops tasks disappearing entirely, as
  they did at twelve projects.

### Changed

- **The graph legend is gone and the header carries what mattered.** A row of
  kind counts told you nothing the colours on screen already did. The header now
  shows `350 of 9,687 nodes` so a sampled view is never mistaken for the whole
  store, and the Graph view no longer spends a row repeating the key hints.
- **The shell frame gives its rows back to the content.** The header, the view
  label and the tab strip were three separate rows; they are now one line plus a
  rule, with the tab strip collapsing to icons before it ever takes a second row.
  The hint bar is a single row of the few keys you reach for, with the full map
  behind `?` (which now documents the Graph view). An empty message line no
  longer holds a row open. On an 80x24 terminal that is three rows back, about an
  eighth of the screen.
- **The graph fills the terminal.** The force layout is shaped to the canvas
  aspect instead of settling into a circle, and the camera scales each axis
  independently up to a bounded stretch, so a wide terminal no longer strands
  most of its width. The legend drops whole entries rather than truncating a
  count mid-word, and the hint bar drops optional keys before `? keys` and
  `q quit`.
- The splash mascot no longer bobs or leans. It sits still beside the wordmark
  and only blinks, which reads far better than shifting the whole character grid
  by a cell.

### Internal

- The lookup-log tailing used by the web UI's activity stream is extracted to
  `src/shared/lookup-tail.ts` and shared with the shell's watch mode.

## [0.1.45] - 2026-09-01

### Added

- **A knowledge-graph view in the shell.** `phren shell --view graph` (or `g`, or
  `:graph`) draws the same graph as the web UI and VS Code viewer in the terminal:
  a deterministic force layout on a braille canvas, coloured by topic and kind,
  with a details pane beside it (a strip below it under 100 columns). Walk it with
  the arrows, `1`–`9` to jump to a neighbour, `/` to search and fly to the best
  hit, `f` to cycle filter presets, `[`/`]` to focus a project, `+`/`-`/`0` to
  zoom and fit, `r` to re-lay out. The layout settles with an animation on open,
  fly-to moves are eased, and the view rebuilds in the background when the store
  changes, warm-starting from the previous positions. `PHREN_ICONS=nerd` swaps the
  node glyphs for Nerd Font icons.
- **Richer edges for the graph.** `buildGraph()` can now emit fragment↔fragment
  co-mention edges and finding→finding `supersedes` / `contradicts` edges
  (`includeFragmentEdges`, `includeLifecycleEdges`). Both are opt-in; the web
  payload is unchanged.
- **A shared graph model.** `src/graph-core/` holds the host-agnostic model logic
  (payload types, palette, kind/health derivation, filters, ranking, search) that
  the browser viewer, the VS Code webview and the terminal view now share.
- **Splash text effects.** The shell wordmark is revealed with a decrypt scramble
  that settles into the exact block letters, and a light beam shimmers across it
  while the splash holds. The splash is exported as `@phren/cli/shell/intro`
  (`playSplash`); `phren-agent -i` plays it before its TUI starts
  (`PHREN_INTRO=off` skips it).
- **Herdr plugin** in `integrations/herdr/`: a keybinding that opens
  `phren shell --here` in a pane, plus `--view` / `--project` / `--here` deep
  links on `phren shell`.

### Changed

- The shell's `/` key searches the graph while the Graph view is active and
  filters lists everywhere else; the bottom bar now advertises `g graph`.

## [0.1.44] - 2026-08-24

### Fixed

- **The interactive shell dropped input and tore its frames.** The shell compared an
  entire stdin chunk against a single key, but Node delivers whatever bytes arrived in
  one read, not one keypress: arrow autorepeat arrives as `\x1b[B\x1b[B\x1b[B`, fast
  typing as `ub`, paste as the whole string — none matched a branch, so they repainted
  with no state change. Three coalesced downs moved the cursor one row; typing "harbor"
  into the filter left "h". Chunks are now decoded into discrete keys (CSI, SS3, bare
  ESC, grapheme-safe) and drained through one pump, repaints from the three independent
  sources are single-flight, and each frame is emitted in one synchronized-update write
  with the cursor hidden and autowrap off.
- **The startup splash drew over itself.** The intro painted a frame taller than the
  terminal — a blank line, twelve rows of character art, the hint block, a trailing
  blank and a trailing newline. Everything past the last row scrolls the alternate
  buffer, and once it has scrolled every cursor-home repaint lands on shifted rows, so
  each animation frame drew over the last: ghost logo rows, a doubled tagline, a
  doubled "Loading shell…", at any height of 17 rows or less. `paintFrame` now clips a
  frame to the terminal's rows, which covers the dashboard too — it was overflowing by
  a line at ten rows. The intro also carried its own copy of the side-by-side layout
  and ignored terminal width entirely, so below about 72 columns the tagline was
  chopped mid-word; and it aligned its two columns with `String.padEnd` on art lines
  full of truecolor escapes, which counts escape bytes as width and therefore padded
  nothing. Both paths now share one layout that measures display cells and steps down
  through smaller arrangements — art beside logo, art alone, logo alone, wordmark —
  according to the space actually available. Verified against the real CLI through a
  pty from 36x20 to 200x60: no scroll at any size.
- **Team-store projects were invisible in the shell.** `listProjectCards` walked the
  team stores and then filtered what it found through the active profile's project
  list. A profile only ever names projects in the primary store, so nothing from a team
  store could pass and every shared project was missing — on a two-team-store machine
  the Projects view showed 2 entries instead of 24. Team stores already carry their own
  subscription list in `StoreEntry.projects`, so the profile filter was redundant as
  well as fatal. Project rows now also show which store they came from, and `global` is
  no longer listed twice when the active profile names it.
- **The Windows test suite passes again.** CI had been red on `windows-latest`
  for every run since 0.1.43 — 9 failures across 5 files, four distinct causes.
  The TypeScript and Swift suites read one committed fixture corpus and compare
  it byte for byte, which is the whole proof that both implementations agree on
  the store format; with no `.gitattributes`, git's autocrlf rewrote those bytes
  on a Windows checkout, so findings dates parsed as `unknown` and a rendered
  `tasks.md` was compared LF against a CRLF fixture. `fragment-graph` built the
  `AGENTS.md` path by concatenating with `/`, which Node accepts on Windows but
  which yields a mixed-separator string no other path in the process matches. A
  read-counting test mock derived a basename with `lastIndexOf("/")`, which
  returns -1 on Windows. And the extract-proactivity tests pointed the store at
  a filesystem-root path that is unwritable on Unix — so state that was supposed
  to persist failed silently and each test started clean by accident, while on
  Windows the same path is a writable drive root and the state leaked between
  tests (and onto the developer's drive).

## [0.1.43] - 2026-08-02

### Removed

- **Two orphaned duplicate modules.** `src/init-uninstall.ts` and
  `src/init-walkthrough.ts` were unreferenced copies of the live modules under
  `src/init/` — every import resolves inside that directory — but both still compiled
  into `dist` and shipped in the tarball. They had also diverged from the live versions,
  which is worse than dead weight: a fix applied to the wrong copy looks correct and does
  nothing. 1,195 lines of source and ~40 KB of published JavaScript removed.

### Fixed

- **`phren init` promised slash-commands in a directory it created empty.** `setup.ts`
  provisions skills from `starter/global/skills/`, which shipped containing only
  `AGENTS.md` — so every install created `~/.phren/global/skills`, left it empty, and then
  printed `ln -s ~/.phren/global/skills/phren-sync ~/.claude/skills/phren-sync`, a symlink
  to nothing. The five `phren-*` skills (sync, init, discover, consolidate, profiles) now
  ship there. Verified end to end from a packed tarball installed to a clean prefix:
  `phren init` populates the store and the managed preset symlinks them into
  `~/.claude/skills`, so the advertised path resolves to a real `SKILL.md`.
- **`memory_feedback` silently discarded feedback that used the printed key.** Snippet
  headers advertise the score key as `fb:<key>`; a caller passing that token whole wrote
  a journal entry under a key no `entryScoreKey` can produce — `ok: true`, no effect,
  which is the exact silent failure printing the key was meant to end. Both spellings now
  normalize to the same entry. The key also reaches the progressive-disclosure index,
  which the tool description had always claimed unconditionally.
- **Snippet selection and rendering disagreed about per-snippet token cost.** Selection
  charged 14 tokens of header overhead, rendering re-checked at 24, so a snippet that
  legitimately fit the budget could be dropped during the final layout pass. Both now
  use one exported `SNIPPET_OVERHEAD_TOKENS`.
- **iOS: a partial push followed by a conflict stranded work in "Needs attention".** With
  whole-queue plans, a plan spans several files; if an earlier file's PUT landed and a
  later one hit a sha conflict, recovery re-applied the ops that had *already* shipped.
  Replaying a landed `approve` throws "queue item not found", so those ops parked — and
  `retryFailed` re-parked them forever, with discard the only escape. A failed write now
  reports which paths committed, and recovery retires them along with every op they
  completed. (New in the unreleased whole-queue batching; never shipped.)
- **iOS: the secondary-before-primary write order broke when one file was both.** `reject`
  mirrors into `FINDINGS.md` while `addFinding` owns it; classifying by "is a primary for
  some op" pushed `review.md` first, inverting the property that lets refetch-and-replay
  still find the queue lines it addresses. Paths are now classified by whether they are a
  secondary for *any* op.
- **Running the test suite uninstalled your phren.** `cli.test.ts` spawns the real
  `phren uninstall` against temp directories, but `npm uninstall -g` resolves against
  the machine's actual npm prefix and honors neither `PHREN_PATH` nor `HOME` — so every
  full `pnpm test` run deleted the developer's globally installed `@phren/cli`, leaving
  the `~/.local/bin/phren` wrapper to fall back to its pinned `npx` copy. A new
  `PHREN_SKIP_GLOBAL_NPM_UNINSTALL=1` guard is honored by the uninstaller and set by the
  shared CLI test helpers, so no test that spawns the CLI can reach the machine's global
  install; a regression test asserts it.
- **A malformed `stores.yaml` can no longer be silently discarded — or destroyed.**
  One invalid entry (a typo'd role, a missing field) used to null out the *entire*
  registry with nothing logged: every team store vanished from search, injection, and
  sync, and auto-capture fell back to the personal store. Worse, `phren store add`
  treated that null as "first install" and overwrote the user's file with a fresh
  single-store registry. Now invalid entries are skipped individually with a loud
  stderr warning naming the entry and the reason; `role: secondary` is read as `team`
  (with a note) instead of rejected; and every registry mutation refuses to write back
  over a file that could not be fully parsed — fix the file by hand, keep your entries.
  `readStoreRegistryDetailed` exposes the problems for doctor/status surfaces.
- **`memory_feedback` is reachable at last.** The feedback loop (score journal →
  quality multiplier → injection ranking) has been wired end-to-end for months, but the
  key it scores was never printed anywhere an agent could see. Injected snippet headers
  now carry it as `fb:<project>/<file>:<digest>`, and the tool description says to pass
  it verbatim.
- **iOS: a batch approve is now one commit per file, and never an empty one.** The
  flush grouped only *consecutive* ops on the same file, so a store-wide triage session
  interleaving several projects' `review.md` files shattered into one commit per run —
  41 commits in one observed session, 21 of them empty, because later groups re-PUT
  byte-identical content the first push already carried (GitHub records those as empty
  commits). The whole pending queue now flushes as a single plan (one Contents PUT per
  distinct file, cross-project commit message: `phren: proja(update x3) projb(task) via
  ios`), and the engine skips any PUT whose bytes already match the remote blob sha.
- **Docs and capability manifests stopped lying about shipped behavior.**
  `manage_review_item`'s description and the API reference still described pre-0.1.41
  approve semantics (approve *promotes* into FINDINGS.md now); the web-UI capability
  manifest was four releases stale, denying finding/task CRUD and profile switching the
  UI has had for months, with handler paths into a file that no longer exists; the VS
  Code manifest claimed fragment-search and related-docs client methods that were never
  written; `docs/agent.md` told users to `npm i -g @phren/agent`, a package that was
  never published — it now says experimental/unpublished and documents the checkout
  workflow; and `docs/store-format.md` §7 under-reported its own conformance coverage
  (the five fixture gaps are covered, testing is bidirectional, the generator is
  deterministic — the remaining honest gap, regeneration not being a CI gate, is now
  called out as such). `TRUST_FILTERED_TYPES` also dropped `"knowledge"`, a doc type
  nothing can produce anymore.

## [0.1.42] - 2026-08-02

### Fixed

- **The data layer now resolves projects across all registered stores.** Every path
  builder behind the MCP data tools — `ensureProject`, the task file/lock/archive paths,
  findings and review-queue paths, and the finding writers — resolved against the primary
  store only, while `list_projects` used the store-aware resolver. A project living in a
  secondary store got `No project "X" found` from `get_tasks`, `add_task`, `add_finding`,
  and everything routed through them; worse, once a same-named directory existed in the
  primary store, writes landed there and reported success — leaking team content into the
  personal store. All of these now resolve through the store registry: the primary store
  wins a name collision, and a project claimed by multiple secondary stores fails with the
  existing disambiguation error. Task mutators also validate the project exists *before*
  taking the file lock, which previously mkdir'd an orphan project directory for any
  typo'd name.
- **The CLI's store-path fallback was dead code.** `resolveProjectStorePath` (behind
  `phren truths` and other per-project CLI reads) loaded the store registry with a bare
  `require()` in an ESM package; the ReferenceError was swallowed by its catch and every
  lookup silently fell back to the primary store. It now uses a static import, and the
  duplicate copy in `cli/actions.ts` was removed in favor of the shared one. The web UI
  had five more of the same dead `require()` calls — listing and switching profiles and
  every retention/workflow policy update from the settings page threw and surfaced as
  generic endpoint errors. All are static imports now.
- **The rest of the per-project path builders are store-aware too.** Beyond the data
  layer, a shared `storeAwareProjectPath` now backs reference-topic consolidation,
  cap-triggered finding archiving, semantic dedup/conflict reads, finding lifecycle
  operations (supersede/retract/link), extraction's already-processed memory, extracted
  facts, learned synonyms, per-project config, retention pruning, and the search-index
  refresh after finding writes — so none of them can read from or write to a phantom
  primary-store path for a project living in a secondary store.
- **The secret scanner no longer rejects slash-joined identifier chains.** The generic
  base64 rule matched any 40+ run of letters and slashes, so prose naming a few functions
  (`addFooToBar/addFoosToBar/upsertBaz`) was discarded as a "long base64 secret." The rule
  now also requires a digit, which random base64 of that length lacks ~0.1% of the time
  while camelCase identifier chains never contain one.

## [0.1.41] - 2026-08-02

### Security

- **Provider credentials are no longer written into a committed directory.** `phren auth`
  stored API keys and OAuth refresh tokens at `.config/auth-profiles.json`, and `.config/`
  is tracked and pushed — so every user of `phren auth` published their credentials to
  their store remote. Storage moved to the gitignored `.runtime/`, with a one-time
  migration. A `.gitignore` entry alone would not have been enough: once a file is
  tracked, ignoring it neither untracks it nor stops `git add -A` from staging future
  writes. Both `git add -A` paths (`session-stop`'s auto-save and the `push_changes` tool)
  now carry unstage guards.
- **Writes to a team-claimed project no longer fall back to the personal store.**
  When `stores.yaml` claimed a project for a store that was not present on this machine,
  the write silently landed in the primary store — which is how employer content reached
  a personal repository. Writes now fail loudly, naming the store, its expected path, and
  how to attach it. Reads still degrade gracefully. `add_project` carried a second copy of
  the same fall-through and was fixed with it.
- **The FTS snapshot cache was world-readable.** Cache directories and the SQLite
  snapshots inside them — the full text of every indexed finding, note, and reference doc —
  were created `0755`/`0644`. On macOS the per-user `$TMPDIR` parent hid this; on Linux
  `os.tmpdir()` is `/tmp`, so any local account could read a user's whole knowledge base.
  Now `0700`/`0600`, set at creation.
- **One store's index could be served into another store's prompts.** The stale-cache
  fallback picked the most recently modified `.db` in a per-*user* cache directory with no
  check that it belonged to the requesting store. Snapshots are now namespaced per
  `(store, profile)`.
- **`review.md` is no longer injectable.** The review queue was FTS-indexed and absent from
  the trust-filtered types, so unreviewed, quarantined content could be injected into an
  agent's prompt. It remains searchable on explicit request.
- **Store `.gitignore` templates never covered `.env`.**
- Five dependency advisories closed (three high). Two existing `pnpm.overrides` entries had
  gone stale against newer advisories and were permitting the vulnerable versions they were
  meant to exclude.

### Fixed

- **Approving a review item now promotes it.** `approveQueueItem` only spliced a line out of
  `review.md`; it never wrote a finding. Extraction queues candidates that were never in
  `FINDINGS.md`, so approving one silently discarded it — and `rejectQueueItem` could not
  reach content that consolidation had moved to `reference/topics/`, so it reported success
  while deleting nothing. For one real store, 153 of 163 queue items were unreachable by
  both verbs, making approve and reject the same no-op. Approve now promotes through the
  normal add path (fid, dedup, cap-triggered archive all identical), reject reaches archived
  content or fails loudly, and each reports which of its outcomes actually occurred. Both
  verbs now locate and act *before* dequeuing, so a failed operation leaves the item queued.
- **The index freshness sentinel never fired.** `_buildIndexGuarded` created and removed its
  own lock file inside `.runtime` *after* writing the sentinel, so the directory's mtime was
  always newer than the stamp — the fast path was structurally unreachable and had zero hits.
  Excluding `.runtime` alone would have been a bug, since writing a file does not change its
  parent directory's mtime and the fast path would then serve stale results after every edit;
  freshness is now proven by a directory-mtime scan plus a re-hash of the recorded file list.
- **A stalled embedding backend killed the prompt hook entirely.** `PHREN_OLLAMA_URL`
  defaults to `localhost:11434`, so every install has a backend "configured". Against a
  socket that accepts and never answers, the hook sat on a 10-second abort while
  UserPromptSubmit is registered with a 10-second timeout — the hook was killed and the
  prompt received no context at all. Reachability is now probed with an 800 ms budget and
  cached briefly.
- **Vector search could accept a permanently incomplete index.** `ensure()` stamped a fresh
  file-stat onto tables built from the caller's in-memory entries, so a long-lived server
  could seal a stale entry list under a newer revision and every later process would treat
  it as current, leaving documents unreachable by semantic search.
- **The Stop hook reported success when the pull leg had failed**, overwriting the previous
  run's real status each turn so failures never accumulated. Sync failures now persist,
  unrelated histories are detected specifically, and a degraded store is surfaced.
- **`doctor` reported `hook-path-stable` as OK without checking the entrypoint exists.**
  Upgrading via npm moved the package entry and left every hook command pointing at a
  missing file; `doctor --fix` repaired nothing and reported green.
- Git worktrees were registered as separate top-level projects; the same repository could be
  registered twice under two different slugs.
- VS Code: a failed mutation reported success, because the `ok:false` rejection sat inside a
  try/catch intended only for `JSON.parse`. The client also never reconnected after a spawn
  `error` (only after `exit`), leaving it permanently wedged.
- **`maintain extract` is now idempotent per source commit.** Every sync run re-queued the
  same commits because the review queue only deduped on rendered text, which drifts. One
  store had 224 review items from 84 distinct commits, twenty of them appended eight times.
  Extraction now keys on the `(source commit <hash>)` marker — reading review.md,
  FINDINGS.md, the finding journal, and a per-project processed set — and additionally
  dedups on normalized subject text so rebased history can't smuggle the same commit
  message back in under a new hash.
- **Capture-quality gate for findings.** Transient shell/tool failure logs
  (`[bug] command '…' failed: EACCES …`), machine-generated diff-scrape templates
  (`… error handling added near "…"`), non-prose fragments, and phren's own prompt text
  are now rejected before they reach the review queue. The `maintain govern` low-value
  filter and the PostToolUse hook share one predicate (`content/quality.ts`).
- **Task auto-capture no longer echoes raw prompts.** Pasted web pages and terminal
  banners ("Skip to content … Repository navigation", "Windows PowerShell Copyright (C)
  Microsoft Corporation") and chat filler no longer become tasks.
- **TTL → Stale promotion runs during nightly maintenance.** The promotion lived in the
  `phren maintain prune` CLI handler, so background maintenance — which calls
  `pruneDeadMemories` directly — never performed it and `## Stale` stayed empty while
  `## Review` filled up. It now lives in `pruneDeadMemories`, so both callers get it.

### Performance

- **Cold index build: 9,970 ms → 806 ms** on a 1,892-file store, and 60,180 file reads →
  3,594. Reference documents were being read 36 times each because topic detection re-read
  and re-tokenised the project's entire corpus once per reference document.
- **Warm index stage: 147 ms → 47 ms**; sentinel hit rate 0/4 → 4/4 (see above).
- **Prompt hook with an unreachable embedding backend: 10,376 ms → 305 ms.**
- **`impact.jsonl` handling: 9.4 ms → 2.7 ms per prompt.** The existing in-process cache
  never helped, because each prompt runs in a fresh process; the aggregate is now persisted
  and folded forward on append rather than re-derived from a 1.9 MB log.
- `experimental/agent` no longer builds or tests by default.

### Added

- `docs/store-format.md` — the store markdown format specified as a contract, including its
  known rough edges, now that a second implementation exists.
- A `CONTRIBUTING.md` rule that a rename is not complete until the old name is retired or
  documented as a legacy read path, plus a guard test pinning the documented MCP tool count
  to the number actually registered.

### Removed

- `cli-hooks-git.ts`, of whose sixteen exports fourteen were unreachable and two were
  byte-identical duplicates of live functions in `cli/session-git.ts`.
- Three bundled starter sample projects (60 KB shipped in every install) that an
  unconditional guard in `phren init` had always skipped copying.

### Changed

- The three disjoint finding-type vocabularies — offered, decay-table, and auto-detected —
  reconciled. `[tradeoff]` and `[architecture]` were offered everywhere but had no decay
  rule; `[workaround]` and `[context]` were written by phren but could not be filtered for.
  Legacy tags still parse on read.


## [0.1.40] - 2026-07-23

### Added

- **Management presets (`managed` / `assisted` / `manual`).** Choose how much phren
  wires into your environment. `managed` (default) is the flagship experience — phren
  registers MCP + hooks, symlinks `~/.claude/CLAUDE.md` and skills, installs
  `~/.local/bin` wrappers, and self-heals all of it every session. `assisted` keeps
  MCP + hooks (ambient context injection, auto-capture, store git sync) but never
  writes outside its own store and your agent's settings, printing a self-wiring
  snippet instead. `manual` turns off hooks and lifecycle automation entirely. Set at
  install with `phren init --preset <name>`, switch anytime with `phren preset <name>`,
  and inspect the current footprint with `phren status`. See `docs/footprint.md`.
- Assisted and manual presets default new installs to detached project ownership so
  phren never writes into your repos.

### Fixed

- Fixed flaky Windows CI failures by retrying destructive filesystem operations during
  the build.
- Fixed a test-isolation defect where `phren init`'s store-path resolution used an
  import-frozen default path. Test suites that repoint `HOME` at a temp directory could
  resolve to the developer's real `~/.phren` and mutate their live install; init now
  resolves the default store path from `HOME` at call time.

## [0.1.39] - 2026-07-20

### Changed

- **The graph project pane is now the single reading and editing surface.** Selecting
  a finding or task expands its complete text inline; Edit opens controls in that same
  row instead of spawning a second dossier. Task status and priority are editable
  inline, while finding topic and health remain visible for context.
- The project pane is draggable in VS Code, starts taller, persists its position and
  dimensions, and supports independent width/height resizing plus a diagonal corner
  handle. Select now shares the filter row, and Select all toggles to Unselect all when
  every visible item is selected.
- Filters use an unambiguous cyan selected state, project rows show longer readable
  previews, and graph scrollbars and HUD spacing are less visually intrusive.

### Fixed

- Removed the yellow radiating selection effect from projects, findings, tasks, and
  other graph nodes.
- Fixed project counts that stopped at exactly 50. The VS Code extension now requests
  up to 200 findings and preserves the API's actual total rather than presenting the
  first page length as the project total.
- Fixed pane/card placement races after graph animations, overlapping graph controls,
  inactive Edit actions, unclear health/filter selection, and saved inline edits not
  refreshing in the project pane.
- Released the coordinated VS Code extension patch as `0.6.2`.

## [0.1.38] - 2026-07-20

### Added

- **First-class daily notes across CLI, MCP, web UI, and VS Code.** Notes live in
  per-project daily Markdown files, support add/list/edit/remove operations, and can be
  promoted into durable typed findings when they become reusable knowledge.
- Notes are explicitly searchable and sync with team stores while remaining excluded
  from automatic hook injection and the knowledge graph, keeping lightweight working
  context separate from curated findings.
- Project-level **Add finding** and **Add note** operations are now directly available
  in both the web UI and VS Code activity bar, including multiline capture and complete
  note management in the project view.
- `phren doctor` now checks that root config is materialized on disk, not merely tracked
  in git, and distinguishes sparse-checkout exclusion from an outright missing file.
  `phren doctor --fix` repairs it by widening the sparse-checkout patterns.

### Fixed

- **Sparse-checkout no longer hides root config, which silently broke MCP and team
  stores.** `setupSparseCheckout` omitted `phren.root.yaml` and `stores.yaml` from its
  always-include list, leaving them tracked in git but absent from the working tree on
  any profile-linked store. Both failures were silent: the MCP entrypoint gates on
  reading the root manifest, so a missing one made `phren <store-path>` fall through to
  "Unknown command" and exit — surfacing in clients as `Cannot call write after a stream
  was destroyed` — while a missing `stores.yaml` made the registry fall back to a single
  implicit store, hiding every configured team store.
- `phren store list` reported `projects: 0` for every store. `countStoreProjects` used a
  CommonJS `require()` inside an ESM module, which always threw `ReferenceError` into a
  bare `catch` that returned `0`.
- Web UI lifecycle hook rows are selectable again, hook config reads remain constrained
  to the exact supported config files, and edited review items now retain working
  approve/reject actions.

## [0.1.37] - 2026-07-19

### Added

- **The 3D memory viewer is now a full navigation and maintenance surface** (shared
  by the web UI Graph tab and the VS Code webview; see `docs/graph-viewer.md`):
  - Project navigator dock: click an orb (or use `←`/`→`) to jump to any project
    without hunting for its node.
  - Contents pane: a right-docked, filterable, sortable index of the in-context
    project's findings and tasks, with health tinting, a healthy/decaying/stale
    bar, keyboard review (`↑`/`↓`/`Enter`/`Delete`), collapse, resize, and
    preferences that persist across reloads.
  - Row actions: peek (fly to a node without opening its dossier), edit
    (open the dossier straight in edit mode), and delete.
  - Select mode with bulk delete, plus Merge for two same-project findings —
    both with an Undo toast that restores the previous state.
  - A cross-project "needs review" pane (via the `⚠ N` navigator pill) listing
    every decaying/stale finding, grouped by project, for store-wide pruning.
  - Fragment context: selecting a fragment lists its connected projects and
    reference docs.

### Changed

- **VS Code node dossier docks to the left edge** as a stable reading pane
  instead of popping up over the clicked node and cursor, and is resizable —
  matching the web UI (left = detail, right = contents).
- The project dossier's stat-card grid was replaced with a compact one-line
  stat; browsable detail lives in the contents pane.

### Fixed

- Stale project labels no longer linger as ghosts after the graph remounts
  (e.g. following a delete).
- Clicking the viewer's HUD overlays (navigator, contents pane, filters) no
  longer clears the current selection in the VS Code webview.

## [0.1.36] - 2026-07-16

### Fixed

- **Hooks no longer break when the npx cache is pruned.** `phren init` wired Claude
  Code's lifecycle hooks to the path of the running script, which under
  `npx @phren/cli init` resolves into the ephemeral npx download cache
  (`~/.npm/_npx/<hash>/…`). npx prunes that cache and the hash changes between
  versions, so every hook would silently fail once it was gone — context stopped
  injecting and phren appeared broken until init was re-run. Init now installs the
  stable `~/.local/bin/phren` wrapper *before* writing hook commands, and
  `buildLifecycleCommands` refuses to bake an npx-cache path into a fallback-less
  `node <entry>` hook, dropping to the self-healing `npx -y` last resort instead.

### Added

- **`doctor` check `hook-path-stable`.** Flags hook commands still pointing into the
  npx cache so the regression above is detected instead of failing silently.

## [0.1.34] - 2026-06-27

### Changed

- **Contradiction detection surfaces candidates instead of auto-marking.** Potential
  contradictions are now reported to the agent for review rather than being marked
  automatically, and the detector's false-positive rate was reduced.
- **Faster retrieval and indexing.** Scoring and retrieval hot paths were deduped and
  optimized, with additional CLI reliability hardening and faster incremental indexing.

### Security

- Patched all known dependency vulnerabilities and refreshed dependencies. Removed an
  orphaned `packages/vscode` lockfile that was triggering Dependabot alerts.

## [0.1.33] - 2026-05-31

### Changed

- Maintenance release. Republished so the latest `main` ships as a clean build —
  the previously published `0.1.32` tarball had been cut before the config /
  access-control surfacing work merged, so it lagged the repo. No code changes
  over `0.1.32`.

## [0.1.32] - 2026-05-31

### Fixed

- **MCP tool schemas no longer use `anyOf`.** Some LLM serializers dropped
  arguments when a tool's input schema contained `anyOf`; the affected
  `finding` and `tasks` tool schemas were rewritten to avoid it.

## [0.1.31] - 2026-05-17

### Added

- **Config is now first-class and surfaced across every interface.** A single shared
  config schema (`packages/cli/src/config/schema.ts`) describes all eight config
  domains — proactivity, taskMode, findingSensitivity, retention, workflow, index,
  topic, access — with labels, plain-English help, options, defaults, and ranges.
  The CLI, Web UI, and VS Code extension all render from it, so config copy can no
  longer drift between surfaces.
- **Uniform config provenance.** A new resolver (`config/resolve.ts`,
  `buildConfigView`) resolves every field through the 3-level precedence chain and
  reports `{ value, source, inheritedValue, sourcePath }`. A global file that merely
  mirrors the defaults is correctly reported as `default`, not a customisation.
  `get_config` now returns a `fields` map (resolved provenance) and `schema`
  alongside its existing keys.
- **`phren config show`** is rewritten: grouped by domain with a source column
  (`default` / `global` / `project`) and the file each value came from. New
  `--diff` flag shows only customised values; `--json` emits the machine-readable view.
- **`phren config access`** — view and set role-based access lists
  (`admins` / `contributors` / `readers`) at global or per-project scope.
- **Web UI** — the settings tab gains an Index Policy section (include/exclude
  globs, hidden-file toggle); `/api/config`, `/api/settings`, and a new
  `/api/config/view` endpoint expose the resolved view + schema.
- **VS Code** — a new Settings Dashboard webview (`phren.openSettings`, gear icon
  in the Phren view) covers every domain with source chips and inline help,
  replacing the four-setting QuickPick as the primary config surface.

## [0.1.30] - 2026-05-13

### Fixed

- MCP core tools (`add_finding`, `add_task`, `complete_task`, `search_knowledge`, `get_findings`, `get_tasks`, `session_start`, `session_end`) are now marked `anthropic/alwaysLoad` via the `_meta` field so Claude Code keeps their schemas resident instead of deferring them behind `ToolSearch`. Without this flag, the first call to a deferred tool in a fresh session fails with `InputValidationError` because parameters are stripped before the schema is loaded — which surfaced as repeated silent `add_finding` failures with "project/finding both undefined." Other phren tools remain deferred since the deferral exists to keep MCP tool definitions under ~10% of the context window.

## [0.1.29] - 2026-05-10

### Security

- **CRITICAL**: Fixed GitHub Actions workflow security vulnerabilities:
  - Added `persist-credentials: false` to all checkout actions to prevent accidental credential exposure
  - Secured git push operations in release workflow with explicit token passing via GITHUB_TOKEN
  - Added explicit pnpm version pinning to prevent unexpected behavior changes
  - Improved CI/CD credentials isolation and principle of least privilege

### Dependencies

- Dependencies remain unchanged pending upstream patch for MCP SDK transitive vulnerabilities (fast-uri, hono, ip-address). These are awaiting fixes from @modelcontextprotocol/sdk upstream.

## [0.1.28] - 2026-05-08

### Changed

- CLI dispatch refactor: unified help and dispatch behind a single command registry (`packages/cli/src/cli-registry.ts`) with a typed `Command` catalog, native handlers extracted to `cli-handlers.ts`, and help formatters in `cli-help.ts`. The old `cli/cli.ts` switch barrel is gone; namespace and non-namespace commands now inline-dispatch through the registry. No user-visible CLI surface changes.

### Fixed

- `phren profile` and other profile namespace subcommands now load via ESM dynamic import, fixing a regression where the namespace failed to resolve under the new dispatch path.
- Void-returning command handlers preserve `process.exitCode` instead of clobbering it to 0, so failed commands surface the right exit status to shells and CI.

## [0.1.27] - 2026-05-03

### Added

- Mirror global skills to `~/.copilot/skills/` during `phren init` so Copilot CLI picks them up alongside Claude Code and Codex.
- Bundled skills converted to the `<name>/SKILL.md` folder format for consistency with the agentskills convention.

### Dependencies

Routine dep refresh across the monorepo.

## [0.1.26] - 2026-05-03

### Security

- Bumped transitive `uuid` to `^14.0.0` via pnpm overrides to clear two open Dependabot advisories (GHSA-w5hq-g745-h8pq, missing buffer bounds check in `uuid` v3/v5/v6 < 14). The vulnerable copy was reaching us through `@vscode/vsce → @azure/identity → @azure/msal-node`, devDependency-only, but worth shutting off the alerts.

### Dependencies

Routine bumps to the latest of every dependency phren ships. Tests/lint/build all green on the new versions.

- Runtime (`@phren/cli`): `inquirer` 13.4.1 → 13.4.2, `sigma` 3.0.2 → 3.0.3, `zod` 4.3.6 → 4.4.2.
- Tooling (root): `@biomejs/biome` 2.4.12 → 2.4.14, `@vitest/coverage-v8` 4.1.4 → 4.1.5, `vitest` 4.1.4 → 4.1.5, `turbo` 2.9.6 → 2.9.8, `esbuild` 0.27.7 → 0.28.0.
- VS Code extension: `@types/vscode` 1.116.0 → 1.118.0.
- Experimental agent: `ink` 6.8.0 → 7.0.1 (major; experimental package, not shipped on npm).

### Includes 0.1.25 (not separately published)

The 0.1.25 noise-fix sweep merged but was rolled forward into this release rather than published independently. See the 0.1.25 entry below for the seven auto-extract bug fixes and the `phren doctor` zombie-blocked-task migration.

## [0.1.25] - 2026-05-03

### Fixed

Auto-extract noise sweep — seven targeted bugs that filled review queues and task lists with garbage at `proactivity*=high`. Each fix has a regression test.

- **`extractToolFindings` reads tool exit codes instead of grepping stdout for "error".** Pre-fix any Bash response containing the word `error`/`failed`/`ENOENT` produced a `[bug] command 'X' failed:` candidate — `ls` listing a file named `error.js`, `grep` returning exit 1 because nothing matched, `curl` printing `failed` in a JSON body, all became phantom bugs. Now reads `tool_response.is_error` / `exit_code` and only emits when there's a definite error signal. Adds a noisy-command allowlist (`grep`/`rg`/`find`/`test`/`[`/`pgrep`/`git diff --quiet`/anything piped through `|| true` or `2>/dev/null`) so non-zero exits from those commands no longer count.
- **Removed the `error handling added near "..."` pitfall heuristic.** Adding a `try`/`catch` block in an `Edit` or `Write` is normal code, not a pitfall — the heuristic produced ~21 false positives for every real one in observed stores. Deleted outright.
- **`EXPLICIT_TAG_PATTERN` ignores markdown link/anchor patterns.** A README TOC like `- [Architecture](#architecture)` used to match the regex and emit `[architecture] (#architecture)` review-queue rows. Added negative lookahead `(?!\(|\[)` after the closing `]` so markdown links and reference links no longer pollute the queue.
- **`add_finding` no longer double-prepends a tag** when the finding text already starts with one. `add_finding({finding: "[pattern] foo", findingType: "pattern"})` now stores `[pattern] foo`, not `[pattern] [pattern] foo`. Same path produced `[bug] [critical bug]` and `[pitfall] [pitfall]` rows in the wild. New `applyFindingTypePrefix` helper centralizes the guard across all three call sites (single, bulk, team-store).
- **`update_task` priority tag is now idempotent.** `stripPriorityTag` looped only once and required `[pinned]` (if present) to be the absolute last token, so a pinned task accumulated one extra `[high]` per priority update. Observed: 48× `[high]` on a single task. Strip now repeats until no further trailing priority tag can be removed; `normalizeTaskItemLine` strips `[pinned]` first so the priority strip can clear ALL trailing priority tags in one pass.
- **Zombie blocked-task prevention.** `finalizeTaskSession` used to promote the user's tracked task to Active and stamp it `Blocked: Command failed: git add -A` on transient git auto-stage failures, leaving a permanent task that re-blocked every subsequent session. Now detects `Command failed: git (add|commit|push|stage|pull|fetch|stash)` patterns and skips the update entirely; the task captured for the user's prompt stays as it was.
- **Substance gate in `isActionablePrompt`.** At `proactivityTasks=high` the lifecycle captured nearly any prompt that wasn't an exact match against `CONVERSATIONAL_NOISE_RE`. Observed in the wild: `Bro`, `<`, `OK`, `IDK man`, `Yeah do that`, `Here's the thing`, `Need this fixed`, `I just clicked on to this page` — all became permanent tasks. New floor (4+ words, 12+ chars, plus at least one signal: actionable verb / path-like fragment / `#N` / 4+ digit ticket / file extension / URL) runs before the intent branch; independent of the proactivity dial.

### Migrated

- `phren doctor` gained a `zombie-blocked-tasks` check that scans every project's `tasks.md` for Active items whose `Context:` line matches the legacy `Blocked: Command failed: git ...` shape. Reports the count by default; with `--fix`, archives them to `## Done` with a `<!-- phren: archived zombie git-failure block -->` comment so they stop bubbling up.

## [0.1.24] - 2026-04-27

### Added
- **Team finding provenance.** Findings now carry inline `<!-- source:human machine:X actor:Y -->` metadata so teammates can tell who recorded a finding and on which machine. `add_finding` captures this automatically (machine via `getMachineName()`, actor via `PHREN_ACTOR`/`USER`). Both single-store and team-store (journal) write paths are wired. Reading paths surface the attribution: `get_findings` MCP output appends `[from:actor@machine]`, and the FTS5 indexer transforms the source comment to the same format so `search_knowledge` snippets and the per-prompt phren-context injection carry attribution as well. Findings without attribution are implicitly team-verified.
- `formatActorAttribution(actor, machine)` and `getCurrentActor()` helpers in `content/citation.ts` and `machine-identity.ts` for reuse across write/read paths.

### Fixed
- `materializeTeamFindings()` previously emitted `<!-- author:${actor} -->` (a non-standard format that nothing parsed). Now relies on the embedded source comment from journal entries; for older entries that lack one, injects a fallback source comment built from the journal filename actor so attribution is preserved through materialization.

### Performance
- `getMachineName()` now caches its result at module level. Previously hit `fs.existsSync` + `fs.readFileSync` on every call; the file content does not change during a process lifetime. `persistMachineName()` invalidates the cache.

## [0.1.23] - 2026-04-25

### Fixed
- **Critical**: `phren init` silently rewrote `~/.local/bin/phren` and `~/.claude/settings.json` (4 lifecycle hooks + `mcpServers.phren`) to point at whatever `PHREN_PATH` was set in the invoking environment, even when those files already pointed at a valid different root. A smoke or test invocation like `PHREN_PATH=/tmp/foo phren init --yes` would clobber the real wiring; once `/tmp/foo` was cleaned up the user's next session got `NOT_FOUND: phren root not found. Run 'phren init'.` from every session-start, prompt, stop, and tool hook, plus the phren MCP server. Init now scans the wrapper and Claude hooks/MCP entry up-front, and aborts with a clear list of conflicts when any references a different path that still resolves to a valid phren root (`phren.root.yaml`, `machines.yaml`, or `global/`). Stale wiring (existing path missing or not a phren root) is intentionally not treated as a conflict so init can still repair it. Tests/smoke runs that intentionally install into a fresh root must isolate `HOME` (and `USERPROFILE` on Windows) to a sandbox dir, or pass `--force`.

### Added
- `phren init --force` overrides the new global-wiring conflict guard for intentional re-points (machine moves, real test environments).

## [0.1.22] - 2026-04-25

### Fixed
- **Critical**: Team-store auto-sync (Stop hook + `push_changes` MCP tool) silently no-op'd in any team store missing one of the listed pathspecs. The single `git add --sparse -- "*/journal/*" "*/tasks.md" "*/truths.md" ...` aborts with `fatal: pathspec '*/truths.md' did not match any files` if **any** pattern matches nothing — staging is then empty, the follow-up `git commit` says "nothing to commit", and journal/findings/tasks edits silently never reach the team remote. Bug shipped in 0.1.20 when the pathspec was expanded; users with team stores have been losing team-store daily journals for ~6 days. Fix: extracted `TEAM_STORE_PATHSPECS` constant + `addTeamPathspecs(cwd)` helper in `cli-hooks-git.ts` that runs each pathspec individually so a single no-match doesn't sink the rest. Both call sites (`cli-hooks-stop.ts` and `tools/finding.ts`) now use it. Regression test in `cli-hooks-git.test.ts`.

## [0.1.21] - 2026-04-25

### Fixed
- Project dirs whose names fail `isValidProjectName` (typically uppercase, e.g. `MYPROJECT`) were silently half-indexed: enumeration surfaces saw them but every read endpoint rejected the name at the validation gate, leaving the UI empty. `getProjectDirs`/`getLocalProjectDirs` now skip invalid-name entries; `phren doctor` reports a `project-names-valid` check; `phren doctor --fix` runs `migrateInvalidProjectNames`, which lowercases fixable names in place (handling case-insensitive filesystems via two-step rename) and rewrites profile yaml references.
- `ensureLocalBinOnWindowsPath` previously read PATH via `[Environment]::GetEnvironmentVariable`, which silently expands `%VAR%` references, then wrote it back as `REG_SZ` — baking expansions into literal paths and downgrading the registry value type from `REG_EXPAND_SZ` so future `%VAR%` entries no longer expanded at logon. Now opens `HKCU\Environment` directly with `DoNotExpandEnvironmentNames`, captures the original `RegistryValueKind`, and writes back with the same kind. Broadcasts `WM_SETTINGCHANGE` so newly-launched processes pick up the update without a logoff.
- VS Code graph webview's `fetchEntities()` iterated `data.entities`, but the `read_graph` MCP tool returns the list under `data.fragments` — leaving the entities array empty so no fragment nodes (or derived project / cross-project / reference-doc edges) ever rendered. Now reads from `data.fragments` and populates `EntityData.id` from the response.
- Memory-UI graph project filter dropdown stored project node ids (`project:phren`) but `nodeMatchesFilters` built `connectedProjects` from bare project names (`phren`), so selecting a project hid every finding, task, fragment, and reference. Filter now uses bare project names as the canonical value; dropdown labels no longer show the `project:` prefix.

## [0.1.20] - 2026-04-19

### Fixed
- Stop-hook `git add -A` failed in sparse-checkout stores when untracked paths fell outside the sparse patterns, which silently stalled commit+push across all managed stores. All three call sites now pass `--sparse` so git skips non-sparse paths instead of erroring: `cli-hooks-stop.ts`, `cli/session-stop.ts`, `tools/finding.ts`.

### Changed
- Team-store sync pathspec now also stages `*/reference/**`, `*/skills/**`, `*/AGENTS.md`, `*/review.md`, `*/summary.md`, `*/topic-config.json`, `*/phren.project.yaml`, `*/FINDINGS.md.bak` in both `cli-hooks-stop.ts` team-store loop and `tools/finding.ts` `push_changes` tool. Previously topic-reference edits and skill files silently never committed.

## [0.1.19] - 2026-04-19

### Added
- Windows parity: MCP config now emits `npx.cmd` on win32 so clients spawning servers with `shell: false` resolve the shim correctly.
- `phren init` on Windows auto-appends `%USERPROFILE%\.local\bin` to the user `PATH` (PowerShell, user scope — no admin required) so the freshly-installed `phren.cmd` wrapper is discoverable from fresh terminals. Exposed via `ensureLocalBinOnWindowsPath()`.
- `buildLifecycleCommands(phrenPath, { forcePosix })` option: returns POSIX-syntax hook commands even on Windows. Used for GitHub Copilot CLI's `bash:` field, which is dispatched through Git Bash.
- Windows session wrappers bound each hook call with PowerShell `Start-Job` + `Wait-Job -Timeout ${PHREN_HOOK_TIMEOUT_S}`, so a hung hook can't stall the wrapped command.
- Doctor's `isWrapperActive` is Windows-aware: uses `where.exe`, resolves `.cmd` wrappers, and reports the correct wrapper filename in its detail messages.
- New Windows-specific test coverage: `.cmd` wrapper shape, Copilot bash-compatible command assertion, `Start-Job`/`Wait-Job` timeout plumbing.

### Changed
- Previously POSIX-only wrapper-install tests now run on Windows using a `wrapperFor(tool)` helper that picks the right suffix per platform.

### Fixed
- `configureAllHooks()` — Copilot's `bash:` commands were unusable on Windows because they carried cmd-syntax (`set "VAR=..."`). Now always emits POSIX env-prefixing for Copilot regardless of platform.
- Removed dead `DIRECT_MANAGE_COMMANDS` set in `entrypoint.ts` so the lint job is green.

### Previously unreleased (now shipped in 0.1.19)
- `pre-prompt` custom hooks are now mirrored into Claude Code's `~/.claude/settings.json` as **sibling `UserPromptSubmit` entries** instead of being chained inside phren's own `hook-prompt` invocation. Claude Code dispatches them in parallel with phren's hook, so a slow custom hook (e.g. one that walks a OneDrive-backed WSL mount) no longer eats phren's response budget or blocks phren's context injection. Each sibling gets its own Claude-side timeout (defaults to 15s, overridable per hook via the prefs `timeout` field).
- `runPrePromptHooks` now skips any custom hook command that is already registered as a sibling, so hooks never double-run during the rollout window.
- `add_custom_hook` and `remove_custom_hook` MCP tools auto-sync siblings into `settings.json` after they update prefs — no `phren init` rerun required.
- `configureClaude` runs the same sync at init time, picking up any pre-existing pre-prompt hooks from prefs.
- `InstallPreferences.managedPrePromptSiblingCommands` field tracks which siblings phren has written so stale ones can be cleanly removed when a hook is deleted from prefs.
- `upsertCustomPrePromptSiblings(hooksMap, phrenPath)` exported from `init/config.ts` — idempotent patch helper. Returns `{added, removed}`.
- `getRegisteredPrePromptSiblingCommands(): Set<string>` exported from `hooks.ts` — read-only inspection.

## [0.1.18] - 2026-04-12

### Added
- Custom hook event `pre-prompt`: registered hooks run during `hook-prompt` with stdin piped through, and their stdout is prepended to phren's context output. Works around Claude Code dropping output from multiple hooks on the same event.

### Security
- Bumped transitive `hono` 4.12.9 → 4.12.12 and `@hono/node-server` 1.19.11 → 1.19.13 (clears 6 moderate advisories: path traversal, IPv4-mapped IPv6 matching, `serveStatic` middleware bypass).
- Bumped `vitest` to 4.1.4 with a pnpm override pinning `vite ^8.0.8` (clears 3 high + 2 moderate advisories: `server.fs.deny` bypass, arbitrary file read, optimized-deps path traversal).

### Fixed
- `release.test.ts` npm-pack dry-run timeout raised to 120s so cold Windows CI runners stop flaking.

## [0.1.17] - 2026-04-06

### Fixed
- Bulk `add_finding` (array input) now passes scope through correctly
- Removed stale `source` parameter references from faq.md, architecture.md, llms-install.md

## [0.1.16] - 2026-04-05

Remove finding source comment noise. Cleaner files, less metadata bloat.

### Changed
- Findings no longer write `source`, `machine`, `actor`, `tool`, `model`, `sessionId` metadata — none were used downstream
- New standalone `<!-- scope:builder -->` comment format replaces scope embedded in source comment
- Removed `source` parameter from `add_finding` MCP tool
- Removed source-based confidence multiplier (findingType decay handles this better)
- Cleaned `FindingItem` interface: 6 unused fields removed

### Fixed
- Old `<!-- source:... scope:X -->` format still parsed for backward compatibility

## [0.1.15] - 2026-04-05

Comprehensive audit and cleanup. 54 files updated.

### Fixed
- All stale version references (capabilities, docs, init output)
- All stale tool counts (53->54 across 10+ docs files)
- Feature-flags.md embedding section (documented wrong env var)
- api-reference.md: added pin_task + store_list, fixed param types
- Profile YAML description field silently dropped on write

### Changed
- Centralized FINDINGS_FILENAME constant (34 source files updated)
- Deduplicated enum constants (governance/policy.ts is single source)
- CLI wrapper now has npx fallback for resilience
- Lifecycle hooks prefer stable wrapper path over hardcoded node paths

---

## [0.1.14] - 2026-04-05

Refactoring pass: split large modules into focused files, fix lint warnings and flaky tests.

### Changed
- **Split `hooks-session.ts`** — broken into smaller focused modules, fixed lint warnings and flaky test
- **Split `namespaces.ts`** — CLI namespace module split into domain-specific modules
- **Split VS Code `PhrenTreeProvider`** — tree provider broken into focused modules

### Fixed
- **Docs tool count** — updated to 54 tools, version to 0.1.14

---

## [0.1.13] - 2026-04-03

Bug fix release: federated search, team store, upstream tracking, CI stabilization.

### Fixed
- **Double FTS indexing** — prevent duplicate indexing of team store projects in federated search
- **Sparse-checkout after sync** — reapply sparse-checkout after store sync, profile-filter team store projects
- **Auto-set upstream tracking** — set upstream tracking branch when missing, fix unsynced count
- **Team `add-project` routing** — `team add-project` adds to profile and routes to correct store
- **Windows wrapper tests** — skip wrapper existence tests on Windows
- **CI failures** — stale lockfile, test date decay, unused import, docs tool count
- **`@phren/agent` publish** — publish `@phren/agent@0.1.15` with resolved `workspace:*` dependency
- **`runDoctor` sandbox** — sandbox HOME in runDoctor tests to stop clobbering `~/.claude/CLAUDE.md`

### Changed
- **Skip LLM integration tests** — integration tests that hit real LLM APIs now skipped in CI

---

## [0.1.12] - 2026-04-01

Feature release: memory override, pin_task tool, plan mode, graph UX, and path fixes.

### Added
- **Memory override in AGENTS.md** — memory instructions can be overridden per-project vian AGENTS.md
- **`pin_task` MCP tool** — new tool to pin important tasks for persistent visibility
- **Plan mode + graph UX** — plan mode for task planning and improved graph visualization

### Fixed
- **`findProjectDir` path resolution** — checks `sourcePath` and handles lowercase `~/projects`
- **VS Code graph asset path** — corrected asset path from `mcp` to `cli`

---

## [0.1.11] - 2026-03-30

Major TUI overhaul based on Claude Code architecture study. 43 files changed, +1711/-605 lines.

### Added
- **Theme system** — 60+ semantic color keys across 4 presets (dark, light, solarized, mono) with `COLORFGBG` auto-detection. Theme threaded through all renderers (markdown, syntax highlighting, diff) and all Ink components
- **Live markdown streaming** — markdown renders during streaming, not just after turn completes
- **Diff rendering in TUI** — edit_file/write_file tool calls now show inline diffs with `⎿` tree connectors (was silently discarded)
- **Ctrl+F search** — search with match highlighting across conversation history
- **Ctrl+O expand** — expand/collapse truncated tool output (`… +N lines (ctrl+o to expand)`)
- **Ctrl+T task list** — toggle task list display in multi-agent mode
- **Shift+Down agent cycling** — cycle through teammates (matches CC's TeamAgent UX)
- **AbortController on Esc** — pressing Escape kills mid-stream immediately via AbortSignal through runTurn → consumeStream
- **Permission queue** — multiple concurrent tool permissions queue properly instead of leaking to steering
- **Deny with feedback** — type a message instead of `n` to deny AND redirect the agent
- **`/config` command** — displays current provider, model, reasoning, and project
- **`/compact` verified** — conversation compaction already working, confirmed functional
- **Compact banner** — 3-line banner with model/context/effort info (was 8-line pixel art)
- **Creative past-tense verbs** — turn summaries like "◈ Reflected for 2.3s" instead of "thought for Xs"
- **Enhanced paste detection** — heuristic paste detection for terminals without bracketed paste support
- **OSC 8 hyperlinks** — clickable links in markdown `[text](url)` and diff file headers
- **Word navigation** — Alt+Left/Right, Ctrl+Left/Right for word jumping; Alt+Backspace, Ctrl+Backspace for word deletion
- **`--yolo` gate** — autopilot mode only available when launched with `--yolo` flag
- **"esc to interrupt" hint** — shown in permissions line when agent is running

### Fixed
- **MCP env scrub** — MCP child processes now use `scrubEnv()` instead of inheriting full `process.env` with secrets
- **Ollama tool_call_id** — deterministic index-based IDs (`call_0`, `call_1`) instead of random IDs that broke round-trip
- **Codex provider parsing** — handles both Responses API output formats + debug logging gated on `PHREN_DEBUG`
- **VS Code `proactivityTasks`** — fixed key typo that silently dropped the setting
- **VS Code env var fallback** — fixed copy-paste bug (same var both sides of `??`)
- **VS Code `hasPhrenMcpEntry`** — now checks all 3 config files instead of just one
- **Agent type forwarding** — `agentType` now forwarded in `SpawnPayload` so child agents get tool restrictions
- **Spawner events** — `status` and `message` events wired in TUI (inter-agent DMs now visible)
- **Slash command unification** — `/mode` and `/permissions` moved into `handleCommand()`, work in both REPL and Ink TUI
- **Ghost line mitigation** — deferred `<Static>` push via `setImmediate` for cleaner renders

### Changed
- **Diamond identity** — phren uses `◆` (assistant), `◇` (tools), `◈` (timing), `❯` (input), `⎿` (tree)
- **Tool call format** — `◇ Name(args)` with tree connectors, 3-line fold (was `→ name preview`, 5-line)
- **Permission colors** — auto-confirm=blue, plan=purple, autopilot=green
- **Input prompt** — `❯` with Ink `borderStyle="round"` borders (was `▸` with manual separator lines)
- **No separator lines** — removed all `────` horizontal rules, using blank-line spacing only
- **No inverted StatusBar** — removed heavy bottom bar, permission hint is inline
- **ThinkingIndicator** — slowed to 500ms tick, removed live elapsed counter, memory-oriented verbs
- **`scheduleUpdate()` batching** — streaming text deltas coalesced via microtask

### Removed
- 6 dead components (AgentMessage, UserMessage, ChatMessage, StreamingText, Separator, CodeBlock)
- 2 unused npm dependencies (ink-spinner, ink-text-input)
- Fake `/kill` and `/broadcast` slash commands from AGENTS.md (were never implemented)

### Closed
- 20+ stale tasks verified and completed (TUI features, agent bugs, CLI items that were already done)

## [0.1.3] - 2026-03-29

42 commits. Monorepo conversion, full agent TUI rebuild, multi-agent coordination, provider system, and cross-platform fixes.

### Added
- **pnpm monorepo** — converted to `packages/cli`, `packages/agent`, `packages/vscode` with pnpm workspaces and turbo build pipeline
- **Dual-mode TUI** — Tab toggles between Chat mode (LLM conversation) and Menu mode (navigable phren memory browser with project/finding/task views)
- **Multi-agent system** — agent spawner with `/spawn` and `/agents` commands for parallel sub-agent coordination
- **Rich input editing** — full readline-style keybindings: Ctrl+A/E (home/end), Ctrl+U/K (kill line/forward), Ctrl+W (kill word), Left/Right arrow cursor movement, Alt+Left/Right word jump, Delete key, cursor position tracking within input line
- **Tab completion** — slash command completion (`/mo` + Tab shows `/model`, `/mode`; `/mod` + Tab completes to `/model`) and file path completion in bash mode with longest-common-prefix partial completion and directory `/` suffix
- **Input history** — Up/Down arrow recalls previous inputs with saved-input restore
- **Bash mode** — `!` prefix or `!` at empty prompt enters shell mode; supports `cd`, command execution with 30s timeout, progressive Ctrl+C exit
- **Interactive model picker** — `/model` command with reasoning level slider (low/medium/high), live model switching that swaps provider and regenerates system prompt mid-session
- **Provider management** — `/provider` command, `/model add|remove` for custom model registry, Codex provider (gpt-5.3-codex via chatgpt.com API)
- **Permission UX** — three-tier permissions (suggest/auto-confirm/full-auto) with Shift+Tab cycling, fill-level icons, `--yolo` flag for full-auto
- **Inline diff preview** — edit_file and write_file tool calls show color-coded inline diffs in the TUI
- **Thinking animation** — subtle sine-wave color interpolation between phren purple and cyan, elapsed time counter
- **Syntax highlighting** — code blocks in agent responses rendered with language-aware highlighting
- **Startup art** — ASCII brand art with version, provider, project, cwd, and permission mode at launch
- **Web search and fetch tools** — `web_search` and `web_fetch` tools for agent internet access
- **`phren_add_task` tool** — agent can create phren tasks directly
- **Privacy scrubbing** — agent scrubs sensitive data before sending to LLM providers
- **DECSTBM scroll regions** — proper terminal scroll region management so content scrolls naturally above the fixed input bar, with resize handler
- **Integration test harness** — agent loop integration tests with mock provider

### Changed
- **TUI architecture** — unified `runTurn` with hooks pattern replaces duplicated agent loop; streaming text rendered immediately instead of buffered until newline
- **Input layout** — Claude Code-style bordered input bar: separator/input/separator/permissions/blank at bottom of terminal
- **System prompt** — assertive prompt that tells the LLM permissions are handled by the system; includes model info for self-awareness
- **Default permissions** — suggest mode by default (was auto-confirm); agent never asks user for permission (system handles it)
- **Icon set** — fill-level permission icons (empty/half/full circle), arrow tool indicators, hollow spinner for pending operations
- **Dead code cleanup** — -131 lines removed in simplification sweep
- **Top 5 tech debt** — architecture assessment and targeted refactoring of worst debt areas

### Fixed
- **MCP entrypoint path** — `resolveEntryScript()` and VS Code `runtimeConfig.ts` pointed to nonexistent `mcp/dist/index.js`; fixed to `dist/index.js` matching actual package structure. All install scenarios now find the entrypoint directly instead of falling through to slow npx fallback
- **Windows VS Code onboarding** — `spawn()` in `onboarding.ts` now uses `shell: true` on Windows so `.cmd` executables (npx.cmd) work correctly
- **Windows npx cache discovery** — VS Code `runtimeConfig.ts` now checks `%APPDATA%/npm-cache/_npx/` and `%LOCALAPPDATA%/npm-cache/_npx/` on Windows instead of hardcoded `~/.npm/_npx/`
- **35 audit fixes** — security hardening, streaming edge cases, agent loop error handling, TUI rendering glitches, memory context injection
- **Config test** — default permission mode in test fixtures updated to match new suggest default
- **Child entry bug** — fixed agent child process entry point resolution
- **Version interpolation** — dynamic version display from package.json instead of hardcoded string
- **Tab-back newline** — eliminated spurious newline when returning from menu mode to chat mode
- **`phren agent --help` crash** — fixed crash when running help outside of TUI context
- **Prompt pinning** — input prompt stays pinned to bottom of terminal regardless of output volume
- **`cd` in bash mode** — properly changes process.cwd() with path resolution and `~` expansion
- **Codex provider** — removed unsupported `max_output_tokens` parameter; default model set to gpt-5.3-codex
- **Streaming** — text deltas written immediately for real-time feel; thinking timer cleared on first delta
- **Permission toggle** — Shift+Tab updates bottom bar in-place without scrolling output

### Security
- **Shell command hardening** — bash mode commands run with explicit timeout, separate stdio pipes, and cwd isolation
- **Input sanitization** — agent input validated before processing; no raw eval or template injection paths
- **Privacy scrubbing** — sensitive patterns scrubbed from context before LLM calls
- **Permission model** — suggest mode default ensures tool calls require explicit approval unless user opts into auto modes

## [0.0.53] - 2026-03-28

### Added
- **Focus mode** — click a project node in the fragment graph to isolate its subgraph. Everything outside fades to ~10% opacity. Click again to unfocus, or press Escape.
- **Semantic zoom** — zoomed out shows only project nodes; zoom in to reveal findings/tasks; zoom further for fragments. Progressive detail like a map.
- **Neighborhood drag** — dragging a node applies soft 15% spring pull on direct connections. Release to spring back.
- **Store filter** — filter graph by store (primary, team-shared, team-private) via dropdown in Filters panel. Each node tagged with its source store.
- **Store subscription** — `phren store subscribe/unsubscribe` CLI commands to filter which team store projects are visible.
- **Store chip in popover** — node detail popover shows which store a node came from.

### Fixed
- **Team store routing** — 40+ bugs fixed across all MCP tools, CLI, shell TUI, session tools, governance, and data layer. All project reads/writes now resolve the correct store.
- **ESM require() bug** — agents used `require()` in ESM modules which silently failed; converted to static imports.
- **"Never synced" display** — VS Code store groups now show actual git commit timestamps instead of "never synced".
- **Orphan removal** — projects no longer disappear when tasks filter is unchecked.
- **Topics layout** — filter panel topics now use 2-column grid instead of single column.
- **Entity size cap** — fragment nodes capped at 5px radius (ambient, not dominant).

## [0.0.51] - 2026-03-28

### Fixed
- **Team store profile bug** — `getProjectDirs(store.path, profile)` silently returned `[]` for non-primary stores (team stores have no profile YAML). Fixed in `buildGraph`, FTS5 `refreshStoreProjectDirs`, `listAllProjects`, `findProjectInStore`. Web UI graph went from 234 to 364 nodes.
- **MCP tool store routing** — `complete_task`, `remove_task`, `update_task`, `tidy_done_tasks`, `get_tasks`, `auto_extract_findings`, and `get_contradictions` now use `resolveStoreForProject()` instead of hardcoded primary store path. Team store tasks and findings are no longer invisible or written to the wrong location.
- **`export_project` store resolution** — now correctly reads from team stores when exporting team-owned projects.
- **Topic config store resolution** — `get_config`/`set_config` topic domain now resolves team store projects.
- **Web UI findings endpoint** — `/api/findings/:project` now uses `resolveProjectBasePath()` to find team store projects.
- **`readTasksAcrossProjects` federation** — now aggregates tasks from primary + all team stores (used by web UI Tasks view and `get_tasks` without project filter).

### Added
- **VS Code: review queue per-project grouping** — review queue items grouped by project with conflict/review counts, sorted conflicts-first.
- **VS Code: fragment graph ambient animation** — transparent canvas overlay with drifting particle system using `requestAnimationFrame`, reads `--accent` CSS variable.

## [0.0.47] - 2026-03-28

### Changed
- **Biome replaces ESLint** — switched from `@typescript-eslint/eslint-plugin` + `@typescript-eslint/parser` + `eslint` (3 packages) to `@biomejs/biome` (1 package). Enables TypeScript 6 support, 42ms lint vs multi-second eslint runs. Same rules: `noUnusedVariables`, `noUnusedImports`, `noExplicitAny`.
- **TypeScript 6** — `typescript@^6.0.2` now works with the build toolchain (esbuild + biome).
- **Release parity**: bumped core npm package to `0.0.47`.

## [0.0.46] - 2026-03-28

### Added
- **Team stores documentation** — README, FAQ, llms-install, llms-full.txt, llms.txt, architecture.md all updated with team store setup, CLI commands, and multi-store data flow diagrams.
- **docs.html Team Stores section** — dedicated section with store roles table, CLI examples, write routing, git sync explanation, and setup walkthrough. Team commands added to CLI reference. `store_list` MCP tool documented.
- **docs/index.html** — "Team knowledge, shared" feature card added.
- **`phren status` store info** — shows store count, per-store name/role/sync/remote/path status.
- **`phren doctor` store checks** — validates stores.yaml, per-store path existence, .git directory.
- **Main help text** — `phren --help` now lists store/team commands. Topics include `stores` and `team`.
- **architecture-team-stores.md** — implementation status table (Phase 1 complete, Phase 2 90%, Phase 3 40%).

## [0.0.45] - 2026-03-28

### Fixed
- **Multi-store FTS5 index** — `buildIndex` now aggregates project dirs from all stores (primary + team + readonly). Team store projects are now searchable via `search_knowledge` and visible in hook-prompt context injection.
- **Project detection across stores** — `detectProject` scans all stores, checking each store's `phren.project.yaml` for source path matching. Working in `~/projects/forge` now correctly detects the project even when it's claimed by a team store.
- **Pull-only sync enforcement** — Stop hook now checks `store.sync === "pull-only"` before committing/pushing, ensuring private stores configured for manual-only push are never auto-synced.
- **Windows CI** — Fixed `PHREN_FEDERATION_PATHS` splitting on `:` which broke Windows drive letters. Now uses `path.delimiter`.

## [0.0.44] - 2026-03-27

### Added
- **Team stores Phase 2** — full writable team stores. `phren team init`, `phren team join`, `phren team add-project` CLI commands for creating, joining, and managing shared knowledge repos.
- **Write routing via project claims** — `resolveStoreForProject()` checks store `projects[]` claims before defaulting to primary. Once a project is claimed by a team store, writes route there automatically.
- **Per-store git sync** — Stop hook now commits and pushes team store changes (journal/, tasks.md, truths.md). Session start pulls all stores.
- **`get_truths` MCP tool** (53 tools total) — dedicated retrieval of all pinned truths for a project.
- **`phren truths <project>` CLI** — list pinned truths from the terminal.
- **VS Code extension truths category** — "Truths" tab with pin icon in the project tree, backed by `get_truths` MCP tool.
- **Truths in `get_project_summary`** — project summary now shows pinned truths section and includes `truthsPath` in response data.
- **Store routing for all write tools** — `supersede_finding`, `retract_finding`, `resolve_contradiction`, `edit_finding`, `remove_finding`, and `pin_memory` now respect store-qualified names and project claims.
- **Multi-store `push_changes`** — syncs team stores after primary, with pull-rebase retry.

### Changed
- **Install messaging** — all docs, README, doctor messages now recommend `npx @phren/cli init` over `npm install -g`. No sudo needed on Linux/Mac.
- **Truths always-inject** — removed `LIMIT 1` on canonical prepend, added dedup so truths are reliably injected for the detected project.
- **Truths docs accuracy** — API reference, FAQ, and llms-install updated to describe actual always-prepend behavior instead of vague "always injects" claim.
- **Release parity**: bumped core npm package to `0.0.44` and VS Code extension to `0.5.15`.

## [0.0.43] - 2026-03-25

### Fixed
- **Temp-root project detection**: init/onboarding no longer treats the shared OS temp root as a tracked project just because a stray `AGENTS.md` exists under `os.tmpdir()`. Temp repos and first-run onboarding now behave correctly.
- **Session expiry correctness**: stale session cleanup now expires ended sessions from `endedAt` instead of `startedAt`, so long-running sessions do not disappear immediately after they finish.
- **Session provenance isolation**: finding/session attribution no longer falls back to an unrelated active session from another project.
- **VS Code GitHub issue creation**: the extension's "Create GitHub Issue" flow now maps to a supported `update_task({ create_issue: true })` path and links the created issue back onto the task.
- **Public release drift**: install/runtime copy, docs site content, starter templates, and packaged guidance were normalized around `@phren/cli`, 52 MCP tools, Node 20+, and the live lifecycle hook surface.

### Changed
- **Claude hook defaults**: `PostToolUse` is now enabled by default when Claude hooks are enabled, matching the documented lifecycle model.
- **Task checkpoint snapshots**: session handoff snapshots now collect git status from the tracked project source path instead of the process cwd.
- **Release parity**: bumped the core npm package to `0.0.43` and the VS Code extension package to `0.5.14` for this release cut.

## [0.0.42] - 2026-03-24

### Added
- **Team store writes** — `add_finding` and `add_task` accept store-qualified names (`team/forge`) and route writes to the correct store
- **Append-only journal** for team stores — writes go to `journal/YYYY-MM-DD-actor.md`, no merge conflicts
- **`phren promote`** command — copy a finding from personal to team store
- **`phren store activity`** — cross-store timeline of recent team findings
- **Multi-store `list_projects`** — aggregates projects across all readable stores
- **`get_project_summary`** accepts store-qualified names with filesystem fallback

## [0.0.41] - 2026-03-24

### Added
- **Multi-store registry** (`stores.yaml`) — manage personal, team, and readonly phren stores
- **CLI**: `phren store list/add/remove/sync` commands for store management
- **MCP**: `store_list` tool (52 tools total)
- **Federated search** now uses store registry with `storeName` and `storeId` result tags
- **Per-store sync** in SessionStart and Stop hooks — non-primary stores pulled automatically
- Store-qualified project IDs (`store/project`) with cross-store resolution
- `.phren-team.yaml` bootstrap file support for team store repos
- File-locked registry mutations, read-path validation, path traversal and git injection prevention

## [0.0.40] - 2026-03-24

### Removed
- **Auto-learn synonyms from prompts** — the feature learned conversational noise ("bro", "idk", typos) as synonyms for high-frequency terms, degrading search quality. Manual `phren config synonyms add` still works. Existing garbage `learned-synonyms.json` files should be cleared (`echo '{}' > <project>/learned-synonyms.json`).

### Fixed
- **VS Code extension no longer requires global install** — `phren.installBackend` now runs `npx @phren/cli init` instead of `npm install -g`. Walkthrough merged install + init into a single "Set Up Phren" step. All messaging updated to drop "global install" language.

### Added
- Team stores architecture RFC (docs/architecture-team-stores.md)

## [0.0.33] - 2026-03-22

### Security
- Replace `execSync` with `execFileSync` in govern.ts
- Fix searchFragments VS Code param mismatch (`query` → `name`)
- Add symlink check to `read_skill`
- Validate workflow domain `taskMode`/`findingSensitivity` enums

### Fixed
- Atomic writes for all FINDINGS.md mutation paths (removeFinding, editFinding, removeFindings, writeQueueLines, lifecycle ops)
- Unicode support in FTS5 sanitizer and keyword extraction
- Finding insertion skips archived `<details>` blocks
- Filter retracted/superseded findings from hook-context
- Unbalanced quote handling in FTS5 sanitizer
- Space normalization order in FTS5 asterisk stripping
- addProject cancel when ownership picker dismissed
- MCP startup error no longer leaks stack traces
- Output channel leak in VS Code hooksStatus
- healthTimer stacking in VS Code statusBar
- Unguarded audit log append in governance
- JSON.parse crash in install preferences reader
- Hook config failures now show visible warnings

### Changed
- Extract detached child spawn into `shared/process.ts` helper
- Extract Ollama availability check into `shared/ollama.ts` helper
- Refactor `prepareFinding` from 10 positional params to options object
- Extract magic numbers into named constants
- Remove 8 dead exports from `project-topics.ts`
- Break up `createWebUiHttpServer` into per-route handlers
- Break up tools `register()` functions into per-tool handlers
- Extract sync status, directory walker, RetentionPolicy duplications
- Fix unsafe null type casts in `shared/index.ts`
- Fix as-any casts in `init-update.ts` and `init-fresh.ts`

### Removed
- Delete dead files: `init-migrate.ts`, `init-dryrun.ts`
- Dead code sweep: removed ~100 dead exports, 3 dead files, 3 trivial wrappers, 6 dead PhrenClient methods across 40+ files
- Migrated all Entity→Fragment naming aliases
- Removed unwired RBAC checkPermission scaffolding

### Docs
- Fix 4 stale file paths in AGENTS.md
- Add re-init reminder to `phren update` command

### TODO (review before release)
- Wire up searchFragments and getRelatedDocs in VS Code graph webview, or remove if not shipping graph search from extension

## [0.0.32] - 2026-03-22

### Changed
- **Test suite consolidation**: merged 13 redundant test files (110 → 100), removed ~980 lines of duplicate/trivial tests generated by earlier agent swarms
- **Parallel test execution**: enabled `fileParallelism` in vitest config for ~3x faster test runs
- **Deduplicated memory-ui-extended tests**: consolidated triple-tested auth and repeated GET 401 checks into `it.each` patterns

### Security
- **Shell injection in govern.ts**: replaced `execSync` with `execFileSync` using array arguments
- **VS Code searchFragments param mismatch**: fixed `query` → `name` parameter so graph search actually works

### Fixed
- **VS Code addTask feedback**: wrapped `addTask` command in `withProgress` notification so users see activity during the operation
- **Atomic FINDINGS.md writes**: all finding creation, batch add, supersede, retract, and contradiction resolution now use atomic tmp+rename to prevent corruption on crash
- **FTS5 unbalanced quotes**: strip user-supplied double quotes to prevent silent no-results on queries like `"rate limit`
- **Finding insertion into archived blocks**: date header search now skips `<details>` consolidated sections
- **Hook-context stale data**: filter out retracted and superseded findings before injecting into session context
- **addProject ownership cancel**: dismissing the ownership picker now cancels instead of sending undefined
- **FTS5 asterisk space normalization**: moved space normalization after asterisk stripping to prevent double spaces
- **VS Code output channel leak**: hooksStatus output channel created once at activation, not per-invocation
- **VS Code healthTimer stacking**: clear existing interval before creating a new one in statusBar.initialize()

### Performance
- **saveHashMap optimization**: replaced N `fs.existsSync` calls with Set lookup using known indexed paths
- **getProjectDirs caching**: cached result during buildIndex (was called 3 times per build)

### Removed
- **Brittle tool-registry test**: deleted hardcoded tool-count assertion that broke on every tool change

## [0.0.31] - 2026-03-21

### Security
- **SSRF bypass on DNS failure**: webhook validation now rejects requests when hostname resolution fails instead of falling back to unresolved URL
- **Windows hook command injection**: sanitize environment variable values passed to `cmd /c` hook subprocesses to prevent metacharacter expansion
- **Sync endpoint scope**: memory-ui sync now commits only its own staged files via `git commit --only`, preventing unrelated staged changes from being published
- **Skill file path restriction**: skill-content/skill-save endpoints now enforce `skills/` path segment requirement instead of accepting any file under phren root

### Fixed
- **Graceful shutdown**: MCP server now handles SIGTERM/SIGINT — drains write queue and closes FTS5 database before exit, preventing index corruption
- **rebuildIndex recovery**: if index rebuild fails, server restores previous DB handle instead of staying permanently degraded
- **Write queue overload**: returns structured MCP error response instead of throwing raw exception when queue is full
- **appendAuditLog locking**: replaced ad-hoc lock loop with `withFileLock()` (includes PID liveness checks)
- **24h stale session cleanup**: no longer deletes active sessions — only cleans up sessions that have ended
- **session_start wrong project**: prefers last ended session's project over another client's active session
- **Windows file lock bypass**: stale lock detection on Windows now checks PID via `tasklist` instead of unconditionally treating lock owner as dead
- **Hook error log rotation**: wrapped append+rotate in `withFileLock` to prevent concurrent write loss
- **filterAgentHooks**: no longer deletes entire config file when hooks become empty — preserves other top-level fields
- **Uninstall Codex path**: uses resolved phrenPath consistently instead of falling back to default for Codex cleanup
- **npm uninstall timeout**: added 30s timeout to `spawnSync` calls to prevent indefinite hangs
- **DB/FTS error visibility**: `queryRows` now logs errors via structured logger before returning null
- **buildGraph reindex**: accepts existing DB handle instead of rebuilding the full index on every dashboard request
- **TF-IDF cache collision**: cache key now includes corpus size and token count to reduce collision across different corpora
- **Rebuild race condition**: falls back to stale cache during index rebuild instead of returning empty results
- **Tool registry path**: `getRegisteredTools()` now scans `tools/` subdirectory after source reorganization

### Changed
- **Source reorganized into subdirectories**: 96 files moved from flat `mcp/src/` into 15 logical subdirectories (cli/, tools/, shared/, shell/, init/, ui/, content/, governance/, link/, finding/, core/, skill/, task/, data/, session/)
- **Redundant file prefixes dropped**: `cli/cli-actions.ts` → `cli/actions.ts`, `tools/mcp-search.ts` → `tools/search.ts`, etc. across all subdirectories
- **Complete structured logging migration**: all `process.stderr.write("[phren]...")` diagnostic calls replaced with `logger.debug()` across ~130 files
- **Logger performance**: `findPhrenPath()` result cached after first resolution instead of re-resolving on every log call
- **ESLint cleanup**: removed 44 unused variable/import warnings; added underscore-prefix ignore pattern
- **validate-docs.sh**: removed references to deleted docs files so CI passes
- **Starter template**: added `/phren-profiles` skill, fixed "task" → "tasks" typo
- **Tool registry**: updated module names to match renamed files
- **Test suite**: updated mock paths, API calls, and assertions for tool consolidation and file renames

### Removed
- **Internal decision records** (`docs/decisions/`): 14 ADR files — phren's own knowledge layer handles this
- **Internal spec docs** (`docs/internal/`): 5 spec files
- **Stale docs**: benchmarks, UX spec, platform matrix, versioning, error reporting, reference tiers
- **Deprecated `shellSingleQuote`**: replaced with `shellEscape` directly
- **Empty `mcp/e2e/review-ui.spec.ts`**: placeholder test file removed

## [0.0.30] - 2026-03-21

### Changed
- **Tool consolidation (72 → 51 tools)**: merged singular/plural tools, combined health_check + task tools, consolidated config tools, merged toggle_skill + manage_review_item
- **Progressive tool registration**: tools register progressively instead of all-at-once at startup
- **Removed tier/unlock_tools system**: all tools registered at startup, no gating
- **Fragment graph boost**: wired fragment graph into search ranking for better results
- **Remote LLM fallback**: `auto_extract_findings` now falls back to remote LLM when Ollama is unavailable
- **Structured logging**: migrated PHREN_DEBUG stderr patterns to structured logger across 37 files

### Fixed
- **addTasks scope forwarding** and **removeFindings O(N²) performance**
- **Duplicate logger import** and mismatched closing tag
- **Deduplicated git functions** in tool registry
- **validate-docs**: added 6 missing MCP tools to llms-install.md
- **Code review issues**: tool registry cleanup, doc fixes

### Refactored
- **Split init.ts** into focused modules (1,231 → 183 lines): extracted init-walkthrough.ts, init-npm.ts, init-uninstall.ts
- **Split cli-hooks-session.ts** into focused modules + fixed merge-agent contamination
- **Extracted cli-hooks-git** module
- **ADRs and performance docs** added

### Removed
- **Improvement plan file** (`.plan/improvements.md`) — improvements implemented directly

## [0.0.29] - 2026-03-21

### Added
- **Review queue approve/reject/edit** (MCP + VS Code): 3 new MCP tools (`approve_queue_item`, `reject_queue_item`, `edit_queue_item`) and interactive buttons in the VS Code queue viewer — previously queue items were read-only
- **5 missing VS Code commands**: `configureMachine`, `doctorFix`, `openMachinesConfig`, `sessionStart`, `sessionEnd` now registered in package.json

### Fixed
- **npm preuninstall hook**: `npm uninstall -g @phren/cli` now cleans up hooks, MCP servers, session wrappers, and machine context from all agent config files automatically
- **Newline injection in editQueueItem/editFinding**: strip internal newlines from user input to prevent markdown line injection
- **Input length validation**: MCP queue tool inputs capped at 10,000 chars to prevent DoS via oversized payloads
- **Queue viewer stale panel**: panel now closes after approve/reject instead of showing stale content
- **Silent failure reporting**: reject/edit queue item operations now surface informational notes when FINDINGS.md operations fail

### Changed
- **VS Code tree provider caching**: per-refresh-cycle cache eliminates duplicate MCP calls when expanding tree nodes (was 2x calls per expansion)
- **Startup efficiency**: `listProjects()` called once on activation instead of 3 times
- **Tool count**: 69 → 72 MCP tools

## [0.0.21] - 2026-03-17

### Changed
- **Organic graph layout**: replaced circular ring anchor with shuffled grid + jitter; tighter child node scatter; linLogMode + lower gravity for natural community separation; weak inter-project edges for shared entities
- **Repo cleanup**: removed dead MP4 video, unused demo HTML, redundant example profiles

## [0.0.20] - 2026-03-17

### Changed
- **Graph renderer migrated to Sigma.js v3 + graphology**: replaced custom Canvas2D renderer with Sigma.js v3 and ForceAtlas2 layout; esbuild browser bundle pipeline added
- **Vibrant neon color palette**: high-contrast neon colors; dark pill label backgrounds fix text flickering
- **Node glow and hover effects**: radial gradient halo on hover/selection
- **Phren mascot ported to sigma.js**: PNG sprite with auto-wander, click-to-walk, trail, bob/bounce/idle animations
- **Node dragging**: grab/grabbing cursor; nodes are freely draggable
- **Clickable fragment reference doc chips**: detail panel doc references now search the graph on click
- **Docs hero gif updated**: dark-theme graph walk gif (200 KB, was 2 MB)

### Fixed
- **`graphToViewport` coordinate bug**: was double-transforming positions on high-DPR displays; now reads raw graph attributes directly
- **Memory leaks**: MutationObserver, drag/keyboard listeners, and document click handlers cleaned up in destroy()
- **Double mount() leak**: stopPhrenMascot guard prevents orphaned canvas and RAF loops
- **Deleted node breaks auto-wander**: mascot relocates to random visible node if current node is removed
- **Error handler on graph load failure**: no longer calls getContext('2d') on a div

### Removed
- **Dead `renderGraphPopupScript`** (450 lines): replaced by `renderGraphHostScript` + sigma popover
- **Dead `stageCenter()` function** and unused graph variables from assets template

### Internal
- E2e graph tests fully rewritten for sigma.js (replaced Canvas2D pixel scanning with API calls)
- Parity fixes: tool count 67 to 69 across docs; graph engine description updated in capabilities
- VS Code extension v0.4.4: stale Barnes-Hut comment fixed, wrong asset copy removed

## [0.0.9] - 2026-03-14

### Added
- **CLI task namespace**: `phren task add|complete|remove|update|next|promote|pin|tidy|link|create-issue|reorder` for full task management from the command line
- **CLI finding namespace**: `phren finding add|remove|supersede|retract|contradictions|resolve` for finding lifecycle management from the command line
- **CLI review command**: `phren review [project]` shows review queue items with date, confidence, and text
- **CLI consolidation-status**: `phren consolidation-status [project]` checks if findings need consolidation
- **CLI session-context**: `phren session-context` shows current session state (project, duration, findings added)
- **CLI graph namespace**: `phren graph [--project <n>]` and `phren graph link` for viewing and linking the fragment knowledge graph
- **CLI detect-skills**: `phren detect-skills [--import]` finds untracked skills in `~/.claude/skills/`
- **CLI config synonyms**: `phren config synonyms [list|add|remove]` manages project learned synonyms
- **CLI config project-ownership**: `phren config project-ownership [mode]` sets default ownership for new projects
- **CLI quickstart**: `phren quickstart` for quick init + project scaffold in one step
- **`edit_finding` MCP tool**: edit a finding in place while preserving inline metadata
- **`set_finding_sensitivity` MCP tool**: configure finding capture sensitivity level
- **`/docs` skill**: update and verify all phren documentation surfaces after code changes
- **Graph keyboard navigation**: arrow keys cycle through edges from the current node; Enter walks to the selected neighbor
- **Graph walk animation**: phren character walks to nodes with ease-in-out motion, bounces on arrival, bobs while idle, and leaves a fading trail
- **Graph engine API**: `walkTo(nodeId)`, `onNodeSelect(cb)`, `getNodeAt(x, y)`, `setView(options)`, and `getCurrentNode()` exposed for host integration
- **VS Code finding lifecycle**: type tag and confidence badges shown inline on finding tree items
- **VS Code GitHub task integration**: priority, pinned, and GitHub issue badges shown inline on task tree items

### Security
- **Symlink escape fix**: `safeProjectPath`, hook config paths, and skill file paths now resolve symlinks before checking containment
- **SSRF bypass fix**: blocked IPv6 literals, decimal/hex integer IPs, IPv4-mapped IPv6, and `.local`/`.internal` hostnames in webhook validation
- **File lock race fix**: preference and governance config writes hold a file lock for the full read-modify-write cycle

### Fixed
- **Complete legacy-name rebrand cleanup**: removed all remaining old-name references from code, data markers, citation paths, skill names, and documentation

### Docs
- **MCP tool count synced to 66** across all documentation surfaces
- **CLI commands section expanded** with task, finding, graph, review, and config namespaces
- **Skills listing updated** to include `/docs` skill

## [0.0.8] - 2026-03-15

### Fixed
- **Complete legacy-name rebrand cleanup**: removed all remaining old-name references from code, data markers, citation paths, skill names, and documentation
- Add skill file rename migration to `phren init` for legacy `phren-*.md` normalization in `global/skills/`
- Fix legacy auto-topic markers across all topic reference files
- Fix stale skill names in `AGENTS.md` and `documentation.html`
- Clean stale runtime caches referencing old pre-rebrand paths

## [0.0.7] - 2026-03-15

### Security
- **Symlink escape fix (data-access)**: `safeProjectPath` now resolves symlinks before checking containment, closing a traversal bypass via symlinked dirs inside the phren store.
- **Symlink escape fix (hooks)**: hook config read/write paths are validated after symlink resolution to prevent escape via symlinked config files.
- **Symlink escape fix (skills)**: skill file paths are resolved and re-checked against the store root before any read or write.
- **SSRF bypass fix on webhook validation**: blocked IPv6 literals, decimal/hex integer IPs, IPv4-mapped IPv6 (`::ffff:...`), and `.local`/`.internal` hostnames that could bypass the private-address blocklist.
- **Read-modify-write race fix on preference/config files**: preference and governance config writes now hold a file lock for the full read-modify-write cycle, preventing concurrent agents from clobbering each other's writes.
- **Windows lock liveness**: file lock release now guards `process.kill(pid, 0)` with a try/catch so stale locks are correctly reclaimed on Windows where the syscall throws instead of returning false.

### Fixed
- **Session artifact paths**: session marker and noticed-file paths used wrong subdirectory in several hooks; corrected to use `runtimeFile`/`sessionMarker` helpers consistently.
- **Unclosed `<phren-notice>` tag**: hook-prompt injected an opening tag without a closing tag when consolidation notice was appended; now properly wrapped.
- **Finding count regex**: consolidation threshold detection regex failed to count findings preceded by multi-space indentation; updated to match any leading whitespace.
- **Duplicate condition in `parseProjectOwnershipMode`**: two branches tested the same string literal; second branch now tests the correct ownership mode value.
- **Unhandled exception in `add_finding`**: `findingSensitivity` guard could throw when policy file was absent; wrapped in try/catch with graceful fallback.
- **Unhandled exception in `manage_project` rollback**: directory rename rollback threw on Windows paths with trailing separators; normalized before rollback.
- **Missing error fields in `ok:false` responses**: four tools (`toggle_hooks`, `set_index_policy`, `set_workflow_policy`, `set_retention_policy`) returned bare strings instead of `{ ok, error }`; corrected to structured response.
- **`URIError` crash in `get_memory_detail`**: decoding a malformed `mem:` URI threw uncaught `URIError`; now caught and returned as a structured error response.
- **Session diff wrong filename and cumulative count**: `session_start` diff read `FINDINGS.md` with wrong case on case-sensitive filesystems and accumulated counts across calls; fixed filename lookup and reset count per call.
- **`remove_custom_hook` empty string deleting all hooks**: passing `command: ""` matched every hook entry; empty string is now treated as "no command filter" only when the parameter is omitted, not when explicitly empty.
- **`session_start` reading from Queue instead of Active**: active task injection pulled from the Queue section; corrected to read the Active section.
- **Pagination range math in `get_tasks`**: off-by-one in slice bounds caused the last item of a page to be omitted; corrected upper bound.
- **Sync false positive**: `git add` with a pathspec pattern conflicted with `.gitignore` entries and reported a non-zero exit as a sync failure; now uses `--ignore-errors` and filters output.
- **`import_project` orphan dir on non-overwrite failure**: if import was aborted because the project already existed, the partially created directory was left on disk; now cleaned up on early exit.
- **Unclosed `<phren-error>` tag**: error injection in hook-prompt left an unclosed tag when the error was the last injected block.
- **`remove_custom_hook` silent `ok:true` when nothing removed**: tool returned success even when no hook matched the filter; now returns `ok:false` with a descriptive message when `removed === 0`.
- **`writeProjectHookConfig` stale read outside lock**: function read the config file before acquiring the write lock, creating a TOCTOU window; read moved inside the lock.
- **`toggle_hooks` inconsistent write pattern**: some branches wrote directly to the config object while others rebuilt it from scratch, causing partial updates; normalized to a single consistent write path.

### Added
- **Graph explorer: keyboard navigation**: arrow keys cycle through edges from the current node; Enter walks to the selected neighbor.
- **Graph explorer: phren character walk animation**: phren walks to nodes with ease-in-out motion, bounces on arrival, bobs while idle, and leaves a trail that fades.
- **Graph explorer: correct spawn position**: phren character now spawns at the initial focused node position rather than the canvas origin; render loop kept alive between navigations.
- **Graph engine API**: `walkTo(nodeId)`, `onNodeSelect(cb)`, `getNodeAt(x, y)`, and `getCurrentNode()` exposed for host integration (VS Code extension, web UI).
- **Legacy hidden-directory migration path**: `phren init` detects the pre-rebrand hidden directory and offers a non-destructive migration to `~/.phren`.
- **`documentation.html`**: full 1500-line documentation site with 9 sections (Getting Started, Concepts, Configuration, CLI Reference, Skills, Hooks, Multi-machine, MCP Tools, Graph Engine API), sticky sidebar, scroll-spy active state, and floating mobile TOC.

### Changed
- **Docs site hero**: CTA restructured; "Private markdown. Git-backed. No database." promoted to hero subtitle. "How it works" step 3 rewritten for clarity.
- **Docs site layout**: agent carousel replaced with static grid; skills grid expanded; hero filing cabinet animation added (phren interacts with cabinet).
- **Docs site bookshelf animation**: personality pass, confused tilt on idle, reading glow, happy wiggle on completion.
- **Docs site nav icon**: breathing idle animation, wobble on hover, pop on click.
- **Docs site character direction**: phren faces right in all three placement contexts (hero, how-it-works, footer).
- **Web UI color palette**: amber CSS tokens applied across all web UI surfaces.
- **VS Code task tree**: priority, pinned, and GitHub issue badges shown inline on task tree items.
- **VS Code finding tree**: type tag and confidence badges shown inline on finding tree items.
- **VS Code status bar**: colors now use VS Code theme tokens (`--vscode-statusBar-*`) instead of hardcoded values.
- **VS Code queue viewer**: notice reframed with contextual description of each queue section.
- **Docs site CSS**: `--card-bg` variable defined, `reveal-delay-4` added, dead rules removed, `agent-card` class extracted, SMIL animations respect `prefers-reduced-motion`.
- **`documentation.html` mobile nav**: floating TOC button with drawer overlay for small viewports.

### Docs
- **Full parity audit**: MCP tool count synced to 65 across `mcp/README.md`, `docs/llms.txt`, `docs/llms-full.txt`, `docs/llms-install.md`, `docs/architecture.md`, `docs/faq.md`, `AGENTS.md` (7 files).
- **README rewrite**: problem-first description; inline descriptions added to Architecture and Contributing links.
- **VS Code extension README**: expanded from 5 commands to all 31 commands, split into Command Palette (16) and Sidebar/Context Menu (15) tables; new feature callouts added.
- **Graph Engine API section**: added to `documentation.html` after MCP Tools with all 5 methods, keyboard nav reference, and code example.
- **9 accuracy corrections**: `--ownership` valid values, "three" → "four" lifecycle points, `PostToolUse` added to Claude hooks lists, `search_knowledge` expanded from 4 to 9 params, "memory queue" → "review queue" in `AGENTS.md`, `mcp/README.md` references `documentation.html`, "insight" → "unit of knowledge" in Concepts.
- **New retrieval behaviors documented** in `docs/llms-full.txt`, `docs/llms-install.md`, and `mcp/README.md`: lifecycle penalties, FTS stripping, decay resistance, auto-tagging, session context diff, snippet dedup, session momentum.

### Internal
- **23 new tests**: path escape guards (symlink traversal, null byte, separator injection), SSRF blocklist (IPv6, decimal/hex IPs, mapped addresses), `manage_project` rollback cleanup, bulk task error field shape.
- **1825 total tests, all passing.**
- **Dead code removed**: unused exports in `shared.ts`, `mcp-config.ts`, `mcp-ops.ts`, and `mcp-memory.ts` pruned.
- **Unsafe cast removed**: `withWriteQueue` in `index.ts` now uses a proper type assertion instead of `as any`.

## [0.0.5] - 2026-03-14

### Added
- **Finding type decay**: 11 finding types (`[decision]`, `[pattern]`, `[pitfall]`, `[observation]`, `[bug]`, `[workaround]`, `[tooling]`, `[context]`, `[anti-pattern]`, `[tradeoff]`, `[architecture]`) with per-type decay rates. Decisions never decay. Observations expire in 14 days.
- **Citation-modified check**: if a cited file changed after a finding was written, confidence drops 30%.
- **Query correlation learning**: opt-in (`PHREN_FEATURE_QUERY_CORRELATION=1`) tracks which queries lead to useful findings and boosts recurring patterns.
- **Auto-tagging heuristics**: findings without explicit type tags get auto-detected from content ("We decided..." becomes `[decision]`).
- **Keyword glow on landing page**: 9 concept colors (findings, fragments, tasks, truths, skills, sessions, hooks, machines, projects).
- **Agent carousel animation**: tool names animate across the compatibility section.
- **VS Code extension section** on landing page.
- **Configurability section** on landing page (hooks, sensitivity, token budget, trust/decay, sharing, storage).

### Changed
- **Renamed**: `canonical_memories.md` → `truths.md`. Pin a truth, not a canonical memory.
- **Renamed**: `MEMORY_QUEUE.md` → `review.md`. Review queue, not memory queue.
- **Renamed**: "entity" → "fragment" across all user-facing text, docs, and VS Code extension.
- **Renamed**: "governance" → "config" in user-facing docs.
- **Review queue is read-only**: removed stale approve/reject/edit actions from VS Code and current docs so all surfaces match MCP/web/shell behavior.
- **Landing page overhaul**: new pixel-art phren assets, hero rewrite ("Claude remembers you. Phren remembers your work."), neutral voice (no "he/his"), 23 CSS contrast fixes, mobile breakpoints, WCAG accessibility.
- **README rewrite**: concise, engaging, teaches all 6 core concepts.
- **GitHub repo renamed**: previous repo name → `alaarab/phren`.

### Breaking
- `canonical_memories.md` → `truths.md`. Old files are not read.
- `MEMORY_QUEUE.md` → `review.md`. Old files are not read.
- "entity" → "fragment" in all tool names and docs.

## [1.33.0] - 2026-03-12

### Added
- **Finding lifecycle controls**: findings now carry normalized lifecycle status metadata, with explicit lifecycle tools to supersede, retract, and resolve findings instead of only replacing text in place.
- **Finding provenance tracking**: each finding now stores a `source` field so ingestion paths are auditable across `human`, `agent`, `hook`, and `extract` origins.
- **Finding impact scoring**: impact now tracks passive surfacing frequency and applies a decay-resistance boost to keep repeatedly-useful findings from fading too quickly.
- **Cross-session task checkpoints**: task state now auto-snapshots and feeds resumption context when a new session starts.
- **Adaptive init**: `phren init` now infers project domain, topics, and reference structure from repo content before falling back to manual selection.
- **Adaptive topics**: topic suggestions can now be inferred from project content and pinned when they should remain canonical.
- **Adaptive synonym expansion**: project-specific synonym mappings are now learned from local usage patterns and fed back into retrieval.
- **Storage location choice in init**: onboarding now supports global, per-project, or custom storage root selection.
- **Per-agent memory scopes**: spawned agents can operate on scoped memory views instead of always inheriting full project context.
- **VS Code extension onboarding and lifecycle commands**: extension flow now supports guided auto-install onboarding, uninstall command support, and release/publish readiness updates.

### Changed
- **Lifecycle-aware retrieval ranking**: search ranking now factors finding lifecycle state so active and trusted findings outrank superseded or retracted entries.
- **Consolidation keeps lifecycle history**: consolidation now preserves finding status transitions/history rather than flattening lifecycle state.
- **Reference indexing is freeform**: any file under `reference/` is now indexed (not only a constrained document set).
- **Settings tab overhaul**: web UI settings are now findings-first and integrations are merged into a single coherent configuration surface.
- **Init UX polish**: onboarding now uses richer inquirer menus, improved terminal colors, and updated branding/wording across prompts.

### Fixed
- **First-run onboarding gaps**: improved prompting for untracked project registration and hardened early-session web UI reliability.

### Docs
- **Comprehensive docs sync**: public docs were fully updated for the current 60-tool MCP server and new onboarding/retrieval behaviors.

### Internal
- **Graph data-model cleanup**: removed `GROUP_CONCAT` dependency from graph reads and standardized stable IDs for graph-linked records.

## [1.32.2] - 2026-03-11

### Fixed
- **CSP hardening**: Migrated 50+ inline event handlers to `addEventListener` with data attributes; added per-request nonce-based `Content-Security-Policy` header (no more `unsafe-inline`).
- **FTS index debounce**: Skip expensive index rebuilds if rebuilt within last 5s (configurable via `PHREN_INDEX_DEBOUNCE_MS`).
- **Circular dependency**: Broke `utils.ts` ↔ `shared.ts` import cycle by importing directly from `phren-paths.ts`.
- **Path traversal defense**: `safeProjectPath` now walks up to deepest existing ancestor for symlink resolution, catches escapes even for non-existent leaf paths. Null byte and separator checks added.
- **Fragment detection expansion**: 5 new patterns (versions, env vars, file paths, error codes, ISO dates) in `EXTRA_ENTITY_PATTERNS`.
- **Error code regex tightened**: Now requires numeric suffix (TS2345, E0001) to avoid false positives on common words.

### Added
- **93 new tests**: `phren-core.test.ts` (41 tests) and `content-dedup.test.ts` (52 tests) covering fragment extraction, dedup logic, secret scanning, coref resolution.

## [1.32.1] - 2026-03-11

### Added
- **Session history**: `session_history` MCP tool lists past sessions and drills into a specific session to see all findings and tasks created during it. `phren sessions [id]` CLI command and a Sessions tab in the web UI provide the same browsing capability.
- **`GET /api/sessions`** web UI endpoint for session listing and detail with project filtering.

## [1.32.0] - 2026-03-11

### Added
- **Finding sensitivity levels**: four-level knob (`minimal`, `conservative`, `balanced`, `aggressive`) controls how aggressively Phren captures findings and auto-captures session insights. Configurable via `phren config finding-sensitivity`, VS Code settings (`phren.findingSensitivity`), and written to `.config/policy.json` for the MCP server to read.
- **Dedup via response**: `add_finding` now returns Jaccard similarity candidates alongside the saved finding instead of making a separate LLM call. Zero extra API cost for live duplicate detection. The active agent evaluates candidates directly.
- **Domain-neutral fragment detection**: fragment extraction now learns fragment patterns adaptively from each project's own findings instead of matching against a hardcoded web-dev vocabulary. Reduces false positives on non-web projects.
- **Stack-ranked task priorities with gravity**: tasks now carry a numeric rank instead of `high`/`medium`/`low`. Inactive tasks sink over time via a gravity function so the top of the list stays actionable without manual triage.
- **Progressive task model**: tasks are created as execution happens rather than planned upfront. Findings auto-link to the currently active task so context is preserved without extra MCP calls.
- **`phren task reorder`** CLI command for manually adjusting task rank.
- **`phren config proactivity`** CLI command to get/set the proactivity level from the terminal.
- **Intent-aware auto task mode**: task-mode `auto` now reads code-change context (modified files, branch name) to infer intent and suppress task creation when the user is in a maintenance or review flow. Suppression patterns are configurable.
- **Finding supersession annotations**: `add_finding` appends `<!-- phren:superseded_by "..." DATE -->` to the old finding and `<!-- phren:supersedes "..." -->` to the new one when a near-duplicate is replaced. Contradicting findings get `<!-- phren:contradicts "..." -->`. `get_findings` filters superseded entries by default; pass `include_superseded: true` to include them. VS Code tree view shows distinct icons for superseded (`lightbulb-autofix`), conflicting (`warning`), and potential-duplicate (`issue-opened`) findings.
- **VS Code `phren.findingSensitivity` setting**: dropdown with per-level descriptions; writes `findingSensitivity` to `.config/policy.json` on change and shows an info notification.
- **VS Code `potentialDuplicates` tree indicator**: findings returned with potential-duplicate candidates from `add_finding` show an `issue-opened` icon and `"(possible duplicate)"` description in the explorer tree, with the first candidate in the tooltip.
- **Capability registry**: internal registry documents which features are implemented across all four surfaces (CLI, MCP, VS Code, web UI) with handler cross-references.
- **Task negation pattern detection**: phrases like "don't add a task" or "no task needed" suppress automatic task creation in `auto` mode.

### Changed
- **Semantic dedup and conflict settings are batch-only**: `phren.semanticDedup` and `phren.semanticConflict` now explicitly apply only to offline maintenance commands (`phren maintain consolidate`, `phren maintain extract`). Live dedup during `add_finding` uses the active agent, no extra API call. VS Code notifications and setting descriptions updated to reflect this.
- **`phren.llmModel` description clarified**: model selector now says "Model for offline phren operations. Live dedup uses the active agent instead."
- VS Code cost-warning notifications for expensive models now say "for offline batch operations" instead of "for yes/no dedup."

### Fixed
- **Renamed `review-ui` to `web-ui`** in all user-facing docs, source comments, and CLI references. No backward-compat alias. Affected files: `AGENTS.md`, `docs/faq.md`, `README.md`, `docs/governance.md`, `mcp/src/memory-ui-assets.ts`, `vscode-extension/src/graphWebview.ts`.
- Removed all remaining backward-compatibility aliases from prior renames.
- Fixed test suite race condition via vitest `globalSetup`. Parallel test files no longer share mutable global state across workers.
- VS Code: dead settings (`proactivity`, `autoExtract`, `autoCapture`, `taskMode`, `hooksEnabled`, `semanticDedup`, `semanticConflict`, `llmModel`) now correctly write to preference files via `syncSettingsToPreferences` on every change.

### Internal
- `childFindings` serialization fix (pending integration with mcp-dev branch).
- Code-change context detection feeds intent signals to the proactivity engine without requiring explicit user annotation.

## [1.31.1] - 2026-03-12

### Added
- **CLI task commands**: `phren task add`, `phren task complete`, `phren task update` for managing tasks from the terminal.
- **CLI finding commands**: `phren finding add`, `phren finding remove`, `phren finding list` for managing findings from the terminal.
- **CLI config command**: `phren config task-mode` to set the task workflow mode.
- **`phren web-ui`**: renamed CLI command for the web UI (was `review-ui`).
- **`phren task list`** and **`phren finding list`** subcommands.
- **VS Code extension commands**: Add Task, Complete Task, Remove Finding, Pin Memory, and Search History added to the command palette.
- **Web UI Tasks tab**: full task browser with project and section filters.
- **Web UI Settings dashboard**: proactivity level, task mode, and hooks status visible and configurable from the web UI.
- **`health_check` MCP tool** now returns `proactivityLevel` and `taskMode` in its response.

### Changed
- Renamed "Review UI" to "Web UI" across all surfaces: types, functions, filenames, docs, and tests.

### Fixed
- `task` and `finding` CLI namespaces were registered in `CLI_COMMANDS` but not listed, so help output and shell tab-completion missed them.

## [1.29.1] - 2026-03-11

### Changed
- `tasks.md` is now the canonical task file across the runtime, starter projects, review UI, and docs. The legacy `tasks.md` starter files were removed and task-file guidance now points at `tasks.md`.
- Install and onboarding guidance now treats `phren` as the real user-facing command after `npm install -g @alaarab/phren`, instead of steering people toward `npx phren`.
- Projects can now define their own archive topics via `topic-config.json`, with managed topic docs under `reference/topics/` instead of relying only on generic starter buckets.
- The review UI now surfaces suggested project topics inferred from project language, with flows to adopt, edit, and reclassify managed topic archives.

### Fixed
- Public docs, post-init verification messages, and the bundled review UI template no longer leak `tasks.md` file references or `npx phren` examples in the normal install path.
- Packaging metadata and release docs now reflect the scoped npm package (`@alaarab/phren`) while preserving `phren` as the executable users run.

## [1.28.0] - 2026-03-10

### Changed
- Semantic-search messaging now treats disabled mode as a healthy optional state in CLI status/doctor output instead of something users should feel pressured to enable.
- `phren init` now frames Ollama-backed semantic retrieval as a best fit for paraphrase-heavy or weak-lexical queries, with opt-in prompts that default to off.
- README and environment docs now recommend leaving semantic retrieval disabled when searches are mostly identifiers, filenames, commands, project names, or exact phrases.

### Fixed
- Release hardening tests now skip the recursive `npm pack --dry-run` gate during `npm publish`, which keeps the scripted publish path stable while retaining the check in normal test runs.

## [1.25.0] - 2026-03-10

### Changed
- Whitepaper release workflow now documents `tectonic` as the canonical PDF build path, and the compiled whitepaper was regenerated from the current LaTeX source.
- Whitepaper framing was tightened to read as an architectural and operational paper rather than a novelty-claim research paper: stronger progressive-disclosure rationale, clearer comparison methodology caveats, and more explicit operational tradeoffs.
- The retrieval-complexity table in the whitepaper was resized to fit the two-column layout cleanly without horizontal overflow.

## [1.20.0] - 2026-03-09

### Changed
- Retrieval now retries zero-hit lexical searches with a relaxed FTS query that matches any two salient clauses, then uses bounded lexical rescue before opening the vector gate.
- Overlap scoring no longer truncates long document tokenization to the query-token cap, which fixes false negatives when the relevant terms appear later in large task or findings files.
- Session lifecycle tools now require an explicit `sessionId` or a `connectionId` bound at `session_start`; implicit process-global session fallback has been removed.
- `add_finding` and `add_findings` accept an optional `sessionId` so session metrics can still be updated without relying on global process state.

### Fixed
- Large-corpus cosine fallback no longer fills its candidate set with `ORDER BY RANDOM()`. It now uses deterministic rowid windows after FTS prefiltering, which keeps the fallback reproducible and avoids reintroducing table-wide random-sort cost.
- `session_context` and `session_end` now fail fast when callers omit explicit session identity instead of silently resolving the wrong active session in multi-client MCP processes.
- `@import` resolution now compares imported files against the realpathed `global/` root, which fixes false `symlink traversal` blocks on macOS temp paths and other symlinked phren roots.
- Project-name migration now handles case-only native-memory renames on case-insensitive filesystems by using a temporary hop instead of mistaking the target path for a conflicting duplicate.

### Docs
- README, API reference, LLM install docs, architecture notes, benchmark protocol, and whitepaper were updated to reflect the current lexical-first retrieval design, published benchmark numbers, and explicit session identity contract.

## [1.16.0] - 2026-03-08

### Added
- **RRF hybrid search**: three-tier search (FTS5 + token-overlap + vector embeddings) merged with Reciprocal Rank Fusion. All three tiers run in parallel, results merged by rank.
- **Recency boost**: recent findings rank higher in retrieval (7 days or less: +0.3, 30 days or less: +0.15).
- **Cloud embedding support**: `PHREN_EMBEDDING_API_URL` + `PHREN_EMBEDDING_API_KEY` for OpenAI-compatible embedding endpoints. Works in both hook retrieval and MCP search.
- **`phren projects` CLI**: `phren projects list`, `phren projects add <name>`, `phren projects remove <name>` for managing projects from the terminal.
- **Auto-capture at session end**: `PHREN_FEATURE_AUTO_CAPTURE=1` extracts insights from the conversation transcript at Stop hook. Offered in `phren init` walkthrough.
- **Semantic dedup/conflict in init walkthrough**: `phren init` now prompts to enable `PHREN_FEATURE_SEMANTIC_DEDUP` and `PHREN_FEATURE_SEMANTIC_CONFLICT` when an LLM is configured.
- **`conflicts_with` in `add_finding` response**: MCP response now includes `conflictsWith` field when a conflict is detected.
- **Fragment hints in `add_finding` response**: `detectedFragments: string[]` returned when fragments are auto-extracted from finding text.
- **Automatic fragment extraction**: fragments auto-extracted from finding text on write (backtick-quoted, double-quoted, `<!-- fragment: X -->` annotations).
- **Cross-project contradiction detection**: `PHREN_FEATURE_SEMANTIC_CONFLICT` now scans global + top-2 other projects' FINDINGS.md, not just the current project.

### Fixed
- **Archive data safety**: `autoArchiveToReference()` no longer drops findings when a reference write fails. Only successfully-archived topics are removed from FINDINGS.md.
- **session_start recovery**: fixed lookup that was skipping ended sessions, so `session_start` always returns the most recent summary.
- **Queue approval race**: uses content-based matching instead of unstable positional IDs (M1, M2...).
- **Shared/org docs retention**: `rankResults()` now keeps up to 2 shared/org docs per type even when local docs of the same type exist.
- **TF-IDF cache invalidation**: incremental index updates now invalidate the fallback search cache.
- **Task priority sort**: `work_next_task` now correctly returns highest-priority item (High > Medium > Low > none). `pin_task` now reorders the item to the top of its section.
- **MCP search project synonyms**: `search_knowledge` now passes `project` to `buildRobustFtsQuery()` so project-specific synonyms apply.
- **Per-tool hook disable**: `toggle_hooks(tool=...)` now respected at runtime; disabled tools no longer fire hooks.
- **ESM version fix**: `phren status` now correctly reports version in ESM builds.
- **Uninstall completeness**: `phren uninstall` now removes Copilot/Cursor/Codex configs and wrapper binaries.
- **Embedding cache in hook subprocess**: vector tier now loads the embedding cache on first call in hook subprocesses.
- **callLlm OpenAI routing**: properly routes to OpenAI's API when `OPENAI_API_KEY` is set (was incorrectly sending to Anthropic).
- **Conflict annotation targeting**: uses content + date tag matching instead of unreliable 60-char prefix to find the correct bullet.
- **Bulk `add_findings` semantic gates**: bulk path now runs semantic dedup and conflict checks per-finding (was bypassing them entirely).
- **Manual fragment links in global_entities**: `link_findings` now populates `global_entities` so manual links appear in cross-project fragment discovery.

## [1.15.6] - 2026-03-08

### Added
- `pin_task` MCP tool: pin a task to the top of its section
- `work_next_task` MCP tool: promote highest-priority Queue item to Active
- `tidy_done_tasks` MCP tool: archive old Done items beyond a configurable keep limit
- `get_tasks` now supports `summary:true` for counts-only responses, `limit`/`offset` for pagination, and single-item lookup by ID
- Skills MCP tools: `list_skills`, `read_skill`, `write_skill`, `remove_skill`
- Hooks MCP tools: `list_hooks`, `toggle_hooks`, `add_custom_hook`, `remove_custom_hook`
- Operations MCP tools: `health_check`, `get_consolidation_status`, `list_hook_errors`, `approve_queue_item`, `reject_queue_item`, `edit_queue_item`
- MCP tool count: 29 to 46

### Fixed
- Race condition in session start/index rebuild when multiple agents start simultaneously
- Content and archive file writes now use atomic tmp-then-rename pattern to prevent partial reads
- Task item IDs (bid hashes) now exposed in API responses for stable cross-session references
- `get_tasks` pagination offset applied before limit cap, preventing off-by-one on later pages

### Docs
- README: documented all 46 MCP tools across 10 categories (was missing skills, hooks, and operations sections)
- README: `get_tasks` entry updated with summary, pagination, and ID lookup features
- global/AGENTS.md: added task triage guidance (work_next, pin, tidy)
- Architecture diagram updated with skills, hooks, and operations tool categories

## [1.15.5] - 2026-03-08

### Added
- `global` project appears at the top of the Projects view in the shell. Select it to manage global skills, findings, task, and synonyms just like any other project.

## [1.15.4] - 2026-03-08

### Changed
- Hooks shell view redesigned: now shows lifecycle events (UserPromptSubmit, Stop, SessionStart) with descriptions instead of agent tool names. `a`/`d` toggle hooks globally. Much clearer about what hooks actually do.

## [1.15.3] - 2026-03-08

### Fixed
- Skills shell view: pressing `a` now opens an inline input to name and create a new skill file in-place, instead of showing a terminal command hint

## [1.15.2] - 2026-03-08

### Added
- **Per-project MCP servers**: declare extra MCP servers in `phren.project.yaml` under `mcpServers`. `phren link` merges them into agent config using namespaced keys (`phren__<project>__<name>`)
- **Skills shell view** (`s`): browse and remove per-project skills from the interactive shell
- **Hooks shell view** (`k`): enable/disable hooks per tool from the interactive shell

### Fixed
- Review Queue discard keybinding corrected from `r` to `d`

## [1.15.0] - 2026-03-07

### Added
- **Synonym search**: user-extensible YAML synonym maps at `~/.phren/global/synonyms.yaml` and per-project. Type "throttling", find "rate limit" and "429"
- **Cross-project age decay**: findings from non-active projects scored lower in retrieval to surface current-project context first
- **Per-project skill injection controls**: `phren.project.yaml` lets projects opt out of global skill injection (`skills: false`)
- **Skills CLI**: `phren skills list/add/remove`, manage project-scoped skills from the terminal
- **Hooks CLI**: `phren hooks list/enable/disable`, toggle hook execution per tool (claude/copilot/cursor/codex) from the terminal
- **Skills shell view** (`s`): browse and remove per-project skills from the interactive shell
- **Hooks shell view** (`k`): enable/disable hooks per tool from the interactive shell
- **Per-project MCP servers**: declare extra MCP servers in `phren.project.yaml` under `mcpServers`. `phren link` merges them into agent config using namespaced keys (`phren__<project>__<name>`)
- All npm dependencies updated to latest

### Fixed
- Review Queue discard keybinding corrected from `r` to `d`
- `@types/node` v25 stdin chunk type (`Buffer | string`) handled in hook-prompt reader
- Semantic fallback threshold tightened (0.15 → 0.25) to reduce noise in cross-project injection

### Renamed
- `search_phren` MCP tool → `search_knowledge`
- All `LEARNINGS.md` files migrated to `FINDINGS.md`

## [1.14.0] - 2026-03-07

### Added
- Centralized finding taxonomy constants: `FINDING_TYPES`, `FINDING_TAGS`, `DOC_TYPES` exported from `shared.ts`
- 6 new consistency tests for taxonomy and scoring key stability (1191 tests total)

### Fixed
- Double glob traversal on cold start: `globAllFiles()` helper replaces two independent `globSync()` calls with one pass
- Quality scoring key mismatch: search and hook-injection paths now both key off full document content, so feedback accumulates correctly
- `withFileLock` consolidated into shared-governance version with adapter in data-access.ts preserving `PhrenResult` return contract
- Module-level `ensurePhrenPath()` side effects: all 6 CLI modules now use lazy `getPhrenPath()` getter
- MCP server imports moved to top of `index.ts` (standard ESM convention)
- Stale backward-compat alias docs removed from `link-skills.ts`

### Docs
- Whitepaper: tool count updated from 19 to 29 in all three references
- `docs/architecture.md`: MCP diagram updated to show all 7 tool categories including fragment graph and session management
- `docs/llms-full.txt`: tool count 28 -> 29, added `cross_project_entities`, fixed tag parameter reference
- `AGENTS.md`: updated tool count in Key Files table

## [1.13.6] - 2026-03-07

### Added
- Fragment graph: `search_fragments`, `get_related_docs`, `read_graph`, `link_findings`, `cross_project_fragments` (29 tools total)
- Session management: `session_start`, `session_end`, `session_context` for agents without lifecycle hooks
- `get_memory_detail` for progressive disclosure (Layer 3)
- `add_tasks` bulk MCP tool
- Consolidation lock file to prevent concurrent runs
- `@import` path traversal security check
- CI workflow with `npm publish --dry-run` gate
- TUI shell: confirmation step for Review Queue approve/reject, toggle task items between Active/Queue
- Porter stemming for FTS5 tokenizer
- Hybrid search (cosine fallback) enabled by default
- Local ONNX embedding via @xenova/transformers (no API key required)
- Per-project finding cap with auto-consolidation trigger
- Smooth confidence decay (continuous curve replacing staircase)
- Conversation memory capture (auto-distill conversation turns into findings)
- Cross-project knowledge graph
- Starter template consolidation markers
- Docs: API reference, environment variables, knowledge tiers, versioning, migration guide, benchmark harness
- 1185 tests across 46 test files

### Fixed
- Consolidation lock race condition (now uses atomic file create)
- `buildIndex` timeout timer leak (cleared on success)
- `remove_findings` missing project name validation
- Redundant file re-read after writing FINDINGS.md
- Scroll percentage using wrong denominator in Task view
- Race condition in upsertCanonical (content read outside lock)
- Conflict annotation write uses .tmp-then-rename pattern
- writeQueue counter decrement happens before promise resolves
- computePhrenHash now includes global/*.md and policy files
- Synchronous stdin read in hook-prompt no longer blocks event loop
- "Memory" label inconsistencies (now "Review Queue" everywhere)
- Node engine bumped to >=20.0.0 to match CI matrix
- timing-safe auth token comparison in memory-ui
- push_changes restricted to known file types
- secret scanning expanded (GitHub PATs, Slack tokens, Stripe keys, GCP, npm tokens)

### Changed
- LEARNINGS.md renamed to FINDINGS.md across the project
- `knowledge/` directories renamed to `reference/`
- `add_learning` renamed to `add_finding` (old names still work as aliases)
- shared.ts split into shared.ts, shared-content.ts, shared-governance.ts, shared-index.ts
- shell.ts split into shell-input.ts, shell-view.ts, and core orchestrator
- PhrenResult<T> standardized across all modules

## [1.11.1] - 2026-03-06

### Added
- Bulk MCP operations: `complete_tasks`, `add_learnings`, `remove_learnings` accept arrays and process all items in one call. FTS index rebuilds once at the end instead of per-item.
- Tiered knowledge system: auto-archival moves old LEARNINGS.md entries into `knowledge/{topic}.md` when cap exceeded (default 20 entries).
- Injection budget: `PHREN_MAX_INJECT_TOKENS` env var (default 2000) with priority ordering (learnings > search results > knowledge).
- Task priority filtering: only HIGH/MEDIUM items injected by default, configurable via `PHREN_TASK_PRIORITY`.
- Duplicate learning detection: >60% word overlap check before appending to LEARNINGS.md.

### Fixed
- Telemetry: in-memory buffer with flush after 10 events or process exit (was writing to disk on every call).
- File path consistency: search-history.jsonl moved from `.config/` to `.runtime/`.
- Extraction quality: `cli-extract.ts` now filters out commit-message-style entries.
- Concurrent learning test: test strings "Concurrent learning A/B" triggered duplicate detection because single-char suffixes were filtered out during normalization.
- Template init: recursive subdirectory copy and `{{date}}` placeholder replacement.

### Changed
- MCP tool count: 16 to 19 (added 3 bulk operations).
- Learnings cap default: 20 entries before auto-archive triggers.

## [1.11.0] - 2026-03-06

### Added
- Project templates for `init`: four built-in templates (python-project, monorepo, library, frontend), each with AGENTS.md, LEARNINGS.md, summary.md, and tasks.md. Use `--template <name>` during init.
- `--from-existing <path>` flag on init: bootstrap a phren project from an existing directory that already has an AGENTS.md.
- `@import` syntax in indexed documents: `@import shared/file.md` resolves relative to the phren global directory, with cycle detection and depth cap.
- `knowledge/` directory support: files in a project's `knowledge/` subdirectory are classified as `knowledge` type in the FTS index.
- Task done-section stripping: completed task items (under `## Done`) are excluded from the FTS index to reduce noise.
- Search history: `phren search --history` shows recent searches, `--from-history <n>` re-runs a previous query. History stored in `.runtime/search-history.jsonl`.
- Opt-in telemetry: local-only usage stats (tool call counts, CLI command counts, sessions, errors) stored in `.runtime/telemetry.json`. Disabled by default, enable with `phren config telemetry on`.
- Data portability MCP tools: `export_project` (export as JSON), `import_project` (import from JSON), `manage_project` (archive/unarchive).
- `phren verify` command: post-init verification that checks MCP config, hooks, global files, governance config, FTS index, and hook entrypoint.
- `phren uninstall` command: removes MCP server entries and hooks from all detected agent configs.
- `phren status` command: shows active project, profile, MCP/hooks state, project stats, and telemetry summary.
- CI hardening: GitHub Actions workflow for build, test, and package smoke checks with strict TypeScript unused-symbol gates.
- Schema versioning for governance config files with migration support (`phren maintain migrate governance`).
- Structured error codes in shell and API for more predictable automation handling.
- Dry-run coverage for destructive lifecycle and governance operations.
- OSS contributor docs: `CONTRIBUTING.md`, `SECURITY.md`, and API references.
- Keep a Changelog comparison links for all versions.

### Changed
- MCP tool count: 14 to 16 (added `export_project`, `import_project`, `manage_project`; moved governance tools to CLI-only).
- `search_phren` renamed to `search_knowledge` (old name still works as alias).
- Starter template rewritten with guided tour, day-to-day workflow, and P0/P1/P2 task examples.
- Init success output now mentions agent restart and points to README for a guided tour.
- Shared module split: `shared.ts` split into `shared.ts`, `shared-content.ts`, `shared-governance.ts`, and `shared-index.ts` for maintainability.
- Test count: 296 to 686 tests across 14 test files.
- Whitepaper architecture sections updated, MCP tool count corrected, PDF regenerated.

### Fixed
- Copilot and Cursor hook schema validation (verified working in both agents).

## [1.10.2] - 2026-03-06

### Added
- Release gating and verification upgrades:
  - New GitHub Actions CI workflow (`.github/workflows/ci.yml`) for build/test/package smoke checks.
  - Added strict TypeScript unused-symbol gate in CI (`--noUnusedLocals --noUnusedParameters`).
  - Added `memory-ui` integration tests for approve/reject/edit flows and error handling.
  - Added explicit hooks-mode test coverage in `init.test.ts` and release-gate checks.
- CLI rollout controls via environment flags:
  - `PHREN_FEATURE_AUTO_EXTRACT` (toggle automatic extraction in hook-prompt).
  - `PHREN_FEATURE_DAILY_MAINTENANCE` (toggle detached daily maintenance jobs).
  - GitHub mining safety knobs: `PHREN_GH_TIMEOUT_MS`, `PHREN_GH_RETRIES`, `PHREN_GH_PR_LIMIT`, `PHREN_GH_RUN_LIMIT`, `PHREN_GH_ISSUE_LIMIT`.

### Changed
- Command execution hardening:
  - Replaced shell-string command execution in key lifecycle/save paths with arg-safe `execFileSync` calls.
  - Standardized binary detection on `which`-based checks for safer command probing.
- Docs/site alignment:
  - Restored the previous docs-site landing design and kept whitepaper references in nav/CTA/footer.
  - Updated shell release hardening checklist to reflect completed gates.

### Fixed
- Queue approval policy enforcement:
  - Review queue approve/reject/edit flows now consistently enforce role permissions.
  - Risky queue approvals now require maintainer/admin role consistently across shell and memory UI.
- Input validation:
  - Review queue edit flow now rejects empty replacement text.

## [1.10.0] - 2026-03-06

### Changed
- Minor version bump to `1.10.0` for ongoing shell and memory workflow updates (no 2.0 breaking changes).
- MCP server metadata version aligned to `1.10.0`.

### Fixed
- Publish/install CLI executable reliability:
  - Build now explicitly applies executable mode to `mcp/dist/index.js`.
  - Fresh global installs now consistently expose a runnable `phren` binary in new shells.

## [1.9.0] - 2026-03-06

### Added
- Release hardening gates:
  - Added `mcp/src/release.test.ts` to enforce package/MCP version consistency.
  - Added lifecycle integration coverage for Copilot/Cursor/Codex hook and wrapper parity.
  - Added upgrade-path coverage that converts legacy Claude lifecycle hooks to `hook-session-start` / `hook-stop`.
- New migration tooling for legacy findings:
  - `migrateLegacyFindings` core migration flow in shared layer.
  - New CLI: `phren migrate-findings <project> [--pin] [--dry-run]`.
  - New MCP tool: `migrate_legacy_findings`.
- New indexer completeness controls:
  - Explicit include/exclude and hidden-doc indexing policy via `.config/index-policy.json`.
  - New CLI: `phren index-policy get|set ...`.
  - New MCP tool: `index_policy`.
- Runtime lifecycle health tracking in `.config/runtime-health.json`:
  - Session start, prompt, stop, auto-save, and maintenance status timestamps.

### Changed
- Cross-tool lifecycle parity:
  - Claude/Copilot/Cursor/Codex lifecycle hooks now route through consistent commands:
    - `hook-session-start`
    - `hook-prompt`
    - `hook-stop`
  - Session wrappers now orchestrate the same lifecycle commands for consistent behavior.
- `phren doctor` now validates runtime execution health:
  - lifecycle hook presence
  - wrapper activation in PATH
  - last prompt hook run
  - last auto-save status/result
- Search UX hardening:
  - Added FTS query builder that quotes terms and neutralizes syntax surprises.
  - Search paths now use safe query construction by default.
- `get_tasks` MCP now reads task files directly from disk at call time (no stale startup snapshot behavior).
- `complete_task` now marks moved entries as checked (`[x]`) in `## Done`.
- `init`/`link` now detect newer package versions and offer starter template refresh (`--apply-starter-update`).

### Fixed
- MCP task completion now correctly marks moved tasks as complete (`[x]`) instead of leaving unchecked entries in `## Done`.
- `get_tasks` results now stay consistent immediately after updates because they no longer rely on stale startup index snapshots.

## [1.8.6] - 2026-03-06

### Changed
- Docs site command coverage expanded:
  - Added a dedicated Commands section with day-to-day CLI flows (`init`, `doctor`, memory capture, governance, policy tuning).
  - Added direct nav link to the new Commands section.
- Docs install snippets now use `@latest` for manual MCP JSON examples to reduce stale copy/paste config.

### Fixed
- MCP server metadata version now matches package release (`1.8.6`), removing version drift in tool metadata.

## [1.8.4] - 2026-03-05

### Added
- Governance and quality controls:
  - Truths support via `truths.md` and `pin_memory` (MCP) / `pin` (CLI).
  - Governance queue + audit trail via `review.md` and `.phren-audit.log`.
  - Governance/policy/admin APIs:
    - MCP: `govern_memories`, `memory_policy`, `memory_access`, `prune_memories`, `consolidate_memories`, `memory_feedback`
    - CLI: `govern-memories`, `memory-policy`, `memory-access`, `prune-memories`, `consolidate-memories`, `quality-feedback`
  - Quality feedback loop with usage scoring, reprompt/regression penalties, helpful signal capture, and daily maintenance hooks.
  - Canonical drift locks with auto-restore and conflict queueing.
- Lightweight review UI (`memory-ui`) with accepted/stale/conflicting/recently-used views and one-click approve/reject/edit actions backed by markdown files.
- Role-based memory permissions and policy defaults auto-created at init/link:
  - `.config/access-control.json`
  - `.config/memory-policy.json`
- MCP mode controls:
  - `init`/`link` accept `--mcp on|off` to choose MCP tools vs hooks-only fallback during one-shot setup.
  - New `mcp-mode on|off|status` command toggles MCP integration later without reinstalling.
  - MCP preference is persisted in `.config/install-preferences.json`.
- Expanded MCP auto-configuration beyond Claude/VS Code:
  - New best-effort MCP config writers for Cursor, GitHub Copilot CLI, and Codex.
  - `init`, `link`, and `mcp-mode` now apply MCP mode across all detected tool targets.
  - `uninstall` now removes phren MCP entries from all known tool config paths.
- Memory workflow policy and approval gates:
  - New workflow policy file: `.config/memory-workflow-policy.json`.
  - New CLI command: `memory-workflow [get|set ...]`.
  - New MCP tool: `memory_workflow`.
  - `memory-ui` now enforces maintainer/admin approval for risky queue items (by section or low confidence).
- Retrieval pipeline upgrades:
  - Added hybrid overlap-based fallback when strict FTS misses paraphrased prompts.
  - Added context token budgeting and snippet compaction to cap prompt injection size.
  - Added token usage trace in hook output.

### Fixed
- `remove_learning` now removes an immediately attached `phren:cite` comment, preventing orphan citation metadata lines in `LEARNINGS.md`.
- GitHub data mining now executes `gh` using argument-safe process execution (no shell-string concatenation in `runGhJson`).
- `hook-prompt` daily quality maintenance moved to detached background execution (`background-maintenance`) so prompt hooks stay low-latency.
- MCP runtime in packaged/npx installs now resolves `sql.js-fts5` WASM reliably (fixes server boot failures from invalid local WASM URL resolution).
- CLI `link` path resolution now uses ESM-safe `os.homedir()` import (removes Node `ERR_AMBIGUOUS_MODULE_SYNTAX` runtime failure).
- VS Code auto-detection now includes WSL + Windows user-install paths (`USERPROFILE/AppData/Roaming/Code/User`), including Windows-style `C:\...` path normalization.
- Conflict auto-merge git operations now use argument-safe `execFileSync("git", [...])` calls instead of shell command strings.
- Package version and MCP server version aligned to `1.8.4`.
- README MCP tool and CLI command docs updated to match current implementation.

## [1.8.3] - 2026-03-05

### Added
- Branch-aware retrieval:
  - `hook-prompt` uses task intent, branch tokens, changed files, and local-project preference to rerank/filter injected memory.
  - Injection output now includes a short reason trace (`intent`, file hits, branch hits, branch, changed file count).

## [1.8.2] - 2026-03-05

### Added
- Self-healing setup:
  - New `doctor [--fix]` command with health checks for machine/profile linkage and optional full relink repair.
  - Session-start hooks run `doctor --fix` after pull for continuous setup drift repair.

## [1.8.1] - 2026-03-05

### Added
- Automatic candidate extraction:
  - New CLI command `extract-memories [project]` mines git history and GitHub PR/review/CI/issue signals when `gh` is available.
  - High-confidence candidates are auto-written to `LEARNINGS.md`; lower-confidence items are queued in `review.md` for review.

## [1.8.0] - 2026-03-05

### Added
- Memory trust layer:
  - `add_learning` supports citation fields (`citation_file`, `citation_line`, `citation_repo`, `citation_commit`) and stores citation metadata for saved learnings.
  - Trust filter re-validates citations before injection, skips stale entries, and applies policy-based confidence decay (30/60/90/120 day buckets).

## [1.7.4] - 2026-03-04

### Changed
- MCP tool titles now use `◆ phren ·` prefix for consistent branding in Claude Code's UI (e.g., "◆ phren · search", "◆ phren · save learning", "◆ phren · push")
- Hook output now includes a status line before injected context: `◆ phren · {project} · {n} results`
- Consolidation notice prefixed with `◈ phren · consolidation ready` for visibility
- hook-context output labeled with `◆ phren · {project} · context`

## [1.7.3] - 2026-03-04

### Added
- Consolidation detection: `hook-prompt` now scans LEARNINGS.md files for entries since the last `<!-- consolidated: -->` marker and injects a `<phren-notice>` when a project has 25+ new entries or 60+ days without consolidation (once per session, not every prompt)
- `<details>` stripping in FTS5 indexer: archived entries in consolidation blocks are excluded from search so old superseded learnings don't pollute results
- Updated `/phren-consolidate` skill: marker-aware consolidation, archive to `<details>` block, global promotion rules, chain of `prev:` dates for history

## [1.7.2] - 2026-03-04

### Added
- `list_machines()` MCP tool: reads machines.yaml and returns registered machines with their profiles
- `list_profiles()` MCP tool: reads profiles directory and returns each profile's project list
- SessionStart hook: auto-pulls phren on session start (uses `--rebase` to handle diverged histories cleanly)

## [1.7.1] - 2026-03-04

### Removed
- `/phren-update` and `/phren-learn` skills: redundant now that hooks auto-commit and AGENTS.md instructions tell Claude to call `add_learning()` during sessions

### Changed
- Skills count: 5 to 4 (sync, init, discover, consolidate)
- Updated all cross-references in skills, starter templates, docs site, and llms-install.md

## [1.7.0] - 2026-03-04

### Added
- **Auto-inject context**: UserPromptSubmit hook automatically injects relevant phren context into every prompt. Claude gets project context without needing to call MCP tools first.
- **Post-compaction context**: hook-context CLI subcommand re-injects project summary, learnings, and task after context compaction so Claude stays oriented.
- **Synonym search**: FTS5 queries now expand synonyms automatically. Searching "throttling" also finds "rate limit", "429", and related terms. Works in both MCP tools and CLI.
- **CLI subcommands**: `phren search`, `phren hook-prompt`, `phren hook-context`, `phren add-learning` for use by hooks and scripts.
- `npx phren init` now registers UserPromptSubmit and Stop hooks in `~/.claude/settings.json` alongside the MCP server.
- New shared module (`shared.ts`) extracts reusable infrastructure (buildIndex, queryRows, extractSnippet, addLearningToFile) for both MCP and CLI use.

### Changed
- MCP server version bumped to 1.7.0
- `search_phren` MCP tool now expands synonyms before searching
- Refactored index.ts: shared logic moved to shared.ts, CLI commands to cli.ts
- `findPhrenPath` split into two variants: one for CLI (env/default) and one for MCP (accepts arg)

## [1.6.4] - 2026-03-04

### Added
- `add_learning(project, insight)` MCP tool: record a learning to LEARNINGS.md the moment you discover it, grouped by date
- `remove_learning(project, text)` MCP tool: remove a learning that turned out to be wrong or outdated
- `save_learnings(message?)` MCP tool: commit and push all phren changes (git add, commit, push)
- Global AGENTS.md now instructs Claude to use learning tools proactively during the session, not just at the end

### Changed
- MCP tool count: 7 -> 10 (added add_learning, remove_learning, save_learnings)
- Global AGENTS.md: split MCP instructions into Reading and Writing sections with clear triggers for each

## [1.6.3] - 2026-03-04

### Fixed
- README: removed duplicate JSON config blocks, fixed skill count (5 not 6), updated `/phren:learn` references to `/phren-update`
- README: added `update_task` tool and `search_phren` type filter to MCP docs
- README: replaced outdated `cd mcp && npm run build` instructions with `npx phren init`
- Site: fixed `MEMORY.md` reference to `AGENTS.md` in bento card, `/phren-learn` to `/phren-update`
- Site: updated "Clones the starter" to "Creates" (bundled since v1.6.0)
- llms-install.md: fixed tool parameter signatures to match actual MCP server, added `-y` to npx commands

## [1.6.2] - 2026-03-04

### Fixed
- configure_mcp smoke-tests the server with `--health` before writing any config, instead of trusting the entry exists
- configure_mcp also patches `~/.claude.json` (project-scoped, used by Claude CLI) alongside `settings.json` (global)

### Added
- `--health` flag on MCP server: exits 0 immediately, used by link.sh to verify the server starts correctly

## [1.6.1] - 2026-03-04

### Changed
- Humanized all user-facing text across skills, docs, and starter templates
- Creative polish pass on landing page copy

## [1.6.0] - 2026-03-04

### Changed
- Starter is now bundled in the npm package (no more git clone from phren-starter repo)
- Init copies from bundled starter directory, works offline and without git
- Synced all starter templates to match 1.5.0 conventions (bold labels, project skills, key patterns, full global AGENTS.md)
- Init output says "Created phren v1.6.0" instead of "Cloned phren-starter"

### Removed
- Git clone dependency during init (phren-starter repo is now a mirror, not the source of truth)

## [1.5.0] - 2026-03-04

### Fixed
- FTS5 query sanitizer no longer strips URLs (only targets actual column prefixes)
- Broken AGENTS.md and LEARNINGS.md symlinks replaced with real files
- Init fallback no longer overwrites existing user files
- Atomic writes for machines.yaml registration (no more race conditions)
- Context file overwrites now preserve user content outside managed markers

### Added
- Automated tests: 28 vitest cases for FTS5 injection, path traversal, project name validation
- Conflict resolution guide in phren-sync skill
- yq support for YAML parsing in link.sh (falls back to grep/sed)
- Clear manual instructions when jq is missing (instead of fragile sed patching)

### Changed
- Upgraded glob from ^11.1.0 to ^12.0.0 (removes deprecation warning)
- Improved snippet extraction with heading proximity and section scoring
- Extracted utility functions to utils.ts for testability
- Init setup instructions now show actual git commands

## [1.3.0] - 2026-03-04

### Changed
- Merged `/phren-learn` into `/phren-update`: one skill for saving session learnings, works standalone or with full phren setup
- Simplified from 6 skills to 5: update, sync, init, discover, consolidate
- MCP tool descriptions now tell Claude when to call them proactively
- global AGENTS.md instructs Claude to use MCP tools and task without being asked
- Landing page: replaced misleading token savings card with honest "search not load" framing
- Skill names consistent everywhere with dashes (not colons)
- Framework boilerplate no longer lists personal workflow skills

### Fixed
- phren-sync path references used `~/phren` instead of `~/.phren`
- VS Code manual config missing `~/.phren` path argument

## [1.2.0] - 2026-03-04

### Added
- `npx phren init`: one-command setup that clones phren-starter to `~/.phren`, sets hostname in `machines.yaml`, and configures Claude Code + VS Code MCP automatically
- link.sh symlinks `CLAUDE-*.md` split files alongside `AGENTS.md` for `@import` support

## [1.1.4] - 2026-03-04

### Added
- MCP tools for task management: `get_tasks`, `add_task`, `complete_task`
- Conventional Commits format added to `/humanize` as an AI tell
- README documents all six MCP tools

## [1.1.0] - 2026-03-04

### Added
- GitHub Pages landing site (`docs/`)
- Auto-creates `~/.phren` with starter README on first run (no error on fresh install)
- CLI path argument: `claude mcp add phren -- npx phren ~/custom/path`
- Plugin marketplace support: `.claude-plugin/marketplace.json`
- Skills installable via `/plugin marketplace add alaarab/phren` + `/plugin install phren@phren`
- LICENSE file

### Changed
- Default phren directory is now `~/.phren` (consistent with `~/.claude`)
- Skill names use plugin namespace format: `/phren:sync`, `/phren:learn`, etc.
- Removed `my-phren` from default path fallbacks

### Fixed
- npm bin path stripped of leading `./` to resolve publish warning

## [1.0.0] - 2026-03-03

Initial release.

- MCP server with SQLite FTS5 full-text search
- Tools: `search_phren`, `get_project_summary`, `list_projects`
- Profile-aware project indexing via `profiles/*.yaml`
- 11 skills: sync, learn, init, discover, consolidate, humanize, swarm, task, pipeline, release, creative
- `phren` on npm

[Unreleased]: https://github.com/alaarab/phren/compare/v0.0.47...HEAD
[0.0.47]: https://github.com/alaarab/phren/compare/v0.0.46...v0.0.47
[0.0.46]: https://github.com/alaarab/phren/compare/v0.0.45...v0.0.46
[0.0.45]: https://github.com/alaarab/phren/compare/v0.0.44...v0.0.45
[0.0.44]: https://github.com/alaarab/phren/compare/v0.0.43...v0.0.44
[0.0.43]: https://github.com/alaarab/phren/compare/v0.0.42...v0.0.43
[0.0.42]: https://github.com/alaarab/phren/compare/v0.0.41...v0.0.42
[0.0.41]: https://github.com/alaarab/phren/compare/v0.0.40...v0.0.41
[0.0.40]: https://github.com/alaarab/phren/compare/v1.32.3...v0.0.40
[1.33.0]: https://github.com/alaarab/phren/compare/v1.32.2...v1.33.0
[1.32.2]: https://github.com/alaarab/phren/compare/v1.32.1...v1.32.2
[1.32.1]: https://github.com/alaarab/phren/compare/v1.32.0...v1.32.1
[1.32.0]: https://github.com/alaarab/phren/compare/v1.31.1...v1.32.0
[1.31.1]: https://github.com/alaarab/phren/compare/v1.29.1...v1.31.1
[1.29.1]: https://github.com/alaarab/phren/compare/v1.28.0...v1.29.1
[1.25.0]: https://github.com/alaarab/phren/compare/v1.20.0...v1.25.0
[1.16.0]: https://github.com/alaarab/phren/compare/v1.15.6...v1.16.0
[1.15.6]: https://github.com/alaarab/phren/compare/v1.15.5...v1.15.6
[1.15.5]: https://github.com/alaarab/phren/compare/v1.13.6...v1.15.5
[1.13.6]: https://github.com/alaarab/phren/compare/v1.11.1...v1.13.6
[1.11.1]: https://github.com/alaarab/phren/compare/v1.11.0...v1.11.1
[1.11.0]: https://github.com/alaarab/phren/compare/v1.10.2...v1.11.0
[1.10.2]: https://github.com/alaarab/phren/compare/v1.10.0...v1.10.2
[1.10.0]: https://github.com/alaarab/phren/compare/v1.9.0...v1.10.0
[1.9.0]: https://github.com/alaarab/phren/compare/v1.8.6...v1.9.0
[1.8.6]: https://github.com/alaarab/phren/compare/v1.8.4...v1.8.6
[1.8.4]: https://github.com/alaarab/phren/compare/v1.8.3...v1.8.4
[1.8.3]: https://github.com/alaarab/phren/compare/v1.8.2...v1.8.3
[1.8.2]: https://github.com/alaarab/phren/compare/v1.8.1...v1.8.2
[1.8.1]: https://github.com/alaarab/phren/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/alaarab/phren/compare/v1.7.4...v1.8.0
[1.7.4]: https://github.com/alaarab/phren/compare/v1.7.3...v1.7.4
[1.7.3]: https://github.com/alaarab/phren/compare/v1.7.2...v1.7.3
[1.7.2]: https://github.com/alaarab/phren/compare/v1.7.1...v1.7.2
[1.7.1]: https://github.com/alaarab/phren/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/alaarab/phren/compare/v1.6.4...v1.7.0
[1.6.4]: https://github.com/alaarab/phren/compare/v1.6.3...v1.6.4
[1.6.3]: https://github.com/alaarab/phren/compare/v1.6.2...v1.6.3
[1.6.2]: https://github.com/alaarab/phren/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/alaarab/phren/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/alaarab/phren/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/alaarab/phren/compare/v1.3.0...v1.5.0
[1.3.0]: https://github.com/alaarab/phren/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/alaarab/phren/compare/v1.1.4...v1.2.0
[1.1.4]: https://github.com/alaarab/phren/compare/v1.1.0...v1.1.4
[1.1.0]: https://github.com/alaarab/phren/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/alaarab/phren/releases/tag/v1.0.0
