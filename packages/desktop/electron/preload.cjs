const { contextBridge, ipcRenderer } = require("electron");

// Settings, drafts and open tabs live in localStorage, which belongs to one
// port. When the app had to start at another one, put the shell's copy in before
// any page script runs; keep that copy current while the page is open.
try {
  const entries = () => Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key) ?? ""]));
  // Once per window: after a reload this page's own storage is the newest, even if no copy of it could be written.
  const copied = sessionStorage.getItem("phren.page-state") ? null : ipcRenderer.sendSync("phren:page-state");
  sessionStorage.setItem("phren.page-state", "1");
  const revision = "phren.page-revision";
  const local = Number(localStorage.getItem(revision)) || 0;
  if (copied && (Number(copied[revision]) || 0) >= local) {
    localStorage.clear();
    for (const [key, value] of Object.entries(copied)) localStorage.setItem(key, value);
  }
  // Backing up an unchanged port must not make it newer than edits stranded on another port.
  const initial = entries();
  let saved = JSON.stringify(initial);
  const save = (closing = false) => {
    const now = entries(), text = JSON.stringify(now);
    if (text !== saved) {
      now[revision] = String(Math.max(Date.now(), (Number(now[revision]) || 0) + 1));
      localStorage.setItem(revision, now[revision]);
      saved = JSON.stringify(now);
      if (!closing) ipcRenderer.send("phren:save-page-state", now);
    }
    if (closing) ipcRenderer.sendSync("phren:save-page-state", now);
  };
  ipcRenderer.send("phren:save-page-state", initial);
  setInterval(save, 2000);
  document.addEventListener("visibilitychange", () => save());
  // The window may be closing: wait until the shell has it.
  window.addEventListener("pagehide", () => save(true));
} catch { /* no storage on this page (an error page) */ }

// Tell the shell the theme's background each time the UI applies one (it sets
// the colours on <html>): the window is first shown in it, and the next launch
// starts with it, so a window never opens in another theme's colours.
window.addEventListener("DOMContentLoaded", () => {
  let sent = "";
  const report = () => {
    const channels = getComputedStyle(document.body).backgroundColor.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
    if (!channels) return;
    const color = `#${channels.slice(1).map((n) => Number(n).toString(16).padStart(2, "0")).join("")}`;
    if (color === sent) return;
    sent = color;
    ipcRenderer.send("phren:background", color);
  };
  new MutationObserver(report).observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
  // A saved theme is already on <html> by now (ui/shell/theme-boot.js), and applying the same colours again changes nothing.
  if (document.documentElement.hasAttribute("style")) report();
});

contextBridge.exposeInMainWorld("phrenDesktop", {
  platform: process.platform,
  version: process.argv.find((arg) => arg.startsWith("--phren-desktop-version="))?.slice("--phren-desktop-version=".length),
  setBadge: (n) => ipcRenderer.send("phren:badge", n),
  notify: (title, body, opts) => ipcRenderer.send("phren:notify", { title: String(title), body: String(body), key: opts?.key ? String(opts.key) : "", reply: opts?.reply === true, binding: opts?.binding }),
  onReply: (fn) => ipcRenderer.on("phren:reply", (_event, payload) => fn({ key: String(payload?.key ?? ""), text: String(payload?.text ?? ""), binding: payload?.binding })),
  setSummonKey: (accel) => ipcRenderer.invoke("phren:summon-key", String(accel ?? "")),
  onSummon: (fn) => ipcRenderer.on("phren:summon", () => fn()),
  setTray: (state) => ipcRenderer.send("phren:tray", state),
  onNewAgent: (fn) => ipcRenderer.on("phren:new-agent", () => fn()),
  onTrayAnswer: (fn) => ipcRenderer.on("phren:tray-answer", (_event, answer) => fn({ key: String(answer?.key ?? ""), decision: answer?.decision === "approve" ? "approve" : "deny", actionId: String(answer?.actionId ?? "") })),
  onUpdate: (fn) => ipcRenderer.on("phren:update", (_event, state) => fn(state)),
  updateAction: (kind) => ipcRenderer.send("phren:update-action", String(kind)),
  onBeforeQuit: (fn) => ipcRenderer.on("phren:quit-request", async (_event, id, deadline) => {
    if (Date.now() > deadline) return;
    try {
      const decision = fn();
      if (decision?.then) ipcRenderer.send("phren:quit-reply", id, "pending");
      ipcRenderer.send("phren:quit-reply", id, (await decision) === true);
    } catch {
      ipcRenderer.send("phren:quit-reply", id, "error");
    }
  }),
  onOpenSession: (fn) => ipcRenderer.on("phren:open-session", (_event, key) => fn(String(key))),
  studioOpen: (address, bounds) => ipcRenderer.send("phren:studio-open", String(address ?? ""), bounds),
  studioBounds: (bounds) => ipcRenderer.send("phren:studio-bounds", bounds),
  studioHide: (covered) => ipcRenderer.send("phren:studio-hide", covered === true),
  studioShow: (mayFocus) => ipcRenderer.send("phren:studio-show", mayFocus === true),
  studioReload: () => ipcRenderer.send("phren:studio-reload"),
  studioClose: () => ipcRenderer.send("phren:studio-close"),
  studioTest: (address) => ipcRenderer.invoke("phren:studio-test", String(address ?? "")),
  onStudioState: (fn) => ipcRenderer.on("phren:studio-state", (_event, state) => fn({
    state: state?.state === "ready" || state?.state === "failed" || state?.state === "closed" ? state.state : "opening",
    ...(typeof state?.message === "string" ? { message: state.message } : {}),
  })),
});
