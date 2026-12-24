import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { makeTempDir } from "../test-helpers.js";
import { getGitContext, getGitContextAsync, parseGitStatus, pullAtSessionStart, TEAM_STORE_PATHSPECS } from "./session-git.js";

// Folded in from the deleted cli-hooks-git.ts / cli-hooks-git.test.ts, which
// carried a byte-identical duplicate of this module plus a now-dead
// `addTeamPathspecs` helper (no production caller — the team-store push path
// in tools/finding.ts inlines the same per-pathspec `git add --sparse` loop,
// each iteration already wrapped in its own try/catch so one no-match can't
// abort the rest). Only the constant's shape is still meaningful to pin down.
describe("TEAM_STORE_PATHSPECS", () => {
  it("includes the journal/findings/reference/skills patterns", () => {
    expect(TEAM_STORE_PATHSPECS).toContain("*/journal/*");
    expect(TEAM_STORE_PATHSPECS).toContain("*/FINDINGS.md");
    expect(TEAM_STORE_PATHSPECS).toContain("*/reference/**");
    expect(TEAM_STORE_PATHSPECS).toContain("*/skills/**");
    expect(TEAM_STORE_PATHSPECS).toContain("*/notes/**");
  });
});

describe("getGitContext", () => {
  it("reads the branch and the staged, unstaged, renamed and unmerged paths from one status", () => {
    const out = [
      "# branch.oid 0123", "# branch.head feat/x",
      "1 .M N... 100644 100644 100644 aaa bbb src/a.ts",
      "1 M. N... 100644 100644 100644 aaa bbb docs/my notes.md",
      "2 R. N... 100644 100644 100644 aaa bbb R100 lib/new.ts", "lib/old.ts",
      "u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.ts",
      "",
    ].join("\0");
    const ctx = parseGitStatus(out)!;
    expect(ctx.branch).toBe("feat/x");
    expect([...ctx.changedFiles].sort()).toEqual(
      ["a.ts", "conflict.ts", "docs/my notes.md", "lib/new.ts", "my notes.md", "new.ts", "src/a.ts"].sort());
    expect(parseGitStatus("# branch.oid 0123\0# branch.head (detached)\0")!.branch).toBe("HEAD");
    expect(parseGitStatus("")).toBeNull();
  });

  it("matches what the three diff commands it replaced reported, in a real repository", async () => {
    const { path: repo, cleanup } = makeTempDir("phren-git-ctx-");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    try {
      git("init", "-q", "-b", "trunk");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
      fs.mkdirSync(path.join(repo, "src"));
      fs.writeFileSync(path.join(repo, "src", "staged.ts"), "x");
      git("add", "src/staged.ts");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "two");
      fs.writeFileSync(path.join(repo, "src", "staged.ts"), "y");
      fs.writeFileSync(path.join(repo, "added.ts"), "z");
      git("add", "added.ts");
      fs.writeFileSync(path.join(repo, "untracked.ts"), "u");
      // From a subfolder too: paths stay relative to the repository root.
      const ctx = getGitContext(path.join(repo, "src"))!;
      expect(ctx.branch).toBe("trunk");
      expect([...ctx.changedFiles].sort()).toEqual(["added.ts", "src/staged.ts", "staged.ts"]);
      expect(getGitContext(path.dirname(repo) + path.sep + "no-such-repo")).toBeNull();
      // The prompt hook's non-blocking read gives the same answer.
      expect(await getGitContextAsync(path.join(repo, "src"))).toEqual(ctx);
      expect(await getGitContextAsync(path.dirname(repo) + path.sep + "no-such-repo")).toBeNull();
      expect(await getGitContextAsync(undefined)).toBeNull();
    } finally {
      cleanup();
    }
  });
});

describe("pullAtSessionStart", () => {
  it("skips, rather than fails, while another Phren Git operation holds the store", async () => {
    const { path: store, cleanup } = makeTempDir("phren-session-pull-");
    vi.stubEnv("PHREN_FILE_LOCK_MAX_WAIT_MS", "100");
    try {
      execFileSync("git", ["init", "-q"], { cwd: store, stdio: "pipe" });
      fs.mkdirSync(path.join(store, ".runtime"));
      fs.writeFileSync(path.join(store, ".runtime", "git-op.lock"), `${process.pid}\n${Date.now()}`);
      const result = await pullAtSessionStart(store);
      expect(result).toMatchObject({ ok: true, skipped: true });
      expect(result.error).toBeUndefined();
      const log = fs.readFileSync(path.join(store, ".runtime", "background-sync.log"), "utf8");
      expect(log).toContain("session-start-pull: skipped");
      expect(log).not.toContain("failed");
    } finally {
      vi.unstubAllEnvs();
      cleanup();
    }
  });
});
