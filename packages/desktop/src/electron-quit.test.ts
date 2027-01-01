import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Drive the shell's actual quit, close, restart and child-exit handlers, without starting Electron.
const ipc = new EventEmitter();
const child = Object.assign(new EventEmitter(), {
  stdout: new EventEmitter(), stderr: new EventEmitter(), stdio: [], kill: vi.fn(),
});
const win = Object.assign(new EventEmitter(), {
  webContents: Object.assign(new EventEmitter(), { send: vi.fn(), setWindowOpenHandler() {} }),
  loadURL: vi.fn(), isDestroyed: () => false, isMinimized: () => false,
  show() {}, focus() {}, restore() {}, destroy: vi.fn(), setEnabled: vi.fn(),
});
const app = Object.assign(new EventEmitter(), {
  requestSingleInstanceLock: () => true, isPackaged: true, getPath: () => ".", getVersion: () => "1",
  whenReady: async () => {}, focus() {}, quit: vi.fn(() => { app.emit("before-quit", event()); }),
});
const dialog = { showMessageBoxSync: vi.fn(), showMessageBox: vi.fn(async () => ({ response: 0 })) };
const event = () => ({ sender: win.webContents, preventDefault: vi.fn() });
const requests = () => win.webContents.send.mock.calls.filter(([name]) => name === "phren:quit-request");
const reply = (answer: boolean | "pending") => ipc.emit("phren:quit-reply", event(), requests().at(-1)?.[1], answer);
const install = vi.fn();
const studio = { open: vi.fn(), close: vi.fn(), hide: vi.fn(), leave: vi.fn(async () => true) };
const buildMenu = vi.fn();

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  for (const source of [ipc, app, win, win.webContents, child, child.stdout, child.stderr]) source.removeAllListeners();
  vi.doMock("electron", () => ({
    app, dialog, nativeTheme: { shouldUseDarkColors: true }, ipcMain: Object.assign(ipc, { handle() {} }),
    BrowserWindow: class { constructor() { return win; } },
    Menu: { buildFromTemplate: buildMenu, setApplicationMenu() {} },
    screen: { getAllDisplays: () => [] },
    session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
    shell: {}, globalShortcut: {}, nativeImage: {}, Notification: class {}, Tray: class {},
  }));
  vi.doMock("node:child_process", () => ({ spawn: () => child }));
  vi.doMock("../electron/window-state.js", () => ({ readWindowState() {}, restoredBounds: () => ({ bounds: {} }), trackWindowState() {} }));
  vi.doMock("../electron/studio-view.js", () => ({ createStudioView: () => studio, scaleBounds: (bounds: unknown) => bounds }));
  vi.doMock("../electron/shell-state.js", () => ({ readShellState: () => ({}), saveShellState() {} }));
  vi.doMock("../electron/updates.js", () => {
    let restart: (run: () => void) => void;
    return {
      startUpdates: (options: { requestRestart: typeof restart }) => { restart = options.requestRestart; },
      runUpdateAction: () => restart(install),
    };
  });
  // @ts-expect-error plain Electron entry point
  await import("../electron/main.js");
  await vi.advanceTimersByTimeAsync(0);
  child.stdout.emit("data", "Phren desktop: http://localhost:4567/?token=abcd\n");
  await vi.advanceTimersByTimeAsync(0);
  expect(win.loadURL).toHaveBeenCalledOnce();
});
afterEach(() => { vi.useRealTimers(); });

it("keeps the daemon alive through cancellation and coalesces quit with close", () => {
  const attempt = event();
  app.emit("before-quit", attempt);
  expect(attempt.preventDefault).toHaveBeenCalledOnce();
  win.emit("close", event());
  expect(requests()).toHaveLength(1);
  reply(false);
  expect(child.kill).not.toHaveBeenCalled();
  expect(app.quit).not.toHaveBeenCalled();
  win.emit("close", event());
  expect(requests()).toHaveLength(2);
  reply(true);
  expect(app.quit).toHaveBeenCalledOnce();
  expect(child.kill).not.toHaveBeenCalled();
  win.emit("closed");
  expect(child.kill).toHaveBeenCalledWith("SIGTERM");
});

it("asks Studio only once the app itself may go, and stays when Studio does", async () => {
  const page = { url: "http://localhost:4567/" };
  Object.assign(win.webContents, { mainFrame: page, getZoomFactor: () => 1 });
  ipc.emit("phren:studio-open", { ...event(), senderFrame: page }, "my-mac.tailnet.ts.net", { x: 0, y: 0, width: 1, height: 1 });
  app.emit("before-quit", event());
  reply(false);
  expect(studio.leave).not.toHaveBeenCalled();
  studio.leave.mockResolvedValueOnce(false);
  app.emit("before-quit", event());
  expect(studio.leave).not.toHaveBeenCalled();
  reply(true);
  app.emit("before-quit", event());
  expect(requests()).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(0);
  expect(studio.leave).toHaveBeenCalledOnce();
  expect(app.quit).not.toHaveBeenCalled();
  app.emit("before-quit", event());
  reply(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(app.quit).toHaveBeenCalledOnce();
});

it("only installs the update after a successful decision", () => {
  ipc.emit("phren:update-action", event(), "restart");
  reply(false);
  expect(install).not.toHaveBeenCalled();
  ipc.emit("phren:update-action", event(), "restart");
  reply(true);
  expect(install).toHaveBeenCalledOnce();
  const closing = event();
  app.emit("before-quit", closing);
  expect(closing.preventDefault).not.toHaveBeenCalled();
  expect(requests()).toHaveLength(2);
});

it("asks natively if the window stops answering, ignoring late permission after cancel", () => {
  dialog.showMessageBoxSync.mockReturnValueOnce(0).mockReturnValueOnce(1);
  app.emit("before-quit", event());
  vi.advanceTimersByTime(6000);
  expect(dialog.showMessageBoxSync).toHaveBeenCalledOnce();
  reply(true);
  expect(child.kill).not.toHaveBeenCalled();
  app.emit("before-quit", event());
  vi.advanceTimersByTime(6000);
  expect(app.quit).toHaveBeenCalledOnce();
});

it("does not time out a responsive save question after the initial deadline", () => {
  app.emit("before-quit", event());
  reply("pending");
  vi.advanceTimersByTime(6000);
  expect(dialog.showMessageBoxSync).not.toHaveBeenCalled();
  expect(child.kill).not.toHaveBeenCalled();
  reply(false);
});

it("offers the native choice if a window hangs after showing its question", () => {
  dialog.showMessageBoxSync.mockReturnValueOnce(1);
  app.emit("before-quit", event());
  reply("pending");
  win.emit("unresponsive");
  expect(dialog.showMessageBoxSync).toHaveBeenCalledOnce();
  expect(app.quit).toHaveBeenCalledOnce();
});

it("reports a daemon exit without navigating away from unsaved documents", () => {
  child.emit("exit", 1);
  expect(win.loadURL).toHaveBeenCalledOnce();
  expect(dialog.showMessageBox).toHaveBeenCalledOnce();
  app.emit("before-quit", event());
  expect(requests()).toHaveLength(1);
  reply(false);
  expect(app.quit).not.toHaveBeenCalled();
});

it("locks the window only while the approved restart is pending and guards the next quit on failure", () => {
  ipc.emit("phren:update-action", event(), "restart");
  reply(true);
  expect(win.setEnabled).toHaveBeenCalledWith(false);
  install.mock.calls[0]![0](new Error("Read-only directory"));
  expect(win.setEnabled).toHaveBeenLastCalledWith(true);
  expect(child.kill).not.toHaveBeenCalled();
  app.emit("before-quit", event());
  expect(requests()).toHaveLength(2);
  reply(false);
  expect(app.quit).not.toHaveBeenCalled();
});

it("restores the guard when an installer never starts closing the window", () => {
  ipc.emit("phren:update-action", event(), "restart");
  reply(true);
  vi.advanceTimersByTime(31_000);
  expect(win.setEnabled).toHaveBeenLastCalledWith(true);
  win.emit("close", event());
  expect(requests()).toHaveLength(2);
});

it("keeps zoom and fullscreen without exposing Electron's reload accelerators", () => {
  const menu = buildMenu.mock.calls[0]![0];
  const view = menu.find((item: { label?: string }) => item.label === "View");
  const roles = view.submenu.map((item: { role?: string }) => item.role);
  expect(roles).toContain("zoomIn");
  expect(roles).toContain("togglefullscreen");
  expect(roles).not.toContain("reload");
  expect(roles).not.toContain("forceReload");
  expect(menu.some((item: { role?: string }) => item.role === "viewMenu")).toBe(false);
});

it("overrides a page's unload veto only on approved quit and stops the daemon after closure", () => {
  app.emit("before-quit", event());
  const pending = event();
  win.webContents.emit("will-prevent-unload", pending);
  expect(pending.preventDefault).not.toHaveBeenCalled();
  reply(true);
  const approved = event();
  win.webContents.emit("will-prevent-unload", approved);
  expect(approved.preventDefault).toHaveBeenCalledOnce();
  expect(child.kill).not.toHaveBeenCalled();
  win.emit("closed");
  expect(child.kill).toHaveBeenCalledWith("SIGTERM");
});
