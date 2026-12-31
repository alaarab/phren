// One place that knows whether a dialog, menu or modal sheet is open over the
// page. A native Studio view sits above every DOM layer, so it hides while one
// is open. Layers are found by their roles and, for the few without one, the
// classes that make them a layer; no section keeps its own list.

const LAYER_SELECTOR = [
  '[role="dialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[aria-modal="true"]',
  "dialog[open]",
  ".palette-backdrop",
  ".launch-backdrop",
  ".pause-backdrop",
  ".keys-overlay",
  ".mru-backdrop",
  ".pj-backdrop",
  ".chg-sheet",
  ".chg-code-note-sheet",
  ".chg-row-menu",
  ".sch-overlay",
  ".cd-backdrop:not([hidden])",
  ".cd-menu:not([hidden])",
  ".sb-menu.on",
  ".chat-menu:not([hidden])",
  ".home-snooze-menu:not([hidden])",
  ".layout-bar.more-open .layout-actions",
  ".pc-popover",
  ".usage-pop",
  ".update-pop",
  ".ct-lightbox",
  ".ext-consent",
  ".pt-panel",
].join(", ");

function visible(node, win) {
  for (let current = node; current; current = current.parentNode) {
    if (current.hidden === true) return false;
    const hidden = current.getAttribute?.("hidden");
    if (hidden !== undefined && hidden !== null) return false;
  }
  const read = win?.getComputedStyle ?? (typeof getComputedStyle === "function" ? getComputedStyle : null);
  if (read) {
    try {
      const style = read.call(win, node);
      if (style?.display === "none" || style?.visibility === "hidden") return false;
    } catch { /* a detached or test node has no style */ }
  }
  return true;
}

/** Whether any layer is open in `doc`. */
export function hasOpenLayer(doc = document) {
  if (typeof doc?.querySelectorAll !== "function") return false;
  for (const node of doc.querySelectorAll(LAYER_SELECTOR)) {
    if (visible(node, doc.defaultView)) return true;
  }
  return false;
}

/** Call `fn(open)` now and whenever a layer opens or closes. Returns a stop function. */
export function watchLayers(fn, doc = document) {
  let open = hasOpenLayer(doc);
  fn(open);
  const win = doc.defaultView ?? globalThis;
  const Observer = win?.MutationObserver ?? globalThis.MutationObserver;
  const target = doc.body ?? doc.documentElement;
  if (!Observer || !target) return () => {};
  const observer = new Observer(() => {
    const next = hasOpenLayer(doc);
    if (next === open) return;
    open = next;
    fn(open);
  });
  observer.observe(target, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["hidden", "class", "role", "aria-modal", "open", "style"],
  });
  return () => observer.disconnect?.();
}
