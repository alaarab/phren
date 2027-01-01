import { runInNewContext } from "node:vm";
import { writeFile } from "node:fs/promises";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

vi.mock("node:fs/promises", { spy: true });

it("keeps a newer fallback draft after a failed backup and retries on flush", async () => {
  const state = start();
  state.save(usual, { draft: "old" }, { usual: true });
  await state.idle();
  const localStorage = { draft: "new", "phren.page-revision": "2" };
  vi.mocked(writeFile).mockRejectedValueOnce(Object.assign(new Error("full"), { code: "ENOSPC" }));
  state.save(other, localStorage, { usual: false });
  await state.idle();
  const noop = () => {};
  runInNewContext(readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8"), {
    require: () => ({ ipcRenderer: { sendSync: () => start().entriesFor(other), send: noop }, contextBridge: { exposeInMainWorld: noop } }),
    localStorage: Object.defineProperties(localStorage, {
      getItem: { value: (key: keyof typeof localStorage) => localStorage[key] },
      setItem: { value: (key: keyof typeof localStorage, value: string) => { localStorage[key] = value; } },
      clear: { value: () => { localStorage.draft = ""; } },
    }),
    process: { platform: "linux", argv: [] }, sessionStorage: { getItem: noop, setItem: noop }, window: { addEventListener: noop },
    document: { addEventListener: noop }, setInterval: noop,
  });
  expect(localStorage.draft).toBe("new");
  state.flush();
  expect(start().entriesFor(usual)?.draft).toBe("new");
});

it.each([
  { changed: false, draft: "new" },
  { changed: true, draft: "new" },
  { changed: true, draft: undefined },
])("keeps an unbacked fallback edit (notifications changed: $changed, draft: $draft)", async ({ changed, draft }) => {
  const state = start();
  const old: Record<string, string> = { draft: "old", "phren.page-revision": "1" };
  state.save(usual, old, { usual: true });
  await state.idle();
  const newer: Record<string, string> = { "phren.page-revision": "2" };
  if (draft !== undefined) newer.draft = draft;
  vi.mocked(writeFile).mockRejectedValueOnce(new Error("full"));
  state.save(other, newer, { usual: false });
  await state.idle();
  mkdirSync(file + ".last.tmp");
  state.flush();
  rmdirSync(file + ".last.tmp");
  for (const [origin, storage] of [[usual, old], [other, newer]] as const) {
    const shell = start();
    const noop = () => {};
    const send = (channel: string, entries: typeof old) => channel === "phren:page-state"
      ? shell.entriesFor(origin) : shell.save(origin, entries, { usual: origin === usual });
    let close = noop;
    runInNewContext(readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8"), {
      require: () => ({ ipcRenderer: { sendSync: send, send }, contextBridge: { exposeInMainWorld: noop } }),
      localStorage: Object.defineProperties(storage, {
        getItem: { value: (key: keyof typeof old) => storage[key] },
        setItem: { value: (key: keyof typeof old, value: string) => { storage[key] = value; } },
        removeItem: { value: (key: string) => { delete storage[key]; } },
        clear: { value: () => { for (const key of Object.keys(storage)) delete storage[key]; } },
      }),
      process: { platform: "linux", argv: [] }, sessionStorage: { getItem: noop, setItem: noop },
      window: { addEventListener: (event: string, fn: () => void) => { if (event === "pagehide") close = fn; } },
      document: { addEventListener: noop }, setInterval: noop,
    });
    if (changed && origin === usual) Object.assign(storage, { notifications: "on" });
    close();
    await shell.idle();
  }
  expect(newer.draft).toBe(draft);
  if (changed) expect(newer).toHaveProperty("notifications", "on");
});
