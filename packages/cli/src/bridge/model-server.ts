import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFile, rm, stat } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { dump, load } from "js-yaml";
import { z } from "zod";
import type { AgentModel } from "./models.js";
import { registeredName, selectedStore } from "./peers.js";
import { atomicInPrivateDir, BridgeError, bridgeRoot, computerName } from "./protocol.js";

/** The owner's own model server (llama-server, Ollama, LM Studio, vLLM):
 * anything that answers OpenAI's `/v1/models` and `/v1/chat/completions` on the
 * private network. Its address is one setting for every enrolled computer:
 * `model-server.yaml` beside `computers.yaml` in the private store, or in this
 * Hook's directory while the computers are not kept in a store. The key is
 * never synced: each computer keeps its own, bound to the address it is for. */

export const MODEL_SERVER_PREFIX = "model-server/";
/** Assumed when the server does not say how much its model holds: too small
 * only shortens a chat early, too large breaks it. */
export const UNKNOWN_CONTEXT = 32_768;
const ANSWER_MS = 4_000;
const MAX_ANSWER = 1_048_576;
/** The iPhone reads the first 64 rows of a catalogue. */
const READ_ROWS = 64;
const OWN_ROWS = 16;

const settingSchema = z.object({ version: z.literal(1), url: z.string().max(300), computer: computerName }).strict();
export type ModelServerSetting = Pick<z.infer<typeof settingSchema>, "url" | "computer">;
const servedSchema = z.object({ id: z.string(), contextWindow: z.number().int().positive().optional(), efforts: z.array(z.string()).optional() });
export type ServedModel = z.infer<typeof servedSchema>;
const stateSchema = z.object({ url: z.string(), models: z.array(servedSchema) });
export interface ModelServerView { computer: string; state: "on" | "off" }

const privateNetworks = new BlockList();
for (const [network, bits] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16]] as const) privateNetworks.addSubnet(network, bits, "ipv4");
for (const [network, bits] of [["fc00::", 7], ["fe80::", 10], ["::1", 128]] as const) privateNetworks.addSubnet(network, bits, "ipv6");

export function privateAddress(address: string): boolean {
  const kind = isIP(address);
  return kind !== 0 && privateNetworks.check(address, kind === 6 ? "ipv6" : "ipv4");
}

const hostOf = (url: string) => new URL(url).hostname.replace(/^\[|\]$/g, "");

/** `http://desk:8080` reads as `http://desk:8080/v1`. */
export function modelServerUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new BridgeError(400, "Give the server's address, for example http://desk:8080/v1."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new BridgeError(400, "The address must be http or https, without a user name, password, query or fragment.");
  }
  if (isIP(hostOf(url.href)) && !privateAddress(hostOf(url.href))) throw publicAddress();
  return `${url.origin}${url.pathname.replace(/\/+$/, "") || "/v1"}`;
}

const publicAddress = () => new BridgeError(400, "The model server must be on your private network. This address is public.", { code: "model_server_public" });

export type Resolve = (host: string) => Promise<string[]>;
const resolveHost: Resolve = async host => (await lookup(host, { all: true })).map(row => row.address);

/** Every address the name leads to must be private; checked before each request, as a name can move. */
async function requirePrivate(url: string, resolve: Resolve): Promise<void> {
  const host = hostOf(url);
  const addresses = isIP(host) ? [host] : await resolve(host);
  if (!addresses.length || !addresses.every(privateAddress)) throw publicAddress();
}

const settingFile = async (root: string) => path.join(await selectedStore(root) ?? root, "model-server.yaml");
const keyFile = (root: string) => path.join(root, "model-server-key.json");
const stateFile = (root: string) => path.join(root, "model-server-state.json");

export async function readModelServer(root = bridgeRoot()): Promise<ModelServerSetting | undefined> {
  const raw = await readFile(await settingFile(root), "utf8").catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (raw === undefined) return undefined;
  const parsed = settingSchema.safeParse(load(raw));
  if (!parsed.success) throw new BridgeError(409, "Invalid model-server.yaml file. Set the address again with phren model-server set.");
  return { url: modelServerUrl(parsed.data.url), computer: parsed.data.computer };
}

export async function setModelServer(url: string, computer: string | undefined, options: { root?: string; resolve?: Resolve } = {}): Promise<ModelServerSetting & { shared: boolean }> {
  const root = options.root ?? bridgeRoot();
  const address = modelServerUrl(url), host = hostOf(address);
  const shared = !!await selectedStore(root);
  if (shared && (host === "localhost" || host === "::1" || host.startsWith("127."))) {
    throw new BridgeError(400, "Every computer reads this address, so it can't be localhost. Use the computer's name or address on your private network.");
  }
  // A server that is off, or a name this computer can't look up, may still be set.
  await requirePrivate(address, options.resolve ?? resolveHost).catch(error => { if (error instanceof BridgeError) throw error; });
  // The name the owner gave a linked computer, whichever name or address was typed.
  const known = shared ? await registeredName(computer ?? host, root) : undefined;
  const name = computerName.safeParse(known ?? computer ?? (isIP(host) ? undefined : host.split(".")[0]));
  if (!name.success) throw new BridgeError(400, "Name the computer the server runs on with --computer <name>.");
  await atomicInPrivateDir(await settingFile(root), dump({ version: 1, url: address, computer: name.data }, { lineWidth: -1 }));
  return { url: address, computer: name.data, shared };
}

export async function clearModelServer(root = bridgeRoot()): Promise<void> {
  await rm(await settingFile(root), { force: true });
  await rm(stateFile(root), { force: true });
}

/** This computer's key for the address set now. It is not sent to another address. */
export async function setModelServerKey(key: string, root = bridgeRoot()): Promise<void> {
  const setting = await readModelServer(root);
  if (!setting) throw new BridgeError(409, "Set the server's address first with phren model-server set.");
  if (!/^[\x21-\x7e]{1,4096}$/.test(key.trim())) throw new BridgeError(400, "The key is empty or not one line of plain characters.");
  await atomicInPrivateDir(keyFile(root), `${JSON.stringify({ url: setting.url, apiKey: key.trim() })}\n`, 0o600);
}

export async function readModelServerKey(url: string, root = bridgeRoot()): Promise<string | undefined> {
  try {
    const info = await stat(keyFile(root));
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) return undefined;
    const stored = JSON.parse(await readFile(keyFile(root), "utf8")) as { url?: unknown; apiKey?: unknown };
    return stored.url === url && typeof stored.apiKey === "string" ? stored.apiKey : undefined;
  } catch { return undefined; }
}

export interface ModelServerDeps { root?: string; resolve?: Resolve; fetch?: typeof fetch }

async function getJson(url: string, key: string | undefined, run: typeof fetch): Promise<unknown> {
  const response = await run(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, redirect: "error", signal: AbortSignal.timeout(ANSWER_MS) });
  if (response.status === 401 || response.status === 403) throw new BridgeError(409, "The model server wants a key. Set it on this computer with phren model-server key.", { code: "model_server_key" });
  if (!response.ok) throw new Error(`The model server answered ${response.status}.`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_ANSWER) throw new Error("The model server's answer is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const tokens = (...values: unknown[]) => values.find((value): value is number => Number.isInteger(value) && (value as number) > 0);

/** The context one chat gets, from the arguments llama-server's router starts a
 * model with. Slots divide the total only while each has its own memory: with
 * the slots left to the server, or `--kv-unified`, one chat can use all of it.
 * Anything unreadable, or 0 for "whatever the model holds", says nothing. */
export function contextFromArgs(args: unknown): number | undefined {
  if (!Array.isArray(args) || args.length > 1_000) return undefined;
  const last = (...names: string[]) => Math.max(...names.map(name => args.lastIndexOf(name)));
  const whole = (at: number) => at >= 0 && /^-?\d{1,9}$/.test(String(args[at + 1])) ? Number(args[at + 1]) : undefined;
  const total = whole(last("-c", "--ctx-size"));
  if (!total || total < 0) return undefined;
  const slotsAt = last("-np", "--parallel"), slots = whole(slotsAt);
  if (slotsAt >= 0 && (slots === undefined || slots === 0)) return undefined;
  const shared = last("-kvu", "--kv-unified") > last("-no-kvu", "--no-kv-unified");
  const each = shared || !slots || slots < 0 ? total : Math.floor(total / slots);
  const limit = whole(last("--kv-unified-per-slot"));
  return Math.min(each, limit && limit > 0 ? limit : each) || undefined;
}

/** The reasoning levels a server states for a model, in the fields phren agent
 * reads them from. Most servers state none, and the agent then takes none. */
function statedEfforts(row: Record<string, unknown>): string[] {
  const reasoning = record(row.reasoning), capabilities = record(row.capabilities);
  for (const value of [row.supported_reasoning_levels, row.supported_reasoning_efforts, row.reasoning_efforts, row.effort_levels,
    reasoning.supported_efforts, reasoning.effort_levels, capabilities.supported_reasoning_levels, capabilities.effort_levels]) {
    const levels = Array.isArray(value) ? value.filter((level): level is string => typeof level === "string" && /^[a-z]{1,16}$/.test(level)) : [];
    if (levels.length) return levels;
  }
  return [];
}

/** What the server serves now. The context is what it was started with
 * (llama-server's `n_ctx`, vLLM's `max_model_len`), never what the model was
 * trained for. A router names no size for a model it has not loaded: then its
 * start arguments say it, else the size this server last gave for that model. */
async function ask(setting: ModelServerSetting, deps: ModelServerDeps): Promise<ServedModel[]> {
  await requirePrivate(setting.url, deps.resolve ?? resolveHost);
  const run = deps.fetch ?? fetch, key = await readModelServerKey(setting.url, deps.root);
  const listed = record(await getJson(`${setting.url}/models`, key, run)).data;
  const known = new Map((await lastSeen(setting.url, deps.root ?? bridgeRoot())).map(model => [model.id, model.contextWindow]));
  const planned = new Map<string, number | undefined>();
  const models = (Array.isArray(listed) ? listed : []).map(record)
    .filter(row => typeof row.id === "string" && /^[^\s\x00-\x1f\x7f-][^\x00-\x1f\x7f]*$/.test(row.id) && row.id.length <= 500)
    .filter(row => !/embed|rerank|whisper/i.test(String(row.id))).slice(0, OWN_ROWS)
    .map((row): ServedModel => {
      const contextWindow = tokens(record(row.meta).n_ctx, row.max_model_len, row.context_length, row.context_window);
      planned.set(String(row.id), contextFromArgs(record(row.status).args));
      const efforts = statedEfforts(row);
      return { id: String(row.id), ...(contextWindow ? { contextWindow } : {}), ...(efforts.length ? { efforts } : {}) };
    });
  // Older llama-server versions name the context only in /props, for their one model.
  if (models.length === 1 && !models[0].contextWindow) {
    const props = record(await getJson(`${setting.url.replace(/\/v1$/, "")}/props`, key, run).catch(() => undefined));
    const contextWindow = tokens(record(props.default_generation_settings).n_ctx, props.n_ctx);
    if (contextWindow) models[0].contextWindow = contextWindow;
  }
  for (const model of models) {
    const contextWindow = model.contextWindow ?? planned.get(model.id) ?? known.get(model.id);
    if (contextWindow) model.contextWindow = contextWindow;
  }
  return models;
}

async function lastSeen(url: string, root: string): Promise<ServedModel[]> {
  try {
    const state = stateSchema.parse(JSON.parse(await readFile(stateFile(root), "utf8")));
    return state.url === url ? state.models : [];
  } catch { return []; }
}

/** `/srv/models/Sample-35B-Q4.gguf` reads as `Sample-35B-Q4`. */
export const servedName = (id: string) => (id.split(/[/\\]/).pop() || id).replace(/\.gguf$/i, "").slice(0, 100);

/** The id on the wire. Both phone apps drop an id over 100 characters or with
 * anything but letters, digits and `. - _ [ ] : /`; a file path with a space, or
 * a long one, travels as a readable stem and a digest and is matched again at launch. */
export function wireId(id: string): string {
  const plain = `${MODEL_SERVER_PREFIX}${id}`;
  if (plain.length <= 100 && /^[A-Za-z0-9._[\]:/-]+$/.test(plain)) return plain;
  const stem = servedName(id).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60);
  return `${MODEL_SERVER_PREFIX}${stem}-${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
}

/** Own rows go last, but inside the rows every app reads. An app that did not
 * ask for them by name (`modelServer=1`) may pick a model by itself: it gets
 * only models that answer now, and no word that reads as "fast". */
export function withModelServer(models: AgentModel[], own: Awaited<ReturnType<typeof listModelServer>>, asked: boolean): { models: AgentModel[]; modelServer?: ModelServerView } {
  const rows = asked ? own.models : own.models.filter(model => !model.unavailable)
    .map(model => /fast/i.test(model.description ?? "") ? { ...model, description: "Your own model." } : model);
  const at = Math.min(models.length, READ_ROWS - rows.length);
  return { models: [...models.slice(0, at), ...rows, ...models.slice(at)], ...(asked && own.modelServer ? { modelServer: own.modelServer } : {}) };
}

/** The picker's rows for the owner's own server. While it does not answer, the
 * models it served last stay listed as unavailable; none is ever made up. */
export async function listModelServer(deps: ModelServerDeps = {}): Promise<{ models: AgentModel[]; modelServer?: ModelServerView }> {
  const root = deps.root ?? bridgeRoot();
  const setting = await readModelServer(root).catch(() => undefined);
  if (!setting) return { models: [] };
  let state: ModelServerView["state"] = "on", served: ServedModel[], reason = `The model server on ${setting.computer} is off.`;
  try {
    served = await ask(setting, { ...deps, root });
    await atomicInPrivateDir(stateFile(root), JSON.stringify({ url: setting.url, models: served }), 0o600);
  } catch (error) {
    state = "off";
    if (error instanceof BridgeError) reason = error.message;
    served = await lastSeen(setting.url, root);
  }
  return {
    models: served.map(model => ({
      id: wireId(model.id), name: servedName(model.id), computer: setting.computer,
      supportedReasoningEfforts: model.efforts ?? [],
      description: state === "on" ? `Your own model on ${setting.computer}.` : reason, ...(state === "off" ? { unavailable: true } : {}),
    })),
    modelServer: { computer: setting.computer, state },
  };
}

/** A model the owner's server serves now, and how to reach it. */
export async function servedModel(model: string, deps: ModelServerDeps = {}): Promise<ServedModel & { url: string; computer: string; name: string; key?: string }> {
  const root = deps.root ?? bridgeRoot(), id = model.slice(MODEL_SERVER_PREFIX.length);
  const setting = await readModelServer(root);
  if (!setting) throw new BridgeError(409, "No model server is set. Set one with phren model-server set.", { code: "model_server_unset" });
  let served: ServedModel[];
  try { served = await ask(setting, { ...deps, root }); }
  catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError(409, `The model server on ${setting.computer} does not answer. Start it, then try again.`, { code: "model_server_off" });
  }
  const found = served.find(row => wireId(row.id) === model);
  if (!found) throw new BridgeError(409, `${servedName(id)} is not loaded on ${setting.computer} now. Choose a model it serves.`, { code: "model_server_model" });
  await atomicInPrivateDir(stateFile(root), JSON.stringify({ url: setting.url, models: served }), 0o600);
  const key = await readModelServerKey(setting.url, root);
  return { ...found, url: setting.url, computer: setting.computer, name: servedName(found.id), ...(key ? { key } : {}) };
}

/** phren agent's arguments for a model of the owner's server and the reasoning
 * levels it takes, or undefined for any other model. Asked before a pane exists, so a server that is off is an
 * answer on the phone and not an error in a terminal. */
export async function modelServerLaunch(model: string | undefined, deps: ModelServerDeps = {}): Promise<{ args: string[]; efforts: string[] } | undefined> {
  if (!model?.startsWith(MODEL_SERVER_PREFIX)) return undefined;
  const found = await servedModel(model, deps);
  return { args: ["--provider", "openai-compat", "--base-url", found.url, "--model", found.id, "--context-window", String(found.contextWindow ?? UNKNOWN_CONTEXT)],
    efforts: found.efforts ?? [] };
}
