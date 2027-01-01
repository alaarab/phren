import { el, placeChildren } from "../../dom.js";
import { projectOf, sessions } from "../../shell/store.js";
import { decorateHomeHandoff } from "../../shell/handoff-view.js";
import { hostColor } from "../../shell/host-color.js";
import { handoffRow } from "../../shell/handoff.js";
import { stalledMinutes, stallLabel } from "../../shell/stalls.js";

/** A short age: "now", "5m", "3h", "2d". */
export function age(iso) {
  const at = Date.parse(iso ?? "");
  if (!Number.isFinite(at)) return "";
  const seconds = Math.max(0, (Date.now() - at) / 1000);
  if (seconds < 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** Elapsed since a row last changed, from its `lastChangedAt`. */
function elapsed(child) {
  const iso = child && child.lastChangedAt;
  return iso ? age(iso) : "";
}

/** The shared row shape: a title/sub column on the left, caller-added meta right. */
export function rowShell({ tone, sub, selected: on }) {
  const button = el("button", `home-row${tone ? ` tone-${tone}` : ""}${on ? " selected" : ""}`);
  const main = el("div", "home-row-main");
  const title = el("span", "home-row-title");
  main.append(title);
  if (sub) main.append(sub);
  button.append(main);
  return { button, title };
}

/** What the agent said last before it stopped (Hook `lastReply`, 0.3.45+). */
export function replySub(child) {
  return child?.lastReply ? el("span", "home-row-sub reply", child.lastReply) : undefined;
}

/**
 * Row nodes by key, rebuilt only when what they were drawn from (`sig`) changes, so a frame that
 * says nothing new leaves hover, focus and open menus alone. Call `get` for every row, then `place`
 * the list; a focused control in a row that had to be rebuilt keeps its place in the new one.
 */
export function rowCache() {
  let rows = new Map();
  let next = new Map();
  let refocus = null;
  const controls = (node) => [...(node.querySelectorAll?.("button, input") ?? [])];
  return {
    get(key, sig, build) {
      const known = rows.get(key);
      let row = known;
      if (known?.sig !== sig) {
        row = { sig, node: build() };
        const active = document.activeElement;
        if (known && active && known.node.contains(active)) {
          const at = controls(known.node).indexOf(active);
          refocus = () => (at < 0 ? row.node : controls(row.node)[at])?.focus?.({ preventScroll: true });
        }
      }
      next.set(key, row);
      return row.node;
    },
    place(list, nodes) {
      rows = next;
      next = new Map();
      placeChildren(list, nodes);
      refocus?.();
      refocus = null;
    },
  };
}

/** What an empty list says before the first computer has answered. */
export const READING = "Reading your computers\u2026";

/** Set an element's text only when it differs. */
export function setText(node, text) { if (node.textContent !== text) node.textContent = text; }

/** A computer's name in its colour. */
export function hostMark(name) {
  const mark = el("span", "home-host", name);
  mark.style?.setProperty?.("--host-color", hostColor(name));
  return mark;
}

export function homeRows({ state, open, block }) {
  /** Everything `sessionRow` draws or opens, including the ages that move by themselves. */
  function rowSig(row) {
    const { child } = row;
    const moved = child.handedOffTo || child.handedOffFrom;
    return JSON.stringify([row.computer, child, elapsed(child), stalledMinutes(child),
      moved ? handoffRow(child, sessions(state.merged, { includeOffline: true }).filter((r) => r.computer === row.computer)) : null]);
  }

  function sessionRow(row, { tone, selected: on, sub }) {
    const shell = rowShell({ tone, sub, selected: on });
    const child = row.child;
    shell.title.textContent = child.title || child.label || projectOf(child);
    const metaEl = el("span", "home-row-meta");
    metaEl.append(el("span", "home-project", projectOf(child)), hostMark(row.computer));
    if (child.approvalPending || child.agentStatus === "blocked") metaEl.append(el("span", "home-why", child.approvalPending ? "Approval" : "Blocked"));
    const stalled = stalledMinutes(child);
    if (stalled !== null) metaEl.append(el("span", "home-stalled", stallLabel(stalled)));
    const age = elapsed(child);
    if (age) metaEl.append(el("span", "home-age", age));
    shell.button.append(metaEl);
    shell.button.addEventListener("click", () => open(row.computer, child));
    return decorateHomeHandoff(shell.button, row.computer, child, sessions(state.merged, { includeOffline: true }));
  }

  const caches = new Map(); // block name -> its row cache
  const empties = new Map();
  /** The row cache `fill(name, ...)` places from. */
  function cacheOf(name) {
    if (!caches.has(name)) caches.set(name, rowCache());
    return caches.get(name);
  }
  function emptyNote(name, text) {
    if (!empties.has(name)) empties.set(name, el("div", "home-empty", text));
    const note = empties.get(name);
    setText(note, text);
    return note;
  }

  function fill(name, rows, empty, total = rows.length) {
    const scope = block(name);
    if (!scope) return;
    const count = scope.querySelector(".count");
    if (count) setText(count, total ? String(total) : "");
    cacheOf(name).place(scope.querySelector(".home-list"), rows.length ? rows : [emptyNote(name, empty)]);
  }
  return { sessionRow, rowSig, cacheOf, fill };
}
