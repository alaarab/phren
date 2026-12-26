import { randomUUID } from "node:crypto";
import * as fs from "fs";
import * as path from "path";

/** Use the sandbox's canonical target so an edit through a link keeps the link.
 * Patch callers check and back up the original just before installation. */
export function replaceFile(
  target: string,
  data: string | Buffer,
  mode?: number,
  beforeReplace?: (inPlace: boolean) => void,
): void {
  const original = fs.lstatSync(target, { throwIfNoEntry: false });
  if (original && !original.isFile()) throw new Error(`Cannot replace ${target}.`);
  const permissions = mode ?? original?.mode;
  const temp = path.join(path.dirname(target), `.phren-write-${randomUUID()}`);
  try {
    fs.writeFileSync(temp, data, { flag: "wx", mode: permissions === undefined ? undefined : permissions & 0o777 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw err;
    if (fs.lstatSync(temp, { throwIfNoEntry: false })) {
      fs.unlinkSync(temp);
      throw err;
    }
    // Some folders allow editing an existing file but forbid new entries.
    if (!original || (code !== "EACCES" && code !== "EPERM")) throw err;
    fs.accessSync(target, fs.constants.W_OK);
    const previous = fs.readFileSync(target);
    beforeReplace?.(true);
    try { fs.writeFileSync(target, data); }
    catch (failure) {
      fs.writeFileSync(target, previous);
      throw failure;
    }
    return;
  }
  try {
    // Creation applies the umask even when a mode was supplied.
    if (permissions !== undefined) fs.chmodSync(temp, permissions & 0o777);
    beforeReplace?.(false);
    fs.renameSync(temp, target);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}
