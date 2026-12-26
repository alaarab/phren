import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { BrowserContext } from "@playwright/test";
import { BrowserActions } from "./browser-actions.js";
import { bridgeRoot } from "./protocol.js";
import { browserConfigSchema, launchSchema, readBrowserConfig, type HostCommand, type HostEvent, type LaunchMessage, type Viewport } from "./browser-host-protocol.js";

/** The parts of Playwright the host uses; kept structural so tests and the bundle need no Playwright types. */
export interface PwPage { url(): string; title(): Promise<string>; isClosed(): boolean }
export interface PwContext {
  pages(): PwPage[];
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
  on(event: "close", listener: () => void): void;
  on(event: "page", listener: (page: PwPage) => void): void;
  newCDPSession(page: PwPage): Promise<{ send(method: string, params: object): Promise<unknown> }>;
}
export interface PwChromium {
  launchPersistentContext(dir: string, options: Record<string, unknown>): Promise<PwContext>;
  executablePath(): string;
}
export type HostOp = (context: PwContext, args: unknown) => Promise<unknown>;

/**
 * Playwright from the Hook's own install (`npm install --prefix <bridge>
 * playwright-core`), then anything the running code can resolve. Loaded through
 * `require`, so the browser-watching preload instruments it like any
 * Playwright program and the phone can watch and take over.
 */
export function loadPlaywright(): { chromium: PwChromium; version: string } {
  const bases = [path.join(bridgeRoot(), "node_modules", "noop.js"), import.meta.url];
  for (const base of bases) for (const name of ["playwright-core", "playwright", "@playwright/test"]) {
    try {
      const load = createRequire(base);
      const module = load(name) as { chromium?: PwChromium };
      if (!module.chromium) continue;
      let version = "";
      try { version = String((load(`${name}/package.json`) as { version?: unknown }).version ?? ""); } catch { /* version is informational */ }
      return { chromium: module.chromium, version };
    } catch { /* try the next place */ }
  }
  throw new Error("Playwright is not installed for the Hook. Run: phren browser install");
}

export async function launchContext(chromium: PwChromium, message: LaunchMessage): Promise<PwContext> {
  mkdirSync(message.profileDir, { recursive: true, mode: 0o700 });
  const options: Record<string, unknown> = { headless: message.headless, viewport: null, acceptDownloads: message.acceptDownloads ?? true,
    // Playwright's automation flags would mark every page; a person's own profile should look like a person's browser.
    ignoreDefaultArgs: ["--enable-automation"], args: ["--no-first-run", "--no-default-browser-check", ...(message.viewport ? ["--force-device-scale-factor=2", `--window-size=${message.viewport.width},${message.viewport.height}`] : [])] };
  if (message.executablePath) return chromium.launchPersistentContext(message.profileDir, { ...options, executablePath: message.executablePath });
  if (message.channel && message.channel !== "chromium") return chromium.launchPersistentContext(message.profileDir, { ...options, channel: message.channel });
  try { return await chromium.launchPersistentContext(message.profileDir, message.channel ? { ...options, channel: message.channel } : options); }
  catch (error) {
    // No Playwright Chromium downloaded: an installed Chrome works the same way.
    if (!/Executable doesn't exist|is not found at|browserType\.launchPersistentContext: .*not found/i.test(String((error as Error).message))) throw error;
    return chromium.launchPersistentContext(message.profileDir, { ...options, channel: "chrome" });
  }
}

/**
 * Give every page this size. Playwright's own viewport would draw live pictures
 * at single points; a scale of 0 keeps the browser's own, which launchContext
 * doubles. The size lasts as long as the page's session, so that stays open.
 */
export async function sizePages(context: PwContext, viewport: Viewport): Promise<void> {
  const size = async (page: PwPage) => {
    const session = await context.newCDPSession(page);
    await session.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 0, mobile: false });
  };
  context.on("page", page => { size(page).catch(() => { /* closed meanwhile */ }); });
  await Promise.all(context.pages().map(size));
}

/** Where Playwright looks for an installed Chrome, the fallback of launchContext. */
export function installedChrome(platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === "darwin") return ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
  if (platform === "win32") return [env.LOCALAPPDATA, env.PROGRAMFILES, env["PROGRAMFILES(X86)"]].flatMap(dir => dir ? [path.win32.join(dir, "Google", "Chrome", "Application", "chrome.exe")] : []);
  return ["/opt/google/chrome/chrome"];
}

/** What the owner's own browser runs on, whatever config.json says: Playwright's Chromium, then installed Chrome. */
const OWN_BROWSER = browserConfigSchema.parse({});

/** Whether a browser could start here, without starting one. A configured channel or program is only checked by a start. */
export function probeBrowser(load = loadPlaywright, config = readBrowserConfig, exists = existsSync): { playwright: boolean; browser: boolean } {
  let chromium: PwChromium;
  try { ({ chromium } = load()); } catch { return { playwright: false, browser: false }; }
  try {
    const { executablePath, channel } = config();
    if (executablePath) return { playwright: true, browser: exists(executablePath) };
    if (channel && channel !== "chromium" && channel !== "chrome") return { playwright: true, browser: true };
    return { playwright: true, browser: channel !== "chrome" && exists(chromium.executablePath()) || channel !== "chromium" && installedChrome().some(exists) };
  } catch { return { playwright: true, browser: false }; }
}

const actions = new WeakMap<PwContext, BrowserActions>();

export const baseOps: Record<string, HostOp> = {
  async act(context, args) {
    let runner = actions.get(context);
    if (!runner) { runner = new BrowserActions(context as unknown as BrowserContext); actions.set(context, runner); }
    return runner.act(args);
  },
  async status(context) {
    const pages = context.pages().filter(page => !page.isClosed());
    return { pages: await Promise.all(pages.map(async page => ({ url: page.url(), title: await page.title().catch(() => "") }))) };
  },
};

interface Channel { send(message: HostEvent): void; on(event: "message", listener: (message: unknown) => void): void; on(event: "disconnect", listener: () => void): void }

/** Runs in the forked child until the Hook disconnects or the browser closes. */
export async function runBrowserHost(channel: Channel = process as unknown as Channel, ops: Record<string, HostOp> = baseOps,
  load = loadPlaywright, exit: (code: number) => void = code => process.exit(code)): Promise<void> {
  let context: PwContext | undefined, closing = false;
  const send = (message: HostEvent) => { try { channel.send(message); } catch { /* the Hook went away */ } };
  const shutdown = async (code: number) => {
    if (closing) return; closing = true;
    await context?.close().catch(() => {});
    exit(code);
  };
  channel.on("disconnect", () => void shutdown(0));
  channel.on("message", raw => {
    const command = raw as HostCommand;
    if (command?.type === "close") { void shutdown(0); return; }
    if (command?.type === "probe") { send({ type: "probed", ...(command.own ? probeBrowser(load, () => OWN_BROWSER) : probeBrowser(load)) }); void shutdown(0); return; }
    if (command?.type === "launch") {
      if (context) return;
      void (async () => {
        try {
          const message = launchSchema.parse(command);
          const { chromium, version } = load();
          context = await launchContext(chromium, message);
          context.on("close", () => { if (!closing) { send({ type: "closed", reason: "The browser window was closed." }); void shutdown(0); } });
          if (!context.pages().length) await context.newPage();
          if (message.viewport) await sizePages(context, message.viewport);
          send({ type: "ready", version, engine: "chromium" });
        } catch (error) {
          send({ type: "failed", error: error instanceof Error ? error.message.split("\n")[0].slice(0, 2000) : "Could not start the browser." });
          await shutdown(1);
        }
      })();
      return;
    }
    if (command?.type !== "request" || typeof command.id !== "number") return;
    const { id } = command;
    void (async () => {
      const op = Object.hasOwn(ops, command.op) ? ops[command.op] : undefined;
      if (!context) { send({ type: "response", id, ok: false, error: "The browser is not running." }); return; }
      if (!op) { send({ type: "response", id, ok: false, error: `Unknown browser operation: ${String(command.op).slice(0, 40)}` }); return; }
      try { send({ type: "response", id, ok: true, result: await op(context, command.args) }); }
      catch (error) { send({ type: "response", id, ok: false, error: error instanceof Error ? error.message.split("\n")[0].slice(0, 2000) : "Browser operation failed." }); }
    })();
  });
}
