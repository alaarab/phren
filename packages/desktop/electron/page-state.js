// The page's settings, drafts and open tabs live in localStorage, which belongs
// to one port. A copy beside the window state carries them to another port when
// a different program holds the usual one, and back again afterwards.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import tokens from "../ui/tokens.json" with { type: "json" };

const MAX_BYTES = 24 * 1024 * 1024;

/** `{ origin, entries }`, or null when there is none or it is damaged. Throws when it is there but cannot be read. */
function readCopy(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const { origin, entries } = JSON.parse(text) ?? {};
    if (typeof origin !== "string" || !entries || typeof entries !== "object" || Array.isArray(entries)) return null;
    return Object.values(entries).every((value) => typeof value === "string") ? { origin, entries } : null;
  } catch {
    return null;
  }
}

export function createPageState(file) {
  let copy; // undefined until the file was read once; after that the newest copy, written or not
  let unwritten = null;
  let writing = null;
  let running = null; // the same write, also after `flush` stopped waiting for it
  /** False when the file cannot be read now: it may hold the only good copy, so it is left alone. */
  const loaded = () => {
    if (copy !== undefined) return true;
    try { copy = readCopy(file); return true; } catch { return false; }
  };
  const replace = (temporary) => {
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
  };
  const write = async () => {
    while (unwritten !== null) {
      const text = unwritten;
      unwritten = null;
      try {
        mkdirSync(path.dirname(file), { recursive: true });
        await writeFile(`${file}.tmp`, text, { mode: 0o600 });
        // Skipped when `flush` has written this or something newer meanwhile.
        if (writing) {
          replace(`${file}.tmp`);
          if (unwritten === null) last = null;
        }
      } catch { /* the page still has its own localStorage */ }
    }
    writing = null;
  };
  let last = null;
  return {
    /** Match theme-boot.js before BrowserWindow has a renderer. */
    initialBackground(dark) {
      if (!loaded() || !copy) return null;
      const key = "phren.desktop.theme";
      const entries = copy.entries;
      let id = entries[key];
      if (entries[key + ".follow"] === "on") {
        id = dark ? entries[key + ".dark"] : "daylight";
        if (dark && id === "daylight") id = "midnight";
      }
      return (Object.hasOwn(tokens.themes, id) ? tokens.themes[id] : tokens.themes.midnight).background;
    },
    /** What the page at `origin` starts with: the copied entries when another origin
     * wrote last, else null (its own localStorage is the newest). */
    entriesFor(origin) {
      return loaded() && copy && copy.origin !== origin ? copy.entries : null;
    },
    /** Copy the page's entries. `usual` says the page is at its usual port: elsewhere a first
     * copy is not made, or an almost empty page would replace the one there. */
    save(origin, entries, { usual }) {
      if (!loaded() || (!usual && !copy)) return false;
      const text = JSON.stringify({ origin, entries });
      if (Buffer.byteLength(text) > MAX_BYTES) return false;
      copy = { origin, entries };
      last = unwritten = text;
      writing ??= running = write();
      return true;
    },
    /** Write what is not on disk yet, before the app ends. */
    flush() {
      if (last === null) return;
      writing = null;
      unwritten = null;
      try {
        writeFileSync(`${file}.last.tmp`, last, { mode: 0o600 });
        replace(`${file}.last.tmp`);
        last = null;
      } catch { /* as above */ }
    },
    /** Settled once nothing is waiting to be written and no write still runs. */
    idle: () => running ?? Promise.resolve(),
  };
}
