// This blocking script receives tokens.json from the daemon in the same response.
// Use the installed palettes for both first paint and live changes. An old cached
// palette can belong to a removed theme or to yesterday's computer appearance.
globalThis.phrenPalette = (() => {
  const { themes, density } = phrenThemeTokens;
  const fields = {
    background: "--bg", sunken: "--sunken", surface: "--surface", card: "--card", raised: "--raised",
    toolPanel: "--tool", text: "--text", secondary: "--text-2", muted: "--muted", dim: "--dim",
    accent: "--accent", hover: "--accent-hover", solid: "--accent-solid", link: "--link",
    stateWorking: "--working", stateWaiting: "--waiting", stateDone: "--done", danger: "--danger",
    path: "--path", branch: "--branch",
  };
  const key = "phren.desktop.theme";
  const light = matchMedia("(prefers-color-scheme: light)");
  function read(name) {
    try { return localStorage.getItem(name); } catch { return null; }
  }
  const follows = () => read(key + ".follow") === "on";
  const installed = id => Object.hasOwn(themes, id);
  function preferred() {
    if (follows()) {
      if (light.matches) return "daylight";
      const dark = read(key + ".dark");
      return installed(dark) && dark !== "daylight" ? dark : "midnight";
    }
    const saved = read(key);
    return installed(saved) ? saved : "midnight";
  }
  function paint(id) {
    const root = document.documentElement;
    const theme = themes[id];
    for (const [field, name] of Object.entries(fields)) root.style.setProperty(name, theme[field]);
    const day = id === "daylight";
    root.style.setProperty("--border", day ? "rgba(0, 0, 0, 0.08)" : "rgba(255, 255, 255, 0.07)");
    root.style.setProperty("--border-strong", day ? "rgba(0, 0, 0, 0.16)" : "rgba(255, 255, 255, 0.14)");
    root.style.colorScheme = root.dataset.scheme = day ? "light" : "dark";
    root.dataset.theme = id;
  }
  for (const [name, value] of Object.entries(density)) document.documentElement.style.setProperty("--" + name, value);
  paint(preferred());
  return { key, light, follows, installed, preferred, paint, themes };
})();
