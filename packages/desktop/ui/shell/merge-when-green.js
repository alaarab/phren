// Merge when green: a request armed in Changes › PRs is merged by the desktop,
// with the armed method at the armed head, once its checks pass. One
// /v1/git/pulls per armed request every minute, only while something is
// armed, and only while the desktop is open (arming is not saved). Plain
// browser ES module.

import { hookPost } from "../api.js";

export const MERGE_WATCH_MS = 60_000;

/** The connection ended or the Hook broke off: what was asked may have happened. */
export const noAnswer = (error) => !error?.status || error.status >= 500;

const armed = new Map(); // key -> { key, computer, scope, number, method, headSha, repository, ref, title, project }
const listeners = new Set();
let wake = null;
let generation = 0;

const keyOf = (computer, repository, number, account) => JSON.stringify([computer, repository, number, account]);
const changed = () => { for (const fn of listeners) fn(); };

/** What to do with an armed request given its latest look: "merge", "wait",
 *  or { stop } with why it is disarmed. */
export function mergeDecision(arm, pull) {
  if (!pull || pull.number !== arm.number) return { stop: "the branch no longer has it open" };
  if (pull.state && pull.state !== "OPEN") return { stop: pull.state === "MERGED" ? "it was merged" : "it was closed" };
  if (!arm.headSha || !pull.headSha) return { stop: "the head is unknown" };
  if (pull.headSha !== arm.headSha) return { stop: "new commits arrived; arm it again" };
  if (pull.checks === "failing") return { stop: "checks failed" };
  if (pull.draft || pull.mergeState === "DRAFT") return { stop: "it is a draft" };
  if (pull.mergeState === "DIRTY") return { stop: "it has conflicts" };
  if (pull.checks !== "passing") return "wait";
  if (pull.mergeState === "BLOCKED" || pull.mergeState === "UNKNOWN") return "wait";
  return "merge";
}

/** The same for a request nobody will look at again ("all steps in one go").
 * `body` is a whole /v1/git/pulls answer. On top of the rules above it needs the
 * project's own yes at this moment, the base that was agreed to, a merge state
 * the host vouches for, and one real success among the same finished checks in
 * two reads a minute apart: a quick check can be green before the others exist. */
export function automaticDecision(arm, body) {
  const pull = body.current, decision = mergeDecision(arm, pull);
  if (decision?.stop) return decision;
  if (body.mergeAllowed !== true) return { stop: "this project does not allow merging by itself" };
  if (arm.base && pull.base !== arm.base) return { stop: `it goes into ${pull.base || "another branch"} now` };
  const runs = pull.checkRuns || [];
  const green = decision === "merge" && ["CLEAN", "HAS_HOOKS"].includes(pull.mergeState) && pull.checksCurrent !== false && runs.some(run => run.state === "passing");
  if (!green || !body.readAt) { arm.seen = null; return "wait"; }
  const checks = JSON.stringify(runs.map(run => [run.workflow || "", run.name, run.state]).sort());
  if (arm.seen?.checks !== checks) { arm.seen = { checks, at: body.readAt }; return "wait"; }
  return body.readAt - arm.seen.at >= MERGE_WATCH_MS ? "merge" : "wait";
}

/** Whether this request is armed. */
export function isArmed(computer, repository, number, expectedAccount) {
  return armed.has(keyOf(computer, repository, number, expectedAccount));
}

/** Arm a request. `scope` is the /v1/git body that finds its branch
 *  ({ target, worktree? }); `headSha` pins the commit that may be merged. */
export function armMerge({ computer, scope, expectedAccount, number, method, headSha, repository, remote, ref = "#", title = "", project = "", automatic = false, base = "" }) {
  if (!repository || !headSha) return;
  const key = keyOf(computer, repository, number, expectedAccount);
  armed.set(key, { generation: ++generation, expectedAccount, remote, key, computer, scope, number, method, headSha, repository, ref, title, project, automatic, base, seen: null });
  changed();
  wake?.();
}

export function disarmMerge(computer, repository, number, expectedAccount) {
  if (armed.delete(keyOf(computer, repository, number, expectedAccount))) changed();
}

/** Call `fn()` whenever the armed set changes. Returns the stop. */
export function onArmedChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Start the watch; `notify(title, body)` is the shell's (absent in a browser). */
export function startMergeWhenGreen({ notify }) {
  let running = false;
  const tell = (arm, what) => notify?.(`${arm.project || "Merge when green"}: ${arm.ref}${arm.number} ${what}`, arm.title);
  function changedAccount(arm, body) {
    const user = body?.repository === arm.repository && body.remote === arm.remote && body.account?.user;
    return `the account changed${user ? " to @" + user : ""} on ${arm.computer}. Review it and choose Merge again.`;
  }
  async function look(arm) {
    const body = await hookPost(arm.computer, "/v1/git/pulls", { ...arm.scope, ...(arm.automatic ? { mergeRule: true } : {}) }).catch(() => null);
    if (!body || armed.get(arm.key)?.generation !== arm.generation) return; // a failed read waits for the next look
    const decision = arm.expectedAccount && body.account?.id !== arm.expectedAccount ? { stop: changedAccount(arm, body) }
      : body.repository === arm.repository && body.remote === arm.remote ? (arm.automatic ? automaticDecision(arm, body) : mergeDecision(arm, body.current)) : { stop: "the checkout changed" };
    if (decision === "wait") return;
    armed.delete(arm.key);
    changed();
    if (decision !== "merge") { tell(arm, `not merged: ${decision.stop}`); return; }
    const res = await hookPost(arm.computer, "/v1/git/pr/merge", {
      ...arm.scope, ...(arm.expectedAccount ? { expectedAccount: arm.expectedAccount } : {}), number: arm.number, method: arm.method,
      expectedHeadSha: arm.headSha, ...(arm.remote ? { expectedRemote: arm.remote } : {}),
      expectedRepository: arm.repository, ...(arm.automatic ? { automatic: true } : {}),
    }).catch(async (e) => e?.code === "git-account-changed"
      ? { ok: false, message: changedAccount(arm, await hookPost(arm.computer, "/v1/git/pulls", arm.scope).catch(() => null)) }
      : { ok: false, message: e?.message, lost: noAnswer(e) });
    // Something changed between the two looks and the call: watch on from there.
    if (res?.reason === "not-ready") { if (!armed.has(arm.key)) { arm.seen = null; armed.set(arm.key, arm); changed(); } return; }
    if (res?.lost) { tell(arm, "may be merged: no answer came back. Look at it before trying again"); return; }
    tell(arm, res && res.ok ? "merged" : `not merged: ${(res && res.message) || "the host refused it"}`);
  }
  async function tick() {
    if (running || !armed.size) return;
    running = true;
    try {
      await Promise.all([...armed.values()].map(look));
    } finally {
      running = false;
    }
  }
  const timer = setInterval(() => { void tick(); }, MERGE_WATCH_MS);
  wake = () => { void tick(); };
  return { stop() { clearInterval(timer); wake = null; } };
}
