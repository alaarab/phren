import { stopLine } from "./shell/stopped.js";
import { folderName } from "./shell/folders.js";
import { toast } from "./chat/talk.js";
import { waitBadge } from "./chat/wait-clock.js";
import { el, placeChildren } from "./dom.js";
import { sessionBinding, sameBinding } from "./shell/session-binding.js";
import { approvals } from "./shell/approvals.js";
import { checked, turnKey } from "./shell/checked.js";
import { handoffRow } from "./shell/handoff.js";
import { renderHandoffRow } from "./shell/handoff-view.js";
// Sessions sidebar: the phone's Live sessions list at desktop density.
// See CONTRACT.md: export renderSidebar(el, merged, handlers). The row keeps
// the `.sb-row` / data-session="<computer>/<childId>" shape keys.js relies on.
import { backgroundLabel, stallLabel, stalledMinutes } from "./shell/stalls.js";
import { openMoveSheet } from "./shell/move.js";
import { openSwitchAccountSheet } from "./shell/switch-account.js";
import { sectionHandle, showSection } from "./shell/sections.js";
import { prefetchTranscript, cancelPrefetch } from "./shell/transcript-prefetch.js";
import { carriesFiles, createRowDrop, leftRow } from "./shell/row-drop.js";
import { hookPost } from "./api.js";
import { background } from "./shell/background-reads.js";
import { age } from "./time.js";
import { snoozes } from "./shell/snooze.js";
import { muted } from "./shell/muted.js";
import { drafts, draftRowKeys } from "./shell/drafts.js";
import { mutedMark } from "./shell/muted-mark.js";
import { eye } from "./pull-watch.js";
import { filterSessionRows, filterWords } from "./shell/sidebar-filter.js";
import { filterButtonLabel } from "./keys.js";
import { needsYou, store, projectOf, sessions, sessionKind as kindOf } from "./shell/store.js";
import { countOf } from "./text.js";
import { endAgent } from "./shell/end-session.js";
import { isShown } from "./shown.js";
import { hostColor } from "./shell/host-color.js";
import { stableOrder } from "./sections/refresh.js";

const MODES = [["project", "Project"], ["status", "Status"], ["computer", "Computer"]];
const GROUP_KEY = "phren.desktop.sidebar.group";
const PULL_TTL_MS = 60_000;
const SEEN_KEY = "phren.desktop.sidebar.seen";
const PINNED_KEY = "phren.desktop.sidebar.pinned";
const ROWS_KEY = "phren.desktop.sidebarRows";
const SEEN_CAP = 500;
const DAY_MS = 86_400_000;

// Provider glyphs (inline SVG), one per Hook target source.
const GLYPHS = {
  claude: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M12 3.5v6.5M12 14v6.5M5 7.8l5.6 3.2M13.4 13l5.6 3.2M5 16.2l5.6-3.2M13.4 11l5.6-3.2"/></svg>',
  codex: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z"/><path d="M12 3v8.5l7.8 4.5M12 11.5L4.2 16"/></svg>',
  opencode: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 9.5l3 3-3 3M12.5 15.5h4"/></svg>',
  copilot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="8" cy="12" r="3.4"/><circle cx="16" cy="12" r="3.4"/><path d="M2.5 11h2.1M19.4 11h2.1" stroke-linecap="round"/></svg>',
  phren: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="5" r="2.1"/><circle cx="5" cy="17.5" r="2.1"/><circle cx="19" cy="17.5" r="2.1"/><path d="M10.7 6.9L6.3 15.5M13.3 6.9l4.4 8.6M7.1 17.5h9.8"/></svg>',
};
const STATE_WORDS = { needs: "Needs you", working: "Working", done: "Finished", error: "Error", unknown: "Unknown", idle: "Idle" };
const BADGE = { needs: "!", working: "\u25CF", done: "\u2713", error: "!", unknown: "?", idle: "\u00B7" };

const SHELL_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7l5 5-5 5M12 17h7"/></svg>';

// Compact project-group header glyph.
const FOLDER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2.5h7A1.5 1.5 0 0 1 19 9v8.5A1.5 1.5 0 0 1 17.5 19h-13A1.5 1.5 0 0 1 3 17.5z"/></svg>';

// The phone's OfflineReason wording (docs/phren-hook.md "Offline reasons").
const OFFLINE_LABELS = {
  "herdr-not-running": "Herdr not running", "herdr-stale-socket": "Herdr stopped", "herdr-permission": "Herdr socket blocked",
  "herdr-unreachable": "Herdr unreachable", "herdr-timeout": "Herdr not answering", "ssh-unavailable": "SSH unavailable",
  "dispatch-key-missing": "Not enrolled", "peer-offline": "Peer offline", "peer-timeout": "Peer not answering",
  "peer-key-not-enrolled": "Key not enrolled", "peer-host-key-mismatch": "Host key changed",
};

// ---------------------------------------------------------------- helpers

function glyph(source) {
  const wrap = el("span", "sb-glyph");
  wrap.innerHTML = GLYPHS[source] || GLYPHS.phren;
  return wrap;
}



function offlineReason(co) {
  const raw = String(co.error || "").trim();
  if (OFFLINE_LABELS[raw]) return OFFLINE_LABELS[raw];
  if (/host key|REMOTE HOST IDENTIFICATION/i.test(raw)) return "Host key changed";
  if (/timed out|timeout/i.test(raw)) return "Not answering";
  if (/refused|ECONNREFUSED/i.test(raw)) return "Connection refused";
  if (/ENOENT|no such file|not found/i.test(raw)) return "Not found";
  return raw || "Offline";
}

function keyOf(computer, child) { return `${computer}/${child.id}`; }
function rowId(computer, child) { return `r:${keyOf(computer, child)}`; }

const newestFirst = (a, b) => (Date.parse(b.child.lastChangedAt) || 0) - (Date.parse(a.child.lastChangedAt) || 0);

function readMode() {
  try { const mode = localStorage.getItem(GROUP_KEY); return MODES.some(([id]) => id === mode) ? mode : "project"; } catch { return "project"; }
}
function writeMode(mode) { try { localStorage.setItem(GROUP_KEY, mode); } catch { /* storage unavailable */ } }

// Row style: today's two-line row ("detailed") or the one-line Codex-like row.
function readRows() {
  try { return localStorage.getItem(ROWS_KEY) === "compact" ? "compact" : "detailed"; } catch { return "detailed"; }
}

function readJSON(key, fallback) {
  try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
}
function writeJSON(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ } }
function readSeen() {
  const value = readJSON(SEEN_KEY, {});
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function readPinned() {
  const value = readJSON(PINNED_KEY, []);
  return Array.isArray(value) ? value.filter((k) => typeof k === "string") : [];
}

function isPinned(sb, computer, child) { return child.sharedPin?.pinned ?? sb.pinned.includes(keyOf(computer, child)); }

// Done/idle rows changed since last opened. A never-opened session only counts
// while its change is fresh, so a first run does not light up the whole list.
function isUnread(sb, computer, child, kind) {
  if (child.completion?.id) return child.completion.id !== child.seenCompletion;
  if (kind !== "done" && kind !== "idle") return false;
  const changed = Date.parse(child.lastChangedAt);
  if (Number.isNaN(changed)) return false;
  const seen = sb.seen[keyOf(computer, child)];
  if (seen == null) return Date.now() - changed < DAY_MS;
  const at = Date.parse(seen);
  return Number.isNaN(at) ? true : changed > at;
}

function markSeen(sb, computer, child) {
  // An agent that stopped with an error no longer asks for the person, here and on Home.
  const stop = turnKey({ computer, child });
  if (kindOf(child) === "error" && !checked.has(stop)) queueMicrotask(() => checked.add(stop));
  if (child.completion?.id || !child.lastChangedAt) return;
  const key = keyOf(computer, child);
  if (sb.seen[key] === child.lastChangedAt) return;
  sb.seen[key] = child.lastChangedAt;
  const entries = Object.entries(sb.seen).sort((a, b) => (Date.parse(a[1]) || 0) - (Date.parse(b[1]) || 0));
  for (const [old] of entries.slice(0, Math.max(0, entries.length - SEEN_CAP))) delete sb.seen[old];
  writeJSON(SEEN_KEY, sb.seen);
}

async function togglePin(sb, desc) {
  const pin = desc.child.sharedPin;
  if (pin && desc.child.target?.server) {
    await hookPost(desc.computer, "/v1/sessions/pin", {
      server: desc.child.target.server, pane: pin.pane, terminal: pin.terminal, pinned: !pin.pinned,
    });
    return;
  }
  if (pin) return;
  const key = keyOf(desc.computer, desc.child);
  const at = sb.pinned.indexOf(key);
  if (at >= 0) sb.pinned.splice(at, 1); else sb.pinned.push(key);
  writeJSON(PINNED_KEY, sb.pinned);
}

function folderGlyph() {
  const wrap = el("span", "sb-folder");
  wrap.innerHTML = FOLDER_SVG;
  return wrap;
}

function stateOf(el) {
  if (!el.__sb) {
    el.__sb = {
      unfolded: new Set(), rowOrder: stableOrder(), projectOrder: stableOrder(),
      el, mode: readMode(), rows: readRows(), pinned: [], seen: {},
      merged: null, handlers: {}, filter: "", rowsListener: null, rowDrop: createRowDrop(),
      nodes: new Map(), prCache: new Map(), prInflight: new Set(),
    };
  }
  return el.__sb;
}

function requestRender(sb) { if (sb.merged) renderSidebar(sb.el, sb.merged, sb.handlers); }

function pullNumber(sb, row) {
  const cached = sb.prCache.get(row.computer);
  const branch = row.child.branch;
  if (!cached || !branch) return null;
  const pull = (cached.pulls || []).find((p) => p.head === branch && String(p.state || "").toLowerCase() === "open");
  return pull ? pull.number : null;
}

// ---------------------------------------------------------------- model
function header(id, text, count) { return { id: `h:${id}`, kind: "header", text, count }; }
function subhead(id, text) { return { id: `sub:${id}`, kind: "subhead", text }; }
function rowDesc(sb, row) {
  return { id: rowId(row.computer, row.child), kind: "row", computer: row.computer, child: row.child, pr: pullNumber(sb, row) };
}
function computerDesc(co, sessions) { return { id: `c:${co.computer}`, kind: "computer", co, sessions }; }

function buildModel(sb) {
  const merged = sb.merged || {};
  const all = sessions(merged, { includeOffline: true });
  const found = filterSessionRows(all, sb.filter);
  // The conductor has its own place above every group, as on the phone; grouping and pins do not move it.
  const conductors = found.filter((row) => row.child.role === "conductor").sort(newestFirst);
  if (!conductors.length) return buildGroups(sb, merged, all, found);
  const active = document.getElementById("sidebar")?.dataset?.active;
  return [...conductors.map((row) => ({ ...rowDesc(sb, row), conductor: true, call: callOf(sb, row, active) })),
    ...buildGroups(sb, merged, all, found.filter((row) => row.child.role !== "conductor"), true)];
}

function buildGroups(sb, merged, all, rows, above = false) {
  const filtering = filterWords(sb.filter).length > 0;
  const computers = merged.computers || [];
  const desired = [];

  // A filter that keeps nothing says so; computers are not sessions and stay out of its way.
  if (filtering && !rows.length) return above ? [] : [{ id: "nomatch", kind: "nomatch" }];

  if (sb.mode === "computer") {
    for (const co of computers) {
      const mine = rows.filter((r) => r.computer === co.computer).sort(newestFirst);
      if (filtering && !mine.length) continue;
      desired.push(header(`co:${co.computer}`, co.computer, mine.length));
      if (co.state !== "online") desired.push(computerDesc(co, mine));
      let groupId = null;
      for (const row of mine) {
        if (row.group.id !== groupId) {
          groupId = row.group.id;
          desired.push(subhead(`${co.computer}:${groupId}`, row.group.label || ""));
        }
        desired.push(rowDesc(sb, row));
      }
    }
    desired.push({ id: "add", kind: "add" });
    return desired;
  }

  if (sb.mode === "project") return buildProjectModel(sb, rows, filtering);
  if (sb.rows === "compact") return buildCompactModel(sb, rows);

  const groups = { needs: [], working: [], error: [], unknown: [], later: [], idle: [], done: [] };
  const pinned = [];
  for (const row of rows) {
    if (isPinned(sb, row.computer, row.child)) pinned.push(row);
    else groups[asks(sb, row) ? "needs" : kindOf(row.child) === "needs" ? "later" : kindOf(row.child)].push(row);
  }
  pinned.sort(newestFirst);
  for (const list of Object.values(groups)) list.sort(newestFirst);
  if (pinned.length) {
    desired.push(header("pinned", "Pinned", pinned.length));
    for (const row of pinned) desired.push(rowDesc(sb, row));
  }
  const titles = { needs: "Needs you", working: "Working", error: "Error", unknown: "Unknown", later: "Snoozed or offline", idle: "Idle", done: "Done" };
  for (const kind of ["needs", "working", "error", "unknown", "later", "idle", "done"]) {
    if (!groups[kind].length) continue;
    desired.push(header(kind, titles[kind], groups[kind].length));
    for (const row of groups[kind]) desired.push(rowDesc(sb, row));
  }

  if (computers.length) {
    desired.push(header("computers", "Computers"));
    for (const co of computers) desired.push(computerDesc(co, all.filter((r) => r.computer === co.computer)));
    desired.push({ id: "add", kind: "add" });
  }
  return desired;
}

// Compact grouping: Pinned, Needs you, Working, then the remaining sessions by
// project, the projects ordered by their most recent session.
function newest(list) {
  return list.reduce((max, row) => Math.max(max, Date.parse(row.child.lastChangedAt) || 0), 0);
}
function buildCompactModel(sb, rows) {
  const desired = [];
  const pinned = [];
  const rest = [];
  for (const row of rows) {
    if (isPinned(sb, row.computer, row.child)) pinned.push(row);
    else rest.push(row);
  }
  pinned.sort(newestFirst);
  if (pinned.length) {
    desired.push(header("pinned", "Pinned", pinned.length));
    for (const row of pinned) desired.push(rowDesc(sb, row));
  }
  for (const kind of ["needs", "working"]) {
    const list = rest.filter((r) => kind === "needs" ? asks(sb, r) : kindOf(r.child) === kind).sort(newestFirst);
    if (!list.length) continue;
    desired.push(header(kind, kind === "needs" ? "Needs you" : "Working", list.length));
    for (const row of list) desired.push(rowDesc(sb, row));
  }
  const remaining = rest.filter((r) => !asks(sb, r) && kindOf(r.child) !== "working");
  const projects = new Map();
  for (const row of remaining) {
    const name = projectOf(row.child) || row.child.label || "Sessions";
    const key = name.toLowerCase();
    if (!projects.has(key)) projects.set(key, [name, []]);
    projects.get(key)[1].push(row);
  }
  const ordered = [...projects.values()].sort((a, b) => newest(b[1]) - newest(a[1]));
  for (const [name, list] of ordered) {
    list.sort(newestFirst);
    desired.push({ id: `proj:${name}`, kind: "project", text: name });
    for (const row of list) desired.push(rowDesc(sb, row));
  }
  return desired;
}

/** Needs the person now, exactly as Home counts it: not while snoozed, nor on a computer that is offline. */
function asks(sb, row) { return sb.needKeys.has(keyOf(row.computer, row.child)); }

/** What asks for the person, or null: "needs" and "error" (it stopped with one) as above, "new" for a result nobody has opened or found good on Home yet. */
function callOf(sb, row, active) {
  const key = keyOf(row.computer, row.child), kind = kindOf(row.child);
  if (kind === "needs" || kind === "error") return asks(sb, row) ? kind : null;
  return key !== active && (kind === "done" || kind === "idle") && isUnread(sb, row.computer, row.child, kind) && !checked.has(turnKey(row)) ? "new" : null;
}

// The default: one block per project, then its open shells. An agent that asks for the person has two lines, every other
// one line; what is finished and looked at, or idle with nothing new, stands in one line at the foot, for all projects.
const CALL_RANK = { needs: 0, error: 1, new: 2 };
const KIND_RANK = { needs: 3, error: 3, working: 4, unknown: 5, done: 6, idle: 7 };
function buildProjectModel(sb, rows, filtering) {
  const desired = [];
  const active = document.getElementById("sidebar")?.dataset?.active;
  // Rows and projects keep their place between updates: only a change of state moves one.
  const ordered = sb.rowOrder([...rows].sort(newestFirst), (row) => keyOf(row.computer, row.child));
  const line = (row, more) => ({ ...rowDesc(sb, row), call: callOf(sb, row, active), ...more });
  const pinned = ordered.filter((row) => isPinned(sb, row.computer, row.child));
  if (pinned.length) {
    desired.push(header("pinned", "Pinned", pinned.length));
    for (const row of pinned) desired.push(line(row));
  }
  // A draft, work left running and a chat open in this window keep a row in its place.
  const open = new Set([active, ...(sb.handlers.openChats?.() ?? [])]);
  const settled = (row) => !filtering && ["done", "idle", "error"].includes(kindOf(row.child)) && !callOf(sb, row, active)
    && !open.has(keyOf(row.computer, row.child)) && !sb.drafted?.has(keyOf(row.computer, row.child)) && !row.child.backgroundTasks;
  const projects = new Map(), folded = [];
  // A folder's upper and lower case is one project.
  const at = (name) => { const key = name.toLowerCase(); if (!projects.has(key)) projects.set(key, { name, rows: [], shells: [] }); return projects.get(key); };
  for (const row of ordered) {
    if (pinned.includes(row)) continue;
    if (settled(row)) folded.push(row); else at(projectOf(row.child) || "Chats").rows.push(row);
  }
  if (!filtering) for (const shell of sb.handlers.shells?.() ?? []) at(shell.project || "Terminals").shells.push(shell);
  const rank = (row) => CALL_RANK[callOf(sb, row, active)] ?? KIND_RANK[kindOf(row.child)];
  for (const project of sb.projectOrder([...projects.values()], (p) => p.name)) {
    desired.push({ id: `proj:${project.name}`, kind: "project", text: project.name });
    for (const row of project.rows.sort((a, b) => rank(a) - rank(b))) desired.push(line(row));
    for (const shell of project.shells) desired.push({ id: `shell:${shell.id}`, kind: "shell", shell });
  }
  if (folded.length) {
    const unfolded = sb.unfolded.has("done");
    desired.push({ id: "fold:done", kind: "fold", fold: "done", open: unfolded, text: `${folded.length} done` });
    // The rows of every project stand together here, so each names its project.
    if (unfolded) for (const row of folded) desired.push(line(row, { folded: true }));
  }
  return desired;
}

function nodeFor(sb, desc) {
  const hit = sb.nodes.get(desc.id);
  if (hit) return hit;
  const node = makeNode(sb, desc);
  node.__id = desc.id;
  sb.nodes.set(desc.id, node);
  return node;
}

/** Match the list to `desired`; returns whether any row was added, moved or removed. */
function reconcile(sb, container, desired) {
  const nodes = desired.map((desc) => {
    const node = nodeFor(sb, desc);
    updateNode(sb, node, desc);
    return node;
  });
  const changed = placeChildren(container, nodes);
  const keep = new Set(desired.map((d) => d.id));
  for (const id of sb.nodes.keys()) if (!keep.has(id)) sb.nodes.delete(id);
  sb.rowDrop.sweep();
  return changed;
}

function makeNode(sb, desc) {
  if (desc.kind === "header") {
    const node = el("div", "sb-header");
    node.append(el("span", "sb-header-text"), el("span", "sb-count"));
    return node;
  }
  if (desc.kind === "subhead") return el("div", "sb-subhead");
  if (desc.kind === "project") {
    const node = el("div", "sb-project-head");
    const name = el("button", "sb-project-name");
    name.type = "button";
    name.addEventListener("click", () => sb.handlers.onOpenProject?.(node.__sig.text));
    node.append(folderGlyph(), name);
    return node;
  }
  if (desc.kind === "fold") {
    const node = el("button", "sb-fold");
    node.type = "button";
    node.addEventListener("click", () => toggleFold(sb, desc.fold));
    return node;
  }
  if (desc.kind === "shell") {
    const node = el("div", "sb-shell");
    const open = el("button", "sb-shell-open");
    open.type = "button";
    open.innerHTML = SHELL_SVG;
    open.append(el("span", "sb-shell-name"));
    open.addEventListener("click", () => node.__shell.open());
    const close = el("button", "sb-shell-close", "\u00d7");
    close.type = "button";
    close.addEventListener("click", () => node.__shell.close());
    node.append(open, close);
    return node;
  }
  if (desc.kind === "nomatch") {
    const node = el("div", "sb-nomatch");
    node.setAttribute("role", "status");
    const clear = el("button", "sb-nomatch-clear", "Clear");
    clear.type = "button";
    clear.addEventListener("click", () => clearFilter(sb, true));
    node.append(el("span", null, "No sessions match"), clear);
    return node;
  }
  if (desc.kind === "add") {
    const node = el("div", "sb-computer-row sb-add");
    node.setAttribute("role", "button");
    node.tabIndex = 0;
    node.title = "Add computer";
    node.append(el("span", "sb-dot"), el("span", "sb-cname", "Add computer"));
    const open = () => {
      showSection("computers");
      sectionHandle("computers")?.open?.({ add: true });
    };
    node.addEventListener("click", open);
    node.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
    return node;
  }
  if (desc.kind === "computer") {
    const node = el("div", "sb-computer-row");
    node.append(el("span", "sb-dot"), el("span", "sb-cname"), el("span", "sb-cstate"));
    node.addEventListener("click", () => {
      const mux = node.__co?.overview?.mux;
      if (mux) sb.handlers.onOpenTerminal?.(node.__co.computer, mux.session);
    });
    return node;
  }
  return makeRow(sb);
}

function updateNode(sb, node, desc) {
  if (desc.kind === "header") {
    const sig = desc.text + "|" + (desc.count ?? "");
    if (node.__sig === sig) return;
    node.__sig = sig;
    node.firstChild.textContent = desc.text;
    const count = node.lastChild;
    count.textContent = desc.count ?? "";
    count.hidden = desc.count == null;
    return;
  }
  if (desc.kind === "subhead") {
    if (node.__sig !== desc.text) { node.__sig = desc.text; node.textContent = desc.text; }
    return;
  }
  if (desc.kind === "project") {
    if (node.__sig?.text === desc.text) return;
    node.__sig = { text: desc.text };
    const name = node.children[1];
    name.textContent = desc.text;
    name.title = `Open ${desc.text}`;
    return;
  }
  if (desc.kind === "fold") {
    if (node.textContent !== desc.text) { node.textContent = desc.text; node.title = desc.text; }
    if (node.getAttribute("aria-expanded") !== String(desc.open)) node.setAttribute("aria-expanded", String(desc.open));
    return;
  }
  if (desc.kind === "shell") {
    node.__shell = desc.shell;
    const text = `${desc.shell.title}|${desc.shell.computer}`;
    if (node.__sig === text) return;
    node.__sig = text;
    node.title = `${desc.shell.title}\n${desc.shell.computer}`;
    node.querySelector(".sb-shell-name").textContent = desc.shell.title;
    const close = node.lastChild;
    close.title = `Close ${desc.shell.title}`;
    close.setAttribute("aria-label", close.title);
    return;
  }
  if (desc.kind === "computer") { updateComputer(node, desc); return; }
  if (desc.kind === "add" || desc.kind === "nomatch") return;
  updateRow(sb, node, desc);
}

function updateComputer(node, desc) {
  const co = desc.co;
  const mux = co.overview?.mux;
  node.__co = co;
  const count = desc.sessions.length;
  let state = count ? countOf(count, "session") : "No sessions";
  if (co.state === "connecting") state = "Connecting\u2026";
  else if (co.state === "offline" || co.state === "verify") {
    const seen = age(co.updatedAt);
    state = offlineReason(co) + (seen ? ` \u00B7 ${seen}` : "");
  }
  // A diverged or long-unsynced store on that computer (the Hook's storeWarnings).
  const warnings = co.state === "online" && Array.isArray(co.overview?.storeWarnings) ? co.overview.storeWarnings : [];
  if (warnings.length) state = "Store out of sync";
  const sig = [co.computer, co.state, state, warnings.join("\n"), Boolean(mux), hostColor(co.computer)].join("|");
  if (node.__sig === sig) return;
  node.__sig = sig;
  node.title = co.computer;
  node.tabIndex = mux ? 0 : -1;
  node.setAttribute("role", mux ? "button" : "listitem");
  node.children[0].className = "sb-dot " + co.state;
  const name = node.children[1];
  name.textContent = co.computer;
  name.style.setProperty("--host-color", hostColor(co.computer));
  const meta = node.children[2];
  meta.className = "sb-cstate " + co.state + (warnings.length ? " sync-warn" : "");
  meta.textContent = state;
  if (warnings.length) meta.title = warnings.join("\n"); else meta.removeAttribute("title");
}

// ---------------------------------------------------------------- rows
function openRow(sb, node) {
  const row = node.__row;
  if (!row) return;
  markSeen(sb, row.computer, row.child);
  try { performance.mark("phren:chat-click"); } catch { /* timing is optional */ }
  sb.handlers.onOpenChat?.(row.computer, row.child);
  requestRender(sb);
}

function makeRow(sb) {
  const node = el("div", "sb-row");
  node.setAttribute("role", "button");
  node.tabIndex = 0;
  const open = () => openRow(sb, node);
  node.addEventListener("click", open);
  // Resting on a row reads its transcript ahead, so the click opens a rendered chat.
  const rest = () => { const row = node.__row; if (row) prefetchTranscript(row.computer, row.child); };
  const leave = () => { const row = node.__row; if (row) cancelPrefetch(row.computer, row.child); };
  node.addEventListener("pointerenter", (event) => { if (event.pointerType !== "touch") rest(); });
  node.addEventListener("pointerleave", leave);
  node.addEventListener("focus", () => { if (!matchMedia("(pointer: coarse)").matches) rest(); });
  node.addEventListener("blur", leave);
  node.addEventListener("keydown", (event) => {
    if (event.target !== node) return;
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); }
  });
  node.addEventListener("contextmenu", (event) => { event.preventDefault(); showMenu(node); });
  // Files dropped on a row open that session and land in its composer.
  node.addEventListener("dragover", (event) => {
    const row = node.__row;
    if (!row || !carriesFiles(event.dataTransfer)) return;
    // An offline computer can't take a chat's files, same as a non-chat row.
    const co = (sb.merged?.computers || []).find((c) => c.computer === row.computer);
    if (co && co.state !== "online") return;
    event.preventDefault();
    sb.rowDrop.over(node, row.child?.title);
  });
  node.addEventListener("dragleave", (event) => { if (leftRow(node, event.relatedTarget)) sb.rowDrop.clear(); });
  node.addEventListener("drop", (event) => {
    sb.rowDrop.clear();
    const row = node.__row;
    const files = Array.from(event.dataTransfer?.files || []);
    if (!row || !files.length) return;
    event.preventDefault();
    markSeen(sb, row.computer, row.child);
    sb.handlers.onDropFiles?.(row.computer, row.child, files);
    requestRender(sb);
  });
  // These stay for the row's life and read the row as it is now, so an update
  // never closes an open menu, drops a half-typed name or swallows a click.
  node.__term = rowTerminal(sb, node);
  node.__actions = rowActions(node);
  node.__menu = rowMenu(sb, node);
  return node;
}

const NO_HANDOFF = { dimmed: false, subtitle: "", tags: [] };
function rowHandoff(sb, desc) {
  if (!desc.child.handedOffTo && !desc.child.handedOffFrom) return NO_HANDOFF;
  return desc.handoff ??= handoffRow(desc.child, sessions(sb.merged, { includeOffline: true }).filter((row) => row.computer === desc.computer));
}

function rowSig(sb, desc) {
  const c = desc.child;
  return [hostColor(desc.computer), c.label, c.target.source, desc.computer, c.id, kindOf(c), c.title, c.cwd, c.branch, c.lastChangedAt, c.statusSince, c.lastReply ?? "", c.stalled ? c.stalledSince : "", c.backgroundTasks ?? "",
    JSON.stringify(rowHandoff(sb, desc)), c.approvalPending === true, c.watching ? `${c.watching.ref}|${c.watching.wakes}` : "", desc.pr, sb.rows, sb.mode,
    desc.conductor ? `c|${c.currentStep ?? ""}|${c.activity ?? ""}|${c.activityVerb ?? ""}|${c.backgroundTasks ?? ""}` : "",
    isPinned(sb, desc.computer, c) ? "p" : "", desc.call ?? "", desc.folded ? "f" : "", desc.call === "needs" ? callWords(desc) : "",
    isUnread(sb, desc.computer, c, kindOf(c)) ? "u" : "",
    snoozes.until({ key: keyOf(desc.computer, c), child: c }) ?? "",
    muted.has(keyOf(desc.computer, c)) ? "m" : "",
    sb.drafted?.has(keyOf(desc.computer, c)) ? "d" : ""].join("|");
}

/** A moon on a chat snoozed from Home, so the sidebar's needs-you group and Home's count do not seem to disagree. */
function snoozeMark(desc) {
  const until = snoozes.until({ key: keyOf(desc.computer, desc.child), child: desc.child });
  if (until === null) return null;
  const mark = el("span", "sb-snoozed", "\u263E");
  const at = new Date(until);
  const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  mark.title = `Snoozed until ${at.toDateString() === new Date().toDateString() ? time : `${at.toLocaleDateString([], { weekday: "short" })} ${time}`}`;
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", mark.title);
  return mark;
}

/** An eye on a chat whose agent is woken by its watched pull request. */
function watchMark(child) {
  return child.watching ? eye("sb-watching", `Watching ${child.watching.ref} · ${child.watching.wakes} of 3 wakes`) : null;
}

/** Row keys with a draft; the session rows are only built when some draft exists. */
function draftedRows(merged) {
  return drafts.keys().size ? draftRowKeys(drafts.keys(), sessions(merged, { includeOffline: true })) : new Set();
}

/** "Draft" on a chat with unsent text in its composer. The set changes only when a draft goes empty or non-empty, so typing does not redraw rows. */
function draftMark(sb, computer, child) {
  if (!sb.drafted?.has(keyOf(computer, child))) return null;
  const mark = el("span", "sb-draft", "Draft");
  mark.title = "Unsent draft";
  return mark;
}

function updateRow(sb, node, desc) {
  const key = keyOf(desc.computer, desc.child);
  if (node.dataset.session !== key) node.dataset.session = key;
  node.__row = { computer: desc.computer, child: desc.child };
  syncActions(sb, node);
  syncMenu(sb, node);
  const sig = rowSig(sb, desc);
  if (node.__sig === sig) { tickAge(node); return; }
  node.__sig = sig;
  const name = desc.child.title || folderName(desc.child.cwd) || desc.child.label || "";
  // One line by project: the computer and the branch are on the hover.
  node.title = sb.mode === "project" ? [name, [desc.computer, desc.child.branch].filter(Boolean).join(" \u00b7 "), backgroundLabel(desc.child)].filter(Boolean).join("\n") : name;
  node.classList.toggle("handed-off", rowHandoff(sb, desc).dimmed);
  node.classList.toggle("sb-calls", Boolean(desc.call) && !desc.conductor);
  node.classList.toggle("sb-conductor", Boolean(desc.conductor));
  placeChildren(node, [...rowContent(sb, node, desc), node.__term, node.__actions, node.__menu]);
}

/** The row's age or "stalled 7m", which move on their own: only the text changes. */
function ageMark(node, className, text) {
  const mark = el("span", className, text(node.__row.child));
  node.__age = { mark, text };
  return mark;
}
function tickAge(node) {
  if (!node.__age) return;
  const { mark, text } = node.__age;
  const now = text(node.__row.child);
  if (mark.textContent !== now) mark.textContent = now;
}

/** `make()`'s node, kept while `key` is unchanged so its spinner never starts over. */
function keptMark(node, key, make) {
  if (node.__mark?.key !== key) node.__mark = { key, mark: make() };
  return node.__mark.mark;
}

function rowContent(sb, node, desc) {
  if (desc.conductor) return conductorRowContent(sb, node, desc);
  if (sb.mode === "project") return lineRowContent(sb, node, desc);
  if (sb.rows === "compact") return compactRowContent(sb, node, desc);

  const { computer, child } = desc;
  const kind = kindOf(child);
  const unread = isUnread(sb, computer, child, kind);
  const out = [];
  node.__age = null;
  if (kind === "needs" || kind === "working") out.push(el("span", "sb-bar " + kind));

  out.push(keptMark(node, `ring|${kind}|${child.target.source}`, () => {
    const ring = el("span", "sb-ring " + kind);
    ring.append(glyph(child.target.source), el("span", "sb-badge " + kind, BADGE[kind] || ""));
    return ring;
  }));

  const main = el("span", "sb-main");
  const top = el("span", "sb-line");
  top.append(el("span", "sb-project", folderName(child.cwd) || child.label || ""));
  const chip = el("span", "sb-computer", computer);
  chip.style.setProperty("--host-color", hostColor(computer));
  const stalled = stalledMinutes(child);
  const waiting = kind === "needs" ? waitBadge(el("span", "sb-age"), child.statusSince) : null;
  top.append(chip, waiting || (stalled !== null
    ? ageMark(node, "sb-stalled", (c) => stallLabel(stalledMinutes(c) ?? stalled))
    : ageMark(node, "sb-age", (c) => age(c.lastChangedAt))));
  if (unread) top.append(el("span", "sb-unread"));
  const snooze = snoozeMark(desc);
  if (snooze) top.append(snooze);
  const watching = watchMark(child);
  if (watching) top.append(watching);
  if (muted.has(keyOf(computer, child))) top.append(mutedMark("sb-muted"));
  const draft = draftMark(sb, computer, child);
  if (draft) top.append(draft);
  main.append(top);

  const bottom = el("span", "sb-line");
  bottom.append(el("span", unread ? "sb-title unread" : "sb-title", child.title || ""));
  const background = backgroundLabel(child);
  if (background) bottom.append(el("span", "sb-background", background));
  if (child.branch) bottom.append(el("span", "sb-branch", child.branch));
  if (desc.pr != null) bottom.append(el("span", "sb-pr", "#" + desc.pr));
  main.append(bottom);
  if (child.handedOffTo || child.handedOffFrom) {
    const handoffs = el("span", "sb-handoffs");
    renderHandoffRow(handoffs, computer, rowHandoff(sb, desc));
    main.append(handoffs);
    const subtitle = rowHandoff(sb, desc).subtitle;
    if (subtitle) main.append(el("span", "sb-reply", subtitle));
  }
  // A session waiting on you says what it asked: its last reply (Hook 0.3.45+), one line.
  if (kind === "needs" && !child.approvalPending && child.lastReply) {
    const reply = el("span", "sb-reply", child.lastReply);
    reply.title = child.lastReply;
    main.append(reply);
  }
  out.push(main);
  return out;
}

const CROWN = '<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M2 5.2l3 2.5L8 3l3 4.7 3-2.5-1.2 6.3H3.2z"/><rect x="3.2" y="12.4" width="9.6" height="1.5" rx=".6"/></svg>';

/** The conductor: a crown with its state, its name, and what it does or last said. */
function conductorRowContent(sb, node, desc) {
  const { computer, child } = desc;
  const kind = kindOf(child);
  const out = [];
  node.__age = null;
  if (kind === "needs" || kind === "working") out.push(el("span", "sb-bar " + kind));
  out.push(keptMark(node, `crown|${kind}`, () => {
    const ring = el("span", "sb-ring sb-crown " + kind);
    ring.innerHTML = CROWN;
    ring.setAttribute("role", "img");
    ring.setAttribute("aria-label", STATE_WORDS[kind] ?? kind);
    return ring;
  }));
  const two = el("span", "sb-two"), first = el("span", "sb-call");
  const chip = el("span", "sb-computer", computer);
  chip.style.setProperty("--host-color", hostColor(computer));
  const stalled = stalledMinutes(child);
  first.append(el("span", "sb-conductor-name", "Conductor"), chip);
  for (const mark of [watchMark(child), muted.has(keyOf(computer, child)) ? mutedMark("sb-muted") : null, snoozeMark(desc), draftMark(sb, computer, child)]) if (mark) first.append(mark);
  first.append(stalled !== null
    ? ageMark(node, "sb-stalled", (c) => stallLabel(stalledMinutes(c) ?? stalled))
    : ageMark(node, "sb-cage", (c) => age((kind === "needs" && c.statusSince) || c.lastChangedAt, "")));
  const words = desc.call === "needs" || desc.call === "error" ? callWords(desc)
    : (kind === "working" && (child.currentStep || child.activity || child.activityVerb || backgroundLabel(child))) || (child.lastReply ?? "").trim().split("\n")[0] || child.title || STATE_WORDS[kind];
  const why = el("span", `sb-why ${desc.call ?? ""}`, words);
  why.title = words;
  two.append(first, why);
  out.push(two);
  return out;
}

/** Why an agent asks for the person, in one line. */
function callWords({ call, computer, child }) {
  if (call === "error") return stopLine(child);
  if (call === "new") return "Done, not looked at";
  if (child.approvalPending) return approvals.approval(keyOf(computer, child))?.summary || "Wants your approval";
  const reply = (child.lastReply ?? "").trim();
  // The question is usually the last thing it says.
  return reply.match(/[^.!?\n]+\?(?=\s|$)/g)?.at(-1)?.trim() || reply.split("\n")[0] || "Waits for you";
}

// By project: a state dot, the title and the age; what is unusual gets its mark. With `desc.call` a second line says why.
function lineRowContent(sb, node, desc) {
  const { computer, child } = desc;
  const kind = kindOf(child);
  const unread = isUnread(sb, computer, child, kind);
  const out = [];
  node.__age = null;
  // Hidden bars keep keys.js's needs query working.
  if (kind === "needs" || kind === "working") out.push(el("span", "sb-bar " + kind));
  const state = desc.call === "new" ? "done" : kind; // an idle agent with a new result is finished too
  out.push(keptMark(node, `dot|${state}`, () => {
    const dot = el("span", "sb-state " + state);
    dot.setAttribute("role", "img");
    dot.setAttribute("aria-label", STATE_WORDS[state] ?? state);
    return dot;
  }));
  const head = [], title = el("span", "sb-title" + (unread ? " unread" : "") + (desc.call === "needs" ? " needs" : ""), child.title || folderName(child.cwd) || child.label || "");
  const beside = desc.folded ? projectOf(child) : child.branch;
  if (desc.call || !beside) head.push(title);
  else {
    // The branch stands beside the title when all of it fits, and not at all otherwise.
    const one = el("span", "sb-one");
    one.append(title, el("span", "sb-beside", beside));
    head.push(one);
  }
  if (child.handedOffTo || child.handedOffFrom) {
    const handoffs = el("span", "sb-handoffs");
    renderHandoffRow(handoffs, computer, rowHandoff(sb, desc));
    head.push(handoffs);
  }
  const stalled = stalledMinutes(child);
  const watching = watchMark(child);
  if (watching) head.push(watching);
  if (muted.has(keyOf(computer, child))) head.push(mutedMark("sb-muted"));
  const snooze = snoozeMark(desc);
  if (snooze) head.push(snooze);
  const draft = draftMark(sb, computer, child);
  if (draft) head.push(draft);
  head.push(stalled !== null
    ? ageMark(node, "sb-stalled", (c) => stallLabel(stalledMinutes(c) ?? stalled))
    : ageMark(node, "sb-cage", (c) => age((kind === "needs" && c.statusSince) || c.lastChangedAt, "")));
  if (!desc.call) return [...out, ...head];
  const two = el("span", "sb-two"), first = el("span", "sb-call"), second = el("span", "sb-call");
  const words = callWords(desc), why = el("span", `sb-why ${desc.call}`, words);
  why.title = words;
  first.append(...head);
  if (child.branch) second.append(el("span", "sb-call-branch", child.branch));
  second.append(why);
  two.append(first, second);
  return [...out, two];
}

// One-line Codex-style row: host dot, title, then the status mark or age.
function compactRowContent(sb, node, desc) {
  const { computer, child } = desc;
  const kind = kindOf(child);
  const unread = isUnread(sb, computer, child, kind);
  const out = [];
  node.__age = null;
  // Hidden bars keep keys.js's needs/working queries working in compact mode.
  if (kind === "needs" || kind === "working") out.push(el("span", "sb-bar " + kind));

  const dot = el("span", "sb-cdot");
  dot.style.setProperty("--host-color", hostColor(computer));
  const title = el("span", unread ? "sb-title unread" : "sb-title", child.title || "");
  const subtitle = rowHandoff(sb, desc).subtitle;
  if (subtitle) {
    const main = el("span", "sb-main");
    main.append(title, el("span", "sb-reply", subtitle));
    out.push(dot, main);
  } else out.push(dot, title);
  if (child.handedOffTo || child.handedOffFrom) {
    const handoffs = el("span", "sb-handoffs");
    renderHandoffRow(handoffs, computer, rowHandoff(sb, desc));
    out.push(handoffs);
  }
  if (kind === "needs") { const wait = waitBadge(el("span", "sb-cage"), child.statusSince); if (wait) out.push(wait); }
  if (kind === "working") out.push(keptMark(node, "spin", () => el("span", "sb-cspin")));
  else if (["needs", "error", "unknown"].includes(kind)) out.push(el("span", "sb-cmark " + kind, BADGE[kind]));
  else out.push(ageMark(node, "sb-cage", (c) => age(c.lastChangedAt, "")));
  if (unread) out.push(el("span", "sb-unread"));
  const snooze = snoozeMark(desc);
  if (snooze) out.push(snooze);
  const watching = watchMark(child);
  if (watching) out.push(watching);
  if (muted.has(keyOf(computer, child))) out.push(mutedMark("sb-muted"));
  const draft = draftMark(sb, computer, child);
  if (draft) out.push(draft);
  return out;
}

/** Hidden terminal trigger: keys.js's 't' clicks `.sb-term`. */
function rowTerminal(sb, node) {
  const term = el("span", "sb-term");
  term.setAttribute("role", "button");
  term.tabIndex = 0;
  const openTerm = (event) => { event.stopPropagation(); sb.handlers.onOpenTerminal?.(node.__row.computer, node.__row.child.target.server); };
  term.addEventListener("click", openTerm);
  term.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openTerm(event); } });
  return term;
}

function rowActions(node) {
  const actions = el("span", "sb-actions");
  const more = el("button", "sb-act sb-more", "\u22EF");
  more.type = "button";
  more.title = "Session actions";
  more.setAttribute("aria-label", "Session actions");
  more.addEventListener("click", (event) => { event.stopPropagation(); showMenu(node); });
  actions.append(more);
  return actions;
}

/** Approve and Deny in front of the row's actions while its approval is pending, one pair per approval. */
function syncActions(sb, node) {
  const { computer, child } = node.__row;
  const approval = kindOf(child) === "needs" && child.approvalPending === true ? approvals.approval(keyOf(computer, child)) : null;
  const id = approval?.actionId ?? "";
  if ((node.__actionId ?? "") === id) return;
  node.__actionId = id;
  for (const old of node.__actions.querySelectorAll(".approve, .deny")) old.remove();
  if (!id) return;
  const buttons = [["approve", "Approve"], ["deny", "Deny"]].map(([decision, text]) => {
    const button = el("button", `sb-act ${decision}`, text);
    button.type = "button";
    button.title = `${text}: ${approval.summary}`; // the row itself does not say what is asked
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      for (const b of buttons) b.disabled = true;
      // Refused when another approval replaced the one these buttons were drawn for.
      const row = node.__row;
      if (!await approvals.answerKey(keyOf(row.computer, row.child), decision, undefined, id)) for (const b of buttons) b.disabled = false;
    });
    return button;
  });
  node.__actions.prepend(...buttons);
}

function rowMenu(sb, node) {
  const menu = el("div", "sb-menu");
  const item = (run) => {
    const button = el("button");
    button.type = "button";
    button.addEventListener("click", (event) => { event.stopPropagation(); run(node.__row); });
    return button;
  };
  const openTerminal = item((row) => { hideMenus(); sb.handlers.onOpenTerminal?.(row.computer, row.child.target.server); });
  openTerminal.textContent = "Open terminal";
  let expected;
  const input = el("input", "sb-rename");
  input.type = "text";
  input.placeholder = "Session name";
  input.hidden = true;
  input.setAttribute("aria-label", "Session name");
  input.addEventListener("click", (event) => event.stopPropagation());
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") {
      input.hidden = true;
      if (!sameBinding(expected, sessionBinding(node.__row.child))) {
        hideMenus();
        toast("That session has changed. Rename cancelled.", { tone: "danger" });
        return;
      }
      submitRename(node.__row, input.value);
    } else if (event.key === "Escape") { input.hidden = true; input.blur(); }
  });
  const rename = item((row) => {
    expected = sessionBinding(row.child);
    input.hidden = false;
    input.value = row.child.title || "";
    input.focus();
    input.select();
  });
  rename.textContent = "Rename";
  const pin = item((row) => {
    hideMenus();
    void togglePin(sb, row).then(() => requestRender(sb), () => toast("Could not update pin", { tone: "danger" }));
  });
  // A Claude chat switches account (other agents and computers are behind it,
  // in the sheet); any other chat continues in another harness (Hook sessionMove).
  const move = item((row) => {
    hideMenus();
    void (isClaude(row.child) ? openSwitchAccountSheet : openMoveSheet)({ computer: row.computer, child: row.child });
  });
  const mark = item(({ computer, child: { completion, seenCompletion, target } }) => {
    hideMenus();
    const unread = completion.id === seenCompletion;
    void hookPost(computer, "/v1/sessions/seen", {
      server: target.server, pane: target.pane, completion: completion.id, ...(unread ? { unread: true } : {}),
    }).catch(() => toast("Could not update reply status", { tone: "danger" }));
  });
  const end = item((row) => { hideMenus(); void endAgent(row.computer, row.child); });
  end.textContent = "End agent\u2026";
  menu.append(openTerminal, pin, rename, move, input, end);
  Object.assign(menu, { __pin: pin, __move: move, __mark: mark, __input: input });
  return menu;
}

const isClaude = (child) => (child.target?.source ?? child.agent) === "claude";

/** The menu's wording for the row as it is now; the menu itself, open or not, stays. */
function syncMenu(sb, node) {
  const menu = node.__menu;
  const { computer, child } = node.__row;
  const { completion, seenCompletion, target } = child;
  const pin = isPinned(sb, computer, child) ? "Unpin" : "Pin";
  const move = isClaude(child) ? "Switch account…" : "Continue in…";
  const mark = completion?.id && target?.server && target?.pane ? (completion.id === seenCompletion ? "Mark unread" : "Mark seen") : "";
  const sig = [pin, move, mark].join("|");
  if (menu.__sig === sig) return;
  menu.__sig = sig;
  menu.__pin.textContent = pin;
  menu.__move.textContent = move;
  menu.__mark.textContent = mark;
  if (mark) { if (!menu.__mark.isConnected || menu.__mark.parentNode !== menu) menu.insertBefore(menu.__mark, menu.__input); }
  else menu.__mark.remove();
}

function toggleFold(sb, name) {
  if (sb.unfolded.has(name)) sb.unfolded.delete(name); else sb.unfolded.add(name);
  requestRender(sb);
}

function hideMenus() { for (const menu of document.querySelectorAll(".sb-menu.on")) menu.classList.remove("on"); }
function showMenu(node) {
  const menu = node.querySelector(".sb-menu");
  const wasOpen = Boolean(menu?.classList.contains("on"));
  hideMenus();
  if (!menu || wasOpen) return;
  menu.__input.hidden = true; // a rename left open last time
  menu.classList.add("on");
}
document.addEventListener("click", () => hideMenus());

async function submitRename(desc, title) {
  hideMenus();
  const value = String(title || "").trim();
  if (!value) return;
  const target = desc.child.target || {};
  try {
    // The Hook reads workspaceId/tabId/paneId/label (session-rename.ts).
    await hookPost(desc.computer, "/v1/sessions/rename", {
      workspaceId: target.workspace, tabId: target.tab, paneId: target.pane, label: value,
    });
  } catch { /* reported by the next overview frame */ }
}

// ---------------------------------------------------------------- live bits
function syncPulls(sb, merged) {
  // Only the detailed rows show a pull request's number.
  if (sb.mode === "project" || sb.rows === "compact") return;
  let rows, shown;
  for (const co of merged?.computers || []) {
    if (co.state !== "online" || sb.prInflight.has(co.computer)) continue;
    const cached = sb.prCache.get(co.computer);
    if (cached && Date.now() - cached.at < PULL_TTL_MS) continue;
    // The first read runs ahead of the first visit; after that only while the rows are on screen (Agents reads again when opened).
    if (cached && !(shown ??= document.visibilityState !== "hidden" && isShown(sb.el))) continue;
    rows ??= sessions(merged, { includeOffline: true });
    const row = rows.find((r) => r.computer === co.computer);
    if (!row) continue;
    sb.prInflight.add(co.computer);
    background(co.computer, () => hookPost(co.computer, "/v1/git/pulls", { target: row.child.target }))
      .then((res) => { sb.prCache.set(co.computer, { at: Date.now(), pulls: res && Array.isArray(res.pulls) ? res.pulls : [] }); requestRender(sb); })
      .catch(() => { sb.prCache.set(co.computer, { at: Date.now(), pulls: cached?.pulls ?? [] }); }) // keep the numbers it knew
      .finally(() => sb.prInflight.delete(co.computer));
  }
}

// ---------------------------------------------------------------- filter
function clearFilter(sb, focus) {
  sb.filter = "";
  const input = sb.el.querySelector(":scope > .sb-filter .sb-filter-input");
  if (input) { input.value = ""; if (focus) input.focus(); }
  sb.el.querySelector(":scope > .sb-filter")?.classList.remove("has-text");
  requestRender(sb);
}

const FILTER_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5h16l-6.2 7.2v5.3l-3.6 1.8v-7.1z"/></svg>';

/**
 * The icon strip hides the filter box, so it gets a button that does what the
 * shortcut does (keys.js listens for `phren:focus-filter`: expand the strip, focus the box).
 * A dot on it says a filter is still narrowing the rows.
 */
function stripFilterButton(sb) {
  const button = el("button", "sb-strip-filter");
  button.type = "button";
  const label = filterButtonLabel();
  button.title = label;
  button.setAttribute("aria-label", label);
  button.innerHTML = FILTER_ICON;
  button.append(el("span", "sb-strip-dot"));
  button.addEventListener("click", () => button.dispatchEvent(new CustomEvent("phren:focus-filter", { bubbles: true })));
  return button;
}

function syncStripFilter(sb) {
  const button = sb.el.querySelector(":scope > .sb-strip-filter");
  if (!button) return;
  const active = filterWords(sb.filter).length > 0;
  if (button.getAttribute("aria-pressed") === String(active)) return;
  button.classList.toggle("active", active);
  button.setAttribute("aria-pressed", String(active));
}

function filterBox(sb) {
  const box = el("div", "sb-filter");
  const input = el("input", "sb-filter-input");
  input.type = "text";
  input.placeholder = "Filter sessions";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", "Filter sessions");
  const clear = el("button", "sb-filter-clear", "\u00D7");
  clear.type = "button";
  clear.title = "Clear filter";
  clear.setAttribute("aria-label", "Clear filter");
  input.addEventListener("input", () => {
    sb.filter = input.value;
    box.classList.toggle("has-text", input.value !== "");
    requestRender(sb);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (input.value) clearFilter(sb, true); else input.blur();
  });
  clear.addEventListener("click", () => clearFilter(sb, true));
  box.append(input, clear);
  return box;
}

// ---------------------------------------------------------------- public
export function renderSidebar(element, merged, handlers = {}) {
  const sb = stateOf(element);
  sb.merged = merged;
  sb.handlers = handlers;
  sb.rows = readRows();
  sb.pinned = readPinned();
  sb.seen = readSeen();
  sb.drafted = draftedRows(merged);
  if (!element.classList.contains("sb-root")) element.classList.add("sb-root");
  element.classList.toggle("rows-compact", sb.rows === "compact");
  element.classList.toggle("by-project", sb.mode === "project");
  if (!sb.rowsListener) {
    sb.rowsListener = () => { sb.rows = readRows(); requestRender(sb); };
    document.addEventListener("phren:sidebar-rows", sb.rowsListener);
  }

  if (!sb.approvalsListener) sb.approvalsListener = approvals.subscribe(() => requestRender(sb));
  if (!sb.checkedListener) sb.checkedListener = checked.subscribe(() => requestRender(sb));
  if (!sb.draftsListener) sb.draftsListener = drafts.subscribe(() => { sb.drafted = draftedRows(sb.merged); requestRender(sb); });

  if (!element.querySelector(":scope > .sb-filter")) element.append(filterBox(sb));
  if (!element.querySelector(":scope > .sb-strip-filter")) element.append(stripFilterButton(sb));
  syncStripFilter(sb);

  let mode = element.querySelector(":scope > .sb-mode");
  if (!mode) {
    mode = el("div", "sb-mode");
    for (const [id, label] of MODES) {
      const b = el("button", null, label);
      b.type = "button";
      b.dataset.group = id;
      b.addEventListener("click", () => { sb.mode = id; writeMode(id); element.classList.toggle("by-project", id === "project"); requestRender(sb); });
      mode.append(b);
    }
    element.append(mode);
  }
  for (const b of mode.children) b.classList.toggle("on", b.dataset.group === sb.mode);

  let scroller = element.querySelector(":scope > .sb-scroll");
  if (!scroller) { scroller = el("div", "sb-scroll"); element.append(scroller); }

  sb.needKeys = new Set(needsYou(merged).map((row) => row.key));
  // What changes in the chat on screen is looked at as it happens.
  const active = element.dataset.active;
  if (active && document.visibilityState === "visible") {
    const open = sessions(merged, { includeOffline: true }).find((row) => row.key === active);
    if (open) markSeen(sb, open.computer, open.child);
  }
  const model = buildModel(sb);
  const previousScroll = scroller.scrollTop;
  if (reconcile(sb, scroller, model)) scroller.scrollTop = previousScroll;

  syncPulls(sb, merged);
}

