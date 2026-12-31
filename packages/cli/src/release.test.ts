import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { makeTempDir } from "./test-helpers.js";
import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";
import { fileURLToPath } from "url";
import { configureAllHooks } from "./hooks.js";
import { configureClaude } from "./init/init.js";
import { writeSkillMd } from "./link/skills.js";

function npmExec(): string {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function publishInProgress(): boolean {
  return process.env.npm_command === "publish" || process.env.npm_lifecycle_event === "prepublishOnly";
}

describe("1.10.x release hardening gates", () => {
  let tmpRoot: string;
  let tmpCleanup: () => void;
  let homeDir: string;
  let phrenPath: string;
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  const origPath = process.env.PATH;

  beforeEach(() => {
    ({ path: tmpRoot, cleanup: tmpCleanup } = makeTempDir("phren-release-gates-"));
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

  it("keeps package and MCP server versions consistent", () => {
    const srcDir = path.dirname(fileURLToPath(import.meta.url));
    const indexTs = fs.readFileSync(path.join(srcDir, "index.ts"), "utf8");
    const metadataTs = fs.readFileSync(path.join(srcDir, "package-metadata.ts"), "utf8");

    // Version is read from shared package metadata, which itself reads package.json.
    expect(indexTs).toContain("version: PACKAGE_VERSION");
    expect(indexTs).not.toMatch(/version:\s*"[\d.]+/);
    expect(metadataTs).toContain("package.json");
  });

  it.skipIf(publishInProgress())(
    "ships a dry-run npm pack with built entrypoints and without source ts files",
    () => {
      const cliRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
      const builtRegistry = path.join(cliRoot, "dist", "tool-registry.js");
      if (!fs.existsSync(builtRegistry)) {
        execFileSync(npmExec(), ["run", "build"], {
          cwd: cliRoot,
          encoding: "utf8",
          shell: process.platform === "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });
      }
      const raw = execFileSync(npmExec(), ["pack", "--json", "--dry-run"], {
        cwd: cliRoot,
        encoding: "utf8",
        shell: process.platform === "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      // A list up to npm 11, an object by package name from npm 12 on.
      const packed = Object.values(JSON.parse(raw) as Record<string, { files: Array<{ path: string }> }>);
      expect(packed).toHaveLength(1);
      const files = packed[0].files.map((file) => file.path);

      expect(files).toContain("package.json");
      expect(files).toContain("dist/index.js");
      expect(files).toContain("dist/tool-registry.js");
      expect(files).not.toContain("src/index.ts");
    },
    120_000,
  );

  it("lists forge issue tools in the generated skill and reports its catalog size", () => {
    writeSkillMd(phrenPath);
    const skill = fs.readFileSync(path.join(phrenPath, "phren.SKILL.md"), "utf8");
    const tools = Array.from(skill.matchAll(/^- `([^`]+)`: /gm), (match) => match[1]);
    expect(tools).toEqual(expect.arrayContaining([
      "list_issues", "get_issue", "create_issue", "update_issue", "claim_issue", "comment_issue", "close_issue",
    ]));
    expect(skill).toContain(`## MCP tools (${tools.length})`);
  });

  it("wires lifecycle hooks + wrappers for Copilot/Cursor/Codex", () => {
    const fakeBin = path.join(tmpRoot, "bin");
    fs.mkdirSync(fakeBin, { recursive: true });

    for (const tool of ["copilot", "cursor", "codex"]) {
      if (process.platform === "win32") {
        // where.exe only resolves files with a PATHEXT-registered suffix.
        fs.writeFileSync(path.join(fakeBin, `${tool}.cmd`), `@echo off\r\nexit /b 0\r\n`);
      } else {
        const file = path.join(fakeBin, tool);
        fs.writeFileSync(file, "#!/usr/bin/env bash\nexit 0\n");
        fs.chmodSync(file, 0o755);
      }
    }
    process.env.PATH = `${fakeBin}${path.delimiter}${origPath || ""}`;

    const configured = configureAllHooks(phrenPath, { tools: new Set(["copilot", "cursor", "codex"]) });
    expect(configured).toContain("Copilot CLI");
    expect(configured).toContain("Cursor");
    expect(configured).toContain("Codex");

    const copilotHooks = fs.readFileSync(path.join(homeDir, ".github", "hooks", "phren.json"), "utf8");
    expect(copilotHooks).toContain("hook-session-start");
    expect(copilotHooks).toContain("hook-prompt");
    expect(copilotHooks).toContain("hook-stop");

    const cursorHooks = fs.readFileSync(path.join(homeDir, ".cursor", "hooks.json"), "utf8");
    expect(cursorHooks).toContain("sessionStart");
    expect(cursorHooks).toContain("beforeSubmitPrompt");
    expect(cursorHooks).toContain("hook-stop");

    const codexHooks = fs.readFileSync(path.join(phrenPath, "codex.json"), "utf8");
    expect(codexHooks).toContain("SessionStart");
    expect(codexHooks).toContain("UserPromptSubmit");
    expect(codexHooks).toContain("Stop");

    const wrapperExt = process.platform === "win32" ? ".cmd" : "";
    for (const tool of ["copilot", "cursor", "codex"]) {
      const wrapper = path.join(homeDir, ".local", "bin", `${tool}${wrapperExt}`);
      expect(fs.existsSync(wrapper)).toBe(true);
      const wrapperBody = fs.readFileSync(wrapper, "utf8");
      expect(wrapperBody).toContain("hook-session-start");
      expect(wrapperBody).toContain("hook-stop");
    }
  });

  it("rewrites existing Claude phren hooks to the canonical lifecycle commands", () => {
    const claudeDir = path.join(homeDir, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, "settings.json");

    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          hooks: {
            UserPromptSubmit: [{ matcher: "", hooks: [{ type: "command", command: "npx phren hook-prompt" }] }],
            Stop: [{ matcher: "", hooks: [{ type: "command", command: "npx phren hook-stop" }] }],
            SessionStart: [{ matcher: "", hooks: [{ type: "command", command: "npx phren hook-session-start" }] }],
          },
        },
        null,
        2
      )
    );

    configureClaude(phrenPath, { mcpEnabled: true });
    const cfg = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    const prompt = JSON.stringify(cfg.hooks?.UserPromptSubmit || []);
    const stop = JSON.stringify(cfg.hooks?.Stop || []);
    const start = JSON.stringify(cfg.hooks?.SessionStart || []);

    expect(prompt).toContain("hook-prompt");
    expect(stop).toContain("hook-stop");
    expect(start).toContain("hook-session-start");
  });

  it("can disable Claude hooks while keeping MCP configured", () => {
    const claudeDir = path.join(homeDir, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, "settings.json");
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: {} }, null, 2));

    configureClaude(phrenPath, { mcpEnabled: true, hooksEnabled: false });
    const cfg = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    expect(cfg.mcpServers?.phren?.command).toMatch(/^(node|npx(\.cmd)?)$/);
    const hooksBlob = JSON.stringify(cfg.hooks || {});
    expect(hooksBlob).not.toContain("hook-prompt");
    expect(hooksBlob).not.toContain("hook-stop");
    expect(hooksBlob).not.toContain("hook-session-start");
  });
});
