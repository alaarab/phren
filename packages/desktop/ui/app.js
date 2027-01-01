// Phren desktop's UI entry: the list on the left, the section registry and the
// overview store. Sections live in ./sections, shared plumbing in ./shell.
import { el } from "./dom.js";
import { renderComputerCount } from "./shell/titlebar.js";
import { installKeys } from "./keys.js";
import { hookPost } from "./api.js";
import { confirmEditorQuit, warmEditor } from "./editor.js";
import { connectStore, store } from "./shell/store.js";
import { currentSection, goBack, goForward, installSections, onSectionChange, registerSection, sectionHandle, sectionLabel, setSectionBadge, showPillAt, showSection } from "./shell/sections.js";
import { startList } from "./shell/list.js";
import { openPalette } from "./shell/palette.js";
import { openLaunchSheet } from "./shell/launch.js";
import { mountAgents } from "./sections/agents.js";
import { mountHome } from "./sections/home.js";
import { mountForge } from "./sections/forge.js";
import { mountProjects } from "./sections/projects.js";
import { mountSchedules } from "./sections/schedules.js";
import { mountPreviews } from "./sections/previews.js";
import { mountStudio } from "./sections/studio.js";
import { mountBrowsers } from "./sections/browsers.js";
import { mountMemory } from "./sections/memory.js";
import { mountConductor } from "./sections/conductor.js";
import { mountReview } from "./sections/review.js";
import { mountTrains } from "./sections/trains.js";
import { mountComputers } from "./sections/computers.js";
import { mountCode } from "./sections/code.js";
import "./shell/launch.js"; // registers "New agent…" in the palette
import "./chat/find-command.js"; // registers "Find in chat" in the palette
import "./chat/export-command.js"; // registers "Copy / Save chat as Markdown" in the palette
import { registerPauseCommand } from "./shell/pause-all.js";
registerPauseCommand();
import "./shell/idle-shells.js"; // registers "End idle shells…" in the palette
import { initTheme } from "./shell/theme.js";
import { mountSettings, notifyEnabled, badgeEnabled, ciNotifyEnabled, prNotifyEnabled, stallNotifyEnabled, recentSwitchEnabled, titleChatEnabled } from "./sections/settings.js";
import { quietNow } from "./shell/quiet.js";
import { startCiWatch } from "./shell/ci-watch.js";
import { startQuotaBack } from "./shell/quota-back.js";
import { startMergeWhenGreen } from "./shell/merge-when-green.js";
import { mountUsageRings } from "./shell/usage-rings.js";
import { startSummon } from "./shell/summon.js";
import { startRecentSwitcher } from "./shell/recent.js";
import { startApprovals } from "./shell/approvals.js";
import { startTray } from "./shell/tray.js";
import { muted, unmutedRows } from "./shell/muted.js";
import { startNeedsNotify } from "./shell/needs-notify.js";
import { snoozes } from "./shell/snooze.js";
import { startAway } from "./shell/away.js";
import { startUpdateChip } from "./shell/update-chip.js";
import { startWindowTitle } from "./shell/window-title.js";

// The Electron shell exposes window.phrenDesktop; in a browser it is absent.
const shell = window.phrenDesktop;
shell?.onBeforeQuit?.(confirmEditorQuit);
void initTheme();
if (shell) document.documentElement.classList.add("electron", `platform-${shell.platform}`);

const countEl = document.getElementById("conn-count");

const agents = () => sectionHandle("agents");
const openSession = (computer, child) => { showSection("agents"); agents().openSession(computer, child); };

const ICON = (paths) => `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
const ICONS = {
  home: ICON('<path d="M4 11l8-7 8 7v8.5a.5.5 0 0 1-.5.5H15v-6H9v6H4.5a.5.5 0 0 1-.5-.5z"/>'),
  agents: ICON('<path d="M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v8a1.5 1.5 0 0 1-1.5 1.5H11l-4.5 4v-4h-1A1.5 1.5 0 0 1 4 14.5z"/>'),
  projects: ICON('<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2.5h8A1.5 1.5 0 0 1 20 9v8.5a1.5 1.5 0 0 1-1.5 1.5h-14A1.5 1.5 0 0 1 3 17.5z"/>'),
  computers: ICON('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>'),
  memory: ICON('<circle cx="12" cy="5" r="2.2"/><circle cx="5" cy="18" r="2.2"/><circle cx="19" cy="18" r="2.2"/><path d="M11 7l-5 9M13 7l5 9M7.2 18h9.6"/>'),
  schedules: ICON('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
  studio: ICON('<rect x="3" y="4.5" width="18" height="15" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M4 17l5-4 4 3 3-3 5 4"/>'),
  conductor: ICON('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>'),
  code: ICON('<path d="M8 7l-5 5 5 5M16 7l5 5-5 5"/>'),
  forge: ICON('<circle cx="12" cy="12" r="8.5"/><path d="M8 12.5l2.8 2.8L16 9.5"/>'),
  trains: ICON('<circle cx="6" cy="6" r="2.2"/><circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="18" r="2.2"/><path d="M6 8.2v7.6M18 15.8V10a4 4 0 0 0-4-4h-3"/>'),
  previews: ICON('<path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z"/><circle cx="12" cy="12" r="2.5"/>'),
  browsers: ICON('<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M3 9h18"/>'),
  settings: ICON('<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>'),
};
registerSection("home", { label: "Home", order: 10, icon: ICONS.home, badge: true, mount: (el) => mountHome(el, {
  openSession,
  openPulls(computer, child) { showSection("agents"); agents().openPulls(computer, child); },
  openTerminal(computer, server) { showSection("agents"); agents().showPane("terminal", { computer, server }); },
}) });
registerSection("agents", { label: "Agents", order: 20, place: "agents", icon: ICONS.agents, mount: (el) => mountAgents(el) });
registerSection("projects", { label: "Projects", order: 30, icon: ICONS.projects, readAhead: true, mount: (el) => mountProjects(el) });
registerSection("computers", { label: "Computers", order: 35, icon: ICONS.computers, mount: (el) => mountComputers(el, { openSession }) });
registerSection("memory", { label: "Memory", order: 40, icon: ICONS.memory, readAhead: true, mount: (el) => mountMemory(el) });
registerSection("schedules", { label: "Schedules", order: 50, icon: ICONS.schedules, readAhead: true, mount: (el) => mountSchedules(el) });
registerSection("studio", { label: "Studio", order: 60, icon: ICONS.studio, mount: (el) => mountStudio(el) });
registerSection("conductor", { label: "Conductor", order: 70, icon: ICONS.conductor, readAhead: true, mount: (el) => mountConductor(el) });
// Each is part of a project's, an agent's or a computer's page. Across all of them it has a page of its own, opened
// from the command palette or by its address.
registerSection("code", { label: "Code", order: 80, numbered: true, place: "none", parent: "projects", icon: ICONS.code, readAhead: true, mount: (el) => mountCode(el) });
registerSection("forge", { label: "CI", order: 81, place: "none", parent: "projects", icon: ICONS.forge, mount: (el) => mountForge(el) });
registerSection("trains", { label: "Trains", order: 82, place: "none", parent: "projects", icon: ICONS.trains, mount: (el) => mountTrains(el) });
registerSection("previews", { label: "Previews", order: 83, place: "none", parent: "computers", icon: ICONS.previews, mount: (el) => mountPreviews(el) });
registerSection("browsers", { label: "Browsers", order: 84, place: "none", parent: "computers", icon: ICONS.browsers, mount: (el) => mountBrowsers(el) });
registerSection("settings", { label: "Settings", order: 90, key: ",", place: "foot", icon: ICONS.settings, mount: (el) => mountSettings(el) });
// One finished job's report and changes, opened from Home's "Finished, please check".
registerSection("review", { label: "Finished work", order: 95, place: "none", parent: "home", readAhead: true, mount: (el) => mountReview(el) });

installSections({
  list: document.getElementById("section-pills"),
  agents: document.getElementById("list-agents"),
  foot: document.getElementById("section-icons"),
}, document.getElementById("sections"));
startList(document.getElementById("list"));
mountUsageRings(document.getElementById("usage-rings"));

// The list's status: a mark per computer and the needs-you count, redrawn when they change.
countEl.addEventListener("click", () => showSection("computers"));
store.subscribe((merged) => {
  renderComputerCount(countEl, merged?.computers ?? []);
  setSectionBadge("home", store.needsYou().length);
});

// Search and New, at the top of the list.
const searchBtn = document.getElementById("list-search");
searchBtn.innerHTML = ICON('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/>');
searchBtn.title = "Search and commands";
searchBtn.addEventListener("click", () => openPalette());
document.getElementById("list-filter").innerHTML = ICON('<path d="M4 6h16M7 12h10M10 18h4"/>');
document.getElementById("list-new").addEventListener("click", () => document.dispatchEvent(new CustomEvent("phren:new-agent")));

// The window title: needs-you count, then the active chat's title or the section's name (shell/window-title.js).
const windowTitle = startWindowTitle(() => {
  const id = currentSection();
  return {
    needs: store.needsYou().length,
    chat: id === "agents" ? sectionHandle("agents")?.activeChatTitle?.() ?? null : null,
    section: id ? sectionLabel(id) : null,
    showChat: titleChatEnabled(),
  };
});

// Native badge and the needs-you count in the window title.
store.subscribe(() => {
  const rows = store.needsYou();
  // A muted chat still counts in the title and on Home, but never on the dock icon.
  shell?.setBadge(badgeEnabled() ? unmutedRows(rows, muted.keys()).length : 0);
  windowTitle.refresh();
});
onSectionChange(() => windowTitle.refresh());

// Native notifications when a session branch's pull request checks settle,
// and the last look behind Home's Checks strip.
startCiWatch({
  notify: shell ? (title, body, opts) => shell.notify(title, body, opts) : null,
  enabled: () => notifyEnabled() && ciNotifyEnabled() && !quietNow(),
  reviewEnabled: () => notifyEnabled() && prNotifyEnabled() && !quietNow(),
});
startMergeWhenGreen({ notify: shell ? (title, body) => shell.notify(title, body) : null });
startQuotaBack({ notify: shell ? (title, body) => shell.notify(title, body) : null, enabled: () => notifyEnabled() && !quietNow() });
startSummon(shell);
startRecentSwitcher({ open: openSession, enabled: recentSwitchEnabled });
// Notifications for new needs-you rows; they and the tray menu open sessions by key.
startNeedsNotify(shell, {
  enabled: () => notifyEnabled() && !quietNow(),
  stallsEnabled: () => notifyEnabled() && stallNotifyEnabled() && !quietNow(),
  openSession,
  openPulls: (computer, child) => { showSection("agents"); agents().openPulls(computer, child); },
  openProject: (computer, name) => {
    showSection("projects");
    const projects = sectionHandle("projects");
    if (name && projects?.open) projects.open({ computer, name });
    else showSection("home");
  },
});
startApprovals();
startTray(shell);
snoozes.start(); // wakes snoozed Home rows on time, also after sleep

startAway();
startUpdateChip(shell, document.getElementById("conn-count"));
connectStore();
// Mount Agents first (keys.js binds to its sidebar), then open the section the
// URL names, else Home: the window opens on what needs you.
// Read the hash first: showing a section rewrites it.
const initial = location.hash.replace(/^#\/?/, "") || "home";
sectionHandle("agents"); // mounted hidden, without touching the hash
showSection(initial);

installKeys({
  showPane: (key) => { showSection("agents"); agents().showPane(key); },
  toggleZoom: () => agents().toggleZoom(),
  closePanel: () => agents().closePanel(),
  closeTab: () => agents().closeTab(),
  reopenClosedChat: () => agents().reopenClosedChat(),
  canReopenChat: () => agents().canReopenChat(),
  get tiles() { return agents().tiles; },
  toggleConsole: () => agents().toggleConsole(),
  nextTab: () => agents().nextTab(),
  previousTab: () => agents().previousTab(),
  // Next/previous tab in the focused tile; true only when a tab stepped (Agents section, focused tile, another tab to go to), so the key is otherwise left alone.
  stepTab: (delta) => currentSection() === "agents" && (delta < 0 ? agents().previousTab() : agents().nextTab()) === true,
  currentSession: () => agents().currentSession(),
});

// ⇧⌘F opens Search for the open session, as in VS Code.
window.addEventListener("keydown", (ev) => {
  if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.key.toLowerCase() === "f" && agents().currentSession()) {
    ev.preventDefault();
    showSection("agents");
    agents().showPane("search");
  }
});

// The empty centre tile's New agent button.
document.addEventListener("phren:new-agent", () => openLaunchSheet({ computer: agents().currentSession()?.computer }));
// The menu bar icon's New agent… opens the same sheet.
shell?.onNewAgent?.(() => document.dispatchEvent(new CustomEvent("phren:new-agent")));

// Back and forward through visited sections: ⌘[ / ⌘].
window.addEventListener("keydown", (ev) => {
  if (!(ev.metaKey || ev.ctrlKey) || ev.shiftKey || ev.altKey || (ev.key !== "[" && ev.key !== "]")) return;
  // Editors and terminals keep ⌘[ / ⌘] (outdent and indent).
  if (ev.target instanceof Element && ev.target.closest("input, textarea, [contenteditable], .monaco-editor, .xterm, iframe")) return;
  ev.preventDefault();
  if (ev.key === "[") goBack(); else goForward();
});

// ⌘1–⌘8 (Ctrl+1–8 elsewhere) open the list's pages in order, ⌘9 the code of every project
// and ⌘, the settings. Editors and terminals keep the keys while they have focus.
window.addEventListener("keydown", (ev) => {
  if (!(ev.metaKey || ev.ctrlKey) || ev.shiftKey || ev.altKey || !/^[1-9,]$/.test(ev.key)) return;
  if (ev.target instanceof Element && ev.target.closest(".monaco-editor, .xterm, iframe")) return;
  if (ev.key === ",") { ev.preventDefault(); showSection("settings"); return; }
  if (showPillAt(Number(ev.key) - 1)) ev.preventDefault();
});

// Desk first: while the owner types or moves the mouse here, approval alerts
// wait before reaching the phone. Reported at most every 15 s, only while focused.
let presenceAt = 0;
function reportPresence() {
  if (!document.hasFocus() || Date.now() - presenceAt < 15_000) return;
  presenceAt = Date.now();
  fetch("/api/presence", { method: "POST", headers: { "Content-Type": "application/json", "X-Phren-Desktop": "1" }, body: "{}" }).catch(() => {});
}
for (const type of ["keydown", "pointerdown", "pointermove", "wheel"]) window.addEventListener(type, reportPresence, { passive: true, capture: true });

// Push-to-talk (hold F5) speaks to the conductor from anywhere in the app.
import("./chat/talk.js").then(({ installPushToTalk }) => installPushToTalk({
  conductor() {
    const row = store.sessions().find(({ child }) => child.role === "conductor");
    return row ? { computer: row.computer, target: row.child.target } : null;
  },
  // hookPost rejects on a non-2xx answer, so talk.js shows its failure toast.
  send: (computer, target, text) => hookPost(computer, "/v1/prompt", { target, text, deliveryId: crypto.randomUUID() }),
})).catch(() => {});

// Give the first screen a paint before warming the shared editor.
requestAnimationFrame(() => {
  if (window.requestIdleCallback) window.requestIdleCallback(warmEditor, { timeout: 5000 });
  else setTimeout(warmEditor, 1000);
});
