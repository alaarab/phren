// One last successful answer and one pending request per computer. Never persist
// Hook data. A write can detach an older request before starting a fresh read.
import { DISPATCH_LIST, hookGet, hookPost } from "../api.js";

export function resource(fetchValue, freshMs = 10_000) {
  const entries = new Map();
  function read(computer, { force = false, now = Date.now, load = fetchValue } = {}) {
    let entry = entries.get(computer) ?? {};
    // A refresh asks anew: a slow background request may carry an answer older than the click.
    if (entry.pending && (!force || entry.forced)) return entry.pending;
    if (entry.pending) entry = { value: entry.value, at: entry.at };
    const age = now() - entry.at;
    if (!force && age >= 0 && age < freshMs) return Promise.resolve(entry.value);
    entries.set(computer, entry);
    entry.forced = force;
    entry.pending = load(computer).then((value) => {
      Object.assign(entry, { value, at: now(), error: null });
      return value;
    }, (error) => {
      entry.error = error;
      throw error;
    }).finally(() => { entry.pending = null; });
    return entry.pending;
  }
  function invalidate(computer) {
    const entry = entries.get(computer);
    if (entry) entries.set(computer, { value: entry.value });
  }
  return { read, peek: (computer) => entries.get(computer)?.value, invalidate, clear: () => entries.clear() };
}

export const dispatches = resource((computer) => hookGet(computer, "/v1/dispatch", DISPATCH_LIST));
export const schedules = resource((computer) => hookPost(computer, "/v1/schedules", {}));
export const REPOS_FRESH_MS = 600_000;
export const repositories = resource((computer) => hookGet(computer, "/v1/projects/repos"), REPOS_FRESH_MS);
