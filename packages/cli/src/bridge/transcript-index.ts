import { open, readFile, readdir, rm, stat, type FileHandle } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { atomicInPrivateDir, BridgeError, bridgeRoot } from "./protocol.js";

const BLOCK = 65_536;
// Counting lines reads the whole file once; large reads keep that to a few
// hundred calls for a conversation of hundreds of megabytes.
const SCAN_BLOCK = 1_048_576;
const CHECKPOINT_BYTES = 524_288;
const MAX_ROW_BYTES = 67_108_864;
interface Position { line: number; offset: number }

/** A conversation's positions are kept on disk once it has grown this much
 * since the last time, so a restarted Hook opens it from its end without
 * counting its lines again. Smaller ones are counted in a few milliseconds. */
const SAVE_BYTES = 8_388_608;
/** This much before the last counted row must still read the same for saved positions to be used. */
const SEAL_BYTES = 4_096;
const MAX_SAVED = 256;
const savedSchema = z.object({ version: z.literal(1), identity: z.string().max(100), complete: z.number().int().positive(), lines: z.number().int().positive(),
  seal: z.string().length(64), checkpoints: z.array(z.tuple([z.number().int().min(0), z.number().int().min(0)])).min(1).max(20_000) });
const savedFolder = () => path.join(bridgeRoot(), "transcript-positions");
const savedPath = (file: string) => path.join(savedFolder(), createHash("sha256").update(file).digest("hex") + ".json");

/** Only the newest MAX_SAVED stay; a conversation dropped here is counted again when it is next opened. */
async function pruneSaved(): Promise<void> {
  const folder = savedFolder(), names = (await readdir(folder)).filter(name => name.endsWith(".json"));
  if (names.length <= MAX_SAVED) return;
  const files = await Promise.all(names.map(async name => ({ name, at: (await stat(path.join(folder, name)).catch(() => undefined))?.mtimeMs ?? 0 })));
  for (const { name } of files.sort((a, b) => b.at - a.at).slice(MAX_SAVED)) await rm(path.join(folder, name), { force: true });
}

/** A sparse byte/line index, shared by live readers, history pages, and images.
 * Indexing counts newlines without decoding JSON or retaining transcript text.
 * At the 4 GiB file limit, checkpoints occupy only a few hundred KiB. */
class TranscriptIndex {
  revision = randomUUID();
  lines = 0;
  private identity = "";
  private modified = 0;
  private scanned = 0;
  private complete = 0;
  private checkpoints: Position[] = [{ line: 0, offset: 0 }];
  private tail: Promise<void> = Promise.resolve();
  private saved = 0;

  constructor(readonly file: string) {}
  /** Bytes up to the end of the last complete line. */
  get size(): number { return this.complete; }

  use<T>(read: (handle: FileHandle, index: TranscriptIndex) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const task = this.tail.then(async () => {
      signal?.throwIfAborted();
      const handle = await open(this.file, "r");
      try { await this.refresh(handle, signal); return await read(handle, this); }
      finally { await handle.close(); }
    });
    this.tail = task.then(() => {}, () => {});
    return task;
  }

  private async refresh(handle: FileHandle, signal?: AbortSignal) {
    const meta = await handle.stat();
    if (!meta.isFile() || meta.size > 4_294_967_296) throw new BridgeError(413, "This conversation exceeds the transcript limit.");
    const identity = `${meta.dev}:${meta.ino}`;
    if (!this.identity && meta.size >= SAVE_BYTES) await this.restore(handle, identity, meta.size, meta.mtimeMs).catch(() => {});
    if (identity !== this.identity || meta.size < this.scanned || (meta.size === this.scanned && meta.mtimeMs !== this.modified)) {
      this.identity = identity; this.revision = randomUUID(); this.saved = 0; this.scanned = 0; this.complete = 0; this.lines = 0;
      this.checkpoints = [{ line: 0, offset: 0 }];
    }
    this.modified = meta.mtimeMs;
    const buffer = Buffer.alloc(Math.min(SCAN_BLOCK, Math.max(1, meta.size - this.scanned)));
    while (this.scanned < meta.size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, meta.size - this.scanned), this.scanned);
      if (!bytesRead) throw new BridgeError(409, "The transcript changed while loading. Refresh the conversation.");
      for (let newline = buffer.indexOf(10); newline >= 0 && newline < bytesRead; newline = buffer.indexOf(10, newline + 1)) {
        this.lines++; this.complete = this.scanned + newline + 1;
        if (this.complete - this.checkpoints.at(-1)!.offset >= CHECKPOINT_BYTES) {
          this.checkpoints.push({ line: this.lines, offset: this.complete });
        }
      }
      this.scanned += bytesRead;
    }
    if (this.complete - this.saved >= SAVE_BYTES) { this.saved = this.complete; await this.save(handle).catch(() => {}); }
  }

  private async seal(handle: FileHandle, end: number): Promise<string> {
    const length = Math.min(SEAL_BYTES, end), buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, end - length);
    return createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("hex");
  }

  private async save(handle: FileHandle): Promise<void> {
    const value = { version: 1, identity: this.identity, complete: this.complete, lines: this.lines, seal: await this.seal(handle, this.complete),
      checkpoints: this.checkpoints.map(({ line, offset }) => [line, offset]) };
    // The page does not wait for the disk.
    void atomicInPrivateDir(savedPath(this.file), value).then(pruneSaved).catch(() => {});
  }

  /** Takes up the positions an earlier Hook saved, when they are this file's:
   * the same file, at least as long, with the same bytes where they end. */
  private async restore(handle: FileHandle, identity: string, size: number, modified: number): Promise<void> {
    const saved = savedSchema.parse(JSON.parse(await readFile(savedPath(this.file), "utf8")));
    const last = saved.checkpoints.at(-1)!;
    if (saved.identity !== identity || saved.complete > size || last[0] > saved.lines || last[1] > saved.complete || await this.seal(handle, saved.complete) !== saved.seal) return;
    this.identity = identity; this.modified = modified; this.lines = saved.lines;
    this.scanned = this.complete = this.saved = saved.complete;
    this.checkpoints = saved.checkpoints.map(([line, offset]) => ({ line, offset }));
  }

  private async position(handle: FileHandle, line: number, signal?: AbortSignal): Promise<number> {
    if (line === this.lines) return this.complete;
    let low = 0, high = this.checkpoints.length;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (this.checkpoints[mid].line <= line) low = mid; else high = mid;
    }
    let { offset, line: current } = this.checkpoints[low];
    const buffer = Buffer.alloc(BLOCK);
    while (current < line) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(BLOCK, this.complete - offset), offset);
      if (!bytesRead) throw new BridgeError(409, "The transcript changed while loading. Refresh the conversation.");
      for (let newline = buffer.indexOf(10); newline >= 0 && newline < bytesRead; newline = buffer.indexOf(10, newline + 1)) {
        if (++current === line) return offset + newline + 1;
      }
      offset += bytesRead;
    }
    return offset;
  }

  /** The stream line starting at a claimed byte offset, if the row still starts there. */
  async lineAtOffset(handle: FileHandle, offset: number): Promise<number | undefined> {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.complete) return undefined;
    const head = Buffer.alloc(offset ? 2 : 1);
    const read = await handle.read(head, 0, head.length, offset ? offset - 1 : 0);
    if (read.bytesRead !== head.length || (offset > 0 && head[0] !== 10)) return undefined;
    if (offset === this.complete) return this.lines;
    let low = 0, high = this.checkpoints.length;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (this.checkpoints[mid].offset <= offset) low = mid; else high = mid;
    }
    let { line, offset: position } = this.checkpoints[low];
    const buffer = Buffer.alloc(Math.min(BLOCK, offset - position));
    while (position < offset) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, offset - position), position);
      if (!bytesRead) return undefined;
      for (let newline = buffer.indexOf(10); newline >= 0 && newline < bytesRead; newline = buffer.indexOf(10, newline + 1)) line++;
      position += bytesRead;
    }
    return line;
  }

  /** Read newest first and stop as soon as the caller has a page. Large rows
   * are skipped with bounded memory while keeping absolute line and byte
   * identities. */
  async *rows(handle: FileHandle, before: number, after: number, signal?: AbortSignal, maxRowBytes = MAX_ROW_BYTES): AsyncGenerator<{ line: number; offset: number; bytes?: Buffer }> {
    const endLine = Math.min(before, this.lines);
    if (endLine <= after) return;
    let cursor = await this.position(handle, endLine, signal) - 1;
    const lower = await this.position(handle, after, signal);
    let line = endLine - 1, size = 0;
    let parts: Buffer[] = [];
    const buffer = Buffer.alloc(BLOCK);
    while (cursor > lower) {
      signal?.throwIfAborted();
      const start = Math.max(lower, cursor - BLOCK), length = cursor - start;
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      if (bytesRead !== length) throw new BridgeError(409, "The transcript changed while loading. Refresh the conversation.");
      let end = bytesRead;
      while (end > 0) {
        const newline = buffer.lastIndexOf(10, end - 1), begin = newline + 1;
        size += end - begin;
        if (size <= maxRowBytes) parts.push(Buffer.from(buffer.subarray(begin, end))); else parts = [];
        if (newline < 0) break;
        yield { line: line--, offset: start + begin, bytes: size <= maxRowBytes ? Buffer.concat(parts.reverse(), size) : undefined };
        parts = []; size = 0; end = newline;
      }
      cursor = start;
    }
    if (line >= after) yield { line, offset: lower, bytes: size <= maxRowBytes ? Buffer.concat(parts.reverse(), size) : undefined };
  }
}

// No on-disk transcript copies. Eviction affects speed only; an evicted reader
// receives a fresh revision/backlog if it is subsequently reopened.
// The bound sits above the panes one overview reads in a round: a smaller one
// evicts every index before its next use, and each round reads every
// transcript from its start and resets every open chat.
const MAX_INDEXES = 256;
const indexes = new Map<string, TranscriptIndex>();
export function withTranscriptIndex<T>(file: string, read: (handle: FileHandle, index: TranscriptIndex) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const index = indexes.get(file) ?? new TranscriptIndex(file);
  indexes.delete(file); indexes.set(file, index);
  while (indexes.size > MAX_INDEXES) indexes.delete(indexes.keys().next().value!);
  return index.use(read, signal);
}
