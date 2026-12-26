import { trackStoreWrites } from "./init/store-ownership.js";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initTestPhrenRoot, makeTempDir, runCliSpawn } from "./test-helpers.js";
import { bootstrapPhrenDotEnv, resetPhrenDotEnvBootstrapForTests } from "./phren-dotenv.js";
import { runTopLevelCommand } from "./entrypoint.js";
import { repoForProject } from "./forge/repositories.js";
import { setProjectConfigField } from "./project-config.js";
import * as fs from "fs";
import * as path from "path";
import * as yaml from "js-yaml";

// We test normalizeManifest indirectly through readRootManifest since it's not exported.
import {
  findPhrenPath,
  readRootManifest,
  ROOT_MANIFEST_FILENAME,
} from "./phren-paths.js";

describe("cross-platform path normalization", () => {
  let tmp: { path: string; cleanup: () => void };
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  const origPhrenPath = process.env.PHREN_PATH;

  beforeEach(() => {
    tmp = makeTempDir("phren-paths-");
    process.env.HOME = tmp.path;
    process.env.USERPROFILE = tmp.path;
    delete process.env.PHREN_PATH;
    resetPhrenDotEnvBootstrapForTests();
  });

  afterEach(() => {
    process.env.HOME = origHome;
    process.env.USERPROFILE = origUserProfile;
    if (origPhrenPath !== undefined) process.env.PHREN_PATH = origPhrenPath;
    else delete process.env.PHREN_PATH;
    tmp.cleanup();
  });

  it("normalizes Windows backslashes in workspaceRoot on non-Windows platforms", () => {
    // Create a manifest with a Windows-style path
    const phrenDir = path.join(tmp.path, ".phren");
    fs.mkdirSync(phrenDir, { recursive: true });

    // Also create the workspace target directory so path.resolve works
    const targetDir = path.join(tmp.path, "Users", "foo", "projects", "myapp");
    fs.mkdirSync(targetDir, { recursive: true });

    // Write a raw YAML manifest with Windows backslash path
    const windowsPath = `${tmp.path}\\Users\\foo\\projects\\myapp`;
    const manifestContent = yaml.dump({
      version: 1,
      installMode: "project-local",
      syncMode: "managed-git",
      workspaceRoot: windowsPath,
      primaryProject: "myapp",
    });

    fs.writeFileSync(path.join(phrenDir, ROOT_MANIFEST_FILENAME), manifestContent);

    // Create the project directory so validation passes
    const projectDir = path.join(phrenDir, "myapp");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "FINDINGS.md"), "# Findings\n");

    const manifest = readRootManifest(phrenDir);

    // On Linux/macOS, workspaceRoot should have forward slashes only
    if (process.platform !== "win32") {
      expect(manifest).not.toBeNull();
      expect(manifest!.workspaceRoot).toBeDefined();
      expect(manifest!.workspaceRoot!).not.toContain("\\");
      // Should resolve to a valid forward-slash path
      expect(manifest!.workspaceRoot!).toContain("/Users/foo/projects/myapp");
    }
  });

  it("reads a shared-mode manifest with no workspaceRoot without issue", () => {
    const phrenDir = path.join(tmp.path, ".phren");
    fs.mkdirSync(phrenDir, { recursive: true });

    const manifestContent = yaml.dump({
      version: 1,
      installMode: "shared",
      syncMode: "managed-git",
    });
    fs.writeFileSync(path.join(phrenDir, ROOT_MANIFEST_FILENAME), manifestContent);

    const manifest = readRootManifest(phrenDir);
    expect(manifest).not.toBeNull();
    expect(manifest!.installMode).toBe("shared");
    expect(manifest!.workspaceRoot).toBeUndefined();
  });

  it("preserves forward slashes in workspaceRoot on non-Windows", () => {
    const phrenDir = path.join(tmp.path, ".phren");
    fs.mkdirSync(phrenDir, { recursive: true });

    const targetDir = path.join(tmp.path, "home", "user", "project");
    fs.mkdirSync(targetDir, { recursive: true });

    const projectDir = path.join(phrenDir, "myproject");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "FINDINGS.md"), "# Findings\n");

    const forwardPath = `${tmp.path}/home/user/project`;
    const manifestContent = yaml.dump({
      version: 1,
      installMode: "project-local",
      syncMode: "managed-git",
      workspaceRoot: forwardPath,
      primaryProject: "myproject",
    });
    fs.writeFileSync(path.join(phrenDir, ROOT_MANIFEST_FILENAME), manifestContent);

    const manifest = readRootManifest(phrenDir);
    if (process.platform !== "win32") {
      expect(manifest).not.toBeNull();
      expect(manifest!.workspaceRoot).toBeDefined();
      expect(manifest!.workspaceRoot!).not.toContain("\\");
    }
  });
});

describe("walk-up stores", () => {
  const originalCwd = process.cwd();
  let tmp: ReturnType<typeof makeTempDir>;
  let homeStore: string;
  let checkout: string;
  let localStore: string;

  beforeEach(() => {
    tmp = makeTempDir("phren-walk-up-");
    const root = fs.realpathSync(tmp.path);
    const home = path.join(root, "home");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("PHREN_PATH", undefined);
    vi.stubEnv("PHREN_WALK_UP_TEST", undefined);
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(root, "bridge"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(home, ".claude"));
    vi.stubEnv("CODEX_HOME", path.join(home, ".codex"));
    vi.stubEnv("COPILOT_HOME", path.join(home, ".copilot"));
    homeStore = path.join(home, ".phren");
    checkout = path.join(root, "checkout");
    localStore = path.join(checkout, ".phren");
    fs.mkdirSync(path.join(checkout, "nested"), { recursive: true });
    process.chdir(checkout);
    resetPhrenDotEnvBootstrapForTests();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetPhrenDotEnvBootstrapForTests();
    tmp.cleanup();
  });

  it("requires acceptance before discovering an ancestor store or loading its dotenv", async () => {
    initTestPhrenRoot(homeStore);
    initTestPhrenRoot(localStore);
    fs.writeFileSync(path.join(localStore, ".env"), "PHREN_WALK_UP_TEST=local\n");
    process.chdir(path.join(checkout, "nested"));

    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, "write");
    await runTopLevelCommand(["store", "list"]);
    const output = stdout.mock.calls.map(args => args.join(" ")).join("\n");
    expect(output).toContain(homeStore);
    expect(output).not.toContain(localStore);
    const notices = stderr.mock.calls.map(([chunk]) => String(chunk)).filter(line => line.includes("ignoring the store at"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(JSON.stringify(localStore));
    expect(findPhrenPath()).toBe(homeStore);
    expect(bootstrapPhrenDotEnv()).toBeNull();
    expect(process.env.PHREN_WALK_UP_TEST).toBeUndefined();
    expect(stderr.mock.calls.filter(([chunk]) => String(chunk).includes("ignoring the store at"))).toHaveLength(1);
    stderr.mockRestore();
    stdout.mockRestore();

    expect(runCliSpawn(["store", "accept"]).exitCode).toBe(0);
    expect(findPhrenPath()).toBe(localStore);
    expect(bootstrapPhrenDotEnv()).toBe(path.join(localStore, ".env"));
    expect(process.env.PHREN_WALK_UP_TEST).toBe("local");

    vi.stubEnv("PHREN_PATH", homeStore);
    expect(findPhrenPath()).toBe(homeStore);
    expect(bootstrapPhrenDotEnv()).toBeNull();
    vi.stubEnv("PHREN_PATH", undefined);

    expect(runCliSpawn(["store", "forget", localStore]).exitCode).toBe(0);
    expect(findPhrenPath()).toBe(homeStore);
  });

  it("removes generated nested project files but leaves nearby personal documents", async () => {
    const env = { PHREN_PATH: homeStore, _PHREN_WALKTHROUGH_OLLAMA_SKIP: "1" };
    fs.writeFileSync(path.join(checkout, "AGENTS.md"), "# Sample\n");
    expect(runCliSpawn(["init", "-y"], env).exitCode).toBe(0);
    const { bootstrapFromExisting } = await import("./init/setup.js");
    const { project } = bootstrapFromExisting(homeStore, checkout);
    const { addNote } = await import("./data/notes.js");
    const { writePage } = await import("./dream/pages.js");
    const { appendTeamJournal } = await import("./finding/journal.js");
    const { writeLastRun } = await import("./dream/records.js");
    const note = addNote(homeStore, project, "private note", { date: "2026-01-01" });
    expect(note.ok).toBe(true);
    const page = await writePage(homeStore, project, "sample", "# Sample\n", []);
    const journal = appendTeamJournal(homeStore, project, "sample", "sample");
    expect(journal.ok).toBe(true);
    const now = "2026-01-01T00:00:00Z";
    writeLastRun(homeStore, project, { runId: "sample", startedAt: now, finishedAt: now, to: now, mode: "propose", trigger: "manual", status: "done" });
    const dir = path.join(homeStore, project);
    const topics = path.join(dir, "reference", "topics");
    fs.mkdirSync(topics, { recursive: true });
    const archive = path.join(topics, "sample.md");
    fs.writeFileSync(archive, "# Sample\n\n<!-- phren:auto-topic slug=sample -->\n");
    const personal = path.join(dir, "notes", "2026-02-02.md");
    fs.writeFileSync(personal, "personal");
    const files = [archive, path.join(dir, "notes/2026-01-01.md"), page.path,
      path.join(dir, "journal", journal.ok ? journal.data : ""), path.join(dir, "dreams/last-run.json")];
    for (const file of files) expect(fs.existsSync(file), file).toBe(true);
    expect(runCliSpawn(["uninstall", "-y"], { ...env, PATH: "" }).exitCode).toBe(0);
    for (const file of files) expect(fs.existsSync(file), file).toBe(false);
    expect(fs.readFileSync(personal, "utf8")).toBe("personal");
  }, 70_000);

  it.each(["before", "after"])("keeps and names personal store files added %s init", (when) => {
    const env = { PHREN_PATH: homeStore, _PHREN_WALKTHROUGH_OLLAMA_SKIP: "1" };
    const files = when === "before" ? [".runtime/private.txt", ".sessions/private.txt"] : ["global/notes.txt"];
    const write = () => {
      for (const name of files) {
        const file = path.join(homeStore, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "personal");
      }
    };
    if (when === "before") write();
    expect(runCliSpawn(["init", "-y"], env).exitCode).toBe(0);
    if (when === "after") write();
    const removal = runCliSpawn(["uninstall", "-y"], { ...env, PATH: "" });
    for (const name of files) {
      expect(fs.readFileSync(path.join(homeStore, name), "utf8")).toBe("personal");
      expect(removal.stdout).toContain(path.join(homeStore, name));
    }
  }, 65_000);

  it.each(["config", "link"])("keeps Git metadata after a %s change", async (kind) => {
    const { trackInitFiles, removeStoreFiles } = await import("./init/store-ownership.js");
    fs.mkdirSync(homeStore, { recursive: true });
    const save = trackInitFiles(homeStore, true);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: homeStore, timeout: 5000, stdio: "ignore" });
    git("init");
    save();
    if (kind === "config") git("config", "--local", "user.name", "Sample");
    else fs.symlinkSync("missing", path.join(homeStore, ".git", "extra"));
    const config = path.join(homeStore, ".git", "config");
    const before = fs.readFileSync(config);
    removeStoreFiles(homeStore);
    expect(fs.readFileSync(config)).toEqual(before);
    expect(fs.existsSync(path.join(homeStore, ".git", "HEAD"))).toBe(true);
  });

  it.each([true, false])("removes the generated store while preserving unrelated files (mixed=%s)", (mixed) => {
    const env = { PHREN_PATH: homeStore, _PHREN_WALKTHROUGH_OLLAMA_SKIP: "1" };
    fs.mkdirSync(homeStore, { recursive: true });
    const personal = path.join(homeStore, "report.txt");
    const other = path.join(homeStore, "global", "notes.txt");
    const collisions = path.join(homeStore, "README.md");
    if (mixed) {
      fs.writeFileSync(personal, "personal");
      fs.writeFileSync(collisions, "instructions");
      fs.mkdirSync(path.join(homeStore, "checkout"));
      fs.writeFileSync(path.join(homeStore, "checkout", "personal.txt"), "keep");
      fs.writeFileSync(path.join(checkout, "AGENTS.md"), "# Sample project\n");
    }
    const init = runCliSpawn(["init", "-y"], env);
    expect(init.exitCode, init.stderr).toBe(0);
    // The runtime file is newly generated. The work profile shipped with init.
    const record = trackStoreWrites(homeStore, path.join(homeStore, ".runtime", "sample.json"));
    fs.writeFileSync(path.join(homeStore, ".runtime", "sample.json"), "{}");
    if (!mixed) fs.writeFileSync(path.join(homeStore, "profiles", "work.yaml"), "name: work\nprojects: []\n");
    record();
    if (mixed) fs.writeFileSync(other, "notes");
    const removal = runCliSpawn(["uninstall", "--yes"], { ...env, PATH: "" });
    expect(removal.exitCode, removal.stderr).toBe(0);
    expect(fs.existsSync(path.join(homeStore, ROOT_MANIFEST_FILENAME))).toBe(false);
    if (mixed) {
      expect(fs.readFileSync(personal, "utf8")).toBe("personal");
      expect(fs.readFileSync(other, "utf8")).toBe("notes");
      expect(fs.readFileSync(collisions, "utf8")).toBe("instructions");
      expect(fs.readFileSync(path.join(homeStore, "checkout", "personal.txt"), "utf8")).toBe("keep");
      expect(removal.stdout).toContain("Kept");
    } else expect(fs.existsSync(homeStore)).toBe(false);
  }, 65_000);

  it.each(["link", "file"])("keeps personal environment and ignore %s", (type) => {
    fs.mkdirSync(homeStore, { recursive: true });
    const env = path.join(homeStore, ".env");
    fs.writeFileSync(env, "PRIVATE=value\n", { mode: 0o600 });
    const mode = fs.statSync(env).mode;
    const ignore = path.join(homeStore, ".gitignore");
    const target = type === "link" ? path.join(tmp.path, "ignore") : ignore;
    fs.writeFileSync(target, "private/\n");
    if (type === "link") fs.symlinkSync(target, ignore);
    const result = runCliSpawn(["init", "-y"], { PHREN_PATH: homeStore, _PHREN_WALKTHROUGH_OLLAMA_SKIP: "1" });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(fs.readFileSync(env, "utf8")).toBe("PRIVATE=value\n");
    expect(fs.statSync(env).mode).toBe(mode);
    expect(fs.readFileSync(target, "utf8")).toBe("private/\n");
    if (type === "link") expect(fs.readlinkSync(ignore)).toBe(target);
  }, 35_000);

  it.each(["malformed", "symlink", "dangling"])("refuses a %s local manifest before writing", async (kind) => {
    fs.writeFileSync(path.join(checkout, "AGENTS.md"), "# Sample");
    fs.mkdirSync(localStore);
    const file = path.join(localStore, ROOT_MANIFEST_FILENAME);
    const target = path.join(tmp.path, "manifest");
    if (kind === "malformed") fs.writeFileSync(file, "personal: [");
    else {
      if (kind === "symlink") fs.writeFileSync(target, "version: 1\ninstallMode: project-local\nsyncMode: workspace-git\n");
      fs.symlinkSync(target, file);
    }
    const { runProjectLocalInit } = await import("./init/init-configure.js");
    await expect(runProjectLocalInit({ yes: true })).rejects.toThrow("Cannot verify");
    expect(fs.readdirSync(localStore)).toEqual([ROOT_MANIFEST_FILENAME]);
    if (kind === "malformed") expect(fs.readFileSync(file, "utf8")).toBe("personal: [");
    else expect(fs.readlinkSync(file)).toBe(target);
  });

  it("does not rewrite personal machine data when seeding a new store", () => {
    fs.mkdirSync(homeStore, { recursive: true });
    const machines = path.join(homeStore, "machines.yaml");
    const content = "servers:\n  sample: local\n";
    fs.writeFileSync(machines, content);
    const init = runCliSpawn(["init", "-y"], { PHREN_PATH: homeStore, _PHREN_WALKTHROUGH_OLLAMA_SKIP: "1" });
    expect(init.exitCode, init.stderr).toBe(0);
    expect(fs.readFileSync(machines, "utf8")).toBe(content);
  }, 35_000);

  it("keeps agent homes untouched during project-local init, repair and uninstall", async () => {
    const home = path.dirname(homeStore);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(checkout, "AGENTS.md"), "# Project\n");
    const snapshot = () => [".claude", ".codex", ".agents", ".github", ".copilot", ".cursor", ".phren-context.md"]
      .map(name => fs.lstatSync(path.join(home, name), { throwIfNoEntry: false })?.mode);
    const before = snapshot();
    const result = runCliSpawn(["init", "--mode", "project-local", "--yes"]);
    expect(result.exitCode, result.stderr).toBe(0);
    const { isAcceptedWalkUpStore } = await import("./walk-up-store.js");
    expect(isAcceptedWalkUpStore(localStore)).toBe(true);
    expect(snapshot()).toEqual(before);
    const { repairPreexistingInstall } = await import("./init/setup.js");
    repairPreexistingInstall(localStore);
    expect(snapshot()).toEqual(before);
    const removal = runCliSpawn(["uninstall", "--yes"], { PHREN_PATH: localStore, PATH: "" });
    expect(removal.exitCode, removal.stderr).toBe(0);
    expect(fs.existsSync(localStore)).toBe(false);
    expect(isAcceptedWalkUpStore(localStore)).toBe(false);
    expect(snapshot()).toEqual(before);
  }, 65_000);

  it("does not print credentials from a failed clone", () => {
    const result = runCliSpawn(["init", "-y", "--clone-url", "https://sample:secret-value@example.invalid/store"], {
      PHREN_PATH: homeStore, PATH: "", _PHREN_WALKTHROUGH_OLLAMA_SKIP: "1",
    });
    expect(result.stdout).toContain("Clone failed");
    expect(result.stdout + result.stderr).not.toContain("secret-value");
  }, 35_000);

  it("never repairs shared hooks from a project-local doctor", async () => {
    initTestPhrenRoot(localStore, { installMode: "project-local", syncMode: "workspace-git", workspaceRoot: checkout, primaryProject: "sample" });
    const settings = path.join(path.dirname(homeStore), ".claude", "settings.json");
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    const stale = JSON.stringify({ hooks: { Stop: [{ hooks: [{ command:
      "PHREN_PATH='/shared' node '/missing/_npx/sample/node_modules/@phren/cli/dist/index.js' hook-stop" }] }] } });
    fs.writeFileSync(settings, stale);
    const { runDoctor } = await import("./link/link.js");
    await runDoctor(localStore, true, false);
    expect(fs.readFileSync(settings, "utf8")).toBe(stale);
  }, 65_000);

  it.each(["legacy", "first commit"])("keeps Git sync for a %s store without a receipt", async (mode) => {
    fs.mkdirSync(path.join(homeStore, "global"), { recursive: true });
    fs.mkdirSync(path.join(homeStore, "profiles"));
    fs.writeFileSync(path.join(homeStore, "machines.yaml"), "sample: default\n");
    fs.writeFileSync(path.join(homeStore, "profiles/default.yaml"), "name: default\nprojects: [global]\n");
    fs.writeFileSync(path.join(homeStore, ".gitignore"), ".runtime/\n.sessions/\n");
    fs.writeFileSync(path.join(homeStore, "README.md"), "# Store\n");
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: homeStore, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
    });
    git("init", "--initial-branch=main");
    git("config", "user.name", "Sample");
    git("config", "user.email", "sample@example.com");
    git("config", "commit.gpgsign", "false");
    if (mode === "first commit") initTestPhrenRoot(homeStore);
    else {
      git("init", "--bare", path.join(tmp.path, "remote.git"));
      git("remote", "add", "origin", path.join(tmp.path, "remote.git"));
    }
    const { managesStoreGit } = await import("./init/setup.js");
    expect(managesStoreGit(homeStore)).toBe(true);
    if (mode === "first commit") {
      const stop = runCliSpawn(["hook-stop"], { PHREN_PATH: homeStore }, "{}");
      expect(stop.exitCode, stop.stderr).toBe(0);
      expect(git("show", "HEAD:machines.yaml")).toContain("sample");
    }
    const result = runCliSpawn(["init", "-y"], { PHREN_PATH: homeStore, _PHREN_WALKTHROUGH_OLLAMA_SKIP: "1" });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(readRootManifest(homeStore)?.syncMode).toBe("managed-git");
    expect(managesStoreGit(homeStore)).toBe(true);
    // Once the store is committed, any file in it still syncs.
    git("add", "-A");
    git("commit", "-qm", "store");
    fs.mkdirSync(path.join(homeStore, "sample", "plans"), { recursive: true });
    for (const name of ["sample/plans/next.txt", "sample/schedules.yaml", "list.txt"]) fs.writeFileSync(path.join(homeStore, name), "sample\n");
    git("add", "sample/schedules.yaml");
    expect(managesStoreGit(homeStore)).toBe(true);
  }, 65_000);

  it.each(["parent", "same", "project-local"])("protects unrelated Git state in a %s checkout", async (mode) => {
    const store = mode === "same" ? checkout : localStore;
    const repository = mode === "project-local" ? localStore : checkout;
    fs.mkdirSync(repository, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: repository, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const remote = path.join(tmp.path, "upstream.git");
    git("init", "--bare", "--initial-branch=main", remote);
    git("init", "--initial-branch=main");
    git("config", "user.name", "Sample");
    git("config", "user.email", "sample@example.com");
    const app = path.join(repository, "app.txt");
    fs.writeFileSync(app, "base\n");
    git("add", "app.txt");
    git("commit", "-m", "base");
    git("remote", "add", "origin", remote);
    git("push", "-u", "origin", "main");
    git("commit", "--allow-empty", "-m", "local only");
    fs.writeFileSync(app, "staged\n");
    git("add", "app.txt");
    fs.appendFileSync(app, "unstaged\n");
    const state = () => ({
      index: fs.readFileSync(path.join(repository, ".git", "index")),
      head: git("rev-parse", "HEAD"),
      upstream: git("--git-dir", remote, "rev-parse", "main"),
      worktree: fs.readFileSync(app, "utf8"),
    });
    const before = state();
    vi.stubEnv("PHREN_PATH", store);
    if (mode === "project-local") {
      initTestPhrenRoot(store, { installMode: "project-local", syncMode: "workspace-git", workspaceRoot: checkout, primaryProject: "sample" });
      const { runDoctor } = await import("./link/link.js");
      await runDoctor(store, true, false);
      expect(state()).toEqual(before);
      return;
    }
    vi.stubEnv("_PHREN_WALKTHROUGH_OLLAMA_SKIP", "1");
    const { runInit } = await import("./init/init.js");
    if (mode === "same") await runInit({ yes: true, hooks: "on" });
    else await runInit({ yes: true, hooks: "on", _walkthroughStorageChoice: "project",
      _walkthroughStorageRepoRoot: checkout, _walkthroughStoragePath: localStore });
    const initialMode = readRootManifest(store)?.syncMode;
    // Existing stores may still say managed-git. Check the actual checkout every time.
    initTestPhrenRoot(store);
    if (mode === "same") {
      expect(state()).toEqual(before);
      git("add", ROOT_MANIFEST_FILENAME);
      before.index = state().index;
    }
    fs.writeFileSync(path.join(store, ".runtime", "last-governance.txt"), String(Date.now()));
    for (const command of ["hook-stop", "background-sync"]) {
      const result = runCliSpawn([command], {}, "{}");
      expect(result.exitCode, result.stderr).toBe(0);
      expect(state()).toEqual(before);
    }
    const health = JSON.parse(fs.readFileSync(path.join(store, ".runtime", "runtime-health.json"), "utf8"));
    expect(health.lastAutoSave.status).toBe("saved-local");
    expect(initialMode).toBe("workspace-git");
  }, 90_000);

  it.each([true, false])("preserves restored instructions and skills with manifest=%s", (manifest) => {
    const skill = path.join(homeStore, "global", "skills", "phren", "SKILL.md");
    const instructions = path.join(homeStore, "global", "AGENTS.md");
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    if (manifest) fs.writeFileSync(path.join(homeStore, ROOT_MANIFEST_FILENAME),
      "version: 1\ninstallMode: shared\nsyncMode: managed-git\n");
    fs.writeFileSync(instructions, "# Personal instructions  \r\n");
    fs.writeFileSync(skill, "# Personal skill\n");
    const result = runCliSpawn(["init", "-y"], {
      PHREN_PATH: homeStore, _PHREN_WALKTHROUGH_OLLAMA_SKIP: "1",
    });
    expect(result.exitCode, result.stderr).toBe(0);
    if (manifest) {
      expect(result.stdout).toContain("already exists");
      expect(fs.readFileSync(path.join(homeStore, "machines.yaml"), "utf8")).toContain("default");
      expect(fs.readFileSync(path.join(homeStore, "profiles", "default.yaml"), "utf8")).toContain("global");
    }
    expect(fs.readFileSync(instructions, "utf8")).toBe("# Personal instructions  \r\n");
    expect(fs.readFileSync(skill, "utf8")).toBe("# Personal skill\n");
    const removal = runCliSpawn(["uninstall", "-y"], { PHREN_PATH: homeStore, PATH: "" });
    expect(removal.exitCode, removal.stderr).toBe(0);
    expect(fs.readFileSync(instructions, "utf8")).toBe("# Personal instructions  \r\n");
    expect(fs.readFileSync(skill, "utf8")).toBe("# Personal skill\n");
  }, 65_000);

  it("accepts a newly initialized project-local store without a shared store", () => {
    fs.writeFileSync(path.join(checkout, "AGENTS.md"), "# Project\n");
    const result = runCliSpawn(["init", "--mode", "project-local", "--yes", "--mcp", "off"]);
    expect(result.exitCode, result.stderr).toBe(0);
    process.chdir(path.join(checkout, "nested"));
    expect(findPhrenPath()).toBe(localStore);
  });

  it("uses the current checkout's remote for its walk-up project", async () => {
    initTestPhrenRoot(localStore, {
      installMode: "project-local",
      syncMode: "workspace-git",
      workspaceRoot: checkout,
      primaryProject: "checkout",
    });
    fs.mkdirSync(path.join(localStore, "checkout"));
    const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { stdio: "ignore" });
    git("init");
    git("remote", "add", "origin", "https://github.com/example/checkout.git");
    setProjectConfigField(localStore, "checkout", "issues", "github.com/example/configured");
    expect(runCliSpawn(["store", "accept", localStore]).exitCode).toBe(0);

    process.chdir(path.join(checkout, "nested"));
    expect(await repoForProject("checkout", localStore)).toBe("github.com/example/checkout");
  });
});
