import * as fs from "node:fs";

const CHUNK = 256 * 1024;

/**
 * The last `count` non-empty lines of a file, oldest first, reading back from its end only as far as they reach.
 * A long session's transcript is tens of megabytes and its last lines a small part of that.
 */
export function readLastLines(file: string, count: number): string[] {
  const fd = fs.openSync(file, "r");
  try {
    let position = fs.fstatSync(fd).size;
    const chunks: Buffer[] = [];
    let lines = 0;
    // A line counts once the newline before it is seen, so one more than `count` proves the oldest is whole.
    while (position > 0 && lines <= count) {
      const length = Math.min(CHUNK, position);
      const chunk = Buffer.alloc(length);
      const read = fs.readSync(fd, chunk, 0, length, position - length);
      if (read !== length) break; // truncated meanwhile
      position -= length;
      const later = chunks[0];
      for (let i = 0; i < length; i++) {
        // Blank lines do not count: only a newline followed by something else starts one.
        if (chunk[i] === 10 && (i + 1 < length ? chunk[i + 1] : later?.[0] ?? 10) !== 10) lines++;
      }
      chunks.unshift(chunk);
    }
    const all = Buffer.concat(chunks);
    // Decode from a newline, never from the middle of a line or of a character.
    const start = position > 0 ? all.indexOf(10) + 1 : 0;
    return all.toString("utf8", start).split("\n").filter(Boolean).slice(-count);
  } finally { fs.closeSync(fd); }
}
