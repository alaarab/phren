import type { HookPeer } from "./peers.js";

export const names = (peer: HookPeer) => [peer.name, ...(peer.aliases ?? [])];
export const matches = (peer: HookPeer, name: string) => names(peer).some(n => n.toLowerCase() === name.toLowerCase());

/** Legacy hooks.yaml allowed names that differ only in case. Prefer the exact binding. */
export function namedPeer(peers: readonly HookPeer[], name: string): HookPeer | undefined {
  const exact = peers.find(peer => peer.name === name);
  if (exact) return exact;
  const candidates = peers.filter(peer => matches(peer, name));
  return candidates.length === 1 ? candidates[0] : undefined;
}
