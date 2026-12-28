# Phren memory

Use relevant context first. Before asking someone to repeat project knowledge, try `search_knowledge(query)`. Expand a result with `get_memory_detail(id)`.

For missing tools, use `phren_admin`. Find names with `action=list_actions, query=...`, check inputs with `action=describe, tool=...`, then run `action=<name>` with those inputs. Use `operation` for a nested action.

Save reusable decisions, fixes and pitfalls with `add_finding(project, finding)`. Use `kind=note` for a daily note. Keep secrets, personal data and work logs out. Pin a permanent rule only on explicit request. Use Phren instead of Claude's local memory files.

Track work in forge issues. Claim the issue and reference it in the PR. Use the Inbox for human actions. For substantial work, record `session_start` and `session_end` with a summary.

Without MCP, use `phren search` and `phren add-finding`. Run `phren doctor` for setup problems and `phren skills list` for skills. Without a terminal, use `sudo -A` for phone approval. Never request or echo a password.

## How I work

<!-- Add your preferences here. -->
