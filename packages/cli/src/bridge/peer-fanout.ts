import { hookRequest } from "./client.js";
import { peerRead } from "./peer-reads.js";
import { optionalHookPeers, peerRequest, type HookPeer } from "./peers.js";
import { BridgeError, errorCode, object, type Json } from "./protocol.js";

/**
 * Reads of every linked peer for a short-lived process (the MCP server's `live_sessions` and `account_usage`,
 * `phren dispatch sessions|usage`), made by this computer's Hook instead.
 *
 * Such a process starts with no memory of which peers are off, so a computer that was asleep cost its full SSH
 * timeout (about 10 s) on every call. The Hook remembers (peer-reach.ts) and answers for an offline peer at once.
 * A Hook that predates `GET /v1/peers/read` answers 404, and the caller dials each peer itself as before.
 */
export const PEER_FANOUT_ROUTE = "/v1/peers/read";
/** The reads a caller may ask the Hook to make of each peer: read-only, and each peer's own answer. */
const FANOUT_ROUTES = new Set(["/v1/workspaces", "/v1/health", "/v1/usage"]);
const MAX_ROUTES = 4;
const PEER_TIMEOUT_MS = 15_000;

export interface PeerAnswer { route: string; data?: Json; error?: string; status?: number; code?: string }
export interface PeerAnswers { peers: { peer: HookPeer; answers: PeerAnswer[] }[]; localName?: string; peerError?: string }

/** `/v1/workspaces` asks each peer for its own Herdr server when hooks.yaml names one. */
const routeFor = (peer: HookPeer, route: string) =>
  route === "/v1/workspaces" && peer.server && peer.server !== "default" ? `/v1/workspaces?server=${encodeURIComponent(peer.server)}` : route;

export function fanoutRoutes(values: string[]): string[] {
  if (!values.length || values.length > MAX_ROUTES) throw new BridgeError(400, `Name 1 to ${MAX_ROUTES} routes.`);
  for (const value of values) {
    if (!value.startsWith("/") || !FANOUT_ROUTES.has(new URL(value, "http://phren.local").pathname)) throw new BridgeError(400, `${value.slice(0, 100)} is not a route this Hook reads from its peers.`);
  }
  return values;
}

/** The Hook's side: each named route of each linked peer, through `peerRead` so an offline peer answers at once. */
export async function readPeers(routes: string[], read: typeof peerRead = peerRead): Promise<Json> {
  const { peers, peerError, registryNames } = await optionalHookPeers();
  const rows = await Promise.all(peers.map(async peer => ({ peer: peer as unknown as Json, answers: await Promise.all(routes.map(async route => {
    try { return { route, data: await read(peer, routeFor(peer, route), { timeout: PEER_TIMEOUT_MS }) }; }
    catch (error) {
      const code = errorCode(error);
      return { route, error: error instanceof Error ? error.message.slice(0, 500) : "Unreachable.",
        ...(error instanceof BridgeError ? { status: error.status } : {}), ...(code ? { code } : {}) };
    }
  })) })));
  return { peers: rows, ...(registryNames?.[0] ? { localName: registryNames[0] } : {}), ...(peerError ? { peerError } : {}) } as unknown as Json;
}

/** One peer read as the caller asked it: the answer, or the error the peer (or ssh) gave. */
export type PeerAsk = (peer: HookPeer, route: string) => Promise<Json>;

/**
 * The linked peers and a way to read `routes` from each, made by the Hook in one request when it can.
 * Routes not in `routes` (or a Hook without the route) dial directly with `peerRequest`.
 */
export async function peersThroughHook(routes: string[], hook: (route: string) => Promise<Json> = route => hookRequest(route, undefined, undefined, 30_000)):
  Promise<{ peers: HookPeer[]; localName?: string; peerError?: string; ask: PeerAsk }> {
  let answer: Json | undefined;
  try { answer = await hook(`${PEER_FANOUT_ROUTE}?${new URLSearchParams(routes.map(route => ["route", route]))}`); }
  catch (error) { if (!(error instanceof BridgeError && error.status === 404)) throw error; }
  if (!answer) {
    const { peers, peerError, registryNames } = await optionalHookPeers();
    return { peers, ...(registryNames?.[0] ? { localName: registryNames[0] } : {}), ...(peerError ? { peerError } : {}), ask: (peer, route) => peerRequest(peer, routeFor(peer, route)) };
  }
  const rows = (Array.isArray(answer.peers) ? answer.peers : []).map(row => object(row));
  const peers = rows.map(row => object(row.peer) as unknown as HookPeer);
  const byPeer = new Map(peers.map((peer, index) => [peer, (Array.isArray(rows[index].answers) ? rows[index].answers as Json[] : []).map(item => object(item) as unknown as PeerAnswer)]));
  const ask: PeerAsk = async (peer, route) => {
    const found = byPeer.get(peer)?.find(item => item.route === route);
    if (!found) return peerRequest(peer, routeFor(peer, route));
    if (found.error !== undefined) throw new BridgeError(found.status ?? 502, found.error, found.code ? { code: found.code } : undefined);
    return object(found.data);
  };
  return { peers, ...(typeof answer.localName === "string" ? { localName: answer.localName } : {}), ...(typeof answer.peerError === "string" ? { peerError: answer.peerError } : {}), ask };
}
