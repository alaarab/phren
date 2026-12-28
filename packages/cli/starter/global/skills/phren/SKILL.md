---
name: phren
description: Recall project knowledge and save findings or explicitly requested standing rules in Phren.
license: MIT
---

# Phren memory

If a named tool is hidden, use `phren_admin(action: "describe", tool: "<name>")` for its inputs. Then call `phren_admin(action: "<name>", ...)`, using `operation` for the tool's own `action`.

Use injected context first. Look up project knowledge with `search_knowledge` and fetch a matching entry with `get_memory_detail`.

Use `add_finding` for decisions, current policies and workarounds. Pin a truth only when the owner explicitly asks to remember it permanently, such as “pin this” or “always do this from now on” as a standing rule.

Use `revise_finding(action: "pin", project, memory, ownerRequested: true)` for that request. Truths are injected every session and never decay. Save time-limited instructions as findings, even if the owner wants them recorded.

Use `revise_finding(action: "unpin", project, memory)` to remove an exact truth at the owner's request. To demote it, save the text as a finding, confirm the save, then unpin it. Use `phren maintain review-truths` to list candidates for the owner to review.
