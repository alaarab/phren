import { z } from "zod";

export const BROWSER_ID = /^[A-Za-z0-9_-]{8,64}$/;
const id = z.string().regex(BROWSER_ID);
const text = z.string().max(16_384);
const size = z.number().int().min(0).max(32_768);
const base = { browserId: id };
/** Names one phone command between the Hook and the preload. */
const cmd = z.string().uuid();
export const NAV_ACTIONS = ["open", "back", "forward", "reload", "stop"] as const;
export type NavAction = typeof NAV_ACTIONS[number];
/** A paste goes to the browser whole or not at all; counted as UTF-8. */
export const MAX_PASTE_BYTES = 32_768;
/** One document at one place in a page's history, so a page that got a paste is known again. */
const mark = z.object({ doc: z.string().max(100), entry: z.number().int() });
export type PageMark = z.infer<typeof mark>;
const COMMAND_CODES = ["take-control", "bad-address", "no-history", "load-failed", "stopped", "no-page", "page-changed", "too-long", "busy", "unknown"] as const;
export type CommandCode = typeof COMMAND_CODES[number];
export type CommandResult = { ok: true } | { ok: false; code: CommandCode };
const schemas = {
  1: z.object({ ...base, v: z.literal(1), pid: z.number().int().positive(), session: text, cwd: text, engine: z.literal("chromium"), headless: z.boolean(), playwright: text,
    // What this preload can do beyond input; a program keeps the preload it started with.
    can: z.array(z.string().max(20)).max(16).optional() }),
  2: z.object({ ...base, pageId: id, url: text, title: text, width: size, height: size,
    loading: z.boolean().optional(), back: z.boolean().optional(), forward: z.boolean().optional() }),
  3: z.object({ ...base, pageId: id, t: z.number().finite().nonnegative(), width: size, height: size, n: z.number().int().positive().optional() }),
  4: z.object({ ...base, pageId: id.optional() }),
  // Optional timeout carries the CLI deadline; older ask clients use 900 seconds.
  5: z.object({ browserId: id.optional(), session: text.optional(), reason: z.string().min(1).max(16_384), timeout: z.number().positive().max(2_147_483).optional() }),
  16: z.object({ ...base, pageId: id }).and(z.discriminatedUnion("event", [
    z.object({ event: z.literal("click"), x: z.number().finite(), y: z.number().finite() }),
    z.object({ event: z.literal("wheel"), x: z.number().finite(), y: z.number().finite(), dx: z.number().finite(), dy: z.number().finite() }),
    z.object({ event: z.literal("text"), text: z.string().max(1000) }),
    z.object({ event: z.literal("key"), key: z.enum(["Enter", "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]) }),
  ])),
  17: z.object({ ...base, pageId: id, cmd, action: z.enum(NAV_ACTIONS), url: z.string().max(8192).optional() }),
  20: z.object({ ...base, pageId: id, cmd, text: z.string().min(1).max(MAX_PASTE_BYTES) }),
  18: z.object({ browserId: id }),
  19: z.object({ outcome: z.enum(["no-browser", "done", "ended", "timeout"]) }),
  21: z.object({ ...base, pageId: id, cmd, ok: z.boolean(), code: z.enum(COMMAND_CODES).optional(), marks: z.array(mark).max(4).optional() }),
  // Without a command: control ended, and input still waiting there is dropped.
  22: z.object({ ...base, pageId: id, cmd: cmd.optional() }),
  // What the preload found on a page after frame n; `record` once two looks in a row found the same page clear.
  23: z.object({ ...base, pageId: id, n: z.number().int().nonnegative(), state: z.enum(["clear", "password", "unknown"]), mark: mark.optional(), record: z.boolean() }),
};
export type Hello = z.infer<typeof schemas[1]>;
export type PageInfo = z.infer<typeof schemas[2]>;
export type FrameInfo = z.infer<typeof schemas[3]>;
export type Ask = z.infer<typeof schemas[5]>;
export type BrowserInput = z.infer<typeof schemas[16]>;
export type BrowserOutcome = z.infer<typeof schemas[19]>["outcome"];
export type ProducerMessage = { type: 1; data: Hello } | { type: 2; data: PageInfo } | { type: 3; data: FrameInfo; jpeg: Buffer } | { type: 4; data: z.infer<typeof schemas[4]> } | { type: 21; data: z.infer<typeof schemas[21]> } | { type: 23; data: z.infer<typeof schemas[23]> };
export type BrowserMessage = ProducerMessage | { type: 5; data: Ask } | { type: 16; data: BrowserInput } | { type: 17; data: z.infer<typeof schemas[17]> } | { type: 20; data: z.infer<typeof schemas[20]> } | { type: 22; data: z.infer<typeof schemas[22]> } | { type: 18; data: z.infer<typeof schemas[18]> } | { type: 19; data: z.infer<typeof schemas[19]> };
export function browserWire(type: number, data: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(data)), head = Buffer.alloc(5);
  head.writeUInt32BE(body.length + 1); head[4] = type;
  return Buffer.concat([head, body]);
}
export const MAX_BROWSER_MESSAGE = 4 * 1024 * 1024;

/** Incremental framing; reject lengths before allocating the claimed body. */
export class BrowserMessageReader {
  private buffer: Buffer = Buffer.alloc(0);
  push(chunk: Buffer): BrowserMessage[] {
    const messages: BrowserMessage[] = [];
    // Consume in bounded slices even if a sender coalesces many messages.
    while (chunk.length) {
      const needed = this.buffer.length < 4 ? 4 : 4 + this.buffer.readUInt32BE(0);
      const take = Math.min(chunk.length, needed - this.buffer.length);
      this.buffer = Buffer.concat([this.buffer, chunk.subarray(0, take)]);
      chunk = chunk.subarray(take);
      if (this.buffer.length < 4) continue;
      const length = this.buffer.readUInt32BE(0);
      if (length < 2 || length > MAX_BROWSER_MESSAGE) throw new Error("Invalid browser message length");
      if (this.buffer.length < length + 4) continue;
      const body = this.buffer.subarray(4), type = body[0];
      if (type === 3) {
        if (body.length < 6) throw new Error("Invalid browser frame");
        const j = body.readUInt32BE(1);
        if (!j || j > body.length - 6) throw new Error("Invalid browser frame header");
        const data = schemas[3].parse(JSON.parse(body.subarray(5, 5 + j).toString("utf8")));
        const jpeg = body.subarray(5 + j);
        if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg.at(-2) !== 0xff || jpeg.at(-1) !== 0xd9) throw new Error("Invalid JPEG");
        messages.push({ type, data, jpeg });
      } else if (type === 1 || type === 2 || type === 4 || type === 5 || type === 16 || type === 17 || type === 18 || type === 19 || type === 20 || type === 21 || type === 22 || type === 23) {
        messages.push({ type, data: schemas[type].parse(JSON.parse(body.subarray(1).toString("utf8"))) } as BrowserMessage);
      } else throw new Error("Unknown browser message");
      this.buffer = Buffer.alloc(0);
    }
    return messages;
  }
}
