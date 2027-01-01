// "End idle shells": every plain shell on the connected computers in one list, shown before anything ends.
// A computer's overview counts a tab's panes and how many of them run an agent; only tabs with a shell are
// asked for their panes. The Hook ends a shell only while it stands at its prompt and holds no job: one that runs a
// command or an agent by then, or has a paused or background job, stays, and the result says why. A Hook that cannot
// tell (no `shellJobs`) is left alone.
import { el } from "../dom.js";
import { hookGet, hookPost } from "../api.js";
import { countOf } from "../text.js";
import { folderName } from "./folders.js";
import { registerCommand } from "./palette.js";
import { store } from "./store.js";

/** The tabs of connected computers that hold a pane without an agent. */
export function shellTabs(merged) {
  const tabs = [];
  for (const c of merged?.computers ?? []) {
    if (c.state !== "online") continue;
    for (const group of c.overview?.groups ?? []) for (const child of group.children ?? []) {
      if ((child.paneCount ?? 0) > (child.agentPaneCount ?? 0)) tabs.push({ computer: c.computer, server: c.overview.mux?.session ?? "default", group: group.id, tab: child.id, label: group.label });
    }
  }
  return tabs;
}

/** The shells in those tabs: `{ shells, unread, older }`, the last two naming computers that did not answer or cannot tell. */
export async function findShells(tabs, { get = hookGet, capabilities = (computer) => store.capabilities(computer) } = {}) {
  const shells = [], unread = new Set(), older = new Set();
  await Promise.all([...Map.groupBy(tabs, (tab) => tab.computer)].map(async ([computer, own]) => {
    if ((await capabilities(computer)).shellJobs !== 1) { older.add(computer); return; }
    for (const { server, group, tab, label } of own) {
      try {
        const { panes = [] } = await get(computer, "/v1/workspaces/panes", { server, groupId: group, childId: tab });
        for (const pane of panes) if (!pane.agent) shells.push({ computer, server, pane: pane.id, folder: pane.cwd ?? "", label });
      } catch { unread.add(computer); }
    }
  }));
  shells.sort((a, b) => a.computer.localeCompare(b.computer) || a.folder.localeCompare(b.folder));
  return { shells, unread: [...unread], older: [...older] };
}

/** End each one that is still idle. A result is "ended", "busy" (it stays) or an error's sentence. */
export async function endShells(shells, post = hookPost) {
  const results = [];
  for (const shell of shells) {
    try {
      await post(shell.computer, `/v1/workspaces/close?${new URLSearchParams({ server: shell.server })}`, { paneId: shell.pane, shell: "idle" });
      results.push({ shell, state: "ended" });
    } catch (error) {
      results.push({ shell, state: ["shell-busy", "agent-running"].includes(error.code) ? "busy" : "failed", error: error.message });
    }
  }
  return results;
}

/** One line for what happened. */
export function endedLine(results) {
  const count = (state) => results.filter((r) => r.state === state).length;
  const busy = count("busy"), failed = count("failed");
  return [`Ended ${countOf(count("ended"), "shell")}.`, busy && `${busy} ${busy === 1 ? "is not idle and stays" : "are not idle and stay"}.`, failed && `${failed} could not be ended.`].filter(Boolean).join(" ");
}

const names = (list) => list.join(", ");
const button = (label, kind) => { const b = el("button", kind ? `pause-btn ${kind}` : "pause-btn", label); b.type = "button"; return b; };
let open = false;

export async function endIdleShells() {
  if (open) return;
  open = true;
  const dialog = el("dialog", "pause-dialog idle-shells");
  dialog.setAttribute("aria-label", "End idle shells");
  const title = el("div", "pause-title", "End idle shells");
  const body = el("div", "pause-body"), actions = el("div", "pause-actions");
  dialog.append(title, body, actions);
  dialog.addEventListener("close", () => { open = false; dialog.remove(); });
  const closeButton = (label, kind) => { const b = button(label, kind); b.addEventListener("click", () => dialog.close()); return b; };
  const say = (...lines) => lines.filter(Boolean).map((line) => el("div", "pause-line", line));
  body.append(...say("Looking for shells\u2026"));
  actions.append(closeButton("Cancel"));
  document.body.append(dialog);
  dialog.showModal();

  const { shells, unread, older } = await findShells(shellTabs(store.merged));
  if (!dialog.open) return;
  const missing = [unread.length && `Could not read: ${names(unread)}.`, older.length && `Needs a newer Phren: ${names(older)}.`];
  if (!shells.length) {
    body.replaceChildren(...say("No shells are open.", ...missing));
    actions.replaceChildren(closeButton("OK"));
    return;
  }

  const list = el("div", "pause-list");
  let computer = null;
  const boxes = shells.map((shell) => {
    if (shell.computer !== computer) list.append(el("div", "idle-shells-computer", computer = shell.computer));
    const row = el("label", "idle-shells-row");
    const box = el("input");
    box.type = "checkbox";
    box.checked = true;
    row.append(box, el("span", "idle-shells-name", folderName(shell.folder) || shell.label || "Shell"), el("span", "idle-shells-folder", shell.folder));
    row.title = shell.folder;
    list.append(row);
    return { shell, box };
  });
  const chosen = () => boxes.filter(({ box }) => box.checked).map(({ shell }) => shell);
  const end = button("", "danger"), cancel = closeButton("Cancel");
  const count = () => { end.textContent = `End ${countOf(chosen().length, "shell")}`; end.disabled = !chosen().length; };
  list.addEventListener("change", count);
  count();
  end.addEventListener("click", async () => {
    const picked = chosen();
    end.disabled = cancel.disabled = true;
    for (const { box } of boxes) box.disabled = true;
    end.textContent = "Ending\u2026";
    const results = await endShells(picked);
    const left = results.filter((r) => r.state !== "ended");
    const rest = el("div", "pause-list");
    for (const { shell, state, error } of left) rest.append(el("div", `pause-result ${state === "busy" ? "" : "fail"}`.trim(), `${folderName(shell.folder) || shell.label || "Shell"} on ${shell.computer}: ${error}`));
    body.replaceChildren(...say(endedLine(results)), rest);
    actions.replaceChildren(closeButton("OK"));
    actions.firstChild.focus();
  });
  body.replaceChildren(...say("A shell that runs something stays open, also when it is paused or in the background.", ...missing), list);
  actions.replaceChildren(cancel, end);
  cancel.focus(); // Enter must not end anything by accident
}

registerCommand({ id: "shells.endIdle", title: "End idle shells\u2026", group: "Commands", run: () => void endIdleShells() });
