// Finished work the owner has checked ("Looks good"), shared by Home and the
// result page, and the changes each return left, read once for both.
import { hookPost } from "../api.js";

const KEY = "phren.desktop.review.reviewed";
const CAP = 500;
/** How long the result page asks about a return; Home asks about the last day only. */
export const RECENT_MS = 3 * 86_400_000;
export const NEW_MS = 86_400_000;

function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return new Set(Array.isArray(raw) ? raw : []);
  } catch { return new Set(); }
}
let keys = null;
const all = () => (keys ??= load());
// What earlier versions marked as seen on Home ("return:<id>:<time>", a run's id) is not asked about again.
let seen = null;
function seenBefore(id) {
  try { seen ??= new Set(JSON.parse(localStorage.getItem("phren.desktop.home.seen") ?? "[]")); } catch { seen ??= new Set(); }
  return seen.has(id);
}
const listeners = new Set();

export const checked = {
  has: (key) => all().has(key),
  /** A return or scheduled run Home no longer asks about. */
  return: (receipt) => all().has(returnKey(receipt)) || seenBefore(`return:${receipt.id}:${receipt.returned?.at}`),
  run: (id) => all().has(id) || seenBefore(id),
  add(...added) {
    for (const key of added) all().add(key);
    try { localStorage.setItem(KEY, JSON.stringify([...all()].slice(-CAP))); } catch { /* storage is best effort */ }
    for (const fn of listeners) fn();
  },
  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
};

/** One return's stable key: its receipt and the moment it returned. */
export const returnKey = (receipt) => `${receipt.id}@${receipt.returned?.at ?? ""}`;

const diffs = new Map(); // return key -> promise of its changed files
/** The files a return's worker changed. A read that failed is asked again the next time. */
export function returnFiles(computer, receipt) {
  const key = returnKey(receipt);
  if (!diffs.has(key)) {
    const read = hookPost(computer, "/v1/diff", { target: receipt.target }).then((body) => (Array.isArray(body?.files) ? body.files : []));
    diffs.set(key, read);
    read.catch(() => diffs.delete(key));
    if (diffs.size > 200) diffs.delete(diffs.keys().next().value);
  }
  return diffs.get(key);
}

/** Lines added and removed in a diff's patches. */
export function countLines(files) {
  let add = 0;
  let del = 0;
  for (const file of files) for (const section of file.sections ?? []) for (const line of String(section.patch ?? "").split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) add++;
    else if (line.startsWith("-") && !line.startsWith("---")) del++;
  }
  return { add, del };
}

/** One ended turn's stable key: the session and the moment it ended. */
export const turnKey = (row) => `turn:${row.computer}/${row.child.id}@${row.child.stopped?.at ?? row.child.completion?.id ?? row.child.statusSince ?? ""}`;

/** The other computers and the phone learn that this turn was looked at. */
export function tellSeen({ computer, child: { completion, target } }) {
  if (!completion?.id || !target?.server || !target.pane) return;
  void hookPost(computer, "/v1/sessions/seen", { server: target.server, pane: target.pane, completion: completion.id }).catch(() => {});
}

const workListeners = new Set();
/** What Home asks about now, so an agent's own page can ask the same question. */
export const waitingWork = {
  items: [],
  set(items) { waitingWork.items = items; for (const fn of workListeners) fn(); },
  subscribe(fn) { workListeners.add(fn); return () => workListeners.delete(fn); },
};
