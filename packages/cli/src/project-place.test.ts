import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import path from "node:path";
import { makeTempDir } from "./test-helpers.js";
import { detectProject } from "./shared/index.js";
import { launchedProject } from "./store-routing.js";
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
  it("preserves the relative folder in an agent worktree", () => {
    register("shop", child);
    const dir = path.join(repo, ".agent/worktrees/job/packages/shop/src");
    fs.mkdirSync(dir, { recursive: true });
    expect(detectProject(base, dir)).toBe("shop");
  });
  it("maps Windows worktree paths by whole segments, ignoring case", () => {
    expect(worktrees.checkoutPath("C:\\Jobs\\ABC\\packages\\shop", "c:/jobs/abc", "D:\\Repo")).toBe("D:/Repo/packages/shop");
    expect(worktrees.checkoutPath("C:/Jobs/abcdef", "C:/Jobs/abc", "D:/Repo")).toBe("C:/Jobs/abcdef");
  });
});
