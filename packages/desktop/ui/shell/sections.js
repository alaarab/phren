// Top-level sections (Home, Projects, Memory, ...) opened from the list on the
// left. Each section mounts once into its own container and stays mounted while
// hidden, so open chats keep their sockets and drafts.
//
// registerSection(id, { label, order, place?, parent?, icon?, badge?, mount(el, ctx) -> { show?(), hide?(), focus?() } })
//
// `place` is where its row stands: "list" (the default), "more" (folded under
// More), "agents" (the heading of the agent list), "foot" (an icon at the
// bottom) or "none" (no row: it is opened from `parent`, whose row it marks).

import { el } from "../dom.js";

const sections = new Map();
let current = null;
let places = null; // { list, more, agents, foot } -> the element its rows stand in
let hostEl = null;
const changeListeners = new Set();

/** The section whose row stands for `id`: its parent when it has no row of its own. */
const rowOf = (id) => { const def = sections.get(id); return def?.place === "none" ? def.parent ?? id : id; };

// Back and forward through the sections you visited, like a browser.
const trail = [];
let trailAt = -1;
let walking = false;
const trailListeners = new Set();

export function canGoBack() { return trailAt > 0; }
export function canGoForward() { return trailAt < trail.length - 1; }
export function goBack() { if (canGoBack()) walk(trailAt - 1); }
export function goForward() { if (canGoForward()) walk(trailAt + 1); }
export function onTrailChange(fn) { trailListeners.add(fn); return () => trailListeners.delete(fn); }

function walk(index) {
  trailAt = index;
  walking = true;
  try { showSection(trail[index]); } finally { walking = false; }
  for (const fn of trailListeners) fn();
}

function remember(id) {
  if (walking || trail[trailAt] === id) return;
  trail.splice(trailAt + 1);
  trail.push(id);
  if (trail.length > 50) trail.shift();
  trailAt = trail.length - 1;
  for (const fn of trailListeners) fn();
}

export function registerSection(id, def) {
  sections.set(id, { id, order: 100, place: "list", ...def, el: null, handle: null });
  if (places) renderRows();
}

/** `rows` are the elements the rows stand in: { list, more, agents, foot }; `more` is a <details> with a nav inside. */
export function installSections(rows, host) {
  places = rows;
  hostEl = host;
  renderRows();
  window.addEventListener("hashchange", () => {
    const id = location.hash.replace(/^#\/?/, "");
    if (sections.has(id) && id !== current) showSection(id);
  });
}

export function showSection(id, ctx = {}) {
  const def = sections.get(id);
  if (!def) return null;
  let fresh = false;
  if (!def.el) {
    def.el = document.createElement("div");
    def.el.className = `section section-${id}`;
    hostEl.append(def.el);
    def.handle = def.mount(def.el, ctx) ?? {};
    fresh = true;
  }
  // A section mounted hidden (sectionHandle) or just now gets its first show().
  if (fresh || def.el.hidden) { def.el.hidden = false; def.handle?.show?.(); }
  for (const s of sections.values()) {
    if (s.id === id) continue;
    if (!s.el || s.el.hidden) continue;
    s.el.hidden = true;
    s.handle?.hide?.();
  }
  current = id;
  if (location.hash !== `#/${id}`) history.replaceState(null, "", `#/${id}`);
  remember(id);
  markSelected();
  for (const fn of changeListeners) fn(id);
  return def.handle;
}

/** The mounted handle of a section, mounting it hidden if needed. */
export function sectionHandle(id) {
  const def = sections.get(id);
  if (!def) return null;
  if (!def.el) {
    def.el = document.createElement("div");
    def.el.className = `section section-${id}`;
    def.el.hidden = true;
    hostEl.append(def.el);
    def.handle = def.mount(def.el, {}) ?? {};
  }
  return def.handle;
}

/** The id of the section shown now, or null before the first. */
export function currentSection() { return current; }

export function onSectionChange(fn) { changeListeners.add(fn); return () => changeListeners.delete(fn); }

/** The section ids in the order of the list. */
export function sectionIds() {
  return [...sections.values()].sort((a, b) => a.order - b.order).map((s) => s.id);
}

/** A section's own label , for the palette. */
export function sectionLabel(id) { return sections.get(id)?.label ?? id; }

/** The sections that have a row, in order: what ⌘1 to ⌘9 count. */
const rowIds = () => sectionIds().filter((id) => sections.get(id).place !== "none");

const PREFETCH_HOVER_MS = 120;
let hoverTimer = null;

/**
 * Read a section ahead of opening it. Only sections registered with
 * `readAhead: true` are mounted for it (hidden; their mount starts the reads
 * they always make) and their `prefetch()` called; mounting any other
 * section hidden could start its timers or keys. Nothing for the open one.
 */
export function prefetchSection(id) {
  const def = sections.get(id);
  if (!def?.readAhead || id === current) return;
  sectionHandle(id)?.prefetch?.();
}

/** Open the section of the row at `index` (0-based), as a click would; false when there is none. */
export function showPillAt(index) {
  const id = rowIds()[index];
  if (!id) return false;
  showSection(id);
  return true;
}

/** "⌘3" on a Mac, "Ctrl+3" elsewhere: the shortcut for the row at `index`, or "" past nine. */
export function pillShortcut(index, mac = /Mac/.test(globalThis.navigator?.platform ?? "")) {
  return index < 9 ? `${mac ? "\u2318" : "Ctrl+"}${index + 1}` : "";
}

function makeRow(id, index) {
  const def = sections.get(id);
  const row = el("button", def.place === "foot" ? "section-pill icon" : "section-pill");
  const shortcut = pillShortcut(index);
  row.type = "button";
  row.dataset.section = id;
  row.setAttribute("aria-label", def.label);
  row.title = shortcut ? `${def.label} (${shortcut})` : def.label;
  if (shortcut) row.setAttribute("aria-keyshortcuts", shortcut.replace("\u2318", "Meta+").replace("Ctrl+", "Control+"));
  if (def.icon) {
    const icon = el("span", "section-symbol");
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = def.icon;
    row.append(icon);
  }
  if (def.place !== "foot") {
    const note = el("span", "section-note");
    note.hidden = true;
    row.append(el("span", "section-name", def.label), note);
  }
  if (def.badge) {
    const badge = el("span", "section-badge");
    badge.hidden = true;
    row.append(badge);
  }
  row.addEventListener("click", () => showSection(id));
  // Resting on a row starts the section's first read, so the click lands on data already coming.
  row.addEventListener("pointerenter", () => {
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => prefetchSection(id), PREFETCH_HOVER_MS);
  });
  row.addEventListener("pointerleave", () => clearTimeout(hoverTimer));
  return row;
}

function renderRows() {
  const into = { list: [], more: [], agents: [], foot: [] };
  for (const [index, id] of rowIds().entries()) into[sections.get(id).place]?.push(makeRow(id, index));
  const more = places.more?.querySelector("nav");
  places.list.replaceChildren(...into.list);
  more?.replaceChildren(...into.more);
  if (places.more) places.more.hidden = !into.more.length;
  places.agents?.replaceChildren(...into.agents);
  places.foot?.replaceChildren(...into.foot);
  markSelected();
}

const eachRow = () => Object.values(places ?? {}).flatMap((place) => [...(place?.querySelectorAll(".section-pill") ?? [])]);

function markSelected() {
  const open = current ? rowOf(current) : null;
  for (const row of eachRow()) {
    const on = row.dataset.section === open;
    row.classList.toggle("selected", on);
    if (on) row.setAttribute("aria-current", "page"); else row.removeAttribute("aria-current");
  }
  // The open page's row is never out of sight.
  if (open && places?.more && sections.get(open)?.place === "more") places.more.open = true;
}

function setRowText(id, name, text) {
  const node = eachRow().find((row) => row.dataset.section === id)?.querySelector(name);
  if (!node || (node.textContent === text && node.hidden === !text)) return;
  node.hidden = !text;
  node.textContent = text;
}

/** Set a row's count badge (0 hides it). */
export function setSectionBadge(id, count) { setRowText(id, ".section-badge", count ? String(count) : ""); }

/** Set the quiet note at the end of a row, such as the next schedule's time ("" hides it). */
export function setSectionNote(id, text) { setRowText(id, ".section-note", text ?? ""); }
