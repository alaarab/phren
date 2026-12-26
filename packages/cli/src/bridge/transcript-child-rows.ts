import { open, type FileHandle } from "node:fs/promises";

interface ObjectProgress { depth: number; quoted: boolean; escaped: boolean }
interface Cursor<T> {
  value: T;
  identity: string;
  modified: number;
  complete: number;
  scanned: number;
  tail: Buffer;
  partial: Buffer;
  object?: ObjectProgress;
}

async function readBytes(handle: FileHandle, start: number, length: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  for (let at = 0; at < length;) {
    const { bytesRead } = await handle.read(bytes, at, length - at, start + at);
    if (!bytesRead) throw new Error("Transcript changed during read.");
    at += bytesRead;
  }
  return bytes;
}

function tail(handle: FileHandle, end: number): Promise<Buffer> {
  const length = Math.min(256, end);
  return readBytes(handle, end - length, length);
}

// A final Claude object can end before its newline. Track nested objects
// and strings so a fragment ending in an inner "}" cannot trigger a reread.
function objectClosed(state: ObjectProgress, parts: Buffer[]): boolean {
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      const byte = part[i];
      if (state.escaped) state.escaped = false;
      else if (state.quoted && byte === 92) state.escaped = true;
      else if (byte === 34) state.quoted = !state.quoted;
      else if (!state.quoted && byte === 123) state.depth++;
      else if (!state.quoted && byte === 125) state.depth--;
    }
  }
  return state.depth === 0 && !state.quoted;
}

/** Fold child events in file order. Keep only offsets and short byte samples
 * between polls. If a row spans polls, fetch its missing prefix once when
 * the newline arrives, instead of retaining it or rescanning it on growth. */
export function childRows<T>(create: () => T, apply: (value: T, line: Buffer) => void, acceptFinalObject = false) {
  const cache = new Map<string, Cursor<T>>();
  const reading = new Map<string, Promise<T>>();

  async function refresh(file: string): Promise<T> {
    const handle = await open(file, "r");
    try {
      const { dev, ino, size, mtimeMs } = await handle.stat();
      const identity = `${dev}:${ino}`;
      let cursor = cache.get(file);
      if (cursor?.identity === identity && cursor.scanned === size && cursor.modified === mtimeMs) return cursor.value;
      cache.delete(file);
      if (!cursor || cursor.identity !== identity || size <= cursor.scanned
          || !cursor.tail.equals(await tail(handle, cursor.complete))
          || (cursor.scanned > cursor.complete && !cursor.partial.equals(await tail(handle, cursor.scanned)))) {
        cursor = { value: create(), identity, modified: mtimeMs, complete: 0, scanned: 0, tail: Buffer.alloc(0), partial: Buffer.alloc(0) };
      }

      let prefix = cursor.scanned - cursor.complete;
      const parts: Buffer[] = [];
      const finish = async (end: number) => {
        if (prefix) parts.unshift(await readBytes(handle, cursor.complete, prefix));
        const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, end - cursor.complete);
        parts.length = 0;
        prefix = 0;
        return line;
      };
      for (let start = cursor.scanned; start < size;) {
        const data = await readBytes(handle, start, Math.min(65_536, size - start));
        let from = 0;
        for (let at = data.indexOf(10); at >= 0; at = data.indexOf(10, from)) {
          const piece = data.subarray(from, at);
          if (parts.length || prefix) {
            parts.push(piece);
            apply(cursor.value, await finish(start + at));
          } else if (piece.length) apply(cursor.value, piece);
          cursor.object = undefined;
          cursor.complete = start + at + 1;
          from = at + 1;
        }
        if (from < data.length) parts.push(data.subarray(from));
        start += data.length;
      }
      // Claude also writes complete objects without a trailing newline.
      if (acceptFinalObject && parts.length) {
        cursor.object ??= { depth: 0, quoted: false, escaped: false };
        if (objectClosed(cursor.object, parts)) {
          apply(cursor.value, await finish(size));
          cursor.complete = size;
          cursor.object = undefined;
        }
      }
      cursor.scanned = size;
      cursor.modified = mtimeMs;
      cursor.tail = await tail(handle, cursor.complete);
      cursor.partial = size > cursor.complete ? await tail(handle, size) : Buffer.alloc(0);
      cache.set(file, cursor);
      if (cache.size > 64) cache.delete(cache.keys().next().value!);
      return cursor.value;
    } finally { await handle.close(); }
  }

  return async (file: string): Promise<T> => {
    const previous = reading.get(file);
    const work = previous ? previous.then(() => refresh(file), () => refresh(file)) : refresh(file);
    reading.set(file, work);
    try { return await work; }
    finally { if (reading.get(file) === work) reading.delete(file); }
  };
}
