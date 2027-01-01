import { store } from "./shell/store.js";
import { accounts } from "./git-signin.js";

// Retain only the domain and kind for labels outside Settings.
const known = new Map();
const supported = computer => store.can(computer, "gitAccounts");
export const computers = () => (store.merged?.computers ?? [])
  .filter(c => c.state === "online" && supported(c.computer)).map(c => c.computer);

export function rememberAccounts(computer, result) {
  const hosts = new Map();
  for (const { domain, kind } of result.accounts) hosts.set(domain, { domain, kind });
  known.set(computer, { hosts, at: Date.now() });
}

export async function readAccounts(computer, force) {
  const previous = known.get(computer);
  if (!force && previous && Date.now() - previous.at < 300000) return;
  const result = await accounts(computer, "list").catch(() => null);
  if (result && known.get(computer) === previous) rememberAccounts(computer, result);
}

export function knownHosts() {
  const hosts = new Map();
  for (const computer of computers()) {
    for (const [domain, host] of known.get(computer)?.hosts ?? []) hosts.set(domain, host);
  }
  return hosts;
}
