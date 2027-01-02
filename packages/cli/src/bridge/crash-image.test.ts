import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { childrenCalled, noCrashImage, noCrashImageOf } from "./crash-image.js";

describe("crash images", () => {
  it.skipIf(process.platform !== "linux")("are given up for programs that already run", async () => {
    const child = spawn("/bin/sh", ["-c", 'ulimit -S -c "$(ulimit -H -c)"; exec sleep 30'], { stdio: "ignore" });
    try {
      await expect.poll(() => childrenCalled(["sleep"])).toContain(child.pid);
      expect(await noCrashImageOf([child.pid!])).toBe(true);
      expect(await readFile(`/proc/${child.pid}/limits`, "utf8")).toMatch(/Max core file size\s+0\s/);
      expect(Number.parseInt(await readFile(`/proc/${child.pid}/coredump_filter`, "utf8"), 16)).toBe(0);
      expect(await childrenCalled(["ssh"])).not.toContain(child.pid);
    } finally { child.kill("SIGKILL"); await once(child, "exit"); }
    // One that has gone holds nothing; a program of somebody else cannot be promised for.
    expect(await noCrashImageOf([child.pid!])).toBe(true);
    if (process.getuid!() !== 0) expect(await noCrashImageOf([1])).toBe(/Max core file size\s+0\s/.test(await readFile("/proc/1/limits", "utf8")));
  });

  it("are not promised for Windows", async () => { expect(await noCrashImage("win32")).toBe(false); expect(await noCrashImageOf([1], "win32")).toBe(false); });
});
