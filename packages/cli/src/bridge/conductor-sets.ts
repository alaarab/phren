import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { type Computer, computerLabel, readComputers } from "./computer-identity.js";
import { localNames } from "./computer-names.js";
import { askPeers, buildSets, indirectMembers, localCaller } from "./conductor-group.js";
import { readSetName, saveSetName } from "./conductor-role.js";
import { listsCaller } from "./health.js";
import { type LinkResult, linkComputer } from "./link.js";
import { PEER_READ_TTL_MS, peerRead, peerReader } from "./peer-reads.js";
import { optionalHookPeers, peerRequest } from "./peers.js";
import { BridgeError, type Json, object } from "./protocol.js";
import { ownerRequest } from "./request-origin.js";
import { localConductor } from "./server-launch.js";

/** The Hook routes for linked computer sets (docs/conductor-sets.md). */

interface LocalInfo { computer: { id: string; name: string; aliases?: string[] } }

const callerSchema = z.object({ name: z.string().max(253).optional(), hostKey: z.string().max(512).optional() });

/** `GET /v1/conductor`: this computer's live conductor and what a peer needs
 * to place it in a set. Asked with the caller's name or host key, it also
 * says whether this computer lists the caller back. */
export async function conductorAnswer(info: LocalInfo, url: URL): Promise<Json> {
  const caller = callerSchema.parse({ name: url.searchParams.get("name") ?? undefined, hostKey: url.searchParams.get("hostKey") ?? undefined });
  const [conductor, links, set] = await Promise.all([localConductor(), listsCaller(caller), readSetName()]);
  return { computer: info.computer, conductor: conductor ?? null, peers: links.computers,
    ...(caller.name || caller.hostKey ? { knowsCaller: links.knowsCaller } : {}), ...(set ? { set } : {}) };
}

/** `GET /v1/sets`: this computer's set and every set its one-way peers are in, plus unlinked computers. */
/** How long the sets view waits for each peer. A live peer answers in a
 * second or two; an unreachable one held every reading of the view for the
 * full 8 s, and the phone, which reads every computer's sets, gave up on
 * the slow ones and showed linked computers as unlinked. A peer past this
 * shows as unreachable in this reading only; conductor checks keep 8 s. */
export const SETS_PEER_TIMEOUT_MS = 4_000;
/** How long a peer's identity directory (names and ids, nothing live) is reused, and how long one that did not
 * come is not asked for again. Asking makes that peer probe every peer of its own, so one sets view on each of
 * six computers set off about 15 further SSH logins per computer. */
const DIRECTORY_TTL_MS = 60_000;

export async function readSets(info: LocalInfo): Promise<Json> {
  const [{ peers, peerError, registryNames }, conductor, set, { computers }] = await Promise.all([optionalHookPeers(), localConductor(), readSetName(),
    readComputers({ local: { id: info.computer.id } })]);
  const answers = await askPeers(peers, await localCaller(), peerReader(PEER_READ_TTL_MS), SETS_PEER_TIMEOUT_MS);
  // A lagging peer cannot reintroduce a removed computer through its directory.
  if (registryNames) for (const answer of answers) if (answer.ok) answer.peers = [];
  // Old /v1/conductor replies list peer names without ids. Resolve unknown
  // names through the existing identity directory, also on older Hooks.
  // Skip this extra round when names already identify every member.
  const indirect = new Set(indirectMembers(answers, [info.computer.name, ...(info.computer.aliases ?? []), ...localNames()]).map(computerLabel));
  const reportedComputers = (await Promise.all(answers.map(async answer => {
    if (!answer.ok || answer.knowsCaller === false || !answer.peers?.some(name => indirect.has(computerLabel(name)))) return [];
    try {
      const directory = await peerRead(answer.peer, "/v1/computers", { timeout: 2 * SETS_PEER_TIMEOUT_MS, ttl: DIRECTORY_TTL_MS, failTtl: DIRECTORY_TTL_MS });
      return (Array.isArray(directory.computers) ? directory.computers.slice(0, 64) : []).flatMap(value => {
        const row = object(value);
        return typeof row.id === "string" && typeof row.name === "string" ? [{ id: row.id, name: row.name,
          aliases: (Array.isArray(row.aliases) ? row.aliases : []).filter((name): name is string => typeof name === "string").slice(0, 64) }] : [];
      });
    } catch { return []; } // Missing or offline identity directory keeps the name-only view.
  }))).flat() satisfies Pick<Computer, "id" | "name" | "aliases">[];
  const view = buildSets({ local: { name: registryNames?.[0] ?? info.computer.name, id: info.computer.id, ...(conductor ? { conductor } : {}), ...(set ? { set } : {}),
    names: [info.computer.name, ...(info.computer.aliases ?? []), ...localNames()] }, answers, computers, reportedComputers });
  return { ...view, ...(peerError ? { peerError } : {}) } as unknown as Json;
}

const setNameValue = z.string().trim().min(1).max(60).refine(t => !/[\x00-\x1f\x7f]/.test(t)).nullable();

/** `POST /v1/sets/name`: names this computer's set. The owner's call is sent
 * on to every reachable member; a member's relay (with `namedAt`) is kept
 * when newer than the name held, and goes no further. */
export async function nameSet(data: Json): Promise<Json> {
  const input = z.object({ name: setNameValue, namedAt: z.string().datetime().optional() }).strict().parse(data);
  if (input.namedAt) return { ok: true, name: input.name, changed: await saveSetName(input.name, input.namedAt) };
  const namedAt = new Date().toISOString();
  await saveSetName(input.name, namedAt);
  const { peers } = await optionalHookPeers();
  const answers = await askPeers(peers, await localCaller());
  const told: string[] = [], unreachable: { computer: string; error: string }[] = [];
  await Promise.all(answers.map(async answer => {
    // A one-way peer is in another set; a peer that could not answer is named so the owner knows it missed the name.
    if (answer.ok && answer.knowsCaller === false) return;
    if (!answer.ok) { if (!answer.disabled) unreachable.push({ computer: answer.peer.name, error: answer.error }); return; }
    try { await peerRequest(answer.peer, "/v1/sets/name", { name: input.name, namedAt }, 8_000); told.push(answer.peer.name); }
    catch (error) { unreachable.push({ computer: answer.peer.name, error: error instanceof Error ? error.message.slice(0, 300) : "Unreachable." }); }
  }));
  return { ok: true, name: input.name, namedAt, told: told.sort(), unreachable: unreachable.sort((a, b) => a.computer.localeCompare(b.computer)) };
}

const linkInput = z.object({ name: z.string().trim().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/, "A computer name or ssh host.") }).strict();
let linking: string | undefined;

/** `POST /v1/sets/link`: the phone's one-tap `phren bridge link <name>`. Runs
 * on the computer whose set lists `name` as indirect or one-way, over this
 * computer's own ssh login, one link at a time. */
export async function linkSetMember(data: Json, request: Pick<IncomingMessage, "headers">, link: typeof linkComputer = linkComputer): Promise<LinkResult> {
  if (!ownerRequest(request, data)) throw new BridgeError(403, "Only the owner links computers, from the phone or `phren bridge link` in their own terminal.");
  const { name } = linkInput.parse(data);
  if (linking) throw new BridgeError(409, `Already linking ${linking}. Try again when it finishes.`);
  linking = name;
  try { return await link(name); } finally { linking = undefined; }
}
