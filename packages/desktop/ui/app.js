// Phren desktop's UI entry: the titlebar, the section registry and the
// overview store. Sections live in ./sections, shared plumbing in ./shell.
import { el } from "./dom.js";
import { renderComputerCount } from "./shell/titlebar.js";
import { installKeys } from "./keys.js";
import { hookPost } from "./api.js";
import { confirmEditorQuit, warmEditor } from "./editor.js";
import { connectStore, store } from "./shell/store.js";
import { canGoBack, canGoForward, currentSection, goBack, goForward, installSections, onSectionChange, onTrailChange, registerSection, sectionHandle, sectionLabel, setSectionBadge, showPillAt, showSection } from "./shell/sections.js";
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
import { mountCode } from "./sections/code.js";
import "./shell/launch.js"; // registers "New agent…" in the palette
import "./chat/find-command.js"; // registers "Find in chat" in the palette
import "./chat/export-command.js"; // registers "Copy / Save chat as Markdown" in the palette
import { registerPauseCommand } from "./shell/pause-all.js";
registerPauseCommand();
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
import { startWarm } from "./shell/warm.js";

// The Electron shell exposes window.phrenDesktop; in a browser it is absent.
const shell = window.phrenDesktop;
shell?.onBeforeQuit?.(confirmEditorQuit);
void initTheme();
if (shell) document.documentElement.classList.add("electron", `platform-${shell.platform}`);

const countEl = document.getElementById("conn-count");
const needsEl = document.getElementById("needs-pill");

const agents = () => sectionHandle("agents");
const openSession = (computer, child) => { showSection("agents"); agents().openSession(computer, child); };

const GEAR = '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Zm0 4.2a1.4 1.4 0 1 1 0-2.8 1.4 1.4 0 0 1 0 2.8Zm6.1-2.3-1.2-.2a5 5 0 0 0-.5-1.2l.7-1a.7.7 0 0 0-.1-.9l-.8-.8a.7.7 0 0 0-.9-.1l-1 .7a5 5 0 0 0-1.2-.5L8.9 1.9A.7.7 0 0 0 8.2 1.3H7.8a.7.7 0 0 0-.7.6l-.2 1.2a5 5 0 0 0-1.2.5l-1-.7a.7.7 0 0 0-.9.1l-.8.8a.7.7 0 0 0-.1.9l.7 1a5 5 0 0 0-.5 1.2l-1.2.2a.7.7 0 0 0-.6.7v.4c0 .3.3.6.6.7l1.2.2c.1.4.3.8.5 1.2l-.7 1a.7.7 0 0 0 .1.9l.8.8c.2.2.6.3.9.1l1-.7c.4.2.8.4 1.2.5l.2 1.2c.1.3.4.6.7.6h.4c.3 0 .6-.3.7-.6l.2-1.2c.4-.1.8-.3 1.2-.5l1 .7c.3.2.7.1.9-.1l.8-.8c.2-.2.3-.6.1-.9l-.7-1c.2-.4.4-.8.5-1.2l1.2-.2c.3-.1.6-.4.6-.7v-.4a.7.7 0 0 0-.6-.7Z"/></svg>';
registerSection("home", { label: "Home", order: 10, badge: true, mount: (el) => mountHome(el, {
  openSession,
  openPulls(computer, child) { showSection("agents"); agents().openPulls(computer, child); },
}) });
registerSection("agents", { label: "Agents", order: 20, mount: (el) => mountAgents(el) });
registerSection("review", { label: "Review", order: 22, readAhead: true, mount: (el) => mountReview(el) });
registerSection("conductor", { label: "Conductor", order: 70, group: "fleet", groupLabel: "Fleet", readAhead: true, mount: (el) => mountConductor(el) });
registerSection("projects", { label: "Projects", order: 30, group: "work", groupLabel: "Projects", readAhead: true, mount: (el) => mountProjects(el) });
registerSection("forge", { label: "CI", order: 48, group: "work", mount: (el) => mountForge(el) });
registerSection("memory", { label: "Memory", order: 45, group: "work", readAhead: true, mount: (el) => mountMemory(el) });
registerSection("code", { label: "Code", order: 47, group: "work", readAhead: true, mount: (el) => mountCode(el) });
registerSection("schedules", { label: "Schedules", order: 72, group: "fleet", readAhead: true, mount: (el) => mountSchedules(el) });
registerSection("previews", { label: "Previews", order: 74, group: "fleet", mount: (el) => mountPreviews(el) });
registerSection("studio", { label: "Studio", order: 74.5, group: "fleet", mount: (el) => mountStudio(el) });
registerSection("browsers", { label: "Browsers", order: 75, group: "fleet", mount: (el) => mountBrowsers(el) });
registerSection("settings", { label: "Settings", order: 90, icon: GEAR, mount: (el) => mountSettings(el) });

installSections(document.getElementById("section-pills"), document.getElementById("sections"), {
  sub: document.getElementById("section-sub"),
  icons: document.getElementById("section-icons"),
});
mountUsageRings(document.getElementById("usage-rings"));

// Titlebar status: computers online and the needs-you count, redrawn when they change.
let needsShown = null;
store.subscribe((merged) => {
  const computers = merged?.computers ?? [];
  renderComputerCount(countEl, computers);
  const needs = store.needsYou().length;
  if (needs === needsShown) return;
  needsShown = needs;
  needsEl.hidden = !needs;
  const needsLabel = `${needs} need${needs === 1 ? "s" : ""} you`;
  needsEl.replaceChildren(el("span", "", String(needs)), el("span", "status-long", ` need${needs === 1 ? "s" : ""} you`));
  needsEl.title = needsLabel;
  needsEl.setAttribute("aria-label", needsLabel);
  setSectionBadge("home", needs);
});
needsEl.addEventListener("click", () => {
  const [first] = store.needsYou();
  if (first) openSession(first.computer, first.child);
});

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
startUpdateChip(shell, document.getElementById("usage-rings"));
startWarm();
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

// Back and forward through visited sections: the titlebar arrows and ⌘[ / ⌘].
const backBtn = document.getElementById("nav-back");
const forwardBtn = document.getElementById("nav-forward");
function syncArrows() { backBtn.disabled = !canGoBack(); forwardBtn.disabled = !canGoForward(); }
backBtn.addEventListener("click", goBack);
forwardBtn.addEventListener("click", goForward);
onTrailChange(syncArrows);
syncArrows();
window.addEventListener("keydown", (ev) => {
  if (!(ev.metaKey || ev.ctrlKey) || ev.shiftKey || ev.altKey || (ev.key !== "[" && ev.key !== "]")) return;
  // Editors and terminals keep ⌘[ / ⌘] (outdent and indent).
  if (ev.target instanceof Element && ev.target.closest("input, textarea, [contenteditable], .monaco-editor, .xterm, iframe")) return;
  ev.preventDefault();
  if (ev.key === "[") goBack(); else goForward();
});

// ⌘1–⌘9 (Ctrl+1–9 elsewhere) open the titlebar's pills in order. Editors and
// terminals keep the keys while they have focus.
window.addEventListener("keydown", (ev) => {
  if (!(ev.metaKey || ev.ctrlKey) || ev.shiftKey || ev.altKey || !/^[1-9]$/.test(ev.key)) return;
  if (ev.target instanceof Element && ev.target.closest(".monaco-editor, .xterm, iframe")) return;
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
