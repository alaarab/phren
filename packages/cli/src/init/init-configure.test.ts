import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { createRequire } from "node:module";
import { initTestPhrenRoot, makeTempDir } from "../test-helpers.js";
import { configureMcpTargets } from "./init-configure.js";
import { runHooksMode } from "./init-hooks-mode.js";
import { runUninstall } from "./init-uninstall.js";
import { configureClaude, configureCodexMcp, resetVSCodeProbeCache } from "./config.js";
import { presetCapabilities } from "./management-preset.js";

const DIST_ENTRY = path.resolve(__dirname, "..", "..", "dist", "index.js");
const NO_WRAPPERS = presetCapabilities("assisted");

function phrenServer(phrenPath: string) {
  return { command: "node", args: [DIST_ENTRY, phrenPath] };
}

function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, jsonText(value));
}

function readText(filePath: string): string {
  return fs.readFileSync(filePath, "utf8");
}

function codexSection(phrenPath: string): string {
  return [
    "[mcp_servers.phren]",
    'command = "node"',
    `args = [${JSON.stringify(DIST_ENTRY)}, ${JSON.stringify(phrenPath)}]`,
    "startup_timeout_sec = 30",
  ].join("\n");
}

describe("configureMcpTargets", () => {
  let tmp: { path: string; cleanup: () => void };
  let home: string;
  let phrenPath: string;
  let claudeSettings: string;
  let vscodeMcp: string;
  let cursorMcp: string;
  let copilotMcp: string;
  let codexDir: string;
  let codexToml: string;

  beforeEach(() => {
    tmp = makeTempDir("phren-init-configure-");
    home = path.join(tmp.path, "home");
    phrenPath = path.join(tmp.path, "phren");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(phrenPath, { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("PHREN_PATH", phrenPath);
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(tmp.path, "bridge"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(home, ".claude"));
    vi.stubEnv("CODEX_HOME", path.join(home, ".codex"));
    vi.stubEnv("COPILOT_HOME", path.join(home, ".copilot"));
    vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
    resetVSCodeProbeCache();

    claudeSettings = path.join(home, ".claude", "settings.json");
    vscodeMcp = path.join(home, ".config", "Code", "User", "mcp.json");
    cursorMcp = path.join(home, ".cursor", "mcp.json");
    copilotMcp = path.join(home, ".copilot", "mcp-config.json");
    codexDir = path.join(home, ".codex");
    codexToml = path.join(codexDir, "config.toml");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetVSCodeProbeCache();
    tmp.cleanup();
  });

  it("recognizes the original storeless npx registration exactly", async () => {
    const { isPhrenMcpServer } = await import("./managed-config.js");
    expect(isPhrenMcpServer({ command: "npx", args: ["-y", "phren"] })).toBe(true);
    expect(isPhrenMcpServer({ command: "npx", args: ["-y", "phren-other"] })).toBe(false);
  });

  it("keeps a dangling instruction destination during migration", async () => {
    const { migrateLegacyAgentInstructions } = await import("../agent-instructions.js");
    const dest = path.join(phrenPath, "AGENTS.md");
    fs.writeFileSync(path.join(phrenPath, "CLAUDE.md"), "# Legacy");
    fs.symlinkSync("offline", dest);
    expect(migrateLegacyAgentInstructions(phrenPath)).toBe(false);
    expect(fs.readlinkSync(dest)).toBe("offline");
  });

  it("migrates legacy instructions before starter reconciliation and preserves personal instruction links", async () => {
    const { repairPreexistingInstall } = await import("./setup.js");
    initTestPhrenRoot(phrenPath);
    fs.mkdirSync(path.join(phrenPath, "global"));
    const legacy = path.join(phrenPath, "global", "CLAUDE.md");
    fs.writeFileSync(legacy, "# Custom legacy instructions\n");
    const target = path.join(home, "dotfiles", ".phren-personal", "rules.md");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "rules");
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    const link = path.join(home, ".claude", "CLAUDE.md");
    fs.symlinkSync(target, link);
    repairPreexistingInstall(phrenPath);
    expect(readText(path.join(phrenPath, "global", "AGENTS.md"))).toBe(readText(legacy));
    expect(fs.readlinkSync(link)).toBe(target);
  });

  it("leaves personal skill metadata and symlinks untouched during repair and uninstall", async () => {
    const { repairPreexistingInstall } = await import("./setup.js");
    initTestPhrenRoot(phrenPath);
    vi.stubEnv("PHREN_SKIP_GLOBAL_NPM_UNINSTALL", "1");
    vi.stubEnv("PATH", "");
    const dir = path.dirname(claudeSettings);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "skill-manifest.json");
    const target = path.join(home, "personal.json");
    const link = path.join(dir, "skill-commands.json");
    fs.writeFileSync(file, '{"personal":true}');
    fs.writeFileSync(target, "personal");
    fs.symlinkSync(target, link);
    const check = () => {
      expect(readText(file)).toBe('{"personal":true}');
      expect(fs.readlinkSync(link)).toBe(target);
      expect(readText(target)).toBe("personal");
    };
    repairPreexistingInstall(phrenPath);
    check();
    await runUninstall({ yes: true });
    check();
    expect(fs.existsSync(path.join(home, ".agents", "skill-manifest.json"))).toBe(false);
  });

  it("keeps personal and malformed hook files and upgrades only old lifecycle commands", async () => {
    const { configureAllHooks } = await import("../hooks.js");
    initTestPhrenRoot(phrenPath);
    vi.stubEnv("PHREN_SKIP_GLOBAL_NPM_UNINSTALL", "1");
    vi.stubEnv("PATH", "");
    const copilot = path.join(home, ".github", "hooks", "phren.json");
    const cursor = path.join(home, ".cursor", "hooks.json");
    const codex = path.join(phrenPath, "codex.json");
    const install = () => configureAllHooks(phrenPath, { allTools: true, installWrappers: false });
    for (const file of [copilot, cursor, codex]) {
      writeJson(file, {});
      fs.writeFileSync(file, "{invalid");
    }
    install();
    for (const file of [copilot, cursor, codex]) expect(readText(file)).toBe("{invalid");
    const old = "node '/opt/node_modules/@phren/cli/mcp/dist/index.js' hook-stop";
    const callback = { type: "command", bash: "personal" };
    writeJson(copilot, { custom: true, hooks: { sessionEnd: [callback, { type: "command", bash: old }] } });
    writeJson(cursor, { stop: { command: "personal" } });
    writeJson(codex, { hooks: { Stop: [{ command: "personal" }, { command: old }] } });
    install();
    install();
    expect(JSON.parse(readText(cursor)).stop).toEqual({ command: "personal" });
    expect(JSON.parse(readText(copilot)).hooks.sessionEnd).toEqual([callback, expect.objectContaining({ bash: expect.stringContaining("hook-stop") })]);
    expect(JSON.parse(readText(codex)).hooks.Stop).toEqual([{ command: "personal" }, expect.objectContaining({ command: expect.stringContaining("hook-stop") })]);
    for (const file of [copilot, codex]) expect(readText(file)).not.toContain(old);
    await runUninstall({ yes: true });
    expect(JSON.parse(readText(copilot))).toMatchObject({ custom: true, hooks: { sessionEnd: [callback] } });
    expect(JSON.parse(readText(cursor)).stop).toEqual({ command: "personal" });
    expect(JSON.parse(readText(codex)).hooks.Stop).toEqual([{ command: "personal" }]);
  });

  it("keeps custom and other-store Phren registrations through setup and uninstall", async () => {
    initTestPhrenRoot(phrenPath);
    vi.stubEnv("PHREN_SKIP_GLOBAL_NPM_UNINSTALL", "1");
    vi.stubEnv("PATH", "");
    const custom = { ...phrenServer(phrenPath), env: { SAMPLE: "yes" } };
    const other = phrenServer(path.join(tmp.path, "other"));
    const config = { mcpServers: { phren: custom }, servers: { phren: other } };
    writeJson(claudeSettings, config);
    for (const mcpEnabled of [true, false]) {
      configureClaude(phrenPath, { mcpEnabled, hooksEnabled: false });
      expect(JSON.parse(readText(claudeSettings))).toMatchObject(config);
    }
    await runUninstall({ yes: true });
    expect(JSON.parse(readText(claudeSettings))).toMatchObject(config);
  });

  it("keeps personal servers named phren through enable, disable and removal", async () => {
    initTestPhrenRoot(phrenPath);
    vi.stubEnv("PHREN_SKIP_GLOBAL_NPM_UNINSTALL", "1");
    vi.stubEnv("PATH", "");
    const personal = { command: "node", args: ["/opt/team/dist/index.js", "/data"], custom: true };
    writeJson(claudeSettings, { mcpServers: { phren: personal } });
    fs.mkdirSync(codexDir, { recursive: true });
    const table = "[mcp_servers.phren] # personal\ncommand = '''\n[example]\nold'''\ncustom = true\n";
    fs.writeFileSync(codexToml, table);
    for (const mcpEnabled of [true, false]) {
      configureClaude(phrenPath, { mcpEnabled, hooksEnabled: false });
      configureCodexMcp(phrenPath, { mcpEnabled });
      expect(JSON.parse(readText(claudeSettings)).mcpServers.phren).toEqual(personal);
      expect(readText(codexToml)).toBe(table);
    }
    await runUninstall({ yes: true });
    expect(JSON.parse(readText(claudeSettings)).mcpServers.phren).toEqual(personal);
    expect(readText(codexToml)).toBe(table);
  });

  it("preserves JSON links, unchanged bytes and private permissions", async () => {
    const { removeMcpServerAtPath } = await import("./config.js");
    const target = path.join(home, "settings.json");
    const link = path.join(home, ".claude.json");
    fs.writeFileSync(target, '{"personal":true}', { mode: 0o600 });
    fs.symlinkSync(target, link);
    expect(removeMcpServerAtPath(link)).toBe(false);
    expect(fs.readlinkSync(link)).toBe(target);
    expect(removeMcpServerAtPath(target)).toBe(false);
    expect(readText(target)).toBe('{"personal":true}');
    writeJson(target, { mcpServers: { phren: { command: "node", args: ["/opt/node_modules/@phren/cli/mcp/dist/index.js", "/store"] } } });
    const mode = fs.statSync(target).mode;
    expect(removeMcpServerAtPath(target)).toBe(true);
    expect(fs.statSync(target).mode).toBe(mode);
  });

  it("tracks only inserted custom siblings and clears them on disable and uninstall", async () => {
    const { writeInstallPreferences, readInstallPreferences } = await import("./preferences.js");
    initTestPhrenRoot(phrenPath);
    vi.stubEnv("PHREN_SKIP_GLOBAL_NPM_UNINSTALL", "1");
    vi.stubEnv("PATH", "");
    const personal = { matcher: "", hooks: [{ type: "command", command: "personal", timeout: 15 }] };
    writeJson(claudeSettings, { hooks: { UserPromptSubmit: [personal] } });
    writeInstallPreferences(phrenPath, { customHooks: [
      { event: "pre-prompt", command: "personal" }, { event: "pre-prompt", command: "inserted" },
    ] });
    for (const action of ["disable", "uninstall"]) {
      configureClaude(phrenPath, { hooksEnabled: true });
      configureClaude(phrenPath, { hooksEnabled: true });
      expect(readInstallPreferences(phrenPath).managedPrePromptSiblingCommands).toEqual(["inserted"]);
      expect(readText(claudeSettings)).toContain("inserted");
      if (action === "disable") configureClaude(phrenPath, { hooksEnabled: false });
      else await runUninstall({ yes: true });
      expect(JSON.parse(readText(claudeSettings)).hooks.UserPromptSubmit).toEqual([personal]);
    }
  });

  it("keeps Claude matchers and personal commands through enable, disable and uninstall", async () => {
    initTestPhrenRoot(phrenPath);
    vi.stubEnv("PHREN_SKIP_GLOBAL_NPM_UNINSTALL", "1");
    vi.stubEnv("PATH", "");
    const personal = { type: "command", command: "/opt/team/hook-stop-reporter" };
    const callback = { type: "command", command: "echo phren hook-stop" };
    const node = { type: "command", command: "PHREN_PATH='/tmp/data' node '/opt/team/dist/index.js' hook-stop" };
    const group = { matcher: "sample", hooks: [personal, node] };
    writeJson(claudeSettings, { hooks: { Stop: [group] } });
    const stop = () => JSON.parse(readText(claudeSettings)).hooks.Stop;
    configureClaude(phrenPath, { hooksEnabled: true });
    expect(stop()[0]).toEqual(group);
    const mixed = { matcher: "other", hooks: [callback, stop()[1].hooks[0]] };
    const expected = [group, { matcher: "other", hooks: [callback] }];
    for (const action of ["disable", "uninstall"]) {
      writeJson(claudeSettings, { hooks: { Stop: [group, mixed] } });
      configureClaude(phrenPath, { hooksEnabled: true });
      expect(stop()).toEqual([group, mixed]);
      if (action === "disable") await runHooksMode("off");
      else await runUninstall({ yes: true });
      expect(stop()).toEqual(expected);
    }
  });

  it("round-trips commented Codex tables, indented headers and multiline values", async () => {
    // Use the workspace's existing TOML parser as an independent test oracle.
    const { parse } = createRequire(path.resolve(__dirname, "../../../desktop/package.json"))("smol-toml");
    initTestPhrenRoot(phrenPath);
    vi.stubEnv("PHREN_SKIP_GLOBAL_NPM_UNINSTALL", "1");
    vi.stubEnv("PATH", "");
    fs.mkdirSync(codexDir, { recursive: true });
    const before = 'notes = """\n[mcp_servers.phren]\n\n\nexample\n"""\n';
    const after = "\n# Another server\n  [mcp_servers.other] # keep\ncommand = 'other'\nargs = [\n ['a'],\n ['b'],\n]\n";
    const section = '[mcp_servers.phren] # managed\ncommand = "npx"\nargs = ["-y", "phren@0.1.11", "/old"]\n';
    fs.writeFileSync(codexToml, before + section + after);
    for (const action of ["disable", "uninstall"]) {
      configureCodexMcp(phrenPath, { mcpEnabled: true });
      const enabled = parse(readText(codexToml));
      expect(readText(codexToml)).toContain(after);
      expect(enabled.mcp_servers.other).toEqual(parse(after).mcp_servers.other);
      expect(enabled.mcp_servers.phren.command).toBe("node");
      if (action === "disable") configureCodexMcp(phrenPath, { mcpEnabled: false });
      else await runUninstall({ yes: true });
      expect(parse(readText(codexToml))).toEqual(parse(before + after));
      expect(readText(codexToml)).toContain(after);
    }
  });

  it("writes the phren MCP server into every detected agent config on first run", () => {
    fs.mkdirSync(path.join(home, ".config", "Code", "User"), { recursive: true });
    fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
    fs.mkdirSync(path.join(home, ".copilot"), { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    const status = configureMcpTargets(phrenPath, {
      mcpEnabled: true,
      hooksEnabled: false,
      caps: NO_WRAPPERS,
    });

    expect(status).toBe("installed");
    expect(readText(claudeSettings)).toBe(
      jsonText({ mcpServers: { phren: phrenServer(phrenPath) }, hooks: {} })
    );
    expect(readText(vscodeMcp)).toBe(
      jsonText({ servers: { phren: phrenServer(phrenPath) } })
    );
    expect(readText(cursorMcp)).toBe(
      jsonText({ mcpServers: { phren: phrenServer(phrenPath) } })
    );
    expect(readText(copilotMcp)).toBe(
      jsonText({ mcpServers: { phren: phrenServer(phrenPath) } })
    );
    expect(readText(codexToml)).toBe(codexSection(phrenPath) + "\n");
    expect(fs.existsSync(path.join(home, ".claude.json"))).toBe(false);
  });

  it("appends the Codex TOML section after existing user content", () => {
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(codexToml, 'model = "gpt-5"\napproval_policy = "on-request"\n');

    const status = configureMcpTargets(phrenPath, {
      mcpEnabled: true,
      hooksEnabled: false,
      caps: NO_WRAPPERS,
    });

    expect(status).toBe("installed");
    expect(readText(codexToml)).toBe(
      'model = "gpt-5"\napproval_policy = "on-request"\n\n' + codexSection(phrenPath) + "\n"
    );
  });

  it("is idempotent: a second run rewrites the same MCP blocks without duplicating them", () => {
    writeJson(claudeSettings, {
      mcpServers: { other: { command: "uvx", args: ["other-server"] } },
    });
    writeJson(cursorMcp, {
      mcpServers: { other: { command: "uvx", args: ["cursor-other"] } },
    });
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(codexToml, 'model = "gpt-5"\n');

    const opts = { mcpEnabled: true, hooksEnabled: false, caps: NO_WRAPPERS };
    expect(configureMcpTargets(phrenPath, opts)).toBe("installed");
    expect(configureMcpTargets(phrenPath, opts)).toBe("installed");

    expect(readText(claudeSettings)).toBe(
      jsonText({
        mcpServers: {
          other: { command: "uvx", args: ["other-server"] },
          phren: phrenServer(phrenPath),
        },
        hooks: {},
      })
    );
    expect(readText(cursorMcp)).toBe(
      jsonText({
        mcpServers: {
          other: { command: "uvx", args: ["cursor-other"] },
          phren: phrenServer(phrenPath),
        },
      })
    );
    expect(readText(codexToml)).toBe('model = "gpt-5"\n\n' + codexSection(phrenPath) + "\n");
    expect(readText(codexToml).match(/\[mcp_servers\.phren\]/g)).toHaveLength(1);
  });

  it("preserves user keys in Claude settings, ~/.claude.json and Cursor config", () => {
    writeJson(claudeSettings, {
      theme: "dark",
      permissions: { allow: ["Bash(ls:*)"] },
      mcpServers: { other: { command: "uvx", args: ["other-server"] } },
    });
    writeJson(path.join(home, ".claude.json"), {
      numStartups: 42,
      mcpServers: { existing: { command: "node", args: ["existing.js"] } },
    });
    writeJson(cursorMcp, {
      mcpServers: { other: { command: "uvx", args: ["cursor-other"] } },
      "editor.fontSize": 14,
    });

    const status = configureMcpTargets(phrenPath, {
      mcpEnabled: true,
      hooksEnabled: false,
      caps: NO_WRAPPERS,
    });

    expect(status).toBe("installed");
    expect(readText(claudeSettings)).toBe(
      jsonText({
        theme: "dark",
        permissions: { allow: ["Bash(ls:*)"] },
        mcpServers: {
          other: { command: "uvx", args: ["other-server"] },
          phren: phrenServer(phrenPath),
        },
        hooks: {},
      })
    );
    expect(readText(path.join(home, ".claude.json"))).toBe(
      jsonText({
        numStartups: 42,
        mcpServers: {
          existing: { command: "node", args: ["existing.js"] },
          phren: phrenServer(phrenPath),
        },
      })
    );
    expect(readText(cursorMcp)).toBe(
      jsonText({
        mcpServers: {
          other: { command: "uvx", args: ["cursor-other"] },
          phren: phrenServer(phrenPath),
        },
        "editor.fontSize": 14,
      })
    );
  });

  it("leaves a malformed Claude settings file untouched and still configures other agents", () => {
    const malformed = '{ "mcpServers": { "phren": ';
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    fs.writeFileSync(claudeSettings, malformed);
    fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });

    const status = configureMcpTargets(phrenPath, {
      mcpEnabled: true,
      hooksEnabled: false,
      caps: NO_WRAPPERS,
    });

    expect(status).toBe("installed");
    expect(readText(claudeSettings)).toBe(malformed);
    expect(readText(cursorMcp)).toBe(
      jsonText({ mcpServers: { phren: phrenServer(phrenPath) } })
    );
  });

  it("removes phren from every JSON config on disable while keeping other servers", () => {
    const oldPhren = { command: "npx", args: ["-y", "phren", phrenPath] };
    writeJson(claudeSettings, {
      mcpServers: { phren: oldPhren, other: { command: "uvx", args: ["other"] } },
    });
    writeJson(vscodeMcp, {
      servers: { phren: oldPhren, other: { command: "uvx", args: ["other"] } },
    });
    writeJson(cursorMcp, {
      mcpServers: { phren: oldPhren, other: { command: "uvx", args: ["other"] } },
    });
    writeJson(copilotMcp, {
      mcpServers: { phren: oldPhren, other: { command: "uvx", args: ["other"] } },
    });
    writeJson(path.join(codexDir, "config.json"), {
      mcpServers: { phren: oldPhren, other: { command: "uvx", args: ["other"] } },
      model: "o3",
    });

    const status = configureMcpTargets(phrenPath, {
      mcpEnabled: false,
      hooksEnabled: false,
      caps: NO_WRAPPERS,
    });

    expect(status).toBe("disabled");
    expect(readText(claudeSettings)).toBe(
      jsonText({
        mcpServers: { other: { command: "uvx", args: ["other"] } },
        hooks: {},
      })
    );
    expect(readText(vscodeMcp)).toBe(
      jsonText({ servers: { other: { command: "uvx", args: ["other"] } } })
    );
    expect(readText(cursorMcp)).toBe(
      jsonText({ mcpServers: { other: { command: "uvx", args: ["other"] } } })
    );
    expect(readText(copilotMcp)).toBe(
      jsonText({ mcpServers: { other: { command: "uvx", args: ["other"] } } })
    );
    expect(readText(path.join(codexDir, "config.json"))).toBe(
      jsonText({
        mcpServers: { other: { command: "uvx", args: ["other"] } },
        model: "o3",
      })
    );
  });

  it("removes only the Codex [mcp_servers.phren] TOML section on disable", () => {
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      codexToml,
      [
        'model = "gpt-5"',
        "",
        "[mcp_servers.phren]",
        'command = "npx"',
        'args = ["-y", "phren", "/old/path"]',
        "",
        "[mcp_servers.other]",
        'command = "other"',
        "",
      ].join("\n")
    );

    const status = configureMcpTargets(phrenPath, {
      mcpEnabled: false,
      hooksEnabled: false,
      caps: NO_WRAPPERS,
    });

    expect(status).toBe("disabled");
    expect(readText(codexToml)).toBe(
      ['model = "gpt-5"', "", "[mcp_servers.other]", 'command = "other"', ""].join("\n")
    );
  });

  it("forwards hooksEnabled to Claude and repeats without duplicating lifecycle hooks", () => {
    const userHook = {
      matcher: "",
      hooks: [{ type: "command", command: "echo keep-me", timeout: 5 }],
    };
    writeJson(claudeSettings, { hooks: { UserPromptSubmit: [userHook] } });

    const opts = { mcpEnabled: true, hooksEnabled: true, caps: NO_WRAPPERS };
    expect(configureMcpTargets(phrenPath, opts)).toBe("installed");
    expect(configureMcpTargets(phrenPath, opts)).toBe("installed");

    const enabled = JSON.parse(readText(claudeSettings));
    expect(enabled.hooks.UserPromptSubmit).toContainEqual(userHook);
    for (const event of ["UserPromptSubmit", "Stop", "SessionStart", "PostToolUse"]) {
      expect(Array.isArray(enabled.hooks[event])).toBe(true);
    }
    const markerEntries = enabled.hooks.UserPromptSubmit.filter((entry: any) =>
      entry.hooks?.some((hook: any) => String(hook.command).includes("hook-prompt"))
    );
    expect(markerEntries).toHaveLength(1);

    expect(
      configureMcpTargets(phrenPath, {
        mcpEnabled: true,
        hooksEnabled: false,
        caps: NO_WRAPPERS,
      })
    ).toBe("installed");

    const disabled = JSON.parse(readText(claudeSettings));
    expect(disabled.hooks.UserPromptSubmit).toEqual([userHook]);
    const serializedHooks = JSON.stringify(disabled.hooks);
    for (const marker of ["hook-prompt", "hook-stop", "hook-session-start", "hook-tool"]) {
      expect(serializedHooks).not.toContain(marker);
    }
  });
});
