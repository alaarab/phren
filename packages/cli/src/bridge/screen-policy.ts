import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { PairedPhone } from "./owner-proof.js";
import { atomicInPrivateDir, bridgeRoot } from "./protocol.js";

/**
 * Whether phones may view this computer's whole screen, which ones, and whether
 * they may also use its mouse and keyboard (`control`). Switched on
 * with `phren screen on` at the computer, behind the system's own password prompt,
 * and kept in a file that belongs to root: a program of the same user can
 * neither write it, replace it nor add a phone to it without root.
 *
 * That protects the switch, not the computer. The Hook, its helpers and the
 * list of paired phones are still files of that user, so a hostile program
 * there can go around all of this. Every text about it therefore says
 * protection against mistakes, not a lock.
 */
export const SCREEN_PROTECTION = "mistakes";
const FOLDER = "/Library/Application Support/Phren", LINUX_FOLDER = "/etc/phren";
const MAX_POLICY_BYTES = 65_536;

const phoneName = z.string().min(1).max(40).refine(value => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) && value.trim() === value, "A name is 1 to 40 characters.");
const policySchema = z.object({
  version: z.literal(1), id: z.string().uuid(), since: z.string().datetime(), uid: z.number().int().min(0),
  phones: z.array(z.object({ key: z.string().regex(/^[A-Za-z0-9+/]{43}=$/), name: phoneName }).strict()).min(1).max(16),
  control: z.literal(true).optional(),
}).strict();
export type ScreenPolicy = z.infer<typeof policySchema>;
export type ScreenPhone = ScreenPolicy["phones"][number];

export interface PolicyPlace {
  file: string;
  /** Who must own the file and every folder above it, up to `top`. */
  owner: number;
  top: string;
  uid: number;
}
export function policyPlace(uid = process.getuid?.() ?? 0, platform: NodeJS.Platform = process.platform): PolicyPlace {
  return { file: path.posix.join(platform === "linux" ? LINUX_FOLDER : FOLDER, `screen-${uid}.json`), owner: 0, top: "/", uid };
}

/**
 * The policy, or undefined when there is none or its owner or modes would have
 * let this user write it. On a Mac, access control lists do not show in modes
 * and are not read: `installCommand` takes them off the folder and the file, and
 * only root could add one again. One on a folder further up would go unnoticed.
 * On Linux what such a list allows shows as the group's rights.
 */
export async function readScreenPolicy(place = policyPlace()): Promise<ScreenPolicy | undefined> {
  try {
    const writable = (info: { uid: number; mode: number }) => info.uid !== place.owner || (info.mode & 0o022) !== 0;
    for (let folder = path.dirname(place.file); ; folder = path.dirname(folder)) {
      const info = await lstat(folder);
      if (!info.isDirectory() || writable(info)) return undefined;
      if (folder === place.top || folder === path.dirname(folder)) break;
    }
    const file = await open(place.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || writable(info) || info.size > MAX_POLICY_BYTES) return undefined;
      const policy = policySchema.parse(JSON.parse(await file.readFile("utf8")));
      return policy.uid === place.uid ? policy : undefined;
    } finally { await file.close(); }
  } catch { return undefined; }
}

const offFile = () => path.join(bridgeRoot(), "screen", "off.json");

/**
 * The policy in force. Switching off never needs a password: it leaves a note
 * naming the policy it ends, and a note that cannot be read ends any.
 */
export async function activeScreenPolicy(place = policyPlace()): Promise<ScreenPolicy | undefined> {
  const policy = await readScreenPolicy(place);
  if (!policy) return undefined;
  let note: string;
  try { note = await readFile(offFile(), "utf8"); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? policy : undefined; }
  try {
    const { ends } = JSON.parse(note) as { ends?: unknown };
    return typeof ends === "string" && ends !== policy.id ? policy : undefined;
  } catch { return undefined; }
}

/** Ends viewing at once, without a password. */
export async function endScreenPolicy(policy: ScreenPolicy): Promise<void> {
  await atomicInPrivateDir(offFile(), { ends: policy.id }, 0o600);
}

/**
 * Ends viewing when one of these phones may view, before its key goes: pairing
 * the same key again must not bring viewing back. It ends for every phone, since
 * the note names the whole policy. The note is written although one is there: it
 * may be one that cannot be read. Answers whether the policy named one of them.
 */
export async function endScreenPolicyFor(phones: Set<string>, place = policyPlace()): Promise<boolean> {
  const policy = await readScreenPolicy(place);
  if (!policy?.phones.some(phone => phones.has(phone.key))) return false;
  await endScreenPolicy(policy);
  return true;
}

/** A short mark of a phone's key, to tell two phones apart. */
export function phoneMark(key: string): string {
  return createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 8);
}
export const defaultPhoneName = (phone: PairedPhone) => phone.kind === "iphone" ? "iPhone" : "Android phone";

export function newScreenPolicy(phones: ScreenPhone[], place = policyPlace(), control = false): ScreenPolicy {
  return policySchema.parse({ version: 1, id: randomUUID(), since: new Date().toISOString(), uid: place.uid, phones, ...(control ? { control: true } : {}) });
}

const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** What root runs. The content travels in the command itself: a file of this user could change under it. */
export function installCommand(policy: ScreenPolicy, place = policyPlace(), platform: NodeJS.Platform = process.platform): string {
  const folder = quoted(path.dirname(place.file)), content = Buffer.from(JSON.stringify(policy)).toString("base64");
  if (platform === "linux") {
    return [
      "set -e", "umask 022", `d=${folder}`, `/bin/mkdir -p "$d"`, `test ! -L "$d"`, `/bin/chown root:root "$d"`, `/bin/chmod 755 "$d"`,
      `t=$(/bin/mktemp "$d/.screen.XXXXXXXX")`, `/bin/echo ${content} | /bin/base64 -d > "$t"`, `/bin/chown root:root "$t"`, `/bin/chmod 644 "$t"`,
      `/bin/mv -f "$t" ${quoted(place.file)}`,
    ].join("; ");
  }
  return [
    "set -e", "umask 022", `d=${folder}`, `/bin/mkdir -p "$d"`, `test ! -L "$d"`,
    `/usr/sbin/chown root:wheel "$d"`, `/bin/chmod -N "$d" || true`, `/bin/chmod 755 "$d"`,
    `t=$(/usr/bin/mktemp "$d/.screen.XXXXXXXX")`,
    `/bin/echo ${content} | /usr/bin/base64 -D > "$t"`,
    `/usr/sbin/chown root:wheel "$t"`, `/bin/chmod -N "$t" || true`, `/bin/chmod 644 "$t"`,
    `/bin/mv -f "$t" ${quoted(place.file)}`,
  ].join("; ");
}
export function removeCommand(place = policyPlace()): string { return `/bin/rm -f ${quoted(place.file)}`; }

export type AdminResult = "done" | "cancelled" | "failed";
/** Runs one command as root after the system itself asked: macOS with `prompt` in its window, a Linux desktop
 * in its own words, which show the command instead. pkexec answers 126 when the person closes the window. */
export function runAsAdmin(command: string, prompt: string, platform: NodeJS.Platform = process.platform): Promise<AdminResult> {
  return new Promise(resolve => {
    if (platform === "linux") {
      execFile("/usr/bin/pkexec", ["/bin/sh", "-c", command], { timeout: 300_000, killSignal: "SIGKILL" },
        error => resolve(!error ? "done" : (error as { code?: unknown }).code === 126 ? "cancelled" : "failed"));
      return;
    }
    execFile("/usr/bin/osascript", ["-e", "on run argv", "-e", "do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges", "-e", "end run", command, prompt],
      { timeout: 300_000, killSignal: "SIGKILL" }, (error, _stdout, stderr) => resolve(!error ? "done" : /-128\b/.test(String(stderr)) ? "cancelled" : "failed"));
  });
}
