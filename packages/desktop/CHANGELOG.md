# Phren desktop changelog

Phren desktop versions on its own (`packages/desktop/package.json`). The
Release desktop app workflow publishes a version's section here as its
GitHub release notes, and the app shows them when that version is available.

## [Unreleased]

## [0.3.4] - 2027-01-01

### Added

- **Worktrees…** in the Git card's **⋯** menu is one small window: every checkout of the repository with its branch, its changes and who works there. It starts an agent in a new one and removes one you no longer need. The main checkout and one with unsaved work stay, and agents inside are named and ended first.

### Changed

- New agent starts on Claude, as on the phone. If Claude has no quota left on that computer, it starts on the next one that has.

## [0.3.3] - 2027-01-01

### Added

- **Private** in New agent, and **Private chat…** in the command palette: a chat with your own model that is saved nowhere. It has no tools, no project and no shared memory, no other agent sees it, and it is gone when you end it, close Phren, or leave it hidden for 30 minutes. *What this means* says what Phren cannot promise, such as a log of the model server. Needs a computer with phren 0.4.23 beside the model.
- Right-click any picture, in a chat, before you send it, in the large view or in Studio, for **Open**, **Copy picture** and **Save as**. Saving keeps the original file.

### Fixed

- The menu of a picture in the large view opened behind it.
- A new chat no longer offers an effort for a model that takes none.

## [0.3.2] - 2027-01-01

### Added

- **End idle shells…** in the command palette lists the open shells of all your computers and ends the ones you leave ticked. A shell that runs something stays, also when it is paused or in the background. Needs phren 0.4.22 on a computer.

### Changed

- × on a shell asks first when its computer has an older phren than 0.4.22, which takes a paused or background job for an idle shell.

### Fixed

- A worktree opened under Changes shows its pull request without waiting for slow answers about other sessions.
- A chat, its changes and Home no longer wait at the start until every Git host has answered for pull requests and checks.
- Result and History are there at once when you switch between them, also the first time.
- A file's changes open faster: both versions are read at the same time.

## [0.3.1] - 2027-01-01

### Added

- The conductor has its own place at the top of the agent list, with what it does now.
- Commands in the chat stand one step per line in colour, and their output and code blocks are coloured by language.
- **Accounts.** Sign in to GitHub, GitLab and gitboy in **Settings › Accounts**, or where you work. Git shows which account opens or merges a request, and asks again when it changes. Phren asks once what an unknown server is. Your paired phone says yes before an account is added or removed.
- **Copy a picture from a chat**: right-click it and choose **Copy picture**, or use the button in the large view.
- **Review a pull request with comments on its lines** from the project’s Pull requests tab, and send them as one review: Comment, Approve or Ask for changes. Drafts wait on that computer until you send them, also after a restart. If the branch moved, you look at the new commit first. If sending stops halfway, **Send the rest** sends only what is missing. Your phone confirms every review before it goes out, so a paired phone is needed to send one.

### Changed

- Result and History show what they had last at once when you open a chat again, and read the new state behind it.
- Requests to another computer share its open connections, so most answers arrive several times sooner.
- **One press of Enter sends, also while the agent works.** No question first: your message is in the chat right away and the cursor stays in the box. A message the agent has not read yet has a small clock; click it, or right-click the message, for **Send now**, **Edit** and **Cancel**. To hold a message until the turn ends, right-click Send and choose **After this turn**.
- **Background shows only what runs now**, with its time, and goes away when nothing does. Finished work was counted as running before, and a second list stood at the top of the chat.
- **The notes Phren gives an agent read as words**, with the project each came from, no longer as raw text with tags.
- **The agents’ list shows who asks for you.** Those agents have a second line with the branch and why: a question, an error or a new result. Working agents keep one line, with the branch where it fits. Everything done and looked at is in one line at the foot, **12 done**, and comes back when something happens. Snoozed agents and those on an offline computer no longer count as needing you there, as on Home.
- **An agent that stopped says why**: its usage limit, with the time it is back, a server fault, signed out or another error. One button fits the reason: **Continue at 8:32** sends one message when the limit ends, also with the app closed, **Try again** after a server fault, **Sign in** opens that computer’s terminal. Before, it looked done or still at work. It needs a Hook with this feature on that computer.
- **New agent shows the usage of the agent you chose**, no longer whichever account on that computer has the least left. An agent that is used up says "out of quota" on its own button.

### Fixed

- Quitting a second copy of the app no longer cuts the terminals and connections of the first.
- A terminal whose connection breaks comes back by itself; one that ended opens again with one press.
- A chat with short last messages fills the window with earlier ones, no longer leaving half of it empty.
- **Switch** under Running low on Home stands beside the text, not on top of it.

## [0.3.0] - 2027-01-01

### Highlights

- **A new layout.** One list on the left replaces the title bar and the sidebar: the pages, your agents by project, and at the foot your computers, account limits and Settings. Each agent is one line.
- **Home shows what is new, in one place**: who needs you, **Finished, please check**, who is working, what runs next. **Looks good** puts a finished piece away; **Send back** returns it to its agent with your words.
- **Git beside every agent.** A card shows its branch, the lines changed and the checks, with one button for the next step: Commit, Push, Open pull request, Merge. **Do all steps in one go** merges only where the project's release rights allow it.
- **Comment on any line** of the last turn, what is not committed, the whole branch or one commit. All comments go to the agent as one message.
- **Watch a pull request**: a failed check, a conflict, or a review or comment by somebody who may write to the repository wakes the agent you chose, at most three times. Off until you switch it on.
- **Daylight, a light theme**, in **Settings › Appearance**. **Follow the computer** shows it while your computer is light, and your dark theme while it is dark.
- **Projects lists each project of your store once**, however many computers hold a copy. The same name in two stores is two projects, each with its store's name.
- **A project has a page**: its agents on every computer, today, the open issues and what Phren remembers, with **Pull requests**, **Checks** and **Code** as tabs beside it.
- **An agent's page has five tabs**: **Result**, **Files**, **History**, **Memory** and **Preview**. An agent with helpers has a **Helpers** tab too.
- **Computers is a page of its own**, with the agents, CPU, memory, disk and each graphics card of every computer, and what runs on the chosen one.
- **Merging and launching are safer.** A button, a row or a late answer belongs to the computer, store and project it was made for, and a merge you were asked to confirm is called off when the request changes meanwhile.

### Changed

- **End agent** and **Terminal** are buttons at the top of a chat. Ending asks first.
- **Jobs are answered where they finish**: **Looks good**, **Send back** and the next finished job stand under an agent's Result. **All look good** says how many jobs it means and asks first. **Conductor's Jobs** shows open jobs and the last day's, the older ones behind **Show all**.
- **Settings is one page**, and its list leads to each part. **Release rights** has what may be released without asking and what the conductor may do.
- **Home lists requests, checks and issues together.** With more than one Git host, **All** filters them. GitLab projects show merge requests and pipelines.
- The Git card's **⋯** menu has fetch, pull, branches and worktrees. **Commit** opens a window with the changed files to tick, and shows files that change meanwhile again before anything is committed.
- **New files show their text** before anyone stages them, and a new folder opens to its files. Comments you have not sent survive a restart of the app.
- The Git card's line count, comments on a whole branch or the last turn, and Watch need a Hook newer than 0.4.18 on that computer. Without it they are left out.
- Idle agents and quiet projects fold when the list on the left is long, and projects keep their place. The filter button groups by status or computer, as before. The key that hid the sidebar folds the list to icons.
- **Review has no tab any more.** A finished piece opens its report and changes from Home. Work older than a day is behind the line under the list. Pull requests across repositories are a search away: Trains.
- **Code, CI, Trains, Previews and Browsers have no row of their own any more.** They stand with the project, the agent or the computer they belong to: a computer's under **Open pages and browsers**. Search still opens each across everything.
- Adding and revoking a computer, its health, connections, activity and files, and recording for a bug report are on Computers. Saved today moved from Home to Memory, and the conductor's card to Conductor.
- **Memory asks for a store instead of a computer.** Search and **New agent** list projects by store too. Starting an agent in a project whose name two stores share needs a Hook newer than 0.4.18; every other project starts with older Hooks as before.
- **A calmer start**: Home reads only what it shows, and pull requests first for projects with a recent session. The other projects follow a minute later, or at once with **Refresh**.
- **In a window under 1200 px** the panel on the right no longer opens over the chat by itself. **Result** opens it, and a press outside closes it.
- In a narrow pane the title keeps its room, then the project; branch and computer stand under the message box.
- **The pane actions are one menu** in the corner of the tabs' row: Shell, Split, Zoom, Mirror tab. Their own row above the chat is gone.
- **Keys**: ⌘1 to ⌘8 open the pages of the list in order, ⌘9 still opens Code, and ⌘, (Ctrl+, elsewhere) opens Settings. The arrow keys walk a project's tabs.
- **The code editor follows the app's theme** and keeps your editor settings. Another theme can be chosen in **Settings › Extensions**, and **Same as the app** goes back. A theme change carries across windows.

### Fixed

- **Title, body and base typed for a new pull or merge request are used.** They were dropped without a word. When the host refuses, the form stays open with the reason and your text.
- **Fix it**, **Merge**, **Confirm** and the code index no longer reach the computer or project shown before, or another store's project of the same name. Fix it uses the latest pipeline link.
- Pull requests of two repositories with the same name are no longer mixed, and each one asks the computer that knows it. Trains keeps the Git hosts apart.
- A message typed for a helper waits while you look at another agent. Opening a helper is no longer hidden behind the panel.
- A web preview that opened after you left its page is closed again.
- **Release rights that cannot be read** are no longer shown as "Everything is go", and the offline warning stays until they have been read again.
- **Every view of an agent that cannot load says why in plain words**, with **Try again** or the update command. An unreadable file list stayed empty, and unreadable memory claimed there were no findings.
- **A newer draft is kept** when the disk was full and its copy could not be written.
- **Key names fit your computer**: Linux and Windows show Ctrl where they showed the Mac's ⌘.

## [0.2.2] - 2026-12-31

### Added

- **End a shell or an agent.** × on a plain shell ends it, and asks first when a command is running. × on an agent closes the tab, says that the agent goes on, and offers **End agent**. That is also in the tab's and the sidebar's menu. On a computer with an older Hook, × on a shell always asks.

### Changed

- **A subagent's conversation reads like a chat.** It opens in place of the chat with the same bubbles and folded tool calls, its name, model and state, and Back (or Esc) to return. New lines arrive by themselves, and its report stands at the end as its reply. It was plain text in a small box before.
- **More compact**: sidebar rows, the chat's header, the space round the input and the Files list stand closer together, at the same text size. At 1080 pixels high the conversation gains about 70 pixels.

### Fixed

- **Files open at once and in colour.** The text shows while the editor still loads, and Markdown, JSON, YAML and shell files are no longer plain white.
- **Tabs load calmly.** A tab you opened before shows its last content at once, answers are drawn together, and one slow computer no longer holds up the others.
- **The Changes, Files and Search panel stays closed** when you closed it, also when you open another session or restart. In a wide window it opened again with every session. **Changes** in the bar above the chat opens it again.
- **An empty split can be closed**: with its ×, with **Close split** in its right-click menu, or with the key that closes a tab. Before, it stayed until you opened something in it.
- **Open on an agent's card** opens that agent. It always said the transcript could not be read.
- **A queued message is shown once**, above the input with its actions. It stood in the conversation twice and above the input twice. Attached pictures and files are named there, and Edit brings them back.
- **A queued message cannot be sent twice.** Send now on one that is already on its way says so, a queue request that got no answer is taken back before the same words are sent, and a message that certainly still goes no longer has a × that only hid it.
- A picture or file that did not upload stops the send. The message went without it before.

## [0.2.1] - 2026-12-31

### Highlights

- **Studio**: open Phren Studio from one of your computers inside the app. It needs Tailscale; set the address in Settings › Studio.
- **Your settings survive a restart.** The theme, drafts, open tabs, mutes, snoozes and other choices were lost each time the app started, because it opened on a new local port every time. It now keeps its port.
- **Quitting asks first.** Closing the window, quitting or restarting for an update asks once to save, discard or cancel when files have unsaved edits, also in hidden tabs. If the window does not answer, the app asks too.
- **When the background service stops**, the window stays open so you can copy unsaved text. It was replaced by an error page before.
- **A tab whose session was replaced** shows the new conversation with its own draft. It kept the old chat and could send your text to the new one.
- **The same file open in two sessions** shares its saved version, so saving one can no longer overwrite a newer version with the other's.
- **Open file** and **side-by-side diff** in another worktree open that worktree's file, and saving writes there. Before, they opened and changed your own checkout.
- The window no longer stays empty when the network changes (Wi-Fi, a VPN) while Phren opens: it loads again.
- **File tree by keyboard**: arrow keys, Home, End and Enter move through the files and open them. Closing Quick Open returns to where you were.
- **Less flicker.** Home, the sidebar, Changes and the other sections redraw only what changed, so focus, hover, scroll and open menus stay. An unreachable computer no longer flips between Offline and Connecting.

### Added

- **Audio in chats**: a path or link to an audio file on a line of its own plays right there.
- **Pins and unread replies are shared** between your devices, from Hook 0.4.3 on, and a session's menu can mark a reply seen or unread.
- **Schedules that wait for your approval** can be approved from the Inbox, from Hook 0.4.3 on.

### Fixed

- **What's new** shows what changed when an update is offered. It was empty.
- **Approving, rejecting or deleting a memory** first checks the finding it belongs to, never loses the only copy, and leaves a note alone that somebody changed meanwhile.
- **A delete that was open when you switched computers** can no longer hit the other computer.
- **Schedules** whose folder is missing can be deleted again.
- **A WSL computer** stays in the list when a check takes too long.
- **Git actions** run in the checkout you see. They are refused when it changed meanwhile.
- **The menu shows every section in a small window.** When the row does not fit, its labels and spacing get shorter. Home and Agents could slide out on the left while a page of Fleet was open.
- **Replace all** is offered only when every match is shown. With more than 500 matches it replaced only the ones listed.
- **Commit messages and review notes** you had not finished come back when you reopen Changes.
- **Files with % or spaces in their names** open and save as themselves.
- **Reload after a conflict** keeps what you typed while it loaded. Closed tabs release their files and code index.
- **Send now** on a waiting message delivers it even when you close the tab right away, and reopening the chat shows its state.
- **Large pasted text** stays in the draft when you close and reopen a chat.
- **Jump to latest** after reading far back loads the newest messages. Before, newer ones could be missing.
- **Markdown export** contains the whole chat, however long, and no longer moves what you are reading.
- **Home by keyboard**: Enter on a button presses that button, and a key held down answers one request only.
- **Stage and unstage** wait until the side you switched to is shown.
- **Many open chats and terminals** no longer keep ordinary requests waiting.
- **Memory** sends only what you changed. A file whose name Windows cannot hold, a download cut off halfway or an undo that failed could delete or overwrite a file on the other computer.
- **A slow WSL distribution** no longer keeps the app from starting.
- **Memory** no longer sends a change that failed to reach a computer along with your next, unrelated one. A note whose removal failed comes back in the list.
- **Two computers with similar names**, such as "WSL: Ubuntu" and "WSL_Ubuntu", no longer share one copy of the store. The copy is downloaded once more after this update.
- **Very large files** (over 4 MB) open their first part read-only instead of downloading all of it and freezing the window.
- **Replace** leaves a file alone when it changed after the search, and says so.
- **Unsaved edits** are safe when you mirror a tab, which now asks you to save or close those files first, and in files opened from Code, which now ask before they close.
- **Schedules** marks cached rows as stale and shows which computers failed to refresh and why.
- **Clear finished** asks again if the set of finished workers changes while you decide.
- **Sidebar rename** stops if another session takes over the tab while you type.
- **Whole word** also limits regular expression replacements, so matching part of a longer word leaves it alone.
- **Replace all** asks again if you change the search, filters or replacement text.
- **Home replies** stay with the conversation you started typing in when a terminal tab gets a new agent.
- **Replace in files** skips binary files and files with no matches, and keeps the UTF-8 byte order mark.
- **Drafts and settings follow you to another port.** When another program held the app's usual port, it opened with empty drafts, tabs and settings. They now come along, and what you change there is kept for the next start.
- **Replace in files** uses the search the results came from. Editing the query while a replace ran could write the wrong text.
- **Approve and Deny** appear on sidebar rows that wait for an approval, and their tooltip says what is asked.
- **Chat** no longer loses the bottom while you type a long prompt, closes a tool card you opened, folds away the turn you are reading, or drops older messages after a reconnect.
- **Changes** shows the pull request of the checkout you are in, not of the one you came from.
- **Half-typed text** (review comments, conductor grants, pull request forms, session names) is kept when the screen refreshes.
- **A terminal** whose graphics context is lost keeps drawing, and a resize while it connects is sent.

### Improved

- **The window opens in your theme** instead of Charcoal.
- **One slow computer** no longer holds up the others in Conductor, Review, Trains, Schedules and Browsers. After a failed read these keep the last answer.
- **Long chats** take new messages several times faster, and screens rest while the window is hidden.
- **Quick open** in large repositories and searching thousands of findings keep up with typing.
- **Ctrl-C** works at once during heavy terminal output.
- **Memory and disk:** closed diff tabs release their memory, and old cached memory files are cleaned up.
- **Electron 45 and the editor of VS Code 1.148.** If you built the optional server for Node extensions, build it again with `packages/desktop-editor/scripts/build-reh.sh`.

## [0.2.0] - 2026-11-28

- Removed the Tasks screen, task counts and task actions.

## [0.1.17] - 2026-11-25

### Fixed

- **Linux AppImage** opens on distros that ship only fuse3, such as Arch and Omarchy. It now carries its own FUSE runtime instead of needing libfuse.so.2 installed on the computer.

### Improved

- **Dispatch lists** (Home, Conductor, Review, Trains) ask each Hook for its 200 most recently active dispatches. Hooks newer than CLI 0.3.87 list 20 unless asked, in answers of at most 256 KB, so a computer with hundreds of old dispatches no longer sends a megabyte on every refresh. Desktop 0.1.16 and earlier show the 20 most recent per computer with such a Hook.

### Security

- **The app's own pages** can be shown only inside the app. Web previews and extension frames share the app's site, so before, a previewed page could have loaded the signed-in app inside itself and tricked a click.
- **Web previews** run in a sandboxed frame: the previewed page can no longer navigate the app away.
- **The Node extension host** is reached at `127.0.0.1:<port>` instead of `localhost:<port>`. Cookies ignore ports, so the editor was sending the app's sign-in cookie to the extension host, a process that runs extension code and is meant to hold no app credential.

## [0.1.16] - 2026-11-15

### Security

- **The app's local address** is held on both loopback addresses (127.0.0.1 and ::1), for the app and for the Node extension host. Before, another program on the computer could listen on the IPv6 half of `localhost` and receive the app's sign-in token or the extension host's connection token. If that address is already taken, the app picks another port, or says why it can't start.
- **Your store's copy on this computer** (`~/.cache/phren/desktop-store`) is readable by you only. A downloaded file is kept only when its contents match its id, for SHA-256 stores too.
- **Diagnostics recordings** (Settings › Diagnostics) remove the same secrets an exported chat does: tokens, Authorization headers, passwords in URLs and settings, and long random keys.
- **Web previews** open at a secret address of their own, `http://<random>.localhost:<port>/`, and the preview answers nothing else. Before, it answered anyone who found its local port, so another account on the same computer could reach the previewed server through your tunnel.

## [0.1.15] - 2026-11-14

### New

- **WSL on Windows**, like VS Code's WSL option: each WSL distribution with a Phren Hook shows up as its own computer ("WSL: Ubuntu"), reached through `wsl.exe` with no SSH key, sshd or linking. When the Hook lives only in WSL, the offline "This computer" row is gone. `PHREN_DESKTOP_WSL=off` turns it off.
- **Browsers** under Fleet (and in ⌘K): see the Playwright browsers your agents are running on every computer, watch one live with its URL and navigation, take control and hand it back, answer an agent's request for help, and replay a recording with its navigation and handoff markers.
- **After this turn** in the chat composer: a message sent while the agent is working can be held by the Hook until the turn ends, and held messages can be edited, cancelled or sent now. They survive closing and reopening the chat.
- Large pastes become a text attachment, a turn ends with a **Worked for** row, Home's Needs you cards say how long they've waited, and a turn that opened a pull request adds a quiet "PR #N opened · View" line.
- **Changes review**: mark files reviewed and step to the next unreviewed one ("N of M reviewed"), leave notes on diff lines and send them to the agent together, and Changes refreshes while an agent edits. Changes › Workers removes a worker checkout safely and shows the session already open in a worktree.
- **CI preview** in Forge: runs and their job logs, read-only, where the Hook offers them.

### Improved

- **Replies arrive smoothly.** A reply used to land in a block about twice a second; now it flows in at the pace it is being written, in one row that grows in place. Bold, code, links, lists, tables and code blocks appear already formed, never as raw `**` or half a table row. With Reduce Motion on, text still appears as it lands.
- **The window opens where you left it**, at the size you left it and on the display it was on, maximized if it was. A window last left on a monitor that is no longer connected opens centred instead of off screen.
- **One typeface and one focus ring everywhere.** On Linux and Windows about a dozen icon buttons and the New agent sheet were drawn in the browser's default face; everything now uses the system's. Whatever you reach with the keyboard shows the same accent ring, drawn inside the control so it is never cut off.
- The command palette, the New agent sheet and the chat, tab and sidebar menus ease in instead of popping (off with Reduce Motion). On Windows and Linux the menu bar stays hidden above the app's own title bar until you press Alt.
- **Chat Markdown reads the way it was written.** Italics work mid-sentence, quotes are drawn as quotes, lists nest, numbered steps keep counting across a code block, task boxes show as boxes, `~~struck~~` text and rules render, and a bare link is clickable. Names like `__init__` and patterns like `src/**/*.ts` stay as typed. Headings, lists and tables have room to breathe, and wide table cells wrap instead of scrolling.

### Fixed

- A scrolled-up chat reader stays where they are while replies stream in; only Latest messages, sending, or scrolling to the end brings them down.
- The "N previous messages" line at the top of a chat keeps keyboard focus while a reply streams (it was rebuilt on every update).
- The command palette's search box no longer shrinks to a sliver when its list is long.
- File rows in Changes are one line tall again: the hover actions were wrapping onto a second, invisible line, so every row stood twice as high. They now take the place of the +/- counts while a row is hovered or focused.
- Review shows its empty state when there is nothing to review, instead of a blank pane with an empty header and comment bar.
- A chat header short of room ends its branch and computer with an ellipsis rather than cutting them mid-word.
- The Changes panel fits a 320 px window.

### Security

- **Web previews** refuse requests that another website sends to a preview's local port. A page on any site could reach an open preview and, through it, a server that only listens on the previewed computer. The preview's own page, the app's frame and opening it in a browser tab work as before.
- **Windows:** the app no longer puts macOS and Linux tool folders such as `/bin` and `/usr/bin` at the front of the search path for `ssh`, `wsl.exe` and the terminal. On Windows those mean `C:\bin` and `C:\usr\bin`, folders any account on the PC can create, so another user could have planted an `ssh.exe` that ran as you.

## [0.1.14] - 2026-10-24

### New

- **Mute notifications** in a chat's menu: a muted chat sends no desktop notification and adds nothing to the dock badge or menu-bar icon, but still shows in Home's Needs you and the sidebar, with a small muted bell on its row and in its header.
- **Filter sessions** box at the top of the Agents sidebar: type words to narrow rows by title, project, branch, computer or harness (every word must match), Esc clears it, ⌘⇧E (⌃⇧E elsewhere) focuses it, and it is not remembered across restarts.
- The **window title names what you're looking at**: the focused chat's title (clipped at 60 characters) or the section, like "(2) Fix login — Phren", so the Window menu, Mission Control, the app switcher and the Windows/Linux taskbar tell Phren windows apart; the needs-you count still comes first. Turn the chat title off in Settings › Appearance to show only the section.
- **Switch account** at the top of a Claude chat's menu (and its sidebar row, and ⌘K): pick another Claude account on the same computer and the same conversation continues under it. It works even when the chat's account is out of usage, because nothing is asked of it. Accounts that are out of usage show when they reset, and one that isn't signed in shows the command that signs it in. Other agents and computers (Continue in…) are one click further, in the same sheet. Needs a Hook with account switching (capabilities.moveResume).
- A small **Draft** mark on a sidebar row when that chat has unsent text in its message box, including chats you're not looking at; it clears when you send or empty the box, and follows edits made in another window.
- **Reopen closed chat** (⌘⇧O, ⌃⇧O elsewhere, or "Reopen closed chat" in ⌘K): brings back the last closed chat tab in its tile (at its old position) if that tile still exists, else last in the focused tile, again goes further back (up to 10), and skips chats that no longer exist; a chat on a computer that is not reporting stays queued. ⌘⇧T keeps switching a chat between Chat and Console.
- A **Filter sessions** button in the compact icon strip (windows under 1440 px, or a sidebar you collapsed): it expands and pins the strip open and focuses the filter box like ⌘⇧E, and shows a dot while a filter is narrowing the rows.
- A **tab right-click menu** (also Shift+F10 or the context-menu key on a focused tab; arrows, Home and End move between tabs, Enter or Space opens one): Close, Close others, Close to the right, Move to new split (right), Copy session id (chats with one) and Reopen closed chat (while one is waiting). Bulk closes go through the normal close path, so closed chats reopen in order and next to the tab that was on their left. A file with unsaved changes asks first: the rightmost unsaved file is asked about and any others stay open.
- **Switch tabs from the keyboard**: Ctrl+PageDown / Ctrl+PageUp step to the next or previous tab in the focused tile and wrap around. A terminal or editor keeps the keys. Rebind them in Settings › Keys.

## [0.1.13] - 2026-10-17

### New

- **Copy session id** in a chat's menu copies the agent's own session id, for resuming it elsewhere.
- Home shows when it last loaded ("Updated 12s ago") and has a **Refresh** button that reads everything again; a failed refresh keeps what's shown and says so.
- **Copy a message**: hover a prompt or an agent reply in a chat and press Copy to copy just that message.
- **Prompt history** in the chat composer: ArrowUp in an empty box brings back the last prompt you sent in that chat, again for older ones, and ArrowDown comes forward to an empty box.

### Fixed

- Project cards say "1 open task" and "1 finding" instead of "1 open tasks".

## [0.1.12] - 2026-10-17

### New

- **Pull requests on Home**: every open pull or merge request across your projects, the ones that need you first.
- **Find in chat**: Cmd/Ctrl+F searches the open conversation and steps through matches.
- **Switch between recent chats with Ctrl+Tab**: hold Ctrl to see your last eight chats and their status.
- **Snooze** a chat that's waiting on you from Home; it comes back when the time's up or something new happens.
- **Saved today on Home**: what you and your agents saved to memory or tasks today, across projects and computers.
- Notifications when a pull request you're working on gets changes requested, is approved, or hits conflicts.
- **Today on each project page**: the project's chats, pull requests and memory from today in one place.
- **Prompt outline** in long chats: a rail of your prompts to jump between them (Alt+↑/↓).
- Chats open instantly when you rest the pointer on them in the sidebar first: Phren loads the conversation ahead of the click.
- **Copy or save a chat as Markdown** from its menu, with credentials removed.
- The command palette remembers what you use: recent picks show first, and frequent ones rank higher.
- Chats say when they've lost their computer and are reconnecting, with Retry when it takes a while.
- **Sync now** asks a computer to pull its Phren store and refreshes Memory when the store changes.
- Memory can show only findings that may be out of date, so you can review what changed under them.
- Settings › Computers shows whether each computer can reach its linked computers.
- Settings shows each computer's standing approval rules.
- Dragging files over a chat in the sidebar now says which chat they'll attach to, and tab drags no longer look like file drops.

### Changed

- Times like "5m ago" read the same everywhere in the app.

### Fixed

- Settings fits narrow windows.
- Chats fit narrow windows: the title, send button and pane actions stay visible, and the Changes panel opens on demand.
- Web previews and terminals share each computer's SSH connection limit with chats instead of overrunning it. Terminals and previews hold at most half of a computer's channels, so chats always have room; a waiting terminal says so, a preview with no channel answers 503, and idle preview connections close after a minute.

## [0.1.11] - 2026-10-16

### New

- **Continue on another computer, by Claude account.** Continue in… lists every Claude login on this and linked computers with email, plan, 5-hour and weekly remaining and reset time, then the other agents. Pick one to open the chat there with a hand-off. Conductor chats move with their role (needs Phren Hook 0.3.54).
- **Add a Claude account** from the same sheet: it opens a sign-in pane on that computer for you to log in, and computers with a single login show the `phren bridge accounts add <name>` command to copy.
- **Search memory across projects** from the command palette with `??` (or `?` without a project scope), with ranked, labelled results.
- **Run now from Home's Up next**, with inline confirmation, launch status and errors.

### Fixed

- Home's Working rows no longer show blank activity lines.

## [0.1.10] - 2026-10-16

### New

- **Home shows what's next and what's running.** Up next lists the scheduled prompts due in the next 12 hours on every online computer. Active tasks shows the six newest open tasks across projects, each with Launch. Each computer lists its busiest jobs (builds, simulators, workers), and clicking one opens the chat that started it. Working rows get a Stop button that stops an agent without opening it.
- **Running low and Switch.** Home shows chats at your usage-warning threshold, most constrained first, with Switch into another account or harness. The warning now also appears on computers with a single Claude login, including weekly limits. A native notification says when an exhausted account has room again (Settings › Notifications).
- **Account usage overview.** Open it with Cmd/Ctrl+Alt+U or "Show account usage" in the command palette; accounts and windows list the most constrained first, exhausted windows draw a full red ring, and reset times read the same everywhere.
- **Hand-offs in session lists.** Original chats name their destination with a tag that opens it, new chats name their source, and Home's Finished feed includes hand-offs and accounts that got room back while you were away.
- **Citation freshness.** Memory and chat recall mark findings whose cited file changed on gitboy since they were written as "May be out of date".
- **Connect a GitLab or gitboy token from a project's Code block**, with the destination host shown and confirmed before anything is sent.

### Improved

- The titlebar fits windows from 360 px: section icons, compact counts and navigation that scrolls within the bar; wide windows keep their labels.
- Sheets keep keyboard focus inside, close with Escape and return focus; Home rows keep focus across polls; Home approval shortcuts pause while a dialog is open.
- Account usage fits narrow windows; AltGr character input works in fields, terminals and the editor.

### Fixed

- Task launches from Home keep their store and computer, so same-named projects open the right checkout.
- Home job links, offline computers and usage switch destinations (the current login is never offered).
- Quota recovery notifications through stale reports and rounded 0% values.

## [0.1.9] - 2026-10-15

- When the account a chat runs on nears its usage limit (90% of the 5-hour or weekly window by default; Settings › Notifications), a card above the composer shows the usage, when it resets and how much the other accounts and harnesses have left, with Switch, Not now and Don't ask again for this chat. Switching to another Claude account continues the chat in place; switching to Codex, OpenCode or Copilot opens a new chat with a hand-off (Hook 0.3.48), and the two chats link to each other. Settings and opt-outs persist across launches.
- Narrow schedule editors wrap conflict notices and timing controls inside the scrolling body; unchanged schedule refreshes preserve list buttons and focus.
- Schedule edits and Pause/Resume use the Hook's merge route when supported, preserving newer fields and showing the latest version after a conflict; removed schedules close the editor and validation errors stay on the form.
- Settings › Computers shows each Hook's git writes without a repository check, counted by client since the Hook started, and identifies Hooks too old to report. Reads refresh when the page opens.
- Leaving Settings › Computers cancels pending health reads; reopening starts fresh without waiting for an old request to time out.
- Narrow Computers cards put their buttons below the text and give git-write diagnostics the full row, keeping versions and actions from overlapping.

## [0.1.8] - 2026-10-14

- Cmd/Ctrl+1–9 open the titlebar's sections, as advertised; Open session 1–9 has no default shortcut now (sessions keep prefix+1–9, and `session_N` can still be bound).
- On Linux and Windows the Herdr prefix (Ctrl+B) works: the sidebar shortcut on the same key no longer swallows it, and the key after the prefix always goes to the prefix chord.
- Schedule saves hold the schedules.yaml lock (shared with `phren schedule`) across read, check and write, so two saves at once keep both edits.
- Removing a remote computer's last note of a day deletes that file on the computer too, compare-and-swapping on its sha.
- Deleting a file in this computer's store takes the store writers' lock across the sha check and the delete.
- Turning Node extensions off while the extension host is still unpacking cancels its start.
- A daemon that never reports ready is stopped and reaped instead of left running.
- A bad WebSocket frame (a terminal paste over the size limit) closes that socket instead of crashing the daemon.
- Push-to-talk shows its failure toast when the Hook refuses the message.
- A send whose answer was lost (502, timeout) is retried under its own delivery id instead of failing and coming back as a draft, and attachments upload once across retries. If it still gets no answer, it stays as Unknown, keeps asking the Hook for its state, and offers Retry under the same id.
- Responses proxied from a Hook are served with `nosniff` and a sandbox CSP, so repository files never run as a page on the app origin.

- Removing a pending chat send hides it while keeping its place, so its transcript row cannot settle a later identical send or hide that send's failure.
- Released Claude questions and served OpenCode questions appear as answer cards in chat.
- Answering a pending question from a chat card works for Claude and OpenCode as well as Codex.
- Stage all refuses truncated listings, staging confirmations recheck file membership and types, and single-file Stage works while another confirmation is open.
- Changes asks before staging folders, binary or unknown untracked files, or more than 100 paths, and keeps checks in the Hook’s order.
- Notifications retain approval history across reconnects, open cached offline sessions, bind replies to the original conversation, and redact credentials.
- Offline sessions no longer count as live attention; replacement approvals notify again, sidebar error and unknown states stay visible, and Review and Conductor share return labels.
- SSH masters verify their own atomically written host pin and authenticate only with the desktop private key, never an inherited SSH agent.
- SSH master sockets cover the full host pin and current private key with 96-bit isolation; replaced connections cannot overwrite the new computer's overview or capabilities.
- Replacing a connection discards pending handshakes; relinking after key rotation closes the original SSH masters and refreshes the overview.
- Connections follow the configured Hook server, refresh capabilities on heartbeats, time out while waiting for a channel, and verify changed SSH keys and host pins on relink.
- Chat excludes the initial backlog from early sends and settles identical pending sends in order, keeping failed sends failed until their own delivered receipt arrives.
- Reconnecting chat keeps settled queue and transcript rows from settling another identical pending prompt or stopping its delivery polling.
- Consuming a queued prompt and then receiving its real transcript row settles only that submission, keeping repeated prompts pending.
- Queued transcript rows keep chat deliveries pending until consumed, late delivered receipts clear earlier failures, and transcript confirmation tolerates whitespace changes.
- Chat keeps repeated prompts pending until their own delivery settles, clears finished reply previews, and saves drafts separately for each computer.
- Home stops reading in the background when you're not on it; the menu bar keeps its approvals without it.

## [0.1.7] - 2026-10-14

- Home has one Finished block, right after Needs you: what ended while you were away comes first (with Dismiss), then recent worker returns and scheduled runs. It replaces Since you left and Recent returns.
- On macOS, Node extensions run in a sandbox that keeps them away from this desktop's key, its SSH connections and the Hook; everywhere, they start without the desktop's secrets in their environment.
- Home reads once at startup instead of twice.
- Settings › About shows the desktop and each computer's Hook version, with Copy for a bug report (computers numbered, not named).
- Drop an image on a session in the Agents sidebar to open it with the image attached to its next prompt.
- A new version shows as a chip in the titlebar with What's new, and Download or Restart to update.
- Home's Computers rows show each Hook's version; one behind the newest gets its update command to copy.
- A session waiting on you shows what the agent said last in the Agents sidebar.
- ⌘K lists the projects on every computer and opens one's page.
- A working session with no output for five minutes reads "stalled" on Home and in the sidebar, with a notification; one working only on background tasks says how many.
- Allow or Deny an approval from the menu bar icon's menu, or start a new agent from it.
- What finished while you were away also lists the pull requests whose checks passed or failed.
- Settings › Notifications is grouped (what notifies, quiet hours, where the needs-you count shows), with quiet hours and a separate switch for stalled-agent notifications.
- Continue a session in another agent (Codex, Claude on another account, OpenCode, Copilot) from its sidebar menu or ⌘K: it writes a hand-off and the new agent picks up in the same folder.
- Relinking a computer you removed works without restarting the desktop.
- A web preview only answers on its own 127.0.0.1 address, so the desktop's sign-in cookie never reaches the previewed server.
- Reply to an agent that is waiting on you right from Home.
- Quick chat: ask phren about a project from its memory, without tools, from the project page or ⌘K; ⌘K's `?` search offers to ask the question in one.
- One name for starting an agent everywhere: New agent (⌘K, project pages, the menu bar).
- Launching Phren again brings back a window the menu bar icon hid.
- Projects opens faster: cards show as soon as the list is known, and a store file shared by several computers is read once (78 Hook requests down to 32 with three computers).
- Sections no longer wait on a Hook health check before their first read, and Tasks shows the project you were on (or the one an agent is working in) as soon as its tasks arrive, with the rest filling in.
- Previews and Review's trains no longer re-read every computer on each agent update, only on their own timer or when a computer comes or goes.
- Projects and Tasks load in the background a few seconds after Phren starts, so the first visit opens instantly; Tasks re-reads on open only when its last read is over 30 seconds old.
- Projects, Tasks and Memory show placeholder cards and rows shaped like their content while they load, instead of a Loading line.
- ⌘1–⌘9 (Ctrl+1–9 on Linux) open the titlebar's sections in order; each pill's tooltip shows its shortcut.
- Schedules and Conductor read once when first opened (they read up to three times), and resting the pointer on Review, Projects, Fleet or their sections starts their first read before the click.

## [0.1.6] - 2026-10-13

- Summon Phren with ⌘K open from any app: ⌘⇧Space (Ctrl+Shift+Space on Linux and Windows), changed in Settings › Keys.
- A menu bar icon (system tray on Linux and Windows) shows how many sessions need you and opens one; on a Mac, closing the window keeps Phren running there.
- Reply to a waiting agent from its notification (macOS); clicking a notification opens its session.
- Since you left: Home lists the turns agents finished while you were away.
- What an agent said last shows under Home's rows and in its notification (Hook 0.3.45).
- ⌘K lists the open pull requests on watched sessions.

## [0.1.5] - 2026-10-13

- Merge when checks pass, armed from Changes › PRs.
- Composer recall: what Phren knows about the prompt you are typing.
- Branch tasks on the pull request and the project's Code block.
- Fix it on a failing check launches an agent with the failure.
- A Checks strip on Home.
- Ask Phren's memory from ⌘K with `?`.
- Projects' Launch agent opens the shared launch sheet.

## [0.1.4] - 2026-10-13

- Seen this before on a failing check.
- Notifications when a session branch's checks fail or pass.
- A typed answer stays in a question or password card; no writes to a closed terminal.

## [0.1.3] - 2026-10-13

- Phren remembers card in Changes.
- Project Code block with host, branch, pull requests and checks.
