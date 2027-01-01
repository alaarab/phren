// What the diff under the Git card shows: one choice out of four, each turned
// into the same list of files with their patches. No DOM here.
import { countOf } from "../text.js";

export const CHOICES = [["turn", "Last turn"], ["open", "Not committed"], ["branch", "Whole branch"], ["commit", "One commit"]];

/** The choices that work here. A Hook without the new reads, a worker's
 * worktree (its turns are not this agent's) or a branch with nothing to
 * compare with loses the one that cannot answer. */
export function offeredChoices({ reads = false, worktree = false, base = true } = {}) {
  return CHOICES.filter(([key]) => key === "turn" ? reads && !worktree : key === "branch" ? reads && base : true);
}

/** How a comment and the message name where it was written. */
export function choiceScope(choice, commit) {
  const label = CHOICES.find(([key]) => key === choice)[1];
  return choice === "commit" && commit ? `${label} · ${commit.short}` : label;
}

/** The answer of any of the three reads as `{ files, total, title, note }`; null while there is none. */
export function choiceDiff(choice, data) {
  if (!data) return null;
  const others = data.others ? `${countOf(data.others, "edit")} in other repositories` : "";
  if (choice === "turn") return {
    known: !!data.turnStartedAt, title: "Since your last message", note: others, total: data.totalFiles,
    files: data.files.map(f => ({ path: f.path, status: f.status, additions: f.added, deletions: f.removed, binary: f.binary, redacted: f.redacted,
      sections: f.edits.map((edit, i) => ({ key: edit.toolUseId, patch: edit.patch, truncated: !!edit.truncated, label: f.edits.length > 1 ? `Edit ${i + 1} of ${f.edits.length}` : "" })) })),
  };
  const files = data.files.map(f => ({ ...f, sections: (f.sections || []).map(s => ({ ...s, key: s.kind, label: "" })) }));
  const cut = !data.truncated ? "" : files.some(f => f.directory) ? "New folders are one row each: together they hold too many files to list." : `Showing ${files.length} of ${countOf(data.totalFiles, "file")}; long patches are cut short.`;
  return choice === "branch"
    ? { known: !!data.base, title: data.base ? `Since ${data.base.branch}` : "", note: cut, total: data.totalFiles, files }
    : { known: true, title: data.subject || data.short, note: cut, total: data.totalFiles, files };
}

const OPEN_LINES = 400;
/** Files stand open from the top until about a long page is filled; the rest open with a click. */
export function openByDefault(files) {
  const open = new Set();
  let lines = 0;
  // A binary file has nothing to show.
  for (const f of files) {
    lines += (f.additions || 0) + (f.deletions || 0);
    if (lines > OPEN_LINES) break;
    if (!f.binary) open.add(f.path);
  }
  return open;
}
