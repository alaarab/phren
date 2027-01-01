import { dispatches } from "../shell/resources.js";
import { el } from "../dom.js";
import { HARNESS_LABELS } from "../harness.js";
// Conductor: the running conductor and its dispatches, the owner inbox,
// standing grants, linked computer sets and the release authority policy.
// This is the phone's Conductor screens, drawn with the desktop shell's CSS.
// Everything reads through each computer's Hook (the daemon's /hosts proxy).
import { hookGet, hookPost } from "../api.js";
import { stateChip } from "../shell/returns.js";
import { sessions, store } from "../shell/store.js";
import { shownPlace } from "../shell/place.js";
import { markPanel, markTab, tabKeys, tabsId } from "../shell/tablist.js";
import { sectionHandle, showSection } from "../shell/sections.js";
import { readAhead } from "../shell/read-ahead.js";
import { createPaint, createPoll, createReads, patchChildren, setText } from "./refresh.js";

const CSS_ID = "conductor-css";
const POLL_MS = 15_000;
const HARNESSES = ["codex", "claude", "opencode"].map((source) => [source, HARNESS_LABELS[source]]);
const TABS = [["dispatches", "Jobs"], ["inbox", "Inbox"], ["sets", "Works across"]];
// What it may do stands in Settings, Release rights: each as a part of its own.
const PARTS = [...TABS, ["authority", "Release actions"], ["grants", "The conductor may"]];

/** Add this section's stylesheet once (index.html does not load it). */
function ensureCss() {
  if (document.getElementById(CSS_ID)) return;
  const link = document.createElement("link");
  link.id = CSS_ID;
  link.rel = "stylesheet";
  link.href = "./sections/conductor.css";
  document.head.append(link);
}

/** A short age: "now", "5m", "3h", "2d". */
function age(iso) {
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

function harnessLabel(kind) {
  return (HARNESSES.find(([id]) => id === kind) ?? [kind, kind])[1];
}

/** The scope title a grant shows: "Everywhere" or the project name. */
function scopeTitle(scope) {
  return String(scope ?? "").startsWith("project:") ? String(scope).slice("project:".length) : "Everywhere";
}


// Release rights are one computer's own rules. Settings keeps to the one picked there, or the one the
// Conductor page was on when it led there, whatever the Conductor page shows later.
const rights = { computer: null, followers: new Set() };
export function chooseRights(computer) {
  rights.computer = computer || null;
  for (const follow of rights.followers) follow();
}

/** The Conductor page; with `only`, one of PARTS by itself inside another page, which hears of a change of computer. */
export function mountConductor(root, { only = null, onComputer } = {}) {
  ensureCss();
  root.innerHTML = `
    <div class="conductor">
      <header class="conductor-head">
        <div class="conductor-headtop">
          <h1 class="conductor-title">Conductor</h1>
          <span class="conductor-sub" data-sub></span>
          <span class="conductor-spacer"></span>
          <button class="conductor-btn ghost" data-refresh>Refresh</button>
        </div>
        <div class="conductor-card" data-card></div>
      </header>
      <nav class="conductor-tabs" role="tablist" data-tabs></nav>
      <div class="conductor-error" data-error hidden></div>
      <div class="conductor-panels" data-panels>
        <section class="conductor-panel" data-panel="dispatches"></section>
        <section class="conductor-panel" data-panel="inbox" hidden></section>
        <section class="conductor-panel" data-panel="grants" hidden></section>
        <section class="conductor-panel" data-panel="sets" hidden></section>
        <section class="conductor-panel" data-panel="authority" hidden></section>
      </div>
    </div>`;

  const subEl = root.querySelector("[data-sub]");
  const cardEl = root.querySelector("[data-card]");
  const tabsEl = root.querySelector("[data-tabs]");
  const errorEl = root.querySelector("[data-error]");
  root.querySelector(".conductor").classList.toggle("part", Boolean(only));
  const ids = tabsId();
  if (!only) tabKeys(tabsEl);
  const panels = new Map(PARTS.map(([id]) => [id, root.querySelector(`[data-panel="${id}"]`)]));
  if (!only) for (const [id] of TABS) markPanel(panels.get(id), { ids, id });

  let grantFormOpen = false;
  const state = {
    tab: "dispatches",
    pick: null,             // the computer the non-dispatch tabs read, when no conductor runs
    conductor: null,        // { computer, child } from the overview, when one runs
    hookConductors: new Map(), // computer -> { server, target } | null, from GET /v1/conductor
    receipts: new Map(),    // computer -> [{ receipt, computer }]
    inbox: null,            // { items, unreachable }
    grants: null,           // [grant]
    sets: null,             // { sets, unlinked, peerError }
    canLink: false,         // the sets' Hook takes POST /v1/sets/link
    linking: new Map(),     // initiating computer -> member being linked
    linkNotes: new Map(),   // member -> what the last link left undone
    authority: null,        // { source, projects, confirmations }
    error: "",              // what the last action said; the next poll clears it
    loadErrors: new Map(),  // tab id -> why its last read failed, until one succeeds
    visible: false,
    allJobs: false,         // the older finished jobs are shown too
    harness: "",            // the harness picked for Start
    loadedFor: null,        // the computer the non-dispatch tabs were read from
    loaded: {}, // tab id -> true once its data has arrived
  };

  // ---- shared lookups -------------------------------------------------

  const onlineComputers = () => (store.merged?.computers ?? []).filter((c) => c.state === "online");

  /** The active computer: the conductor's, the owner's pick, or the first online. Rights stay with the computer chosen for them. */
  function activeComputer() {
    if (only && rights.computer) return rights.computer;
    if (state.conductor) return state.conductor.computer;
    if (state.pick && onlineComputers().some((c) => c.computer === state.pick)) return state.pick;
    return onlineComputers()[0]?.computer ?? null;
  }

  // The tabs but Jobs show one computer's own lists: an action goes to the one its row was drawn for.
  const shown = shownPlace(() => ({ computer: activeComputer() }));
  const draw = (panel, nodes) => { const { key } = shown.hold(); return patchChildren(panel, nodes.map((one) => ({ ...one, data: [key, one.data] }))); };
  /** What an action said; for a computer no longer shown it is dropped. */
  const fail = (at, text) => { if (at.here()) setError(text); };

  function setError(text) {
    state.error = text ?? "";
    renderError();
  }

  function renderError() {
    const text = state.error || state.loadErrors.get(state.tab) || "";
    errorEl.hidden = !text;
    setText(errorEl, text);
  }

  // ---- header card ----------------------------------------------------

  function conductorCard({ load = true } = {}) {
    state.conductor = sessions().find((row) => row.child.role === "conductor") ?? null;
    // The other tabs belong to one computer: what they hold is no answer for another.
    const active = activeComputer();
    if (active !== state.loadedFor) {
      state.loadedFor = active;
      for (const tab of ["inbox", "grants", "sets", "authority"]) { state.loaded[tab] = false; state.loadErrors.delete(tab); state[tab] = null; }
      grantFormOpen = false;
      state.linkNotes.clear();
      renderActiveTab();
      renderTabs();
      if (load && state.visible && state.tab !== "dispatches") void loadActiveTab();
      onComputer?.();
    }
    if (only) return;
    if (state.conductor) renderRunning();
    else renderNone();
    updateSub();
  }

  function renderRunning() {
    const { computer, child } = state.conductor;
    const card = el("div", "conductor-run");
    const actions = el("div", "conductor-run-actions");
    actions.append(button("Open", "conductor-btn", () => openConductor(state.conductor?.computer ?? computer, state.conductor?.child ?? child)), stopButton(computer));
    // The meta line follows the agent; the buttons (and an open Stop confirm) stay.
    const live = patchChildren(cardEl, [{ key: `run:${computer}:${child.id}`, node: card }]).values().next().value;
    const main = el("div", "conductor-run-main");
    main.append(el("div", "conductor-run-title", "Conductor"));
    const meta = el("div", "conductor-run-meta");
    const named = child.title || child.label;
    if (named && named !== "Conductor") meta.append(el("span", "conductor-session", named));
    meta.append(el("span", "conductor-host", computer));
    const word = child.agentStatus === "working" ? "working"
      : child.agentStatus === "blocked" || child.approvalPending ? "waiting" : child.agentStatus || "idle";
    meta.append(el("span", `conductor-state ${word}`, word));
    main.append(meta);
    patchChildren(live, [
      { key: "dot", node: el("span", "conductor-dot working") }, { key: "main", node: main }, { key: "actions", node: actions },
    ]);
  }

  /** A Stop button that asks inline before stopping the conductor. */
  function stopButton(computer) {
    const wrap = el("span", "conductor-confirm");
    const stop = button("Stop", "conductor-btn danger", () => {
      wrap.replaceChildren(el("span", "conductor-ask", "Stop?"), button("Stop", "conductor-btn danger", () => { void stopConductor(computer); }),
        button("Cancel", "conductor-btn ghost", () => wrap.replaceChildren(stop)));
    });
    wrap.append(stop);
    return wrap;
  }

  function renderNone() {
    const card = patchChildren(cardEl, [{ key: "none", node: el("div", "conductor-none") }]).get("none");
    const parts = [{ key: "title", node: el("div", "conductor-none-title", "No conductor is running") }];
    const online = onlineComputers();
    if (!online.length) {
      patchChildren(card, [...parts, { key: "note", node: el("div", "conductor-none-note", "No computer is online.") }]);
      return;
    }
    parts.push({ key: "field", node: startField(online.map((c) => c.computer)) });
    // Promoting an agent already running in a pane needs no launch.
    const agents = sessions().filter((row) => !row.child.role && row.child.target);
    if (agents.length) {
      parts.push({ key: "label", node: el("div", "conductor-none-label", "Or give the role to a running agent") },
        { key: "list", node: el("div", "conductor-promote") });
    }
    const list = patchChildren(card, parts).get("list");
    if (list) patchChildren(list, agents.slice(0, 24).map((row) => {
      const item = el("button", "conductor-promote-row");
      item.append(el("span", "conductor-promote-title", row.child.title || row.child.label || row.child.id));
      item.append(el("span", "conductor-promote-host", row.computer));
      item.addEventListener("click", () => { void makeConductor(row.computer, row.child, item); });
      return { key: row.key, node: item, data: row.child.target };
    }));
  }

  /** Where and with what to start a conductor; it stays as picked until the online computers change. */
  function startField(names) {
    const field = el("div", "conductor-field");
    field.append(el("span", "conductor-field-label", "On"));
    const select = el("select", "conductor-select");
    for (const name of names) {
      const option = el("option", null, name);
      option.value = name;
      select.append(option);
    }
    select.value = names.includes(state.pick) ? state.pick : names[0];
    select.addEventListener("change", () => { state.pick = select.value; conductorCard(); });
    const harness = el("select", "conductor-select");
    for (const [id, label] of HARNESSES) {
      const option = el("option", null, label);
      option.value = id;
      harness.append(option);
    }
    if (state.harness) harness.value = state.harness;
    harness.addEventListener("change", () => { state.harness = harness.value; });
    const start = button("Start", "conductor-btn accent", () => { void startConductor(select.value, harness.value, start, note); });
    const note = el("span", "conductor-field-note");
    field.append(select, harness, start, note);
    return field;
  }

  function button(label, cls, onClick) {
    const node = el("button", cls, label);
    node.addEventListener("click", onClick);
    return node;
  }

  function openConductor(computer, child) {
    showSection("agents");
    sectionHandle("agents")?.openSession(computer, child);
  }

  // ---- actions --------------------------------------------------------

  async function startConductor(computer, harness, btn, note) {
    if (!computer) return;
    btn.disabled = true;
    note.textContent = `Starting on ${computer}\u2026`;
    try {
      await hookPost(computer, "/v1/workspaces/launch", { role: "conductor", kind: harness, label: "Conductor" });
      note.textContent = `Conductor starting on ${computer}.`;
      void poll();
    } catch (err) {
      note.textContent = err?.status === 409 ? "A conductor is already running." : `Could not start: ${err?.message || err}`;
    } finally {
      btn.disabled = false;
    }
  }

  async function stopConductor(computer) {
    const row = state.conductor;
    const body = row?.child?.target?.pane ? { paneId: row.child.target.pane } : {};
    try {
      await hookPost(computer, "/v1/conductor/stop", body);
      void poll();
    } catch (err) {
      setError(`Could not stop the conductor: ${err?.message || err}`);
    }
  }

  async function makeConductor(computer, child, item) {
    const target = child.target ?? {};
    item.disabled = true;
    try {
      await hookPost(computer, "/v1/conductor/make", {
        ...(target.workspace ? { workspaceId: target.workspace } : {}),
        ...(target.tab ? { tabId: target.tab } : {}),
        paneId: target.pane,
      });
      void poll();
    } catch (err) {
      setError(`Could not make a conductor: ${err?.message || err}`);
    } finally {
      item.disabled = false;
    }
  }

  // ---- tabs -----------------------------------------------------------

  function tabCount(id) {
    if (id === "dispatches") return dispatchRows().filter(isCurrent).length;
    if (id === "inbox") return state.inbox?.items?.length ?? 0;
    if (id === "sets") return state.sets?.sets?.length ?? 0;
    return 0;
  }

  function renderTabs() {
    if (only) return;
    patchChildren(tabsEl, [...TABS.map(([id, label]) => {
      const tab = el("button", `conductor-tab${state.tab === id ? " selected" : ""}`);
      markTab(tab, { ids, id, on: state.tab === id });
      tab.append(document.createTextNode(label));
      const count = tabCount(id);
      if (count) tab.append(el("span", "conductor-tab-count", String(count)));
      tab.addEventListener("click", () => { selectTab(id); void loadActiveTab(); });
      return { key: id, node: tab };
    }), { key: "rights", node: button("What it may do", "conductor-tab", () => { chooseRights(activeComputer()); showSection("settings")?.open?.("rights"); }) }]);
  }

  function selectTab(id) {
    state.tab = id;
    for (const [panelId, panel] of panels) panel.hidden = panelId !== id;
    renderTabs();
    renderActiveTab();
    renderError();
  }

  const renderActiveTab = () => ({ dispatches: renderDispatches, inbox: renderInbox, grants: renderGrants, sets: renderSets, authority: renderAuthority })[state.tab]();
  /** Nothing is known because the read failed: the error line says so, and no list claims to be empty. */
  const unread = (tab, rows) => state.loadErrors.has(tab) && !rows?.length;
  const oneNote = (panel, text) => { patchChildren(panel, [{ key: "note", node: el("div", "conductor-empty", text) }]); };

  // ---- dispatch rows --------------------------------------------------

  function rowStamp(r) {
    const at = r?.returned?.at ?? r?.at ?? r?.updatedAt ?? r?.createdAt ?? "";
    const value = Date.parse(at);
    return Number.isFinite(value) ? value : 0;
  }

  function rowState(r) {
    if (r?.returned?.state) return r.returned.state;
    if (r?.worker?.state) return r.worker.state;
    return r?.state ?? "unknown";
  }

  function rowExcerpt(r) {
    return String(r?.returned?.reply ?? r?.returned?.question ?? r?.returned?.error
      ?? r?.reply ?? r?.question ?? r?.error ?? "").split("\n").find((line) => line.trim())?.trim() ?? "";
  }

  /** Receipts from every computer, each showing its latest return, newest first.
   * `/v1/dispatch/returns` is not read: it marks returns read, which would take
   * them from the conductor's own `dispatch_returns`. Receipts carry `returned`. */
  function dispatchRows() {
    const rows = [];
    const seen = new Set();
    for (const list of state.receipts.values()) {
      for (const entry of list) {
        const id = entry.receipt?.id;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        rows.push(entry);
      }
    }
    rows.sort((a, b) => rowStamp(b.receipt) - rowStamp(a.receipt));
    return rows;
  }

  /** The overview child whose target matches a receipt's, so a row opens its chat. */
  function overviewChild(target) {
    if (!target) return null;
    for (const row of sessions()) {
      const t = row.child.target;
      if (t && t.server === target.server && t.workspace === target.workspace && t.tab === target.tab
        && t.pane === target.pane && t.session === target.session) return row;
    }
    return null;
  }

  function dispatchRow(entry) {
    const r = entry.receipt;
    const chip = stateChip(rowState(r));
    const row = el("div", "conductor-row");
    const main = el("div", "conductor-row-main");
    main.append(el("div", "conductor-row-title", r.label || r.project || r.id || "Worker"));
    const meta = el("div", "conductor-row-meta");
    meta.append(el("span", `conductor-chip ${chip.cls}`, chip.label));
    if (r.project) meta.append(el("span", "conductor-project", r.project));
    if (r.harness) meta.append(el("span", "conductor-harness", harnessLabel(r.harness)));
    meta.append(el("span", "conductor-host", entry.computer || r.computer || ""));
    const stamp = age(r.returned?.at ?? r.at ?? r.updatedAt ?? r.createdAt);
    if (stamp) meta.append(el("span", "conductor-age", stamp));
    main.append(meta);
    const excerpt = rowExcerpt(r);
    if (excerpt) main.append(el("div", "conductor-row-sub", excerpt.slice(0, 220)));
    row.append(main);
    const match = overviewChild(r.target);
    if (match) {
      row.classList.add("clickable");
      row.addEventListener("click", () => openLive(match));
    }
    return row;
  }

  /** Open a row's session as it is now: the row may have been drawn some polls ago. */
  function openLive(match) {
    const now = store.find(match.computer, match.child.id) ?? match;
    openConductor(now.computer, now.child);
  }

  /** Still out or waiting for an answer, or back within a day, as on Home; the others stand behind "Show all". */
  function isCurrent({ receipt }) {
    return !["done", "failed", "gone", "closed", "idle"].includes(rowState(receipt)) || Date.now() - rowStamp(receipt) < 86_400_000;
  }

  function renderDispatches() {
    const panel = panels.get("dispatches");
    const rows = dispatchRows();
    // Empty is only an answer once every online computer has given one.
    const waiting = !store.merged || onlineComputers().some((c) => !state.receipts.has(c.computer));
    if (!rows.length) { oneNote(panel, waiting ? "Loading dispatches\u2026" : "No dispatches yet."); return; }
    const shown = state.allJobs ? rows : rows.filter(isCurrent);
    const nodes = shown.map((entry) => ({ key: entry.receipt.id, node: dispatchRow(entry), data: entry.receipt.target }));
    if (!shown.length) nodes.push({ key: "none", node: el("div", "conductor-empty", "No open jobs, and none came back in the last day.") });
    const label = state.allJobs ? "Show only open and recent jobs" : `Show all ${rows.length}`;
    if (state.allJobs || shown.length < rows.length) nodes.push({ key: "all", node: button(label, "conductor-btn ghost conductor-all", () => { state.allJobs = !state.allJobs; renderDispatches(); }), data: state.allJobs });
    patchChildren(panel, nodes);
  }

  // ---- inbox ----------------------------------------------------------

  function inboxRow(item) {
    // "local" is the computer this inbox was read from.
    const at = shown.hold();
    const host = !item.inboxComputer || item.inboxComputer === "local" ? at.computer : item.inboxComputer;
    const row = el("div", "conductor-row");
    const main = el("div", "conductor-row-main");
    main.append(el("div", "conductor-row-title", item.title));
    const meta = el("div", "conductor-row-meta");
    const kind = item.kind === "blocked" ? { label: "blocked", cls: "needs" }
      : item.kind === "needs-you" ? { label: "needs you", cls: "needs" } : { label: "manual", cls: "" };
    meta.append(el("span", `conductor-chip ${kind.cls}`, kind.label));
    if (item.project) meta.append(el("span", "conductor-project", item.project));
    const where = item.computer || item.inboxComputer;
    if (where) meta.append(el("span", "conductor-host", where));
    if (item.live === false) meta.append(el("span", "conductor-chip gone", "no longer live"));
    meta.append(el("span", "conductor-age", age(item.updatedAt || item.createdAt)));
    main.append(meta);
    row.append(main);
    const actions = el("div", "conductor-row-actions");
    const match = overviewChild(item.target);
    if (match) actions.append(button("Open", "conductor-btn ghost", () => openLive(match)));
    if (item.actionId && item.source?.startsWith("schedule-approval:")) {
      actions.append(button("Approve", "conductor-btn accent", () => { void approveSchedule(at, host, item); }));
    } else if (item.actionId && item.dispatch) {
      actions.append(button("Approve", "conductor-btn accent", () => { void answerInbox(at, host, item, "approve"); }));
      actions.append(button("Deny", "conductor-btn danger", () => { void answerInbox(at, host, item, "deny"); }));
    }
    actions.append(button("Resolve", "conductor-btn ghost", () => { void resolveInbox(at, host, item); }));
    row.append(actions);
    return row;
  }

  function renderInbox() {
    const panel = panels.get("inbox");
    if (!state.loaded.inbox) { oneNote(panel, "Loading inbox\u2026"); return; }
    const items = state.inbox?.items ?? [];
    if (unread("inbox", items)) { draw(panel, []); return; }
    const nodes = [];
    if (!items.length) nodes.push({ key: "empty", node: el("div", "conductor-empty", "The owner inbox is empty.") });
    // The buttons post the item's own ids, so any change in it redraws the row.
    else nodes.push(...items.map((item) => ({ key: `item:${item.inboxComputer ?? ""}:${item.id}`, node: inboxRow(item), data: item })));
    for (const bad of state.inbox?.unreachable ?? []) {
      nodes.push({ key: `bad:${bad.computer}`, node: el("div", "conductor-note", `${bad.computer}: ${bad.error ?? "unreachable"}`) });
    }
    draw(panel, nodes);
  }

  // ---- grants ---------------------------------------------------------

  function grantRow(grant, index, at) {
    const row = el("div", "conductor-card-row");
    const main = el("div", "conductor-row-main");
    main.append(el("div", "conductor-row-title", scopeTitle(grant.scope)));
    const meta = el("div", "conductor-row-meta");
    for (const action of grant.actions ?? []) meta.append(el("span", "conductor-chip action", action === "hand_off" ? "Hand off" : "Dispatch"));
    meta.append(el("span", "conductor-chip host", grant.computers ? grant.computers.join(", ") : "Any computer"));
    main.append(meta);
    main.append(el("div", "conductor-row-sub", grant.until ? `Until ${new Date(grant.until).toLocaleString()}` : "Until revoked"));
    row.append(main);
    const actions = el("div", "conductor-row-actions");
    const wrap = el("span", "conductor-confirm");
    const revoke = button("Revoke", "conductor-btn danger", () => {
      wrap.replaceChildren(el("span", "conductor-ask", "Revoke?"),
        button("Revoke", "conductor-btn danger", () => { void revokeGrant(at, index, grant); }),
        button("Keep", "conductor-btn ghost", () => wrap.replaceChildren(revoke)));
    });
    wrap.append(revoke);
    actions.append(wrap);
    row.append(actions);
    return row;
  }

  function grantForm(at) {
    const form = el("div", "conductor-form");
    const scopeKind = el("select", "conductor-select");
    for (const [id, label] of [["global", "Everywhere"], ["project", "One project"]]) {
      const option = el("option", null, label);
      option.value = id;
      scopeKind.append(option);
    }
    const slug = el("input", "conductor-input");
    slug.placeholder = "project slug";
    slug.hidden = true;
    scopeKind.addEventListener("change", () => { slug.hidden = scopeKind.value !== "project"; });
    const dispatch = checkbox("Dispatch", true);
    const handOff = checkbox("Hand off", false);
    const computers = el("input", "conductor-input");
    computers.placeholder = "Computers (names, comma separated; any when blank)";
    const expires = el("input", "conductor-input");
    expires.type = "datetime-local";
    const note = el("span", "conductor-form-note");
    const save = button("Add grant", "conductor-btn accent", () => { void addGrant(at, { scopeKind, slug, dispatch, handOff, computers, expires }, save, note); });
    const cancel = button("Cancel", "conductor-btn ghost", () => { grantFormOpen = false; renderGrants(); });
    const fields = el("div", "conductor-form-fields");
    fields.append(labelWrap("Scope", scopeKind), slug, labelWrap("Actions", rowOf(dispatch.node, handOff.node)), computers, labelWrap("Expires", expires));
    form.append(fields, el("div", "conductor-form-actions"), note);
    form.querySelector(".conductor-form-actions").append(save, cancel);
    return form;
  }

  function labelWrap(text, node) {
    const wrap = el("label", "conductor-form-label");
    wrap.append(el("span", null, text), node);
    return wrap;
  }

  function rowOf(...nodes) {
    const row = el("span", "conductor-form-row");
    row.append(...nodes);
    return row;
  }

  function checkbox(label, checked) {
    const wrap = el("label", "conductor-check");
    const input = el("input");
    input.type = "checkbox";
    input.checked = checked;
    wrap.append(input, el("span", null, label));
    return { node: wrap, input };
  }

  function renderGrants() {
    const panel = panels.get("grants");
    if (!state.loaded.grants) { oneNote(panel, "Loading grants\u2026"); return; }
    if (unread("grants", state.grants)) { draw(panel, []); return; }
    const at = shown.hold();
    const { computer } = at;
    const nodes = [];
    const head = el("div", "conductor-panel-head");
    if (!only) head.append(el("span", "conductor-panel-on", `On ${computer}`));
    head.append(el("span", "conductor-spacer"));
    if (!grantFormOpen) head.append(button("Add grant", "conductor-btn", () => { grantFormOpen = true; renderGrants(); }));
    nodes.push({ key: "head", node: head });
    const grants = state.grants ?? [];
    if (!grants.length) nodes.push({ key: "empty", node: el("div", "conductor-empty", "No standing grants. A conductor in auto mode does not need one.") });
    // Revoke names a grant by its place and content: keep a row (and its open confirm) only while both hold.
    else nodes.push(...grants.map((grant, index) => ({ key: `grant:${index}`, node: grantRow(grant, index, at), data: grant })));
    // The form keeps what is typed in it until it is saved, cancelled or its computer changes.
    if (grantFormOpen) nodes.push({ key: "form", node: grantForm(at) });
    draw(panel, nodes);
  }

  // ---- sets -----------------------------------------------------------

  const LINK_BADGE = { self: "done", "two-way": "done", "one-way": "needs", indirect: "", unknown: "" };
  const LINK_WORD = { self: "Linked", "two-way": "Linked", "one-way": "One-way", indirect: "Indirect", unknown: "Unknown" };

  function setRow(computer) {
    const row = el("div", "conductor-set-row");
    if (computer.conductor) row.classList.add("is-conductor");
    const name = el("span", "conductor-set-name", computer.name);
    if (computer.conductor) name.append(el("span", "conductor-chip lead", "conductor"));
    row.append(name);
    const meta = el("div", "conductor-set-meta");
    const link = LINK_BADGE[computer.link] ?? "";
    meta.append(el("span", `conductor-chip ${link}`, LINK_WORD[computer.link] ?? "Unknown"));
    if (computer.reachable === false) meta.append(el("span", "conductor-chip failed", "unreachable"));
    if (state.canLink && (computer.link === "one-way" || computer.link === "indirect")) meta.append(linkButton(computer.name));
    row.append(meta);
    const linkNote = state.linkNotes.get(computer.name);
    if (linkNote) row.append(el("div", "conductor-row-sub", linkNote));
    else if (computer.hint || computer.error) row.append(el("div", "conductor-row-sub", computer.error || computer.hint));
    return row;
  }

  /** Link, as on the phone: the Hook these sets came from runs
   * `phren bridge link <name>` over its own ssh login. Asks inline first. */
  function linkButton(name) {
    const wrap = el("span", "conductor-confirm");
    const at = shown.hold(), host = at.computer;
    if (state.linking.get(host) === name) { wrap.append(el("span", "conductor-ask", "Linking\u2026")); return wrap; }
    const link = button("Link", "conductor-btn", () => {
      wrap.replaceChildren(el("span", "conductor-ask", `Link ${host} and ${name} both ways?`),
        button("Link", "conductor-btn accent", () => { void linkMember(at, name); }),
        button("Cancel", "conductor-btn ghost", () => wrap.replaceChildren(link)));
    });
    link.disabled = state.linking.has(host);
    link.title = `${host} and ${name} link both ways, so each can list and start agents on the other. This can take a minute.`;
    wrap.append(link);
    return wrap;
  }

  async function linkMember(at, name) {
    const { computer } = at;
    if (!computer || state.linking.has(computer) || !at.here()) return;
    const note = (text) => { if (at.here()) state.linkNotes.set(name, text); };
    state.linking.set(computer, name);
    state.linkNotes.delete(name);
    renderSets();
    try {
      const reply = await hookPost(computer, "/v1/sets/link", { name });
      // The phone's wording (SetLinkReply.problem): linked, but a side did not answer.
      if (!reply.reachable) note(`${reply.name ?? name} was linked but didn't answer: ${reply.error ?? "no reply"}.`);
      else if (reply.remote && reply.remote.reachable === false) note(`${reply.name ?? name} was linked but can't reach back: ${reply.remote.error ?? "no reply"}.`);
    } catch (err) {
      note(`Could not link: ${err?.body?.error || err?.message || err}`);
    } finally {
      state.linking.delete(computer);
    }
    if (at.here()) await loadSets();
  }

  function renderSets() {
    const panel = panels.get("sets");
    if (!state.loaded.sets) { oneNote(panel, "Loading sets\u2026"); return; }
    if (unread("sets", state.sets?.sets)) { draw(panel, []); return; }
    const snapshot = state.sets ?? { sets: [], unlinked: [] };
    const nodes = [];
    if (snapshot.peerError) nodes.push({ key: "error", node: el("div", "conductor-note", `Peer directory: ${snapshot.peerError}`) });
    const sets = (snapshot.sets ?? []).map((set, index) => [set.local ? "set:local" : `set:${index}`, set]);
    for (const [key] of sets) nodes.push({ key, node: el("div", "conductor-set") });
    if (!nodes.length) nodes.push({ key: "empty", node: el("div", "conductor-empty", "No linked computers.") });
    if (snapshot.unlinked?.length) {
      nodes.push({ key: "unlinked", node: el("div", "conductor-panel-head", "Unlinked") });
      for (const row of snapshot.unlinked) {
        const item = el("div", "conductor-set-row");
        item.append(el("span", "conductor-set-name", row.name));
        const meta = el("div", "conductor-set-meta");
        meta.append(el("span", "conductor-chip", "unlinked"));
        item.append(meta);
        item.append(el("div", "conductor-row-sub", `Run phren bridge link ${row.name} on a linked computer.`));
        nodes.push({ key: `unlinked:${row.name}`, node: item });
      }
    }
    const live = draw(panel, nodes);
    // The head (with a name being typed) and each member change on their own.
    for (const [key, set] of sets) {
      patchChildren(live.get(key), [{ key: "head", node: setHead(set), data: set.name ?? "" },
        ...(set.computers ?? []).map((computer) => ({ key: computer.name, node: setRow(computer) }))]);
    }
  }

  function setHead(set) {
    const head = el("div", "conductor-set-head");
    head.append(el("span", "conductor-set-title", set.name?.trim() || "Linked"));
    if (set.local) head.append(el("span", "conductor-chip local", "this computer"));
    if ((set.conductors ?? 0) > 1) head.append(el("span", "conductor-chip failed", `${set.conductors} conductors`));
    if (set.local) head.append(el("span", "conductor-spacer"), setRename(set));
    return head;
  }

  function setRename(set) {
    const at = shown.hold();
    const wrap = el("span", "conductor-rename");
    const input = el("input", "conductor-input");
    input.value = set.name ?? "";
    input.placeholder = "Set name";
    input.maxLength = 60;
    const note = el("span", "conductor-form-note");
    const save = button("Rename", "conductor-btn ghost", () => { void renameSet(at, input.value, save, note); });
    wrap.append(input, save, note);
    return wrap;
  }

  // ---- authority ------------------------------------------------------

  function renderAuthority() {
    const panel = panels.get("authority");
    if (!state.loaded.authority) { oneNote(panel, "Loading release authority\u2026"); return; }
    if (unread("authority", state.authority?.projects)) { draw(panel, []); return; }
    const at = shown.hold();
    const policy = state.authority ?? { projects: [], confirmations: [] };
    const nodes = [];
    const push = (key, node, data) => nodes.push({ key, node, data });
    push("note", el("div", "conductor-note", "Choose which release actions the conductor may carry out and which need your word. These rules do not lift an agent's own permission checks."));
    if (!(policy.projects ?? []).length) push("empty", el("div", "conductor-empty", "No project has release restrictions. Everything is go."));
    for (const project of policy.projects ?? []) {
      const row = el("div", "conductor-card-row");
      const main = el("div", "conductor-row-main");
      main.append(el("div", "conductor-row-title", project.project));
      const meta = el("div", "conductor-row-meta");
      for (const action of project.go ?? []) meta.append(el("span", "conductor-chip done", `go: ${action}`));
      for (const action of project.ask ?? []) meta.append(el("span", "conductor-chip needs", `ask: ${action}`));
      main.append(meta);
      main.append(el("div", "conductor-row-sub", project.line));
      row.append(main);
      if (project.ask?.length) {
        const actions = el("div", "conductor-row-actions");
        actions.append(button("Confirm", "conductor-btn", () => { void confirmAuthority(at, project.project, project.ask); }));
        row.append(actions);
      }
      push(`project:${project.project}`, row, project.ask ?? []);
    }
    const pending = policy.confirmations ?? [];
    if (pending.length) {
      push("waiting", el("div", "conductor-panel-head", "Confirmations waiting"));
      for (const confirmation of pending) {
        const row = el("div", "conductor-set-row");
        row.append(el("span", "conductor-set-name", confirmation.project));
        const meta = el("div", "conductor-set-meta");
        meta.append(el("span", "conductor-chip needs", (confirmation.actions ?? []).join(", ")));
        row.append(meta);
        row.append(el("div", "conductor-row-sub", `Expires ${new Date(confirmation.expiresAt).toLocaleString()}`));
        push(`confirmation:${confirmation.project}`, row);
      }
    }
    draw(panel, nodes);
  }

  // ---- data loaders ---------------------------------------------------

  /** DELETE a Hook route (api.js has only GET and POST). */
  async function hookDelete(computer, route, body) {
    const res = await fetch(`/hosts/${encodeURIComponent(computer)}${route}`, {
      method: "DELETE", headers: { "Content-Type": "application/json", "X-Phren-Desktop": "1" }, body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { error: text.slice(0, 300) }; }
    if (!res.ok) {
      const error = new Error(parsed.error || `Phren on this computer could not answer (${res.status}).`);
      error.status = res.status;
      error.code = parsed.code;
      error.body = parsed;
      throw error;
    }
    return parsed;
  }

  const isOnline = (computer) => onlineComputers().some((c) => c.computer === computer);
  const names = () => onlineComputers().map((c) => c.computer);

  // Each computer's receipts land as it answers; a failed read keeps the last ones.
  const paint = createPaint(() => {
    if (state.tab === "dispatches") renderDispatches();
    renderTabs();
    updateSub();
  });
  const readDispatches = createReads(async (computer) => {
    try {
      const body = await dispatches.read(computer);
      const list = Array.isArray(body?.dispatches) ? body.dispatches : [];
      state.receipts.set(computer, list.map((receipt) => ({ receipt, computer: receipt.computer || computer })));
    } catch (err) {
      if (err?.status === 404 || !state.receipts.has(computer)) state.receipts.set(computer, []);
    }
    if (!isOnline(computer)) state.receipts.delete(computer);
    paint.schedule();
  });

  async function loadDispatches() {
    const online = names();
    for (const computer of [...state.receipts.keys()]) if (!online.includes(computer)) state.receipts.delete(computer);
    if (state.tab === "dispatches") renderDispatches();
    renderTabs();
    await readDispatches(online);
  }

  const readConductor = createReads(async (computer) => {
    let found = null;
    try { found = (await hookGet(computer, "/v1/conductor"))?.conductor ?? null; } catch { /* no conductor module, or no answer */ }
    state.hookConductors.set(computer, found);
    paint.schedule();
  });

  async function loadConductorStatus() {
    const online = names();
    for (const computer of [...state.hookConductors.keys()]) if (!online.includes(computer)) state.hookConductors.delete(computer);
    await readConductor(online);
  }

  const list = (value) => (Array.isArray(value) ? value : []);
  /** The tabs read from the active computer: route, answer and the two ways a read fails. */
  const SINGLE = {
    inbox: { route: "/v1/owner-inbox", empty: () => ({ items: [], unreachable: [] }), what: "the inbox",
      old: (computer) => `The owner inbox needs a newer Phren on ${computer}.`,
      take: (body) => ({ items: list(body.items), unreachable: list(body.unreachable) }) },
    grants: { route: "/v1/conductor/grants", empty: () => [], what: "grants",
      old: (computer) => `Grants need the conductor module on ${computer}.`, take: (body) => list(body.grants) },
    sets: { route: "/v1/sets", empty: () => ({ sets: [], unlinked: [] }), what: "sets",
      old: (computer) => `Sets need a newer Phren on ${computer}.`,
      take: (body) => ({ sets: list(body.sets), unlinked: list(body.unlinked), peerError: body.peerError }) },
    authority: { route: "/v1/authority", empty: () => ({ projects: [], confirmations: [] }), what: "release authority",
      old: (computer) => `Release authority needs the conductor module on ${computer}.`,
      take: (body) => ({ source: body.source, projects: list(body.projects), confirmations: list(body.confirmations) }) },
  };

  let connection = 0;
  const readSingle = createReads(async (key) => {
    const started = connection;
    const at = key.indexOf(":");
    const tab = key.slice(0, at), computer = key.slice(at + 1);
    const def = SINGLE[tab];
    let next = null, failure = null, canLink = state.canLink;
    try {
      const [body, caps] = await Promise.all([hookGet(computer, def.route), tab === "sets" ? store.capabilities(computer).catch(() => ({})) : null]);
      next = def.take(body);
      if (caps) canLink = caps.setLink === true;
    } catch (err) {
      failure = err;
    }
    // A reply from before a disconnect is stale even if the computer is back.
    if (started !== connection || computer !== activeComputer() || !isOnline(computer)) return;
    if (tab === "sets") state.canLink = canLink;
    if (failure) {
      if (failure.status === 404 || !state[tab]) state[tab] = def.empty();
      state.loadErrors.set(tab, failure.status === 404 ? def.old(computer) : `Could not load ${def.what}: ${failure.message || failure}`);
    } else {
      state[tab] = next;
      state.loadErrors.delete(tab);
    }
    showTab(tab);
  });

  function showTab(tab) {
    state.loaded[tab] = true;
    if (state.tab === tab) renderActiveTab();
    renderTabs();
    renderError();
  }

  async function loadTab(tab) {
    if (tab === "dispatches") { await loadDispatches(); return; }
    const computer = activeComputer();
    if (!computer || !isOnline(computer)) {
      connection++;
      // Nobody to ask: that is not an empty list.
      state[tab] = SINGLE[tab].empty();
      state.loadErrors.set(tab, `${computer ? `${computer} is not` : "No computer is"} online, so ${SINGLE[tab].what} cannot be read.`);
      showTab(tab);
      return;
    }
    await readSingle([`${tab}:${computer}`]);
  }

  const loadInbox = () => loadTab("inbox");
  const loadGrants = () => loadTab("grants");
  const loadSets = () => loadTab("sets");
  const loadAuthority = () => loadTab("authority");
  const loadActiveTab = () => loadTab(state.tab);

  function updateSub() {
    const online = onlineComputers().length;
    const active = activeComputer();
    const remote = [...state.hookConductors].filter(([, value]) => value).map(([computer]) => computer);
    if (!online) setText(subEl, "No computer online");
    else if (state.conductor) setText(subEl, `${online} online \u00b7 ${active}`);
    else if (remote.length) setText(subEl, `A conductor reports on ${remote.join(", ")}`);
    else setText(subEl, `${online} online \u00b7 ${active}`);
  }

  // Reads are kept to one at a time per computer, so polls need no gate of their own.
  async function poll() {
    setError("");
    conductorCard({ load: false });
    if (only) { await loadActiveTab(); return; }
    const jobs = [loadDispatches(), loadConductorStatus()];
    if (state.tab !== "dispatches") jobs.push(loadActiveTab());
    await Promise.all(jobs);
    paint.flush();
  }

  // ---- grant, set, authority, inbox actions ---------------------------

  async function revokeGrant(at, index, grant) {
    try {
      await hookDelete(at.computer, "/v1/conductor/grants", { index, expected: grant });
      await loadGrants();
    } catch (err) {
      fail(at, err?.status === 409 ? "The grants list changed. Refresh it before revoking." : `Could not revoke: ${err?.message || err}`);
      await loadGrants();
    }
  }

  async function addGrant(at, form, save, note) {
    if (!at.computer) return;
    const actions = [];
    if (form.dispatch.input.checked) actions.push("dispatch");
    if (form.handOff.input.checked) actions.push("hand_off");
    const kind = form.scopeKind.value;
    const slug = form.slug.value.trim();
    if (kind === "project" && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(slug)) { note.textContent = "Enter a project slug."; return; }
    if (!actions.length) { note.textContent = "Choose at least one action."; return; }
    const grant = { scope: kind === "project" ? `project:${slug}` : "global", actions };
    const names = form.computers.value.split(",").map((name) => name.trim()).filter(Boolean);
    if (names.length) grant.computers = names;
    if (form.expires.value) grant.until = new Date(form.expires.value).toISOString();
    save.disabled = true;
    try {
      await hookPost(at.computer, "/v1/conductor/grants", grant);
      if (at.here()) grantFormOpen = false;
      await loadGrants();
    } catch (err) {
      note.textContent = err?.status === 409 ? (err?.message || "That grant is already listed.") : `Could not add: ${err?.message || err}`;
      save.disabled = false;
    }
  }

  async function renameSet({ computer }, name, save, note) {
    if (!computer) return;
    const trimmed = name.trim();
    save.disabled = true;
    try {
      const body = await hookPost(computer, "/v1/sets/name", { name: trimmed || null });
      const missed = Array.isArray(body.unreachable) ? body.unreachable.map((row) => row.computer) : [];
      note.textContent = missed.length ? `Named; ${missed.join(", ")} did not answer.` : "Set named.";
      await loadSets();
    } catch (err) {
      note.textContent = `Could not rename: ${err?.message || err}`;
    } finally {
      save.disabled = false;
    }
  }

  async function confirmAuthority(at, project, actions) {
    if (!at.computer || !at.here()) return;
    try {
      await hookPost(at.computer, "/v1/authority/confirm", { project, actions });
      await loadAuthority();
    } catch (err) {
      fail(at, `Could not confirm: ${err?.message || err}`);
    }
  }

  async function resolveInbox(at, computer, item) {
    if (!computer) return;
    try {
      await hookPost(computer, "/v1/owner-inbox", { action: "resolve", id: item.id });
      await loadInbox();
    } catch (err) {
      fail(at, `Could not resolve: ${err?.message || err}`);
    }
  }

  async function approveSchedule(at, computer, item) {
    if (!computer) return;
    const [, project, id] = item.source.split(":");
    try {
      await hookPost(computer, "/v1/schedules/approve", { project, id, fingerprint: item.actionId });
      await loadInbox();
    } catch (err) {
      await loadInbox();
      fail(at, err?.status === 409 ? (err.message || "That schedule changed.") : `Could not approve: ${err?.message || err}`);
    }
  }

  async function answerInbox(at, computer, item, decision) {
    if (!computer || !item.dispatch || !item.actionId) return;
    try {
      await hookPost(computer, "/v1/dispatch/approve", { id: item.dispatch, decision, actionId: item.actionId });
      dispatches.invalidate(computer);
      await loadInbox();
    } catch (err) {
      fail(at, err?.status === 409 ? "That approval changed or is gone." : `Could not answer: ${err?.message || err}`);
    }
  }

  // ---- wiring ---------------------------------------------------------

  root.querySelector("[data-refresh]").addEventListener("click", () => {
    for (const c of store.merged?.computers ?? []) dispatches.invalidate(c.computer);
    void poll();
  });

  const timer = createPoll(poll, POLL_MS);

  // Hidden, the next show() reads. Shown, a computer coming or going is read at once, not at the next tick.
  let onlineKey = "";
  const unsubscribe = store.subscribe(() => {
    if (!state.visible) return;
    const key = names().sort().join("\n");
    if (key !== onlineKey) { onlineKey = key; void poll(); }
    else conductorCard();
  });

  selectTab(only ?? "dispatches");
  const follow = () => conductorCard();
  if (only) rights.followers.add(follow);
  const ahead = readAhead(poll);
  // The first poll comes from show(), which the section shell calls right after
  // mounting a visible section (and a hidden one waits for it).

  return {
    prefetch: ahead.prefetch,
    show() { state.visible = true; onlineKey = names().sort().join("\n"); conductorCard({ load: false }); timer.start(); ahead.show(); },
    hide() { state.visible = false; timer.stop(); },
    /** The computer these lists are read from. */
    computer: activeComputer,
    destroy() { paint.cancel(); timer.stop(); unsubscribe(); rights.followers.delete(follow); },
  };
}
