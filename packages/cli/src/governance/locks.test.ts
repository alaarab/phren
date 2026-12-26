import * as fs from "fs";
import * as path from "path";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-helpers.js";

// Windows answers a create of a lock file another process is deleting with
// EPERM rather than EEXIST; stand in for that one write.
const fail = vi.hoisted(() => ({ code: undefined as string | undefined, times: Infinity, unlink: undefined as number | undefined }));
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  const writeFileSync = ((...args: Parameters<typeof actual.writeFileSync>) => {
    if (fail.code && fail.times-- > 0) throw Object.assign(new Error(`${fail.code}: operation not permitted, open`), { code: fail.code });
    return actual.writeFileSync(...args);
  }) as typeof actual.writeFileSync;
  const unlinkSync = ((...args: Parameters<typeof actual.unlinkSync>) => {
    // Refused only so often, so a loop that never waits ends by taking the lock instead of hanging the run.
    if (fail.unlink && fail.unlink-- > 0) throw Object.assign(new Error("EACCES: permission denied, unlink"), { code: "EACCES" });
    return actual.unlinkSync(...args);
  }) as typeof actual.unlinkSync;
  return { ...actual, default: { ...actual, writeFileSync, unlinkSync }, writeFileSync, unlinkSync };
});

const { tryFileLock, withFileLock } = await import("./locks.js");

const platform = process.platform;
afterEach(() => {
  fail.code = undefined;
  fail.times = Infinity;
  fail.unlink = undefined;
  vi.unstubAllEnvs();
  Object.defineProperty(process, "platform", { value: platform });
});

describe("withFileLock", () => {
  it("does not release a replacement owner's lock", () => {
    const tmp = makeTempDir("phren-lock-owner-");
    try {
      const target = path.join(tmp.path, "truths.md");
      const replacement = `${process.pid}\n1\nreplacement`;
      withFileLock(target, () => fs.writeFileSync(target + ".lock", replacement));
      expect(fs.readFileSync(target + ".lock", "utf8")).toBe(replacement);
    } finally { tmp.cleanup(); }
  });

  it("serializes two truth pins that both observed the same dead owner", async () => {
    const tmp = makeTempDir("phren-lock-pins-");
    try {
      const file = path.join(tmp.path, "demo", "truths.md");
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, "# demo Truths\n\n## Truths\n");
      const exited = spawnSync(process.execPath, ["-e", ""], { timeout: 5_000 });
      expect(exited.status, exited.error?.message).toBe(0);
      const stale = `${exited.pid}\n0`;
      fs.writeFileSync(file + ".lock", stale);
      fs.utimesSync(file + ".lock", new Date(0), new Date(0));
      const script = path.join(tmp.path, "pin.mjs");
      fs.writeFileSync(script, `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        import { upsertCanonical } from ${JSON.stringify(new URL("../content/truths.ts", import.meta.url).href)};
        const [root, file, name] = process.argv.slice(2);
        const lock = file + ".lock";
        const read = fs.readFileSync, write = fs.writeFileSync;
        const signal = key => write(key, "");
        function waitFor(key) {
          const waiter = new Int32Array(new SharedArrayBuffer(4));
          for (let i = 0; i < 1000; i++) {
            if (fs.existsSync(key)) return;
            Atomics.wait(waiter, 0, 0, 10);
          }
          throw new Error("Timed out waiting for " + key);
        }
        let observed = false;
        fs.readFileSync = (path, ...args) => {
          const value = read(path, ...args);
          if (path === lock && !observed && value === ${JSON.stringify(stale)}) {
            observed = true;
            if (name === "first") waitFor("second-observed");
            else { signal("second-observed"); waitFor("first-inside"); }
          }
          if (path === file && name === "first") {
            signal("first-inside");
            waitFor("second-retried");
          }
          return value;
        };
        fs.writeFileSync = (path, ...args) => {
          if (path !== lock || name !== "second" || !observed || fs.existsSync("second-retried")) return write(path, ...args);
          // The first writer holds the lock until this attempt finishes. A successful create means overlap.
          try { write(path, ...args); signal("overlap"); }
          finally { signal("second-retried"); }
        };
        syncBuiltinESMExports();
        const result = upsertCanonical(root, "demo", "Keep the " + name + " rule");
        if (!result.ok) throw new Error(result.error);
      `);
      const pins = await Promise.allSettled(["first", "second"].map(name => promisify(execFile)(process.execPath,
        ["--import", import.meta.resolve("tsx"), script, tmp.path, file, name], {
          cwd: tmp.path, timeout: 20_000, killSignal: "SIGKILL",
          env: { ...process.env, HOME: tmp.path, USERPROFILE: tmp.path, PHREN_PATH: tmp.path, PHREN_FEDERATION_PATHS: "", PHREN_FILE_LOCK_POLL_MS: "10" },
        })));
      for (const pin of pins) if (pin.status === "rejected") throw pin.reason;
      expect(fs.existsSync(path.join(tmp.path, "second-retried"))).toBe(true);
      expect(fs.existsSync(path.join(tmp.path, "overlap"))).toBe(false);
      const saved = fs.readFileSync(file, "utf8");
      expect(saved).toContain("Keep the first rule");
      expect(saved).toContain("Keep the second rule");
    } finally { tmp.cleanup(); }
  }, 30_000);

  it("gives up on a stale lock it may not delete", () => {
    const tmp = makeTempDir("phren-staleloop-");
    try {
      vi.stubEnv("PHREN_FILE_LOCK_MAX_WAIT_MS", "50");
      vi.stubEnv("PHREN_FILE_LOCK_POLL_MS", "10");
      const target = path.join(tmp.path, "FINDINGS.md");
      fs.writeFileSync(`${target}.lock`, "0\n");
      fs.utimesSync(`${target}.lock`, new Date(0), new Date(0));
      fail.unlink = 20;
      expect(() => withFileLock(target, () => "written")).toThrow(/could not acquire lock/);
      fail.unlink = undefined;
      expect(withFileLock(target, () => "written")).toBe("written");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("tryFileLock", () => {
  it("respects an active reclamation guard and can recover after its owner exits", () => {
    const tmp = makeTempDir("phren-reclaim-");
    try {
      const target = path.join(tmp.path, "index");
      const guard = target + ".lock.reclaim";
      const release = tryFileLock(guard);
      expect(release).toBeTypeOf("function");
      fs.writeFileSync(target + ".lock", "0\n");
      fs.utimesSync(target + ".lock", new Date(0), new Date(0));
      expect(tryFileLock(target)).toBeNull();
      expect(fs.readFileSync(target + ".lock", "utf8")).toBe("0\n");
      release!();
      fs.writeFileSync(guard + ".lock", "0\n");
      fs.utimesSync(guard + ".lock", new Date(0), new Date(0));
      const acquired = tryFileLock(target);
      expect(acquired).toBeTypeOf("function");
      acquired!();
      expect(fs.existsSync(target + ".lock")).toBe(false);
      expect(fs.existsSync(guard + ".lock")).toBe(false);
    } finally { tmp.cleanup(); }
  });

  it("leaves a Windows owner's lock alone in WSL even when its PID is absent", () => {
    const tmp = makeTempDir("phren-foreign-");
    const target = path.join(tmp.path, "git");
    vi.stubEnv("PHREN_FILE_LOCK_MAX_WAIT_MS", "20");
    vi.stubEnv("PHREN_FILE_LOCK_POLL_MS", "5");
    const probe = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("missing"), { code: "ESRCH" });
    });
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      const release = tryFileLock(target)!;
      fs.utimesSync(target + ".lock", new Date(0), new Date(0));
      Object.defineProperty(process, "platform", { value: "linux" });
      vi.stubEnv("WSL_DISTRO_NAME", "demo");
      expect(tryFileLock(target)).toBeNull();
      expect(() => withFileLock(target, () => true)).toThrow(/could not acquire lock/);
      expect(probe).not.toHaveBeenCalled();
      release();
      withFileLock(target, () => {
        Object.defineProperty(process, "platform", { value: "win32" });
        expect(tryFileLock(target)).toBeNull();
      });
    } finally {
      probe.mockRestore();
      tmp.cleanup();
    }
  });

  it("reports a lock Windows is still deleting as held, not as an error", () => {
    const tmp = makeTempDir("phren-trylock-");
    try {
      const lockFile = path.join(tmp.path, "index-rebuild.lock");
      fs.writeFileSync(lockFile, "being deleted");
      Object.defineProperty(process, "platform", { value: "win32" });
      fail.code = "EPERM";
      expect(tryFileLock(path.join(tmp.path, "index-rebuild"))).toBeNull();
      fs.unlinkSync(lockFile);
      Object.defineProperty(process, "platform", { value: "linux" });
      expect(() => tryFileLock(path.join(tmp.path, "index-rebuild"))).toThrow(/EPERM/);
      fail.code = undefined;
      const release = tryFileLock(path.join(tmp.path, "index-rebuild"));
      expect(release).toBeTypeOf("function");
      release!();
    } finally {
      tmp.cleanup();
    }
  });

  it("surfaces a Windows permission error when no lock file exists", () => {
    const tmp = makeTempDir("phren-trylock-");
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      fail.code = "EACCES";
      expect(() => tryFileLock(path.join(tmp.path, "index-rebuild"))).toThrow(/EACCES/);
    } finally {
      tmp.cleanup();
    }
  });

  it("takes a lock whose delete finished between the refused create and the check", () => {
    const tmp = makeTempDir("phren-trylock-");
    try {
      // The holder's unlink was still pending when the create ran, and done
      // by the time tryFileLock looked: no lock file, and nobody holds it.
      Object.defineProperty(process, "platform", { value: "win32" });
      fail.code = "EPERM";
      // Again on the retry: another process took and released it in between.
      fail.times = 2;
      const release = tryFileLock(path.join(tmp.path, "owner-inbox.json"));
      expect(release).toBeTypeOf("function");
      expect(fs.existsSync(path.join(tmp.path, "owner-inbox.json.lock"))).toBe(true);
      release!();
    } finally {
      tmp.cleanup();
    }
  });
});
