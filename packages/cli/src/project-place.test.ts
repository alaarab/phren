import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import path from "node:path";
import { makeTempDir } from "./test-helpers.js";
import { detectProject } from "./shared/index.js";
import { addStoreToRegistry } from "./store-registry.js";
import { launchedProject, projectPlace, resolveProjectForWrite } from "./store-routing.js";
import * as worktrees from "./git-worktree.js";

describe("project place", () => {
  let tmp: ReturnType<typeof makeTempDir>, base: string, repo: string, child: string;
  beforeEach(() => {
    tmp = makeTempDir("project-place-");
    base = path.join(tmp.path, ".phren");
    repo = path.join(tmp.path, "repo");
    child = path.join(repo, "packages/shop");
    fs.mkdirSync(child, { recursive: true });
    fs.mkdirSync(path.join(repo, ".git"));
    register("parent", repo);
    vi.stubEnv("PHREN_LAUNCH_PROJECT", "personal/parent");
  });
  function register(project: string, sourcePath: string) {
    fs.mkdirSync(path.join(base, project), { recursive: true });
    fs.writeFileSync(path.join(base, project, "phren.project.yaml"), JSON.stringify({ sourcePath }));
  }
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); tmp.cleanup(); });

  it("prefers a nested registered project to an inherited parent", () => {
    register("shop", child);
    vi.spyOn(process, "cwd").mockReturnValue(child);
    expect(detectProject(base, child)).toBe("shop");
    expect(launchedProject(base)).toBeUndefined();
  });
  it.each(["repository", "submodule"])("stops at an unregistered nested %s", kind => {
    if (kind === "repository") fs.mkdirSync(path.join(child, ".git"));
    else fs.writeFileSync(path.join(child, ".git"), "gitdir: ../../.git/modules/shop");
    vi.spyOn(process, "cwd").mockReturnValue(child);
    expect(detectProject(base, child)).toBeNull();
    expect(launchedProject(base)).toBeUndefined();
  });
  it("keeps a plain folder that holds repositories as their project", () => {
    const ws = path.join(tmp.path, "workspace");
    fs.mkdirSync(path.join(ws, "one/.git"), { recursive: true });
    register("workspace", ws);
    expect(detectProject(base, path.join(ws, "one"))).toBe("workspace");
  });
  it("leaves a pinned name alone while only one store has it, and names the store once two have", () => {
    fs.writeFileSync(path.join(base, "phren.root.yaml"), "version: 1\ninstallMode: shared\nsyncMode: managed-git\n");
    expect(projectPlace(base, { cwd: repo })).toMatchObject({ project: "parent", qualified: "personal/parent", pinned: true });
    const team = path.join(tmp.path, "team");
    fs.mkdirSync(path.join(team, "parent"), { recursive: true });
    addStoreToRegistry(base, { name: "shared", id: "1234abcd", path: team, role: "team", sync: "managed-git" });
    expect(detectProject(base, repo)).toBe("personal/parent");
  });
  it("saves a global finding in the owner's store when a second store has a global folder too", () => {
    fs.writeFileSync(path.join(base, "phren.root.yaml"), "version: 1\ninstallMode: shared\nsyncMode: managed-git\n");
    const team = path.join(tmp.path, "team");
    for (const store of [base, team]) fs.mkdirSync(path.join(store, "global"), { recursive: true });
    addStoreToRegistry(base, { name: "shared", id: "1234abcd", path: team, role: "team", sync: "managed-git" });
    expect(resolveProjectForWrite(base, "global").projectDir).toBe(path.join(base, "global"));
    expect(resolveProjectForWrite(base, "shared/global").projectDir).toBe(path.join(team, "global"));
  });
  it("preserves the relative folder in an agent worktree", () => {
    register("shop", child);
    const dir = path.join(repo, ".agent/worktrees/job/packages/shop/src");
    fs.mkdirSync(dir, { recursive: true });
    expect(detectProject(base, dir)).toBe("shop");
  });
  it("keeps a linked worktree submodule separate, even below its root", () => {
    const job = path.join(tmp.path, "job");
    const shop = path.join(job, "shop");
    const src = path.join(shop, "src");
    fs.mkdirSync(src, { recursive: true });
    const gitdir = path.join(repo, ".git/worktrees/job");
    fs.writeFileSync(path.join(job, ".git"), "gitdir: " + gitdir);
    fs.writeFileSync(path.join(shop, ".git"), "gitdir: " + path.join(gitdir, "modules/shop"));
    expect.soft(worktrees.resolveRepoRootForPath(src)).toBe(src);
    expect.soft(detectProject(base, src)).toBeNull();
    register("shop", shop);
    expect(detectProject(base, src)).toBe("shop");
  });
  it.runIf(process.platform === "linux")("ignores a pin for a case-distinct Linux checkout", () => {
    const team = path.join(tmp.path, "team");
    const other = path.join(tmp.path, "Repo");
    fs.mkdirSync(path.join(other, ".git"), { recursive: true });
    fs.mkdirSync(path.join(team, "parent"), { recursive: true });
    fs.writeFileSync(path.join(team, "parent/phren.project.yaml"), JSON.stringify({ sourcePath: other }));
    addStoreToRegistry(base, { name: "shared", id: "1234abcd", path: team, role: "team", sync: "managed-git" });
    expect(detectProject(base, other)).toBe("shared/parent");
  });
  it.runIf(process.platform === "linux")("uses a named local checkout for a differently cased missing source", () => {
    register("shop", path.join(tmp.path, "Projects/shop"));
    const local = path.join(tmp.path, "projects/shop");
    fs.mkdirSync(local, { recursive: true });
    expect(detectProject(base, local)).toBeNull();
    fs.mkdirSync(path.join(local, ".git"));
    expect(detectProject(base, local)).toBe("shop");
  });
  it("folds case only on Windows and macOS", () => {
    expect(worktrees.containsFolder("/Repo", "/repo/src", "win32")).toBe(true);
    expect(worktrees.containsFolder("/Repo", "/repo/src", "darwin")).toBe(true);
    expect(worktrees.containsFolder("/Repo", "/repo/src", "linux")).toBe(false);
  });
  it("maps Windows worktree paths by whole segments, ignoring case", () => {
    expect(worktrees.checkoutPath("C:\\Jobs\\ABC\\packages\\shop", "c:/jobs/abc", "D:\\Repo", "win32")).toBe("D:/Repo/packages/shop");
    expect(worktrees.checkoutPath("C:/Jobs/abcdef", "C:/Jobs/abc", "D:/Repo", "win32")).toBe("C:/Jobs/abcdef");
  });
});
