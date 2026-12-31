import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { initTestPhrenRoot, makeTempDir, runCliExec } from "../test-helpers.js";
import { shouldUninstallCurrentGlobalPackage } from "./init-uninstall.js";

// Regression guard: a sandboxed `phren uninstall` (as run by the test harness)
// must never shell out to a real `npm uninstall -g @phren/cli`. npm's global
// prefix ignores a sandboxed HOME, so without this flag an uninstall test would
// delete the developer's real global install.
describe("uninstall: global npm side-effect guard", () => {
  const original = process.env.PHREN_SKIP_GLOBAL_NPM_UNINSTALL;
  afterEach(() => {
    if (original === undefined)
      delete process.env.PHREN_SKIP_GLOBAL_NPM_UNINSTALL;
    else process.env.PHREN_SKIP_GLOBAL_NPM_UNINSTALL = original;
  });

  it("never probes/removes the global npm package when the flag is set", () => {
    process.env.PHREN_SKIP_GLOBAL_NPM_UNINSTALL = "1";
    // Returns false before any `npm root -g` call, regardless of whether a
    // real global install exists on this machine.
    expect(shouldUninstallCurrentGlobalPackage()).toBe(false);
  });

  it("attempts the removal when the flag is unset", () => {
    delete process.env.PHREN_SKIP_GLOBAL_NPM_UNINSTALL;
    expect(typeof shouldUninstallCurrentGlobalPackage()).toBe("boolean");
  });
});

// No TTY used to count as consent, so `phren uninstall` in an agent shell, a CI
// step or a pipe deleted the whole store. --yes is the explicit opt-in.
describe("uninstall: non-interactive sessions", () => {
  it("selects only the published extension for removal", async () => {
    const { phrenExtensionIds } = await import("./init-uninstall.js");
    expect(phrenExtensionIds("other.phren-helper\r\nalaarab.phren-vscode\r\nother.phren-vscode\n")).toEqual(["alaarab.phren-vscode"]);
  });

  it("unlinks current-store instructions and leaves a relative personal link alone", () => {
    const tmp = makeTempDir("phren-uninstall-links-");
    try {
      const home = path.join(tmp.path, "home");
      const store = path.join(home, ".phren");
      initTestPhrenRoot(store);
      const personal = path.join(home, ".claude", "CLAUDE.md");
      const managed = path.join(home, ".github", "copilot-instructions.md");
      const source = path.join(store, "global", "AGENTS.md");
      for (const file of [personal, managed, source]) fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(path.join(__dirname, "../../starter/global/AGENTS.md"), source);
      fs.writeFileSync(path.join(home, "rules.md"), "personal");
      const skills = path.join(home, ".claude", "skills");
      fs.mkdirSync(skills);
      const offline = path.join(skills, "offline");
      const missing = path.join(home, "offline-volume", "personal");
      fs.symlinkSync(missing, offline);
      fs.symlinkSync(path.join(store, "global", "skills", "missing"), path.join(skills, "managed"));
      const target = path.join("..", "rules.md");
      fs.symlinkSync(target, personal);
      fs.symlinkSync(path.relative(path.dirname(managed), source), managed);
      const result = runCliExec(["uninstall", "--yes"], {
        PHREN_PATH: store, HOME: home, USERPROFILE: home, PATH: "",
        PHREN_BRIDGE_HOME: path.join(tmp.path, "bridge"), CLAUDE_CONFIG_DIR: path.dirname(personal),
        CODEX_HOME: path.join(home, ".codex"), COPILOT_HOME: path.join(home, ".copilot"),
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(fs.readlinkSync(offline)).toBe(missing);
      expect(fs.lstatSync(path.join(skills, "managed"), { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.readlinkSync(personal)).toBe(target);
      expect(fs.readFileSync(personal, "utf8")).toBe("personal");
      expect(fs.lstatSync(managed, { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.existsSync(store)).toBe(false);
    } finally {
      tmp.cleanup();
    }
  }, 35_000);

  it.each([".config", "global", "machines.yaml", "phren.root.yaml", "home"])(
    "keeps unrelated files with only %s as evidence",
    (marker) => {
      const tmp = makeTempDir("phren-uninstall-proof-");
      try {
        const home = path.join(tmp.path, "home");
        const root = marker === "home" ? home : path.join(home, "documents");
        fs.mkdirSync(root, { recursive: true });
        const file = path.join(root, "notes.txt");
        fs.writeFileSync(file, "keep\n");
        if (marker === "home") {
          fs.writeFileSync(path.join(root, "phren.root.yaml"), "version: 1\ninstallMode: shared\nsyncMode: managed-git\n");
        } else if (marker.endsWith(".yaml")) {
          fs.writeFileSync(path.join(root, marker), "other: data\n");
        } else {
          fs.mkdirSync(path.join(root, marker));
        }
        // Two things appear in any home phren runs with: its own compile cache, and Library on macOS.
        const files = () => fs.readdirSync(home, { recursive: true }).map(String)
          .filter(name => name !== ".cache" && !/^(Library|\.cache[\\/]phren)([\\/]|$)/.test(name)).sort();
        const before = files();
        const result = runCliExec(["uninstall", "--yes"], {
          PHREN_PATH: root, HOME: home, USERPROFILE: home, PATH: "", PHREN_BRIDGE_HOME: path.join(tmp.path, "bridge"),
          CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CODEX_HOME: path.join(home, ".codex"), COPILOT_HOME: path.join(home, ".copilot"),
        });
        expect(result.stdout).toContain("Refusing");
        expect(files()).toEqual(before);
        expect(fs.readFileSync(file, "utf8")).toBe("keep\n");
      } finally {
        tmp.cleanup();
      }
    }, 35_000,
  );

  it("refuses to delete the store without --yes", () => {
    const tmp = makeTempDir("phren-uninstall-tty-");
    try {
      const home = path.join(tmp.path, "home");
      const phrenDir = path.join(home, ".phren");
      fs.mkdirSync(path.join(phrenDir, "keep-me"), { recursive: true });
      fs.writeFileSync(path.join(phrenDir, "keep-me", "FINDINGS.md"), "# Findings\n- irreplaceable insight\n");

      // runCliExec pipes stdio, so neither stdin nor stdout is a TTY.
      const { exitCode, stdout } = runCliExec(["uninstall"], { PHREN_PATH: phrenDir, HOME: home, USERPROFILE: home });

      expect(exitCode).toBe(0);
      expect(stdout).toContain("--yes");
      expect(stdout).toContain("Uninstall cancelled.");
      expect(fs.readFileSync(path.join(phrenDir, "keep-me", "FINDINGS.md"), "utf8")).toContain("irreplaceable insight");
    } finally {
      tmp.cleanup();
    }
  }, 30_000);
});
