// All Git steps in one go: commit, push, open the request, merge. Each step is
// the same call its own button makes. Stopping lets the running step finish and
// keeps what is done. Merging needs the project's own yes and real checks.
import { capitalize, hostTerms, mergeMethods } from "../git-review.js";
import { branchPull } from "./git-card.js";
import { noAnswer } from "../shell/merge-when-green.js";
import { isDefaultBranch } from "./util.js";

const CHECK_LOOKS = 10;

/** What a run will do, in order, before anything starts. `may` is the project's answer about merging, undefined until known. */
export function runPlan({ commit, branch, target, host, may }) {
  const term = hostTerms(host);
  return [...(commit ? [["Commit", `on ${branch}`]] : []), ["Push", branch], [`Open ${term.long}`, `into ${target}`],
    ["Merge", may === true ? `into ${target}, when checks pass` : may === false ? "stays with you" : "only if this project allows it"]];
}

/** `done` holds the steps an earlier, stopped run has finished. */
export function createRun({ commit, host, done = [] }) {
  const term = hostTerms(host);
  const run = { stop: false, ended: "", note: "", at: null, head: "", url: "", more: false, steps: [
    { key: "commit", label: "Commit", state: commit ? "" : "skipped", text: commit ? "" : "Nothing to commit" },
    { key: "push", label: "Push", state: "", text: "" }, { key: "open", label: `Open ${term.long}`, state: "", text: "" },
    { key: "merge", label: "Merge", state: "", text: "" } ] };
  for (const old of done) if (old.key === "commit") Object.assign(run.steps[0], { state: "done", text: old.text });
  return run;
}

/** `post(route, body)` is bound to one checkout for the whole run, `head` to the
 * commit the person saw; a commit made here takes its place. */
export async function runAll(run, { post, commit, repository, branch, target, head, mayMerge, arm, stopped, changed, wait = ms => new Promise(r => setTimeout(r, ms)) }) {
  const step = key => run.steps.find(row => row.key === key);
  const set = (key, state, text) => { Object.assign(step(key), { state, text }); run.at = state === "busy" ? key : null; changed(); };
  const end = (kind, note) => { run.ended = kind; run.note = note; run.at = null; changed(); return run; };
  const halted = (left) => {
    if (!run.stop && !stopped()) return false;
    run.more = true;
    return end("stopped", `${run.stop ? "You stopped it here." : "It stopped because this panel was closed or switched to another checkout."} ${left}`);
  };
  let current = "commit";
  const begin = (key, text) => { current = key; set(key, "busy", text); };
  const refuse = (text) => { set(current, "failed", "Not done"); return end("failed", text); };
  try {
    if (commit) {
      begin("commit", "Committing…");
      const made = await commit();
      if (!made?.ok) return refuse(made?.message || "The commit was refused.");
      head = run.head = made.sha;
      set("commit", "done", `Committed${made.short ? ` · ${made.short}` : ""}`);
      if (halted("The commit is on this computer; nothing was pushed.")) return run;
    }
    const status = await post("/v1/git/status", {});
    if (status.repository !== repository || status.branch !== branch) return end("failed", "The checkout moved to another branch. Nothing more was done.");
    current = "push";
    // Only the commit the person saw is pushed, opened and merged by this run.
    run.head = head || "";
    const tip = (await post("/v1/git/log", { limit: 1, ref: `refs/heads/${branch}` })).commits?.[0]?.sha;
    if (!head || tip !== head) return end("failed", "Another commit was added to this branch meanwhile. Look at it, then start again. Nothing more was done.");
    const expected = { expectedRepository: repository, expectedBranch: branch, expectedHead: head };
    if (isDefaultBranch(status)) return end("stopped", `${branch} is the main branch. Push it yourself.`);
    // Stop may have been pressed while the checkout was being read.
    if (halted("Nothing was pushed.")) return run;
    if (!status.upstream || status.ahead > 0) {
      begin("push", "Pushing…");
      const sent = await post("/v1/git/push", expected);
      if (sent?.ok === false) return refuse(sent.output || "The push was refused.");
    }
    set("push", "done", "Pushed");
    if (halted("The branch is pushed; nothing was opened or merged.")) return run;

    begin("open", "Looking…");
    let pulls = await post("/v1/git/pulls", {});
    if (pulls.available === false) return refuse(pulls.message || "The git host did not answer.");
    const term = hostTerms(pulls.host);
    const open = () => { const pull = branchPull(status, pulls); return pull && pull.state !== "MERGED" && pull.state !== "CLOSED" ? pull : null; };
    if (!open()) {
      set("open", "busy", "Opening…");
      const made = await post("/v1/git/pr", { draft: false, ...expected, ...(pulls.account?.id ? { expectedAccount: pulls.account.id } : {}) });
      if (!made?.ok) return refuse(made?.message || made?.output || `The ${term.long} was not opened.`);
      run.url = made.url || "";
    }
    set("open", "done", "Open");
    if (halted(`The ${term.long} is open; nothing was merged.`)) return run;

    begin("merge", "Looking…");
    if (!await mayMerge()) {
      set("merge", "skipped", "Yours to do");
      return end("done", `${capitalize(term.long)} is open. Merging stays with you: this project does not allow it automatically.`);
    }
    // A new request has no checks for a moment. No checks is never taken for green.
    for (let look = 0; ; look++) {
      if (look || !open()) pulls = await post("/v1/git/pulls", {});
      if (halted(`The ${term.long} is open; nothing was merged.`)) { set("merge", "", ""); return run; }
      // Right after a push the host may still describe the commit before it.
      const pull = open()?.headSha === head ? open() : null;
      if (pull?.base && target && pull.base !== target) {
        set("merge", "skipped", "Yours to do");
        return end("done", `This ${term.long} goes into ${pull.base}, not ${target}, so merging stays with you.`);
      }
      if (pull?.draft || pull?.conflicts || pull?.mergeState === "DIRTY") return refuse(pull.draft ? "It is still a draft." : "Resolve the conflicts first.");
      if (pull?.checks === "failing") return refuse("A check failed.");
      // Green or not is decided by the watch, which looks more than once.
      if (pull?.headSha && (pull.checks === "passing" || pull.checks === "pending")) {
        arm({ pull, pulls, method: mergeMethods(pulls.host)[0][0] });
        set("merge", "waiting", "When checks pass");
        return end("done", "It merges when all checks pass and the host allows it, while this app is open.");
      }
      if (look >= CHECK_LOOKS) {
        set("merge", "skipped", "Yours to do");
        return end("done", pull ? "No checks have run, so merging stays with you." : "The host does not show this commit yet, so merging stays with you.");
      }
      await wait(3000);
    }
  } catch (error) {
    const asked = run.at && run.at !== "commit" && noAnswer(error);
    if (run.at) Object.assign(step(run.at), { state: "failed", text: asked ? "No answer" : "Not done" });
    if (asked) return end("failed", "No answer came back, so this step may have happened. Look again before repeating it.");
    return end("failed", error?.status === 409 && error.body?.defaultBranch ? `${error.body.defaultBranch} is the main branch. Push it yourself.` : error?.message || String(error));
  }
}
