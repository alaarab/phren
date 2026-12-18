import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { BrowserContext } from "@playwright/test";
import { BrowserActions } from "./browser-actions.js";
import { bridgeRoot } from "./protocol.js";
import { launchSchema, type HostCommand, type HostEvent, type LaunchMessage } from "./browser-host-protocol.js";

/** The parts of Playwright the host uses; kept structural so tests and the bundle need no Playwright types. */
export interface PwPage { url(): string; title(): Promise<string>; isClosed(): boolean }
export interface PwContext {
  pages(): PwPage[];
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
  on(event: "close", listener: () => void): void;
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
  const options: Record<string, unknown> = { headless: message.headless, viewport: null, acceptDownloads: true,
    // Playwright's automation flags would mark every page; a person's own profile should look like a person's browser.
    ignoreDefaultArgs: ["--enable-automation"], args: ["--no-first-run", "--no-default-browser-check"] };
  if (message.executablePath) return chromium.launchPersistentContext(message.profileDir, { ...options, executablePath: message.executablePath });
  if (message.channel) return chromium.launchPersistentContext(message.profileDir, { ...options, channel: message.channel });
  try { return await chromium.launchPersistentContext(message.profileDir, options); }
  catch (error) {
    // No Playwright Chromium downloaded: an installed Chrome works the same way.
    if (!/Executable doesn't exist|browserType\.launchPersistentContext: .*not found/i.test(String((error as Error).message))) throw error;
    return chromium.launchPersistentContext(message.profileDir, { ...options, channel: "chrome" });
  }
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
    if (command?.type === "launch") {
      if (context) return;
      void (async () => {
        try {
          const message = launchSchema.parse(command);
          const { chromium, version } = load();
          context = await launchContext(chromium, message);
          context.on("close", () => { if (!closing) { send({ type: "closed", reason: "The browser window was closed." }); void shutdown(0); } });
          if (!context.pages().length) await context.newPage();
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
