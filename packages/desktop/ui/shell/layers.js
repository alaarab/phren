// Whether the page's own content is really on top of the Studio area. A native
// WebContentsView lies above every DOM element, so before showing it we ask the
// page what elementFromPoint hits across the area. No layer names are listed:
// a backdrop, menu or future dialog is simply something else on top.

const ACROSS_STEP = 64;
const DOWN_STEP = 24;

function hitInside(area, doc, x, y) {
  if (typeof doc?.elementFromPoint !== "function") return false;
  const hit = doc.elementFromPoint(x, y);
  return !!hit && (hit === area || area.contains?.(hit) === true);
}

/** True when the area is visible and every tested point on it belongs to it. */
export function areaOnTop(area, doc = document) {
  const rect = area?.getBoundingClientRect?.();
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return false;
  const left = Number(rect.left ?? rect.x ?? 0);
  const top = Number(rect.top ?? rect.y ?? 0);
  const width = Number(rect.width);
  const height = Number(rect.height);
  let columns = Math.max(1, Math.ceil(width / ACROSS_STEP));
  let rows = Math.max(1, Math.ceil(height / DOWN_STEP));
  // A pixel inside the borders: on the window's own edge elementFromPoint finds nothing.
  // An even number of gaps keeps the middle of the area on the grid.
  if (columns % 2 === 1) columns += 1;
  if (rows % 2 === 1) rows += 1;
  for (let row = 0; row <= rows; row += 1) {
    const y = top + 1 + (Math.max(0, height - 2) * row) / rows;
    for (let column = 0; column <= columns; column += 1) {
      const x = left + 1 + (Math.max(0, width - 2) * column) / columns;
      if (!hitInside(area, doc, x, y)) return false;
    }
  }
  return true;
}

/** Call `fn(onTop)` now and when the page, window size or scroll changes it, at most once a frame. */
export function watchAreaTop(area, fn, doc = document) {
  const win = doc?.defaultView ?? globalThis;
  let last = areaOnTop(area, doc);
  let scheduled = false;
  let stopped = false;
  let frame = null;
  let timer = null;

  const check = () => {
    scheduled = false;
    if (stopped) return;
    const next = areaOnTop(area, doc);
    if (next === last) return;
    last = next;
    fn(next);
  };
  const schedule = () => {
    if (stopped || scheduled) return;
    scheduled = true;
    if (typeof win?.requestAnimationFrame === "function") {
      frame = win.requestAnimationFrame(check);
    } else {
      timer = setTimeout(check, 16);
    }
  };

  fn(last);
  const Observer = win?.MutationObserver ?? globalThis.MutationObserver;
  const target = doc?.body ?? doc?.documentElement;
  let observer = null;
  if (Observer && target) {
    observer = new Observer(schedule);
    observer.observe(target, { childList: true, subtree: true, attributes: true });
  }
  win?.addEventListener?.("resize", schedule);
  win?.addEventListener?.("scroll", schedule, true);

  return {
    check,
    stop() {
      stopped = true;
      observer?.disconnect?.();
      if (frame !== null) win?.cancelAnimationFrame?.(frame);
      if (timer !== null) clearTimeout(timer);
      win?.removeEventListener?.("resize", schedule);
      win?.removeEventListener?.("scroll", schedule, true);
    },
  };
}
