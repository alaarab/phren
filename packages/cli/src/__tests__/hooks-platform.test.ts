import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import {
  buildLifecycleCommands,
  configureAllHooks,
  readCustomHooks,
  runCustomHooks,
  isEphemeralNpxPath,
  type CustomHookEvent,
} from "../hooks.js";
import { makeTempDir } from "../test-helpers.js";
import * as fs from "fs";
import * as path from "path";

const sharing = vi.hoisted(() => ({ file: "" }));
vi.mock("fs", async (load) => {
  const actual = await load<typeof import("fs")>();
  return { ...actual, readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
    if (args[0] === sharing.file) throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
    return actual.readFileSync(...args);
  } };
});

describe("hooks platform compatibility", () => {
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  const origPath = process.env.PATH;
  let tmpRoot: string;
  let tmpCleanup: () => void;
  let phrenPath: string;
  let homeDir: string;

  beforeEach(() => {
    ({ path: tmpRoot, cleanup: tmpCleanup } = makeTempDir("phren-hooks-plat-"));
    homeDir = path.join(tmpRoot, "home");
    phrenPath = path.join(tmpRoot, "phren");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(phrenPath, { recursive: true });
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
  });

  afterEach(() => {
    process.env.HOME = origHome;
    process.env.USERPROFILE = origUserProfile;
    process.env.PATH = origPath;
    tmpCleanup();
  });

  function writeInstallPrefs(content: string): void {
    const runtimeDir = path.join(phrenPath, ".runtime");
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.writeFileSync(path.join(runtimeDir, "install-preferences.json"), content);
  }

  function setupFakeBinaries(tools: string[] = ["copilot", "cursor", "codex"]) {
    const fakeBin = path.join(tmpRoot, "bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    for (const tool of tools) {
      if (process.platform === "win32") {
        fs.writeFileSync(path.join(fakeBin, `${tool}.cmd`), `@echo off\r\nexit /b 0\r\n`);
      } else {
        const file = path.join(fakeBin, tool);
        fs.writeFileSync(file, "#!/bin/sh\nexit 0\n");
        fs.chmodSync(file, 0o755);
      }
    }
    process.env.PATH = `${fakeBin}${path.delimiter}${origPath || ""}`;
  }

  describe("buildLifecycleCommands platform behavior", () => {
    // On Windows, paths in commands get double-backslash escaped inside set "VAR=..."
    const isWin = process.platform === "win32";
    function cmdContainsPath(cmd: string, p: string): boolean {
      if (cmd.includes(p)) return true;
      // On Windows, backslashes are doubled in the set command
      if (isWin && cmd.includes(p.replace(/\\/g, "\\\\"))) return true;
      return false;
    }

    it("generates hookTool command alongside other lifecycle commands", () => {
      const cmds = buildLifecycleCommands(phrenPath);
      expect(cmds).toHaveProperty("hookTool");
      expect(cmds.hookTool).toContain("hook-tool");
      expect(cmdContainsPath(cmds.hookTool, phrenPath)).toBe(true);
    });

    it("handles paths with backslashes", () => {
      const cmds = buildLifecycleCommands("/tmp/path\\with\\backslashes");
      expect(cmdContainsPath(cmds.sessionStart, "/tmp/path\\with\\backslashes")).toBe(true);
    });
  });

  describe("isEphemeralNpxPath", () => {
    it("flags posix npx cache paths", () => {
      expect(isEphemeralNpxPath("/home/u/.npm/_npx/bdb5dcd91e5f08ef/node_modules/@phren/cli/dist/index.js")).toBe(true);
    });
    it("flags windows npx cache paths", () => {
      expect(isEphemeralNpxPath("C:\\Users\\u\\AppData\\npm-cache\\_npx\\ab12\\node_modules\\@phren\\cli\\dist\\index.js")).toBe(true);
    });
    it("does not flag stable install paths", () => {
      expect(isEphemeralNpxPath("/home/u/.local/bin/phren")).toBe(false);
      expect(isEphemeralNpxPath("/usr/lib/node_modules/@phren/cli/dist/index.js")).toBe(false);
      // A directory literally named "_npxthings" must not false-positive.
      expect(isEphemeralNpxPath("/home/u/_npxthings/index.js")).toBe(false);
    });
  });

  describe("configureAllHooks tool selection", () => {
    it.each(["cursor", "codex"])("preserves unrelated %s hooks and refuses unreadable or invalid files", tool => {
      const file = tool === "cursor" ? path.join(homeDir, ".cursor", "hooks.json") : path.join(phrenPath, "codex.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const configure = () => configureAllHooks(phrenPath, { tools: new Set([tool]), installWrappers: false });
      const user = { type: "command", command: "sample" };
      const original = { custom: true, hooks: { Other: [user], Stop: [user] } };
      fs.writeFileSync(file, "\uFEFF" + JSON.stringify(original));
      expect(configure()).toHaveLength(1);
      expect(configure()).toHaveLength(1);
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(parsed).toMatchObject({ custom: true, hooks: { Other: [user] } });
      expect(parsed.hooks.Stop).toContainEqual(user);
      expect(parsed.hooks.Stop).toHaveLength(tool === "codex" ? 2 : 1);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        for (const [bytes, busy] of [["{bad json", false], ["[]", false], [JSON.stringify(original), true]] as const) {
          fs.writeFileSync(file, bytes);
          if (busy) sharing.file = file;
          try { expect(configure()).toEqual([]); } finally { sharing.file = ""; }
          expect(fs.readFileSync(file)).toEqual(Buffer.from(bytes));
        }
        expect(warn).toHaveBeenCalledTimes(3);
      } finally { warn.mockRestore(); }
    });

    it("returns empty array when no tools are detected and none specified", () => {
      process.env.PATH = "";
      const configured = configureAllHooks(phrenPath);
      expect(configured).toEqual([]);
    });
  });

  describe("custom hooks edge cases", () => {
    it("readCustomHooks handles malformed JSON gracefully", () => {
      writeInstallPrefs("{ invalid json }}}");
      expect(readCustomHooks(phrenPath)).toEqual([]);
    });

    it("readCustomHooks filters hooks with whitespace-only commands", () => {
      writeInstallPrefs(
        JSON.stringify({
          customHooks: [
            { event: "pre-save", command: "   " },
            { event: "post-save", command: "echo ok" },
          ],
        })
      );
      const hooks = readCustomHooks(phrenPath);
      expect(hooks).toHaveLength(1);
      expect(hooks[0].event).toBe("post-save");
    });

    it("readCustomHooks handles all valid event types", () => {
      const validEvents: CustomHookEvent[] = [
        "pre-save", "post-save", "post-search",
        "pre-finding", "post-finding",
        "pre-index", "post-index",
      ];
      writeInstallPrefs(
        JSON.stringify({
          customHooks: validEvents.map((event) => ({ event, command: "echo test" })),
        })
      );
      const hooks = readCustomHooks(phrenPath);
      expect(hooks).toHaveLength(validEvents.length);
    });

    it("runCustomHooks sets PHREN_PATH and PHREN_HOOK_EVENT env vars", () => {
      if (process.platform === "win32") return; // echo $VAR is POSIX sh syntax; cmd.exe treats $VAR as literal
      const envFile = path.join(phrenPath, "env-vars.txt");
      const helperScript = path.join(phrenPath, "env-helper.sh");
      fs.writeFileSync(helperScript, `#!/bin/sh\necho "$PHREN_PATH|$PHREN_HOOK_EVENT" > "${envFile}"\n`);
      fs.chmodSync(helperScript, 0o755);
      writeInstallPrefs(
        JSON.stringify({
          customHooks: [
            { event: "pre-index", command: helperScript },
          ],
        })
      );
      runCustomHooks(phrenPath, "pre-index");
      const content = fs.readFileSync(envFile, "utf8").trim();
      expect(content).toContain(phrenPath);
      expect(content).toContain("pre-index");
    });

    it("runCustomHooks respects custom timeout", () => {
      if (process.platform === "win32") return; // sleep is POSIX
      writeInstallPrefs(
        JSON.stringify({
          customHooks: [
            // Very short timeout should cause a timeout error
            { event: "pre-save", command: "sleep 10", timeout: 100 },
          ],
        })
      );
      const result = runCustomHooks(phrenPath, "pre-save");
      expect(result.ran).toBe(1);
      // errors[0] is a HookError object with {code, message} properties
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toHaveProperty("code");
      expect(result.errors[0]).toHaveProperty("message");
      expect(result.errors[0].message).toContain("pre-save");
    });

    it("runCustomHooks runs multiple matching hooks in sequence", () => {
      if (process.platform === "win32") return; // shell >> append redirect unreliable in cmd.exe via Node stdio:ignore
      const outputFile = path.join(phrenPath, "multi-hook.txt");
      const helperScript1 = path.join(phrenPath, "hook1.sh");
      const helperScript2 = path.join(phrenPath, "hook2.sh");
      fs.writeFileSync(helperScript1, `#!/bin/sh\necho "first" >> "${outputFile}"\n`);
      fs.writeFileSync(helperScript2, `#!/bin/sh\necho "second" >> "${outputFile}"\n`);
      fs.chmodSync(helperScript1, 0o755);
      fs.chmodSync(helperScript2, 0o755);
      writeInstallPrefs(
        JSON.stringify({
          customHooks: [
            { event: "post-finding", command: helperScript1 },
            { event: "post-finding", command: helperScript2 },
            { event: "pre-save", command: "echo not-this" },
          ],
        })
      );
      const result = runCustomHooks(phrenPath, "post-finding");
      expect(result.ran).toBe(2);
      expect(result.errors).toHaveLength(0);
      const content = fs.readFileSync(outputFile, "utf8");
      expect(content).toContain("first");
      expect(content).toContain("second");
    });
  });

  describe("hook preferences and tool-level control", () => {
    const wrapperExt = process.platform === "win32" ? ".cmd" : "";

    it("missing install-preferences.json defaults to hooks enabled", () => {
      setupFakeBinaries(["codex"]);
      configureAllHooks(phrenPath, { tools: new Set(["codex"]) });
      // Wrapper should be installed because default is enabled
      const wrapper = path.join(homeDir, ".local", "bin", `codex${wrapperExt}`);
      expect(fs.existsSync(wrapper)).toBe(true);
    });

    it("handles non-object hookTools gracefully", () => {
      setupFakeBinaries(["codex"]);
      writeInstallPrefs(JSON.stringify({ hooksEnabled: true, hookTools: "not-an-object" }));
      // Should not throw, just default to enabled
      configureAllHooks(phrenPath, { tools: new Set(["codex"]) });
      expect(fs.existsSync(path.join(homeDir, ".local", "bin", `codex${wrapperExt}`))).toBe(true);
    });
  });

  describe("wrapper script structure", () => {
    const wrapperExt = process.platform === "win32" ? ".cmd" : "";

    it("returns from a batch provider, runs both hooks once and passes on exit 7", () => {
      const bin = path.join(tmpRoot, "sample bin");
      fs.mkdirSync(bin);
      const platform = process.platform;
      const real = path.join(bin, "codex.cmd");
      fs.writeFileSync(real, '@echo off\r\necho agent %~1>>"%LOG%"\r\nexit /b 7\r\n');
      for (const tool of ["node", "npx"]) {
        fs.writeFileSync(path.join(bin, tool + ".cmd"), '@echo off\r\necho %*>>"%LOG%"\r\n');
      }
      if (platform !== "win32") {
        fs.writeFileSync(path.join(bin, "where.exe"), `#!/bin/sh\necho "${real}"\n`, { mode: 0o755 });
      }
      process.env.PATH = [bin, ...(platform === "win32" ? [path.join(process.env.SystemRoot!, "System32"), path.join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0")] : [])].join(path.delimiter);
      Object.defineProperty(process, "platform", { value: "win32" });
      try { configureAllHooks(phrenPath, { tools: new Set(["codex"]), installWrappers: true }); }
      finally { Object.defineProperty(process, "platform", { value: platform }); }
      const wrapper = path.join(homeDir, ".local/bin/codex.cmd");
      expect(fs.readFileSync(wrapper, "utf8")).toContain('cmd.exe /d /v:off /s /c ""%REAL_BIN%" %*"');
      if (platform === "win32") {
        const log = path.join(tmpRoot, "calls");
        const run = spawnSync("cmd.exe", ["/d", "/s", "/c", `""${wrapper}" "two words""`], {
          windowsVerbatimArguments: true, timeout: 30_000, env: { ...process.env, LOG: log, PHREN_HOOK_TIMEOUT_S: "10" },
        });
        expect(run.error).toBeUndefined();
        expect(run.status).toBe(7);
        expect(fs.readFileSync(log, "utf8").trim().split(/\r?\n/)).toEqual([
          expect.stringContaining("hook-session-start"), "agent two words", expect.stringContaining("hook-stop"),
        ]);
      }
    }, 35_000);

    it("wrapper carries a run_with_timeout mechanism on every platform", () => {
      setupFakeBinaries(["codex"]);
      configureAllHooks(phrenPath, { tools: new Set(["codex"]) });
      const wrapper = path.join(homeDir, ".local", "bin", `codex${wrapperExt}`);
      expect(fs.existsSync(wrapper)).toBe(true);
      const content = fs.readFileSync(wrapper, "utf8");
      // POSIX wrapper: shell function. Windows wrapper: :run_with_timeout label.
      expect(content).toContain("run_with_timeout");
      expect(content).toContain("PHREN_HOOK_TIMEOUT_S");
    });

    it("wrapper passes through help/version/completion flags", () => {
      setupFakeBinaries(["codex"]);
      configureAllHooks(phrenPath, { tools: new Set(["codex"]) });
      const wrapper = path.join(homeDir, ".local", "bin", `codex${wrapperExt}`);
      expect(fs.existsSync(wrapper)).toBe(true);
      const content = fs.readFileSync(wrapper, "utf8");
      expect(content).toContain("--help");
      expect(content).toContain("--version");
      expect(content).toContain("completion");
    });

    it.skipIf(process.platform === "win32")("wrapper uses set -u for undefined variable safety", () => {
      setupFakeBinaries(["codex"]);
      configureAllHooks(phrenPath, { tools: new Set(["codex"]) });
      const wrapper = path.join(homeDir, ".local", "bin", `codex${wrapperExt}`);
      expect(fs.existsSync(wrapper)).toBe(true);
      const content = fs.readFileSync(wrapper, "utf8");
      expect(content).toContain("set -u");
    });
  });

  describe("forcePosix output (Copilot's bash: key) works on Windows", () => {
    it("forcePosix=true yields POSIX-style env prefixing even on Windows", () => {
      const cmds = buildLifecycleCommands(phrenPath, { forcePosix: true });
      // Should use POSIX `VAR=value command` prefix, not cmd `set "VAR=..." && ...`.
      expect(cmds.sessionStart.startsWith("set \"")).toBe(false);
      expect(cmds.sessionStart).toMatch(/^PHREN_PATH=/);
      expect(cmds.userPromptSubmit).toMatch(/^PHREN_PATH=/);
      expect(cmds.stop).toMatch(/^PHREN_PATH=/);
    });

    it.skipIf(process.platform !== "win32")("Copilot hook config ships bash-compatible commands on Windows", () => {
      setupFakeBinaries(["copilot"]);
      configureAllHooks(phrenPath, { tools: new Set(["copilot"]) });
      const copilotFile = path.join(homeDir, ".github", "hooks", "phren.json");
      expect(fs.existsSync(copilotFile)).toBe(true);
      const cfg = JSON.parse(fs.readFileSync(copilotFile, "utf8"));
      const bash = cfg.hooks.sessionStart[0].bash as string;
      // cmd's `set "VAR=..." && ...` would not parse in Git Bash — reject it.
      expect(bash.startsWith("set \"")).toBe(false);
      // Should look like: PHREN_HOOK_TOOL='copilot' PHREN_PATH='...' ... hook-session-start
      expect(bash).toMatch(/PHREN_HOOK_TOOL=/);
      expect(bash).toContain("hook-session-start");
    });
  });
});
