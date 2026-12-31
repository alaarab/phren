// Ending what a tab shows: the agent of a session, or the plain shell in a pane.
// Closing a tab never ends an agent; that is asked for by name and goes to the
// Hook's own guarded routes, which refuse when the session or pane has changed.
import { hookPost } from "../api.js";
import { store } from "./store.js";

const short = (text, max = 48) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}\u2026` : text);

function ensureStyle() {
  if (document.getElementById("end-session-style")) return;
  const link = document.createElement("link");
  link.id = "end-session-style";
  link.rel = "stylesheet";
  link.href = new URL("./end-session.css", import.meta.url).href;
  document.head.append(link);
}

/** Ask in a modal; `choices` are `{ id, label, danger? }`. Resolves to the chosen id, or "cancel" (also for Esc). */
export function ask({ title, text, choices }) {
  ensureStyle();
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "end-ask";
    dialog.setAttribute("aria-label", title);
    const heading = document.createElement("div");
    heading.className = "end-ask-title";
    heading.textContent = title;
    const body = document.createElement("div");
    body.className = "end-ask-text";
    body.textContent = text;
    const actions = document.createElement("div");
    actions.className = "end-ask-actions";
    const done = (id) => { dialog.close(); dialog.remove(); resolve(id); };
    for (const choice of [...choices, { id: "cancel", label: "Cancel" }]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `end-ask-btn${choice.danger ? " danger" : ""}`;
      button.textContent = choice.label;
      button.addEventListener("click", () => done(choice.id));
      actions.append(button);
    }
    dialog.addEventListener("cancel", (ev) => { ev.preventDefault(); done("cancel"); });
    dialog.append(heading, body, actions);
    document.body.append(dialog);
    dialog.showModal();
    actions.lastElementChild.focus(); // Enter must not end anything by accident
  });
}

const notice = (message, options) => import("../chat/talk.js").then(({ toast }) => toast(message, options)).catch(() => null);

/** A session the Hook can end: it names its exact conversation. */
export const canEndAgent = (child) => typeof child?.target?.session === "string" && child.target.session !== "";
const agentName = (child) => short(child.title || child.label || "This agent");

const ending = new Set(); // sessions and panes with a question or a request open

/** Ask, then end the session's agent. True once the Hook has ended it. */
export async function endAgent(computer, child) {
  if (!canEndAgent(child)) return false;
  const session = child.target.session;
  const key = `${computer}/${session}`;
  if (ending.has(key)) return false;
  ending.add(key);
  try {
    const status = store.find(computer, child.id)?.child.agentStatus ?? child.agentStatus;
    const busy = status === "working" || status === "blocked";
    const choice = await ask({
      title: `End \u201c${agentName(child)}\u201d?`,
      text: busy ? "It is not finished. What it is doing now stops." : "The agent and its terminal close. The conversation stays saved.",
      choices: [{ id: "end", label: "End agent", danger: true }],
    });
    if (choice !== "end") return false;
    await hookPost(computer, "/v1/sessions/stop", { session });
    document.dispatchEvent(new CustomEvent("phren:agent-ended", { detail: { computer, id: child.id, session } }));
    return true;
  } catch (error) {
    void notice(`Could not end the agent: ${error.message}`, { tone: "danger" });
    return false;
  } finally { ending.delete(key); }
}

/** Closed tabs leave their agents running: say so, with the way to end it when it is one. */
export async function sayGoesOn(rows) {
  if (!rows.length) return;
  if (rows.length > 1) { void notice(`${rows.length} agents go on in the background.`); return; }
  const [{ computer, child }] = rows;
  const shown = await notice(`\u201c${agentName(child)}\u201d goes on in the background.`, { ms: 7000 });
  if (!shown?.el) return;
  shown.el.dataset.passing = `${computer}/${child.id}`; // the next message takes its place
  if (!canEndAgent(child)) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "pt-toast-action";
  button.textContent = "End agent";
  button.addEventListener("click", () => { shown(); void endAgent(computer, child); });
  shown.el.append(button);
}

/** The chat is open again: "goes on in the background" is no longer true. */
export function reopened(computer, child) {
  const shown = document.querySelector(".pt-toast[data-passing]");
  if (shown?.dataset.passing === `${computer}/${child.id}`) shown.remove();
}

/**
 * × on a pane's plain shell. An idle one ends at once; a running command is asked about first.
 * Resolves to "close" when the tab may go (ended, or kept running) and "stay" when it was cancelled.
 */
export async function endPaneShell(computer, server, pane) {
  const key = `${computer}/${server}/${pane}`;
  if (ending.has(key)) return "stay";
  ending.add(key);
  const close = (shell) => hookPost(computer, `/v1/workspaces/close?${new URLSearchParams({ server })}`, { paneId: pane, shell });
  try {
    if (!store.merged?.computers?.some((c) => c.computer === computer && c.state === "online")) {
      void notice(`${computer} is not connected, so the shell goes on there.`);
      return "close";
    }
    // An older Hook cannot tell an idle shell from a busy one and would end either: ask every time.
    const checks = (await store.capabilities(computer)).shellClose === 1;
    let text = "This computer\u2019s Hook cannot tell whether a command is running in it.";
    if (checks) {
      try { await close("idle"); return "close"; }
      catch (error) { if (error.code !== "shell-busy") throw error; }
      text = "A command is still running in it.";
    }
    const choice = await ask({ title: "End this shell?", text, choices: [{ id: "end", label: "End", danger: true }, { id: "keep", label: "Keep running" }] });
    if (choice === "cancel") return "stay";
    if (choice === "end") await close("any");
    return "close";
  } catch (error) {
    void notice(`The tab is closed, but the shell was not ended: ${error.message}`, { tone: "danger" });
    return "close";
  } finally { ending.delete(key); }
}

/** × on a shell this app opened, which ends with its tab. True when it may close. */
export async function mayEndOwnShell(handle) {
  const state = await handle.busy();
  if (state === false) return true;
  return await ask({
    title: "End this shell?",
    text: state ? "A command is still running in it." : "A command may still be running in it.",
    choices: [{ id: "end", label: "End", danger: true }],
  }) === "end";
}
