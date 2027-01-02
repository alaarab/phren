import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { BridgeError, bridgeRoot } from "./protocol.js";

const execFileAsync = promisify(execFile);
/** Every helper child is killed outright at its timeout. SIGTERM, the
 * default, let one that ignored it hold its promise for good. */
const exec = (file: string, args: readonly string[], options: { timeout: number; maxBuffer?: number }) =>
  execFileAsync(file, args, { ...options, killSignal: "SIGKILL", encoding: "utf8" });

/**
 * The native helpers, compiled once per Hook version with swiftc, which any
 * Mac has. simtap (native/simtap.swift) finds the Simulator window through the
 * Accessibility API and posts touches and keys with CGEvent. AppleScript would
 * need Automation consent, which a launchd agent can never be prompted for; the
 * helper needs one Accessibility grant. simcast (native/simcast.swift) streams
 * a simulator's framebuffer for simulator-stream.ts and needs no grant.
 * wincap (native/wincap.swift) lists Mac windows and captures one picture,
 * wininput (native/wininput.swift) taps, types and keys into one, and winbadge
 * (native/winbadge.swift) is the visible "your phone is controlling this Mac"
 * indicator. screenview
 * (native/screenview.swift) shows the whole screen with its own sign, view
 * only; on Linux it is native/screenview-linux.py, which the system's own Python
 * runs as it is. Their commands and exit codes are in docs/phren-hook.md ("Mac windows
 * on a Mac" and "The whole screen of a Mac").
 */
export type NativeHelper = "simtap" | "simcast" | "wincap" | "wininput" | "winbadge" | "screenview";
const HELPER_LABEL: Record<NativeHelper, string> = {
  simtap: "simulator input helper",
  simcast: "simulator stream helper",
  wincap: "Mac window capture helper",
  wininput: "Mac window input helper",
  winbadge: "phone control indicator",
  screenview: "screen view helper",
};
const building = new Map<NativeHelper, Promise<string>>();
function helper(name: NativeHelper): Promise<string> {
  let build = building.get(name);
  if (!build) { build = buildHelper(name).finally(() => building.delete(name)); building.set(name, build); }
  return build;
}
/** The source a name was bundled with, or undefined when this build predates
 * the Swift file (development builds without it fall back to the source tree). */
function bundledSource(name: NativeHelper): string | undefined {
  switch (name) {
    case "simtap": return typeof SIMTAP_SOURCE === "string" ? SIMTAP_SOURCE : undefined;
    case "simcast": return typeof SIMCAST_SOURCE === "string" ? SIMCAST_SOURCE : undefined;
    case "wincap": return typeof WINCAP_SOURCE === "string" ? WINCAP_SOURCE : undefined;
    case "wininput": return typeof WININPUT_SOURCE === "string" ? WININPUT_SOURCE : undefined;
    case "winbadge": return typeof WINBADGE_SOURCE === "string" ? WINBADGE_SOURCE : undefined;
    case "screenview": return typeof SCREENVIEW_SOURCE === "string" ? SCREENVIEW_SOURCE : undefined;
  }
}
/** The screen view's helper on Linux needs no compiler. */
const isScript = (name: NativeHelper) => name === "screenview" && process.platform === "linux";
async function helperSource(name: NativeHelper): Promise<string> {
  if (isScript(name)) return typeof SCREENVIEW_LINUX_SOURCE === "string" ? SCREENVIEW_LINUX_SOURCE : await readFile(new URL("./native/screenview-linux.py", import.meta.url), "utf8");
  return bundledSource(name) ?? await readFile(new URL(`./native/${name}.swift`, import.meta.url), "utf8");
}
/** Where a helper is, or will be once it is built. */
export function helperFile(name: NativeHelper): string { return path.join(bridgeRoot(), "native", name); }
async function buildHelper(name: NativeHelper): Promise<string> {
  const binary = helperFile(name), dir = path.dirname(binary);
  const code = await helperSource(name);
  const digest = createHash("sha256").update(code).digest("hex");
  // Rebuilt only when the source changes: the Accessibility grant is tied
  // to this binary, and a needless rebuild would make macOS ask again.
  const saved = await readFile(binary + ".sha256", "utf8").then(JSON.parse).catch(() => undefined);
  if (await stat(binary).catch(() => undefined) && saved?.sourceSha === digest) return binary;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temporary = path.join(dir, `${name}.${randomUUID()}`), source = temporary + ".swift";
  const sidecar = temporary + ".sha256";
  try {
    if (isScript(name)) {
      await writeFile(temporary, code, { mode: 0o700, flag: "wx" });
      await exec(temporary, ["check"], { timeout: 30_000 }).catch(() => { throw new BridgeError(409, `The ${HELPER_LABEL[name]} can't run here (it needs ffmpeg, GTK 4 and its layer shell).`); });
      await writeFile(sidecar, JSON.stringify({ sourceSha: digest, binarySha: digest }), { mode: 0o600, flag: "wx" });
      await rename(temporary, binary);
      await rename(sidecar, binary + ".sha256");
      return binary;
    }
    await writeFile(source, code, { mode: 0o600, flag: "wx" });
    // Without the tools /usr/bin/swiftc opens Apple's install window. A request from a phone must not; this only looks.
    await exec("/usr/bin/xcode-select", ["-p"], { timeout: 10_000 }).catch(() => {
      throw new BridgeError(409, `Couldn't build the ${HELPER_LABEL[name]} (needs Xcode's command line tools).`);
    });
    await exec("/usr/bin/swiftc", ["-O", "-o", temporary, source], { timeout: 180_000 }).catch(() => {
      throw new BridgeError(409, `Couldn't build the ${HELPER_LABEL[name]} (needs Xcode's swiftc).`);
    });
    await chmod(temporary, 0o700);
    const binarySha = createHash("sha256").update(await readFile(temporary)).digest("hex");
    await writeFile(sidecar, JSON.stringify({ sourceSha: digest, binarySha }), { mode: 0o600, flag: "wx" });
    await rename(temporary, binary);
    await rename(sidecar, binary + ".sha256");
  } finally { await Promise.all([source, temporary, sidecar].map(file => unlink(file).catch(() => undefined))); }
  return binary;
}
declare const SIMTAP_SOURCE: string | undefined;
declare const SIMCAST_SOURCE: string | undefined;
declare const WINCAP_SOURCE: string | undefined;
declare const WININPUT_SOURCE: string | undefined;
declare const WINBADGE_SOURCE: string | undefined;
declare const SCREENVIEW_SOURCE: string | undefined;
declare const SCREENVIEW_LINUX_SOURCE: string | undefined;

/** A helper, hashed again right before it runs. */
export async function verifiedHelper(name: NativeHelper = "simtap"): Promise<string> {
  const binary = await helper(name);
  const saved = await readFile(binary + ".sha256", "utf8").then(JSON.parse).catch(() => undefined);
  const binarySha = createHash("sha256").update(await readFile(binary)).digest("hex");
  if (!saved || saved.binarySha !== binarySha) throw new BridgeError(409, `${HELPER_LABEL[name][0].toUpperCase()}${HELPER_LABEL[name].slice(1)} integrity check failed.`);
  return binary;
}
