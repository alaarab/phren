// Electron shell: spawn the daemon and show its UI in a BrowserWindow. From
// a checkout the daemon runs on the system Node; the installed app runs it on
// Electron's own Node (ELECTRON_RUN_AS_NODE), which loads node-pty's N-API
// binary too, so an install needs no Node of its own.
import { app, BrowserWindow, Menu, Notification, Tray, WebContentsView, ClipboardItem, clipboard, dialog, globalShortcut, ipcMain, nativeImage, nativeTheme, screen, session, shell } from "electron";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import os, { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runUpdateAction, startUpdates } from "./updates.js";
import { createPageState } from "./page-state.js";
import { readShellState, saveShellState } from "./shell-state.js";
import { parseStudioAddress, studioProxy, studioRequestAllowed, tailscaleIsUp } from "./studio-address.js";
import { askStudio, createStudioView, scaleBounds, STUDIO_OFF, studioRequestPasses, studioWholeFile } from "./studio-view.js";
import { readWindowState, restoredBounds, trackWindowState } from "./window-state.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const daemonPath = path.resolve(here, "../dist/src/main.js");
const urlPattern = /^Phren desktop: (http:\/\/(?:localhost|127\.0\.0\.1):\d+\/\?token=[0-9a-f]+)$/;

// How long a painted window waits for the UI to apply its theme before it is shown anyway.
const THEME_WAIT_MS = 1500;

let mainWindow = null;
let appOrigin = null;
let reveal = null;
let daemon = null;
let daemonExited = false;
let daemonStderr = "";
let quitting = false;
let quitRequest = null;
let restartTimer = null;
let quitId = 0;
let editorWindow = null;
let summonKey = null;
let tray = null;
let studio = null;
let studioSession = null;
/** The addresses that Settings is testing right now. */
const studioProbes = [];
const STUDIO_PARTITION = "phren-studio";
// Shown notifications, kept until used so their handlers are not collected.
const liveNotes = new Set();

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function errorPage(reason, detail) {
  const pre = detail
    ? `<pre style="white-space:pre-wrap;word-break:break-word;background:#141618;padding:16px;border-radius:10px;font:12px ui-monospace,Menlo,monospace">${escapeHtml(detail)}</pre>`
    : "";
  const html = `<!doctype html><meta charset="utf-8"><title>Phren could not start</title>` +
    `<body style="margin:0;background:#1E1E1E;color:#ECEDEE;font-family:system-ui,-apple-system,sans-serif;padding:32px">` +
    `<h1 style="font-size:20px;margin:0 0 12px">Phren could not start</h1>` +
    `<p style="margin:0 0 16px;color:#A4A9B1">${escapeHtml(reason)}</p>${pre}</body>`;
  return "data:text/html;charset=utf-8," + encodeURIComponent(html);
}

const shellStateFile = () => path.join(app.getPath("userData"), "shell-state.json");
let pageState = null;

function baseWindowOptions() {
  return {
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: pageState?.initialBackground(nativeTheme.shouldUseDarkColors)
      ?? readShellState(shellStateFile()).background ?? "#1E1E1E",
    show: false,
    title: "Phren",
    // The app has its own title bar. On a Mac the window buttons sit inside it; elsewhere the menu
    // bar stays out of the way above it until Alt is pressed (its shortcuts keep working).
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 14 } }
      : { autoHideMenuBar: true }),
  };
}

/** Show `win` once: when it has painted and, for the app's own page, applied
 * its theme (`phren:background`), so it never opens in the default colours and
 * then changes. An error page has no theme to wait for. */
function showOnReady(win, { themed = false, maximized = false } = {}) {
  let painted = false;
  let themeApplied = !themed;
  let shown = false;
  let timer = null;
  const show = () => {
    clearTimeout(timer);
    if (shown || win.isDestroyed()) return;
    shown = true;
    // Maximized just before it is shown, so it never appears at its smaller size first.
    if (maximized) win.maximize();
    win.show();
  };
  const settle = () => { if (painted && themeApplied) show(); };
  win.once("ready-to-show", () => {
    painted = true;
    if (!themeApplied) timer = setTimeout(show, THEME_WAIT_MS);
    settle();
  });
  reveal = () => { themeApplied = true; settle(); };
  // With the menu bar icon on, closing the window on a Mac hides it: the UI
  // keeps watching who needs you, and the icon or the Dock brings it back.
  win.on("close", (event) => {
    if (process.platform === "darwin" && tray && !quitting) {
      event.preventDefault();
      win.hide();
    } else if (themed && !quitting) {
      event.preventDefault();
      requestQuit();
    }
  });
  win.on("closed", () => {
    closeStudioView();
    if (mainWindow === win) mainWindow = null;
    if (editorWindow === win) {
      editorWindow = null;
      clearTimeout(restartTimer);
      clearTimeout(quitRequest?.timer);
      quitRequest = null;
      killDaemon();
      daemon = null;
    }
  });
  win.on("unresponsive", () => {
    if (editorWindow === win) quitRequest?.fallback();
  });
  if (themed) editorWindow = win;
  mainWindow = win;
  return win;
}

function sameOrigin(candidate, origin) {
  try {
    return new URL(candidate).origin === origin;
  } catch {
    return false;
  }
}

/** Subframes may only navigate within the app's localhost family or to about:blank. */
function allowedSubframe(target, port) {
  if (target === "about:blank") return true;
  try {
    const parsed = new URL(target);
    if (parsed.protocol !== "http:") return false;
    // Web previews: the daemon's relay ports, each named <secret>.localhost (another host
    // than the app's localhost, so they never see its cookie). They navigate freely inside
    // their frame.
    if (/^[0-9a-f]{32}\.localhost$/.test(parsed.hostname) && parsed.port && parsed.port !== port) return true;
    return parsed.port === port && (parsed.hostname === "localhost" || parsed.hostname.endsWith(".localhost"));
  } catch {
    return false;
  }
}

function createWindow(url) {
  // The window comes back where it was left, at the size it was left.
  const base = baseWindowOptions();
  const stateFile = path.join(app.getPath("userData"), "window-state.json");
  const placed = restoredBounds(readWindowState(stateFile), screen.getAllDisplays().map((display) => display.workArea), base);
  const win = new BrowserWindow({
    ...base,
    ...placed.bounds,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(here, "preload.cjs"),
      additionalArguments: [`--phren-desktop-version=${app.getVersion()}`],
    },
  });
  const origin = new URL(url).origin;
  const port = new URL(url).port;
  win.webContents.on("will-prevent-unload", (event) => {
    // After the editor agreed, a preview's beforeunload cannot veto shutdown.
    if (quitting) event.preventDefault();
  });
  win.webContents.on("will-navigate", (details) => {
    if (!sameOrigin(details.url, origin)) details.preventDefault();
  });
  win.webContents.on("will-frame-navigate", (details) => {
    if (details.isMainFrame) {
      if (!sameOrigin(details.url, origin)) details.preventDefault();
    } else if (!sameOrigin(details.url, origin) && !allowedSubframe(details.url, port)) {
      details.preventDefault();
    }
  });
  win.webContents.on("did-start-navigation", (details) => {
    // The new page opens Studio again and finds its view, with the work in it.
    if (details.isMainFrame && !details.isSameDocument) studio?.hide();
  });
  win.webContents.on("render-process-gone", () => studio?.hide());
  win.webContents.on("destroyed", () => closeStudioView());
  win.webContents.setWindowOpenHandler((details) => {
    const referrer = details.referrer && details.referrer.url;
    if (/^https?:\/\//.test(details.url) && referrer && sameOrigin(referrer, origin)) {
      shell.openExternal(details.url);
    }
    return { action: "deny" };
  });
  trackWindowState(win, stateFile);
  win.loadURL(url);
  return showOnReady(win, { themed: true, maximized: placed.maximized });
}

function createErrorWindow(reason, detail) {
  const win = new BrowserWindow(baseWindowOptions());
  win.loadURL(errorPage(reason, detail));
  return showOnReady(win);
}

// Close, Quit and Restart all need the same decision while the Hook can still
// save. Keep startup error windows (which have no preload) out of this path.
function requestQuit(install) {
  if (quitting || quitRequest) return;
  const win = editorWindow;
  if (!win || win.isDestroyed()) { if (install) install(); else app.quit(); return; }
  const id = ++quitId;
  const fallback = () => {
    if (quitRequest?.id !== id) return;
    clearTimeout(quitRequest.timer);
    const choice = dialog.showMessageBoxSync({
      type: "warning", message: "Phren isn't responding. Quit anyway?",
      detail: "Unsaved changes will be lost.",
      buttons: ["Cancel", "Quit anyway"], defaultId: 0, cancelId: 0,
    });
    finishQuit(id, choice === 1, true);
    if (choice === 1 && !win.isDestroyed()) win.destroy();
  };
  quitRequest = { id, install, fallback, timer: setTimeout(fallback, 5000) };
  try { win.webContents.send("phren:quit-request", id, Date.now() + 5000); }
  catch { fallback(); }
}

/** `anyway` when the person let everything unsaved go already. */
function finishQuit(id, answer, anyway = false) {
  const request = quitRequest;
  if (!request || request.id !== id) return;
  clearTimeout(request.timer);
  if (answer === "error") { request.fallback(); return; }
  if (answer === "pending") {
    // The renderer answered. Bring a hidden window forward for its question
    // and allow time for the owner's decision and remote writes.
    showWindow();
    request.timer = setTimeout(request.fallback, 190_000);
    return;
  }
  if (answer === true && studio && !anyway) {
    // The app itself may go. The request stays open while Studio is asked, so that nothing asks twice.
    void studio.leave().then((left) => {
      if (quitRequest !== request) return;
      quitRequest = null;
      if (left) quitNow(id, request);
    });
    return;
  }
  quitRequest = null;
  if (answer === true) quitNow(id, request);
}

function quitNow(id, request) {
  quitting = true;
  if (!request.install) { app.quit(); return; }

  // quitAndInstall can report an error without ever asking Electron to quit.
  // Keep this authorization valid only while the approved window is frozen.
  const win = editorWindow;
  const failed = () => {
    if (editorWindow !== win || quitId !== id || !quitting) return;
    clearTimeout(restartTimer);
    quitting = false;
    win.setEnabled(true);
  };
  win.setEnabled(false);
  restartTimer = setTimeout(failed, 30_000);
  try { request.install(failed); }
  catch { failed(); }
}

function findNode() {
  if (app.isPackaged) return Promise.resolve(process.execPath);
  if (process.env.PHREN_NODE) return Promise.resolve(process.env.PHREN_NODE);
  const candidates = [
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    path.join(homedir(), ".local/share/mise/shims/node"),
    path.join(homedir(), ".volta/bin/node"),
    "/usr/bin/node",
  ];
  const found = candidates.find((p) => existsSync(p));
  if (found) return Promise.resolve(found);
  return loginShellNode();
}

function loginShellNode() {
  const shell = process.env.SHELL || "/bin/zsh";
  return new Promise((resolve) => {
    const child = spawn(shell, ["-lc", "command -v node"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.on("error", () => resolve(null));
    child.on("close", () => {
      const first = out.split("\n").map((s) => s.trim()).find(Boolean);
      resolve(first || null);
    });
  });
}

/** An app started from the Dock gets a bare PATH; the daemon still needs ssh,
 * herdr and tmux, so put node's own folder and the usual tool folders first.
 * Not on Windows: there "/bin" means C:\bin, which any local user may create,
 * so a planted ssh.exe or wsl.exe would run as the owner. */
function daemonPath_(nodePath) {
  const nodeDir = app.isPackaged ? [] : [path.dirname(nodePath)];
  const unixDirs = process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", path.join(homedir(), ".local/bin"), "/usr/bin", "/bin"];
  const extra = [...nodeDir, ...unixDirs];
  const current = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  return [...new Set([...extra, ...current])].join(path.delimiter);
}

function spawnDaemon(nodePath) {
  return new Promise((resolve, reject) => {
    const token = randomBytes(24).toString("hex");
    const child = spawn(nodePath, [daemonPath], {
      env: {
        ...process.env,
        PATH: daemonPath_(nodePath),
        PHREN_DESKTOP_PORT: "0",
        // The same port as last time when it is free: settings, drafts and open
        // tabs are in localStorage, and another port is another origin, filled
        // from the copy in page-state.js.
        PHREN_DESKTOP_PREFER_PORT: String(readShellState(shellStateFile()).port ?? ""),
        // The token goes over fd 3 (pipe), never the environment, so a child
        // process cannot read it by dumping env.
        PHREN_DESKTOP_TOKEN_FD: "3",
        // The daemon drops this at startup so its terminals do not inherit it.
        ...(app.isPackaged ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
      },
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    daemon = child;
    child.stdio[3]?.end(token);
    daemonStderr = "";
    let settled = false;
    let buffer = "";
    const fail = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(reason);
    };
    const timer = setTimeout(() => fail(new Error("Timed out after 20 s waiting for the daemon")), 20000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trimEnd();
        buffer = buffer.slice(nl + 1);
        const match = line.match(urlPattern);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(match[1]);
        }
      }
    });
    // Keep only the tail for the error page.
    child.stderr.on("data", (chunk) => {
      daemonStderr = (daemonStderr + chunk).slice(-4096);
    });
    child.on("error", (err) => fail(err));
    child.on("exit", (code) => {
      daemonExited = true;
      if (!settled) {
        fail(new Error(`The daemon exited before it was ready (code ${code ?? "unknown"})`));
      } else if (!quitting && editorWindow && !editorWindow.isDestroyed()) {
        // Keep the live page and its editor buffers available for copying.
        void dialog.showMessageBox(editorWindow, {
          type: "error", message: "The daemon stopped.",
          detail: "Copy any unsaved changes before restarting Phren.",
        });
      }
    });
  });
}

function killDaemon() {
  // The child itself, not the global: the caller may drop the handle next.
  const child = daemon;
  if (!child || daemonExited) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }, 3000);
  timer.unref?.();
}

function buildMenu() {
  const template = [];
  if (process.platform === "darwin") template.push({ role: "appMenu" });
  // Electron's viewMenu also installs Reload and Force Reload accelerators.
  template.push({ role: "editMenu" }, { label: "View", submenu: [
    { role: "toggleDevTools" }, { type: "separator" },
    { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
    { type: "separator" }, { role: "togglefullscreen" },
  ] }, { role: "windowMenu" });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function getStudioSession() {
  if (studioSession) return studioSession;
  const created = session.fromPartition(STUDIO_PARTITION);
  created.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  created.setPermissionCheckHandler(() => false);
  created.webRequest.onBeforeRequest((details, callback) => {
    const origins = { origin: studio?.origin(), probes: studioProbes };
    studioRequestPasses(details, origins, (host) => created.resolveHost(host), tailscaleUp)
      .then((passes) => callback({ cancel: !passes }), () => callback({ cancel: true }));
  });
  created.on("will-download", (event, item) => {
    let allowed = false;
    const expected = studio?.origin();
    if (expected) {
      try {
        const initiator = typeof item.getInitiatorOrigin === "function" ? item.getInitiatorOrigin() : "";
        allowed = initiator ? new URL(initiator).origin === expected : new URL(item.getURL()).origin === expected;
      } catch { allowed = false; }
    }
    // Leaving savePath unset keeps Electron's own save dialog.
    if (!allowed) event.preventDefault();
  });
  studioSession = created;
  return created;
}

/** Studio's document URL: its origin over http, never a blob or data document. */
function studioDocumentAllowed(url, origin, isMainFrame = true) {
  if (!studioRequestAllowed(url, origin)) return false;
  if (isMainFrame) {
    try {
      const protocol = new URL(url).protocol;
      if (protocol === "blob:" || protocol === "data:") return false;
    } catch { return false; }
  }
  return true;
}

function createStudioWebContentsView(origin) {
  getStudioSession();
  const view = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      partition: STUDIO_PARTITION,
    },
  });
  const wc = view.webContents;
  wc.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-attach-webview", (event) => event.preventDefault());
  wc.on("will-navigate", (details) => {
    if (!studioDocumentAllowed(details.url, origin, true)) details.preventDefault();
  });
  wc.on("will-frame-navigate", (details) => {
    if (!studioDocumentAllowed(details.url, origin, details.isMainFrame ?? true)) details.preventDefault();
  });
  wc.on("will-redirect", (details) => {
    if (!studioDocumentAllowed(details.url, origin, details.isMainFrame ?? true)) details.preventDefault();
  });
  const win = mainWindow;
  wc.on("context-menu", (_event, at) => {
    if (at.mediaType !== "image" || !at.srcURL || !win || win.isDestroyed()) return;
    const whole = studioWholeFile(at.srcURL), small = whole !== at.srcURL;
    const click = { x: at.x, y: at.y, button: "left", clickCount: 1 };
    Menu.buildFromTemplate([
      ...(small ? [{ label: "Open", click: () => { wc.sendInputEvent({ type: "mouseDown", ...click }); wc.sendInputEvent({ type: "mouseUp", ...click }); } }] : []),
      { label: "Copy picture", click: () => void copyStudioPicture(wc, whole, at) },
      { label: "Save as\u2026", click: () => wc.downloadURL(whole) },
    ]).popup({ window: win });
  });
  if (win && !win.isDestroyed()) win.contentView.addChildView(view);
  view.remove = () => {
    try {
      if (win && !win.isDestroyed()) win.contentView.removeChildView(view);
    } catch { /* the window or view is already gone */ }
  };
  return view;
}

/** The whole picture, not the small one of the list. What the clipboard cannot take as a file is copied as it is drawn. */
async function copyStudioPicture(wc, url, at) {
  const bytes = await getStudioSession().fetch(url).then(async (r) => (r.ok ? Buffer.from(await r.arrayBuffer()) : null)).catch(() => null);
  const picture = bytes && nativeImage.createFromBuffer(bytes);
  try {
    if (!picture || picture.isEmpty()) throw new Error("Not a picture the clipboard takes");
    await clipboard.write([new ClipboardItem({ "image/png": new Blob([picture.toPNG()], { type: "image/png" }) })]);
  } catch { if (!wc.isDestroyed()) wc.copyImageAt(at.x, at.y); }
}

function emitStudioState(state) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send("phren:studio-state", state); } catch { /* closing */ }
  }
}

/** Read through `os`, so that a test can say what this computer's network looks like. */
const tailscaleUp = () => tailscaleIsUp(os.networkInterfaces());

const closeOffStudio = () => getStudioSession().setProxy(studioProxy([studio?.origin(), ...studioProbes]));

/** Whether unsaved work in Studio may go. Electron wants the answer before the page unloads, so this waits. */
const confirmStudioLeave = () => askAboutStudio(["Stay", "Leave"], "Studio has unsaved work.", "If you leave the page, that work is lost.");
const confirmStudioHung = () => askAboutStudio(["Wait", "Close anyway"], "Studio is not responding. Close anyway?", "Unsaved work in it is lost.");

function askAboutStudio(buttons, message, detail) {
  const options = { type: "warning", buttons, defaultId: 0, cancelId: 0, noLink: true, message, detail };
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  // Quit from the menu bar can come while the window is hidden.
  if (win && !win.isVisible()) showWindow();
  return (win ? dialog.showMessageBoxSync(win, options) : dialog.showMessageBoxSync(options)) === 1;
}

/** The question to /api comes before every page, so the session is closed off by then. */
const studioFetch = async (url, options) => {
  await closeOffStudio();
  return getStudioSession().fetch(url, options);
};

function getStudio() {
  if (!studio) {
    studio = createStudioView({
      createView: (origin) => createStudioWebContentsView(origin),
      request: studioFetch,
      resolveHost: (host) => getStudioSession().resolveHost(host),
      onState: (state) => emitStudioState(state),
      tailscaleUp,
      confirmLeave: confirmStudioLeave,
      confirmHung: confirmStudioHung,
      focusApp: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.focus(); },
      contentSize: () => {
        if (!mainWindow || mainWindow.isDestroyed()) return null;
        const [width, height] = mainWindow.getContentSize();
        return { width, height };
      },
    });
  }
  return studio;
}

function closeStudioView() {
  if (studio) {
    studio.close();
    studio = null;
  }
}

function studioZoomFactor() {
  if (!mainWindow || mainWindow.isDestroyed()) return 1;
  try { return mainWindow.webContents.getZoomFactor(); } catch { return 1; }
}

async function testStudioAddress(address) {
  let origin;
  try {
    ({ origin } = parseStudioAddress(address));
  } catch (error) {
    return { ok: false, message: error.message };
  }
  if (!tailscaleUp()) return { ok: false, message: STUDIO_OFF };
  studioProbes.push(origin);
  try {
    return await askStudio(origin, studioFetch);
  } finally {
    // Only this test's own entry: another one of the same address may still run.
    studioProbes.splice(studioProbes.indexOf(origin), 1);
    void closeOffStudio();
  }
}

function registerIpc() {
  const fromMainWindow = (event) =>
    mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
  ipcMain.on("phren:quit-reply", (event, id, answer) => {
    if (fromMainWindow(event)) finishQuit(id, answer);
  });
  ipcMain.on("phren:badge", (event, n) => {
    if (!fromMainWindow(event) || !Number.isInteger(n) || n < 0 || n > 999) return;
    app.setBadgeCount(n);
  });
  pageState = createPageState(path.join(app.getPath("userData"), "page-state.json"));
  /** The origin of the app's own page when it is the one asking. */
  const pageOrigin = (event) => {
    if (!fromMainWindow(event) || event.senderFrame !== event.sender.mainFrame || !appOrigin) return null;
    return sameOrigin(event.senderFrame.url, appOrigin) ? appOrigin : null;
  };
  // Answered before the page's first script runs, so it starts with its settings.
  ipcMain.on("phren:page-state", (event) => {
    const origin = pageOrigin(event);
    event.returnValue = origin ? pageState.entriesFor(origin) : null;
  });
  ipcMain.on("phren:save-page-state", (event, entries) => {
    const origin = pageOrigin(event);
    const valid = entries && typeof entries === "object" && Object.values(entries).every((value) => typeof value === "string");
    event.returnValue = !!origin && !!valid && pageState.save(origin, entries, {
      usual: new URL(origin).port === String(readShellState(shellStateFile()).port),
    });
  });
  ipcMain.on("phren:background", (event, color) => {
    if (!fromMainWindow(event) || typeof color !== "string" || !/^#[0-9a-f]{6}$/.test(color)) return;
    mainWindow.setBackgroundColor(color);
    saveShellState(shellStateFile(), { background: color });
    reveal?.();
  });
  ipcMain.on("phren:notify", (event, payload) => {
    if (!fromMainWindow(event)) return;
    const title = String(payload?.title ?? "").slice(0, 120);
    const body = String(payload?.body ?? "").slice(0, 300);
    // A session's key: clicking opens it; a waiting agent's takes a reply (macOS only).
    const key = typeof payload?.key === "string" ? payload.key.slice(0, 200) : "";
    const binding = payload?.binding;
    const reply = !!binding && !!key && payload?.reply === true && process.platform === "darwin";
    const note = new Notification({ title, body, ...(reply ? { hasReply: true, replyPlaceholder: "Reply to the agent" } : {}) });
    const done = () => liveNotes.delete(note);
    note.on("click", () => {
      done();
      if (showWindow() && key) mainWindow.webContents.send("phren:open-session", key);
    });
    note.on("reply", (details, legacy) => {
      done();
      const text = String(details?.reply ?? legacy ?? "").trim().slice(0, 8000);
      if (text && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("phren:reply", { key, text, binding });
    });
    note.on("close", done);
    liveNotes.add(note);
    if (liveNotes.size > 50) liveNotes.delete(liveNotes.values().next().value);
    note.show();
  });
  ipcMain.on("phren:update-action", (event, kind) => {
    if (fromMainWindow(event) && (kind === "restart" || kind === "download")) runUpdateAction(kind);
  });
  ipcMain.on("phren:tray", (event, state) => {
    if (fromMainWindow(event)) updateTray(state);
  });
  // Before a private chat: a crash of any of the app's processes writes no image of its memory to disk.
  ipcMain.handle("phren:private-chat", async (event) => {
    if (!pageOrigin(event)) return false;
    const { noCrashImageOf, ownProcesses } = await import("@phren/cli/bridge/crash-image");
    // Those Electron does not list too: a window process that comes later is born from one of them.
    return noCrashImageOf([...new Set([process.pid, ...await ownProcesses(), ...app.getAppMetrics().map((metric) => metric.pid)])]);
  });
  ipcMain.handle("phren:summon-key", (event, accel) => {
    if (!fromMainWindow(event) || typeof accel !== "string" || accel.length > 64) return false;
    return setSummon(accel);
  });
  const isStudioBounds = (bounds) =>
    !!bounds && typeof bounds === "object" &&
    ["x", "y", "width", "height"].every((key) => typeof bounds[key] === "number" && Number.isFinite(bounds[key]));
  ipcMain.on("phren:studio-open", (event, address, bounds) => {
    if (!pageOrigin(event) || typeof address !== "string" || !isStudioBounds(bounds)) return;
    void getStudio().open(address, scaleBounds(bounds, studioZoomFactor()));
  });
  ipcMain.on("phren:studio-bounds", (event, bounds) => {
    if (!pageOrigin(event) || !isStudioBounds(bounds)) return;
    studio?.setBounds(scaleBounds(bounds, studioZoomFactor()));
  });
  ipcMain.on("phren:studio-hide", (event, covered) => {
    if (!pageOrigin(event)) return;
    studio?.hide(covered === true);
  });
  ipcMain.on("phren:studio-show", (event, mayFocus) => {
    if (!pageOrigin(event)) return;
    studio?.show(mayFocus === true);
  });
  ipcMain.on("phren:studio-reload", (event) => {
    if (!pageOrigin(event)) return;
    studio?.reload();
  });
  ipcMain.on("phren:studio-close", (event) => {
    if (!pageOrigin(event)) return;
    void studio?.leave();
  });
  ipcMain.handle("phren:studio-test", (event, address) => {
    if (!pageOrigin(event) || typeof address !== "string") return null;
    return testStudioAddress(address);
  });
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  app.focus({ steal: true });
  mainWindow.focus();
  return true;
}

/** The summon hotkey: bring the window to the front and tell the UI to open ⌘K. */
function summon() {
  if (showWindow()) mainWindow.webContents.send("phren:summon");
}

function trayIcon() {
  const mac = process.platform === "darwin";
  const image = nativeImage.createFromPath(path.join(here, "tray", mac ? "trayTemplate.png" : "tray.png"));
  if (mac) image.setTemplateImage(true);
  return image;
}

const text = (value, max) => String(value ?? "").slice(0, max);

/** The menu bar icon: the needs-you count beside it and, in its menu, each
 * session that needs you; choosing one opens it. The UI sends the rows. */
function updateTray(state) {
  if (!state?.enabled) {
    tray?.destroy();
    tray = null;
    return;
  }
  const mac = process.platform === "darwin";
  if (!tray) {
    tray = new Tray(trayIcon());
    if (!mac) tray.on("click", showWindow);
  }
  const rows = Array.isArray(state.rows) ? state.rows.slice(0, 12) : [];
  const more = Number.isInteger(state.more) && state.more > 0 ? state.more : 0;
  const count = rows.length + more;
  const needs = `${count} need${count === 1 ? "s" : ""} you`;
  if (mac) tray.setTitle(count ? String(count) : "");
  tray.setToolTip(count ? `Phren: ${needs}` : "Phren");
  const items = [{ label: count ? needs : "Nothing needs you", enabled: false }];
  for (const row of rows) {
    const key = text(row?.key, 200);
    const title = text(row?.title, 80);
    const sub = text(row?.sub, 80);
    const open = () => { if (showWindow()) mainWindow.webContents.send("phren:open-session", key); };
    const approval = text(row?.approval, 120);
    const actionId = text(row?.actionId, 200);
    const answer = (decision) => () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("phren:tray-answer", { key, decision, actionId });
    };
    items.push({
      label: mac ? title : `${title} · ${sub}`,
      ...(mac ? { sublabel: sub } : {}),
      // An approval Home is watching: what it asks, then Allow / Deny without opening the window.
      ...(approval
        ? { submenu: [{ label: approval, enabled: false }, { type: "separator" }, { label: "Allow", click: answer("approve") }, { label: "Deny", click: answer("deny") }, { type: "separator" }, { label: "Open", click: open }] }
        : { click: open }),
    });
  }
  if (more) items.push({ label: `and ${more} more`, enabled: false });
  const newAgent = () => { if (showWindow()) mainWindow.webContents.send("phren:new-agent"); };
  items.push({ type: "separator" }, { label: "New agent…", click: newAgent }, { label: "Open Phren", click: showWindow }, { label: "Quit Phren", role: "quit" });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

/** Replace the summon accelerator; "" turns it off. False when the system refuses it (another app holds it). */
function setSummon(accel) {
  if (summonKey) globalShortcut.unregister(summonKey);
  summonKey = null;
  if (!accel) return true;
  try {
    if (!globalShortcut.register(accel, summon)) return false;
  } catch {
    return false;
  }
  summonKey = accel;
  return true;
}

/** Only the app's own loopback origin (localhost or 127.0.0.1 at its port) is
 * trusted for permissions; every *.localhost subdomain is not. */
function isAppPermissionOrigin(candidate, port) {
  try {
    const parsed = new URL(candidate);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") &&
      parsed.port === port
    );
  } catch {
    return false;
  }
}

function registerPermissions(port) {
  // The app itself may notify, write the clipboard and use the microphone (talk mode);
  // extension frames on *.localhost get none of these.
  const granted = (permission) => permission === "notifications" || permission === "clipboard-sanitized-write" || permission === "media";
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
    callback(granted(permission) && isAppPermissionOrigin(details?.requestingUrl ?? "", port));
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
    return granted(permission) && isAppPermissionOrigin(requestingOrigin, port);
  });
}

/** The daemon starts beside Electron, not after it: neither needs the other. */
async function startDaemon() {
  const nodePath = await findNode();
  return { nodePath, url: nodePath ? await spawnDaemon(nodePath) : null };
}

async function start(starting) {
  try {
    const { nodePath, url } = await starting;
    if (!nodePath) {
      createErrorWindow("Node.js was not found. Install Node or set PHREN_NODE.", "");
      return;
    }
    if (daemonExited) throw new Error("The daemon stopped.");
    const { port, origin } = new URL(url);
    appOrigin = origin;
    registerPermissions(port);
    // Kept when another program had it this time: the next launch asks for it again.
    if (readShellState(shellStateFile()).port === null) saveShellState(shellStateFile(), { port: Number(port) });
    createWindow(url);
    startUpdates({
      app, dialog, shell,
      requestRestart: requestQuit,
      parentWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
      // The titlebar's update chip; false (no window) falls back to a dialog.
      showInUi: (state) => {
        if (!mainWindow || mainWindow.isDestroyed()) return false;
        const { webContents } = mainWindow;
        // A check that answers before the page has loaded waits for it, or the chip never hears.
        if (webContents.isLoading()) webContents.once("did-finish-load", () => webContents.send("phren:update", state));
        else webContents.send("phren:update", state);
        return true;
      },
    });
  } catch (err) {
    createErrorWindow(err.message, daemonStderr);
    // A daemon that never reported ready is still running: stop it (SIGTERM,
    // then SIGKILL) and wait for its exit before letting go of it, or it
    // outlives the app.
    const child = daemon;
    if (child && !daemonExited) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      killDaemon();
      await exited;
    }
    daemon = null;
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  const starting = startDaemon();
  starting.catch(() => {}); // start() reports it
  app.on("second-instance", showWindow);
  app.on("window-all-closed", () => app.quit());
  app.on("will-quit", () => {
    globalShortcut.unregisterAll();
    pageState?.flush();
    if (!editorWindow) killDaemon(); // quit during startup, before a window existed
  });
  app.on("activate", showWindow);
  app.on("before-quit", (event) => {
    if (!quitting && editorWindow && !editorWindow.isDestroyed()) {
      event.preventDefault();
      requestQuit();
      return;
    }
    quitting = true;
  });
  app.whenReady().then(() => {
    buildMenu();
    registerIpc();
    start(starting);
  });
}
