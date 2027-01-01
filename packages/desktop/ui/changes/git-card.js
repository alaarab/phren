// The Git card's rules, without DOM: what the branch holds, what its checks say
// and the one step that comes next.
import { checksWord, hostTerms, mergeAvailability } from "../git-review.js";
import { words } from "../git-words.js";
import { isDefaultBranch } from "./util.js";

/** The request that belongs to the branch on screen; another branch's never counts. */
export function branchPull(status, pulls) {
  const pull = pulls?.current;
  return pull && status?.branch && pull.head === status.branch && (!pulls.repository || pulls.repository === status.repository) ? pull : null;
}

/** "+28 −6 vs main". An older Hook only knows what is not committed yet, and says so. */
export function cardCounts(status) {
  const base = status.base;
  if (base) return { additions: base.additions, deletions: base.deletions, against: `vs ${base.branch}` };
  return { additions: status.additions || 0, deletions: status.deletions || 0, against: "not committed" };
}

export function cardChecks(pull, host) {
  const what = words(host).checks.status;
  const runs = (pull?.checkRuns || []).filter(run => run.state !== "skipped" && run.state !== "neutral");
  const count = state => runs.filter(run => run.state === state).length;
  const many = n => `${n} ${n === 1 ? "check" : "checks"}`;
  if (pull?.checks === "failing") return { state: "failing", text: what === "Checks" && count("failing") ? `${many(count("failing"))} failed` : `${what} failed` };
  if (pull?.checks === "passing") return { state: "passing", text: what === "Checks" && count("passing") ? `${many(count("passing"))} passed` : `${what} passed` };
  if (pull?.checks === "pending") return { state: "pending", text: checksWord("pending", what) };
  return { state: "none", text: what === "Checks" ? "No checks yet" : "No pipeline yet" };
}

/** The one step that comes next: { kind, label }, a quiet one with `quiet`, or
 * `note` alone when there is nothing to press. Null while it isn't known yet. */
export function nextStep(status, pulls, { armed = false, signIn = false } = {}) {
  if (!status) return null;
  const pull = branchPull(status, pulls);
  const term = hostTerms(pulls?.host);
  if ((status.totalFiles ?? status.files?.length ?? 0) > 0) return { kind: "commit", label: "Commit" };
  if (!status.branch) return { note: "No branch checked out" };
  if (pull?.state === "MERGED" && !status.ahead) return { kind: "done", note: "Merged · Nothing left to do" };
  if (status.behind > 0 && !status.ahead) return { kind: "pull", label: `Pull ${status.behind}` };
  if (status.ahead > 0) return { kind: "push", label: "Push" };
  if (isDefaultBranch(status)) return { kind: "done", note: "Nothing left to do" };
  const empty = status.base && !status.base.commits;
  if (empty && !pull) return { kind: "done", note: "No changes yet" };
  if (!status.upstream) return { kind: "push", label: "Push" };
  if (!pulls) return null;
  if (!pull || pull.state === "CLOSED" || pull.state === "MERGED") {
    if (signIn) return { kind: "open", label: `Sign in to ${term.name}` };
    return pulls.available === false ? { note: pulls.message || `${term.name} did not answer.` } : { kind: "open", label: `Open ${term.long}` };
  }
  if (pull.checks === "failing") return { kind: "fix", label: "Fix it" };
  const merge = mergeAvailability(pull);
  if (!merge.enabled) return { note: merge.why || "" };
  if (merge.ready) return { kind: "merge", label: "Merge" };
  if (pull.checks !== "pending") return { kind: "merge", label: "Merge…" };
  const later = words(pulls.host).checks.one === "pipeline" ? "Merge when the pipeline passes" : "Merge when checks pass";
  if (armed) return { kind: "disarm", label: "Cancel", note: later, quiet: true };
  return pull.headSha ? { kind: "later", label: later, quiet: true } : { note: cardChecks(pull, pulls.host).text };
}

/** What a commit would hold: one row per path, ticked as it stands in the index, or all of it when nothing is staged. */
export function commitFiles(status) {
  const rows = new Map();
  for (const file of status.files || []) {
    const row = rows.get(file.path) ?? rows.set(file.path, { path: file.path, staged: null, unstaged: null }).get(file.path);
    row[file.staged ? "staged" : "unstaged"] = file;
  }
  return [...rows.values()].map(row => ({ ...row, part: !!(row.staged && row.unstaged) }));
}

export function commitPicks(status) {
  const rows = commitFiles(status), staged = rows.filter(row => row.staged);
  return (staged.length ? staged : rows).map(row => row.path);
}

/** What has to move so that exactly the ticked files are staged. A partly staged file keeps the part chosen. */
export function commitMoves(status, picks) {
  const rows = commitFiles(status), picked = new Set(picks);
  return { stage: rows.filter(row => picked.has(row.path) && !row.staged).map(row => row.unstaged),
    unstage: rows.filter(row => row.staged && !picked.has(row.path)).map(row => row.path) };
}

/** Only what was ticked may be in the index; a folder stands for what it holds. */
export const stagedMatches = (status, picks) => (status.files || []).filter(file => file.staged)
  .every(file => picks.some(path => path === file.path || (path.endsWith("/") && file.path.startsWith(path))));

/** Changes when any file a person looked at does. */
export const statusStamp = (status) => JSON.stringify([status.repository, status.branch, status.indexTree,
  (status.files || []).map(f => [f.path, f.status, !!f.staged, f.fingerprint, f.additions, f.deletions])]);
