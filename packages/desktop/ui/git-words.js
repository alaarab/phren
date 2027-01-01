import hosts from "/vendor/git-hosts.json" with { type: "json" };

// Only bundled marks enter the DOM. Older Hooks may omit the host or its terms.
export function words(host) {
  return Object.hasOwn(hosts, host?.kind) ? hosts[host.kind] : hosts.github;
}

export function markFor(kind) {
  return Object.hasOwn(hosts, kind) ? hosts[kind].mark : null;
}
