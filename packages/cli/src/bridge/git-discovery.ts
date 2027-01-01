import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { atomic, bridgeRoot, BridgeError } from "./protocol.js";
import { type HostKind } from "./git-remote-url.js";

/** Bare DNS authority (optionally HTTPS and a port). Reject URLs with credentials,
 * paths, alternative number spellings, whitespace and escaped delimiters. */
export function address(raw: string): string {
  const text = raw.trim().replace(/^https:\/\//i, "").replace(/\/$/, "").toLowerCase();
  const bad = new BridgeError(400, "Enter a host name and optional port.");
  if (!/^[a-z0-9.-]+(?::[1-9][0-9]{0,4})?$/.test(text) || text.length > 259) throw bad;
  let url;
  try { url = new URL("https://" + text); } catch { throw bad; }
  if (url.hostname !== text.split(":")[0] || url.hostname.length > 253 ||
      url.hostname.split(".").some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) throw bad;
  return url.host;
}

type Choice = HostKind | "later";

// The lookup cache is shared by many consumers. Only the page that showed
// a prompt can acknowledge it. An unanswered prompt can recur on restart.
const asked = new Set<string>();
export function questionShown(domain: string): boolean { return asked.has(choiceFile(domain)); }

export function markQuestionShown(domain: string) {
  const key = choiceFile(domain);
  if (asked.has(key)) return;
  if (asked.size >= 1024) asked.delete(asked.keys().next().value!);
  asked.add(key);
}

function choiceFile(domain: string) {
  return path.join(bridgeRoot(), "git-domains", encodeURIComponent(address(domain)) + ".json");
}

export async function chooseHost(domain: string, kind: Choice) {
  const file = choiceFile(domain);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await atomic(file, JSON.stringify(kind), 0o600);
}

export async function hostChoice(domain: string): Promise<Choice | undefined> {
  try {
    const value = JSON.parse(await readFile(choiceFile(domain), "utf8"));
    if (["github", "gitlab", "gitboy", "later"].includes(value)) return value;
  } catch { /* no choice */ }
  return undefined;
}

/** Only probe when the owner opens requests. Never on a Git status read.
 * A login redirect, a generic Server header and a domain prefix prove nothing. */
export async function discoverHost(domain: string) {
  const saved = await hostChoice(domain);
  if (saved) return { kind: saved === "later" ? null : saved, ask: false };
  if (asked.has(choiceFile(domain))) return { kind: null, ask: false };
  const url = "https://" + address(domain) + "/";
  try {
    const res = await fetch(url, { method: "HEAD", redirect: "manual", credentials: "omit", signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const kind = res.headers.has("x-github-enterprise-version") ? "github"
        : res.headers.has("x-gitlab-meta") ? "gitlab" : res.headers.has("x-gitboy-version") ? "gitboy" : null;
      if (kind) { await chooseHost(domain, kind); return { kind, ask: false }; }
    }
  } catch { /* Git still works without a web host. */ }
  return { kind: null, ask: true };
}
