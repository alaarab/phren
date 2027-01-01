import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error -- plain JavaScript of the Electron shell
import { createPageState } from "../electron/page-state.js";

const usual = "http://localhost:50001", other = "http://localhost:50002";
let dir: string, file: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "phren-page-state-")); file = path.join(dir, "page-state.json"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The app started anew. */
const start = () => createPageState(file);

describe("the page's settings and drafts at another port", () => {
  it("come along to another port, and back with what changed there", async () => {
    let state = start();
    expect(state.entriesFor(usual)).toBeNull();
    state.save(usual, { draft: "Fix the par" }, { usual: true });
    state.save(usual, { draft: "Fix the parser", theme: "dark" }, { usual: true });
    await state.idle();
    state = start();
    expect(state.entriesFor(usual)).toBeNull();
    expect(state.entriesFor(other)).toEqual({ draft: "Fix the parser", theme: "dark" });
    state.save(other, { theme: "light" }, { usual: false });
    expect(state.entriesFor(other)).toBeNull();
    state.flush();
    await state.idle();
    expect(start().entriesFor(usual)).toEqual({ theme: "light" });
  });

  it("keep the newest entries when the app ends during a write", async () => {
    const state = start();
    state.save(usual, { draft: "one" }, { usual: true });
    state.save(usual, { draft: "two" }, { usual: true });
    state.flush();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(start().entriesFor(other)).toEqual({ draft: "two" });
  });

  it("are settled only once a write that a flush overtook has ended", async () => {
    const state = start();
    state.save(usual, { draft: "x".repeat(8 * 1024 * 1024) }, { usual: true });
    state.flush();
    await state.idle();
    const size = statSync(`${file}.tmp`).size;
    expect(size).toBe(statSync(file).size);
  });

  it("never start the copy from an empty page at another port", () => {
    expect(start().save(other, {}, { usual: false })).toBe(false);
    writeFileSync(file, "{damaged");
    expect(start().save(other, {}, { usual: false })).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("{damaged");
  });

  it("leave a copy alone that cannot be read just now", async () => {
    mkdirSync(file); // reading a folder fails, but not because the copy is missing
    const state = start();
    expect(state.save(usual, { draft: "old" }, { usual: true })).toBe(false);
    rmdirSync(file);
    writeFileSync(file, JSON.stringify({ origin: other, entries: { draft: "new" } }));
    expect(state.entriesFor(usual)).toEqual({ draft: "new" });
  });

  it.skipIf(process.platform === "win32")("are readable by their owner only", async () => {
    const state = start();
    state.save(usual, { draft: "private" }, { usual: true });
    await state.idle();
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

it("chooses the first window background from the new computer appearance and installed themes", async () => {
  const state = start();
  const entries = {
    "phren.desktop.theme": "daylight",
    "phren.desktop.theme.follow": "on",
    "phren.desktop.theme.dark": "slate",
  };
  state.save(usual, entries, { usual: true });
  await state.idle();
  expect(start().initialBackground(true)).toBe("#292D3C");
  expect(start().initialBackground(false)).toBe("#FBFAFD");
  state.save(usual, { ...entries, "phren.desktop.theme": "removed", "phren.desktop.theme.follow": "off" }, { usual: true });
  await state.idle();
  expect(start().initialBackground(false)).toBe("#1E1E1E");
});
