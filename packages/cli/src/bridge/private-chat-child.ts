import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { type Answer, commandSchema, EMPTY_IDLE_MS, IDLE_MS, MAX_TEXT, PICTURES, type PrivateFile, type PrivateMessage, type PrivateView, type Problem, PROBLEMS, READ_WAIT_MS } from "./private-chat-protocol.js";

/** One private chat, in a process of its own. Its words are in this process's
 * memory and nowhere else: nothing here opens a file, and what goes wrong is
 * said in fixed sentences. It talks to the owner's model server on the same
 * computer, has no tools and reads no shared memory. */

const INTRODUCTION = "This is a private conversation. You have no tools, no files and no memory of other conversations. If something needs one of them, say so.";
const MAX_REPLY = 1_000_000;
/** Words that arrive together go to the screen together. */
const GATHER_MS = 120;

type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
type Sent = { role: "system" | "user" | "assistant"; content: string | Part[] };

/** Only a server on this very computer: the words never cross a network, whatever a name leads to later. */
export async function onThisComputer(url: string, resolve: (host: string) => Promise<string[]> = async host => (await lookup(host, { all: true })).map(row => row.address)): Promise<boolean> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  const own = new BlockList();
  own.addSubnet("127.0.0.0", 8, "ipv4"); own.addAddress("::1", "ipv6");
  for (const row of Object.values(networkInterfaces()).flat()) if (row) own.addAddress(row.address.split("%")[0], row.family === "IPv6" ? "ipv6" : "ipv4");
  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => []);
  return addresses.length > 0 && addresses.every(address => isIP(address) !== 0 && own.check(address, isIP(address) === 6 ? "ipv6" : "ipv4"));
}

class Trouble extends Error { constructor(readonly problem: Problem) { super(problem); } }

export interface TalkDeps { fetch?: typeof fetch; local?: (url: string) => Promise<boolean> }

export class PrivateTalk {
  private revision = 0;
  private messages: PrivateMessage[] = [];
  /** What the model is sent for each message, pictures included. */
  private sent = new Map<string, Sent>();
  private answering?: AbortController;
  private waiting = new Set<() => void>();
  private gather?: NodeJS.Timeout;

  constructor(private readonly server: { url: string; model: string; key?: string }, private readonly deps: TalkDeps = {}) {}

  get said(): boolean { return this.messages.length > 0; }

  say(id: string, text: string, files: PrivateFile[] = []): Answer {
    // The same message again is a lost answer, not a second message.
    if (this.messages.some(message => message.id === id)) return { view: this.view(0) };
    if (this.answering) return { problem: "busy" };
    if (!text.trim() && !files.length) return { problem: "empty" };
    const parts: Part[] = [], shown: { name: string; picture: boolean }[] = [];
    for (const file of files) {
      const picture = (PICTURES as readonly string[]).includes(file.type);
      shown.push({ name: file.name, picture });
      if (picture) { parts.push({ type: "image_url", image_url: { url: `data:${file.type};base64,${file.data}` } }); continue; }
      const words = plainText(file.data);
      if (words === undefined) return { problem: "file" };
      parts.push({ type: "text", text: `File ${file.name}:\n\n${words}` });
    }
    if (text.trim()) parts.push({ type: "text", text });
    this.sent.set(id, { role: "user", content: files.length ? parts : text });
    this.messages.push({ id, role: "user", text, state: "done", revision: this.next(), ...(shown.length ? { files: shown } : {}) });
    void this.answer();
    return { view: this.view(0) };
  }

  /** Asks again for the answer that failed or was stopped. */
  again(): Answer {
    if (this.answering) return { problem: "busy" };
    const last = this.messages.at(-1);
    if (!last || last.role !== "assistant" || last.state === "done") return { problem: "nothing" };
    void this.answer(last);
    return { view: this.view(0) };
  }

  stop(): Answer { this.answering?.abort(); return { view: this.view(0) }; }

  view(after: number): PrivateView {
    return { revision: this.revision, busy: !!this.answering, messages: this.messages.filter(message => message.revision > after) };
  }

  /** What is new since `after`, at once or as soon as there is something. */
  async read(after: number, wait: boolean, waitMs = READ_WAIT_MS): Promise<Answer> {
    // A screen from another life of this chat: give it all.
    if (after > this.revision) after = 0;
    if (wait && this.revision === after) {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); this.waiting.delete(done); resolve(); };
        const timer = setTimeout(done, waitMs);
        this.waiting.add(done);
      });
    }
    return { view: this.view(after) };
  }

  private next(): number {
    this.gather ??= setTimeout(() => { this.gather = undefined; for (const done of [...this.waiting]) done(); }, GATHER_MS);
    return ++this.revision;
  }

  private async answer(again?: PrivateMessage): Promise<void> {
    const control = new AbortController();
    this.answering = control;
    const asked = this.messages.filter(message => message !== again).flatMap((message): Sent[] => {
      const sent = this.sent.get(message.id);
      // An answer that failed before its first word is nothing the model said.
      return sent ? [sent] : message.text ? [{ role: "assistant", content: message.text }] : [];
    });
    const reply: PrivateMessage = again ?? { id: crypto.randomUUID(), role: "assistant", text: "", state: "answering", revision: 0 };
    reply.text = ""; reply.state = "answering"; delete reply.note;
    if (!again) this.messages.push(reply);
    reply.revision = this.next();
    let note: Problem | undefined;
    try {
      note = await this.stream([{ role: "system", content: INTRODUCTION }, ...inTurns(asked)], control.signal, piece => {
        reply.text += piece; reply.revision = this.next();
      });
      reply.state = "done";
    } catch (error) {
      reply.state = control.signal.aborted ? "stopped" : "failed";
      if (reply.state === "failed") note = error instanceof Trouble ? error.problem : reply.text ? "broken" : "off";
    }
    if (note) reply.note = PROBLEMS[note];
    this.answering = undefined;
    reply.revision = this.next();
  }

  private async stream(messages: Sent[], signal: AbortSignal, piece: (text: string) => void): Promise<Problem | undefined> {
    const { url, model, key } = this.server;
    if (!await (this.deps.local ?? onThisComputer)(url)) throw new Trouble("moved");
    const response = await (this.deps.fetch ?? fetch)(`${url}/chat/completions`, { method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model, messages, stream: true }) });
    if (!response.ok || !response.body) throw new Trouble(await refusal(response, messages));
    const decoder = new TextDecoder();
    let rest = "", size = 0, finished: string | undefined;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      rest += decoder.decode(chunk, { stream: true });
      if (rest.length > MAX_REPLY) throw new Trouble("broken");
      const lines = rest.split(/\r?\n/);
      rest = lines.pop()!;
      for (const line of lines) {
        const data = /^data: ?(.*)$/.exec(line)?.[1];
        if (data === undefined) continue;
        if (data === "[DONE]") return finished === "length" ? "cut" : undefined;
        let row: { error?: unknown; choices?: { delta?: { content?: unknown }; finish_reason?: unknown }[] };
        try { row = JSON.parse(data); } catch { throw new Trouble("broken"); }
        if (row.error) throw new Trouble(JSON.stringify(row.error).includes("context") ? "long" : "broken");
        const choice = row.choices?.[0];
        if (typeof choice?.finish_reason === "string") finished = choice.finish_reason;
        const words = choice?.delta?.content;
        if (typeof words !== "string" || !words) continue;
        if ((size += words.length) > MAX_REPLY) throw new Trouble("broken");
        piece(words);
      }
    }
    if (!finished) throw new Trouble("broken");
    return finished === "length" ? "cut" : undefined;
  }
}

/** A question whose answer failed joins the next one: many models take questions and answers only in turns. */
function inTurns(messages: Sent[]): Sent[] {
  const parts = (content: Sent["content"]): Part[] => typeof content === "string" ? [{ type: "text", text: content }] : content;
  return messages.reduce<Sent[]>((turns, message) => {
    const last = turns.at(-1);
    if (last?.role === "user" && message.role === "user") {
      const content = typeof last.content === "string" && typeof message.content === "string" ? `${last.content}\n\n${message.content}` : [...parts(last.content), ...parts(message.content)];
      turns[turns.length - 1] = { role: "user", content };
    } else turns.push(message);
    return turns;
  }, []);
}

/** Which of our sentences fits. The server's own words are looked at here and dropped. */
async function refusal(response: Response, messages: Sent[]): Promise<Problem> {
  if (response.status === 401 || response.status === 403) return "key";
  const words = await response.text().catch(() => "");
  if (/exceed_context|context (size|length)|maximum context/i.test(words.slice(0, 100_000))) return "long";
  if (messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === "image_url"))) return "picture";
  return response.status === 502 || response.status === 503 || response.status === 504 ? "off" : "refused";
}

/** A text file's words, or undefined when it is none or too long. */
function plainText(data: string): string | undefined {
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > MAX_TEXT || bytes.includes(0)) return undefined;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; }
}

/** The process's whole life. It ends with the Hook, with its chat, or when no screen has looked for half an hour. */
export function runPrivateChat(): void {
  // Nothing may be said on the way out: a stack or message could hold words of the chat.
  const leave = () => process.exit(0);
  for (const event of ["uncaughtException", "unhandledRejection", "disconnect", "SIGTERM", "SIGINT", "SIGHUP"]) process.on(event, leave);
  // Signals that make Node write a report or open its debugger.
  if (process.platform !== "win32") for (const signal of ["SIGUSR1", "SIGUSR2"] as const) process.on(signal, leave);
  let talk: PrivateTalk | undefined, idle: NodeJS.Timeout | undefined;
  const seen = () => { clearTimeout(idle); idle = setTimeout(leave, talk?.said ? IDLE_MS : EMPTY_IDLE_MS); };
  seen();
  process.on("message", async (raw: { id?: unknown; command?: unknown }) => {
    const command = commandSchema.parse(raw.command);
    let answer: Answer = { problem: "nothing" };
    if (command.op === "open") { talk ??= new PrivateTalk(command); answer = { view: talk.view(0) }; }
    else if (talk) {
      if (command.op === "say") answer = talk.say(command.say.id, command.say.text, command.say.files);
      else if (command.op === "read") { seen(); answer = await talk.read(command.read.after, command.read.wait); }
      else if (command.op === "stop") answer = talk.stop();
      else answer = talk.again();
    }
    seen();
    process.send?.({ id: raw.id, answer });
  });
}
