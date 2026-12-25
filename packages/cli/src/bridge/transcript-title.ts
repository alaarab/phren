import { open } from "node:fs/promises";
import type { Json } from "./protocol.js";

const TAIL_BYTES = 262_144;

/** The last `custom-title` in the tail of a Claude transcript. */
export function lastCustomTitle(text: string): string | undefined {
  for (const line of text.split("\n").reverse()) {
    if (!line.includes('"custom-title"')) continue;
    try {
      const row = JSON.parse(line) as Json;
      if (row.type === "custom-title" && typeof row.customTitle === "string") return row.customTitle;
    } catch { /* a line cut by the tail window */ }
  }
  return undefined;
}

/** The end of a file, or undefined without one. */
export async function tail(file: string): Promise<string | undefined> {
  const handle = await open(file, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, TAIL_BYTES), buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally { await handle.close(); }
}
