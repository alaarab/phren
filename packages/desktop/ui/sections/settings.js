// Settings: one page with every setting, and a list on the left that leads to
// its parts. Each part lives in ./settings/ (Appearance, Notifications, Approvals,
// Keys, Studio, About); Extensions is the extensions host, Release rights the
// Conductor's. What belongs to a computer is on the Computers page.
// The theme picker is filled by app.js into #appearance-themes; notifications
// and the dock badge are read back through notifyEnabled()/badgeEnabled().
import { openExtensions } from "../extensions.js";
import { registerPauseCommand } from "../shell/pause-all.js";
import { button, el, heading } from "./settings/ui.js";
import { buildApprovals } from "./settings/approvals.js";
import { buildKeys } from "./settings/keys.js";
import { buildStudio } from "./settings/studio.js";
import { buildAppearance } from "./settings/appearance.js";
import { buildNotifications } from "./settings/notifications.js";
import { mountConductor } from "./conductor.js";
import { buildAbout } from "./settings/about.js";

export { badgeEnabled, ciNotifyEnabled, notifyEnabled, prNotifyEnabled, recentSwitchEnabled, stallNotifyEnabled, titleChatEnabled } from "./settings/prefs.js";

// The "Pause all agents" palette command is app-wide: register it once, at
// import, so it is there before Settings is ever opened.
registerPauseCommand();

// ------------------------------------------------------------ section
const PAGES = [
  { id: "appearance", label: "Appearance" },
  { id: "notifications", label: "Notifications" },
  { id: "approvals", label: "Approvals" },
  { id: "rights", label: "Release rights" },
  { id: "keys", label: "Keys" },
  { id: "extensions", label: "Extensions" },
  { id: "studio", label: "Studio" },
  { id: "about", label: "About" },
];

export function mountSettings(root) {
  const wrap = el("div", "settings");
  const nav = el("nav", "settings-nav");
  nav.setAttribute("aria-label", "Settings");
  const body = el("div", "settings-body");
  // `.settings` is the size container; the shell inside it is what the narrow-width rules reflow.
  const shell = el("div", "settings-shell");
  shell.append(nav, body);
  wrap.append(shell);
  root.replaceChildren(wrap);

  const panes = new Map();
  for (const def of PAGES) {
    const tab = button(def.label);
    tab.className = "settings-tab";
    tab.dataset.page = def.id;
    tab.addEventListener("click", () => jump(def.id));
    nav.append(tab);
    const page = el("section", `settings-page settings-page-${def.id}`);
    page.dataset.page = def.id;
    body.append(page);
    panes.set(def.id, { tab, page, refresh: null });
  }

  let built = false;
  let current = null;
  let jumped = false; // the list was pressed: its choice stays marked until the page is scrolled by hand

  function mark(id) {
    if (id === current) return;
    current = id;
    for (const [pid, { tab }] of panes) {
      tab.classList.toggle("selected", pid === id);
      if (pid === id) tab.setAttribute("aria-current", "true"); else tab.removeAttribute("aria-current");
    }
    // In the narrow tab row, keep the chosen tab in view.
    panes.get(id).tab.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }

  function jump(id) {
    if (!panes.has(id)) return;
    build();
    jumped = true;
    mark(id);
    panes.get(id).page.scrollIntoView?.({ block: "start" });
  }

  for (const gesture of ["wheel", "touchmove", "pointerdown", "keydown"]) body.addEventListener(gesture, () => { jumped = false; }, { passive: true });
  body.addEventListener("scroll", () => {
    if (jumped) return;
    const top = body.getBoundingClientRect().top + 60;
    let seen = PAGES[0].id;
    for (const [id, { page }] of panes) if (page.getBoundingClientRect().top <= top) seen = id;
    if (body.scrollTop + body.clientHeight >= body.scrollHeight - 2) seen = PAGES.at(-1).id;
    mark(seen);
  }, { passive: true });

  function build() {
    if (built) return false;
    built = true;
    for (const [id, pane] of panes) pane.refresh = BUILDERS[id](pane.page) ?? null;
    return true;
  }

  return {
    // Settings mounted in the background reads nothing; it is built when it is first shown.
    show() { if (!build()) for (const pane of panes.values()) pane.refresh?.(); if (!current) mark(PAGES[0].id); },
    hide() { for (const pane of panes.values()) pane.refresh?.hide?.(); },
    close() { for (const pane of panes.values()) pane.refresh?.close?.(); },
    open(pageId) { jump(pageId); },
  };
}

const BUILDERS = {
  approvals: buildApprovals,
  rights: buildRights,
  keys: buildKeys,
  extensions: buildExtensions,
  studio: buildStudio,
  appearance: buildAppearance,
  notifications: buildNotifications,
  about: buildAbout,
};


// ------------------------------------------------------------ page: Extensions
function buildExtensions(page) {
  const [head] = heading("Extensions");
  const host = el("div", "settings-ext-host");
  page.append(head, host);
  openExtensions(host, {});
  return null;
}

// ------------------------------------------------------------ page: Release rights
function buildRights(page) {
  const [head] = heading("Release rights");
  const parts = ["authority", "grants"].map((only) => {
    const into = el("div", `settings-rights settings-rights-${only}`);
    return { into, handle: mountConductor(into, { only }) };
  });
  page.append(head, parts[0].into, el("div", "settings-group-label", "What the conductor may do"), parts[1].into);
  const refresh = () => { for (const { handle } of parts) handle.show(); };
  refresh.hide = () => { for (const { handle } of parts) handle.hide(); };
  refresh.close = () => { for (const { handle } of parts) handle.destroy(); };
  refresh();
  return refresh;
}
