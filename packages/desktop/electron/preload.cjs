const { contextBridge, ipcRenderer } = require("electron");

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
});
