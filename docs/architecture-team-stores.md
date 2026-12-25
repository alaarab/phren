# Team Stores Architecture — RFC v2

## Implementation Status

| Phase | Status | Notes |
|-------|--------|-------|
| Phase 1: Store Registry + Read Path | COMPLETE | Store registry, store-qualified IDs, multi-store search, per-store sync, `store_list` MCP tool, CLI `store add/list/remove/sync` |
| Phase 2: Explicit Team Writes | 90% complete | Journal append format, write routing, per-store git sync, provenance. `phren promote` copies one matching finding. |
| Phase 3: Team Features | 40% | Design documented below. Consolidation not yet store-aware. Cross-store skills and advisory dedup not started |

Incorporates feedback from GPT-5.4 architectural review.

## Problem

Phren is currently single-store. One `~/.phren` per user. Federation exists but is read-only.
Users want:

1. **Personal + team stores** — personal findings stay private, team findings are shared
2. **Multiple team stores** — e.g., one for "forge team", one for "company-wide"
3. **Multi-user attribution** — who added what, when, from which machine
4. **Shared git repo** — team members push/pull the same store
5. **Project routing** — a project's findings go to the right store automatically

## Current State

| Capability | Status | Notes |
|-----------|--------|-------|
| Single primary store | ✅ | `~/.phren` or `$PHREN_PATH` |
| Federation read-only | ✅ | `PHREN_FEDERATION_PATHS` — search across stores, no writes |
| Actor provenance | ✅ | `PHREN_ACTOR`, machine, tool, model tracked per finding |
| RBAC | ✅ | admins/contributors/readers per store and per project |
| Profiles | ✅ | Machine→profile mapping, project filtering |
| Git sync | ✅ | Stop hook: commit + push, pull with markdown merge |
| Scope isolation | ✅ | Memory scopes (researcher/builder/shared) |
| Conflict resolution | ✅ | generated `## Now` and `What phren knows` blocks take the incoming side; FINDINGS.md and the task archive union-merge; any other conflict aborts and names its files |

## Design Principles (from review)

1. **Store-qualified identity everywhere** — `store/project` not bare `project`
2. **Single source of truth for routing** — registry owns it, not project files
3. **Read path first, write path later** — don't ship ambiguity into the core model
4. **Append-only for team writes** — monolithic markdown mutation won't scale
5. **Explicit promotion, not silent routing** — `promote personal → team` instead of auto-routing
6. **Immutable store IDs** — store names are mutable config; use UUIDs for provenance

## Phase 1: Store Registry + Read Path

### Store Registry

> **Current layout (2026-09).** Only the primary entry lives in the synced `~/.phren/stores.yaml`. Team and readonly entries, in the same shape, live in `~/.phren/.runtime/attached-stores.yaml` on each machine that joined them, so using a personal store never attaches a machine to a team store. The combined example below shows one machine's view.

```yaml
# ~/.phren/stores.yaml + ~/.phren/.runtime/attached-stores.yaml
stores:
  - id: "a1b2c3d4"              # Immutable UUID (generated on create/add)
    name: personal
    path: ~/.phren
    role: primary                # Read + write, default target
    sync: managed-git

  - id: "e5f6g7h8"
    name: forge-team
    path: ~/.phren-stores/forge-team
    role: team                   # Read-only in phase 1, write in phase 2
    remote: git@github.com:example-org/phren-forge.git
    sync: managed-git

  - id: "i9j0k1l2"
    name: company
    path: ~/.phren-stores/company
    role: readonly               # Always read-only
    remote: git@github.com:example-org/phren-company.git
    sync: pull-only
```

### Store Roles

| Role | Read | Write | Git Sync | Use Case |
|------|------|-------|----------|----------|
| `primary` | ✅ | ✅ | ✅ | Personal store — default write target |
| `team` | ✅ | phase 2 | ✅ | Shared team store |
| `readonly` | ✅ | ❌ | pull only | Reference store |

### Store-Qualified Identity

All tools switch from bare `project` to `store/project`:

```
# Before (ambiguous with multi-store)
get_findings(project: "forge")

# After (unambiguous)
get_findings(project: "forge")           # Resolves via registry (single match → use it)
get_findings(project: "forge-team/forge")  # Explicit store-qualified
```

Resolution when bare `project` is used:
1. Search all readable stores for a project named `project`
2. If exactly one match → use it
3. If multiple matches → return error listing stores: "forge exists in personal, forge-team. Use store/project to disambiguate."

Internal IDs use immutable store ID: `e5f6g7h8/forge` (not store name).

### Search Across Stores

Replace federation with store-aware search:

```
search_knowledge(query, project?)
  ├─ Load store registry
  ├─ For each store with read access:
  │   ├─ Build/cache FTS5 index (one per store)
  │   └─ Search with query
  ├─ Merge results, tag with store name + store ID
  ├─ Apply profile filtering (if active)
  └─ Return with provenance (no cross-store dedup)
```

`PHREN_FEDERATION_PATHS` becomes a legacy alias — auto-mapped to `readonly` store entries.

### CLI Commands (Phase 1)

```bash
# Join an existing team store (read-only access)
npx @phren/cli store add forge-team \
  --remote git@github.com:example-org/phren-forge.git

# List stores and their status
npx @phren/cli store list

# Remove a store (local only)
npx @phren/cli store remove forge-team

# Pull all stores, then push writable ones
npx @phren/cli store sync
```

### MCP Tool Changes (Phase 1 — read path only)

| Tool | Change |
|------|--------|
| `search_knowledge` | Search all readable stores, tag results with store |
| `list_projects` | Aggregate across stores, prefix with store name |
| `get_project_summary` | Accept `store/project` format |
| `get_findings` | Accept `store/project`, read from correct store |
| `get_memory_detail` | ID includes store provenance |
| `health_check` | Report per-store sync status |
| `session_start` | Pull all stores |

New tools:
| Tool | Purpose |
|------|---------|
| `store_list` | List registered stores and status |

All write tools continue to target primary store only in phase 1.

### Store Discovery

Team stores include a bootstrap file committed to their repo:

```yaml
# .phren-team.yaml (in the team store repo root)
name: forge-team
description: "Forge platform team knowledge"
default_role: team
```

When `phren store add <name> --remote <url>` clones, it reads this file to populate the registry entry.

## Phase 2: Explicit Team Writes

### Promotion Model (not auto-routing)

```bash
# Promote a finding from personal to team store
phren promote forge "finding text..." --to forge-team

# Add finding directly to team store
phren finding add forge-team/forge "Always validate JWT expiry..."
```

MCP tool:
```
add_finding(project: "forge-team/forge", finding: "...")  # Explicit store target
add_finding(project: "forge", finding: "...")            # Goes to primary (default)
```

### Append-Only Journal for Team Stores

Team stores do NOT use monolithic `FINDINGS.md` for writes. Instead:

```
forge-team/
├── forge/
│   ├── FINDINGS.md              # Materialized view (generated, read-only)
│   ├── journal/                 # Append-only entries (one file per actor/day)
│   │   ├── 2026-03-24-sam.md
│   │   ├── 2026-03-24-edward.md
│   │   └── 2026-03-25-sam.md
```

Journal files are append-only — no conflicts possible. An entry carries the same ID, date, scope and source comments as a finding in FINDINGS.md, and search, recall and `get_findings` treat it as one. `FINDINGS.md` is regenerated from journal entries periodically (consolidation compacts them).

**Why this works with git:**
- Git handles many small appended files well
- No rebase storms — each actor writes their own file
- Merge is trivial — just include both sides
- `FINDINGS.md` is a generated artifact, not a source of truth

### Write Routing (Phase 2)

Single source of truth: **the store registry** owns project→store mapping.

```yaml
# ~/.phren/.runtime/attached-stores.yaml (this machine only)
stores:
  - id: "e5f6g7h8"
    name: forge-team
    path: ~/.phren-stores/forge-team
    role: team
    remote: git@github.com:example-org/phren-forge.git
    projects:               # Registry is the ONLY routing source
      - forge
      - forge-api
      - forge-ui
```

No `store:` field in `phren.project.yaml` — avoids dual-source drift.

```typescript
function resolveWriteStore(project: string): StoreEntry {
  // 1. If store-qualified ("forge-team/forge"), use explicit store
  const [storeName, projectName] = parseStoreQualified(project);
  if (storeName) return registry.get(storeName);

  // 2. Check registry project claims
  for (const store of registry.stores) {
    if (store.projects?.includes(project)) return store;
  }

  // 3. Default to primary
  return registry.primary;
}
```

### Git Sync Per Store

Session start pulls every attached store; a pull commits the store's local writes before merging. In a team store every automatic commit takes only the team-safe paths (journals, findings, truths, notes, summaries, reference, skills and project config); any other file, staged or not, stays on your computer. The primary store is pushed by the background sync the Stop hook schedules. The same background sync then commits each team store's team-safe paths and pushes any team store that is dirty or ahead of its upstream, and session start schedules it whenever a pull leaves a team store ahead. `push_changes` runs the same team-store sync. Readonly and `pull-only` stores are only pulled.

```
Session start
├─ For each attached store: pull (commit local writes, merge, never rewrite)
└─ Any team store ahead → schedule background sync

Background sync (scheduled by Stop or session start)
├─ Primary store: push, merge and retry on rejection
└─ For each team store that may push:
    ├─ git add the team-safe pathspecs, commit if staged
    └─ push when ahead of upstream (merge and retry on rejection)
```

### Provenance in Findings

```markdown
- [pattern] Always validate JWT expiry before refresh
  <!-- phren:cite {"created_at":"2026-03-24","actor":"edward","machine":"ED-LAPTOP","tool":"claude","store_id":"e5f6g7h8"} -->
```

Uses immutable `store_id`, not mutable store name.

## Phase 3: Team Features

### Skills in Team Stores

Team stores can have `skills/` directories. Resolution order:
1. Personal store skills (highest priority — local overrides win)
2. Team store skills (read-only, inherited)
3. Global skills

No copying: a team-store project's skills stay in the team store. `phren link` and the post-pull refresh symlink them into `<repo>/.claude/skills` for every team-store project with a checkout on this machine (its `sourcePath`, else a folder of the same name under the usual project roots), whether or not the machine's profile lists the project. Profiles filter the primary store only; a team store narrows itself with its own `projects` subscription.

### Consolidation

- **Per-store only** for mutations — each store consolidates independently
- Daily background upkeep covers writable attached stores and their subscribed projects, using each store's own retention policy and review queue. Each attached store's `.config/maintenance-writer.json` lease must belong to this computer before any upkeep writes; the primary lease does not authorize team-store writes. Leases renew daily and expire after three days. Read-only, missing and non-Git attachments are skipped.
- **Cross-store advisory** — `phren maintain consolidate --cross-store` produces promotion candidates but doesn't auto-mutate

### Cross-Store Finding Dedup

- **Never dedupe on write** — show both with store provenance
- **Explicit promote** — `phren promote <project> "finding" --to team-store` copies a personal finding to team
- **Advisory at search time** — flag near-duplicates across stores in search results

### RBAC Reality Check

Client-side RBAC is **policy, not security**. For real enforcement:
- Team stores should use git branch protections
- Optional: merge bot that validates provenance before accepting pushes
- RBAC remains useful as a UX guard against accidental writes to wrong store

## Migration Path

1. **No breaking changes** — existing single-store setups work as-is
2. `stores.yaml` is optional — if missing, current behavior (single primary store)
3. `PHREN_FEDERATION_PATHS` still works — auto-mapped to `readonly` store entries
4. `phren init` unchanged — creates primary store
5. `phren store add` is the new entry point for team stores
6. Bare `project` names continue to work when unambiguous

## Build Order

1. **Store registry** — `stores.yaml` parsing, store ID generation, CLI `store add/list/remove`
2. **Store-qualified IDs** — `store/project` parsing in all tool input handlers
3. **Multi-store read path** — per-store FTS5 indexes, search across stores with provenance
4. **Per-store sync** — pull all stores on session start, health reporting per store
5. **Explicit team writes** — `--store` flag, `promote` command, journal append format
6. **Journal materialization** — generate `FINDINGS.md` from journal entries
7. **Team features** — cross-store skills, advisory dedup, consolidation

## Non-Project Data Ownership

| Data | Lives in | Shared across stores? |
|------|----------|----------------------|
| Sessions (`.sessions/`) | Primary store only | No |
| Runtime (`.runtime/`) | Primary store only | No |
| Profiles (`profiles/`) | Primary store only | No |
| Machines (`machines.yaml`) | Primary store only | No |
| Store registry (`stores.yaml`) | Primary store only | No |
| Review queue | Per-store, per-project | No |
| Truths/pinned memory | Per-store | No |
| Reference docs | Per-store, per-project | No |
| Skills | Per-store (with inheritance) | Read-only from team |
| Config/policies | Per-store (team store can set team-wide policy) | No |
| Hooks | Primary store only | No |
