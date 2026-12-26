import { mkdtemp, mkdir, open, readdir, readFile, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeError } from "./protocol.js";
import { listUploads, PART_BYTES, saveUpload, saveUploadPart, UPLOAD_STORAGE_CAP } from "./uploads.js";

vi.mock("node:fs/promises", async original => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

const upload = "0b7c1e52-3f4a-4c2d-9e8f-1a2b3c4d5e6f";
let home: string, previous: string | undefined;

beforeEach(async () => {
  previous = process.env.PHREN_BRIDGE_HOME;
  home = await mkdtemp(path.join(tmpdir(), "phren-uploads-"));
  process.env.PHREN_BRIDGE_HOME = home;
});
afterEach(async () => {
  if (previous === undefined) delete process.env.PHREN_BRIDGE_HOME; else process.env.PHREN_BRIDGE_HOME = previous;
  await rm(home, { recursive: true, force: true });
});

/** A video of `size` bytes whose every byte says where it sits, cut into parts. */
function video(size: number): Buffer[] {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i += 4096) bytes.writeUInt32BE(i, i);
  const parts: Buffer[] = [];
  for (let at = 0; at < size; at += PART_BYTES) parts.push(bytes.subarray(at, at + PART_BYTES));
  return parts;
}
const send = (parts: Buffer[], index: number, overrides: Partial<Parameters<typeof saveUploadPart>[1]> = {}) =>
  saveUploadPart("session", { upload, index, count: parts.length, size: parts.reduce((n, p) => n + p.length, 0), name: "clip.MOV", bytes: parts[index], ...overrides });
const status = (promise: Promise<unknown>) => promise.then(() => 200, (error: unknown) => error instanceof BridgeError ? error.status : 500);

describe("video uploads in parts", () => {
  it("assembles parts sent out of order, in index order, and removes the parts", async () => {
    const parts = video(2 * PART_BYTES + 1234);
    expect(await send(parts, 2)).toEqual({ ok: true, received: 1 });
    expect(await send(parts, 0)).toEqual({ ok: true, received: 2 });
    const done = await send(parts, 1);
    expect(done).toEqual({ ok: true, path: path.join(home, "uploads", "session", `${upload}-clip.MOV`) });
    expect((await readFile((done as { path: string }).path)).equals(Buffer.concat(parts))).toBe(true);
    // Windows has no POSIX permission bits (every file reads 0o666).
    if (process.platform !== "win32") expect((await stat((done as { path: string }).path)).mode & 0o777).toBe(0o600);
    expect(await readdir(path.join(home, "uploads", "session", ".parts"))).toEqual([]);
    expect((await listUploads("session")).map(file => file.name)).toEqual(["clip.MOV"]);
    // Any part of the finished upload answers with the same path.
    expect(await send(parts, 0)).toEqual(done);
  });

  it("keeps the parts for retry when the final write leaves the video one byte short", async () => {
    const parts = video(PART_BYTES + 10);
    await send(parts, 0);
    const held = path.join(home, "uploads", "session", ".parts", upload);
    const handle = await open(path.join(held, "assembled"), "w", 0o600);
    const write = handle.write.bind(handle);
    const shortWrite = (piece: Buffer) => write(piece.length === 10 ? piece.subarray(0, -1) : piece);
    vi.mocked(open).mockResolvedValueOnce(Object.assign(handle, { write: shortWrite, writeFile: shortWrite }));
    await expect(send(parts, 1)).rejects.toMatchObject({ status: 400 });
    expect(await listUploads("session")).toEqual([]);
    expect((await readFile(path.join(held, "0"))).equals(parts[0])).toBe(true);
    expect((await readFile(path.join(held, "1"))).equals(parts[1])).toBe(true);
    const done = await send(parts, 1) as { path: string };
    expect((await readFile(done.path)).equals(Buffer.concat(parts))).toBe(true);
  });

  it("takes a part again without counting it twice", async () => {
    const parts = video(PART_BYTES + 10);
    expect(await send(parts, 0)).toEqual({ ok: true, received: 1 });
    expect(await send(parts, 0)).toEqual({ ok: true, received: 1 });
    if (process.platform !== "win32") expect((await stat(path.join(home, "uploads", "session", ".parts", upload))).mode & 0o777).toBe(0o700);
    const done = await send(parts, 1) as { path: string };
    expect((await readFile(done.path)).equals(Buffer.concat(parts))).toBe(true);
  });

  it("discards a failed assembly so the same parts can be retried near the storage cap", async () => {
    const parts = video(PART_BYTES + 10);
    await send(parts, 0);
    const folder = path.join(home, "uploads", "session");
    const held = path.join(folder, ".parts", upload);
    const filler = await open(path.join(folder, "filler"), "w");
    try { await filler.truncate(UPLOAD_STORAGE_CAP - PART_BYTES - 1024); }
    finally { await filler.close(); }
    const handle = await open(path.join(held, "assembled"), "w", 0o600);
    const write = handle.writeFile.bind(handle);
    vi.mocked(open).mockResolvedValueOnce(Object.assign(handle, {
      writeFile: async (piece: Buffer) => {
        await write(piece.subarray(0, 4096));
        throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
      },
    }));
    await expect(send(parts, 1)).rejects.toMatchObject({ code: "ENOSPC" });
    expect((await readdir(held)).sort()).toEqual(["0", "1", "meta.json"]);
    const done = await send(parts, 1) as { path: string };
    expect((await readFile(done.path)).equals(Buffer.concat(parts))).toBe(true);
  });

  it("assembles once when the last parts arrive together", async () => {
    const parts = video(3 * PART_BYTES);
    await send(parts, 0);
    const [a, b] = await Promise.all([send(parts, 1), send(parts, 2)]);
    expect([a, b]).toContainEqual({ ok: true, received: 2 });
    const done = [a, b].find(r => "path" in r) as { path: string };
    expect((await readFile(done.path)).equals(Buffer.concat(parts))).toBe(true);
  });

  it("refuses parts that do not fit the video they claim to be", async () => {
    const parts = video(PART_BYTES + 100);
    expect(await status(send(parts, 0, { bytes: parts[0].subarray(1) }))).toBe(400);
    expect(await status(send(parts, 1, { bytes: Buffer.alloc(99) }))).toBe(400);
    expect(await status(send(parts, 0, { count: 3 }))).toBe(400);
    expect(await status(send(parts, 2))).toBe(400);
    expect(await status(send(parts, 0, { size: 314_572_801, count: 76 }))).toBe(400);
    expect(await status(send(parts, 0, { name: "notes.txt" }))).toBe(400);
    expect(await status(send(parts, 0, { name: "clip.png" }))).toBe(400);
    // Once started, the upload id is bound to its count, size and name.
    await send(parts, 0);
    expect(await status(send(parts, 0, { name: "other.mp4" }))).toBe(400);
    expect(await status(send([parts[0], Buffer.alloc(101)], 1))).toBe(400);
  });

  it("refuses a part when the uploads folder would pass its cap, counting held parts", async () => {
    const folder = path.join(home, "uploads", "files");
    await mkdir(folder, { recursive: true });
    const filler = await open(path.join(folder, "filler"), "w");
    await filler.truncate(UPLOAD_STORAGE_CAP - PART_BYTES - 1000);
    await filler.close();
    const parts = video(2 * PART_BYTES);
    expect(await send(parts, 0)).toEqual({ ok: true, received: 1 });
    // Sending the held part again does not count it twice.
    expect(await send(parts, 0)).toEqual({ ok: true, received: 1 });
    await expect(send(parts, 1)).rejects.toMatchObject({ status: 413, message: "Phren's upload storage is full. Remove older uploads on the computer." });
    await expect(saveUpload("session", "note.txt", Buffer.alloc(2000))).rejects.toMatchObject({ status: 413 });
  });

  it.each([false, true])("drops a part set untouched for a day (intervening upload: %s)", async intervening => {
    const parts = video(2 * PART_BYTES);
    await send(parts, 0);
    const held = path.join(home, "uploads", "session", ".parts", upload);
    const old = new Date(Date.now() - 25 * 3600_000);
    for (const entry of await readdir(held)) await utimes(path.join(held, entry), old, old);
    await utimes(held, old, old);
    if (intervening) {
      await saveUpload("session", "note.txt", Buffer.from("hi"));
      await expect(stat(held)).rejects.toMatchObject({ code: "ENOENT" });
    }
    // The phone starts over: the next part is the only one held.
    expect(await send(parts, 1)).toEqual({ ok: true, received: 1 });
    await expect(stat(path.join(held, "0"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
