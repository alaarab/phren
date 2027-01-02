// "Worktrees…" on the Git card: every checkout of the repository in one small window, to start an agent in a
// new one and to remove one that is done. The main checkout and one with unsaved work are never removed here;
// what runs inside is named and ended first, and only what was named.
import { hookPost } from "../api.js";
import { el } from "../dom.js";
import { countOf } from "../text.js";
import { canEndAgent } from "../shell/end-session.js";
import { store } from "../shell/store.js";
import { openWorktreeSessions, readPreview } from "./worktrees.js";

const KEEPS = {
  locked: "It is locked in Git.",
  "initialized-submodules": "It holds submodules, which Git does not remove.",
  "commits-on-no-branch": "It has commits that are on no branch. Give them a branch first.",
};

/** What unsaved work a preview shows, in words; "" when there is none. */
export function unsaved(preview) {
  const files = preview.dirty.length + preview.untracked;
  const commits = preview.submodules.reduce((sum, one) => sum + one.unpushedCommits, 0);
  return [files && countOf(files, "unsaved file"), commits && `${countOf(commits, "commit")} in a submodule not pushed`].filter(Boolean).join(" and ");
}

/** Why this checkout stays, or "" when it can go (after `preview.sessions` have ended). */
export function whyItStays(preview) {
  const work = unsaved(preview);
  if (work) return `It has ${work}.`;
  const held = preview.sessions.length ? preview.after : preview.removable ? "" : preview.reason ?? "other";
  return held ? KEEPS[held] ?? "The computer does not remove this checkout." : "";
}

const samePanes = (a, b) => JSON.stringify(a.map((one) => one.pane).sort()) === JSON.stringify(b.map((one) => one.pane).sort());

/**
 * Remove a checkout the person was shown as `shown`: look again, end exactly the agents named there, wait until
 * they are gone, look once more, and only then remove. `agentOf(pane)` is the agent in a pane, `post` a Hook route.
 * Throws with the reason in words; what was not ended or removed then stays.
 */
export async function removeCheckout({ shown, body, agentOf, post, wait = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  const look = async () => readPreview(await post("/v1/git/worktrees/remove/preview", body));
  let now = await look();
  if (now.repository !== shown.repository || now.branch !== shown.branch || !samePanes(now.sessions, shown.sessions)) throw Object.assign(new Error("It changed meanwhile. Look again."), { changed: true });
  const stays = whyItStays(now);
  if (stays) throw new Error(stays);
  const agents = now.sessions.map((one) => agentOf(one.pane));
  if (agents.some((child) => !canEndAgent(child))) throw new Error("A terminal is open in it. Close that first.");
  for (const child of agents) await post("/v1/sessions/stop", { session: child.target.session });
  for (let tries = 0; now.sessions.length && tries < 20; tries++) { await wait(400); now = await look(); }
  if (now.sessions.length) throw new Error("What runs inside has not ended yet. Try again in a moment.");
  // An agent can save a last file while it ends.
  const late = whyItStays(now);
  if (late) throw new Error(agents.length ? `${late} The agent has ended, the checkout stays.` : late);
  const answer = await post("/v1/git/worktrees/remove", { ...body, token: now.token, expectedRepository: now.repository });
  if (answer.removed !== true) throw new Error(answer.error || "The computer did not confirm that the checkout is gone.");
}

export function openWorktreeWindow({ computer, target, root, project, show, start, closed }) {
  const dialog = el("dialog", "chg-sheet-card chg-wts");
  dialog.setAttribute("aria-label", "Worktrees");
  dialog.dataset.ownEscape = "";
  const list = el("div", "chg-wts-list");
  const note = el("div", "chg-log-meta");
  note.setAttribute("role", "status");
  const button = (label, cls, run) => { const node = el("button", `chg-btn ${cls}`, label); node.type = "button"; node.addEventListener("click", run); return node; };
  let rows = null, asking = null, busy = false; // asking: { id, preview, error }

  const close = () => { if (busy) return; dialog.close(); dialog.remove(); closed(); };
  const go = (run) => { if (busy) return; close(); run(); };
  const foot = el("div", "chg-sheet-actions");
  const shut = button("Close", "stage", close), fresh = button("New worktree…", "stage", () => go(start));
  fresh.title = "Starts an agent on a new branch in a checkout of its own";
  foot.append(shut, fresh);
  dialog.append(el("div", "chg-sheet-h", "Worktrees"), el("div", "chg-log-meta", [computer, project].filter(Boolean).join(" \u00b7 ")), list, note, foot);
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); close(); });
  dialog.addEventListener("click", (event) => { if (event.target === dialog) close(); });

  const body = (w) => ({ server: target.server, pane: target.pane, worktree: w.id });
  const agentOf = (pane) => store.sessions().find((row) => row.computer === computer && row.child.target?.server === target.server && row.child.target?.pane === pane)?.child;
  const nameOf = (one) => agentOf(one.pane)?.title || one.title || "A terminal";

  async function load() {
    try {
      const answer = await hookPost(computer, "/v1/git/worktrees", { target });
      rows = { root: answer.root, list: (answer.worktrees ?? []).filter(Boolean) };
      note.textContent = "";
    } catch (error) { rows ??= { list: [] }; note.textContent = error.message; }
    draw();
  }

  async function ask(w) {
    if (busy) return;
    asking = { id: w.id, preview: null, error: "" };
    draw();
    const mine = asking;
    try { mine.preview = readPreview(await hookPost(computer, "/v1/git/worktrees/remove/preview", body(w))); } catch (error) { mine.error = error.message; }
    if (asking === mine) draw(true);
  }

  async function remove(w) {
    if (busy || !asking?.preview) return;
    busy = true;
    asking.error = "";
    draw();
    try {
      await removeCheckout({ shown: asking.preview, body: body(w), agentOf, post: (route, data) => hookPost(computer, route, data) });
      asking = null;
      note.textContent = `${w.branch ? `The checkout of ${w.branch}` : w.path} is gone.${w.branch ? " The branch stays." : ""}`;
      rows.list = rows.list.filter((one) => one.id !== w.id);
    } catch (error) {
      busy = false;
      if (error.changed) { await ask(w); if (asking) asking.error = error.message; } else asking.error = error.message;
    } finally { busy = false; if (dialog.isConnected) { draw(); shut.focus(); } }
  }

  function question(w) {
    const box = el("div", "chg-wts-ask"), { preview, error } = asking;
    const back = button("Cancel", "stage", () => { asking = null; draw(); });
    const actions = el("div", "chg-sheet-actions");
    actions.append(back);
    back.disabled = busy;
    if (error) { const line = el("div", "", error); line.setAttribute("role", "alert"); box.append(line); }
    if (!preview) { if (!error) box.append(el("div", "", "Looking\u2026")); box.append(actions); return box; }
    const stays = whyItStays(preview), inside = preview.sessions;
    const terminal = inside.some((one) => !canEndAgent(agentOf(one.pane)));
    if (stays) box.append(el("div", "", `${stays} It stays.`));
    else if (terminal) box.append(el("div", "", "A terminal is open in it. Close that first."));
    else {
      if (inside.length) box.append(el("div", "", `${inside.map((one) => `\u201c${nameOf(one)}\u201d`).join(", ")} ${inside.length === 1 ? "works" : "work"} in it and ${inside.length === 1 ? "ends" : "end"} first.`));
      box.append(el("div", "", `The folder ${preview.path} is deleted, with the files Git ignores in it.${preview.branch ? ` The branch ${preview.branch} stays.` : ""}`));
      const yes = button(busy ? "Removing\u2026" : inside.length ? `End ${inside.length === 1 ? "agent" : `${inside.length} agents`} and remove` : "Remove", "danger", () => void remove(w));
      yes.disabled = busy;
      actions.append(yes);
    }
    box.append(actions);
    return box;
  }

  function draw(toAnswer = false) {
    shut.disabled = fresh.disabled = busy;
    if (!rows) { list.replaceChildren(el("div", "chg-log-meta", "Reading\u2026")); return; }
    const working = openWorktreeSessions(rows.list, store.sessions(), computer, root() || rows.root);
    const can = store.can(computer, "worktreeRemove") === true;
    const nodes = [];
    for (const w of rows.list) {
      const row = el("div", "chg-wts-row"), mid = el("div", "chg-wt-mid");
      const agent = working.get(w.id)?.child;
      mid.append(el("div", "chg-wt-title", w.branch || w.worker?.label || "No branch"), el("div", "chg-wt-detail", w.path || ""));
      mid.title = w.path || "";
      const facts = [w.main ? "Main checkout" : "", agent ? agent.title || agent.label : w.worker?.label, w.changed > 0 ? `${w.changed} unsaved` : ""].filter(Boolean).join(" \u00b7 ");
      const open = button("Changes", "stage", () => go(() => show(w)));
      open.disabled = busy;
      row.append(mid, el("span", "chg-wts-note", facts), open);
      // One with unsaved work, or the main one, offers nothing it would refuse.
      if (!w.main && !(w.changed > 0) && asking?.id !== w.id) {
        const drop = button("Remove\u2026", "stage", () => void ask(w));
        drop.disabled = busy || !can;
        if (!can) drop.title = `Needs a newer Phren on ${computer}`;
        row.append(drop);
      }
      nodes.push(row);
      if (asking?.id === w.id) nodes.push(question(w));
    }
    if (!nodes.length) nodes.push(el("div", "chg-log-meta", "No other checkout of this repository."));
    list.replaceChildren(...nodes);
    if (toAnswer) list.querySelector(".chg-wts-ask button")?.focus(); // Cancel: Enter must not remove anything by accident
  }

  document.body.append(dialog);
  dialog.showModal();
  shut.focus();
  draw();
  void load();
  // What the computer can do may be known only now; a question on screen keeps its focus.
  store.capabilities(computer).then(() => { if (dialog.isConnected && !asking) draw(); }).catch(() => {});
}
