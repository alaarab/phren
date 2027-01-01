// Which repository an address or a pull request belongs to. Two are the same when owner and name are, on the
// same host; "you/shop" alone names no host and fits any. Pure; tested in src/ui-place.test.ts.

/** @returns {{host: string, path: string} | null} null when the text names no repository */
export function repositoryOf(value) {
  const text = String(value ?? "").trim().toLowerCase();
  const web = /^https?:\/\/(?:[^/@]*@)?([^/]+)\/([^?#]+)/.exec(text) ?? /^([^/\s:]+\.[^/\s]+)\/([^/\s]+\/[^\s?#]+)$/.exec(text);
  const path = (web ? web[2] : text).split(/\/(?:-\/)?(?:pulls?|merge_requests)\//)[0].replace(/\/+$/, "").replace(/\.git$/, "");
  return /^[^/\s]+\/[^\s]+$/.test(path) ? { host: web ? web[1].replace(/^www\./, "") : "", path } : null;
}

export const sameRepository = (a, b) => Boolean(a && b && a.path === b.path && (!a.host || !b.host || a.host === b.host));
