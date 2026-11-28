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
