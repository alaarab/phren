import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { makeTempDir, suppressOutput } from "../test-helpers.js";
import * as fs from "fs";
import * as path from "path";
import { runInit } from "./init.js";
import * as shared from "./shared.js";
import { configureAllHooks, phrenPackageSpec } from "../hooks.js";
import { hookConfigPath } from "../provider-adapters.js";
import { removePhrenWrappers } from "./teardown.js";
import { repairPreexistingInstall } from "./setup.js";
import {
  readInstallPreferences,
  writeInstallPreferences,
  getHooksEnabledPreference,
} from "./preferences.js";
import { getProjectOwnershipDefault } from "../project-config.js";
import { getMachineName } from "../machine-identity.js";
import { setMachineProfile } from "../profile-store.js";
import { setSkillEnabledAndSync } from "../skill/files.js";

describe("management preset init integration", () => {
  let tmpRoot: string;
  let homeDir: string;
  let cleanup: () => void;
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  const origPhrenPath = process.env.PHREN_PATH;

  beforeEach(() => {
    ({ path: tmpRoot, cleanup } = makeTempDir("phren-preset-int-"));
    homeDir = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
  });

  afterEach(() => {
    process.env.HOME = origHome;
    process.env.USERPROFILE = origUserProfile;
    if (origPhrenPath === undefined) delete process.env.PHREN_PATH;
    else process.env.PHREN_PATH = origPhrenPath;
    cleanup();
  });

  it("managed init symlinks global AGENTS.md into ~/.claude", async () => {
    const phrenPath = path.join(tmpRoot, "managed");
    process.env.PHREN_PATH = phrenPath;
    await suppressOutput(() => runInit({ yes: true, managementPreset: "managed" }));

    expect(readInstallPreferences(phrenPath).managementPreset).toBe("managed");
    const homeClaude = path.join(homeDir, ".claude", "CLAUDE.md");
    expect(fs.existsSync(homeClaude)).toBe(true);
    expect(fs.lstatSync(homeClaude).isSymbolicLink()).toBe(true);
    const nativeSkill = path.join(homeDir, ".agents", "skills", "phren-discover");
    expect(fs.lstatSync(nativeSkill).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(nativeSkill, "SKILL.md"))).toBe(true);
    const ownerSkill = path.join(homeDir, ".agents", "skills", "owner", "SKILL.md");
    fs.mkdirSync(path.dirname(ownerSkill), { recursive: true });
    fs.writeFileSync(ownerSkill, "# Owner skill\n");
    setSkillEnabledAndSync(phrenPath, "global", "phren-discover", false);
    expect(fs.existsSync(nativeSkill)).toBe(false);
    expect(fs.readFileSync(ownerSkill, "utf8")).toBe("# Owner skill\n");
    setSkillEnabledAndSync(phrenPath, "global", "phren-discover", true);
    expect(fs.existsSync(path.join(nativeSkill, "SKILL.md"))).toBe(true);
  });

  it.each(["assisted", "manual", "downgrade"] as const)("keeps commands usable without a wrapper after %s", async scenario => {
    const phrenPath = path.join(tmpRoot, "store");
    process.env.PHREN_PATH = phrenPath;
    const cached = path.join(tmpRoot, "_npx", "sample", "node_modules", "@phren", "cli", "dist", "index.js");
    fs.mkdirSync(path.dirname(cached), { recursive: true });
    fs.writeFileSync(cached, "");
    const entry = vi.spyOn(shared, "resolveEntryScript").mockReturnValue(cached);
    const wrapper = path.join(homeDir, ".local", "bin", process.platform === "win32" ? "phren.cmd" : "phren");
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(tmpRoot, "bridge"));
    try {
      if (scenario === "downgrade") {
        await suppressOutput(() => runInit({ yes: true, managementPreset: "managed" }));
        fs.mkdirSync(path.dirname(wrapper), { recursive: true });
        fs.writeFileSync(wrapper, "#!/bin/sh\n# PHREN_PATH wrapper for phren\n# PHREN_CLI_WRAPPER\n", { mode: 0o755 });
        const { runPreset } = await import("./init-preset.js");
        await suppressOutput(() => runPreset("assisted", { yes: true }));
      } else {
        await suppressOutput(() => runInit({ yes: true, managementPreset: scenario }));
      }
    } finally {
      entry.mockRestore();
      vi.unstubAllEnvs();
    }
    fs.unlinkSync(cached);
    expect(fs.existsSync(wrapper)).toBe(false);
    const settings = JSON.parse(fs.readFileSync(path.join(homeDir, ".claude", "settings.json"), "utf8"));
    expect(settings.mcpServers.phren).toEqual(process.platform === "win32"
      ? { command: process.execPath, args: [expect.stringMatching(/npx-cli\.js$/), "-y", phrenPackageSpec(), phrenPath] }
      : { command: "npx", args: ["-y", phrenPackageSpec(), phrenPath] });
    if (scenario !== "manual") {
      const command = settings.hooks.Stop[0].hooks[0].command;
      expect(command).not.toContain("_npx");
      expect(command).not.toContain(wrapper);
      expect(command).toMatch(/ (?:node .+|npx -y @phren\/cli@\S+) hook-stop$/);
    }
  });

  it("assisted init does not write into ~/.claude but keeps hooks", async () => {
    const phrenPath = path.join(tmpRoot, "assisted");
    process.env.PHREN_PATH = phrenPath;
    await suppressOutput(() => runInit({ yes: true, managementPreset: "assisted" }));

    const prefs = readInstallPreferences(phrenPath);
    expect(prefs.managementPreset).toBe("assisted");
    // Store-internal file exists...
    expect(fs.existsSync(path.join(phrenPath, "global", "AGENTS.md"))).toBe(true);
    // ...but nothing is written into ~/.claude.
    expect(fs.existsSync(path.join(homeDir, ".claude", "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(homeDir, ".claude", "skill-manifest.json"))).toBe(false);
    expect(fs.existsSync(path.join(homeDir, ".agents", "skills"))).toBe(false);
    // No CLI wrapper under the assisted preset.
    expect(fs.existsSync(path.join(homeDir, ".local", "bin", "phren"))).toBe(false);
    // Hooks remain enabled.
    expect(getHooksEnabledPreference(phrenPath)).toBe(true);
  });

  it("manual init disables hooks and writes automation opt-out flags", async () => {
    const phrenPath = path.join(tmpRoot, "manual");
    process.env.PHREN_PATH = phrenPath;
    await suppressOutput(() => runInit({ yes: true, managementPreset: "manual" }));

    expect(readInstallPreferences(phrenPath).managementPreset).toBe("manual");
    expect(getHooksEnabledPreference(phrenPath)).toBe(false);
    expect(fs.existsSync(path.join(homeDir, ".claude", "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(homeDir, ".agents", "skills"))).toBe(false);

    const env = fs.readFileSync(path.join(phrenPath, ".env"), "utf8");
    expect(env).toMatch(/PHREN_FEATURE_AUTO_CAPTURE=0/);
    expect(env).toMatch(/PHREN_FEATURE_AUTO_EXTRACT=0/);
    expect(env).toMatch(/PHREN_FEATURE_DAILY_MAINTENANCE=0/);
  });

  it("assisted forces detached ownership even on the express fast-path", async () => {
    // express (without --yes) runs the walkthrough express path, which relocates
    // the store to ~/.phren and would otherwise default ownership to phren-managed.
    delete process.env.PHREN_PATH;
    await suppressOutput(() => runInit({ express: true, managementPreset: "assisted" }));
    const expressPhrenPath = path.join(homeDir, ".phren");
    expect(readInstallPreferences(expressPhrenPath).managementPreset).toBe("assisted");
    expect(getProjectOwnershipDefault(expressPhrenPath)).toBe("detached");
  });

  it("self-heal recreates the AGENTS.md symlink under managed but not assisted", async () => {
    const phrenPath = path.join(tmpRoot, "selfheal");
    process.env.PHREN_PATH = phrenPath;
    await suppressOutput(() => runInit({ yes: true, managementPreset: "managed" }));

    const homeClaude = path.join(homeDir, ".claude", "CLAUDE.md");
    expect(fs.existsSync(homeClaude)).toBe(true);

    // Managed: deleting the symlink and repairing brings it back.
    fs.unlinkSync(homeClaude);
    suppressOutput(() => repairPreexistingInstall(phrenPath));
    expect(fs.existsSync(homeClaude)).toBe(true);

    // Switch to assisted: repair must NOT recreate it.
    writeInstallPreferences(phrenPath, { managementPreset: "assisted" });
    fs.unlinkSync(homeClaude);
    suppressOutput(() => repairPreexistingInstall(phrenPath));
    expect(fs.existsSync(homeClaude)).toBe(false);
  });

  // selfHeal was declared per preset but never checked, so assisted and manual
  // still re-created ~/.phren-context.md and a MEMORY.md inside Claude Code's
  // own memory directory on every SessionStart.
  it("self-heal recreates the generated home files under managed but not assisted", async () => {
    const phrenPath = path.join(tmpRoot, "homefiles");
    process.env.PHREN_PATH = phrenPath;
    await suppressOutput(() => runInit({ yes: true, managementPreset: "managed" }));

    const contextFile = path.join(homeDir, ".phren-context.md");
    const memoryKey = homeDir.replace(/[/\\:]/g, "-").replace(/^-/, "");
    const memoryFile = path.join(homeDir, ".claude", "projects", memoryKey, "memory", "MEMORY.md");

    fs.rmSync(contextFile, { force: true });
    fs.rmSync(memoryFile, { force: true });
    suppressOutput(() => repairPreexistingInstall(phrenPath));
    expect(fs.existsSync(contextFile)).toBe(true);
    expect(fs.existsSync(memoryFile)).toBe(true);

    writeInstallPreferences(phrenPath, { managementPreset: "assisted" });
    fs.rmSync(contextFile, { force: true });
    fs.rmSync(memoryFile, { force: true });
    suppressOutput(() => repairPreexistingInstall(phrenPath));
    expect(fs.existsSync(contextFile)).toBe(false);
    expect(fs.existsSync(memoryFile)).toBe(false);
  });

  it("phren preset managed -> assisted tears down home symlink, and back restores it", async () => {
    const phrenPath = path.join(tmpRoot, "switch");
    process.env.PHREN_PATH = phrenPath;
    await suppressOutput(() => runInit({ yes: true, managementPreset: "managed" }));
    const homeClaude = path.join(homeDir, ".claude", "CLAUDE.md");
    expect(fs.existsSync(homeClaude)).toBe(true);

    const { runPreset } = await import("./init-preset.js");
    const { generatedRootMemoryPath } = await import("./teardown.js");
    const context = path.join(homeDir, ".phren-context.md");
    const memory = generatedRootMemoryPath();
    expect(fs.existsSync(context)).toBe(true);
    expect(fs.existsSync(memory)).toBe(true);

    // Downgrade to assisted removes the phren-owned home symlink.
    await suppressOutput(() => runPreset("assisted", { yes: true }));
    expect(readInstallPreferences(phrenPath).managementPreset).toBe("assisted");
    expect(fs.existsSync(homeClaude)).toBe(false);
    expect(fs.existsSync(context)).toBe(false);
    expect(fs.existsSync(memory)).toBe(false);
    expect(getHooksEnabledPreference(phrenPath)).toBe(true); // hooks stay on

    // Upgrade back to managed re-creates it.
    await suppressOutput(() => runPreset("managed", { yes: true }));
    expect(readInstallPreferences(phrenPath).managementPreset).toBe("managed");
    expect(fs.existsSync(homeClaude)).toBe(true);
    expect(fs.existsSync(context)).toBe(true);
    expect(fs.existsSync(memory)).toBe(true);
  });

  it("preserves root memory notes through managed -> assisted -> managed and relink", async () => {
    const phrenPath = path.join(tmpRoot, "notes-roundtrip");
    process.env.PHREN_PATH = phrenPath;
    await suppressOutput(() => runInit({ yes: true, managementPreset: "managed" }));
    fs.mkdirSync(path.join(phrenPath, "profiles"), { recursive: true });
    fs.writeFileSync(path.join(phrenPath, "profiles", "notes.yaml"), "name: notes\nprojects:\n  - notes-project\n");
    fs.mkdirSync(path.join(phrenPath, "notes-project"), { recursive: true });
    fs.writeFileSync(path.join(phrenPath, "notes-project", "summary.md"), "**What:** Preserved project\n");
    expect(setMachineProfile(phrenPath, getMachineName(), "notes").ok).toBe(true);

    const { runPreset } = await import("./init-preset.js");
    const { generatedRootMemoryPath } = await import("./teardown.js");
    const { runLink } = await import("../link/link.js");
    const memory = generatedRootMemoryPath();
    const before = "# Owner notes\n\nKeep the deployment checklist.\n\n";
    const after = "\n\n## Personal reminder\nRetain the recovery instructions.\n";
    fs.writeFileSync(memory, before + "<!-- phren:projects:start -->\nold projects\n<!-- phren:projects:end -->" + after);

    await suppressOutput(() => runPreset("assisted", { yes: true }));
    expect(fs.readFileSync(memory, "utf8")).toBe(before + after);
    await suppressOutput(() => runPreset("managed", { yes: true }));
    const restored = fs.readFileSync(memory, "utf8");
    expect(restored.startsWith(before + after)).toBe(true);
    expect(restored.split("\n")).toContain("| Notes Project | Preserved project | MEMORY-notes-project.md |");
    expect(restored.match(/<!-- phren:projects:start -->/g)).toHaveLength(1);
    await suppressOutput(() => runLink(phrenPath, {}));
    expect(fs.readFileSync(memory, "utf8")).toBe(restored);
  });

  // ── ~/.claude/CLAUDE.md ownership ──────────────────────────────────────
  //
  // repairPreexistingInstall() runs on every SessionStart hook, from the web
  // UI, and from `phren doctor` — none of which go through
  // assertNoGlobalWiringConflict. So a phren process pointed at a throwaway
  // PHREN_PATH used to silently steal the user's real ~/.claude/CLAUDE.md and
  // repoint it into a temp directory that later disappears, leaving every
  // Claude session with no global context. The old ownership test —
  // `target.endsWith("global/AGENTS.md")` — treated any live root's global
  // file as fair game.

  it("a throwaway store does not steal a CLAUDE.md symlink owned by a live store", async () => {
    const realStore = path.join(tmpRoot, "real-store");
    process.env.PHREN_PATH = realStore;
    await suppressOutput(() => runInit({ yes: true, managementPreset: "managed" }));

    const homeClaude = path.join(homeDir, ".claude", "CLAUDE.md");
    const realTarget = fs.realpathSync(homeClaude);
    expect(realTarget).toBe(fs.realpathSync(path.join(realStore, "global", "AGENTS.md")));

    // A second, still-live store — a smoke test run, or phren's own web UI
    // pointed at a temp path — self-heals against the same $HOME.
    const throwaway = path.join(tmpRoot, "throwaway-store");
    process.env.PHREN_PATH = throwaway;
    await suppressOutput(() => runInit({ yes: true, force: true, managementPreset: "managed" }));
    suppressOutput(() => repairPreexistingInstall(throwaway));

    expect(fs.realpathSync(homeClaude)).toBe(realTarget);
  });

  it("still repairs a symlink into a store that no longer exists", async () => {
    const ghost = path.join(tmpRoot, "ghost-store");
    process.env.PHREN_PATH = ghost;
    await suppressOutput(() => runInit({ yes: true, managementPreset: "managed" }));

    const homeClaude = path.join(homeDir, ".claude", "CLAUDE.md");
    expect(fs.existsSync(homeClaude)).toBe(true);

    // The store goes away — `rm -rf /tmp/foo` — leaving a dangling link. That
    // is the case this repair exists for and it must still fire.
    fs.rmSync(ghost, { recursive: true, force: true });
    expect(fs.existsSync(homeClaude)).toBe(false); // dangling
    expect(fs.lstatSync(homeClaude).isSymbolicLink()).toBe(true);

    const live = path.join(tmpRoot, "live-store");
    process.env.PHREN_PATH = live;
    await suppressOutput(() => runInit({ yes: true, force: true, managementPreset: "managed" }));
    suppressOutput(() => repairPreexistingInstall(live));

    expect(fs.realpathSync(homeClaude)).toBe(fs.realpathSync(path.join(live, "global", "AGENTS.md")));
  });

  it("never replaces a hand-written ~/.claude/CLAUDE.md", async () => {
    const claudeDir = path.join(homeDir, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const homeClaude = path.join(claudeDir, "CLAUDE.md");
    fs.writeFileSync(homeClaude, "# my own global context\n");

    const phrenPath = path.join(tmpRoot, "respects-file");
    process.env.PHREN_PATH = phrenPath;
    await suppressOutput(() => runInit({ yes: true, managementPreset: "managed" }));
    suppressOutput(() => repairPreexistingInstall(phrenPath));

    expect(fs.lstatSync(homeClaude).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(homeClaude, "utf8")).toBe("# my own global context\n");
  });

  it("removes managed .cmd wrappers on Windows and leaves extensionless files alone", () => {
    const bin = path.join(homeDir, ".local", "bin");
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ["phren", "phren.cmd"]) {
      fs.writeFileSync(path.join(bin, name), "REM PHREN_CLI_WRAPPER\nset PHREN_PATH=sample\nREM phren\n");
    }
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      expect(removePhrenWrappers()).toEqual([path.join(bin, "phren.cmd")]);
      expect(fs.existsSync(path.join(bin, "phren"))).toBe(true);
    } finally { platform.mockRestore(); }
  });

  it.each(["manual", "off"])("removes only generated Copilot and Cursor callbacks when switching to %s", async mode => {
    const store = path.join(tmpRoot, "managed");
    process.env.PHREN_PATH = store;
    await suppressOutput(() => runInit({ yes: true, managementPreset: "managed" }));
    const wrapper = path.join(homeDir, ".local", "bin", process.platform === "win32" ? "phren.cmd" : "phren");
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    fs.writeFileSync(wrapper, "# PHREN_CLI_WRAPPER\n# PHREN_PATH wrapper for phren\n", { mode: 0o755 });
    configureAllHooks(store, { tools: new Set(["cursor", "copilot"]), installWrappers: true });
    const copilot = hookConfigPath("copilot", store), cursor = hookConfigPath("cursor", store);
    const cli = JSON.parse(fs.readFileSync(copilot, "utf8")), editor = JSON.parse(fs.readFileSync(cursor, "utf8"));
    const own = { type: "command", bash: "/tools/hook-stop-reporter" };
    cli.hooks.sessionEnd.push(own);
    editor.stop = { command: "/tools/phren-report hook-stop" };
    fs.writeFileSync(copilot, JSON.stringify(cli));
    fs.writeFileSync(cursor, JSON.stringify(editor));
    if (mode === "manual") {
      const { runPreset } = await import("./init-preset.js");
      await suppressOutput(() => runPreset("manual", { yes: true }));
      expect(fs.existsSync(wrapper)).toBe(false);
    } else {
      const { runHooksMode } = await import("./init-hooks-mode.js");
      await suppressOutput(() => runHooksMode("off"));
    }
    expect(JSON.parse(fs.readFileSync(copilot, "utf8"))).toEqual({ version: 1, hooks: { sessionEnd: [own] } });
    expect(JSON.parse(fs.readFileSync(cursor, "utf8"))).toEqual({ version: 1, stop: editor.stop });
  });

  it("phren preset manual disables hooks", async () => {
    const phrenPath = path.join(tmpRoot, "switch-manual");
    process.env.PHREN_PATH = phrenPath;
    await suppressOutput(() => runInit({ yes: true, managementPreset: "managed" }));
    expect(getHooksEnabledPreference(phrenPath)).toBe(true);

    const { runPreset } = await import("./init-preset.js");
    await suppressOutput(() => runPreset("manual", { yes: true }));
    expect(readInstallPreferences(phrenPath).managementPreset).toBe("manual");
    expect(getHooksEnabledPreference(phrenPath)).toBe(false);
  });
});
