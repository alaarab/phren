// What the shell remembers between launches besides the window's place: the
// daemon's port and the colour the window is drawn in before the page paints.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const COLOR = /^#[0-9a-f]{6}$/i;
const validPort = (value) => Number.isInteger(value) && value >= 1024 && value <= 65535;

/** `{ port, background }`, each null when missing or not usable. */
export function readShellState(file) {
  let saved = null;
  try { saved = JSON.parse(readFileSync(file, "utf8")); } catch { /* first launch, or a damaged file */ }
  return {
    port: validPort(saved?.port) ? saved.port : null,
    background: COLOR.test(saved?.background) ? saved.background : null,
  };
}

/** Write the fields of `patch` that are usable and changed. */
export function saveShellState(file, patch) {
  const current = readShellState(file);
  const next = { ...current };
  if (validPort(patch.port)) next.port = patch.port;
  if (COLOR.test(patch.background)) next.background = patch.background;
  if (next.port === current.port && next.background === current.background) return;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(next));
    renameSync(`${file}.tmp`, file);
  } catch {
    // Without it the next launch only starts at another port.
  }
}
