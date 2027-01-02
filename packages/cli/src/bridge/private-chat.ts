import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { hookEntry } from "./browser-host.js";
import { NO_CRASH_IMAGE_SH, noCrashImage } from "./crash-image.js";
import { listModelServer, type ModelServerDeps, servedModel, wireId } from "./model-server.js";
import { onThisComputer } from "./private-chat-child.js";
import { type Answer, type Command, IDLE_MS, type PrivateChatRoute, type PrivateView, PROBLEMS, readSchema, saySchema } from "./private-chat-protocol.js";
import { BridgeError, type Json } from "./protocol.js";

/** Private chats: talking to the owner's own model without a trace. Each is a
 * small process that holds the words in its memory (private-chat-child.ts). The
 * Hook hands messages through and keeps none. There is no list of them and no
 * event: a chat is reached only with the key its start gave to one screen. */

const MAX_CHATS = 4;
/** More than a read waits; a process that answers later than this is stuck. */
const ANSWER_MS = 30_000;
/** Whether the model server keeps a log of its own is not Phren's to say. */
const SERVER_LOG = "unchecked";

/** What is needed of the process; tests pass their own. */
export interface ChatProcess {
  send(message: { id: number; command: Command }): boolean;
  kill(signal: NodeJS.Signals): boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "exit" | "error", listener: () => void): unknown;
}

const KEPT_ENV = ["PATH", "HOME", "TZ", "LANG", "SystemRoot", "NODE_EXTRA_CA_CERTS", "TMPDIR"];

function startProcess(): ChatProcess {
  // Node's own settings can write reports, profiles and heap files, so none are handed on.
  const env = Object.fromEntries(KEPT_ENV.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
  const options = { env, cwd: "/", stdio: ["ignore", "ignore", "ignore", "ipc"] as ("ignore" | "ipc")[], serialization: "json" as const };
  const entry = [hookEntry(), "private-chat"];
  return spawn("/bin/sh", ["-c", `${NO_CRASH_IMAGE_SH} && exec "$@"`, "sh", process.execPath, ...entry], options) as unknown as ChatProcess;
}

interface Chat { process: ChatProcess; gone: Promise<void>; ended: boolean; next: number; waiting: Map<number, (answer: Answer | undefined) => void> }

const keySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const named = (key: string) => createHash("sha256").update(key).digest("hex");
/** Said instead of a chat where a crash could write its words to disk. */
const UNKEPT = { code: "private-chat-system", reason: "This computer cannot promise that a crash writes nothing of the chat to disk, so there are no private chats here." };
const ended = () => new BridgeError(410, "This private chat has ended.", { code: "private-chat-ended" });

export class PrivateChats {
  private chats = new Map<string, Chat>();

  constructor(private readonly deps: ModelServerDeps & { start?: () => ChatProcess; local?: (url: string) => Promise<boolean>; noImage?: () => Promise<boolean> } = {}) {}

  async route(route: PrivateChatRoute, data: Json): Promise<Json> {
    if (route === "options") { z.object({}).strict().parse(data); return this.options(); }
    if (route === "start") return this.start(z.object({ model: z.string().max(200) }).strict().parse(data).model);
    const { key: raw, ...rest } = data, key = keySchema.parse(raw);
    if (route === "end") { z.object({}).strict().parse(rest); await this.end(key); return { ended: true }; }
    const chat = this.chats.get(named(key));
    if (!chat) throw ended();
    if (route === "say") return view(await this.ask(chat, { op: "say", say: saySchema.parse(rest) }));
    if (route === "read") return view(await this.ask(chat, { op: "read", read: readSchema.parse(rest) }));
    z.object({}).strict().parse(rest);
    return view(await this.ask(chat, { op: route }));
  }

  /** Ends all of them, with the Hook. */
  close(): void { for (const chat of this.chats.values()) chat.process.kill("SIGKILL"); }

  private async options(): Promise<Json> {
    const { models, modelServer } = await listModelServer(this.deps);
    const no = (code: string, reason: string): Json => ({ available: false, code, reason, ...(modelServer ? { computer: modelServer.computer } : {}) });
    if (process.platform === "win32") return no(UNKEPT.code, UNKEPT.reason);
    if (!modelServer) return no("model_server_unset", "A private chat needs your own model server. Set one with phren model-server set.");
    const usable = models.filter(model => !model.unavailable);
    if (!usable.length) return no("model_server_off", models[0]?.description ?? `The model server on ${modelServer.computer} is off.`);
    if (!await this.here(await servedModel(usable[0].id, this.deps))) return no("private-chat-elsewhere", `Private chats run on ${modelServer.computer}, beside the model.`);
    return { available: true, computer: modelServer.computer, models: usable.map(model => ({ id: model.id, name: model.name })), serverLog: SERVER_LOG, idleMinutes: IDLE_MS / 60_000 };
  }

  private here(server: { url: string }): Promise<boolean> { return (this.deps.local ?? onThisComputer)(server.url); }

  private async start(model: string): Promise<Json> {
    const server = await servedModel(model, this.deps);
    if (!await this.here(server)) throw new BridgeError(409, `Private chats run on ${server.computer}, beside the model.`, { code: "private-chat-elsewhere", computer: server.computer });
    // The words pass through the Hook too, so it gives up its own crash image before the first one comes.
    if (!await (this.deps.noImage ?? noCrashImage)()) throw new BridgeError(409, UNKEPT.reason, { code: UNKEPT.code });
    if (this.chats.size >= MAX_CHATS) throw new BridgeError(409, "Too many private chats are open. End one first.", { code: "private-chat-full" });
    const child = (this.deps.start ?? startProcess)(), key = randomBytes(32).toString("base64url"), name = named(key);
    let left!: () => void;
    const chat: Chat = { process: child, gone: new Promise(resolve => { left = resolve; }), ended: false, next: 1, waiting: new Map() };
    const over = () => {
      if (chat.ended) return;
      chat.ended = true; this.chats.delete(name);
      for (const done of chat.waiting.values()) done(undefined);
      chat.waiting.clear(); left();
    };
    child.on("exit", over); child.on("error", over);
    child.on("message", raw => {
      const message = raw as { id: number; answer: Answer };
      chat.waiting.get(message.id)?.(message.answer);
    });
    this.chats.set(name, chat);
    await this.ask(chat, { op: "open", url: server.url, model: server.id, ...(server.key ? { key: server.key } : {}) })
      .catch(() => { child.kill("SIGKILL"); throw new BridgeError(503, "The private chat could not start.", { code: "private-chat-start" }); });
    return { key, model: wireId(server.id), name: server.name, computer: server.computer, serverLog: SERVER_LOG, idleMinutes: IDLE_MS / 60_000 };
  }

  private async end(key: string): Promise<void> {
    const chat = this.chats.get(named(key));
    if (!chat) return;
    chat.process.kill("SIGKILL");
    await chat.gone;
  }

  private ask(chat: Chat, command: Command): Promise<PrivateView> {
    return new Promise((resolve, reject) => {
      const id = chat.next++;
      const timer = setTimeout(() => done(undefined, new BridgeError(504, "The private chat did not answer in time.", { code: "private-chat-slow" })), ANSWER_MS);
      const done = (answer: Answer | undefined, error?: BridgeError) => {
        clearTimeout(timer); chat.waiting.delete(id);
        if (!answer) reject(error ?? ended());
        else if ("problem" in answer) reject(new BridgeError(409, PROBLEMS[answer.problem], { code: `private-chat-${answer.problem}` }));
        else resolve(answer.view);
      };
      chat.waiting.set(id, done);
      // Node refuses by throwing when the channel has just closed, and that error names nothing useful.
      try { chat.process.send({ id, command }); } catch { done(undefined); }
    });
  }
}

const view = (value: PrivateView): Json => ({ ...value });
