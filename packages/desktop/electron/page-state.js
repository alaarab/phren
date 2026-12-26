// The page's settings, drafts and open tabs live in localStorage, which belongs
// to one port. A copy beside the window state carries them to another port when
// a different program holds the usual one, and back again afterwards.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const MAX_BYTES = 24 * 1024 * 1024;

/** `{ origin, entries }`, or null when missing or damaged. */
function readCopy(file) {
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    const { origin, entries } = saved ?? {};
    if (typeof origin !== "string" || !entries || typeof entries !== "object" || Array.isArray(entries)) return null;
    return Object.values(entries).every((value) => typeof value === "string") ? { origin, entries } : null;
  } catch {
    return null; // first launch, or a damaged file
  }
}

/** What the page at `origin` starts with: the copied entries when another origin
 * wrote last, else null (its own localStorage is the newest). */
export function pageStateFor(file, origin) {
  const saved = readCopy(file);
  return saved && saved.origin !== origin ? saved.entries : null;
}

/** Copy the page's entries. `usual` says the page is at its usual port: elsewhere
 * a first copy is not made, or an almost empty page would replace the one there. */
export function savePageState(file, origin, entries, { usual }) {
  if (!usual && !readCopy(file)) return false;
  const text = JSON.stringify({ origin, entries });
  if (Buffer.byteLength(text) > MAX_BYTES) return false;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
    chmodSync(`${file}.tmp`, 0o600);
    renameSync(`${file}.tmp`, file);
    return true;
  } catch {
    return false; // the page still has its own localStorage
  }
}
