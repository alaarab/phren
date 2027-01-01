// Runs before the first paint (a plain blocking script in index.html's head): puts back the colours
// theme.js last applied, so a saved theme is not drawn as Charcoal until the modules have loaded.
// initTheme() then applies the same theme from tokens.json, which stays the source of the colours.
(() => {
  try {
    const { id, vars, scheme } = JSON.parse(localStorage.getItem("phren.desktop.theme.boot"));
    if (id !== localStorage.getItem("phren.desktop.theme")) return;
    const { style, dataset } = document.documentElement;
    for (const [name, value] of Object.entries(vars)) if (name.startsWith("--")) style.setProperty(name, value);
    style.colorScheme = dataset.scheme = scheme === "light" ? "light" : "dark";
  } catch { /* nothing saved, or storage unavailable: theme.css's Charcoal stands */ }
})();
