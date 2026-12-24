export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/**
 * Make `nodes` the children of `parent`, touching only what is out of place: a node that keeps its
 * order is never detached, so it keeps focus, hover, scroll and running animations. Nothing at all
 * happens when the children already match. Returns whether anything changed.
 */
export function placeChildren(parent, nodes) {
  const current = [...parent.children];
  if (current.length === nodes.length && nodes.every((node, i) => node === current[i])) return false;
  const active = document.activeElement;
  const at = new Map(current.map((node, i) => [node, i]));
  const kept = nodes.filter((node) => at.has(node));
  if (!kept.length) { parent.replaceChildren(...nodes); return true; }
  // The longest run of kept nodes already in order stays put; the rest move around it.
  const tails = []; // tails[k]: index in `kept` ending the best run of length k + 1
  const before = [];
  kept.forEach((node, i) => {
    let low = 0, high = tails.length;
    while (low < high) { const mid = (low + high) >> 1; if (at.get(kept[tails[mid]]) < at.get(node)) low = mid + 1; else high = mid; }
    before[i] = low ? tails[low - 1] : -1;
    tails[low] = i;
  });
  const still = new Set();
  for (let i = tails.at(-1); i >= 0; i = before[i]) still.add(kept[i]);
  const wanted = new Set(nodes);
  for (const node of current) if (!wanted.has(node)) node.remove();
  let next = null;
  for (const node of [...nodes].reverse()) {
    // moveBefore carries focus, scroll and animations along; insertBefore is for new nodes and older browsers.
    if (!still.has(node)) {
      if (parent.moveBefore && node.parentNode === parent) parent.moveBefore(node, next);
      else parent.insertBefore(node, next);
    }
    next = node;
  }
  if (active !== document.activeElement && parent.contains(active)) active.focus({ preventScroll: true });
  return true;
}
