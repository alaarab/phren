---
name: phren
description: Recall project knowledge and save findings in Phren. Use when a session needs prior context, produces a durable finding, or the owner asks to pin or unpin a standing rule.
---

# Phren memory

Recall with `search_knowledge` and read the full entry with `get_memory_detail`. Save decisions and their reasons, current policies, workarounds, and other reusable knowledge with `add_finding`. Findings can decay, be superseded, or be retracted.

Pin a truth only when the owner explicitly asks you to remember it permanently. “Pin this” and “always do this from now on” as a standing rule are explicit requests. Use `revise_finding` with `action: "pin"` and `ownerRequested: true` for that permanent rule. Truths are injected every session and never decay. Save dated or temporary knowledge as a finding.

Use `revise_finding` with `action: "unpin"` and the exact truth text to remove a pin at the owner's direction. Run `phren maintain review-truths` to bring old or temporary-looking truths to the owner for review. If the owner wants to keep the knowledge as a finding, save it with `add_finding` before unpinning.
