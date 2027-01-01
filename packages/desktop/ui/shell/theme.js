// theme-boot.js applies the installed palette before the app modules load.
const palette = globalThis.phrenPalette;
const { key, light, preferred, paint } = palette;

function write(name, value) {
  try { localStorage.setItem(name, value); } catch { /* storage unavailable */ }
}

export function themes() {
  return Object.entries(palette.themes).map(([id, theme]) => ({ id, name: theme.name }));
}

export function currentTheme() { return document.documentElement.dataset.theme; }
export const followsSystem = palette.follows;

function notify() {
  const { scheme, theme: id } = document.documentElement.dataset;
  document.dispatchEvent(new CustomEvent("phren:theme", { detail: { id, scheme } }));
}

/** A theme chosen by hand stays on until following is enabled again. */
export async function applyTheme(id) {
  if (!palette.installed(id)) return currentTheme();
  write(key + ".follow", "off");
  return activate(id);
}

function activate(id) {
  if (currentTheme() !== id) paint(id);
  if (id !== "daylight") write(key + ".dark", id);
  write(key, id);
  notify();
  return id;
}

/** Turning following off keeps the theme on screen. */
export async function followSystem(on) {
  write(key + ".follow", on ? "on" : "off");
  return activate(on ? preferred() : currentTheme());
}

export async function initTheme() {
  light.addEventListener("change", () => { if (followsSystem()) activate(preferred()); });
  window.addEventListener("storage", event => {
    if (event.key !== null && ![key, key + ".follow", key + ".dark"].includes(event.key)) return;
    // Read the latest complete choice. Never write it back from a receiving window.
    const id = preferred();
    if (currentTheme() !== id) paint(id);
    notify();
  });
  return activate(preferred());
}
