// How the polled sections refresh without disturbing what is on screen: a timer
// that rests while the window is hidden, one read at a time per computer, and
// lists that swap only the rows that changed.
import { placeChildren } from "../dom.js";

/** Run `poll` every `ms` between start() and stop(). A tick that falls while the window is hidden waits for it to return. */
export function createPoll(poll, ms) {
  let timer = null;
  let missed = false;
  const visible = () => {
    if (document.hidden || !missed) return;
    missed = false;
    void poll();
  };
  return {
    start() {
      if (timer) return;
      missed = false;
      timer = setInterval(() => { if (document.hidden) missed = true; else void poll(); }, ms);
      document.addEventListener?.("visibilitychange", visible);
    },
    stop() {
      clearInterval(timer);
      timer = null;
      document.removeEventListener?.("visibilitychange", visible);
    },
  };
}

/**
 * `read(key)` for each key (a computer), never twice at once for the same one:
 * a call that arrives during a read runs one more after it, so an answer is
 * never overtaken by an older one and a silent computer holds up only itself.
 * Each read publishes its own answer; the promise settles once all of them have.
 */
export function createReads(read) {
  const running = new Map();
  function run(key) {
    const hit = running.get(key);
    if (hit) { hit.again = true; return hit.done; }
    const entry = { again: false, done: null };
    running.set(key, entry);
    entry.done = (async () => {
      try {
        do { entry.again = false; await read(key); } while (entry.again);
      } finally { running.delete(key); }
    })();
    return entry.done;
  }
  return (keys) => Promise.all(keys.map(run));
}

const drawn = new WeakMap(); // parent -> Map(key -> { node, html, data })

/** Focus the node at the same place in `next` as the focused one inside `old`. */
function moveFocus(old, next, active) {
  const path = [];
  for (let node = active; node !== old; node = node.parentNode) path.unshift([...node.parentNode.children].indexOf(node));
  let node = next;
  for (const index of path) node = node?.children[index];
  if (node?.tagName === active.tagName) node.focus({ preventScroll: true });
}

/**
 * Make `items` the children of `parent`, keeping the node already there for a
 * key whose fresh node was built the same: its focus, selection, hover, typed
 * text and any inline confirm stay. `data` covers what a row's handlers use but
 * its markup does not show. Returns Map(key -> the node now in the page).
 */
export function patchChildren(parent, items) {
  const before = drawn.get(parent) ?? new Map();
  const after = new Map();
  const replaced = [];
  for (const { key, node, data } of items) {
    if (!node) continue;
    let id = String(key);
    for (let n = 2; after.has(id); n++) id = `${key}#${n}`;
    const html = node.outerHTML;
    const extra = data === undefined ? "" : JSON.stringify(data);
    const old = before.get(id);
    if (old && old.html === html && old.data === extra && old.node.parentNode === parent) { after.set(id, old); continue; }
    if (old) replaced.push([old.node, node]);
    after.set(id, { node, html, data: extra });
  }
  const active = document.activeElement;
  const focused = active && replaced.find(([old]) => old.contains(active));
  placeChildren(parent, [...after.values()].map((entry) => entry.node));
  drawn.set(parent, after);
  if (focused) moveFocus(focused[0], focused[1], active);
  return new Map([...after].map(([key, entry]) => [key, entry.node]));
}

/** Write text only when it differs, so an unchanged label keeps its text node (and a selection in it). */
export function setText(node, text) { if (node.textContent !== text) node.textContent = text; }

// A fixed deadline from the first answer. A steady stream cannot defer a paint.
// Flush early when the whole round is complete or a prefetched view opens.
export function createPaint(draw, delay = 200) {
  let timer = null;
  function cancel() { clearTimeout(timer); timer = null; }
  function flush() {
    if (timer === null) return;
    cancel();
    draw();
  }
  function schedule() {
    if (timer === null) timer = setTimeout(flush, delay);
  }
  return { schedule, flush, cancel };
}

// Keep displayed rows in place as new computers answer. New rows retain their
// own sort order. Forget removed keys so the list does not grow between rounds.
export function stableOrder() {
  let positions = new Map();
  return (rows, key = (row) => row) => {
    const rank = (row) => positions.get(key(row)) ?? Infinity;
    rows.sort((a, b) => rank(a) - rank(b));
    positions = new Map(rows.map((row, index) => [key(row), index]));
    return rows;
  };
}
