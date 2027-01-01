// Open pages and browsers in one place: web pages and simulators (previews.js) and agents' browsers with their
// recordings (browsers.js), for one agent (its Preview tab) or one computer (the Computers page).
import { el } from "../dom.js";
import { markPanel, markTab, tabKeys, tabsId } from "../shell/tablist.js";
import { mountBrowsers } from "./browsers.js";
import { mountPreviews } from "./previews.js";

/** `scope` is { computer, pane? }: with a pane, only that agent's browsers. */
export function mountPagesPane(root, scope) {
  const bar = el("div", "segments pages-switch");
  const ids = tabsId();
  tabKeys(bar);
  root.classList.add("pages-pane");
  root.replaceChildren(bar);
  const views = new Map(); // id -> { button, node, mount, handle }
  let current = "pages", visible = false;

  for (const [id, label, mount] of [["pages", "Pages", mountPreviews], ["browsers", scope.pane ? "Its browser" : "Browsers", mountBrowsers]]) {
    const button = el("button", "segment", label);
    button.type = "button";
    button.addEventListener("click", () => choose(id));
    bar.append(button);
    views.set(id, { button, node: null, mount, handle: null });
  }

  function choose(id) {
    current = id;
    for (const [key, view] of views) {
      const on = key === id;
      view.button.classList.toggle("selected", on);
      markTab(view.button, { ids, id: key, on });
      if (on && !view.node) {
        view.node = el("div", "pages-view");
        markPanel(view.node, { ids, id: key });
        root.append(view.node);
        view.handle = view.mount(view.node, { scoped: true });
        view.handle.open(scope);
      }
      if (!view.node) continue;
      view.node.hidden = !on;
      if (visible) { if (on) view.handle.show(); else view.handle.hide(); }
    }
  }
  choose(current);

  // Out of sight (another tab, the panel closed, another page) it reads nothing and holds no live picture.
  const seen = new IntersectionObserver((entries) => {
    const now = entries.at(-1).isIntersecting;
    if (now === visible) return;
    visible = now;
    const { handle } = views.get(current);
    if (now) handle.show(); else handle.hide();
  });
  seen.observe(root);

  return { close() { seen.disconnect(); for (const view of views.values()) view.handle?.destroy(); root.replaceChildren(); root.classList.remove("pages-pane"); } };
}
