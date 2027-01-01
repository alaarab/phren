import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { transformSync } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Plain browser ESM.
import { isMac, keyText } from "../ui/shell/key-text.js";

describe("keyText", () => {
  it("uses symbols on a Mac and Ctrl/Alt words elsewhere", () => {
    expect(keyText("cmd+k", true)).toBe("⌘K");
    expect(keyText("cmd+k", false)).toBe("Ctrl+K");
    expect(keyText("cmd+shift+\\", true)).toBe("⌘⇧\\");
    expect(keyText("cmd+shift+\\", false)).toBe("Ctrl+Shift+\\");
    expect(keyText("cmd+enter", true)).toBe("⌘Enter");
    expect(keyText("cmd+enter", false)).toBe("Ctrl+Enter");
    expect(keyText("alt", true)).toBe("⌥");
    expect(keyText("alt", false)).toBe("Alt");
    expect(keyText("shift+cmd+k", true)).toBe("⇧⌘K");
    expect(keyText("shift+cmd+k", false)).toBe("Shift+Ctrl+K");
  });

  it("detects a Mac from navigator or the platform class", () => {
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)", platform: "Win32" });
    expect(isMac()).toBe(true);
    vi.stubGlobal("navigator", { userAgent: "", platform: "MacIntel" });
    expect(isMac()).toBe(true);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0)", platform: "Win32" });
    expect(isMac()).toBe(false);
    expect(keyText("cmd+k")).toBe("Ctrl+K");

    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; Linux x86_64)", platform: "Linux x86_64" });
    vi.stubGlobal("document", { documentElement: { classList: { contains: (c: string) => c === "platform-darwin" } } });
    expect(isMac()).toBe(true);
    expect(keyText("cmd+k")).toBe("⌘K");

    vi.stubGlobal("navigator", undefined);
    vi.stubGlobal("document", undefined);
    expect(isMac()).toBe(false);
  });
});

const UI = join(__dirname, "..", "ui");

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "editor-host" || name === "node_modules") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files(path, out);
    else if (path.endsWith(".js")) out.push(path);
  }
  return out;
}

/** The file without its comments; strings and templates stay as they are. */
const code = (src: string) => transformSync(src, { loader: "js", charset: "utf8", minifyWhitespace: true, legalComments: "none" }).code;

// These hold Mac symbols on purpose: the key text helpers, the icon in the
// palette, and the code that already picks names by platform.
const ALLOWED = new Set([
  "shell/key-text.js",
  "keys.js",
  "shell/sections.js",
  "shell/summon.js",
  "shell/palette.js",
  "chat/find-command.js",
]);
const MAC_KEY = /.{0,50}(?:[\u2318\u21e7\u2325]|\\u(?:2318|21[eE]7|2325)).{0,30}/g;

afterEach(() => vi.unstubAllGlobals());

describe("Mac key symbols in the desktop UI", () => {
  it("appear only where the platform-aware files and keyText live", () => {
    const bad: string[] = [];
    for (const file of files(UI)) {
      const rel = file.slice(UI.length + 1).replaceAll("\\", "/");
      if (ALLOWED.has(rel)) continue;
      for (const [text] of code(readFileSync(file, "utf8")).matchAll(MAC_KEY)) bad.push(`${rel}: ${text}`);
    }
    expect(bad).toEqual([]);
  });
});
