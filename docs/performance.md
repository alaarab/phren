# Performance Tuning Guide

Practical guide to keeping phren fast as your knowledge base grows.

## What Phren adds to a request

In this four-request replay, switching from `core` to `lean` cut the tool definitions from **3,896 to 337 tokens**. The same search result appeared once in the reply. The `small` profile used 172 tokens of definitions and waited for a search. See [profile settings](api-reference.md#choosing-a-profile).

### Tool list

| Profile | Tools | Marked always loaded | Names | Descriptions | Input schemas | Serialized definitions |
|---|---:|---:|---:|---:|---:|---:|
| Before, core | 9 | 9 | 25 | 1,932 | 1,800 | 3,896 |
| After, lean | 4 | 0 | 12 | 65 | 225 | 337 |
| After, small | 2 | 0 | 6 | 43 | 104 | 172 |

All three clients received the same list for a given profile.

- Core listed `get_memory_detail`, `search_knowledge`, `get_project_summary`, `add_finding`, `list_issues`, `get_issue`, `revise_finding`, `session` and `phren_admin`.
- Lean lists `search_knowledge`, `get_memory_detail`, `add_finding` and `phren_admin` in that order.
- Small lists `search_knowledge` and `phren_admin`. Use `phren_admin` to look up or run a hidden tool without changing the list.

### One request and a whole conversation

The first request asks about a queue lease. The second includes a search answer. The third asks about priority lanes and the fourth asks an unrelated question. Each request includes the earlier messages. The **prompts** column shows the three hook outputs in order. **Total** sums the four inputs. **Fresh** sums the tokens outside the previous request's identical prefix, including the first request in full.

The tracked project produced **0 start-hook tokens** in every run. Separately, the optional global instructions linked for Claude Code went from 754 to 259 tokens in the shipped starter. When loaded verbatim they contribute that many tokens per request, or once per conversation with perfect prefix reuse. Existing custom instructions vary and are excluded from the table.

**Compact rows** (`clanker on`, the setting on fresh installs)

| Client | Profile | Prompts | Search answer | Request inputs 1 / 2 / 3 / 4 | Total | Fresh |
|---|---|---|---:|---|---:|---:|
| Claude Code and Codex, each | Before | 124 / 125 / 0 | 112 | 4020 / 4132 / 4257 / 4257 | 16,666 | 4,257 |
| Claude Code and Codex, each | Lean | 69 / 66 / 0 | 112 | 406 / 518 / 584 / 584 | 2,092 | 584 |
| OpenCode | Before | 0 / 0 / 0 | 112 | 3896 / 4008 / 4008 / 4008 | 15,920 | 4,008 |
| OpenCode | Lean | 0 / 0 / 0 | 112 | 337 / 449 / 449 / 449 | 1,684 | 449 |
| All three, each | Small | 0 / 0 / 0 | 112 | 172 / 284 / 284 / 284 | 1,024 | 284 |

**Text snippets** (`clanker off`)

| Client | Profile | Prompts | Search answer | Request inputs 1 / 2 / 3 / 4 | Total | Fresh |
|---|---|---|---:|---|---:|---:|
| Claude Code and Codex, each | Before | 164 / 166 / 0 | 299 | 4060 / 4359 / 4525 / 4525 | 17,469 | 4,525 |
| Claude Code and Codex, each | Lean | 50 / 48 / 0 | 133 | 387 / 520 / 568 / 568 | 2,043 | 568 |
| OpenCode | Before | 0 / 0 / 0 | 299 | 3896 / 4195 / 4195 / 4195 | 16,481 | 4,195 |
| OpenCode | Lean | 0 / 0 / 0 | 133 | 337 / 470 / 470 / 470 | 1,747 | 470 |
| All three, each | Small | 0 / 0 / 0 | 133 | 172 / 305 / 305 / 305 | 1,087 | 305 |

### What breaks a prefix cache

For a provider or local server that reuses exact prefixes, **zero previous tokens were invalidated** in the append-only replay, before and after. The tool list stayed byte-identical throughout each run. For example, with lean snippets on Codex, requests 2–4 could reuse 387, 520 and 568 tokens. They added 133, 48 and 0 tokens.

If a host replaces the current hook text near the front instead, the first changed token also invalidates any history after it. Comparing the two relevant prompts on Claude Code and Codex gives the following counts, excluding any later history.

| Hook format | Profile | Prefix retained including tools | Previous tokens invalidated | New suffix |
|---|---|---:|---:|---:|
| Compact rows | Before | 3,930 | 90 | 91 |
| Compact rows | Lean | 359 | 47 | 44 |
| Text snippets | Before | 3,947 | 113 | 115 |
| Text snippets | Lean | 362 | 25 | 23 |

OpenCode and small had no hook text to replace, so the entire tool list survived. In all profiles, keep variable context after stable tools and prior turns when the host supports it. Actual cache policies, minimum lengths and eviction vary by server.

### Can the agent still find the answer?

The [fixed questions](../packages/cli/fixtures/recall-eval/cases.jsonl) use the 30 `pos-active-*`, `pos-topic-*` and `pos-older-*` cases. Ten questions target current findings, ten target topic files and ten target older archives. The [test](../packages/cli/src/recall/eval/recall-30.test.ts) asks each question verbatim, using the fixture's project when specified. One question searches globally. It checks for a labelled phrase absent from the question. A hit requires the answer to appear in the rendered context or the tool reply.

| Retrieval path | Before, core | After, lean | After, small |
|---|---:|---:|---:|
| Automatic prompt recall, text snippets | 30/30 | 30/30 | Off by design |
| Explicit search, up to three results | 30/30 | 30/30 | 30/30 |
| Compact search, opening the first three IDs | 30/30 | 30/30 | 30/30 |

For compact search the test reads the returned IDs in order, without consulting the answer key to select a row. Small expands IDs through `phren_admin`. These scores measure answer availability under a fixed calling pattern. No language model chose when to search or judged the answers. OpenCode uses the explicit path.

### How to reproduce the counts

From a checkout with workspace dependencies installed, run the replay with the same tokenizer for all three profiles.

```sh
npm install --prefix .scratch --ignore-scripts --no-audit --no-fund gpt-tokenizer@3.4.0
encoder=../.scratch/node_modules/gpt-tokenizer/esm/encoding/o200k_base.js
pnpm exec tsx scripts/lean-cost.ts --encoder "$encoder" --profile core
pnpm exec tsx scripts/lean-cost.ts --encoder "$encoder" --check
pnpm exec tsx scripts/lean-cost.ts --encoder "$encoder" --profile small --check
pnpm exec vitest run --silent=false packages/cli/src/recall/eval/recall-30.test.ts
```

Repeat the three replay commands with `--clanker` for compact rows. The before column replays the preserved `core` profile. To reproduce the earlier starter size, use the starter from `92d45693`. The replay starts a local stdio client and Phren from source with an isolated home and synthetic store. It calls the memory module's registered hooks and asks for the tool list on each request. OpenCode uses an explicitly connected MCP server. Its default memory module registers neither a start nor a prompt hook. The fixture uses a tracked project, an existing finding and no sync failure. Setup notices, custom hooks, optional roles such as conductor, client wrappers and personal instruction files can add text outside this scenario.

All counts use the same `o200k_base` vocabulary so the payloads can be compared across clients. The script normalizes paths, dates, digest values and timing widths, counts each message separately and omits non-Phren content. Individual fields are tokenized separately. Definitions include the serialized JSON array of names, descriptions and input schemas, so the total can differ from the sum of the fields. This assumes the client sends every listed definition. Clients may defer tools, rewrite schemas, add framing or use a different tokenizer. The results measure Phren's contribution under these assumptions. They do not predict billed tokens or actual cache hits.

## 1. Index Performance

### 3-Tier Caching System

The FTS5 index uses three layers of caching to avoid unnecessary rebuilds:

| Tier | Mechanism | What it skips |
|------|-----------|---------------|
| **Sentinel** | `index-sentinel.json` in `.runtime/` stores a hash + timestamp. If no project directory has been modified since the sentinel was written, the entire glob + hash step is skipped. | File discovery, hashing |
| **File hashes** | Each cached database has a `<hash>.json` snapshot beside it: its files' content hashes, a key of everything else that decides the index (schema and package version, profile, index policy, topic configs, project files, manual links, `global/shared` imports) and each project's topic digest. After a change, the files whose hash changed are applied to the last database whose key matches (incremental update), and a project whose derived topics changed has its reference docs re-indexed with the new hints. A different key, or more than half of the tracked files missing, forces a full rebuild. | Parsing unchanged files |
| **DB cache** | The SQLite FTS5 database is cached to `$TMPDIR/phren-fts-<uid>/<storeKey>/<hash>.db`. A sentinel-hit with a valid DB file returns immediately without touching any project files. | Everything |

### Live MCP freshness

Each MCP process keeps its own metadata baseline, so another process rebuilding
the shared cache cannot hide changes from an older live database. Tool calls
check known file and directory stats at most once per second. Unchanged checks
perform no glob, document read or database reload. Changes coalesce into one
refresh through the existing write queue; no extra polling timer or remote
Git check is introduced. A busy rebuild lock is waited out for up to
`PHREN_INDEX_BUSY_WAIT_MS` (5 s) with jittered backoff, outside the write
queue; after that the call is served from the last good index and the
baseline stays dirty. A lock whose owning pid is gone counts as free. File fingerprints include change time and inode as
well as mtime and size, so atomic replacements that preserve mtime still update.

### When Full Rebuilds Happen

- First run after install (no cache exists)
- Schema version bump (internal `INDEX_SCHEMA_VERSION` changes between releases)
- More than 20% of previously-indexed files are deleted
- Cached DB file is missing or empty (e.g. `/tmp` was cleaned)

### Slow Filesystem Warning

```
PHREN_SLOW_FS_WARN_MS=3000
```

If any index build or filesystem operation exceeds this threshold, a warning is logged. Lower it on fast NVMe storage to catch regressions; raise it on network-mounted home directories.

### Hook and shell costs

- Hooks run from bundled chunks (`src/launch.ts`). Each hook command in `cli-registry.ts` imports only its own handler; `hook-startup-graph.test.ts` guards this.
- Files that feed the index hash must not be rewritten with the same text: a new modification time rebuilds the index.
- The Hook resolves panes from the terminal snapshot's own process list. Reads that answer for every pane go through `sharedReads` (`src/bridge/shared-reads.ts`), which never returns a result older than the request. Sends and approvals always look live. Keep `MAX_INDEXES` in `transcript-index.ts` above the number of live panes.
- The shell graph rebuilds when store content or memory scores change, not when the usage or audit logs grow.

## 2. Finding Management at Scale

### Caps

| Variable | Default | Purpose |
|----------|---------|---------|
| `PHREN_FINDINGS_CAP` | `20` | Max findings per date section before consolidation triggers |
| `PHREN_CONSOLIDATION_CAP` | `150` | Max total findings before forced consolidation |

### How Consolidation Works

1. Old entries are archived into `<details>` blocks in FINDINGS.md.
2. A `<!-- consolidated: YYYY-MM-DD -->` marker is written after each consolidation pass.
3. The hook-prompt detects when 25+ entries exist after the last marker (or 60 days + 10 entries) and fires a one-time notice.

### Impact on Search

Archived content inside `<details>` and `<!-- phren:archive:start/end -->` blocks is **stripped before FTS5 indexing**. This keeps the index lean and prevents stale findings from polluting search results. The raw text is still in FINDINGS.md if you need it.

Topic archives stay indexed. Before injecting a topic bullet, the prompt hook reads its date from the same source file it checks for citations and applies the finding's age limit.

## 3. Context Injection Tuning

### Recall eval

Run `mise x pnpm@12.30.1 -- pnpm exec tsx scripts/recall-eval.ts` to measure
false injections by negative class, hit@3 across active and archived findings,
abstentions, retired-memory leaks, injected tokens and stage latency. The public
synthetic fixture guards known failure classes; tune retrieval thresholds only
against a private snapshot with `--store <path> --cases <file>`. Private runs
print aggregates, and per-case `--out <file>` is allowed only outside the
repository. Use `--write-baseline` to record the public fixture's score and
`--check` to detect changes; baselines omit machine-dependent timings. Two
ranking cases run against their own small fixture: each findings document carries
one dated heading, the score reads the latest heading, and the eval checks that
the older answer still makes the top three against newer distractors.

Judged precision asks whether each injected snippet was useful for its prompt.
Each (case prompt, snippet) pair is looked up in a JSONL cache of judgments
(`relevant`, `partial` or `irrelevant`, plus a one-line reason), keyed by a hash
of the prompt and the snippet text without comments or dates. Precision is
relevant pairs, plus half the partial ones, over judged pairs; the summary also
counts unjudged pairs. The eval never calls a model. The public cache is
`packages/cli/fixtures/recall-eval/judgments.jsonl`; a private run reads its own
with `--judgments <file>`, kept outside the repository. `--list-unjudged <file>`
(outside the repository) writes the rubric and each unjudged pair with its key;
a judge appends `{"key", "judgment", "reason"}` rows to the cache, and a later
row for a key replaces an earlier one. The rubric, also the cache's first row:
judge the snippet against the prompt alone, not the case's known item.
`relevant` answers the prompt or states something the agent would act on;
`partial` is on the prompt's subject without answering it; `irrelevant` shares
words or the project but not the subject. `--check` fails on any change except
judged precision, which fails only when it drops more than 2 points.

These variables control how much memory context the `hook-prompt` injects into each prompt:

| Variable | Default | Range | Effect |
|----------|---------|-------|--------|
| `PHREN_CONTEXT_TOKEN_BUDGET` | `550` | 180 -- 10000 | Token budget per hook-prompt search. Higher values inject more context but add latency. |
| `PHREN_CONTEXT_SNIPPET_LINES` | `6` | 2 -- 100 | Max lines per injected snippet. |
| `PHREN_CONTEXT_SNIPPET_CHARS` | `520` | 120 -- 10000 | Max characters per snippet. |
| `PHREN_MAX_INJECT_TOKENS` | `2000` | 200 -- 20000 | Hard cap on total injected tokens across all content in a single prompt. |

### Latency Trade-offs

The hook-prompt runs on every `UserPromptSubmit`. Larger budgets mean more FTS5 results to rank and more text to inject, which adds milliseconds to each prompt cycle. The hook itself has a timeout controlled by:

```
PHREN_HOOK_TIMEOUT_MS=14000   # 14 seconds, applies to all hook subprocesses
```

If context injection is slow, lower `PHREN_CONTEXT_TOKEN_BUDGET` first -- it has the largest impact.

## 4. Concurrency and Locking

### File Locks

All read-modify-write operations on FINDINGS.md and other shared files are wrapped in file locks:

| Variable | Default | Purpose |
|----------|---------|---------|
| `PHREN_FILE_LOCK_MAX_WAIT_MS` | `5000` | Max time to wait for a lock before aborting |
| `PHREN_FILE_LOCK_POLL_MS` | `100` | How often to poll for lock release |
| `PHREN_FILE_LOCK_STALE_MS` | `30000` | Age after which a lock is considered stale (owner PID is checked before force-release) |

### Write Queue

The MCP server serializes all write operations through a single async queue:

- **Max depth**: 50 concurrent pending writes
- **Timeout**: 30 seconds per write operation
- Exceeding depth returns a `Write queue full` error -- the caller should retry

Under heavy concurrent agent load (multiple agents hitting the same phren instance), contention shows up as lock timeouts in `.runtime/debug.log`. Increase `PHREN_FILE_LOCK_MAX_WAIT_MS` if you see these.

## 5. Recommended Profiles

### Small (<1K findings)

Defaults work well. No tuning needed.

```bash
# Just verify health periodically
phren doctor
```

### Medium (1--10K findings)

Consolidation becomes important. Tighten caps and run maintenance regularly.

```bash
export PHREN_FINDINGS_CAP=15
export PHREN_CONSOLIDATION_CAP=100
export PHREN_CONTEXT_TOKEN_BUDGET=400
export PHREN_FILE_LOCK_MAX_WAIT_MS=8000
```

Run consolidation proactively:

```bash
phren maintain consolidate
phren maintain prune
```

### Large (10K+ findings)

Aggressive consolidation, larger lock timeouts, and reduced injection budgets.

```bash
export PHREN_FINDINGS_CAP=10
export PHREN_CONSOLIDATION_CAP=75
export PHREN_CONTEXT_TOKEN_BUDGET=300
export PHREN_MAX_INJECT_TOKENS=1200
export PHREN_FILE_LOCK_MAX_WAIT_MS=15000
export PHREN_FILE_LOCK_STALE_MS=60000
export PHREN_SLOW_FS_WARN_MS=5000
```

Schedule regular maintenance:

```bash
phren maintain consolidate   # deduplicate and archive
phren maintain prune         # delete expired entries
phren maintain govern        # queue stale items for review
```

Consider archiving inactive projects with `phren projects configure <name> --ownership=detached` to remove them from the index entirely.

## 6. Monitoring

### Runtime Files to Watch

All diagnostic files live in `~/.phren/.runtime/`:

| File | What to look for |
|------|-----------------|
| `debug.log` | Lock timeouts, index rebuild failures, write queue errors (requires `PHREN_DEBUG=1`) |
| `audit.log` | Governance events, policy violations, access control decisions |
| `index-events.jsonl` | Index build times and cache hit/miss rates |
| `index-sentinel.json` | Last index hash and timestamp -- stale sentinel means repeated full rebuilds |
| `telemetry.json` | Tool call counts and timing (opt-in via `phren config telemetry on`) |
| `search-history.jsonl` | Recent search queries and result counts |

### Health Checks

```bash
phren doctor          # run all health checks, report issues
phren doctor --fix    # auto-fix what it can (stale locks, missing dirs, broken config)
phren doctor --agents # also check agent-specific hook wiring
```

### Debug Logging

Enable verbose logging to `.runtime/debug.log`:

```bash
export PHREN_DEBUG=1
```

This logs lock acquisition attempts, index cache decisions, write queue activity, and hook execution details. Output goes to both the debug log file and stderr. Disable in production -- it generates significant I/O.
