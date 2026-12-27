import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { startProbe } from "./probe-processes.js";
import { localHostKeyLine } from "./host-key.js";
import { localNames } from "./computer-names.js";
import { matches, names } from "./peer-names.js";
import { mkdir, lstat, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Duplex } from "node:stream";
import { dump, load } from "js-yaml";
import { z } from "zod";
import { tryFileLock } from "../governance/locks.js";
import { logger } from "../logger.js";
import { hookRequest } from "./client.js";
import { dispatchKeyPath, publicComputerKey } from "./computers.js";
import { countPeer } from "./metrics.js";
import { peerAnswered, peerDidNotAnswer, peerReachGeneration, peerTimedOut } from "./peer-reach.js";
// computerName comes from protocol.js, where it is defined: through computers.js it can still be
// undefined when an import cycle (usage -> account-choice -> health -> peers) loads this file first.
import { atomic, BridgeError, bridgeRoot, computerName, serverName, withErrorCode, type Json } from "./protocol.js";

const peerSchema = z.object({
  name: computerName,
  address: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/),
  username: z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/),
  port: z.number().int().min(1).max(65535).default(22),
  hostKey: z.string().transform(publicComputerKey),
  server: serverName.default("default"),
}).strict();
const registrySchema = z.object({
  version: z.literal(1),
  computers: z.array(peerSchema.extend({ aliases: z.array(computerName).optional() })).max(33),
  removed: z.array(z.string().transform(publicComputerKey)),
}).strict();
type Registry = z.infer<typeof registrySchema>;
export type HookPeer = Registry["computers"][number];

const registryFile = (store: string) => path.join(store, "computers.yaml");
const pointer = (root: string) => path.join(root, "computer-store");

export async function selectedStore(root: string) {
  return readFile(pointer(root), "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

/** What the owner calls the computer that has this name, alias or address, this one included. */
export async function registeredName(value: string, root = bridgeRoot()): Promise<string | undefined> {
  const store = await selectedStore(root);
  const data = store ? await registry(store).catch(() => undefined) : undefined;
  return data?.computers.find(peer => matches(peer, value) || peer.address.toLowerCase() === value.toLowerCase())?.name;
}

async function registry(store: string): Promise<Registry> {
  const file = registryFile(store);
  const info = await lstat(file);
  if (!info.isFile() || info.size > 262144) throw new BridgeError(409, "Invalid computers.yaml file.");
  const data = registrySchema.parse(load(await readFile(file, "utf8")));
  const seen = new Set(data.removed);
  for (const peer of data.computers) {
    if (seen.has(peer.hostKey) || names(peer).some(name => data.computers.some(other => other !== peer && matches(other, name)))) {
      throw new BridgeError(409, "Conflicting computer names or pins in computers.yaml.");
    }
    seen.add(peer.hostKey);
  }
  return data;
}

function mergePeer(data: Registry, peer: HookPeer, migrating: boolean) {
  if (migrating && data.removed.includes(peer.hostKey)) return false;
  const same = data.computers.find(other => other.hostKey === peer.hostKey);
  const clash = data.computers.find(other => other !== same && (matches(other, peer.name) ||
    (other.address === peer.address && other.port === peer.port && other.server === peer.server)));
  if (clash || (same && (peer.username !== same.username || peer.server !== same.server || peer.port !== same.port))) {
    throw new BridgeError(409, "Conflicting computer registration. Check the pin and connection details before migrating.");
  }
  if (same) {
    if (!names(same).includes(peer.name)) (same.aliases ??= []).push(peer.name);
    return false;
  }
  data.removed = data.removed.filter(key => key !== peer.hostKey);
  data.computers.push(peer);
  return true;
}

async function saveRegistry(store: string, data: Registry) {
  await atomic(registryFile(store), dump(registrySchema.parse(data), { lineWidth: -1 }));
}

/** Explicitly select the owner's private store. Never trust a registry discovered in a checkout. */
export async function migratePeers(store: string, root = bridgeRoot()) {
  if (path.resolve(root) === path.resolve(store)) throw new BridgeError(409, "Use a separate store and Hook directory.");
  await mkdir(root, { recursive: true, mode: 0o700 });
  await lockedHooksYaml(root, async () => {
    if (await selectedStore(root)) return;
    const peers = await legacyPeers(root).catch(error => {
      if (error instanceof BridgeError && error.details?.hooksYaml === "missing") return [];
      throw error;
    });
    await lockedHooksYaml(store, async () => {
      const data = await registry(store).catch((error): Registry => {
        if (error.code !== "ENOENT") throw error;
        return { version: 1, computers: [], removed: [] };
      });
      for (const peer of peers) mergePeer(data, peer, true);
      await saveRegistry(store, data);
      await atomic(pointer(root), path.resolve(store));
    });
  });
}

export async function removePeer(name: string, root = bridgeRoot()) {
  const store = await selectedStore(root);
  if (!store) throw new BridgeError(409, "Run phren bridge migrate-computers first.");
  await lockedHooksYaml(store, async () => {
    const data = await registry(store);
    const peer = data.computers.find(row => matches(row, name));
    if (!peer) throw new BridgeError(404, "Unknown computer.");
    data.computers.splice(data.computers.indexOf(peer), 1);
    data.removed.push(peer.hostKey);
    await saveRegistry(store, data);
  });
}

let localPin: Promise<string | undefined> | undefined;
export async function hookPeers(root = bridgeRoot()): Promise<HookPeer[]> {
  return (await directory(root)).peers;
}

interface Directory { peers: HookPeer[]; registryNames?: string[]; peerError?: string }

async function directory(root: string): Promise<Directory> {
  const store = await selectedStore(root);
  if (!store) return { peers: await legacyPeers(root) };
  const data = await registry(store);
  const pin = await (localPin ??= localHostKeyLine().then(line => line && publicComputerKey(line)));
  const local = localNames().map(name => name.toLowerCase());
  const self = data.computers.find(peer => pin ? peer.hostKey === pin :
    [...names(peer), peer.address].some(name => local.includes(name.toLowerCase())));
  return { peers: data.computers.filter(peer => peer !== self), registryNames: self ? names(self) : [] };
}

async function legacyPeers(root = bridgeRoot()): Promise<HookPeer[]> {
  const file = path.join(root, "hooks.yaml");
  const info = await lstat(file).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new BridgeError(409, `hooks.yaml could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"}).`);
  });
  if (!info) throw new BridgeError(409, "Configure peers and verified host keys in the Hook's hooks.yaml first.", { hooksYaml: "missing" });
  if (!info.isFile() || info.isSymbolicLink() || info.size > 65_536 || (info.mode & 0o077)) throw new BridgeError(409, "hooks.yaml must be a private regular file (0600), at most 64 KiB.");
  const { computers } = z.object({ version: z.literal(1), computers: z.array(peerSchema).max(32) }).strict().parse(load(await readFile(file, "utf8")));
  if (new Set(computers.map(peer => peer.name)).size !== computers.length) throw new BridgeError(409, "hooks.yaml has duplicate computer names.");
  return computers;
}

/**
 * Adds one verified peer to hooks.yaml, creating the file (0600) if needed.
 * Linking again with the same details is a no-op; a different computer under
 * the same name or address is refused rather than replaced.
 */
export async function addHookPeer(input: unknown, root = bridgeRoot()): Promise<{ added: boolean; peer: HookPeer }> {
  const peer = peerSchema.parse(input);
  return lockedHooksYaml(root, async () => {
    const store = await selectedStore(root);
    if (!store) return addHookPeerNow(peer, root);
    return lockedHooksYaml(store, async () => {
      const data = await registry(store);
      const added = mergePeer(data, peer, false);
      await saveRegistry(store, data);
      return { added, peer };
    });
  });
}

/** One hooks.yaml change at a time, in this process and across processes, so
 * two links read, check and write in turn and neither loses the other's peer. */
const hooksYamlQueues = new Map<string, Promise<unknown>>();
const HOOKS_YAML_LOCK_WAIT_MS = 5_000;
async function lockedHooksYaml<T>(root: string, work: () => Promise<T>): Promise<T> {
  const file = path.join(path.resolve(root), "hooks.yaml");
  const previous = hooksYamlQueues.get(file) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    const deadline = Date.now() + HOOKS_YAML_LOCK_WAIT_MS;
    let release = tryFileLock(file);
    while (!release) {
      if (Date.now() >= deadline) throw new BridgeError(409, "hooks.yaml is being changed by another process. Try again.");
      await new Promise(resolve => setTimeout(resolve, 50));
      release = tryFileLock(file);
    }
    try { return await work(); } finally { release(); }
  });
  hooksYamlQueues.set(file, next);
  try { return await next; } finally { if (hooksYamlQueues.get(file) === next) hooksYamlQueues.delete(file); }
}

async function addHookPeerNow(peer: HookPeer, root: string): Promise<{ added: boolean; peer: HookPeer }> {
  const existing = await hookPeers(root).catch(error => {
    if (error instanceof BridgeError && error.details?.hooksYaml === "missing") return [];
    throw error;
  });
  const same = (other: HookPeer) => JSON.stringify(peerSchema.parse(other)) === JSON.stringify(peer);
  if (existing.some(same)) return { added: false, peer };
  const clash = existing.find(other => other.name === peer.name || (other.address === peer.address && other.port === peer.port && other.server === peer.server));
  if (clash) throw new BridgeError(409, `hooks.yaml already has ${clash.name} at ${clash.address}; remove that entry first to link it differently.`);
  if (existing.length >= 32) throw new BridgeError(409, "hooks.yaml already has 32 computers.");
  await atomic(path.join(root, "hooks.yaml"), dump({ version: 1, computers: [...existing, peer] }, { lineWidth: -1 }));
  return { added: true, peer };
}

/**
 * Peers for reads that keep working without them. No hooks.yaml means no
 * peers; a broken one is logged and returned as `peerError` so the response
 * can say why remote agents are missing instead of hiding them.
 */
export async function optionalHookPeers(root = bridgeRoot()): Promise<Directory> {
  try { return await directory(root); } catch (error) {
    if (error instanceof BridgeError && error.details?.hooksYaml === "missing") return { peers: [] };
    const peerError = hooksYamlError(error);
    // Polled routes call this often; log each distinct problem once.
    if (peerError !== lastPeerError) logger.warn("peers", peerError);
    lastPeerError = peerError;
    return { peers: [], peerError };
  }
}
let lastPeerError: string | undefined;

function hooksYamlError(error: unknown): string {
  if (error instanceof BridgeError) return error.message;
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    return `hooks.yaml is invalid${issue?.path.length ? ` at ${issue.path.join(".")}` : ""}: ${issue?.message ?? "unexpected shape"}`.slice(0, 300);
  }
  const first = (error instanceof Error ? error.message : String(error)).split("\n")[0].replace(/[\x00-\x1f\x7f]/g, " ");
  return `hooks.yaml could not be parsed: ${first}`.slice(0, 300);
}

export function peerSSHArgs(peer: HookPeer, knownHosts: string, key: string, keyStamp = ""): string[] {
  // A multiplexed channel skips authentication. Never share across identities,
  // host pin changes or a replaced dispatch key. The child runs in bridgeRoot.
  const socket = createHash("sha256").update(JSON.stringify([peer.address, peer.port, peer.username, peer.hostKey, key, keyStamp])).digest("hex").slice(0, 32);
  return ["-F", "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
    "-o", "StrictHostKeyChecking=yes", "-o", "HostKeyAlias=phren-peer", "-o", `UserKnownHostsFile=${knownHosts}`,
    "-o", "GlobalKnownHostsFile=/dev/null", "-o", "UpdateHostKeys=no", "-o", "HostKeyAlgorithms=ssh-ed25519",
    "-o", "PasswordAuthentication=no", "-o", "KbdInteractiveAuthentication=no", "-o", "ForwardAgent=no",
    "-o", "ClearAllForwardings=yes", "-o", "ControlMaster=auto", "-o", "ControlPersist=60", "-o", `ControlPath=./mux-${socket}`, "-o", "ConnectTimeout=10",
    "-i", key, "-p", String(peer.port), "-l", peer.username, "--", peer.address, "phren-hook v1 pipe"];
}

/** Keeps ssh's own first stderr line (one line, bounded) and its exit code. */
export function peerOfflineMessage(diagnostic: string, exitCode: number | null | undefined): string {
  const line = diagnostic.split(/\r?\n/).map(text => text.replace(/[\x00-\x1f\x7f]/g, " ").trim().replace(/^ssh:\s*/, "")).find(Boolean)?.slice(0, 200);
  const details = [line ? `ssh: ${line}` : "", typeof exitCode === "number" ? `exit ${exitCode}` : ""].filter(Boolean).join("; ");
  return `The remote Hook is offline or SSH did not confirm the request${details ? ` (${details})` : ""}.`;
}

/**
 * A pin is supplied out of band; dispatch never learns or replaces host keys. One SSH login per call, always
 * dialed: what the owner asked for (a dispatch, a hand-off, a link) is never answered from memory. Reads that
 * poll or fan out go through `peerRead` (peer-reads.ts). Each outcome is reported to peer-reach.ts.
 */
export async function peerRequest(peer: HookPeer, route: string, data?: Json, timeout?: number): Promise<Json> {
  countPeer(routeName(route));
  // A refresh retires earlier logins' reachability reports, not their replies.
  const generation = peerReachGeneration;
  try {
    const answer = await dialPeer(peer, route, data, timeout);
    if (generation === peerReachGeneration) peerAnswered(peer);
    return answer;
  } catch (error) {
    if (generation !== peerReachGeneration) throw error;
    const code = error instanceof BridgeError ? error.details?.code : undefined;
    if (code === "peer-offline") peerDidNotAnswer(peer, error as BridgeError);
    else if (code === "peer-timeout") peerTimedOut(peer, () => new BridgeError(503, "The remote Hook is offline or SSH did not confirm the request (no answer from its SSH port).", { code: "peer-offline" }));
    // Its Hook answered with an error of its own. A refused key or pin, or a missing local key or ssh, says nothing either way.
    else if (error instanceof BridgeError && !["peer-key-not-enrolled", "peer-host-key-mismatch", "dispatch-key-missing", "ssh-unavailable"].includes(String(code))) peerAnswered(peer);
    throw error;
  }
}

/** A route as a metric name: its path, without the query a caller wrote. */
const routeName = (route: string) => route.split("?")[0].replace(/^\/+/, "").replace(/\//g, ".").slice(0, 48) || "other";

async function dialPeer(peer: HookPeer, route: string, data?: Json, timeout?: number): Promise<Json> {
  const root = bridgeRoot(), key = dispatchKeyPath(root);
  const info = await lstat(key).catch(() => undefined);
  if (!info?.isFile() || info.isSymbolicLink() || (info.mode & 0o077)) throw new BridgeError(409, "Run phren bridge enroll-computer on this computer first (private key mode 0600).", { code: "dispatch-key-missing" });
  sweepPeerTempsSometimes(root);
  const temporary = await mkdtemp(path.join(root, "peer-"));
  let child: ReturnType<typeof spawn> | undefined, stream: Duplex | undefined;
  try {
    const knownHosts = path.join(temporary, "known_hosts");
    await writeFile(knownHosts, `phren-peer ${peer.hostKey}\n`, { mode: 0o600 });
    const ssh = startProbe(() => spawn("ssh", peerSSHArgs(peer, path.resolve(knownHosts), path.resolve(key), `${info.ino}:${info.ctimeMs}`), { cwd: root, stdio: ["pipe", "pipe", "pipe"] }));
    child = ssh;
    stream = new Duplex({
      read() { ssh.stdout.resume(); },
      write(chunk, encoding, callback) { ssh.stdin.write(chunk, encoding, callback); },
      final(callback) { ssh.stdin.end(callback); },
      destroy(error, callback) { ssh.kill(); callback(error); },
    });
    ssh.stdout.on("data", chunk => { if (!stream!.push(chunk)) ssh.stdout.pause(); });
    ssh.stdout.on("end", () => stream!.push(null));
    ssh.stdout.on("error", error => stream?.destroy(error));
    ssh.stdin.on("error", error => stream?.destroy(error));
    let diagnostic = "";
    child.stderr!.on("data", bytes => { diagnostic = (diagnostic + bytes.toString()).slice(-4096); });
    const exited = new Promise<number | null>(resolve => ssh.once("exit", code => resolve(code)));
    child.on("error", error => stream?.destroy(new BridgeError(503, `SSH is unavailable (${(error as NodeJS.ErrnoException).code ?? "spawn failed"}).`, { code: "ssh-unavailable" })));
    try {
      return await hookRequest(route, data, { createConnection: () => stream! }, timeout ?? (data === undefined ? 15_000 : 65_000));
    } catch (error) {
      if (!(error instanceof BridgeError)) {
        // ssh's stderr and exit status usually land just after the stream ends.
        const exitCode = await Promise.race([exited, new Promise<undefined>(resolve => { setTimeout(() => resolve(undefined), 250).unref(); })]);
        if (!/Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(diagnostic))
          throw new BridgeError(503, peerOfflineMessage(diagnostic, exitCode), { code: "peer-offline" });
      }
      if (/Permission denied/i.test(diagnostic)) throw new BridgeError(403, "The remote computer has not enrolled this dispatch key.", { code: "peer-key-not-enrolled" });
      if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(diagnostic)) throw new BridgeError(403, "The remote SSH host key does not match its pin.", { code: "peer-host-key-mismatch" });
      // Our own wait ran out (client.ts); a remote Hook's own 504 keeps its code.
      if (error instanceof BridgeError && error.status === 504 && error.message.startsWith("Hook did not confirm")) throw withErrorCode(error, "peer-timeout");
      throw error;
    }
  } finally {
    // The pinned known_hosts folder goes on every exit (an answer, a timeout, an SSH that could not start), even
    // when stopping the stream or the process throws.
    try { stream?.destroy(); child?.kill(); } catch { /* already gone */ }
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** How old a request's known_hosts folder must be to count as left behind (by a Hook stopped mid-request). */
const PEER_TEMP_MAX_AGE_MS = 10 * 60_000;
let lastSweep = 0;
/** Removes `peer-*` known_hosts folders a stopped Hook left behind: no request runs anywhere near this long. */
export async function sweepPeerTemps(root = bridgeRoot(), now = Date.now(), maxAgeMs = PEER_TEMP_MAX_AGE_MS): Promise<number> {
  let removed = 0;
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (!/^peer-[A-Za-z0-9]{6}$/.test(name)) continue;
    const folder = path.join(root, name);
    const info = await lstat(folder).catch(() => undefined);
    if (!info?.isDirectory() || now - info.mtimeMs < maxAgeMs) continue;
    await rm(folder, { recursive: true, force: true }).then(() => { removed++; }, () => undefined);
  }
  return removed;
}
/** At most one sweep per `PEER_TEMP_MAX_AGE_MS`, in the background of a request. */
function sweepPeerTempsSometimes(root: string): void {
  const now = Date.now();
  if (now - lastSweep < PEER_TEMP_MAX_AGE_MS) return;
  lastSweep = now;
  void sweepPeerTemps(root, now).catch(() => undefined);
}
