import { lstatSync, readFileSync } from "node:fs";
import { lstat, opendir, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicInPrivateDir, BridgeError, object, type Json } from "./protocol.js";
import { phrenStoreRoot } from "./transcripts.js";

/** The request and answer files the opencode plugin and the Hook exchange for
 * an opencode permission ask, under the store's `.runtime/approvals`. */

const opencodeSession = /^ses_[0-9A-Za-z]{1,64}$/;
export function opencodeApprovalFile(session: string, kind: "request" | "answer", store = phrenStoreRoot()): string | undefined {
  if (!opencodeSession.test(session)) return undefined;
  return path.join(store, ".runtime", "approvals", `opencode-${session}.${kind}.json`);
}
export async function* directoryNames(directory: string, limit: number): AsyncGenerator<string> {
  const entries = await opendir(directory).catch(() => undefined);
  if (!entries) return;
  let count = 0;
  for await (const entry of entries) {
    if (count++ >= limit) break;
    yield entry.name;
  }
}

function validRequest(value: Json, session: string): Json | undefined {
  if (typeof value.id !== "string" || !value.id || value.sessionID !== session) return undefined;
  if (typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt)) || Date.parse(value.expiresAt) <= Date.now()) return undefined;
  return value;
}

export function opencodeRequest(session: string): Json | undefined {
  const file = opencodeApprovalFile(session, "request");
  if (!file) return undefined;
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 65_536) return undefined;
    return validRequest(object(JSON.parse(readFileSync(file, "utf8"))), session);
  } catch { return undefined; }
}

/** `opencodeRequest` without blocking the event loop, for the background sweep. */
export async function readOpencodeRequest(session: string, store?: string): Promise<Json | undefined> {
  const file = opencodeApprovalFile(session, "request", store);
  if (!file) return undefined;
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 65_536) return undefined;
    return validRequest(object(JSON.parse(await readFile(file, "utf8"))), session);
  } catch { return undefined; }
}

const claimed = new Set<string>();
/** Writes the one answer a request gets. The first valid decision wins: a second one, at the same moment or after a
 * Hook restart while the plugin has not read the first yet, is refused rather than replacing it. `before` (saving a
 * standing permission) runs under the claim; when it fails the request can be answered again. */
export async function writeOpencodeAnswer(file: string, id: string, decision: unknown, before: () => Promise<unknown> | undefined): Promise<void> {
  const claim = `${file}\0${id}`, gone = () => new BridgeError(409, "This approval is no longer pending.");
  if (claimed.has(claim)) throw gone();
  claimed.add(claim);
  try {
    const earlier = await readFile(file, "utf8").then(text => object(JSON.parse(text)).id, () => undefined);
    if (earlier === id) throw gone();
    await before();
    await atomicInPrivateDir(file, JSON.stringify({ id, decision: decision === "approve" || decision === "deny" ? decision : "always" }));
  } catch (error) { claimed.delete(claim); throw error; }
  while (claimed.size > 256) claimed.delete(claimed.values().next().value!);
}
