# Phren for VS Code

Phren is a local memory layer for AI coding agents: projects, findings, notes, truths, skills, hooks and reference docs, all on your machine. This extension connects VS Code to that store and its MCP server so you can inspect and maintain memory without leaving the editor.

The extension talks to your local Phren install over stdio. It can run `npx @phren/cli init` during onboarding or from its setup commands.

## Requirements

- **Phren installed and initialized.** Run `npx @phren/cli init` (no global install needed). This is the same step that registers phren with your coding agents. The extension can also run it for you.
- **Node.js on the machine that runs the extension.** The extension spawns the MCP server with a real `node` binary; VS Code's built-in Electron binary will not work.
- **A store**, at `~/.phren` by default or wherever `phren.storePath` points.

If the sidebar or graph is empty, check that these are set up first (see [Troubleshooting](#troubleshooting)).

## Setup

The extension finds the MCP server on its own. `phren.nodePath` defaults to `node`, and `phren.storePath` defaults to `~/.phren`. Set any of them when the defaults do not fit.

### Settings

| Setting | Default | Allowed values | What it changes |
|---------|---------|----------------|-----------------|
| `phren.mcpServerPath` | `""` | String path; blank means auto-detect | Path to the MCP server entrypoint (`index.js`). Blank checks `PHREN_MCP_SERVER_PATH`, `PHREN_MCP_PATH`, global npm, `phren` on `PATH`, MCP config files and the npx cache. |
| `phren.nodePath` | `node` | String command or path | Node binary used to spawn the MCP server and run the uninstall command. Bare names stay as written; `~/` and paths with a slash are resolved. |
| `phren.storePath` | `""` | String path; blank means `~/.phren` | Store directory for the MCP server, sidebar, activity log, graph, profiles and machines file. |
| `phren.onboardingComplete` | `false` | `true`, `false` | Kept by the extension itself: set to `true` after first-run onboarding succeeds and cleared on uninstall. A `<store>/.onboarding-complete` marker also skips onboarding while the store is ready. |
| `phren.findingSensitivity` | `balanced` | `minimal`, `conservative`, `balanced`, `aggressive` | When explicitly set in VS Code, saved to Phren's `findingSensitivity` config. Defaults are never sent. Changing it shows a notification with that level's capture limit. |
| `phren.proactivity` | `high` | `high`, `medium`, `low` | When explicitly set in VS Code, saved to Phren's `proactivity` config. Defaults are never sent. |
| `phren.proactivityFindings` | `high` | `high`, `medium`, `low` | When explicitly set in VS Code, saved to Phren's findings proactivity (`scope: "findings"`). Defaults are never sent. |
| `phren.autoExtract` | `true` | `true`, `false` | **Not read** — no code reads its value or applies it. |
| `phren.autoCapture` | `false` | `true`, `false` | **Not read** — no code reads its value or applies it. |
| `phren.hooksEnabled` | `true` | `true`, `false` | When explicitly set in VS Code, enables or disables all Phren hooks through `toggle_hooks`. Defaults are never sent. |
| `phren.semanticDedup` | `false` | `true`, `false` | Read only to show a notification when turned on. Not sent to Phren and does not change Phren's dedup setting. |
| `phren.semanticConflict` | `false` | `true`, `false` | Read only to show a notification when turned on. Not sent to Phren and does not change Phren's conflict setting. |
| `phren.llmModel` | `""` | `""`, `claude-haiku-4-5-20251001`, `claude-sonnet-4-6`, `claude-opus-4-6`, `gpt-4o-mini`, `gpt-4o` | Not sent to Phren and does not set `PHREN_LLM_MODEL`. Used to warn about costly models while semantic dedup or conflict detection is on, and to offer "Switch to Haiku". |

Example `phren.mcpServerPath`:

```
/path/to/node_modules/@phren/cli/dist/index.js
```

Open the Phren icon in the activity bar to load your projects, skills, machines, review queue, hooks, graph and manage sections. The **Get Started with Phren** walkthrough opens when Phren is not set up, and **Phren: Install Backend** / **Phren: Initialize Store** can run `npx @phren/cli init` from inside the editor.

## What You Get

The Phren activity bar container has two views:

### Explorer

The main view, structured around real Phren objects:

- **Projects** — grouped by store when more than one store exists, or into This Device / Other Machines when the device context lists active projects. Each project expands into Findings, Notes, Truths, Sessions, Review Queue, Hooks and Reference. Findings, Notes and Sessions are grouped by date; the Review Queue is grouped into Review, Stale and Conflicts.
- **Skills** — grouped by source, with global first.
- **Machines** — the machine and profile from `~/.phren/.machine-id`, `machines.yaml` and profile files.
- **Review Queue** — review items grouped by project and section.
- **Hooks** — hook state for each tool, custom hooks and recent hook errors.
- **Fragment Graph** — opens the fragment graph.
- **Manage** — health and sync state for each store.

Project rows show the active star, review or conflict counts, and the project brief. Finding rows show a date, or `(superseded)`, `(conflict)` or `(possible duplicate)`, with details in the tooltip. Note rows show the time and `promoted`. Clicking a finding opens its detail panel; clicking a note, skill, truth or reference file opens that item. Actions in rows, menus and the title bar add findings, notes and projects; filter findings by date; promote, edit or remove notes; remove, supersede or retract findings; toggle hooks and project hooks; and archive or restore projects. Queue item clicks call `phren.openQueueItem`, which has no registered handler. Session rows expand into their findings.

### Activity

A live feed of the last 60 entries in `<store>/.runtime/lookup-events.jsonl`, newest first. Each row shows the recalled file and query; the tooltip adds the project, type and snippet. New lookups flash briefly in the status bar.

### Status bar

A Phren item shows the active project, health and sync state. Click it to run **Phren: Doctor**; when disconnected, click it to run **Phren: Show Log**.

### Fragment graph

**Phren: Show Fragment Graph** opens the shared 3D memory viewer in a webview: animated nodes for projects, findings, fragment entities and reference docs, grouped by topic, with search and filter controls, zoom buttons, a view reset and a layout reset. Arrow Left/Right step between projects or through the open dossier. Arrow Up/Down and Enter move and select in the project panel. Escape clears the selection; Delete or Backspace removes a selected finding.

### Editor integration

- Select text in any editor, right-click, and pick **Phren: Search Memory for Selection** to open the search quick pick prefilled with the selection or the word under the cursor.
- With a selection, the editor context menu also has **Phren: Add Finding** and **Phren: Add Note**. **Phren: Add Finding** prefills the finding text and cites the file and line.
- Notes can be edited, removed, or promoted to findings from the sidebar.

## Commands

### Command Palette

Available via `Ctrl+Shift+P` / `Cmd+Shift+P`:

| Command | Keybinding | Description |
|---------|-----------|-------------|
| `Phren: Search Knowledge` | `Ctrl+Shift+K` / `Cmd+Shift+K` | Search the store in a quick pick; choosing a result opens a webview panel with its content. |
| `Phren: Show Fragment Graph` | — | Open the 3D fragment graph in a webview. |
| `Phren: Refresh` | — | Clear and reload the sidebar tree and reinitialize the status bar. |
| `Phren: Add Finding` | — | Save a finding to the active project, or pick a project. With an editor selection, it prefills the text and cites the file and line. Also on the Findings category and the editor context menu. |
| `Phren: Add Note` | — | Add a note to the active project, or pick a project. With a selection, it prefills the note text. Also on the Notes category and the editor context menu. |
| `Phren: Add Project` | — | Choose a workspace folder or browse, pick an ownership mode (detached, phren-managed, repo-managed), and add the project. Also in the Explorer context menu and title bar. |
| `Phren: Set Active Project` | — | Pick the active project for commands. |
| `Phren: Pin Memory` | — | Pin a truth for the active project, or pick a project. Truths are injected every session and never decay. |
| `Phren: Sync` | — | Commit and push store changes through Phren, then refresh. |
| `Phren: Doctor` | — | Run the health check and write its report to the "Phren" output channel. |
| `Phren: Hooks Status` | — | List global and per-tool hook status in the "Phren Hooks" output channel. |
| `Phren: Toggle Hooks` | — | Pick Enable All Hooks or Disable All Hooks to toggle hooks globally. |
| `Phren: Set This Machine's Profile` | — | Pick a profile from the store and map this machine to it in `machines.yaml`; offers reload or opening the file. |
| `Phren: Set Machine Alias` | — | Rename this machine's entry in `~/.phren/machines.yaml`. |
| `Phren: Open machines.yaml` | — | Open `~/.phren/machines.yaml` in the editor. |
| `Phren: Project Config (Quick Edit)` | — | Pick a project and edit its proactivity, finding sensitivity or retention TTL. |
| `Phren: Open Settings Dashboard` | — | Open the Phren settings webview for Phren's own config, initially scoped to the active project if there is one. |
| `Phren: Show Log` | — | Open the "Phren" output channel, where the extension logs what it does. |
| `Phren: Install Backend` | — | Run `npx @phren/cli init --yes` for the configured store. For a missing store it asks new or clone with a URL; offers reload on success. |
| `Phren: Initialize Store` | — | Run `npx @phren/cli init --yes` for the configured store, with new-store or clone-URL choice; offers reload on success. |
| `Phren: Advanced Setup` | — | Open the setup webview. Apply saves finding sensitivity and proactivity to Phren; the other fields are not applied. |
| `Phren: Getting Started` | — | Open the Get Started with Phren walkthrough. |
| `Phren: Start Session` | — | Declared in `package.json`; no handler is registered. |
| `Phren: End Session` | — | Declared in `package.json`; no handler is registered. |
| `Phren: Search Memory for Selection` | — | Open the search quick pick for the selected text or the word under the cursor. Also in the editor context menu; in the Command Palette when an editor is open. |
| `Phren: Uninstall Phren and Delete Store` | — | Confirm with the store path and counts, run Phren's `uninstall --yes`, delete the store, remove the global package if installed, and reset onboarding. |

### Sidebar and Context Menu

These fire from the Phren sidebar, a tree item, or the editor context menu:

| Command | Where it appears | Description |
|---------|-----------------|-------------|
| `Phren: Toggle Skill` | Hidden from Command Palette; no menu entry (the skill editor has its own toggle button) | Toggle a skill's enabled state when invoked with a skill name, source and current state. |
| `Phren: Toggle Hook` | Hook row inline action and click | Toggle hooks for one tool. |
| `Phren: Toggle Project Hook` | Project hook row inline action and click | Cycle a project hook override: inherit, override off, override on, inherit. |
| `Phren: Open Session Overview` | Session item inline action in `package.json`; no handler registered | Declared only; no handler is registered. Session rows expand into their findings. |
| `Phren: Copy Session ID` | Session item context menu in `package.json`; no handler registered | Declared only; no handler is registered. |
| `Phren: Filter Findings by Date` | Findings category inline action | Set Today, Last 7 days, Last 30 days or a custom YYYY-MM-DD range on the findings list, or clear the filter. |
| `Phren: Remove Finding` | Finding row inline action | Confirm and remove that finding by stable ID or text. |
| `Phren: Supersede Finding` | Finding item context menu | Ask for replacement text and mark the finding superseded. |
| `Phren: Retract Finding` | Finding item context menu | Ask for a reason and retract the finding. |
| `Phren: Resolve Contradiction` | Finding context menu condition (`viewItem == phren.finding.contradicted`); finding rows set `phren.finding`, so no menu item appears | Ask for the other finding and a resolution, then call `resolve_contradiction`. The finding detail panel has its own button for contradicted findings. |
| `Phren: Open Note` | Note item click | Open the note text in an untitled Markdown editor in preview mode. |
| `Phren: Edit Note` | Note item context menu | Edit the note text. |
| `Phren: Remove Note` | Note item context menu | Confirm and remove the note. |
| `Phren: Promote Note to Finding` | Note item inline action (not already-promoted notes) | Choose an optional finding type and promote the note to a finding. |
| `Phren: Toggle Project` | Project row inline action | Confirm and archive or restore the project. |
| `Phren: Doctor Fix` | Hidden from Command Palette; no menu entry | Call `doctor_fix` to relink hooks, symlinks, context and memory pointers. |
| `Phren: Configure Machine` | Manage section, Machine row click (hidden from Command Palette) | Ask for a machine name, write `~/.phren/.machine-id`, then offer reload or opening `machines.yaml`. |
| `Phren: Open Machines Config` | Configure Machine prompt button (hidden from Command Palette) | Open `<store>/machines.yaml` in the editor, creating a template file if it is missing. |
| `Phren: Open Truth` | Truth item click (hidden from Command Palette) | Open the truth text in an untitled Markdown editor. |

## WSL and Remote

The extension declares `extensionKind: workspace`, so it always runs on the **workspace side**, not on your local UI machine. In a WSL window (or an SSH / Dev Container / Remote window) that means the extension runs inside the remote environment, and the phren CLI and the store must both live there too:

- Install and initialize phren **inside WSL** (or on the remote host), in the same environment VS Code connects to. `phren` from your Windows or macOS shell is not visible to the extension.
- The store must be reachable at that environment's `~/.phren`, or point `phren.storePath` at a path inside the environment.
- `phren.nodePath` must be a `node` binary inside that environment.

This is deliberate: the extension spawns `node` and reads the store directly, so running on the workspace side avoids shipping your store over the wire and keeps file paths valid.

## Troubleshooting

- **Open the log first.** Run **Phren: Show Log** to open the **"Phren"** output channel. It records the resolved MCP server path, store path, spawn failures, tool errors and other detail the extension hits.
- **Health checks.** Run **Phren: Doctor** for a report on the install, store, index and hooks in the **"Phren"** output channel. **Phren: Doctor Fix** (hidden from the Command Palette) calls `doctor_fix` to relink hooks, symlinks, context and memory pointers. The status bar item links to Doctor, or to Show Log when disconnected.
- **Empty sidebar or graph.** Usually the extension cannot find phren or the store. Confirm `npx @phren/cli init` has run in the environment where the extension is active, then check `phren.mcpServerPath`, `phren.nodePath`, and `phren.storePath`.
- **Empty fragment graph.** When there is nothing to draw, the graph shows the reason in place of the nodes — no projects found, no findings yet, or a project load error. Add a project or findings, then refresh.
- **In WSL or Remote**, remember everything above must be installed in the remote environment, not just locally.

## Development

```bash
npm install
npm run compile
npm run package
```
