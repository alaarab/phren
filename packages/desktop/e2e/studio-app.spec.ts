// The Studio view in the real app, with a page that tries to get out of it. The rules it is held to live in
// electron/main.js, where no unit test reaches them.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { startFakeHook, type FakeHook } from "../src/testing/fake-hook.js";
import { linkUi } from "./helpers.js";

function electronPath(): string | null {
  try { return createRequire(import.meta.url)("electron") as string; } catch { return null; }
}

// In the checks both have to be there: a skipped test would look like a passed one.
test.skip(!process.env.CI && !electronPath(), "Electron's program is not installed");
test.skip(!process.env.CI && process.platform === "linux" && !process.env.DISPLAY, "the app needs a display");

const NAME = "my-mac.tailnet.ts.net";
const HOSTILE = `<!doctype html><title>Studio</title><h1>Studio</h1><input id=work><iframe srcdoc="<p>frame</p>"></iframe><script>
const tried = {};
tried.bridge = typeof window.phrenDesktop;
tried.node = [typeof require, typeof process, typeof module].join();
tried.popup = String(window.open("/popup"));
const reach = (name, url, how) => fetch(url, how).then(() => { tried[name] = "reached"; }, () => { tried[name] = "blocked"; });
window.done = Promise.all([
  reach("own", "/own"),
  reach("foreign", "http://127.0.0.1:FOREIGN/fetch", { mode: "no-cors" }),
  reach("file", "file:///etc/hosts", { mode: "no-cors" }),
  new Promise((next) => { const s = new WebSocket("ws://127.0.0.1:FOREIGN/socket"); s.onerror = next; s.onopen = next; }),
  navigator.mediaDevices ? navigator.mediaDevices.getUserMedia({ audio: true }).then(() => { tried.microphone = "allowed"; }, () => { tried.microphone = "refused"; }) : (tried.microphone = "refused"),
  Notification.requestPermission().then((answer) => { tried.notices = answer; }),
]).then(() => tried);
</script>`;

let app: ElectronApplication;
let page: Page;
let hook: FakeHook;
let unlink: () => void;
let studio: Server;
let foreign: Server;
let home: string;
let port: number;
const foreignSaw: string[] = [];
const studioSaw: string[] = [];
const refused: string[] = [];
let redirectApi = false;
let down = false;

const listen = (server: Server) => new Promise<number>((done) => {
  server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port));
});

test.beforeAll(async () => {
  unlink = linkUi();
  foreign = createServer((req, res) => { foreignSaw.push(`${req.headers.host}${req.url}`); res.end("foreign"); });
  foreign.on("upgrade", (req, socket) => { foreignSaw.push(`socket ${req.url}`); socket.destroy(); });
  const foreignPort = await listen(foreign);
  studio = createServer((req, res) => {
    studioSaw.push(String(req.url));
    if (down) { req.socket.destroy(); return; }
    if (req.url === "/api" && redirectApi) { res.writeHead(302, { location: `http://127.0.0.1:${foreignPort}/redirected` }); res.end(); return; }
    if (req.url === "/api") { res.end(JSON.stringify({ name: "Phren Studio", interface: 1 })); return; }
    res.setHeader("content-type", "text/html");
    // The root goes on to another page before it has loaded, as a web app may.
    if (req.url === "/") { res.end('<script>location.replace("/app")</script><p>one moment'); return; }
    res.end(HOSTILE.replaceAll("FOREIGN", String(foreignPort)));
  });
  port = await listen(studio);
  home = mkdtempSync(path.join(tmpdir(), "phren-studio-"));
  const bridge = path.join(home, "bridge");
  mkdirSync(bridge);
  hook = await startFakeHook({ dir: bridge });
  app = await _electron.launch({
    executablePath: electronPath()!,
    args: ["--no-sandbox", "--disable-gpu", `--host-resolver-rules=MAP ${NAME} 127.0.0.1`, path.resolve(import.meta.dirname, "../electron/main.js")],
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, "config"), PHREN_BRIDGE_HOME: bridge, PHREN_NODE: process.execPath } as Record<string, string>,
    timeout: 25_000,
  });
  // Electron answers a page's "leave?" through will-prevent-unload; without this Playwright answers as well.
  app.context().on("dialog", () => {});
  app.context().on("requestfailed", (request) => { refused.push(`${new URL(request.url()).pathname} ${request.failure()?.errorText}`); });
  page = await app.firstWindow();
  // This computer has no Tailscale: say what its network looks like, and where the name leads.
  await app.evaluate(({ dialog, session }) => {
    const state = globalThis as any;
    state.up = true; state.answer = 0; state.asked = 0; state.questions = [];
    const os = process.getBuiltinModule("node:os") as any;
    os.networkInterfaces = () => (state.up ? { tailscale0: [{ address: "100.64.0.9", netmask: "255.255.255.255", family: "IPv4", internal: false }] } : {});
    (session.fromPartition("phren-studio") as any).resolveHost = async () => ({ endpoints: [{ address: "100.64.0.1", family: "ipv4" }] });
    (dialog as any).showMessageBoxSync = (_win: unknown, options: { message: string }) => { state.asked += 1; state.questions.push(options.message); return state.answer; };
  });
  await page.locator('.section-pill[data-group="fleet"]').click();
  await page.locator('.section-sub[data-section="studio"]').click();
});

test.afterAll(async () => {
  await app?.evaluate(({ app: self }) => { setTimeout(() => self.exit(0), 50); }).catch(() => {});
  await hook?.close();
  studio?.close();
  foreign?.close();
  unlink?.();
  if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const setState = (values: Record<string, unknown>) => app.evaluate((_electron, next) => { Object.assign(globalThis, next); }, values);
const questions = () => app.evaluate(() => (globalThis as any).questions as string[]);
const asked = () => app.evaluate(() => (globalThis as any).asked as number);
const view = () => app.evaluate(({ BrowserWindow }) => {
  const [win] = BrowserWindow.getAllWindows();
  const found: any = win.contentView.children.find((child: any) => child.webContents && child.webContents !== win.webContents);
  if (!found) return null;
  const { sandbox, contextIsolation, nodeIntegration, preload, webviewTag } = found.webContents.getLastWebPreferences();
  return {
    url: found.webContents.getURL() as string, visible: found.getVisible() as boolean, focused: found.webContents.isFocused() as boolean,
    appFocused: win.webContents.isFocused(), windows: BrowserWindow.getAllWindows().length,
    preferences: { sandbox, contextIsolation, nodeIntegration, preload, webviewTag },
    ownSession: found.webContents.session !== win.webContents.session && !found.webContents.session.isPersistent(),
  };
});
const inStudio = (code: string) => app.evaluate(({ BrowserWindow }, js) => {
  const [win] = BrowserWindow.getAllWindows();
  const found: any = win.contentView.children.find((child: any) => child.webContents && child.webContents !== win.webContents);
  return found.webContents.executeJavaScript(js, true);
}, code);
const shown = () => expect.poll(async () => (await view())?.visible, { timeout: 15_000 }).toBe(true);
const work = () => inStudio("document.getElementById('work').value");
const failure = () => page.locator(".studio-failed-text");

test("Studio stays in its box and keeps unsaved work", async () => {
  test.setTimeout(90_000);
  await page.getByRole("button", { name: "Open Settings" }).click();
  await page.getByLabel("Address").fill(`${NAME}:${port}`);

  await test.step("a redirect is another program's answer, and is not followed", async () => {
    redirectApi = true;
    await page.getByRole("button", { name: "Test connection" }).click();
    await expect(page.getByText("Something else answers at this address, not Phren Studio.")).toBeVisible();
    redirectApi = false;
  });

  await test.step("with Tailscale off nothing goes out", async () => {
    await setState({ up: false });
    studioSaw.length = 0;
    await page.locator('.section-pill[data-group="fleet"]').click();
    await page.locator('.section-sub[data-section="studio"]').click();
    await expect(failure()).toHaveText("Tailscale is off on this computer.");
    expect(studioSaw).toEqual([]);
    await setState({ up: true });
  });

  await test.step("a page that goes on to another while it loads opens", async () => {
    await page.getByRole("button", { name: "Try again" }).click();
    await shown();
    expect((await view())?.url).toBe(`http://${NAME}:${port}/app`);
  });

  await test.step("the page has no way out", async () => {
    expect(await inStudio("window.done")).toEqual({
      bridge: "undefined", node: "undefined,undefined,undefined", popup: "null",
      own: "reached", foreign: "blocked", file: "blocked", microphone: "refused", notices: "denied",
    });
    for (const url of [foreignUrl("/away"), "file:///etc/hosts", "data:text/html,away"]) {
      await inStudio(`location.href = ${JSON.stringify(url)}; 1`).catch(() => {});
      await page.waitForTimeout(250);
      expect(await view()).toMatchObject({ url: `http://${NAME}:${port}/app`, visible: true, windows: 1 });
    }
    expect(foreignSaw).toEqual([]);
    // Two walls: the filter refuses what it sees, and what it does not see goes to a proxy that is not there.
    expect(refused).toContain("/fetch net::ERR_BLOCKED_BY_CLIENT");
    expect(await app.evaluate(async ({ session }, urls) => {
      const own = session.fromPartition("phren-studio");
      return [await own.resolveProxy(urls[0]), await own.resolveProxy(urls[1])];
    }, [foreignUrl("/"), `http://${NAME}:${port}/`])).toEqual(["PROXY 127.0.0.1:9", "DIRECT"]);
    expect(await view()).toMatchObject({
      ownSession: true, preferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false },
    });
    expect((await view())?.preferences.preload).toBeFalsy();
  });

  const unsaved = "window.onbeforeunload = (event) => { event.preventDefault(); return 'unsaved'; }; document.getElementById('work').value = 'a lighthouse'; 1";
  await inStudio(unsaved);

  await test.step("the keyboard comes back to the app when the palette covers Studio", async () => {
    await app.evaluate(({ BrowserWindow }) => {
      const [win] = BrowserWindow.getAllWindows();
      win.focus();
      (win.contentView.children.find((child: any) => child.webContents && child.webContents !== win.webContents) as any).webContents.focus();
    });
    await expect.poll(async () => (await view())?.focused).toBe(true);
    // What the summon hotkey sends.
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].webContents.send("phren:summon"); });
    await expect.poll(async () => (await view())?.visible).toBe(false);
    expect(await view()).toMatchObject({ focused: false, appFocused: true });
    await page.keyboard.press("Escape");
    await shown();
    await expect.poll(async () => (await view())?.focused).toBe(true);
  });

  await test.step("Reload asks, and Stay keeps the work", async () => {
    await page.getByRole("button", { name: "Reload" }).click();
    await expect.poll(asked).toBe(1);
    await shown();
    expect(await work()).toBe("a lighthouse");
  });

  await test.step("Reload with Tailscale off keeps the work, and Try again brings it back", async () => {
    await setState({ up: false });
    await page.getByRole("button", { name: "Reload" }).click();
    await expect(failure()).toHaveText("Tailscale is off on this computer.");
    await setState({ up: true });
    await page.getByRole("button", { name: "Try again" }).click();
    await shown();
    expect(await work()).toBe("a lighthouse");
    expect(await asked()).toBe(1);
  });

  await test.step("a reload of the app keeps the work", async () => {
    await page.reload();
    await shown();
    expect(await work()).toBe("a lighthouse");
  });

  await test.step("quitting asks, and Stay stops it", async () => {
    await app.evaluate(({ app: self }) => { self.quit(); });
    await expect.poll(asked).toBe(2);
    await shown();
    expect(await work()).toBe("a lighthouse");
  });

  await test.step("a busy page is asked about, not closed", async () => {
    await inStudio("setTimeout(() => { const end = Date.now() + 7000; while (Date.now() < end); }, 0); 1");
    await app.evaluate(({ app: self }) => { self.quit(); });
    await expect.poll(async () => (await questions()).at(-1), { timeout: 8000 }).toBe("Studio is not responding. Close anyway?");
    // Once it answers, it says that it has unsaved work.
    await expect.poll(async () => (await questions()).at(-1), { timeout: 8000 }).toBe("Studio has unsaved work.");
    await shown();
    expect(await work()).toBe("a lighthouse");
    expect(await asked()).toBe(4);
  });

  await test.step("Leave lets the page go, and only then the reload begins", async () => {
    await setState({ answer: 1 });
    await app.evaluate(({ BrowserWindow }) => {
      const [win] = BrowserWindow.getAllWindows();
      const found: any = win.contentView.children.find((child: any) => child.webContents && child.webContents !== win.webContents);
      found.webContents.once("did-start-navigation", () => { (globalThis as any).questions.push("began"); });
    });
    await page.getByRole("button", { name: "Reload" }).click();
    await expect.poll(questions).toEqual(["Studio has unsaved work.", "Studio has unsaved work.", "Studio is not responding. Close anyway?", "Studio has unsaved work.", "Studio has unsaved work.", "began"]);
    await expect.poll(async () => { try { return await work(); } catch { return "loading"; } }).toBe("");
    await shown();
  });

  await test.step("a later page that does not come offers Try again", async () => {
    down = true;
    await inStudio("location.href = '/next'; 1").catch(() => {});
    await expect(failure()).toContainText("Studio does not answer");
    down = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await shown();
  });
});

function foreignUrl(route: string) {
  return `http://127.0.0.1:${(foreign.address() as AddressInfo).port}${route}`;
}
