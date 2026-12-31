# Docs Map (Start Here)

Whitepaper deliverables are now intentionally minimal:

- `docs/whitepaper.tex` (source)
- `docs/whitepaper.pdf` (compiled report)
- Docs-site PDF link: `https://alaarab.github.io/phren/whitepaper.pdf`

To rebuild the PDF locally, use `tectonic` rather than `pdflatex`:

```bash
tectonic docs/whitepaper.tex --outdir docs
```

## Other docs in this folder

- [Sync conflicts across computers](sync-conflicts.md): How memory combines across computers and how to fix a conflict.
- `docs/architecture.md`: Data flow diagrams for hooks, MCP server, FTS5 index, and memory governance.
- `docs/architecture-team-stores.md`: Team-store and multi-store architecture notes.
- `docs/llms-install.md`: Installation guide, MCP setup, hooks and memory governance pipeline.
- [Command reference](cli.md): Every `phren` command, by what you want to do.
- `docs/environment.md`: Full reference for all environment variables with types and defaults.
- `docs/governance.md`: Governance model, review flows, and access controls.
- `docs/ide-setup.md`: IDE and editor integration setup notes.
- `docs/performance.md`: Retrieval and indexing performance notes.
- `docs/shell.md`: Interactive shell user guide: views, keyboard shortcuts, palette commands, the terminal Graph view, the splash.
- `docs/graph-viewer.md`: The 3D memory viewer: web UI, VS Code and iPhone navigation, node dossiers, selection camera, review and bulk actions.
- [Obsidian vault export](obsidian.md) covers linked Markdown notes, project filters, and regeneration.
- `docs/code-index.md`: Local code indexing, what changed, scoped browsing, most used, and notes remembered and sent to agents.
- [Forge issues](issues.md) covers repository selection, credentials, claims, and checklists.
- `docs/conductor.md`: Conductor launch, verified computers, dispatch, hand-off, standing grants and Siri controls.
- `docs/fanout.md`: Worker selection, manifests, permission failures, phone visibility and archive retention.
- `docs/schedules.md`: Scheduled prompts, run history and local reminders.
- `docs/browser-agent.md`: The browser agent: tasks, sign-ins, checks, a Hook-supervised Chromium profile, harness-neutral browser tools, threat model and guardrails.
- [Modules](modules.md): What each optional module adds, and how one is turned on.
- [Housekeeping](housekeeping.md): What the Hook watches and cleans on each computer, and what it leaves for you to decide.
- [Harnesses and accounts](accounts.md): Agents and Claude accounts per computer, and continuing on another account.
- [Release authority](authority.md): What agents may merge, publish or deploy without asking, per project.
- [Your own model server](own-model-server.md): A model on your own graphics card, used from every linked computer. [Local models](local-models.md) has a worked setup.
- [Studio](studio.md): Offer the phone a program that runs on this computer.
- [Conductor sets](conductor-sets.md): Design of linked computers and the conductor role.
- [Provider catalogues](agent-providers.md): Where `phren agent` gets its model lists.
- [Store format](store-format.md): The markdown that every phren program reads and writes.
- `docs/dreaming.md`: Dreaming, the offline pass that corrects and reorganizes a project's memory from recent transcripts: config, cadences, propose vs apply, proposal acceptance, pages, the injected budget, outputs, undo and the eval.
- `docs/desktop.md`: Phren desktop: installing, linking computers, sections, tiles and keys, desk-first approvals, trust model.
- `docs/api-reference.md`: MCP tools and Hook routes, including Code notes, model catalogues, file reads and live previews.
- `docs/footprint.md`: Files phren writes and external files Hook reads, including Claude Code's cached model catalogue.
- `docs/agent.md`: phren's coding agent (`@phren/agent`, run with `phren agent`): install, providers, MCP servers, permissions, memory, headless runs and the phone app.
- `docs/claude-code-plugin.md`: Installing phren as a Claude Code plugin, and how that differs from `phren init`.
- `docs/phren-hook.md`: Install and maintain the independent computer helper for the iPhone app.
- Screenshots used by the site and README: `shell-*.png` (terminal), `webui-graph.png` (the memory viewer, shared by the web UI and VS Code), `splash.gif`.
- `docs/feature-flags.md`: Feature flag reference (`PHREN_FEATURE_*` env vars).
- `docs/faq.md`: Common setup and workflow questions.
