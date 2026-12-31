// Whether the page's own content is really on top of the Studio area. A native
// WebContentsView lies above every DOM element, so before showing it we ask the
// page what elementFromPoint hits across the area. No layer names are listed:
// a backdrop, menu or future dialog is simply something else on top.

const INSET = 4;
const EDGE_STEP = 80;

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
  const right = left + width;
  const bottom = top + height;
  const midX = left + width / 2;
  const midY = top + height / 2;
  const dx = Math.min(INSET, width / 2);
  const dy = Math.min(INSET, height / 2);
  const points = [
    [midX, midY],
    [left + dx, top + dy],
    [right - dx, top + dy],
    [left + dx, bottom - dy],
    [right - dx, bottom - dy],
    [midX, top + dy],
    [midX, bottom - dy],
    [left + dx, midY],
    [right - dx, midY],
  ];
  for (const [x, y] of points) {
    if (!hitInside(area, doc, x, y)) return false;
  }
  // Menus open from the bar above: walk the upper edge so a narrow menu between
  // the fixed points cannot slip through.
  const span = Math.max(0, width - dx * 2);
  const steps = Math.max(1, Math.ceil(span / EDGE_STEP));
  for (let i = 0; i <= steps; i += 1) {
    const x = left + dx + (span * i) / steps;
    if (!hitInside(area, doc, x, top + dy)) return false;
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
