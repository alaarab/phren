import { z } from "zod";

/** Between the Hook and the small process that holds one private chat. */
export const PRIVATE_CHAT_ROUTES = ["options", "start", "say", "read", "stop", "again", "end"] as const;
export type PrivateChatRoute = (typeof PRIVATE_CHAT_ROUTES)[number];

/** A chat no screen has read for this long ends by itself. */
export const IDLE_MS = 30 * 60_000;
/** One in which nothing was said, such as one whose start was lost on the way. */
export const EMPTY_IDLE_MS = 5 * 60_000;
/** A read waits this long for something new; below every client's own limit. */
export const READ_WAIT_MS = 20_000;

export const PICTURES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export const MAX_TEXT = 200_000;
export const MAX_FILES = 8;

export const privateFile = z.object({ name: z.string().min(1).max(200), type: z.string().max(100), data: z.string().max(11_000_000).regex(/^[A-Za-z0-9+/]*={0,2}$/) }).strict();
export type PrivateFile = z.infer<typeof privateFile>;
export const saySchema = z.object({ id: z.string().uuid(), text: z.string().max(MAX_TEXT), files: z.array(privateFile).max(MAX_FILES).default([]) }).strict();
export const readSchema = z.object({ after: z.number().int().nonnegative().default(0), wait: z.boolean().default(false) }).strict();

export type PrivateState = "answering" | "done" | "stopped" | "failed";
export interface PrivateMessage {
  id: string; role: "user" | "assistant"; text: string; state: PrivateState; revision: number;
  files?: { name: string; picture: boolean }[];
  /** Why it failed or ended early: one of this file's sentences, never the model server's words. */
  note?: string;
}
export interface PrivateView { revision: number; busy: boolean; messages: PrivateMessage[] }

/** All that can go wrong, in fixed sentences. What a model server answers to a
 * refused request can repeat the chat, so none of it is ever passed on. */
export const PROBLEMS = {
  off: "The model server does not answer. Start it, then try again.",
  key: "The model server wants another key. Set it on this computer with phren model-server key.",
  moved: "The model server's address no longer leads to this computer. Nothing was sent.",
  long: "This chat is now as long as the model can hold. Start a new private chat.",
  picture: "The model server did not take the picture. This model may not read pictures.",
  refused: "The model server refused the message.",
  broken: "The answer stopped before it was complete.",
  cut: "The answer stopped at the model's limit.",
  busy: "The model is still answering.",
  file: "Only pictures (PNG, JPEG, WebP, GIF) and text files can be sent here.",
  empty: "Write a message first.",
  nothing: "There is no message to send again.",
} as const;
export type Problem = keyof typeof PROBLEMS;

export const commandSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("open"), url: z.string(), model: z.string(), key: z.string().optional() }),
  z.object({ op: z.literal("say"), say: saySchema }),
  z.object({ op: z.literal("read"), read: readSchema }),
  z.object({ op: z.literal("stop") }),
  z.object({ op: z.literal("again") }),
]);
export type Command = z.infer<typeof commandSchema>;
export type Answer = { view: PrivateView } | { problem: Problem };
