import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as nodeModule from "module";

/**
 * Where Node keeps compiled bytecode for phren's modules: the user's own cache folder, never a shared temp
 * folder, since whoever can write there decides what code runs.
 */
export function compileCacheDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = os.homedir()): string {
  if (platform === "darwin") return path.join(home, "Library", "Caches", "phren", "node-compile-cache");
  if (platform === "win32") return path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "phren", "node-compile-cache");
  return path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "phren", "node-compile-cache");
}

/**
 * Every `phren` process (each prompt hook, each MCP start) compiles the same ~100 modules again: about 10 ms of
 * a 260 ms prompt hook. Node's compile cache keeps that bytecode on disk, keyed by each file's contents.
 * Modules imported after this call are cached, so the entry calls it before its first dynamic import.
 * `PHREN_COMPILE_CACHE=off` (or Node's own NODE_DISABLE_COMPILE_CACHE) turns it off.
 */
export function enablePhrenCompileCache(env: NodeJS.ProcessEnv = process.env, dir = compileCacheDir(env)): boolean {
  if (env.PHREN_COMPILE_CACHE === "off" || env.NODE_COMPILE_CACHE || env.NODE_DISABLE_COMPILE_CACHE) return false;
  const enable = (nodeModule as { enableCompileCache?: (dir: string) => unknown }).enableCompileCache;
  if (!enable) return false;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      const info = fs.lstatSync(dir);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) return false;
    }
    enable(dir);
    return true;
  } catch {
    // The cache only saves time; never let it stop a command.
    return false;
  }
}
