import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error -- plain JavaScript of the Electron shell
import { pageStateFor, savePageState } from "../electron/page-state.js";

const usual = "http://localhost:50001", other = "http://localhost:50002";
let dir: string, file: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "phren-page-state-")); file = path.join(dir, "page-state.json"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the page's settings and drafts at another port", () => {
  it("come along to another port, and back with what changed there", () => {
    expect(pageStateFor(file, usual)).toBeNull();
    savePageState(file, usual, { draft: "Fix the parser", theme: "dark" }, { usual: true });
    expect(pageStateFor(file, usual)).toBeNull();
    expect(pageStateFor(file, other)).toEqual({ draft: "Fix the parser", theme: "dark" });
    savePageState(file, other, { theme: "light" }, { usual: false });
    expect(pageStateFor(file, other)).toBeNull();
    expect(pageStateFor(file, usual)).toEqual({ theme: "light" });
  });

  it("never starts the copy from an empty page at another port", () => {
    expect(savePageState(file, other, {}, { usual: false })).toBe(false);
    expect(pageStateFor(file, usual)).toBeNull();
    writeFileSync(file, "{damaged");
    expect(savePageState(file, other, {}, { usual: false })).toBe(false);
    expect(pageStateFor(file, usual)).toBeNull();
  });

  it.skipIf(process.platform === "win32")("is readable by its owner only", () => {
    savePageState(file, usual, { draft: "private" }, { usual: true });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
