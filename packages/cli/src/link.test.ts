import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { initTestPhrenRoot, makeTempDir } from "./test-helpers.js";
import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";
import * as yaml from "js-yaml";
import { isVersionNewer } from "./init/init.js";
import { getMachineName } from "./machine-identity.js";
import { PACKAGE_NAME } from "./package-metadata.js";
import { repairMissingRepoLinks, runLink, runDoctor, parseSkillFrontmatter, validateSkillFrontmatter, validateSkillsDir, readSkillManifestHooks, updateFileChecksums, verifyFileChecksums } from "./link/link.js";
import { linkSkillsDir, detectSkillCollisions } from "./link/skills.js";

vi.mock("fs", async original => ({ ...await original<typeof import("fs")>() }));

describe("link", () => {
  describe("isVersionNewer", () => {
    it("returns false when no previous version", () => {
      expect(isVersionNewer("1.0.0")).toBe(false);
      expect(isVersionNewer("1.0.0", undefined)).toBe(false);
    });

    it("detects newer major version", () => {
      expect(isVersionNewer("2.0.0", "1.0.0")).toBe(true);
      expect(isVersionNewer("1.0.0", "2.0.0")).toBe(false);
    });

    it("detects newer minor version", () => {
      expect(isVersionNewer("1.2.0", "1.1.0")).toBe(true);
      expect(isVersionNewer("1.1.0", "1.2.0")).toBe(false);
    });

    it("detects newer patch version", () => {
      expect(isVersionNewer("1.0.2", "1.0.1")).toBe(true);
      expect(isVersionNewer("1.0.1", "1.0.2")).toBe(false);
    });

    it("returns false for equal versions", () => {
      expect(isVersionNewer("1.0.0", "1.0.0")).toBe(false);
    });

    it("release beats pre-release with same version", () => {
      expect(isVersionNewer("1.0.0", "1.0.0-rc.1")).toBe(true);
      expect(isVersionNewer("1.0.0-rc.1", "1.0.0")).toBe(false);
    });

    it("compares pre-release tags lexicographically", () => {
      expect(isVersionNewer("1.0.0-rc.2", "1.0.0-rc.1")).toBe(true);
      expect(isVersionNewer("1.0.0-rc.1", "1.0.0-rc.2")).toBe(false);
    });
  });

  describe("runLink integration", () => {
    let tmpRoot: string;
    let homeDir: string;
    let phrenPath: string;
    const origHome = process.env.HOME;
    const origUserProfile = process.env.USERPROFILE;
    const origProjectsDir = process.env.PROJECTS_DIR;

    let tmpCleanup: () => void;

    beforeEach(() => {
      ({ path: tmpRoot, cleanup: tmpCleanup } = makeTempDir("phren-link-test-"));
      homeDir = path.join(tmpRoot, "home");
      phrenPath = path.join(tmpRoot, "phren");

      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
      fs.mkdirSync(phrenPath, { recursive: true });

      process.env.HOME = homeDir;
      process.env.USERPROFILE = homeDir;
    });

    afterEach(() => {
      process.env.HOME = origHome;
      process.env.USERPROFILE = origUserProfile;
      process.env.PROJECTS_DIR = origProjectsDir;
      tmpCleanup();
    });

    function setupProfile(projects: string[]) {
      const profilesDir = path.join(phrenPath, "profiles");
      fs.mkdirSync(profilesDir, { recursive: true });
      fs.writeFileSync(
        path.join(profilesDir, "test.yaml"),
        yaml.dump({ name: "test", description: "Test profile", projects })
      );
    }

    it("displayName handles empty slug in rebuildMemory", async () => {
      // Create a profile with an empty-string project entry
      setupProfile(["valid-project"]);

      const projectDir = path.join(tmpRoot, "projects", "valid-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      // Create project files so rebuildMemory runs
      const phrenProject = path.join(phrenPath, "valid-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(
        path.join(phrenProject, "summary.md"),
        "**What:** A test project"
      );
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      // Check MEMORY.md was created with displayName output
      const projectKey = homeDir.replace(/[/\\:]/g, "-").replace(/^-/, "");
      const memoryFile = path.join(
        homeDir, ".claude", "projects", projectKey, "memory", "MEMORY.md"
      );
      expect(fs.existsSync(memoryFile)).toBe(true);
      const content = fs.readFileSync(memoryFile, "utf8");
      expect(content).toContain("Valid Project");
    });

    it("links a flat .md skill as <name>/SKILL.md, replacing an old flat link", async () => {
      setupProfile(["skill-project"]);

      const projectDir = path.join(tmpRoot, "projects", "skill-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      // Create project with skills
      const phrenProject = path.join(phrenPath, "skill-project");
      const skillsSrc = path.join(phrenProject, "skills");
      fs.mkdirSync(skillsSrc, { recursive: true });
      fs.writeFileSync(path.join(skillsSrc, "deploy.md"), "# Deploy skill");
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");
      // Claude Code never loaded links in this shape.
      const oldLink = path.join(projectDir, ".claude", "skills", "deploy.md");
      fs.mkdirSync(path.dirname(oldLink), { recursive: true });
      fs.symlinkSync(path.join(skillsSrc, "deploy.md"), oldLink);

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      const linkedSkill = path.join(projectDir, ".claude", "skills", "deploy", "SKILL.md");
      expect(fs.readlinkSync(linkedSkill)).toBe(path.join(skillsSrc, "deploy.md"));
      expect(fs.existsSync(oldLink)).toBe(false);
    });

    it("linkSkillsDir links subfolder/SKILL.md format", async () => {
      setupProfile(["subfolder-project"]);

      const projectDir = path.join(tmpRoot, "projects", "subfolder-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "subfolder-project");
      const skillsSrc = path.join(phrenProject, "skills", "my-skill");
      fs.mkdirSync(skillsSrc, { recursive: true });
      fs.writeFileSync(path.join(skillsSrc, "SKILL.md"), "# My Skill");
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      // Q69 fix: whole skill directory is symlinked, not just SKILL.md flattened to a .md file
      const linkedSkill = path.join(projectDir, ".claude", "skills", "my-skill");
      expect(fs.existsSync(linkedSkill)).toBe(true);
      expect(fs.readlinkSync(linkedSkill)).toBe(skillsSrc);
    });

    it("preserves existing regular files at destination", async () => {
      setupProfile(["sym-project"]);

      const projectDir = path.join(tmpRoot, "projects", "sym-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "sym-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Real content");

      // Create a user-owned file at destination
      const destClaude = path.join(projectDir, "AGENTS.md");
      fs.writeFileSync(destClaude, "stale");

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      expect(fs.lstatSync(destClaude).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(destClaude, "utf8")).toBe("stale");
    });

    it("preserves existing non-phren symlinks at destination", async () => {
      setupProfile(["sym-project"]);

      const projectDir = path.join(tmpRoot, "projects", "sym-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "sym-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Real content");

      const staleSource = path.join(tmpRoot, "stale.md");
      fs.writeFileSync(staleSource, "# Stale");
      const destClaude = path.join(projectDir, "AGENTS.md");
      fs.symlinkSync(staleSource, destClaude);

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      expect(fs.lstatSync(destClaude).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(destClaude, "utf8")).toBe("# Stale");
    });

    it("replaces existing phren-managed symlinks at destination", async () => {
      setupProfile(["managed-sym-project"]);

      const projectDir = path.join(tmpRoot, "projects", "managed-sym-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "managed-sym-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Real content");

      const oldManagedSource = path.join(phrenPath, "old-managed.md");
      fs.writeFileSync(oldManagedSource, "# Old managed");
      const destClaude = path.join(projectDir, "AGENTS.md");
      fs.symlinkSync(oldManagedSource, destClaude);

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      expect(fs.lstatSync(destClaude).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(destClaude, "utf8")).toBe("# Real content");
    });

    it("normalizes array mcpServers in Claude settings before linking project MCP entries", async () => {
      setupProfile(["mcp-project"]);

      const projectDir = path.join(tmpRoot, "projects", "mcp-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "mcp-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");
      fs.writeFileSync(
        path.join(phrenProject, "phren.project.yaml"),
        yaml.dump({
          mcpServers: {
            local: {
              command: "node",
              args: ["server.js"],
            },
          },
        })
      );

      const settingsPath = path.join(homeDir, ".claude", "settings.json");
      fs.writeFileSync(settingsPath, JSON.stringify({ mcpServers: [] }, null, 2));

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      expect(Array.isArray(settings.mcpServers)).toBe(false);
      expect(settings.mcpServers?.["phren__mcp-project__local"]?.command).toBe("node");
      expect(settings.mcpServers?.["phren__mcp-project__local"]?.args).toEqual(["server.js"]);
    });

    it.each([true, false])("requires a generated marker before replacing identical instructions (marked=%s)", async (marked) => {
      setupProfile(["identical-project"]);

      const projectDir = path.join(tmpRoot, "projects", "identical-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "identical-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      const content = (marked ? "<!-- phren:generated-agents -->\n" : "") + "# Same content";
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), content);

      const destClaude = path.join(projectDir, "AGENTS.md");
      fs.writeFileSync(destClaude, content);

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      expect(fs.lstatSync(destClaude).isSymbolicLink()).toBe(marked);
      expect(fs.readFileSync(destClaude, "utf8")).toBe(content);
      if (!marked) {
        const { sweepProjectMirrors } = await import("./init/teardown.js");
        sweepProjectMirrors(phrenPath);
        expect(fs.readFileSync(destClaude, "utf8")).toBe(content);
      }
    });

    it("skips repo mirrors for detached projects", async () => {
      setupProfile(["detached-project"]);

      const projectDir = path.join(tmpRoot, "projects", "detached-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "detached-project");
      fs.mkdirSync(path.join(phrenProject, "skills"), { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Phren CLAUDE");
      fs.writeFileSync(path.join(phrenProject, "FINDINGS.md"), "# Findings");
      fs.writeFileSync(path.join(phrenProject, "phren.project.yaml"), "ownership: detached\n");
      fs.writeFileSync(path.join(phrenProject, "skills", "deploy.md"), "# Deploy");

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      expect(fs.existsSync(path.join(projectDir, "AGENTS.md"))).toBe(false);
      expect(fs.existsSync(path.join(projectDir, "FINDINGS.md"))).toBe(false);
      expect(fs.existsSync(path.join(projectDir, ".claude", "skills", "deploy"))).toBe(false);
    });

    it("linkProject creates REFERENCE.md and FINDINGS.md symlinks", async () => {
      setupProfile(["kb-project"]);

      const projectDir = path.join(tmpRoot, "projects", "kb-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "kb-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");
      fs.writeFileSync(path.join(phrenProject, "REFERENCE.md"), "# Knowledge base");
      fs.writeFileSync(path.join(phrenProject, "FINDINGS.md"), "# Findings");

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      expect(fs.lstatSync(path.join(projectDir, "REFERENCE.md")).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(path.join(projectDir, "FINDINGS.md")).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(projectDir, "REFERENCE.md"), "utf8")).toBe("# Knowledge base");
    });

    it("linkProject handles CLAUDE-*.md split files", async () => {
      setupProfile(["split-project"]);

      const projectDir = path.join(tmpRoot, "projects", "split-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "split-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Main");
      fs.writeFileSync(path.join(phrenProject, "CLAUDE-testing.md"), "# Testing instructions");
      fs.writeFileSync(path.join(phrenProject, "CLAUDE-deploy.md"), "# Deploy instructions");

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      expect(fs.lstatSync(path.join(projectDir, "CLAUDE-testing.md")).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(path.join(projectDir, "CLAUDE-deploy.md")).isSymbolicLink()).toBe(true);
    });

    it("writes context file in default mode", async () => {
      setupProfile(["ctx-project"]);

      const projectDir = path.join(tmpRoot, "projects", "ctx-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "ctx-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");

      const realContextFile = path.join(homeDir, ".phren-context.md");
      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      expect(fs.existsSync(realContextFile)).toBe(true);
      const content = fs.readFileSync(realContextFile, "utf8");
      expect(content).toContain("phren-managed");
    });

    it("writes context file in debugging mode", async () => {
      setupProfile(["dbg-project"]);

      const projectDir = path.join(tmpRoot, "projects", "dbg-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "dbg-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");
      fs.writeFileSync(path.join(phrenProject, "FINDINGS.md"), "# FINDINGS\n\n## 2025-01-01\n\n- debug insight\n");

      const realContextFile = path.join(homeDir, ".phren-context.md");
      await runLink(phrenPath, { machine: "test-machine", profile: "test", task: "debugging" });

      const content = fs.readFileSync(realContextFile, "utf8");
      expect(content).toContain("debugging");
    });

    it("writes context file in planning mode", async () => {
      setupProfile(["plan-project"]);

      const projectDir = path.join(tmpRoot, "projects", "plan-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "plan-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");
      fs.writeFileSync(path.join(phrenProject, "summary.md"), "**What:** A planning test project\n");
      fs.writeFileSync(path.join(phrenProject, "tasks.md"), "# Task\n\n## Active\n\n- Important task\n");

      const realContextFile = path.join(homeDir, ".phren-context.md");
      await runLink(phrenPath, { machine: "test-machine", profile: "test", task: "planning" });

      const content = fs.readFileSync(realContextFile, "utf8");
      expect(content).toContain("planning");
    });

    it("writes context file in clean mode", async () => {
      setupProfile(["clean-project"]);

      const projectDir = path.join(tmpRoot, "projects", "clean-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "clean-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");

      const realContextFile = path.join(homeDir, ".phren-context.md");
      await runLink(phrenPath, { machine: "test-machine", profile: "test", task: "clean" });

      const content = fs.readFileSync(realContextFile, "utf8");
      expect(content).toContain("clean");
    });

    it.each(["foreign", "unknown", "replacement"])("leaves %s store memory and both sets of notes untouched", async owner => {
      const { rebuildMemory, readBackNativeMemory } = await import("./link/context.js");
      const { generatedRootMemoryPath } = await import("./init/teardown.js");
      const other = path.join(tmpRoot, "other");
      for (const store of [phrenPath, other]) {
        fs.mkdirSync(path.join(store, "demo"), { recursive: true });
        fs.writeFileSync(path.join(store, "demo/summary.md"), "**What:** " + store);
        fs.writeFileSync(path.join(store, "demo/native-notes.md"), store);
      }
      rebuildMemory(phrenPath, ["demo"]);
      readBackNativeMemory(phrenPath, ["demo"]);
      const file = path.join(path.dirname(generatedRootMemoryPath()), "MEMORY-demo.md");
      if (owner === "unknown") fs.writeFileSync(file, "# Demo\n## Notes\nprivate\n");
      const rootBefore = fs.readFileSync(generatedRootMemoryPath(), "utf8");
      const before = fs.readFileSync(file, "utf8");
      let destination = other;
      if (owner === "replacement") {
        fs.renameSync(phrenPath, phrenPath + "-old");
        fs.renameSync(other, phrenPath);
        destination = phrenPath;
      }
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        readBackNativeMemory(destination, ["demo"]);
        rebuildMemory(destination, ["demo"]);
        expect(fs.readFileSync(path.join(destination, "demo/native-notes.md"), "utf8")).toBe(other);
        expect(fs.readFileSync(file, "utf8")).toBe(before);
        expect(fs.readFileSync(generatedRootMemoryPath(), "utf8")).toBe(rootBefore);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("MEMORY-demo.md"));
      } finally { warn.mockRestore(); }
    });

    it.skipIf(process.platform === "win32")("updates memory through symlinks", async () => {
      const { rebuildMemory, readBackNativeMemory } = await import("./link/context.js");
      const { generatedRootMemoryPath } = await import("./init/teardown.js");
      const summary = path.join(phrenPath, "demo/summary.md");
      fs.mkdirSync(path.dirname(summary));
      fs.writeFileSync(summary, "**What:** original");
      rebuildMemory(phrenPath, ["demo"]);
      const root = generatedRootMemoryPath();
      const files = [root, path.join(path.dirname(root), "MEMORY-demo.md")];
      for (const file of files) {
        fs.renameSync(file, file + ".real");
        fs.symlinkSync(path.basename(file) + ".real", file);
      }
      fs.writeFileSync(summary, "**What:** updated");
      fs.writeFileSync(path.join(phrenPath, "demo/native-notes.md"), "remote");
      readBackNativeMemory(phrenPath, ["demo"]);
      rebuildMemory(phrenPath, ["demo"]);
      for (const file of files) {
        expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
        expect(fs.readFileSync(file + ".real", "utf8")).toContain("updated");
      }
      expect(fs.readFileSync(files[1] + ".real", "utf8")).toContain("remote");
    });

    it.skipIf(process.platform === "win32")("updates the backing file of a synced notes symlink", async () => {
      const { readBackNativeMemory, rebuildMemory } = await import("./link/context.js");
      const { generatedRootMemoryPath } = await import("./init/teardown.js");
      const project = path.join(phrenPath, "demo");
      fs.mkdirSync(project);
      fs.writeFileSync(path.join(project, "summary.md"), "Summary");
      const target = path.join(project, "native-notes.md");
      fs.writeFileSync(target + ".real", "");
      fs.symlinkSync("native-notes.md.real", target);
      rebuildMemory(phrenPath, ["demo"]);
      fs.appendFileSync(path.join(path.dirname(generatedRootMemoryPath()), "MEMORY-demo.md"), "local\n");
      readBackNativeMemory(phrenPath, ["demo"]);
      expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(target + ".real", "utf8")).toBe("local\n");
    });

    it.each(["managed", "assisted", "manual"] as const)("keeps repeated links stable in %s", async preset => {
      const { setManagementPresetPreference } = await import("./init/preferences.js");
      const { generatedRootMemoryPath } = await import("./init/teardown.js");
      setupProfile(["demo"]);
      const project = path.join(phrenPath, "demo");
      fs.mkdirSync(project);
      fs.writeFileSync(path.join(project, "summary.md"), "Summary");
      const file = path.join(path.dirname(generatedRootMemoryPath()), "MEMORY-demo.md");
      const target = path.join(project, "native-notes.md");
      const link = () => runLink(phrenPath, { machine: "test-machine", profile: "test" });
      await link();
      fs.appendFileSync(file, "base\n");
      await link();
      setManagementPresetPreference(phrenPath, preset);
      fs.appendFileSync(target, "remote\n");
      fs.appendFileSync(file, "local\n");
      const snapshot = () => [target, file].map(name => [fs.readFileSync(name, "utf8"), fs.statSync(name).mtimeMs]);
      await link();
      const first = snapshot();
      await link();
      expect(snapshot()).toEqual(first);
      const expected = preset === "managed" ? "base\nremote\nlocal\n" : "base\nlocal\n";
      expect(first[0][0]).toBe(expected);
      expect(first[1][0]).toContain(expected);
    });

    it("keeps remote notes when another home links an unchanged copy or edits concurrently", async () => {
      const { claudeProjectKey, readBackNativeMemory, rebuildMemory } = await import("./link/context.js");
      const project = path.join(phrenPath, "demo");
      fs.mkdirSync(project);
      fs.writeFileSync(path.join(project, "summary.md"), "Summary");
      const target = path.join(project, "native-notes.md");
      function link(home: string, edit = "") {
        process.env.HOME = process.env.USERPROFILE = path.join(tmpRoot, home);
        const file = path.join(process.env.HOME, ".claude", "projects", claudeProjectKey(), "memory", "MEMORY-demo.md");
        if (!fs.existsSync(file)) rebuildMemory(phrenPath, ["demo"]);
        if (edit) fs.appendFileSync(file, edit);
        readBackNativeMemory(phrenPath, ["demo"]);
        rebuildMemory(phrenPath, ["demo"]);
        return fs.readFileSync(file, "utf8");
      }
      link("first", "base\n");
      link("second", "base\n");
      link("first", "decision\n");
      const local = link("second");
      expect(fs.readFileSync(target, "utf8")).toBe("base\ndecision\n");
      expect(local).toContain("base\ndecision");
      link("first", "remote\n");
      link("second", "local\n");
      expect(fs.readFileSync(target, "utf8")).toContain("remote");
      expect(fs.readFileSync(target, "utf8")).toContain("local");
      expect(fs.readFileSync(target, "utf8")).toBe("base\ndecision\nremote\nlocal\n");
      // A rewrite has no verified common prefix. Keep both files for manual repair.
      fs.writeFileSync(target, "rewritten\n");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(link("second", "more\n")).toContain("base\ndecision\nremote\nlocal\nmore\n");
        expect(fs.readFileSync(target, "utf8")).toBe("rewritten\n");
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("Reconcile both files"));
      } finally { warn.mockRestore(); }
    });

    it.each(["root", "summary", "legacy", "teardown"])("preserves user memory on a partial %s write", async kind => {
      const { rebuildMemory } = await import("./link/context.js");
      const { generatedRootMemoryPath, removeGeneratedHomeFiles } = await import("./init/teardown.js");
      const summary = path.join(phrenPath, "demo", "summary.md");
      fs.mkdirSync(path.dirname(summary));
      fs.writeFileSync(summary, "**What:** original");
      rebuildMemory(phrenPath, ["demo"]);
      const root = generatedRootMemoryPath();
      const file = kind === "root" || kind === "teardown" ? root : path.join(path.dirname(root), "MEMORY-demo.md");
      if (kind === "legacy") fs.writeFileSync(file, fs.readFileSync(file, "utf8").split("\n")[0] + "\n# Legacy\n");
      fs.appendFileSync(file, "\nPersonal notes\n");
      fs.chmodSync(file, 0o600);
      const original = fs.readFileSync(file);
      const written = fs.realpathSync(file);
      fs.writeFileSync(summary, "**What:** updated");
      const write = fs.writeFileSync;
      const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((target, data, options) => {
        if ([file, written].some(name => target === name || String(target).startsWith(name + ".tmp-"))) {
          write(target, "partial");
          throw Object.assign(new Error("full"), { code: "ENOSPC" });
        }
        write(target, data, options);
      });
      const update = () => kind === "teardown" ? removeGeneratedHomeFiles() : rebuildMemory(phrenPath, ["demo"]);
      try {
        if (kind === "teardown") expect(update()).toEqual([]);
        else expect(update).toThrow("full");
        expect(fs.readFileSync(file)).toEqual(original);
      } finally { spy.mockRestore(); }
      update();
      expect(fs.readFileSync(file, "utf8")).toContain("Personal notes");
      if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });

    it("rebuildMemory creates per-project MEMORY files", async () => {
      setupProfile(["mem-project"]);

      const projectDir = path.join(tmpRoot, "projects", "mem-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "mem-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");
      fs.writeFileSync(path.join(phrenProject, "summary.md"), "**What:** A memory test project\n");

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      const projectKey = homeDir.replace(/[/\\:]/g, "-").replace(/^-/, "");
      const memDir = path.join(homeDir, ".claude", "projects", projectKey, "memory");
      const perProject = path.join(memDir, "MEMORY-mem-project.md");
      expect(fs.existsSync(perProject)).toBe(true);
      const content = fs.readFileSync(perProject, "utf8");
      expect(content).toContain("Mem Project");
      expect(content).toContain("memory test project");
    });

    it("rebuildMemory preserves notes before and after the managed projects block", async () => {
      setupProfile(["preserve-project"]);

      const projectDir = path.join(tmpRoot, "projects", "preserve-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "preserve-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");
      fs.writeFileSync(path.join(phrenProject, "summary.md"), "**What:** Preserve project\n");

      // Pre-populate MEMORY.md with custom header
      const projectKey = homeDir.replace(/[/\\:]/g, "-").replace(/^-/, "");
      const memDir = path.join(homeDir, ".claude", "projects", projectKey, "memory");
      fs.mkdirSync(memDir, { recursive: true });
      fs.writeFileSync(
        path.join(memDir, "MEMORY.md"),
        "# Custom Header\n\nMy custom notes here.\n\n<!-- phren:projects:start -->\nold data\n<!-- phren:projects:end -->\n\n## Owner footer\nKeep this too.\n"
      );

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      const content = fs.readFileSync(path.join(memDir, "MEMORY.md"), "utf8");
      expect(content).toContain("# Custom Header");
      expect(content).toContain("My custom notes here");
      expect(content).toContain("Preserve Project");
      expect(content.endsWith("\n\n## Owner footer\nKeep this too.\n")).toBe(true);
      expect(content).not.toContain("old data");
      await runLink(phrenPath, { machine: "test-machine", profile: "test" });
      expect(fs.readFileSync(path.join(memDir, "MEMORY.md"), "utf8")).toBe(content);
    });

    it.each([
      ["unmarked notes", "# My memory\n\nDo not lose this note.", true],
      ["missing end marker", "# My memory\n<!-- phren:projects:start -->\nKeep this ambiguous content.\n", false],
      ["missing start marker", "# My memory\n<!-- phren:projects:end -->\nKeep this ambiguous content.\n", false],
      ["reversed markers", "<!-- phren:projects:end -->\nKeep this.\n<!-- phren:projects:start -->", false],
    ])("rebuildMemory preserves %s", async (_label, existing, addBlock) => {
      const { rebuildMemory } = await import("./link/context.js");
      fs.mkdirSync(path.join(phrenPath, "notes-project"), { recursive: true });
      fs.writeFileSync(path.join(phrenPath, "notes-project", "summary.md"), "**What:** Current summary\n");
      const projectKey = homeDir.replace(/[/\\:]/g, "-").replace(/^-/, "");
      const memDir = path.join(homeDir, ".claude", "projects", projectKey, "memory");
      fs.mkdirSync(memDir, { recursive: true });
      const memory = path.join(memDir, "MEMORY.md");
      fs.writeFileSync(memory, existing);

      rebuildMemory(phrenPath, ["notes-project"]);
      const updated = fs.readFileSync(memory, "utf8");
      if (addBlock) {
        expect(updated.startsWith(existing + "\n\n")).toBe(true);
        expect(updated).toContain("| Notes Project | Current summary | MEMORY-notes-project.md |");
      } else {
        expect(updated).toBe(existing);
      }
      rebuildMemory(phrenPath, ["notes-project"]);
      expect(fs.readFileSync(memory, "utf8")).toBe(updated);
    });

    it("skips projects not found on disk", async () => {
      setupProfile(["missing-project"]);

      // Do NOT create the project directory on disk
      const phrenProject = path.join(phrenPath, "missing-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");

      // Should not throw, just skip
      await runLink(phrenPath, { machine: "test-machine", profile: "test" });
    });

    it("handles multiple projects in profile", async () => {
      setupProfile(["proj-a", "proj-b"]);

      for (const name of ["proj-a", "proj-b"]) {
        const projectDir = path.join(tmpRoot, "projects", name);
        fs.mkdirSync(projectDir, { recursive: true });

        const phrenProject = path.join(phrenPath, name);
        fs.mkdirSync(phrenProject, { recursive: true });
        fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), `# ${name}`);
        fs.writeFileSync(path.join(phrenProject, "summary.md"), `**What:** ${name} project\n`);
      }
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      // Both projects should have symlinks
      for (const name of ["proj-a", "proj-b"]) {
        const dest = path.join(tmpRoot, "projects", name, "AGENTS.md");
        expect(fs.lstatSync(dest).isSymbolicLink()).toBe(true);
      }

      // MEMORY.md should list both
      const projectKey = homeDir.replace(/[/\\:]/g, "-").replace(/^-/, "");
      const memFile = path.join(homeDir, ".claude", "projects", projectKey, "memory", "MEMORY.md");
      const content = fs.readFileSync(memFile, "utf8");
      expect(content).toContain("Proj A");
      expect(content).toContain("Proj B");
    });

    it("allTools option configures for copilot/cursor/codex", async () => {
      setupProfile(["tool-project"]);

      const projectDir = path.join(tmpRoot, "projects", "tool-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "tool-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Tool project");

      await runLink(phrenPath, { machine: "test-machine", profile: "test", allTools: true });

      // With allTools, should create AGENTS.md (codex link)
      const agentsMd = path.join(projectDir, "AGENTS.md");
      expect(fs.existsSync(agentsMd)).toBe(true);
    });

    it("allTools preserves an existing user-owned AGENTS.md", async () => {
      setupProfile(["tool-project"]);

      const projectDir = path.join(tmpRoot, "projects", "tool-project");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");
      fs.writeFileSync(path.join(projectDir, "AGENTS.md"), "local instructions");

      const phrenProject = path.join(phrenPath, "tool-project");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Tool project");

      await runLink(phrenPath, { machine: "test-machine", profile: "test", allTools: true });

      expect(fs.lstatSync(path.join(projectDir, "AGENTS.md")).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(projectDir, "AGENTS.md"), "utf8")).toBe("local instructions");
    });

    it("writes phren.SKILL.md during link", async () => {
      setupProfile(["skill-test"]);

      const projectDir = path.join(tmpRoot, "projects", "skill-test");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "skill-test");
      fs.mkdirSync(phrenProject, { recursive: true });
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");

      await runLink(phrenPath, { machine: "test-machine", profile: "test" });

      const skillFile = path.join(phrenPath, "phren.SKILL.md");
      expect(fs.existsSync(skillFile)).toBe(true);
      const content = fs.readFileSync(skillFile, "utf8");
      expect(content).toContain("phren");
      expect(content).toContain("hooks:");
      expect(content).toContain(`npx -y ${PACKAGE_NAME}@`);
      expect(content).not.toContain(tmpRoot);
      expect(content).not.toContain(".npm/_npx");
    });

    it("mirrors resolved global plus project skills and canonical AGENTS.md", async () => {
      setupProfile(["skill-test"]);

      const projectDir = path.join(tmpRoot, "projects", "skill-test");
      fs.mkdirSync(projectDir, { recursive: true });
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");

      const phrenProject = path.join(phrenPath, "skill-test");
      fs.mkdirSync(path.join(phrenPath, "global", "skills"), { recursive: true });
      fs.mkdirSync(path.join(phrenProject, "skills"), { recursive: true });
      fs.writeFileSync(path.join(phrenPath, "global", "skills", "humanize.md"), "---\nname: humanize\ndescription: global\n---\nbody\n");
      fs.writeFileSync(path.join(phrenProject, "skills", "verify.md"), "---\nname: verify\ndescription: local\n---\nbody\n");
      fs.writeFileSync(path.join(phrenProject, "AGENTS.md"), "# Test");

      await runLink(phrenPath, { machine: "test-machine", profile: "test", allTools: true });

      const projectMirror = path.join(projectDir, ".claude", "skills");
      const manifestPath = path.join(projectDir, ".claude", "skill-manifest.json");
      const agentsPath = path.join(projectDir, "AGENTS.md");
      expect(fs.lstatSync(path.join(projectMirror, "humanize", "SKILL.md")).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(path.join(projectMirror, "verify", "SKILL.md")).isSymbolicLink()).toBe(true);
      expect(JSON.parse(fs.readFileSync(manifestPath, "utf8")).skills.some((skill: { name: string; source: string }) => skill.name === "humanize" && skill.source === "global")).toBe(true);
      expect(fs.lstatSync(agentsPath).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(agentsPath, "utf8")).toBe("# Test");
    });

    it("throws when profile has no projects", async () => {
      setupProfile([]);

      await expect(
        runLink(phrenPath, { machine: "test-machine", profile: "test" })
      ).rejects.toThrow("has no projects");
    });

    it("throws when profile not found", async () => {
      await expect(
        runLink(phrenPath, { machine: "test-machine", profile: "nonexistent" })
      ).rejects.toThrow("not found");
    });
  });

  describe("runDoctor", () => {
    let tmpRoot: string;
    let phrenPath: string;
    const origHome = process.env.HOME;
    const origUserProfile = process.env.USERPROFILE;
    const origProjectsDir = process.env.PROJECTS_DIR;

    let tmpCleanup: () => void;

    beforeEach(() => {
      ({ path: tmpRoot, cleanup: tmpCleanup } = makeTempDir("phren-doctor-test-"));
      phrenPath = path.join(tmpRoot, "phren");
      fs.mkdirSync(phrenPath, { recursive: true });

      // Sandbox HOME so doctor --fix doesn't clobber the real ~/.claude/CLAUDE.md symlink
      process.env.HOME = tmpRoot;
      delete process.env.USERPROFILE;
      fs.mkdirSync(path.join(tmpRoot, ".claude"), { recursive: true });

      // Create minimal governance
      const govDir = path.join(phrenPath, ".config");
      fs.mkdirSync(govDir, { recursive: true });
      fs.writeFileSync(
        path.join(govDir, "access-control.json"),
        JSON.stringify({ admins: ["test"], maintainers: [], contributors: [], viewers: [] })
      );
    });

    afterEach(() => {
      process.env.HOME = origHome;
      process.env.USERPROFILE = origUserProfile;
      process.env.PROJECTS_DIR = origProjectsDir;
      tmpCleanup();
    });

    it("returns a DoctorResult carrying the core checks", async () => {
      const result = await runDoctor(phrenPath);
      expect(result).toHaveProperty("ok");
      const names = result.checks.map(c => c.name);
      for (const name of ["machine-registered", "fts-index", "claude-hooks", "lifecycle-hooks", "runtime-health-file"]) {
        expect(names, name).toContain(name);
      }
    });

    it("accepts a new health file before the first hooks but reports a failed save", async () => {
      const dir = path.join(phrenPath, ".runtime");
      fs.mkdirSync(dir, { recursive: true });
      const health = path.join(dir, "runtime-health.json");
      fs.writeFileSync(health, '{"schemaVersion":1}');
      const fresh = await runDoctor(phrenPath);
      for (const name of ["runtime-health-file", "runtime-auto-save", "runtime-prompt"]) {
        expect(fresh.checks.find(check => check.name === name)?.ok, name).toBe(true);
      }
      fs.writeFileSync(health, JSON.stringify({ lastAutoSave: { status: "failed" } }));
      const failed = await runDoctor(phrenPath);
      expect(failed.checks.find(check => check.name === "runtime-auto-save")?.ok).toBe(false);
    });

    it("does not dial a remote the caller has just fetched from", async () => {
      execFileSync("git", ["init", "-q", phrenPath]);
      execFileSync("git", ["-C", phrenPath, "remote", "add", "origin", path.join(tmpRoot, "gone.git")]);
      const remote = async (known?: { remoteReachable?: boolean }) =>
        (await runDoctor(phrenPath, false, false, undefined, known)).checks.find(c => c.name === "git-remote")!.detail;
      const asked = await remote();
      const told = await remote({ remoteReachable: true });
      expect(told).toBe(`origin=${path.join(tmpRoot, "gone.git")}`);
      expect(asked).not.toBe(told);
    });

    it("does not require project symlinks for detached projects", async () => {
      const profilesDir = path.join(phrenPath, "profiles");
      fs.mkdirSync(profilesDir, { recursive: true });
      fs.writeFileSync(
        path.join(profilesDir, "test.yaml"),
        yaml.dump({ name: "test", description: "Test", projects: ["detached-proj"] })
      );
      fs.writeFileSync(path.join(phrenPath, "machines.yaml"), `${getMachineName()}: test\n`);

      const projDir = path.join(phrenPath, "detached-proj");
      fs.mkdirSync(projDir, { recursive: true });
      fs.writeFileSync(path.join(projDir, "AGENTS.md"), "# Detached\n");
      fs.writeFileSync(path.join(projDir, "phren.project.yaml"), "ownership: detached\n");

      const result = await runDoctor(phrenPath);
      const ownershipCheck = result.checks.find(c => c.name === "ownership:detached-proj");
      const symlinkCheck = result.checks.find(c => c.name === "symlink:detached-proj/AGENTS.md");
      expect(ownershipCheck?.ok).toBe(true);
      expect(ownershipCheck?.detail).toContain("detached");
      expect(symlinkCheck).toBeUndefined();
    });

    it("checkData flag adds governance file validation", async () => {
      const result = await runDoctor(phrenPath, false, true);
      const govChecks = result.checks.filter(c => c.name.startsWith("data:governance:"));
      expect(govChecks.length).toBeGreaterThan(0);
    });

    it("checkData detects invalid governance JSON", async () => {
      fs.writeFileSync(
        path.join(phrenPath, ".config", "retention-policy.json"),
        "{ invalid json"
      );
      const result = await runDoctor(phrenPath, false, true);
      const policyCheck = result.checks.find(c => c.name === "data:governance:retention-policy.json");
      expect(policyCheck).toBeDefined();
      expect(policyCheck!.ok).toBe(false);
    });





    it("checkData validates findings format", async () => {
      const profilesDir = path.join(phrenPath, "profiles");
      fs.mkdirSync(profilesDir, { recursive: true });
      fs.writeFileSync(
        path.join(profilesDir, "test.yaml"),
        yaml.dump({ name: "test", description: "Test", projects: ["learn-proj"] })
      );
      fs.writeFileSync(
        path.join(phrenPath, "machines.yaml"),
        `${getMachineName()}: test\n`
      );

      const projDir = path.join(phrenPath, "learn-proj");
      fs.mkdirSync(projDir, { recursive: true });
      fs.writeFileSync(
        path.join(projDir, "FINDINGS.md"),
        "# learn-proj FINDINGS\n\n## 2025-01-01\n\n- An insight\n"
      );

      const result = await runDoctor(phrenPath, false, true);
      const findingsCheck = result.checks.find(c => c.name === "data:findings:learn-proj");
      expect(findingsCheck).toBeDefined();
      expect(findingsCheck!.ok).toBe(true);
    });

    it("returns machine and profile in result", async () => {
      const result = await runDoctor(phrenPath);
      expect(result.machine).toBeDefined();
      expect(typeof result.machine).toBe("string");
    });

    it("treats missing git origin as local-only info instead of failure", async () => {
      execFileSync("git", ["init"], { cwd: phrenPath, stdio: "ignore" });
      const result = await runDoctor(phrenPath);
      const remoteCheck = result.checks.find((c) => c.name === "git-remote");
      expect(remoteCheck).toBeDefined();
      expect(remoteCheck!.ok).toBe(true);
      expect(remoteCheck!.detail).toContain("no remote configured");
    });

    it("doctor --fix applies baseline repair even when relink is blocked", async () => {
      const profilesDir = path.join(phrenPath, "profiles");
      fs.mkdirSync(profilesDir, { recursive: true });
      fs.writeFileSync(
        path.join(profilesDir, "default.yaml"),
        "name: default\ndescription: Default profile\nprojects:\n  - global\n  - my-api\n  - my-frontend\n",
      );

      const result = await runDoctor(phrenPath, true);
      const baseline = result.checks.find((c) => c.name === "baseline-repair");
      const selfHeal = result.checks.find((c) => c.name === "self-heal");
      expect(baseline?.ok).toBe(true);
      expect(baseline?.detail).toContain("legacy sample profile entries");
      expect(selfHeal?.ok).toBe(false);
      const repairedProfile = fs.readFileSync(path.join(profilesDir, "default.yaml"), "utf8");
      expect(repairedProfile).not.toContain("my-api");
      expect(repairedProfile).not.toContain("my-frontend");
      expect(fs.existsSync(path.join(phrenPath, ".runtime"))).toBe(true);
      expect(fs.existsSync(path.join(phrenPath, ".config"))).toBe(true);
    });

    it("links, diagnoses and repairs only the machine's checkout", async ({ onTestFinished }) => {
      vi.stubEnv("PHREN_PATH", phrenPath);
      onTestFinished(() => { vi.unstubAllEnvs(); });
      const old = path.join(tmpRoot, "old");
      const current = path.join(tmpRoot, "current");
      const source = path.join(phrenPath, "demo");
      const machine = getMachineName();
      for (const dir of [old, current, path.join(source, "skills"), path.join(phrenPath, "profiles")]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(path.join(phrenPath, "profiles/test.yaml"), yaml.dump({ name: "test", projects: ["demo"] }));
      fs.writeFileSync(path.join(phrenPath, "machines.yaml"), yaml.dump({ [machine]: "test" }));
      fs.writeFileSync(path.join(source, "phren.project.yaml"), yaml.dump({
        ownership: "phren-managed", sourcePath: old, sourcePaths: { [machine]: current },
      }));
      fs.writeFileSync(path.join(source, "AGENTS.md"), "# Demo");
      fs.writeFileSync(path.join(source, "FINDINGS.md"), "# Findings");
      fs.writeFileSync(path.join(source, "skills/verify.md"), "---\nname: verify\ndescription: local\n---\nbody\n");
      await runLink(phrenPath, { machine, profile: "test" });
      for (const file of ["AGENTS.md", "FINDINGS.md"]) fs.unlinkSync(path.join(current, file));
      fs.rmSync(path.join(current, ".claude"), { recursive: true });
      const check = async () => (await runDoctor(phrenPath)).checks.find(c => c.name === "symlink:demo/FINDINGS.md");
      expect((await check())?.ok).toBe(false);
      repairMissingRepoLinks(phrenPath);
      expect((await check())?.ok).toBe(true);
      for (const file of ["AGENTS.md", "FINDINGS.md", ".claude/skills/verify/SKILL.md"]) {
        expect(fs.lstatSync(path.join(current, file)).isSymbolicLink()).toBe(true);
      }
      expect(fs.readdirSync(old)).toEqual([]);
    });

    it("doctor --fix restores deleted repo links and reports the repaired state", async () => {
      process.env.PROJECTS_DIR = path.join(tmpRoot, "projects");
      const repo = path.join(process.env.PROJECTS_DIR, "demo");
      const source = path.join(phrenPath, "demo");
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(path.join(source, "skills"), { recursive: true });
      fs.mkdirSync(path.join(phrenPath, "profiles"));
      fs.writeFileSync(path.join(phrenPath, "profiles/test.yaml"), yaml.dump({ name: "test", projects: ["demo"] }));
      fs.writeFileSync(path.join(phrenPath, "machines.yaml"), `${getMachineName()}: test\n`);
      fs.writeFileSync(path.join(source, "AGENTS.md"), "# Demo");
      fs.writeFileSync(path.join(source, "skills/verify.md"), "---\nname: verify\ndescription: local\n---\nbody\n");
      await runLink(phrenPath, { machine: getMachineName(), profile: "test" });
      const agents = path.join(repo, "AGENTS.md");
      const skill = path.join(repo, ".claude/skills/verify/SKILL.md");
      fs.unlinkSync(agents);
      fs.rmSync(path.join(repo, ".claude"), { recursive: true });
      const result = await runDoctor(phrenPath, true);
      expect(fs.lstatSync(agents).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(skill).isSymbolicLink()).toBe(true);
      expect(result.checks.filter(c => c.name.includes(":demo") && !c.ok)).toEqual([]);

      fs.unlinkSync(agents);
      fs.unlinkSync(skill);
      repairMissingRepoLinks(phrenPath);
      expect(fs.lstatSync(agents).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(skill).isSymbolicLink()).toBe(true);

      fs.unlinkSync(agents);
      fs.writeFileSync(agents, "repo instructions");
      fs.rmSync(path.join(repo, ".claude"), { recursive: true });
      repairMissingRepoLinks(phrenPath);
      expect(fs.readFileSync(agents, "utf8")).toBe("repo instructions");
      expect(fs.existsSync(path.join(repo, ".claude/skill-commands.json"))).toBe(true);
      expect(fs.existsSync(path.join(repo, ".claude/skill-manifest.json"))).toBe(true);

      fs.writeFileSync(path.join(source, "phren.project.yaml"), "ownership: detached\n");
      fs.unlinkSync(agents);
      repairMissingRepoLinks(phrenPath);
      expect(fs.existsSync(agents)).toBe(false);
    });

    it("doctor --fix reports the Codex hooks config its relink wrote", async () => {
      const profilesDir = path.join(phrenPath, "profiles");
      fs.mkdirSync(profilesDir, { recursive: true });
      fs.writeFileSync(path.join(profilesDir, "test.yaml"), yaml.dump({ name: "test", description: "T", projects: ["cproj"] }));
      fs.writeFileSync(path.join(phrenPath, "machines.yaml"), `${getMachineName()}: test\n`);
      fs.mkdirSync(path.join(phrenPath, "cproj"), { recursive: true });
      fs.writeFileSync(path.join(phrenPath, "cproj", "phren.project.yaml"), "ownership: detached\n");
      fs.mkdirSync(path.join(tmpRoot, ".codex"), { recursive: true });

      const result = await runDoctor(phrenPath, true);
      expect(result.checks.find((c) => c.name === "self-heal")?.ok).toBe(true);
      expect(fs.existsSync(path.join(phrenPath, "codex.json"))).toBe(true);
      expect(result.checks.find((c) => c.name === "codex-hooks")?.ok).toBe(true);
    });




  });

  describe("skill frontmatter validation (#294, #298)", () => {
    it("parses valid frontmatter", () => {
      const content = "---\nname: test\ndescription: A test skill\n---\n# Body";
      const { frontmatter, body } = parseSkillFrontmatter(content);
      expect(frontmatter).toEqual({ name: "test", description: "A test skill" });
      expect(body).toBe("# Body");
    });

    it("returns null for missing frontmatter", () => {
      const { frontmatter } = parseSkillFrontmatter("# No frontmatter");
      expect(frontmatter).toBeNull();
    });

    it("returns null for malformed YAML", () => {
      const { frontmatter } = parseSkillFrontmatter("---\n: bad: yaml: here\n---\n");
      expect(frontmatter).toBeNull();
    });

    it("validates required fields", () => {
      const result = validateSkillFrontmatter("---\nname: test\n---\n");
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('missing required field "description"');
    });

    it("validates name is required", () => {
      const result = validateSkillFrontmatter("---\ndescription: desc\n---\n");
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('missing required field "name"');
    });

    it("accepts valid skill with all fields", () => {
      const content = "---\nname: sync\ndescription: Sync stuff\ndependencies:\n  - git\n---\n# Sync";
      const result = validateSkillFrontmatter(content);
      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.frontmatter?.name).toBe("sync");
      expect(result.frontmatter?.dependencies).toEqual(["git"]);
    });

    it("rejects non-array dependencies", () => {
      const content = "---\nname: test\ndescription: desc\ndependencies: git\n---\n";
      const result = validateSkillFrontmatter(content);
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toContain('"dependencies" must be an array');
    });

    it("rejects non-string dependency entries", () => {
      const content = "---\nname: test\ndescription: desc\ndependencies:\n  - 123\n---\n";
      const result = validateSkillFrontmatter(content);
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toContain('"dependencies" entries must be strings');
    });

    it("rejects non-object hooks", () => {
      const content = "---\nname: test\ndescription: desc\nhooks: bad\n---\n";
      const result = validateSkillFrontmatter(content);
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toContain('"hooks" must be an object');
    });

    it("includes file path prefix in errors", () => {
      const result = validateSkillFrontmatter("---\nname: test\n---\n", "/path/to/SKILL.md");
      expect(result.errors[0]).toMatch(/^\/path\/to\/SKILL\.md: /);
    });

    it("validates a directory of skills", () => {
      const tmp = makeTempDir("skill-val-");
      try {
        const validSkill = path.join(tmp.path, "sync");
        fs.mkdirSync(validSkill);
        fs.writeFileSync(path.join(validSkill, "SKILL.md"), "---\nname: sync\ndescription: Sync\n---\n");

        const invalidSkill = path.join(tmp.path, "bad");
        fs.mkdirSync(invalidSkill);
        fs.writeFileSync(path.join(invalidSkill, "SKILL.md"), "---\nname: bad\n---\n");

        const results = validateSkillsDir(tmp.path);
        expect(results).toHaveLength(2);
        expect(results.filter(r => r.valid)).toHaveLength(1);
        expect(results.filter(r => !r.valid)).toHaveLength(1);
      } finally {
        tmp.cleanup();
      }
    });

    it("handles flat .md skill files in directory", () => {
      const tmp = makeTempDir("skill-val-");
      try {
        fs.writeFileSync(path.join(tmp.path, "flat.md"), "---\nname: flat\ndescription: A flat skill\n---\n# Flat");
        const results = validateSkillsDir(tmp.path);
        expect(results).toHaveLength(1);
        expect(results[0].valid).toBe(true);
      } finally {
        tmp.cleanup();
      }
    });

    it("returns empty for nonexistent directory", () => {
      expect(validateSkillsDir("/nonexistent/path")).toEqual([]);
    });
  });

  describe("readSkillManifestHooks (#297)", () => {
    it("returns null when no manifest exists", () => {
      const tmp = makeTempDir("manifest-");
      try {
        expect(readSkillManifestHooks(tmp.path)).toBeNull();
      } finally {
        tmp.cleanup();
      }
    });

    it("reads hooks from a valid manifest", () => {
      const tmp = makeTempDir("manifest-");
      try {
        const manifest = `---
name: phren
description: Memory for AI agents
hooks:
  SessionStart:
    - hooks:
        - type: command
          command: "node /path/to/hook-session-start"
  UserPromptSubmit:
    - hooks:
        - type: command
          command: "node /path/to/hook-prompt"
  Stop:
    - hooks:
        - type: command
          command: "node /path/to/hook-stop"
---
# phren
`;
        fs.writeFileSync(path.join(tmp.path, "phren.SKILL.md"), manifest);
        const hooks = readSkillManifestHooks(tmp.path);
        expect(hooks).not.toBeNull();
        expect(hooks!.SessionStart).toBe("node /path/to/hook-session-start");
        expect(hooks!.UserPromptSubmit).toBe("node /path/to/hook-prompt");
        expect(hooks!.Stop).toBe("node /path/to/hook-stop");
      } finally {
        tmp.cleanup();
      }
    });

    it("returns null for manifest without hooks", () => {
      const tmp = makeTempDir("manifest-");
      try {
        fs.writeFileSync(path.join(tmp.path, "phren.SKILL.md"), "---\nname: phren\ndescription: test\n---\n");
        expect(readSkillManifestHooks(tmp.path)).toBeNull();
      } finally {
        tmp.cleanup();
      }
    });
  });

  describe("file checksums", () => {
    let tmp: ReturnType<typeof makeTempDir>;
    let phren: string;

    beforeEach(() => {
      tmp = makeTempDir("phren-checksum-test-");
      phren = tmp.path;
      fs.mkdirSync(path.join(phren, "testproj"), { recursive: true });
      fs.mkdirSync(path.join(phren, ".config"), { recursive: true });
      fs.writeFileSync(path.join(phren, "testproj", "FINDINGS.md"), "# FINDINGS\n\n- Test finding\n");
      fs.writeFileSync(path.join(phren, "testproj", "tasks.md"), "# task\n\n## Queue\n\n- Item\n");
    });

    afterEach(() => { tmp.cleanup(); });

    it("updateFileChecksums creates checksum store", () => {
      const result = updateFileChecksums(phren);
      expect(result.updated).toBe(1);
      const storePath = path.join(phren, ".config", "file-checksums.json");
      expect(fs.existsSync(storePath)).toBe(true);
      const store = JSON.parse(fs.readFileSync(storePath, "utf8"));
      expect(store["testproj/FINDINGS.md"]).toBeDefined();
      expect(store["testproj/FINDINGS.md"].sha256).toMatch(/^[a-f0-9]{64}$/);
    });

    it("verifyFileChecksums returns ok for unchanged files", () => {
      updateFileChecksums(phren);
      const results = verifyFileChecksums(phren);
      expect(results.every((r) => r.status === "ok")).toBe(true);
    });

    it("verifyFileChecksums detects modified files", () => {
      updateFileChecksums(phren);
      fs.writeFileSync(path.join(phren, "testproj", "FINDINGS.md"), "# FINDINGS\n\n- Modified\n");
      const results = verifyFileChecksums(phren);
      const findings = results.find((r) => r.file.includes("FINDINGS"));
      expect(findings?.status).toBe("mismatch");
    });

    it("verifyFileChecksums detects deleted files", () => {
      updateFileChecksums(phren);
      fs.unlinkSync(path.join(phren, "testproj", "FINDINGS.md"));
      const results = verifyFileChecksums(phren);
      const findings = results.find((r) => r.file.includes("FINDINGS"));
      expect(findings?.status).toBe("missing");
    });
  });

  describe("skill collision detection", () => {
    let tmpRoot: string;
    let srcDir: string;
    let destDir: string;
    let managedRoot: string;
    let tmpCleanup: () => void;

    beforeEach(() => {
      ({ path: tmpRoot, cleanup: tmpCleanup } = makeTempDir("phren-collision-test-"));
      srcDir = path.join(tmpRoot, "phren", "myproject", "skills");
      destDir = path.join(tmpRoot, "project", ".claude", "skills");
      managedRoot = path.join(tmpRoot, "phren");
      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(destDir, { recursive: true });
    });

    afterEach(() => {
      tmpCleanup();
    });

    it("linkSkillsDir skips flat skill when user file exists at destination", () => {
      fs.writeFileSync(path.join(srcDir, "deploy.md"), "# Deploy");
      // User's own skill already at dest — not a symlink
      fs.writeFileSync(path.join(destDir, "deploy.md"), "# My custom deploy");

      const symlinkFile = (src: string, dest: string) => {
        fs.symlinkSync(src, dest);
        return true;
      };

      const collisions = linkSkillsDir(srcDir, destDir, managedRoot, symlinkFile);

      expect(collisions).toHaveLength(1);
      expect(collisions[0].skillName).toBe("deploy");
      expect(collisions[0].message).toContain("user skill already exists");
      // User's file must be intact
      expect(fs.lstatSync(path.join(destDir, "deploy.md")).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(destDir, "deploy.md"), "utf8")).toBe("# My custom deploy");
    });

    it("linkSkillsDir links skill when destination is free", () => {
      fs.writeFileSync(path.join(srcDir, "deploy.md"), "# Deploy");

      const symlinkFile = (src: string, dest: string) => {
        fs.symlinkSync(src, dest);
        return true;
      };

      const collisions = linkSkillsDir(srcDir, destDir, managedRoot, symlinkFile);

      expect(collisions).toHaveLength(0);
      expect(fs.lstatSync(path.join(destDir, "deploy.md")).isSymbolicLink()).toBe(true);
    });

    it("linkSkillsDir skips folder skill when user directory exists at destination", () => {
      const skillFolder = path.join(srcDir, "my-skill");
      fs.mkdirSync(skillFolder, { recursive: true });
      fs.writeFileSync(path.join(skillFolder, "SKILL.md"), "# My Skill");
      // User has their own directory there
      const userDest = path.join(destDir, "my-skill");
      fs.mkdirSync(userDest, { recursive: true });
      fs.writeFileSync(path.join(userDest, "SKILL.md"), "# User override");

      const symlinkFile = (src: string, dest: string) => {
        fs.symlinkSync(src, dest);
        return true;
      };

      const collisions = linkSkillsDir(srcDir, destDir, managedRoot, symlinkFile);

      expect(collisions).toHaveLength(1);
      expect(collisions[0].skillName).toBe("my-skill");
      // User's directory must be intact
      expect(fs.lstatSync(userDest).isSymbolicLink()).toBe(false);
    });

    it("linkSkillsDir overwrites existing phren-managed symlink", () => {
      const oldSrc = path.join(managedRoot, "old-version.md");
      fs.writeFileSync(oldSrc, "# Old");
      const newSrc = path.join(srcDir, "deploy.md");
      fs.writeFileSync(newSrc, "# New Deploy");
      // Existing symlink points into managedRoot — phren owns it, safe to replace
      fs.symlinkSync(oldSrc, path.join(destDir, "deploy.md"));

      const symlinkFile = (src: string, dest: string, root: string) => {
        try {
          const stat = fs.lstatSync(dest);
          if (stat.isSymbolicLink()) {
            const resolved = path.resolve(path.dirname(dest), fs.readlinkSync(dest));
            if (resolved.startsWith(path.resolve(root) + path.sep)) fs.unlinkSync(dest);
          }
        } catch { /* ok */ }
        fs.symlinkSync(src, dest);
        return true;
      };

      const collisions = linkSkillsDir(srcDir, destDir, managedRoot, symlinkFile);

      expect(collisions).toHaveLength(0);
    });

    it("detectSkillCollisions finds blocked flat skills", () => {
      fs.writeFileSync(path.join(srcDir, "deploy.md"), "# Deploy");
      fs.writeFileSync(path.join(destDir, "deploy.md"), "# User skill");

      const collisions = detectSkillCollisions(srcDir, destDir, managedRoot);

      expect(collisions).toHaveLength(1);
      expect(collisions[0].skillName).toBe("deploy");
      expect(collisions[0].destPath).toBe(path.join(destDir, "deploy.md"));
    });

    it("detectSkillCollisions returns empty when no collisions", () => {
      fs.writeFileSync(path.join(srcDir, "deploy.md"), "# Deploy");
      // destDir is empty — no collision

      const collisions = detectSkillCollisions(srcDir, destDir, managedRoot);

      expect(collisions).toHaveLength(0);
    });

    it("detectSkillCollisions ignores phren-managed symlinks at destination", () => {
      const srcSkill = path.join(srcDir, "deploy.md");
      fs.writeFileSync(srcSkill, "# Deploy");
      // Destination is already a phren-managed symlink — not a collision
      fs.symlinkSync(srcSkill, path.join(destDir, "deploy.md"));

      const collisions = detectSkillCollisions(srcDir, destDir, managedRoot);

      expect(collisions).toHaveLength(0);
    });
  });
});
