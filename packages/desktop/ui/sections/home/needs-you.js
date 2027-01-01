import { hookPost } from "../../api.js";
import { againId, stopLine, stopStep } from "../../shell/stopped.js";
import { waitBadge } from "../../chat/wait-clock.js";
import { el } from "../../dom.js";
import { asksForYou, needsYou, sessions, projectOf } from "../../shell/store.js";
import { snoozes, snoozable, snoozeChoices } from "../../shell/snooze.js";
import { approvals } from "../../shell/approvals.js";
import { sessionBinding } from "../../shell/session-binding.js";
import { sendReply } from "../../shell/needs-notify.js";
import { READING, replySub, rowCache, setText } from "./rows.js";

/** "3:15 PM" today, "Fri 9:00 AM" later. */
export function wakeLabel(until, now = Date.now()) {
  const at = new Date(until);
  const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return at.toDateString() === new Date(now).toDateString() ? time : `${at.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

const stopped = ({ child }) => child.agentStatus === "error" && !child.approvalPending;

export function createNeeds({ root, state, open, block, sessionRow, rowSig, cacheOf, fill, isVisible, openTerminal }) {
  let selected = 0;
  function needsSub(row) {
    const info = approvals.approval(row.key);
    if (info?.summary) return el("span", "home-row-sub", info.summary);
    if (stopped(row)) return el("span", "home-row-sub", stopLine(row.child)); // its last words can be the raw error
    return replySub(row.child);
  }

  // Reply boxes under rows that simply wait: drafts survive re-renders, and the
  // block does not redraw while one is focused (it redraws on blur).
  const drafts = new Map(); // conversation -> text
  const sendingReplies = new Map();
  const stepsTaken = new Set(); // the stops already answered with their button
  const replyNotes = new Map(); // conversation -> { text, error } after a send
  let needsDirty = false;
  function typingReply() {
    return document.activeElement instanceof HTMLElement && !!document.activeElement.closest('[data-block="needs"] .home-reply');
  }

  /** A small menu on a waiting row: 15 minutes, 1 hour, until tomorrow 9:00. */
  function snoozeMenu(row) {
    const wrap = el("span", "home-snooze");
    const trigger = el("button", "home-snooze-btn", "Snooze");
    trigger.type = "button";
    trigger.setAttribute("aria-haspopup", "menu");
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-label", `Snooze ${row.child.title || row.child.label || "this chat"}`);
    const menu = el("div", "home-snooze-menu");
    menu.setAttribute("role", "menu");
    menu.hidden = true;
    const items = [];
    for (const choice of snoozeChoices()) {
      const item = el("button", "home-snooze-item", choice.label);
      item.type = "button";
      item.setAttribute("role", "menuitem");
      item.dataset.snooze = choice.id;
      // The wake time is taken when chosen, not when the row was drawn.
      item.addEventListener("click", () => {
        const picked = snoozeChoices().find((c) => c.id === choice.id);
        close(false);
        item.blur(); // a focused control inside the row would hold back the redraw
        snoozes.snooze(row, picked.until);
      });
      items.push(item);
    }
    menu.append(...items);
    function close(refocus = true) {
      menu.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
      document.removeEventListener("pointerdown", outside, true);
      if (refocus) trigger.focus();
    }
    function outside(event) { if (!wrap.contains(event.target)) close(false); }
    function openMenu() {
      menu.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      document.addEventListener("pointerdown", outside, true);
      items[0].focus();
    }
    trigger.addEventListener("click", () => (menu.hidden ? openMenu() : close()));
    wrap.addEventListener("keydown", (event) => {
      if (menu.hidden) {
        if (event.target === trigger && event.key === "ArrowDown") { openMenu(); event.stopPropagation(); event.preventDefault(); }
        return;
      }
      // While the menu is open its keys belong to it, not to Home's row shortcuts.
      event.stopPropagation();
      const at = items.indexOf(document.activeElement);
      if (event.key === "ArrowDown") items[(at + 1) % items.length].focus();
      else if (event.key === "ArrowUp") items[(at - 1 + items.length) % items.length].focus();
      else if (event.key === "Home") items[0].focus();
      else if (event.key === "End") items[items.length - 1].focus();
      else if (event.key === "Escape") close();
      else if (event.key === "Tab") { close(false); return; }
      else return;
      event.preventDefault();
    });
    wrap.append(trigger, menu);
    return wrap;
  }

  function replyKey(row) {
    return row.child.target ? JSON.stringify([row.key, sessionBinding(row.child)]) : row.key;
  }

  /** Try again, Continue at 8:32 or Sign in. One press counts once for one stop, also after a redraw. */
  function stepButton(row, { kind, label }, say) {
    const key = JSON.stringify([replyKey(row), row.child.stopped.at, kind]), expected = sessionBinding(row.child);
    const button = el("button", "home-act", label);
    button.type = "button";
    button.setAttribute("aria-label", `${label}: ${row.child.title || row.child.label || "the agent"}`);
    button.disabled = stepsTaken.has(key);
    button.addEventListener("click", async () => {
      if (kind === "terminal") { openTerminal?.(row.computer, row.child.target.server); return; }
      if (stepsTaken.has(key)) return;
      stepsTaken.add(key);
      button.disabled = true;
      let error = "";
      if (kind === "again") error = await sendReply(row.key, "continue", { expected, deliveryId: againId(row.child) });
      else {
        try {
          const { continueAt } = await hookPost(row.computer, "/v1/prompt/when-back", { target: row.child.target, at: row.child.stopped.at, on: kind === "later" });
          stepsTaken.delete(JSON.stringify([replyKey(row), row.child.stopped.at, kind === "later" ? "cancel" : "later"]));
          // It goes on by itself, so it no longer asks for you. Back here if it did not.
          if (continueAt) snoozes.snooze(row, Date.parse(continueAt) + 5 * 60_000);
        } catch (err) { error = err?.message || "The Hook did not take it."; }
      }
      if (error) { stepsTaken.delete(key); button.disabled = false; }
      say(error || (kind === "again" ? "Sent" : ""), !!error);
    });
    return button;
  }

  function replyBox(row) {
    const expected = sessionBinding(row.child);
    const key = replyKey(row);
    const form = el("form", "home-reply");
    const input = el("input", "home-reply-input");
    input.type = "text";
    const label = `${stopped(row) ? "Send a message to" : "Reply to"} ${row.child.title || row.child.label || "the agent"}`;
    input.placeholder = `${label}…`;
    input.setAttribute("aria-label", label);
    input.value = drafts.get(key) ?? "";
    input.addEventListener("input", () => { drafts.set(key, input.value); replyNotes.delete(key); });
    input.addEventListener("blur", () => { if (needsDirty) setTimeout(() => { if (!typingReply()) renderNeeds(); }, 0); });
    const shown = replyNotes.get(key);
    const note = el("span", `home-reply-note${shown?.error ? " error" : ""}`, shown?.text ?? "");
    form.append(input, note);
    const step = stopped(row) ? stopStep(row.child) : null;
    if (step) form.append(stepButton(row, step, (...said) => say(...said)));
    if (snoozable(row.child)) form.append(snoozeMenu(row));
    const say = (text, error = false) => {
      replyNotes.set(key, { text, error });
      note.textContent = text;
      note.classList.toggle("error", error);
    };
    // A redraw can replace the form while the same conversation is sending.
    const view = { input, say };
    if (sendingReplies.has(key)) {
      input.readOnly = true;
      sendingReplies.set(key, view);
    }
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text || sendingReplies.has(key)) return;
      sendingReplies.set(key, view);
      input.readOnly = true;
      say("Sending…");
      try {
        const error = await sendReply(row.key, text, { expected });
        const current = sendingReplies.get(key);
        if (error) { current.say(error, true); return; }
        drafts.delete(key);
        current.input.value = "";
        current.say("Sent");
      } finally {
        sendingReplies.get(key).input.readOnly = false;
        sendingReplies.delete(key);
      }
    });
    return form;
  }

  function needsRow(row, index) {
    const button = sessionRow(row, { tone: stopped(row) ? "failed" : "waiting", selected: index === selected, sub: needsSub(row) });
    const badge = !stopped(row) && waitBadge(el("span", "home-age"), row.child.statusSince);
    if (badge) {
      const age = button.querySelector(".home-age");
      const why = button.querySelector(".home-why");
      if (why?.textContent === "Blocked") why.remove(); // the wait says it
      if (age) age.replaceWith(badge); else button.querySelector(".home-row-meta")?.append(badge);
    }
    const waiting = ["waiting", "error"].includes(row.child.agentStatus) && !row.child.approvalPending && row.child.target;
    const info = approvals.approval(row.key);
    if (info) {
      const acts = el("div", "home-acts");
      for (const [decision, text] of [["approve", "Approve"], ["deny", "Deny"]]) {
        const act = el("button", `home-act ${decision}`, text);
        act.type = "button";
        act.setAttribute("aria-label", `${text}: ${info.summary}`);
        act.addEventListener("click", async () => {
          for (const other of acts.children) other.disabled = true;
          // Refused when another approval replaced the one this row showed.
          if (!await approvals.answerKey(row.key, decision, undefined, info.actionId)) for (const other of acts.children) other.disabled = false;
        });
        acts.append(act);
      }
      const item = el("div", "home-item ask");
      item.append(button, acts);
      return item;
    }
    if (!waiting) return button;
    const wrap = el("div", "home-reply-row");
    wrap.append(button, replyBox(row));
    return wrap;
  }

  const snoozedRows = rowCache();
  /** "Snoozed (N)": collapsed under the list, each with when it wakes and Wake now. */
  function renderSnoozed() {
    const footer = block("needs").querySelector(".home-snoozed");
    if (!footer) return;
    const rows = snoozes.snoozed(sessions(state.merged).filter((row) => asksForYou(row) && snoozable(row.child)));
    if (footer.hidden !== !rows.length) footer.hidden = !rows.length;
    setText(footer.querySelector(".home-snoozed-label"), `Snoozed (${rows.length})`);
    snoozedRows.place(footer.querySelector(".home-snoozed-list"), rows.map((row) => snoozedRows.get(row.key, JSON.stringify([row.child.title, row.child.label, projectOf(row.child), row.child.stopped?.continueAt, wakeLabel(row.until)]), () => {
      const line = el("div", "home-snoozed-row");
      const name = row.child.title || row.child.label || projectOf(row.child);
      const text = el("span", "home-snoozed-text");
      text.append(el("span", "home-snoozed-title", name), el("span", "home-snoozed-until", `${projectOf(row.child)} · ${row.child.stopped?.continueAt ? `continues ${wakeLabel(Date.parse(row.child.stopped.continueAt))}` : `until ${wakeLabel(row.until)}`}`));
      const wake = el("button", "home-snoozed-wake", "Wake now");
      wake.type = "button";
      wake.setAttribute("aria-label", `Wake ${name} now`);
      wake.addEventListener("click", () => snoozes.wake(row.key));
      line.append(text, wake);
      return line;
    })));
  }

  function renderNeeds() {
    const rows = needsYou(state.merged);
    if (typingReply()) { needsDirty = true; return; }
    needsDirty = false;
    if (selected >= rows.length) selected = Math.max(0, rows.length - 1);
    const choices = snoozeChoices().map((choice) => choice.label); // "Until 9:00" turns into "tomorrow" during the day
    fill("needs", rows.map((row, index) => cacheOf("needs").get(row.key, JSON.stringify([rowSig(row), index === selected,
      approvals.approval(row.key)?.summary, approvals.approval(row.key)?.actionId, replyKey(row), replyNotes.get(replyKey(row)), choices]), () => needsRow(row, index))), state.reading ? READING : "Nothing needs you.");
    renderSnoozed();
    const keys = block("needs").querySelector(".home-keys");
    if (keys.hidden !== !rows.length) keys.hidden = !rows.length;
  }

  function onKeydown(event) {
    if (!isVisible() || document.querySelector('.launch-backdrop, [role="dialog"]:not([hidden]), dialog[open]')) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    // Only when nothing else has focus, or focus is inside Home: Enter on another
    // control (a section pill, a sidebar row) must do that control's job, never approve.
    const active = document.activeElement;
    const free = !active || active === document.body || active === document.documentElement;
    if (!free && (!root.contains(active) || active.isContentEditable ||
      ["INPUT", "SELECT", "TEXTAREA", "BUTTON", "A", "SUMMARY"].includes(active.tagName) ||
      active.closest?.('[role="button"], [role="link"], [role="menuitem"], [role="textbox"]'))) return;
    const rows = needsYou(state.merged);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!rows.length) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      selected = Math.max(0, Math.min(rows.length - 1, selected + step));
      renderNeeds();
      event.preventDefault();
      return;
    }
    if (event.repeat || event.defaultPrevented || event.isComposing) return;
    const row = rows[selected];
    if (!row) return;
    const has = !!approvals.approval(row.key);
    if (event.key === "Enter" && has) { void approvals.answerKey(row.key, "approve"); event.preventDefault(); }
    else if (event.key.toLowerCase() === "p" && has) { void approvals.answerKey(row.key, "approve", "project"); event.preventDefault(); }
    else if (event.key.toLowerCase() === "d" && has) { void approvals.answerKey(row.key, "deny"); event.preventDefault(); }
    else if (event.key.toLowerCase() === "o") { open(row.computer, row.child); event.preventDefault(); }
  }
  return { render: renderNeeds, onKeydown };
}
