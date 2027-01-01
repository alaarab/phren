// How a key binding reads in visible text: Mac symbols on a Mac, Ctrl/Alt
// words elsewhere. No imports so any UI module can use it.

/** True on macOS by the browser's own report or the desktop's platform class. */
export function isMac() {
  const nav = typeof navigator !== "undefined" ? navigator : null;
  if (nav && (/mac/i.test(nav.userAgent || "") || /mac/i.test(nav.platform || ""))) return true;
  const doc = typeof document !== "undefined" ? document : null;
  return Boolean(doc?.documentElement?.classList?.contains?.("platform-darwin"));
}

const MAC_MODS = { cmd: "⌘", super: "⌘", ctrl: "⌃", alt: "⌥", shift: "⇧" };
const PC_MODS = { cmd: "Ctrl", super: "Super", ctrl: "Ctrl", alt: "Alt", shift: "Shift" };
const KEY_NAMES = {
  enter: "Enter", tab: "Tab", space: "Space", esc: "Esc", escape: "Esc",
  backspace: "Backspace", delete: "Delete", pagedown: "PgDn", pageup: "PgUp",
  arrowup: "Up", arrowdown: "Down", arrowleft: "Left", arrowright: "Right",
};

/** "cmd+k" → "⌘K" on a Mac, "Ctrl+K" elsewhere; modifiers keep their order. */
export function keyText(binding, mac = isMac()) {
  const text = String(binding);
  const parts = text.split("+");
  if (text.endsWith("++")) parts.splice(parts.length - 2, 2, "+");
  const mods = [];
  let key = "";
  for (const part of parts) {
    if (part in MAC_MODS) mods.push(mac ? MAC_MODS[part] : PC_MODS[part]);
    else key = part;
  }
  const name = key.length === 1 ? key.toUpperCase()
    : key ? KEY_NAMES[key.toLowerCase()] ?? key[0].toUpperCase() + key.slice(1) : "";
  return mac ? mods.join("") + name : [...mods, name].filter(Boolean).join("+");
}
