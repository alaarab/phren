// Computers: every linked computer as a card with its agents and how full it is,
// and beside them the chosen computer: what runs there, what uses the most, its
// health, connections, activity and files. Adding and revoking one is here too.
import { el } from "../dom.js";
import { age } from "../time.js";
import { countOf } from "../text.js";
import { hookDrift, hookVersion, updateCommand } from "../shell/hook-drift.js";
import { hostColor } from "../shell/host-color.js";
import { openLaunchSheet } from "../shell/launch.js";
import { repositories } from "../shell/resources.js";
import { mountPagesPane } from "./pages-pane.js";
import { buildDiagnostics } from "./settings/diagnostics.js";
import { sectionHandle, showSection } from "../shell/sections.js";
import { projectOf, sessionKind, sessions, store } from "../shell/store.js";
import { renderJobs } from "./home/jobs.js";
import { computerCard, linkForm, WARNING_LINES } from "./settings/computers.js";
import { bars, platformName, upFor } from "./computers/readings.js";

const KINDS = [["needs", "need you"], ["error", "failed"], ["done", "finished"], ["working", "working"], ["idle", "idle"]];
const RANK = new Map(KINDS.map(([kind], index) => [kind, index]));
const kindOf = (child) => { const kind = sessionKind(child); return kind === "unknown" ? "idle" : kind; };
/** "Offline", with the reason when it says more than the state. */
const stateText = (c) => { const word = c.state[0].toUpperCase() + c.state.slice(1); return c.error && c.error.toLowerCase() !== c.state ? `${word}: ${c.error}` : word; };
const firstLine = (text) => String(text ?? "").split("\n").find((line) => line.trim())?.trim().slice(0, 200) ?? "";

function loadStyle() {
  if (document.getElementById("computers-css")) return;
  const link = document.createElement("link");
  link.id = "computers-css";
  link.rel = "stylesheet";
  link.href = new URL("computers.css", import.meta.url).href;
  document.head.append(link);
}

/** Draw into `node` only when `facts` changed, so a frame with nothing new leaves it alone. */
const drawn = new WeakMap();
function draw(node, facts, build) {
  const sig = JSON.stringify(facts);
  if (drawn.get(node) === sig) return;
  drawn.set(node, sig);
  const focus = node.contains(document.activeElement) ? document.activeElement.dataset.key : undefined;
  node.replaceChildren(...build());
  if (focus) [...node.querySelectorAll("[data-key]")].find((one) => one.dataset.key === focus)?.focus();
}

function mark(name, online = true) {
  const node = el("i", `conn-mark${online ? "" : " off"}`);
  node.style.setProperty("--host-color", hostColor(name));
  return node;
}

function button(text, run, cls = "") {
  const node = el("button", `cm-btn${cls}`, text);
  node.type = "button";
  node.addEventListener("click", run);
  return node;
}

function barRow({ key, label, percent, note, level, title }) {
  const row = el("div", `cm-bar${level ? ` ${level}` : ""}`);
  row.dataset.bar = key;
  if (title) row.title = title;
  const track = el("span", "cm-track");
  const fill = el("span", "cm-fill");
  fill.style.width = `${percent ?? 0}%`;
  track.append(fill);
  row.append(el("span", "cm-bar-label", label), track, el("span", "cm-bar-value", note ?? `${percent}%`));
  return row;
}

export function mountComputers(root, { openSession = () => {} } = {}) {
  loadStyle();
  const page = el("div", "computers-page");
  const head = el("header", "cm-head");
  const title = el("h1", "cm-title", "Computers");
  const count = el("span", "cm-count");
  const update = button("", () => { const [first] = hookDrift(computers()).behind.keys(); if (first) choose(first); });
  const add = button("Add computer", () => showForm(form.hidden));
  head.append(title, count, el("span", "spacer"), update, add);
  const form = linkForm({ onLinked: () => render() });
  form.hidden = true;
  form.classList.add("cm-form");
  const list = el("div", "cm-list");
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Computers");
  const detail = el("section", "cm-detail");
  const parts = Object.fromEntries(["head", "notes", "agents", "most", "more", "record"].map((name) => [name, el("div", `cm-${name}`)]));
  detail.append(...Object.values(parts));
  // The chosen computer's open pages and browsers, in place of its details while open.
  const pages = el("section", "cm-pages");
  pages.hidden = true;
  let pagesPane = null; // { computer, handle }
  const columns = el("div", "cm-columns");
  columns.append(list, detail, pages);
  page.append(head, form, columns);
  root.replaceChildren(page);

  let merged = null;
  let visible = false;
  let chosen = null;
  const cards = new Map();   // computer -> its card in the list
  const details = new Map(); // computer -> the health card, its reads and the jobs seen
  const computers = () => merged?.computers ?? [];
  const agentsOn = (name) => sessions(merged).filter((row) => row.computer === name)
    .sort((a, b) => RANK.get(kindOf(a.child)) - RANK.get(kindOf(b.child)) || String(b.child.lastChangedAt ?? "").localeCompare(String(a.child.lastChangedAt ?? "")));

  function showForm(open) {
    form.hidden = !open;
    add.textContent = open ? "Close" : "Add computer";
    if (open) form.querySelector("input")?.focus();
  }

  function choose(name) {
    if (chosen !== name) details.get(chosen)?.card.cancelHealth();
    chosen = name;
    if (fold.open) record(name);
    render();
    // A read that leaving it stopped starts again; one that is done stays.
    details.get(name)?.card.loadHealth(false);
  }

  /** Its home folder, where a shell of the computer itself starts: seen in the folders of its agents and checkouts. */
  async function homeOf(name) {
    const homeIn = (folders) => folders.map((folder) => /^(\/(?:Users|home)\/[^/]+|\/root)(?:\/|$)/.exec(folder ?? "")?.[1]).find(Boolean);
    const known = homeIn(agentsOn(name).map((row) => row.child.cwd));
    if (known) return known;
    const body = await repositories.read(name).catch(() => null);
    return homeIn((body?.repos ?? []).map((repo) => repo.directory)) ?? "/";
  }

  // Recording for a bug report: folded, and read only while it is open.
  let recorder = null; // { computer, refresh }
  const fold = el("details", "cm-record-fold");
  const into = el("div", "cm-record-body");
  fold.append(el("summary", null, "Record for a bug report"), into);
  parts.record.append(fold);
  fold.addEventListener("toggle", () => { if (fold.open) record(chosen); else recorder?.refresh.hide(); });
  function record(computer) {
    if (recorder?.computer === computer) { recorder.refresh(); return; }
    recorder?.refresh.hide();
    into.replaceChildren();
    recorder = { computer, refresh: buildDiagnostics(into, { computer }) };
  }

  function openPages(computer) {
    closePages();
    const bar = el("div", "cm-pages-head");
    bar.append(button(`\u2039 ${computer}`, () => { closePages(); render(); parts.head.querySelector(".cm-open-pages")?.focus(); }), el("h2", "cm-detail-name", "Open pages and browsers"));
    const into = el("div", "cm-pages-body");
    pages.append(bar, into);
    pagesPane = { computer, handle: mountPagesPane(into, { computer }) };
    render();
    bar.querySelector("button").focus();
  }

  function closePages() {
    pagesPane?.handle.close();
    pagesPane = null;
    pages.replaceChildren();
  }

  function renderCard(c) {
    let card = cards.get(c.computer);
    if (!card) {
      card = el("button", "cm-card");
      card.type = "button";
      card.dataset.computer = c.computer;
      card.setAttribute("role", "option");
      card.addEventListener("click", () => choose(c.computer));
      cards.set(c.computer, card);
    }
    const online = c.state === "online";
    const on = c.computer === chosen;
    if (card.getAttribute("aria-selected") !== String(on)) card.setAttribute("aria-selected", String(on));
    // One stop for Tab; the arrows go on from it.
    if (card.tabIndex !== (on ? 0 : -1)) card.tabIndex = on ? 0 : -1;
    const counts = KINDS.map(([kind, word]) => [kind, word, online ? agentsOn(c.computer).filter((row) => kindOf(row.child) === kind).length : 0]).filter(([, , n]) => n);
    const readings = online ? bars(c.resources) : [];
    const state = online ? (c.resources ? "" : "No readings yet") : stateText(c);
    draw(card, [c.state, state, platformName(c.resources), counts, readings, hostColor(c.computer)], () => {
      const about = el("span", "cm-about");
      const name = el("span", "cm-name");
      name.append(mark(c.computer, online), el("b", null, c.computer), el("span", "cm-platform", platformName(c.resources)));
      const line = el("span", "cm-counts");
      for (const [kind, word, n] of counts) {
        const one = el("span", "cm-kind", String(n));
        one.title = `${n} ${word}`;
        one.prepend(el("span", `sb-state ${kind}`));
        line.append(one);
      }
      if (state) line.append(el("span", online ? "" : "cm-off", state));
      about.append(name, line);
      const meters = el("span", "cm-bars");
      meters.append(...readings.map(barRow));
      return [about, meters];
    });
    return card;
  }

  function renderDetail(c) {
    // Another computer, or this one gone: its pages close.
    if (pagesPane && (pagesPane.computer !== c?.computer || c.state !== "online")) closePages();
    // Set only when it changes: an update that says nothing new touches nothing.
    for (const [node, hide] of [[pages, !pagesPane], [detail, !c || Boolean(pagesPane)]]) if (node.hidden !== hide) node.hidden = hide;
    if (!c) return;
    const online = c.state === "online";
    const version = hookVersion(c);
    const drift = hookDrift(computers());
    const behind = drift.behind.has(c.computer);
    const facts = [platformName(c.resources), upFor(c.resources?.uptimeSeconds), version ? `Phren ${version}` : ""].filter(Boolean).join(", ");
    draw(parts.head, [c.computer, online, facts, hostColor(c.computer)], () => {
      const name = el("h2", "cm-detail-name", c.computer);
      const shell = button("Shell", async () => { const home = await homeOf(c.computer); showSection("agents"); sectionHandle("agents")?.openShell?.(c.computer, home); });
      const start = button("New agent", () => openLaunchSheet({ computer: c.computer }), " accent");
      const open = button("Open pages and browsers", () => openPages(c.computer), " cm-open-pages");
      shell.disabled = start.disabled = open.disabled = !online;
      return [mark(c.computer, online), name, el("span", "cm-facts", facts), el("span", "spacer"), open, shell, start];
    });
    const findings = online ? (c.resources?.health ?? []).filter((one) => one.severity !== "info").slice(0, 4) : [];
    const warnings = online && !findings.length ? c.resources?.warnings ?? [] : [];
    draw(parts.notes, [c.state, c.error, behind && drift.newest, findings, warnings], () => {
      const notes = [];
      const note = (text, cls = "") => { const line = el("div", `cm-note${cls}`); line.append(el("span", "cm-note-text", text)); notes.push(line); return line; };
      if (!online) note(stateText(c));
      for (const one of findings) note([one.title, one.fix].filter(Boolean).map((text) => text.replace(/\.$/, "")).join(". ") + ".", " warn").title = one.detail ?? "";
      for (const warning of warnings) note(WARNING_LINES[warning] ?? warning, " warn");
      if (behind) {
        const command = updateCommand(drift.newest);
        const copy = button("Copy the update command", async () => {
          try { await navigator.clipboard.writeText(command); copy.textContent = "Copied, run it there"; } catch { copy.textContent = command; }
        });
        copy.title = command;
        note(`Phren ${version} runs here; ${drift.newest} is the newest you have.`, " update").append(copy);
      }
      return notes;
    });

    const agents = online ? agentsOn(c.computer) : [];
    parts.agents.hidden = !online;
    draw(parts.agents, [c.computer, agents.map(({ child }) => [child.id, child.title, child.label, child.agentStatus, child.approvalPending, child.agentStatus === "working" ? child.currentStep : child.lastReply, age(child.lastChangedAt, "")])], () => {
      const label = el("h3", "section-label", "Agents");
      label.append(el("span", "count", agents.length ? String(agents.length) : ""));
      if (!agents.length) return [label, el("div", "cm-empty", "No agents here now.")];
      return [label, ...agents.map(({ child }) => {
        const row = el("button", `cm-agent ${kindOf(child)}`);
        row.type = "button";
        row.dataset.key = child.id;
        row.append(el("span", `sb-state ${kindOf(child)}`), el("span", "cm-agent-title", child.title || child.label || projectOf(child)),
          el("span", "cm-agent-says", firstLine(child.agentStatus === "working" ? child.currentStep : child.lastReply)),
          el("span", "cm-agent-project", projectOf(child)), el("span", "cm-age", age(child.lastChangedAt, "")));
        row.addEventListener("click", () => openSession(c.computer, store.find(c.computer, child.id)?.child ?? child));
        return row;
      })];
    });

    let record = details.get(c.computer);
    if (!record) {
      const jobs = el("div", "home-jobs");
      const most = el("div");
      most.append(el("h3", "section-label", "Uses the most now"), jobs);
      const card = computerCard(c, addresses, render);
      record = { card, most, list: jobs, jobs: new Map(), observed: new Map(), more: el("div", "home-jobs-more") };
      details.set(c.computer, record);
      card.loadHealth(false);
    }
    record.card.update(c);
    renderJobs(record, c, { merged, open: openSession });
    if (record.most.hidden !== record.list.hidden) record.most.hidden = record.list.hidden;
    if (parts.most.firstElementChild !== record.most) parts.most.replaceChildren(record.most);
    if (parts.more.firstElementChild !== record.card.el) parts.more.replaceChildren(record.card.el);
  }

  function render() {
    if (!visible) return;
    const all = computers();
    if (!all.some((c) => c.computer === chosen)) chosen = all[0]?.computer ?? null;
    for (const name of cards.keys()) if (!all.some((c) => c.computer === name)) { cards.delete(name); details.get(name)?.card.cancelHealth(); details.delete(name); }
    const online = all.filter((c) => c.state === "online").length;
    const text = all.length ? `${online} of ${all.length} online, ${countOf(sessions(merged).length, "agent")}` : "";
    if (count.textContent !== text) count.textContent = text;
    const old = hookDrift(all).behind.size;
    if (update.hidden !== !old) update.hidden = !old;
    if (old && update.textContent !== `Update ${old}`) update.textContent = `Update ${old}`;
    const nodes = all.length ? all.map(renderCard) : [empty];
    if (nodes.length !== list.children.length || nodes.some((node, i) => list.children[i] !== node)) list.replaceChildren(...nodes);
    renderDetail(all.find((c) => c.computer === chosen));
  }
  const empty = el("div", "cm-empty", "No computers linked yet.");

  // Arrows walk the cards, as in any list.
  list.addEventListener("keydown", (event) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const names = computers().map((c) => c.computer);
    const next = step && names[names.indexOf(chosen) + step];
    if (!next) return;
    event.preventDefault();
    choose(next);
    cards.get(next)?.focus();
  });

  const addresses = new Map(); // name -> how this desktop reaches it
  function loadAddresses() {
    fetch("/api/computers", { headers: { "X-Phren-Desktop": "1" } }).then((res) => (res.ok ? res.json() : [])).then((known) => {
      for (const one of Array.isArray(known) ? known : []) addresses.set(one.name, one);
      // A card drawn before the addresses came offers Revoke where there is nothing to revoke.
      for (const [name, record] of details) if (addresses.get(name)?.wsl || addresses.get(name)?.local) record.card.syncActions();
      render();
    }).catch(() => { /* addresses are optional detail */ });
  }

  const unsubscribe = store.subscribe((next) => { merged = next; render(); });
  return {
    show() {
      const again = details.get(chosen);
      visible = true;
      loadAddresses();
      render();
      again?.card.loadHealth(true);
      if (fold.open) record(chosen);
    },
    hide() { visible = false; recorder?.refresh.hide(); details.get(chosen)?.card.cancelHealth(); },
    /** Choose a computer; `add` opens the form for a new one. */
    open({ computer, add: adding } = {}) { if (computer) choose(computer); if (adding) showForm(true); render(); },
    destroy() { unsubscribe(); closePages(); recorder?.refresh.hide(); for (const record of details.values()) record.card.cancelHealth(); },
  };
}
