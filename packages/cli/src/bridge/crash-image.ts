import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

/** When a program crashes the system can write its memory to disk. What the
 * words of a private chat pass through gives that up: the size allowed for
 * such an image goes to 0 and, on Linux, no memory is put in one at all, for
 * crash handlers that do not look at the size. */

const exec = promisify(execFile);
const FILTER = "/proc/self/coredump_filter";

/** For a shell about to become the program; on a system without the filter the size alone counts. */
export const NO_CRASH_IMAGE_SH = `ulimit -c 0 && { [ ! -e ${FILTER} ] || echo 0 > ${FILTER}; }`;

/** Gives up this process's own image. False when that cannot be done or be seen to be done. Programs it starts later inherit it, but may raise the size again. */
export async function noCrashImage(platform: NodeJS.Platform = process.platform): Promise<boolean> {
  try {
    if (platform === "win32") return false;
    // A child has the same limit as this process, which Node cannot ask for itself.
    if (platform !== "linux") return (await exec("/bin/sh", ["-c", "ulimit -c"])).stdout.trim() === "0";
    const given = async () => /^Max core file size\s+0\s/m.test(await readFile("/proc/self/limits", "utf8"));
    await writeFile(FILTER, "0");
    if (!await given()) await exec("prlimit", ["--pid", String(process.pid), "--core=0:"]);
    return await given() && Number.parseInt(await readFile(FILTER, "utf8"), 16) === 0;
  } catch { return false; }
}
