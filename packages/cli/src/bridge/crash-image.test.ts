import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { childrenOf, noCrashImage, noCrashImageOf, ownProcesses } from "./crash-image.js";

describe("crash images", () => {
  it.skipIf(process.platform !== "linux")("are given up for programs that already run", async () => {
    const child = spawn("/bin/sh", ["-c", 'ulimit -S -c "$(ulimit -H -c)"; exec sleep 30'], { stdio: "ignore" });
    try {
      await expect.poll(() => childrenOf(["sleep"])).toContain(child.pid);
      expect(await noCrashImageOf([child.pid!])).toBe(true);
      expect(await readFile(`/proc/${child.pid}/limits`, "utf8")).toMatch(/Max core file size\s+0\s/);
      expect(Number.parseInt(await readFile(`/proc/${child.pid}/coredump_filter`, "utf8"), 16)).toBe(0);
      expect(await childrenOf(["ssh"])).not.toContain(child.pid);
    } finally { child.kill("SIGKILL"); await once(child, "exit"); }
    // One that has gone holds nothing; a program of somebody else cannot be promised for.
    expect(await noCrashImageOf([child.pid!])).toBe(true);
    if (process.getuid!() !== 0) expect(await noCrashImageOf([1])).toBe(/Max core file size\s+0\s/.test(await readFile("/proc/1/limits", "utf8")));
  });

  it.skipIf(process.platform !== "linux")("reach this program's own processes at any depth, and no other program's", async () => {
    // A program of ours that starts one more of itself and another program.
    const inner = "setInterval(() => {}, 1000)";
    const outer = `const { spawn } = require("node:child_process"); const own = spawn(process.execPath, ["-e", ${JSON.stringify(inner)}]), other = spawn("sleep", ["30"]);
      process.once("SIGTERM", () => { own.kill("SIGKILL"); other.kill("SIGKILL"); process.exit(); }); console.log(JSON.stringify([own.pid, other.pid])); ${inner}`;
    const child = spawn(process.execPath, ["-e", outer], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const [own, other] = JSON.parse(String((await once(child.stdout!, "data"))[0])) as number[];
      await expect.poll(() => ownProcesses()).toEqual(expect.arrayContaining([child.pid, own]));
      expect(await ownProcesses()).not.toContain(other);
    } finally { child.kill("SIGTERM"); await once(child, "exit"); }
  });

  it("are not promised for Windows", async () => { expect(await noCrashImage("win32")).toBe(false); expect(await noCrashImageOf([1], "win32")).toBe(false); });
});
