import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

/** When a program crashes the system can write its memory to disk. What the
 * words of a private chat pass through gives that up: the size allowed for
 * such an image goes to 0 and, on Linux, no memory is put in one at all, for
 * crash handlers that do not look at the size. */

const exec = promisify(execFile);
const FILTER = "/proc/self/coredump_filter";
const none = async (pid: number | "self") => /^Max core file size\s+0\s/m.test(await readFile(`/proc/${pid}/limits`, "utf8"));

/** For a shell about to become the program; on a system without the filter the size alone counts. */
export const NO_CRASH_IMAGE_SH = `ulimit -c 0 && { [ ! -e ${FILTER} ] || echo 0 > ${FILTER}; }`;

/** Gives up this process's own image. False when that cannot be done or be seen to be done. Programs it starts later inherit it, but may raise the size again. */
export async function noCrashImage(platform: NodeJS.Platform = process.platform): Promise<boolean> {
  try {
    if (platform === "win32") return false;
    // A child has the same limit as this process, which Node cannot ask for itself.
    if (platform !== "linux") return (await exec("/bin/sh", ["-c", "ulimit -c"])).stdout.trim() === "0";
    await writeFile(FILTER, "0");
    if (!await none("self")) await exec("prlimit", ["--pid", String(process.pid), "--core=0:"]);
    return await none("self") && Number.parseInt(await readFile(FILTER, "utf8"), 16) === 0;
  } catch { return false; }
}

/** The same for running programs of this user, as a desktop app's windows are. Elsewhere than on Linux they have what this process has. */
export async function noCrashImageOf(pids: number[], platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== "linux") return noCrashImage(platform);
  const done = await Promise.all(pids.map(async pid => {
    try {
      // A program closed off by its sandbox refuses this one; the size says enough for it.
      await writeFile(`/proc/${pid}/coredump_filter`, "0").catch(() => {});
      if (!await none(pid)) await exec("prlimit", ["--pid", String(pid), "--core=0:"]);
      return await none(pid);
    } catch { return !await readFile(`/proc/${pid}/limits`).then(() => true, () => false); } // one that has just ended holds nothing
  }));
  return done.every(Boolean);
}

const nameOf = (pid: number) => readFile(`/proc/${pid}/comm`, "utf8").then(name => name.trim(), () => "");

/** The programs `pid` started itself that are called one of `names`. Linux only; elsewhere none. */
export async function childrenOf(names: string[], pid: number = process.pid): Promise<number[]> {
  const children = (await readFile(`/proc/${pid}/task/${pid}/children`, "utf8").catch(() => "")).split(" ").filter(Boolean).map(Number);
  const called = await Promise.all(children.map(nameOf));
  return children.filter((_child, index) => names.includes(called[index]));
}

/** This program's own processes below `pid`, those its processes started in turn too, but no other program. Linux only; elsewhere none. */
export async function ownProcesses(pid: number = process.pid): Promise<number[]> {
  const own = await childrenOf([await nameOf(process.pid)], pid);
  return [...own, ...(await Promise.all(own.map(ownProcesses))).flat()];
}
