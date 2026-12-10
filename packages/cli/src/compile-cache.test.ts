import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

const enableCompileCache = vi.hoisted(() => vi.fn());
vi.mock("module", async importOriginal => ({ ...await importOriginal<typeof import("module")>(), enableCompileCache }));
import { compileCacheDir, enablePhrenCompileCache } from "./compile-cache.js";

describe("compile cache", () => {
  let root: string | undefined;
  afterEach(() => { enableCompileCache.mockReset(); if (root) fs.rmSync(root, { recursive: true, force: true }); root = undefined; });

  it("lives in the user's own cache folder on each platform", () => {
    expect(compileCacheDir({}, "darwin", "/Users/sam")).toBe(path.join("/Users/sam", "Library", "Caches", "phren", "node-compile-cache"));
    expect(compileCacheDir({ XDG_CACHE_HOME: "/x" }, "linux", "/home/sam")).toBe(path.join("/x", "phren", "node-compile-cache"));
    expect(compileCacheDir({}, "linux", "/home/sam")).toBe(path.join("/home/sam", ".cache", "phren", "node-compile-cache"));
    expect(compileCacheDir({ LOCALAPPDATA: "C:\\Users\\sam\\AppData\\Local" }, "win32", "C:\\Users\\sam")).toBe(path.join("C:\\Users\\sam\\AppData\\Local", "phren", "node-compile-cache"));
  });

  it("creates a private folder and turns the cache on there", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "phren-cc-"));
    const dir = path.join(root, "phren", "node-compile-cache");
    expect(enablePhrenCompileCache({}, dir)).toBe(true);
    expect(enableCompileCache).toHaveBeenCalledWith(dir);
    if (process.platform !== "win32") expect(fs.statSync(dir).mode & 0o077).toBe(0);
  });

  it.skipIf(process.platform === "win32")("refuses a folder others can write to, since whoever writes there picks the code that runs", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "phren-cc-"));
    const dir = path.join(root, "shared");
    fs.mkdirSync(dir); fs.chmodSync(dir, 0o777);
    expect(enablePhrenCompileCache({}, dir)).toBe(false);
    expect(enableCompileCache).not.toHaveBeenCalled();
  });

  it("stays off when asked, or when Node's own setting already decides", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "phren-cc-"));
    for (const env of [{ PHREN_COMPILE_CACHE: "off" }, { NODE_COMPILE_CACHE: "/elsewhere" }, { NODE_DISABLE_COMPILE_CACHE: "1" }]) {
      expect(enablePhrenCompileCache(env, root)).toBe(false);
    }
    expect(enableCompileCache).not.toHaveBeenCalled();
  });
});
