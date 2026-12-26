import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { initTestPhrenRoot, makeTempDir, suppressOutput } from "../test-helpers.js";
import * as fs from "fs";
import * as path from "path";
import { writeContextClean } from "../link/context.js";
import { generatedRootMemoryPath, removeGeneratedHomeFiles, removeGitExcludes, removePhrenHomeSymlinks, removePhrenWrappers, sweepProjectMirrors } from "./teardown.js";

describe("teardown helpers", () => {
  let tmpRoot: string;
  let homeDir: string;
  let cleanup: () => void;
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;

  beforeEach(() => {
    ({ path: tmpRoot, cleanup } = makeTempDir("phren-teardown-test-"));
    homeDir = path.join(tmpRoot, "home");
    fs.mkdirSync(homeDir, { recursive: true });
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
  });
  afterEach(() => {
    process.env.HOME = origHome;
    process.env.USERPROFILE = origUserProfile;
    cleanup();
  });

  it("removes both legacy instruction links on direct teardown", () => {
    const store = path.join(tmpRoot, "store");
    const files = [".claude/CLAUDE.md", ".github/copilot-instructions.md"].map(name => path.join(homeDir, name));
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.symlinkSync(path.join(store, "global", "CLAUDE.md"), file);
    }
    expect(removePhrenHomeSymlinks(store)).toEqual(files);
    for (const file of files) expect(fs.lstatSync(file, { throwIfNoEntry: false })).toBeUndefined();
  });

  it("updates only a complete context block and preserves surrounding bytes", () => {
    const file = path.join(homeDir, ".phren-context.md");
    const marker = "<!-- phren-managed -->";
    const refresh = () => writeContextClean("sample", "default", "", []);
    for (const content of ["notes\n", marker + "\nnotes\n"]) {
      fs.writeFileSync(file, content);
      refresh();
      expect(fs.readFileSync(file, "utf8")).toBe(content);
    }
    const prefix = "heading  \r\n\r\n" + marker;
    const suffix = marker + "\n\n  notes";
    fs.writeFileSync(file, prefix + "\nold\n" + suffix);
    refresh();
    const updated = fs.readFileSync(file, "utf8");
    expect(updated.startsWith(prefix)).toBe(true);
    expect(updated.endsWith(suffix)).toBe(true);
    expect(updated).toContain("Machine: sample");
    const target = path.join(homeDir, "notes");
    fs.renameSync(file, target);
    fs.symlinkSync(target, file);
    writeContextClean("other", "default", "", []);
    expect(fs.readlinkSync(file)).toBe(target);
    expect(fs.readFileSync(target, "utf8")).toBe(updated);
  });

  it("preserves personal and other-store instruction links during downgrade", () => {
    const root = path.join(tmpRoot, "store");
    const other = path.join(tmpRoot, "other", "global", "AGENTS.md");
    const personal = path.join(homeDir, "dotfiles", "rules.md");
    for (const file of [other, personal]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "rules");
    }
    for (const name of [".claude/CLAUDE.md", ".github/copilot-instructions.md"]) {
      const link = path.join(homeDir, name);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      for (const target of [other, personal, path.relative(path.dirname(link), personal)]) {
        fs.symlinkSync(target, link);
        removePhrenHomeSymlinks(root);
        expect(fs.readlinkSync(link)).toBe(target);
        fs.unlinkSync(link);
      }
    }
  });

  it("preserves matching personal rules before and after a managed block", () => {
    const repo = path.join(tmpRoot, "repo");
    const file = path.join(repo, ".git/info/exclude");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "AGENTS.md\n# phren-managed\nCLAUDE.md\n# end phren-managed\nCLAUDE.md\n");
    removeGitExcludes(repo, ["AGENTS.md", "CLAUDE.md"]);
    expect(fs.readFileSync(file, "utf8")).toBe("AGENTS.md\nCLAUDE.md\n");
  });

  it("removeGitExcludes strips the phren marker + entries but keeps user lines", () => {
    const repo = path.join(tmpRoot, "repo");
    const infoDir = path.join(repo, ".git", "info");
    fs.mkdirSync(infoDir, { recursive: true });
    const excludePath = path.join(infoDir, "exclude");
    fs.writeFileSync(excludePath, "node_modules/\n*.log\n# phren-managed\nAGENTS.md\nCLAUDE.md\n");

    removeGitExcludes(repo, ["AGENTS.md", "CLAUDE.md"]);

    const content = fs.readFileSync(excludePath, "utf8");
    expect(content).toContain("node_modules/");
    expect(content).toContain("*.log");
    expect(content).not.toContain("# phren-managed");
    expect(content).not.toContain("AGENTS.md");
    expect(content).not.toContain("CLAUDE.md");
  });

  it("removePhrenHomeSymlinks removes phren symlinks but never regular files", () => {
    const claudeDir = path.join(homeDir, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const store = path.join(tmpRoot, "phren", "global");
    fs.mkdirSync(store, { recursive: true });
    const src = path.join(store, "AGENTS.md");
    fs.writeFileSync(src, "# global\n");

    // A phren-owned symlink...
    const link = path.join(claudeDir, "CLAUDE.md");
    fs.symlinkSync(src, link);
    // ...and a user-owned regular copilot-instructions file that must be kept.
    fs.mkdirSync(path.join(homeDir, ".github"), { recursive: true });
    const userFile = path.join(homeDir, ".github", "copilot-instructions.md");
    fs.writeFileSync(userFile, "my own instructions\n");

    suppressOutput(() => removePhrenHomeSymlinks(path.dirname(store)));

    expect(fs.existsSync(link)).toBe(false);
    expect(fs.existsSync(userFile)).toBe(true);
    expect(fs.readFileSync(userFile, "utf8")).toContain("my own instructions");
  });

  it("unlinks agent skills from a registered team store", async () => {
    const { addStoreToRegistry } = await import("../store-registry.js");
    const { sweepAgentSkillSymlinks } = await import("./teardown.js");
    const store = path.join(tmpRoot, "primary");
    const team = path.join(tmpRoot, "team");
    initTestPhrenRoot(store);
    const target = path.join(team, "global/skills/sample");
    fs.mkdirSync(target, { recursive: true });
    addStoreToRegistry(store, { id: "12345678", name: "sample", role: "team", sync: "managed-git", path: team, projects: ["global"] });
    const link = path.join(homeDir, ".claude/skills/sample");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link, "dir");
    sweepAgentSkillSymlinks(store);
    expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
  });

  it("sweepProjectMirrors removes a flat skill's SKILL.md folder but keeps the user's own skills", () => {
    const phrenPath = path.join(tmpRoot, "phren");
    const repo = path.join(tmpRoot, "repo");
    initTestPhrenRoot(phrenPath);
    const src = path.join(phrenPath, "demo", "skills", "deploy.md");
    fs.mkdirSync(path.dirname(src), { recursive: true });
    fs.writeFileSync(src, "---\nname: deploy\ndescription: d\n---\n");
    fs.writeFileSync(path.join(phrenPath, "demo", "phren.project.yaml"), `ownership: phren-managed\nsourcePath: ${repo}\n`);
    const skills = path.join(repo, ".claude", "skills");
    fs.mkdirSync(path.join(skills, "deploy"), { recursive: true });
    fs.symlinkSync(src, path.join(skills, "deploy", "SKILL.md"));
    const artifacts = ["skill-manifest.json", "skill-commands.json"].map(name => path.join(repo, ".claude", name));
    for (const file of artifacts) fs.writeFileSync(file, JSON.stringify({
      phrenStore: path.resolve(phrenPath), commands: [], problems: [], generatedAt: "2026-01-01", scope: "demo",
    }));
    fs.mkdirSync(path.join(skills, "mine"), { recursive: true });
    fs.writeFileSync(path.join(skills, "mine", "SKILL.md"), "# mine\n");
    const origPhrenPath = process.env.PHREN_PATH;
    process.env.PHREN_PATH = phrenPath;
    try {
      suppressOutput(() => sweepProjectMirrors(phrenPath));
    } finally {
      if (origPhrenPath === undefined) delete process.env.PHREN_PATH;
      else process.env.PHREN_PATH = origPhrenPath;
    }

    for (const file of artifacts) expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(path.join(skills, "deploy"))).toBe(false);
    expect(fs.readFileSync(path.join(skills, "mine", "SKILL.md"), "utf8")).toBe("# mine\n");
  });

  it("removePhrenWrappers removes only phren-marked wrappers", () => {
    const binDir = path.join(homeDir, ".local", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const suffix = process.platform === "win32" ? ".cmd" : "";
    const phrenWrapper = path.join(binDir, `phren${suffix}`);
    fs.writeFileSync(phrenWrapper, "#!/bin/sh\n# PHREN_PATH wrapper for phren\nexec node phren\n");
    const otherBin = path.join(binDir, `codex${suffix}`);
    fs.writeFileSync(otherBin, "#!/bin/sh\necho not phren\n");

    suppressOutput(() => removePhrenWrappers());

    expect(fs.existsSync(phrenWrapper)).toBe(false);
    expect(fs.existsSync(otherBin)).toBe(true);
  });

  it("removes generated blocks while preserving surrounding user notes byte for byte", () => {
    const context = path.join(homeDir, ".phren-context.md");
    const memory = generatedRootMemoryPath();
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    fs.writeFileSync(context, "my heading\n<!-- phren-managed -->\nold wiring\n<!-- phren-managed -->\nmy notes\n");
    fs.writeFileSync(memory, "custom intro\n<!-- phren:projects:start -->\nold projects\n<!-- phren:projects:end -->\nremember this\n");
    suppressOutput(() => removeGeneratedHomeFiles());
    expect(fs.readFileSync(context, "utf8")).toBe("my heading\n\nmy notes\n");
    expect(fs.readFileSync(memory, "utf8")).toBe("custom intro\n\nremember this\n");
  });

  it("deletes files containing only generated content, including the known root introduction", () => {
    const context = path.join(homeDir, ".phren-context.md");
    const memory = generatedRootMemoryPath();
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    fs.writeFileSync(context, "<!-- phren-managed -->\ncontext\n<!-- phren-managed -->\n");
    fs.writeFileSync(memory, "# Root Memory\n\n## Machine Context\nRead `~/.phren-context.md` for profile, active projects, and sync metadata.\n\n<!-- phren:projects:start -->\nprojects\n<!-- phren:projects:end -->\n");
    suppressOutput(() => removeGeneratedHomeFiles());
    expect(fs.existsSync(context)).toBe(false);
    expect(fs.existsSync(memory)).toBe(false);
  });

  it("leaves unmarked, incomplete and symlinked home files alone", () => {
    const context = path.join(homeDir, ".phren-context.md");
    const memory = generatedRootMemoryPath();
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    fs.writeFileSync(context, "my own machine context\n");
    fs.writeFileSync(memory, "<!-- phren:projects:start -->\nunfinished user edit\n");
    expect(removeGeneratedHomeFiles()).toEqual([]);
    expect(fs.readFileSync(context, "utf8")).toBe("my own machine context\n");
    expect(fs.readFileSync(memory, "utf8")).toContain("unfinished user edit");
    const target = path.join(tmpRoot, "user-context.md");
    fs.writeFileSync(target, "<!-- phren-managed -->\nuser's source\n<!-- phren-managed -->\n");
    fs.unlinkSync(context);
    fs.symlinkSync(target, context);
    expect(removeGeneratedHomeFiles()).toEqual([]);
    expect(fs.lstatSync(context).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toContain("user's source");
  });

  it("removes the link-generated introduction without removing added notes", () => {
    const memory = generatedRootMemoryPath();
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    const introduction = "# Root Memory\n\n## Machine Context\nRead `~/.phren-context.md` for profile, active projects, last sync date.\n\n## Cross-Project Notes\n- Read a project's AGENTS.md before making changes.\n- Per-project memory files (MEMORY-{name}.md) have commands, versions, findings.\n\n";
    const projects = "<!-- phren:projects:start -->\nprojects\n<!-- phren:projects:end -->";
    fs.writeFileSync(memory, introduction + projects + "\n");
    suppressOutput(() => removeGeneratedHomeFiles());
    expect(fs.existsSync(memory)).toBe(false);
    fs.writeFileSync(memory, introduction + "Owner's cross-project note\n" + projects + "\nmore notes\n");
    suppressOutput(() => removeGeneratedHomeFiles());
    expect(fs.readFileSync(memory, "utf8")).toBe("Owner's cross-project note\n\nmore notes\n");
  });
});
