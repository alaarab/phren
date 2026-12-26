import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { bridgeRoot } from "./protocol.js";

/**
 * The Hook's own browser (docs/browser-agent.md): a persistent Chromium
 * profile run by a child process the Hook forks. They talk only over the
 * fork's IPC channel, so no socket or CDP port exists for another process to
 * reach; every action goes through the Hook.
 */

export const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function browserDir(): string { return path.join(bridgeRoot(), "browser"); }
export function profileDir(name: string): string { return path.join(browserDir(), "profiles", name); }

/**
 * The owner's own browser keeps its profile beside `profiles/`, not in it, so
 * no `profile` name in config.json can open it for the agents' browser.
 */
export function ownerProfileDir(): string { return path.join(browserDir(), "owner-profile"); }

/**
 * Refuses a profile folder that leads to the other browser's profile: a link
 * would open the owner's sign-ins for the agents' tools, or the other way round.
 */
export function checkProfileDir(dir: string): void {
  const real = (folder: string) => { try { return realpathSync(folder); } catch { return undefined; } };
  const owner = ownerProfileDir(), found = real(dir);
  if (!found) return; // Not there yet: Chromium makes it.
  if (dir === owner) { if (lstatSync(dir).isSymbolicLink()) throw new Error("The owner's browser profile must not be a link."); return; }
  const kept = real(owner), relative = kept === undefined ? undefined : path.relative(kept, found);
  if (relative !== undefined && (relative === "" || relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) throw new Error("This profile leads to the owner's own browser.");
}

export const browserConfigSchema = z.object({
  profile: z.string().regex(PROFILE_NAME).default("default"),
  /** A Playwright channel: chrome, chromium, msedge… Omit for Playwright's own Chromium, then installed Chrome. */
  channel: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional(),
  executablePath: z.string().min(1).max(4096).optional(),
  headless: z.boolean().optional(),
  idleMinutes: z.number().int().min(1).max(24 * 60).default(10),
  /** The project a browser task's worker starts in (browser-tasks.ts). */
  taskProject: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/).default("browser"),
  /** The harness a browser task runs on unless the task names one. */
  taskHarness: z.enum(["claude", "codex", "opencode", "copilot"]).default("claude"),
}).strict();
export type BrowserConfig = z.infer<typeof browserConfigSchema>;

/** `<bridge>/browser/config.json`, owner-edited; missing means defaults. */
export function readBrowserConfig(file = path.join(browserDir(), "config.json")): BrowserConfig {
  if (!existsSync(file)) return browserConfigSchema.parse({});
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error(`Invalid JSON in ${file}.`); }
  const parsed = browserConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid ${file}: ${parsed.error.issues[0]?.path.join(".") || "value"} ${parsed.error.issues[0]?.message ?? ""}`.trim());
  return parsed.data;
}

/** Headed where there is a display to show it on, headless where there is none. */
export function defaultHeadless(platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  if (platform === "darwin" || platform === "win32") return false;
  return !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

/** The size of a page in points. */
export const viewportSchema = z.object({ width: z.number().int().min(320).max(1400), height: z.number().int().min(320).max(1400) }).strict();
export type Viewport = z.infer<typeof viewportSchema>;

export const launchSchema = z.object({
  type: z.literal("launch"),
  profileDir: z.string().min(1),
  headless: z.boolean(),
  channel: z.string().optional(),
  executablePath: z.string().optional(),
  acceptDownloads: z.boolean().optional(),
  /** The size of every page of a browser without a window, drawn at twice the points so text stays sharp. */
  viewport: viewportSchema.optional(),
}).strict();
export type LaunchMessage = z.infer<typeof launchSchema>;

/** Hook → child. */
export type HostCommand = LaunchMessage | { type: "request"; id: number; op: string; args: unknown } | { type: "close" } | { type: "probe"; own?: boolean } | { type: "watch"; data: string };
/** Child → Hook. */
export type HostEvent =
  | { type: "ready"; version: string; engine: string }
  | { type: "failed"; error: string }
  | { type: "response"; id: number; ok: true; result: unknown }
  | { type: "response"; id: number; ok: false; error: string }
  | { type: "closed"; reason: string }
  | { type: "probed"; playwright: boolean; browser: boolean };

export const hostEventSchema: z.ZodType<HostEvent> = z.union([
  z.object({ type: z.literal("ready"), version: z.string().max(64), engine: z.string().max(64) }),
  z.object({ type: z.literal("failed"), error: z.string().max(4000) }),
  z.object({ type: z.literal("response"), id: z.number().int(), ok: z.literal(true), result: z.unknown() }),
  z.object({ type: z.literal("response"), id: z.number().int(), ok: z.literal(false), error: z.string().max(4000) }),
  z.object({ type: z.literal("closed"), reason: z.string().max(200) }),
  z.object({ type: z.literal("probed"), playwright: z.boolean(), browser: z.boolean() }),
]) as z.ZodType<HostEvent>;
