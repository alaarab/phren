import { folderName } from "../shell/folders.js";
import { watchQuotaWarnings } from "../shell/quota-warn-sheet.js";
// The Agents section: sessions on the left, open documents (chats now; files
// and diffs next) as centre tabs, the session's tools on the right
// (Changes · Files · Search), and a bottom terminal panel toggled with ⌘J.
// The right panel follows the active tab's session; the terminal attaches to
// that session's server.
import { renderSidebar } from "../sidebar.js";
import { openChat, copySessionIdToClipboard } from "../chat.js";
import { openTerminal } from "../terminal.js";
import { openChanges } from "../changes.js";
import { openFileTree, openEditorDoc } from "../editor.js";
import { openSearch } from "../search.js";
import { openKnows } from "../chat/knows.js";
import { createResultAnswer } from "../shell/result-answer.js";
import { mountPagesPane } from "./pages-pane.js";
import { setActiveSession } from "../keys.js";
import { store, projectOf } from "../shell/store.js";
import { noteActiveSession } from "../shell/recent.js";
import { sessionBinding, sameBinding } from "../shell/session-binding.js";
import { createTiles } from "../shell/tiles.js";
import { createClosedStack } from "../shell/closed-tabs.js";
import { layoutTree } from "../shell/herdr-layout.js";
import { sectionHandle, showSection } from "../shell/sections.js";
import { canEndAgent, endAgent, endPaneShell, mayEndOwnShell, reopened, sayGoesOn } from "../shell/end-session.js";
import { keyText } from "../shell/key-text.js";

// The right panel's tabs, and the panes under each. Result and History are two
// halves of the same Changes component; Files holds the tree and the search.
const TABS = [["result", "Result"], ["files", "Files"], ["history", "History"], ["memory", "Memory"], ["preview", "Preview"], ["helpers", "Helpers"]];
const TAB_OF = { changes: "result", history: "history", files: "files", search: "files", memory: "memory", preview: "preview", helpers: "helpers" };
const BODY_OF = { history: "changes" };
const FILE_PANES = [["files", "All files"], ["search", "Search"]];

const SIDE_WIDTH_KEY = "phren.desktop.side-width";
const PANEL_OPEN_KEY = "phren.desktop.panel-open";
const SIDE_DEFAULT = 360;
const SIDE_MIN = 300;
const TERM_HEIGHT_KEY = "phren.desktop.terminal-height";
const TERM_DEFAULT = 280;
const TERM_MIN = 120;

// Below this width (the titlebar's own breakpoint) pane actions collapse into a
// menu and the right panel starts closed; keep in step with theme.css.
const NARROW_QUERY = "(max-width: 760px)";
// Here the right panel floats over the chat (theme.css), so it opens only when asked.
const OVERLAY_QUERY = "(max-width: 1199px)";
const panelOverlays = () => window.matchMedia?.(OVERLAY_QUERY).matches === true;

function readSize(key, fallback) {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch { return fallback; }
}

function writeSize(key, value) {
  try { localStorage.setItem(key, String(Math.round(value))); } catch { /* storage unavailable */ }
}

export function mountAgents(root) {
  root.innerHTML = `
    <div class="columns">
      <main id="main" class="main">
        <div class="layout-bar">
          <button class="layout-btn layout-panel" data-act="panel" type="button" title="Show or hide the agent's result, files, history and memory" aria-label="Show or hide the result panel" aria-expanded="false">Result</button>
          <button class="layout-btn layout-more" data-act="more" type="button" title="Split, zoom, shell" aria-label="Pane actions" aria-haspopup="menu" aria-expanded="false">\u25eb</button>
          <div class="layout-actions" role="menu" aria-label="Pane actions">
            <button class="layout-btn" role="menuitem" tabindex="-1" data-act="mirror" type="button" title="Arrange tiles like this session's Herdr tab">Mirror tab</button>
            <button class="layout-btn" role="menuitem" tabindex="-1" data-act="terminal" type="button" title="A shell in this project, in a new tile">Shell</button>
            <button class="layout-btn" role="menuitem" tabindex="-1" data-act="split-right" type="button" title="Split side by side (${keyText("cmd+\\")})">Split \u2192</button>
            <button class="layout-btn" role="menuitem" tabindex="-1" data-act="split-down" type="button" title="Split top and bottom (${keyText("cmd+shift+\\")})">Split \u2193</button>
            <button class="layout-btn" role="menuitem" tabindex="-1" data-act="zoom" type="button" title="Zoom the focused tile">Zoom</button>
          </div>
        </div>
        <div class="tiles-root"></div>
        <section id="terminal-panel" class="terminal-panel" hidden>
          <div class="terminal-handle" title="Resize terminal"></div>
          <div class="terminal-bar">
            <span class="terminal-title">Terminal</span>
            <span class="spacer"></span>
            <button class="icon-button terminal-close" type="button" title="Close terminal" aria-label="Close terminal">\u00d7</button>
          </div>
          <div class="terminal-body"></div>
        </section>
      </main>
      <section id="side" class="side" hidden></section>
    </div>`;
  const sidebarEl = document.getElementById("sidebar"); // the list on the left, outside this section;
  const sideEl = root.querySelector("#side");
  const mainEl = root.querySelector("#main");
  const tilesRoot = root.querySelector(".tiles-root");
  const termPanel = root.querySelector("#terminal-panel");
  const termHandle = root.querySelector(".terminal-handle");
  const termTitle = root.querySelector(".terminal-title");
  const termBody = root.querySelector(".terminal-body");
  const layoutBar = root.querySelector(".layout-bar");
  const moreBtn = layoutBar.querySelector(".layout-more");
  const panelBtn = layoutBar.querySelector(".layout-panel");

  let session = null; // { computer, child } of the active tab
  let focusedDoc = null; // the focused tab of any kind (files, terminals and consoles have no child, so activeDoc skips them)
  let activeDoc = null; // the active chat tab; carries its own `panelOpen` while narrow
  let widePanelOpen = true; // the panel's state at wide widths, kept across tabs and restarts
  try { widePanelOpen = localStorage.getItem(PANEL_OPEN_KEY) !== "0"; } catch { /* private window */ }

  // ------------------------------------------------------------ right panel
  const bench = { pane: null, handles: {}, bodies: {}, sessionKey: null };
  const benchBar = document.createElement("div");
  benchBar.className = "bench-bar";
  const segments = document.createElement("div");
  segments.className = "segments";
  const fileSwitch = document.createElement("div");
  fileSwitch.className = "segments bench-files-switch";
  const segmentButtons = {};
  const fileButtons = {};
  function segment(parent, into, key, label, run) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "segment";
    b.textContent = label;
    b.addEventListener("click", run);
    parent.append(b);
    into[key] = b;
  }
  let filesPane = "files"; // the Files tab comes back to the search when that was open
  const paneOf = (tab) => (tab === "result" ? "changes" : tab === "files" ? filesPane : tab);
  for (const [tab, label] of TABS) segment(segments, segmentButtons, tab, label, () => showPane(paneOf(tab)));
  /** The open chat of the panel's agent: it lists the agent's helpers. */
  const sessionChat = () => session && tabs.list().find((doc) => doc.kind === "chat" && doc.computer === session.computer && doc.child?.id === session.child.id)?.chat;
  /** Helpers is there only for an agent that has some. */
  function syncHelpers() {
    const focused = benchBody.contains(document.activeElement) || document.activeElement === segmentButtons.helpers;
    const none = !sessionChat()?.hasHelpers();
    if (segmentButtons.helpers.hidden !== none) segmentButtons.helpers.hidden = none;
    if (!none || bench.pane !== "helpers") return;
    // The last one is gone and its tab with it: the panel goes on with the result.
    bench.pane = "changes";
    bench.handles.helpers?.close();
    delete bench.handles.helpers;
    if (!sideEl.hidden) { showPane("changes"); if (focused) segmentButtons.result.focus(); }
  }
  segmentButtons.helpers.hidden = true;
  for (const [key, label] of FILE_PANES) segment(fileSwitch, fileButtons, key, label, () => showPane(key));
  const maxBtn = iconButton("⤢", "Cover the chat", () => document.body.classList.toggle("bench-max"));
  const closeBtn = iconButton("×", "Close the panel", () => { closePanel(); if (panelOverlays()) panelBtn.focus(); });
  const spacer = document.createElement("span");
  spacer.className = "spacer";
  benchBar.append(segments, spacer, maxBtn, closeBtn);
  const benchBody = document.createElement("div");
  benchBody.className = "bench-body";
  const handle = document.createElement("div");
  handle.className = "bench-handle";
  const answer = createResultAnswer({
    sendBack: () => { if (panelOverlays()) closePanel(); openSession(session.computer, session.child)?.focus?.(); },
    openSession: (computer, child) => openSession(computer, child),
  });
  sideEl.append(handle, benchBar, fileSwitch, benchBody, answer.el);
  sideEl.style.width = `${readSize(SIDE_WIDTH_KEY, SIDE_DEFAULT)}px`;

  // Drag the left edge to resize: 300 px to 50 % of the window.
  handle.addEventListener("pointerdown", (down) => {
    handle.setPointerCapture(down.pointerId);
    const move = (ev) => {
      const max = window.innerWidth * 0.5;
      const width = Math.min(Math.max(window.innerWidth - ev.clientX, SIDE_MIN), max);
      sideEl.style.width = `${width}px`;
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      writeSize(SIDE_WIDTH_KEY, parseFloat(sideEl.style.width) || SIDE_DEFAULT);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
  });

  function basename(p) { const i = p.lastIndexOf("/"); return i < 0 ? p : p.slice(i + 1); }

  function docSubtitle(path, child) {
    const i = path.lastIndexOf("/");
    const dir = i < 0 ? "" : path.slice(0, i);
    return [dir, projectOf(child)].filter(Boolean).join(" · ");
  }

  function fileDoc(computer, child, path, options = {}) {
    const diff = !!options.diff || !!options.commit;
    const commit = options.commit || null;
    const id = (diff ? "diff:" : "file:") + JSON.stringify([computer, child.id, path, commit?.sha, options.worktree]);
    const title = basename(path) + (commit ? ` @ ${commit.short || commit.sha.slice(0, 7)}` : "");
    const subtitle = docSubtitle(path, child);
    return {
      id,
      kind: diff ? "diff" : "file",
      computer,
      child,
      path,
      title,
      subtitle,
      persist: { computer, id: child.id, path, diff, ...(commit ? { commit } : {}), ...(options.worktree ? { worktree: options.worktree } : {}) },
      mount: (el) => openEditorDoc(el, {
        computer, child, path,
        line: options.line,
        diff,
        commit,
        worktree: options.worktree,
        // What a file opens from its own checkout stays in that checkout.
        openFile: (p, o) => openFileDoc(computer, child, p, { ...(options.worktree ? { worktree: options.worktree } : {}), ...o }),
        ask: (text) => askSession(computer, child, text),
        onDirty: (dirty) => tabs.setTitle(id, (dirty ? "\u25cf " : "") + title, subtitle),
        onCloseRequest: () => tabs.close(id),
      }),
    };
  }

  /** Open or activate a file/diff as a centre-tab document; reveal `line`. */
  function openFileDoc(computer, child, path, options = {}) {
    const handle = tabs.open(fileDoc(computer, child, path, options));
    if (options.line != null) handle?.reveal?.(options.line);
    return handle;
  }

  /** Put review text in that session's chat, opening and focusing it. */
  function askSession(computer, child, text) {
    if (!store.find(computer, child.id)) return;
    openSession(computer, child)?.insert?.(text);
  }

  function benchContext() {
    return {
      computer: session.computer,
      child: session.child,
      openFile(path, options = {}) { openFileDoc(session.computer, session.child, path, options); },
      showChanges() { showPane("changes"); },
      ask(text) { tabs.activeHandle()?.insert?.(text); },
      onGroup(group) { if (bench.pane === "changes" || bench.pane === "history") markPane(paneOf(group)); },
      openMemory(project) { showSection("memory"); sectionHandle("memory")?.open?.({ computer: session.computer, project }); },
    };
  }

  function resetBench() {
    for (const h of Object.values(bench.handles)) { try { h.close(); } catch { /* already closed */ } }
    bench.handles = {}; bench.bodies = {};
    benchBody.replaceChildren();
  }

  function body(key) {
    if (!bench.bodies[key]) {
      const div = document.createElement("div");
      div.className = `bench-pane bench-${key}`;
      benchBody.append(div);
      bench.bodies[key] = div;
    }
    return bench.bodies[key];
  }

  /** The question belongs to this agent's own result, not to a worker's checkout opened beside it. */
  function syncAnswer() {
    answer.sync(session, !sideEl.hidden && bench.pane === "changes" && !bench.handles.changes?.inWorktree?.());
  }

  /** Mark the tab of the pane on screen, and the answers under a result. */
  function markPane(key) {
    bench.pane = key;
    if (TAB_OF[key] === "files") filesPane = key;
    for (const [tab] of TABS) segmentButtons[tab].classList.toggle("selected", tab === TAB_OF[key]);
    fileSwitch.hidden = TAB_OF[key] !== "files";
    for (const [k] of FILE_PANES) fileButtons[k].classList.toggle("selected", k === key);
    syncAnswer();
  }

  function showPane(key, terminalTarget) {
    // terminal is no longer a right-panel segment: it toggles the bottom panel.
    if (key === "terminal") return toggleTerminal(terminalTarget);
    syncHelpers();
    if (key === "helpers" && segmentButtons.helpers.hidden) key = "changes";
    sideEl.hidden = false;
    syncPanelBtn();
    markPane(key);
    const shown = BODY_OF[key] ?? key;
    for (const [k, div] of Object.entries(bench.bodies)) div.hidden = k !== shown;
    const el = body(shown);
    el.hidden = false;
    if (!session?.child?.target) { el.textContent = "Open a session to see its changes and files."; return; }
    const open = { changes: openChanges, files: openFileTree, search: openSearch, memory: openKnows,
      preview: (into, { computer, child }) => mountPagesPane(into, { computer, pane: child.target.pane }), helpers: (into) => sessionChat().helpers(into) }[shown];
    if (!bench.handles[shown]) bench.handles[shown] = open(el, benchContext());
    else if (shown === "changes" || shown === "helpers") bench.handles[shown].refresh?.();
    if (shown === "changes") bench.handles.changes.showGroup?.(TAB_OF[key]);
    if (key === "search") bench.handles.search.focus?.();
  }

  function closePanel() {
    sideEl.hidden = true;
    document.body.classList.remove("bench-max");
    syncPanelBtn();
  }

  /** Remember the panel's state for the window size it was set at: per chat tab when narrow. */
  function syncPanelBtn() {
    const open = !sideEl.hidden;
    panelBtn.setAttribute("aria-expanded", String(open));
    if (panelOverlays()) { if (activeDoc) activeDoc.panelOpen = open; return; }
    // Without a session the panel is hidden because it has nothing to show, not by choice.
    if (!session || widePanelOpen === open) return;
    widePanelOpen = open;
    try { localStorage.setItem(PANEL_OPEN_KEY, open ? "1" : "0"); } catch { /* private window: this session only */ }
  }

  // ------------------------------------------------------------ bottom terminal
  const terminal = { open: false, computer: null, server: null, handle: null };

  function openTerminalPanel(computer, server) {
    terminal.open = true;
    termPanel.hidden = false;
    if (!computer || !server) {
      termTitle.textContent = "Terminal";
      if (terminal.handle) { terminal.handle.close(); terminal.handle = null; }
      terminal.computer = null; terminal.server = null;
      if (!termBody.querySelector(".terminal-empty")) {
        termBody.replaceChildren();
        const note = document.createElement("div");
        note.className = "terminal-empty";
        note.textContent = "Open a session first.";
        termBody.append(note);
      }
      return;
    }
    if (terminal.handle && (terminal.computer !== computer || terminal.server !== server)) {
      terminal.handle.close(); terminal.handle = null;
    }
    terminal.computer = computer; terminal.server = server;
    termTitle.textContent = `Terminal · ${server} on ${computer}`;
    if (!terminal.handle) {
      terminal.handle = openTerminal(termBody, computer, server);
      termBody.querySelector(".xterm-helper-textarea")?.focus();
    }
  }

  function closeTerminal() {
    terminal.open = false;
    termPanel.hidden = true;
    if (terminal.handle) { terminal.handle.close(); terminal.handle = null; }
    terminal.computer = null; terminal.server = null;
  }

  /** The sidebar's >_ passes a target: open and attach. ⌘J passes none: toggle. */
  function toggleTerminal(target) {
    if (target?.computer && target?.server) return openTerminalPanel(target.computer, target.server);
    if (terminal.open) return closeTerminal();
    openTerminalPanel(session?.computer, session?.child?.target?.server);
  }

  /** Re-attach the open terminal when the active tab's server or computer moves. */
  function syncTerminal() {
    if (terminal.open) openTerminalPanel(session?.computer, session?.child?.target?.server);
  }

  termPanel.style.height = `${readSize(TERM_HEIGHT_KEY, TERM_DEFAULT)}px`;
  termHandle.addEventListener("pointerdown", (down) => {
    down.preventDefault();
    termHandle.setPointerCapture(down.pointerId);
    const startY = down.clientY;
    const startHeight = termPanel.getBoundingClientRect().height;
    const move = (ev) => {
      const max = mainEl.clientHeight * 0.7;
      const height = Math.min(Math.max(startHeight + (startY - ev.clientY), TERM_MIN), max);
      termPanel.style.height = `${height}px`;
    };
    const up = () => {
      termHandle.removeEventListener("pointermove", move);
      termHandle.removeEventListener("pointerup", up);
      writeSize(TERM_HEIGHT_KEY, parseFloat(termPanel.style.height) || TERM_DEFAULT);
    };
    termHandle.addEventListener("pointermove", move);
    termHandle.addEventListener("pointerup", up);
  });
  root.querySelector(".terminal-close").addEventListener("click", closeTerminal);

  // ------------------------------------------------------------ documents
  const quotaWarning = watchQuotaWarnings(() => {
    if (root.hidden || !session || tabs.active()?.kind !== "chat" || tabs.active()?.chatVisible === false) return null;
    const row = store.sessions().find((row) => row.computer === session.computer && row.child.id === session.child.id);
    return row ? { ...row, quotaHost: tabs.active().quotaHost, interactionsPending: tabs.active().quotaInteractionPending !== false || row.child.approvalPending === true } : null;
  });
  // The last closed chats of this window, for Reopen closed chat (⌘⇧O). Not saved across launches.
  const closedChats = createClosedStack();
  // Tabs closed in one go (Close others) are told about together.
  let goingOn = [];
  function noteGoesOn(doc) {
    const row = store.sessions().find((r) => r.computer === doc.computer && r.child.id === doc.child.id);
    if (!row || !sameBinding(sessionBinding(doc.child), sessionBinding(row.child))) return;
    if (!goingOn.length) queueMicrotask(() => { const rows = goingOn; goingOn = []; void sayGoesOn(rows); });
    goingOn.push(row);
  }
  document.addEventListener("phren:agent-ended", ({ detail }) => {
    const doc = tabs.list().find((d) => d.kind === "chat" && d.computer === detail.computer && d.child?.target?.session === detail.session);
    if (doc) { doc.ended = true; tabs.close(doc.id); }
  });
  let bulkClose = false; // Mirror tab closes every tile at once; that is not the owner closing chats
  const tabs = createTiles(tilesRoot, {
    // The tab menu closes through the same paths as the close button: a file with unsaved changes asks first.
    requestClose: requestCloseDoc,
    isDirty: (id) => tabs.handle(id)?.isDirty?.() === true,
    onNotice: (text) => toastNotice(text),
    menuExtras(doc) {
      const extras = [];
      const session = doc.kind === "chat" ? String(doc.child?.target?.session ?? "").trim() : "";
      if (session) extras.push({ id: "copy-session", label: "Copy session id", run: () => void copySessionIdToClipboard(session) });
      if (doc.kind === "chat" && canEndAgent(doc.child)) extras.push({ id: "end-agent", label: "End agent\u2026", run: () => void endAgent(doc.computer, doc.child) });
      if (closedChats.size() > 0) extras.push({ id: "reopen", label: "Reopen closed chat", run: () => reopenClosedChat() });
      return extras;
    },
    onClose(doc, where) {
      if (bulkClose || doc.kind !== "chat" || !doc.child || doc.ended) return;
      noteGoesOn(doc);
      closedChats.push({ computer: doc.computer, id: doc.child.id, tile: where?.tile, index: where?.index, after: where?.after, mode: doc.persist?.mode });
    },
    emptyText: `Pick a session, or press ${keyText("cmd+k")}.`,
    onActivate(doc) {
      // The focused tab of the focused tile, whatever its kind: the window title's source (shell/window-title.js).
      focusedDoc = doc;
      if (doc.child) sidebarEl.dataset.active = `${doc.computer}/${doc.child.id}`; // its row never folds away
      document.dispatchEvent(new Event("phren:tabs-changed"));
      if (!doc.child) { quotaWarning.close(); return; }
      const key = `${doc.computer}/${doc.child.id}`;
      session = { computer: doc.computer, child: doc.child };
      activeDoc = doc;
      if (doc.kind === "chat") closedChats.drop(`${doc.computer}/${doc.child.id}`); // opened by any route: nothing left to reopen
      setActiveSession(doc.computer, doc.child);
      noteActiveSession(doc.computer, doc.child);
      const changed = bench.sessionKey !== key;
      if (changed) {
        bench.sessionKey = key;
        resetBench();
      }
      if (panelOverlays()) {
        // Over the chat: each chat tab keeps its own panel state; new tabs start closed.
        if (doc.panelOpen) { if (changed || sideEl.hidden) showPane(bench.pane ?? "changes"); }
        else if (!sideEl.hidden) closePanel();
        else syncPanelBtn();
      } else if (changed && widePanelOpen) showPane(bench.pane ?? "changes");
      syncHelpers();
      syncAnswer(); // also with the panel closed: the turn is noted before the chat marks it seen
      syncTerminal();
      void quotaWarning.check();
    },
    onBlank() {
      // An empty tile took focus: no tab is focused, so the title falls back to the section.
      focusedDoc = null;
      delete sidebarEl.dataset.active; // no chat is in front
      document.dispatchEvent(new Event("phren:tabs-changed"));
    },
    onEmpty() {
      session = null;
      activeDoc = null;
      focusedDoc = null;
      delete sidebarEl.dataset.active; // no chat is in front
      document.dispatchEvent(new Event("phren:tabs-changed"));
      quotaWarning.close();
      bench.sessionKey = null;
      resetBench();
      closePanel();
      closeTerminal();
    },
  });

  /** The pane actions: one menu in the corner of the tabs' row. */
  const actionsEl = layoutBar.querySelector(".layout-actions");
  const menuItems = () => [...actionsEl.querySelectorAll(".layout-btn")];
  const moreOpen = () => layoutBar.classList.contains("more-open");
  function setMoreOpen(open, { focus = false } = {}) {
    layoutBar.classList.toggle("more-open", open);
    moreBtn.setAttribute("aria-expanded", String(open));
    if (open && focus) menuItems()[0]?.focus();
  }
  function moveMenuFocus(delta) {
    const items = menuItems();
    const at = items.indexOf(document.activeElement);
    const next = delta === "first" ? 0 : delta === "last" ? items.length - 1 : (at + delta + items.length) % items.length;
    items[next]?.focus();
  }
  syncPanelBtn();
  // Crossing a breakpoint: with room the panel takes its wide state again, without it the overlay closes.
  window.matchMedia?.(NARROW_QUERY)?.addEventListener("change", () => setMoreOpen(false));
  const overlayQuery = window.matchMedia?.(OVERLAY_QUERY);
  overlayQuery?.addEventListener("change", () => {
    if (overlayQuery.matches) { if (activeDoc) activeDoc.panelOpen = false; if (!sideEl.hidden) closePanel(); else syncPanelBtn(); }
    else if (session) { if (widePanelOpen) showPane(bench.pane ?? "changes"); else closePanel(); }
    else syncPanelBtn();
  });
  document.addEventListener("pointerdown", (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    if (moreOpen() && !target?.closest(".layout-more, .layout-actions")) setMoreOpen(false);
    // A press on the chat or the list closes the overlay panel; a sheet or menu opened from the panel does not.
    if (panelOverlays() && !sideEl.hidden && !root.hidden && target?.closest("#main, #list") && !target.closest(".layout-panel")) closePanel();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || root.hidden) return;
    if (moreOpen()) { ev.preventDefault(); ev.stopPropagation(); setMoreOpen(false); moreBtn.focus(); return; }
    const focus = document.activeElement;
    // An open menu or window inside the panel closes first, by itself.
    if (focus?.closest?.("[data-own-escape]")) return;
    if (panelOverlays() && !sideEl.hidden && !ev.defaultPrevented && (sideEl.contains(focus) || focus === panelBtn)) {
      ev.preventDefault(); closePanel(); panelBtn.focus();
    }
  }, true);
  layoutBar.addEventListener("focusout", (ev) => {
    const next = ev.relatedTarget instanceof Element ? ev.relatedTarget : null;
    if (moreOpen() && next && !next.closest(".layout-more, .layout-actions")) setMoreOpen(false);
  });
  layoutBar.addEventListener("keydown", (ev) => {
    const onTrigger = ev.target === moreBtn;
    const inMenu = actionsEl.contains(ev.target);
    if (!(onTrigger || inMenu)) return;
    if (onTrigger && (ev.key === "ArrowDown" || ev.key === "ArrowUp")) { ev.preventDefault(); setMoreOpen(true, { focus: true }); if (ev.key === "ArrowUp") moveMenuFocus("last"); }
    else if (inMenu && ev.key === "ArrowDown") { ev.preventDefault(); moveMenuFocus(1); }
    else if (inMenu && ev.key === "ArrowUp") { ev.preventDefault(); moveMenuFocus(-1); }
    else if (inMenu && ev.key === "Home") { ev.preventDefault(); moveMenuFocus("first"); }
    else if (inMenu && ev.key === "End") { ev.preventDefault(); moveMenuFocus("last"); }
  });
  layoutBar.addEventListener("click", (ev) => {
    const act = ev.target instanceof Element ? ev.target.closest(".layout-btn")?.dataset.act : null;
    if (act === "more") { const open = !moreOpen(); setMoreOpen(open, { focus: open && ev.detail === 0 }); return; }
    if (act === "panel") {
      if (sideEl.hidden) { showPane(bench.pane ?? "changes"); if (panelOverlays()) segmentButtons[TAB_OF[bench.pane ?? "changes"]]?.focus(); }
      else closePanel();
      return;
    }
    if (act && act !== "launch") { const wasOpen = moreOpen(); setMoreOpen(false); if (wasOpen && ev.detail === 0) moreBtn.focus(); }
    if (act === "split-right") tabs.split("right");
    else if (act === "split-down") tabs.split("down");
    else if (act === "zoom") tabs.zoom();
    else if (act === "terminal") openTerminalDoc();
    else if (act === "mirror") void mirrorHerdrTab();
  });

  // A file/diff tab closes through its handle so a dirty doc can prompt first:
  // intercept the tab's close button and middle-click before createTabs closes it.
  const docBar = tilesRoot;
  const interceptClose = (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    const id = target?.closest(".doc-tab")?.dataset.doc;
    const handle = id && tabs.handle(id);
    if (!handle?.tryClose) return;
    ev.preventDefault();
    ev.stopPropagation();
    handle.tryClose();
  };
  docBar.addEventListener("click", (ev) => {
    if (ev.target instanceof Element && ev.target.closest(".doc-tab-close")) interceptClose(ev);
  }, true);
  docBar.addEventListener("auxclick", (ev) => { if (ev.button === 1) interceptClose(ev); }, true);

  /** Close the active tab, prompting first when it is a dirty file. */
  function closeActiveTab() {
    const doc = tabs.active();
    const handle = doc && tabs.handle(doc.id);
    if (handle?.tryClose) return handle.tryClose();
    tabs.close();
  }

  /** A session tile: its chat, or its agent pane's own terminal (the console). */
  function chatDoc(computer, child, mode = "chat") {
    const id = `chat:${computer}/${child.id}`;
    const doc = {
      id,
      kind: "chat",
      computer,
      child,
      binding: sessionBinding(child),
      title: child.title || child.label || projectOf(child),
      subtitle: `${projectOf(child)} \u00b7 ${computer}`,
      persist: { computer, id: child.id, mode },
      mount(el) {
        const handle = mountSession(el, doc, mode);
        doc.rebind = (next) => {
          const binding = sessionBinding(next);
          if (sameBinding(doc.binding, binding)) return;
          handle.close();
          el.replaceChildren();
          doc.child = next;
          doc.binding = binding;
          tabs.setTitle(doc.id, next.title || next.label || projectOf(next), `${projectOf(next)} \u00b7 ${computer}`);
          Object.assign(handle, mountSession(el, doc, doc.persist.mode));
          if (activeDoc === doc) {
            session = { computer, child: next };
            setActiveSession(computer, next);
            resetBench();
            if (!sideEl.hidden) showPane(bench.pane ?? "changes");
            syncTerminal();
          }
        };
        return handle;
      },
    };
    return doc;
  }

  function mountSession(el, doc, initialMode) {
    const { computer, child } = doc;
    el.classList.add("session-doc");
    const bar = document.createElement("div");
    bar.className = "session-switch";
    const act = (label, title, cls, run) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `chat-act ${cls}`;
      b.textContent = label;
      b.title = title;
      b.addEventListener("click", run);
      return b;
    };
    // One button: what it leads to, the agent's own terminal or back to its chat.
    const modeBtn = act("Terminal", "The agent's own terminal", "chat-mode", () => setMode(mode === "chat" ? "console" : "chat"));
    bar.append(modeBtn);
    if (canEndAgent(child)) bar.append(act("End agent", "End this agent\u2026", "chat-end", () => void endAgent(computer, doc.child)));
    const chatEl = document.createElement("div");
    chatEl.className = "session-pane";
    const consoleEl = document.createElement("div");
    consoleEl.className = "session-pane session-console";
    consoleEl.hidden = true;
    el.append(chatEl, consoleEl, bar);
    const chat = openChat(chatEl, computer, child, {
      onConsole: () => setMode("console"),
      menu: [
        [["Result", () => showPane("changes")], ["What Phren knows", () => showPane("memory")]],
        ...(canEndAgent(child) ? [[["End agent\u2026", () => void endAgent(computer, doc.child)]]] : []),
      ],
      onHelpers() { syncHelpers(); },
      onOpenHelper() {
        document.body.classList.remove("bench-max");
        if (panelOverlays() && !sideEl.hidden) closePanel();
      },
      onInteractions(pending) { doc.quotaInteractionPending = pending; void quotaWarning.check(); },
    });
    doc.chat = chat;
    doc.quotaHost = chat.quotaHost;
    doc.updateOverview = chat.updateOverview;
    let consoleHandle = null;
    let closed = false;
    let mode = "chat";
    doc.chatVisible = true;

    /** In chat the switch sits in the chat's own header row; over a console it floats top right. */
    function placeBar() {
      const trailing = chatEl.querySelector(".chat-header .chat-trailing");
      if (mode === "chat" && trailing) {
        trailing.prepend(bar);
        bar.classList.add("in-header");
      } else {
        el.append(bar);
        bar.classList.remove("in-header");
      }
    }
    placeBar();

    /** Why this session has no single-pane console, or "" when it has one. */
    async function consoleBlocked() {
      const server = child.target.server;
      if (server === "tmux" || server.startsWith("tmux-")) return "A single pane's console needs Herdr. Open the whole tmux terminal from the sidebar instead.";
      if (computer === "This computer") return "";
      const caps = await store.capabilities(computer);
      return caps.paneTerminal ? "" : `The console needs a newer Phren on ${computer}.`;
    }

    async function setMode(next) {
      if (next === mode) return;
      if (next === "console") {
        if (!child.target?.pane || !child.target?.server) return;
        const blocked = await consoleBlocked();
        if (closed) return;
        if (blocked) {
          consoleEl.textContent = blocked;
        } else if (!consoleHandle) {
          consoleHandle = openTerminal(consoleEl, computer, child.target.server, { pane: child.target.pane });
        }
      } else if (consoleHandle) {
        // Detach the console when leaving it: it holds an SSH channel.
        consoleHandle.close();
        consoleHandle = null;
        consoleEl.replaceChildren();
      }
      mode = next;
      doc.chatVisible = mode === "chat";
      void quotaWarning.check();
      placeBar();
      chatEl.hidden = mode !== "chat";
      consoleEl.hidden = mode !== "console";
      modeBtn.textContent = mode === "chat" ? "Terminal" : "Chat";
      modeBtn.title = mode === "chat" ? "The agent's own terminal" : "Back to the chat";
      doc.persist = { ...doc.persist, mode };
      if (mode === "console") consoleHandle?.focus?.(); else chat.focus?.();
    }
    if (initialMode === "console") setMode("console");

    return {
      close() { closed = true; chat.close(); consoleHandle?.close(); },
      focus() { if (mode === "console") consoleHandle?.focus?.(); else chat.focus?.(); },
      insert(text) { setMode("chat"); chat.insert?.(text); },
      attach(files) { setMode("chat"); chat.attach?.(files); },
      toggleMode() { setMode(mode === "chat" ? "console" : "chat"); },
      setMode,
    };
  }

  /** One Herdr pane's own terminal as a tile (a pane that runs no agent). */
  function consoleDoc(computer, server, pane) {
    const id = `console:${computer}/${server}/${pane}`;
    return {
      id,
      kind: "console",
      title: `Pane ${pane}`,
      subtitle: computer,
      persist: { computer, server, pane },
      mount: (el) => ({
        ...openTerminal(el, computer, server, { pane }),
        async tryClose() {
          const agent = store.sessions().find((r) => r.computer === computer && r.child.target.server === server && r.child.target.pane === pane);
          if (agent) { tabs.close(id); void sayGoesOn([agent]); return; }
          if (await endPaneShell(computer, server, pane) === "close") tabs.close(id);
        },
      }),
    };
  }

  /**
   * Rebuild the tiles as the focused session's Herdr tab is laid out: each pane
   * becomes its session's chat tile, or its console when no agent runs there.
   */
  async function mirrorHerdrTab() {
    const target = session?.child?.target;
    if (!session || !target?.pane) return;
    const { computer } = session;
    const query = new URLSearchParams({ computer, server: target.server, pane: target.pane });
    let layout;
    try {
      const res = await fetch(`/api/layout?${query}`, { cache: "no-store" });
      const body = await res.json();
      if (!res.ok || !body.layout) throw new Error(body.error || "This computer's Hook cannot report pane layouts yet.");
      layout = body.layout;
    } catch (err) {
      toastError(`Mirror tab: ${err.message}`);
      return;
    }
    const rows = store.sessions({ includeOffline: true }).filter((row) => row.computer === computer);
    const itemFor = (p) => {
      const row = rows.find((r) => r.child.target?.pane === p.pane_id && r.child.target?.server === target.server);
      return row ? { kind: "chat", computer, id: row.child.id } : { kind: "console", computer, server: target.server, pane: p.pane_id };
    };
    const tree = layoutTree(layout.panes ?? [], (panes) => ({
      docs: panes.map(itemFor),
      active: itemFor(panes.find((p) => p.focused) ?? panes[0]),
      focused: panes.some((p) => p.pane_id === (layout.focused_pane_id ?? target.pane)),
    }));
    if (!tree) return;
    const unsaved = tabs.list().filter((doc) => tabs.handle(doc.id)?.isDirty?.() === true);
    if (unsaved.length) {
      toastNotice(`Mirror tab closes every open tab. Save or close ${unsaved.length === 1 ? unsaved[0].path : `your ${unsaved.length} unsaved files`} first.`);
      return;
    }
    bulkClose = true;
    try { for (const doc of tabs.list()) tabs.close(doc.id); } finally { bulkClose = false; }
    tabs.restore(tree, resolveSaved);
  }

  function toastNotice(message) {
    import("../chat/talk.js").then(({ toast }) => toast(message)).catch(() => {});
  }

  function toastError(message) {
    import("../chat/talk.js").then(({ toast }) => toast(message, { tone: "danger" })).catch(() => {});
  }

  /** A terminal tile: a login shell in a project folder, or a whole Herdr/tmux server. */
  /** Close a tab the way its document wants: a running shell asks first. */
  function requestCloseDoc(id, opts) { const handle = tabs.handle(id); if (handle?.tryClose) handle.tryClose(opts); else tabs.close(id); }

  function terminalDoc(computer, { server, folder }) {
    const name = folder ? (/^\/(?:Users|home)\/[^/]+$|^\/root$/.test(folder) ? "~" : folderName(folder) || folder) : server;
    const id = `terminal:${computer}/${folder ?? server}/${Date.now().toString(36)}`;
    return {
      id,
      kind: "terminal",
      title: folder ? `Shell \u00b7 ${name}` : `Terminal \u00b7 ${server}`,
      subtitle: computer,
      persist: { computer, ...(folder ? { folder } : { server }) },
      mount(el) {
        const handle = openTerminal(el, computer, server ?? "default", folder ? { folder } : {});
        if (!folder) return handle; // a view of a whole server: closing it ends nothing there
        let asking = false;
        return { ...handle, async tryClose() {
          if (asking) return;
          asking = true;
          try { if (await mayEndOwnShell(handle)) tabs.close(id); } finally { asking = false; }
        } };
      },
    };
  }

  /** A shell in the focused session's project, in a new split (or a whole server when `server` is given). */
  function openTerminalDoc(computer = session?.computer, server) {
    if (!computer) return;
    const folder = server ? undefined : session?.child?.cwd;
    if (!server && !folder) return;
    tabs.open(terminalDoc(computer, { server, folder }), { split: tabs.list().length ? "auto" : undefined });
  }

  /**
   * Reopen the most recently closed chat in the tile and position it had; again
   * goes further back. Chats that no longer exist (offline rows count) are skipped.
   */
  function reopenClosedChat() {
    const merged = store.merged;
    let row = null;
    let sawOpen = false;
    const { entry, unknown, gone } = closedChats.reopen((e) => {
      if (tabs.has(`chat:${e.computer}/${e.id}`)) { sawOpen = true; return "open"; }
      const co = merged?.computers?.find((c) => c.computer === e.computer);
      // Only a computer that is online with its overview loaded can say a session is gone.
      row = store.sessions({ includeOffline: true }).find((r) => r.computer === e.computer && r.child.id === e.id) ?? null;
      if (row) return "ok";
      return co?.state === "online" && co.overview ? "gone" : "unknown";
    });
    if (!entry) {
      if (unknown) toastNotice("That chat's computer is offline");
      else if (gone) toastNotice("That chat is gone");
      else if (!sawOpen) toastNotice("No closed chats to reopen"); // a chat that is already open is neither
      return false;
    }
    reopened(row.computer, row.child);
    tabs.open(chatDoc(row.computer, row.child, entry.mode === "console" ? "console" : "chat"), { tile: entry.tile, at: entry.index, after: entry.after });
    return true;
  }

  function openSession(computer, child, options) {
    const current = store.find(computer, child.id)?.child;
    if (current && !sameBinding(sessionBinding(child), sessionBinding(current))) return null;
    reopened(computer, current ?? child);
    const doc = chatDoc(computer, current ?? child);
    tabs.list().find(open => open.id === doc.id)?.rebind?.(doc.child);
    return tabs.open(doc, options);
  }

  // A shell or chat opened or closed: the list follows at once.
  document.addEventListener("phren:tabs-changed", () => { if (store.merged) renderSidebar(sidebarEl, store.merged, handlers); });

  const handlers = {
    onOpenChat: (computer, child) => { showSection("agents"); openSession(computer, child); },
    // tabs.open mounts synchronously and returns that session's own chat, so the files can't land in another one.
    onDropFiles: (computer, child, files) => { showSection("agents"); openSession(computer, child)?.attach?.(files); },
    onOpenTerminal: (computer, server) => { showSection("agents"); showPane("terminal", { computer, server }); },
    onOpenProject(name) {
      showSection("projects");
      const row = store.sessions().find((r) => projectOf(r.child) === name);
      if (row) sectionHandle("projects")?.open?.({ computer: row.computer, name });
    },
    // The chats open in this window, by row: the list never folds one away.
    openChats: () => tabs.list().filter((doc) => doc.kind === "chat").map((doc) => `${doc.computer}/${doc.child.id}`),
    // The shells open in this window, listed under their project; the \u00d7 asks first when a command still runs.
    shells: () => tabs.list().filter((doc) => doc.kind === "terminal" || doc.kind === "console").map((doc) => ({
      id: doc.id,
      title: doc.title,
      computer: doc.computer ?? doc.subtitle,
      // A shell of the computer itself belongs to no project.
      project: doc.title === "Shell \u00b7 ~" ? "" : folderName(doc.persist?.folder),
      open() { showSection("agents"); tabs.activate(doc.id); },
      close() { showSection("agents"); tabs.activate(doc.id); requestCloseDoc(doc.id); },
    })),
  };

  // Rebuild last run's tiles once every computer they name has reported in.
  let pendingLayout = tabs.saved();
  function resolveSaved(item) {
    if (item.kind === "console") return item.computer && item.server && item.pane ? consoleDoc(item.computer, item.server, item.pane) : null;
    if (item.kind === "terminal") return item.computer && (item.server || item.folder) ? terminalDoc(item.computer, { server: item.server, folder: item.folder }) : null;
    const row = store.find(item.computer, item.id);
    if (!row) return null;
    if (item.kind === "chat") return chatDoc(row.computer, row.child, item.mode === "console" ? "console" : "chat");
    if (item.kind === "file" || item.kind === "diff") {
      const diff = item.kind === "diff";
      return fileDoc(row.computer, row.child, item.path,
        { diff, ...(item.commit?.sha ? { commit: item.commit } : {}), ...(item.worktree ? { worktree: item.worktree } : {}) });
    }
    return null;
  }
  function savedComputers(node, out = new Set()) {
    if (!node) return out;
    if (node.a) { savedComputers(node.a, out); savedComputers(node.b, out); }
    for (const item of node.docs ?? []) if (item.computer) out.add(item.computer);
    return out;
  }
  store.subscribe((merged) => {
    renderSidebar(sidebarEl, merged, handlers);
    if (pendingLayout) {
      const states = new Map((merged.computers ?? []).map((c) => [c.computer, c.state]));
      const waiting = [...savedComputers(pendingLayout)].some((name) => states.has(name) && states.get(name) === "connecting");
      if (!waiting) { if (!tabs.list().length) tabs.restore(pendingLayout, resolveSaved); pendingLayout = null; }
    }
    if (session) setActiveSession(session.computer, session.child);
    syncAnswer();
    // A session renamed since its tab opened (the Hook titles it from the first prompt).
    for (const doc of tabs.list()) {
      if (doc.kind !== "chat") continue;
      const row = store.find(doc.computer, doc.child.id);
      if (row) {
        doc.rebind?.(row.child);
        doc.updateOverview?.(row.child);
      }
      const title = row && (row.child.title || row.child.label || projectOf(row.child));
      if (title && title !== doc.title) { doc.title = title; tabs.setTitle(doc.id, title, doc.subtitle); }
    }
  });

  window.addEventListener("resize", () => {
    const width = Math.min(parseFloat(sideEl.style.width) || SIDE_DEFAULT, window.innerWidth * 0.5);
    sideEl.style.width = `${Math.max(width, SIDE_MIN)}px`;
  });

  return {
    /** Back on screen: read the pull request numbers that went stale while it was hidden. */
    show() { if (store.merged) renderSidebar(sidebarEl, store.merged, handlers); },
    openPane(computer, target) {
      return tabs.open(consoleDoc(computer, target.server, target.pane));
    },
    openSession,
    /** Open a session with its Changes pane on pull requests and checks. */
    openPulls(computer, child) {
      if (!openSession(computer, child)) return;
      showPane("changes");
      bench.handles.changes?.showView?.("pulls");
    },
    showPane,
    closePanel,
    closeTab: closeActiveTab,
    reopenClosedChat,
    canReopenChat: () => closedChats.size() > 0,
    tiles: tabs,
    toggleConsole() { tabs.activeHandle()?.toggleMode?.(); },
    openTerminalDoc,
    /** A shell in a folder of that computer, as a tab. */
    openShell(computer, folder) { return tabs.open(terminalDoc(computer, { folder })); },
    mirrorHerdrTab,
    nextTab: () => tabs.step(1),
    previousTab: () => tabs.step(-1),
    toggleZoom() { if (sideEl.hidden) showPane(bench.pane ?? "changes"); document.body.classList.toggle("bench-max"); },
    currentSession: () => session,
    /** The focused tab's title when it is a chat (not a file, diff, terminal or console), else null: the window title's name. */
    activeChatTitle: () => (focusedDoc?.kind === "chat" ? focusedDoc.title || null : null),
    /** Open a file of any session's repository as a centre tab, at a line when given. */
    openFileFor: (computer, child, path, options = {}) => { showSection("agents"); return openFileDoc(computer, child, path, options); },
  };
}

function iconButton(text, title, onClick) {
  const b = document.createElement("button");
  b.className = "icon-button";
  b.title = title;
  b.setAttribute("aria-label", title);
  b.textContent = text;
  b.addEventListener("click", onClick);
  return b;
}
