import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readLastLines } from "./tail-lines.js";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "tail-lines-")); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
const write = (text: string) => { const file = path.join(dir, "log"); fs.writeFileSync(file, text); return file; };
const whole = (file: string, count: number) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-count);

it.each([
  ["empty", ""], ["one line without a newline", "a"], ["blank lines", "\n\na\n\n\nb\n\n"],
  ["fewer lines than asked", "a\nb\n"],
  ["multi-byte text across chunks", Array.from({ length: 9000 }, (_, i) => `${i} é漢🙂`.repeat(1 + i % 40)).join("\n")],
  ["blank runs across chunks", Array.from({ length: 3000 }, (_, i) => "x".repeat(i % 300) + "\n".repeat(i % 7)).join("\n")],
  ["a line longer than a chunk", `head\n${"y".repeat(700_000)}\ntail\n`],
])("matches reading the whole file: %s", (_name, text) => {
  const file = write(text);
  for (const count of [1, 2, 500]) expect(readLastLines(file, count)).toEqual(whole(file, count));
});

it("reads only the end of a long transcript", () => {
  const file = write(`${"z".repeat(1000)}\n`.repeat(20_000));
  const read = vi.spyOn(Buffer, "alloc");
  expect(readLastLines(file, 500)).toHaveLength(500);
  expect(read.mock.calls.reduce((sum, [size]) => sum + size, 0)).toBeLessThan(1_000_000);
});
