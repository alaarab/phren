import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "node:os";

const { mockExistsSync } = vi.hoisted(() => ({
  mockExistsSync: vi.fn(),
}));

const { mockExecFileSync } = vi.hoisted(() => ({
  mockExecFileSync: vi.fn(),
}));

vi.mock("fs", async () => {
  const actual = await vi.importActual<typeof import("fs")>("fs");
  return {
    ...actual,
    existsSync: mockExistsSync,
  };
});

vi.mock("child_process", () => ({
  execFileSync: mockExecFileSync,
}));

import { runPhrenUpdate } from "./update.js";
import { PACKAGE_NAME, PACKAGE_SPEC, ROOT } from "./package-metadata.js";

function npmExec(): string {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

describe("runPhrenUpdate", () => {
  beforeEach(() => {
    mockExistsSync.mockReset();
    mockExecFileSync.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("updates local repo when package root is a git checkout", async () => {
    mockExistsSync.mockImplementation((filePath: fs.PathLike) => {
      if (String(filePath).endsWith(".git")) return true;
      if (String(filePath).endsWith("package.json")) return true;
      return false;
    });

    mockExecFileSync.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "git" && args[0] === "status") return " M packages/cli/src/update.ts";
      if (cmd === "git" && args[0] === "pull") return "Already up to date.";
      if (cmd === npmExec() && args[0] === "install") return "";
      if (cmd === npmExec() && args[0] === "run" && args[1] === "build") return "";
      if (cmd === process.execPath && /(?<!mcp[\\/])dist[\\/]index\.js$/.test(String(args[0])) && args[1] === "--health") return "";
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    });

    const result = await runPhrenUpdate();

    expect(result.ok).toBe(true);
    expect(result.message).toContain("Updated local phren repo at");
    expect(result.message).toContain("(Already up to date.)");
    expect(result.message).toContain("Run `phren update --refresh-starter`");
    expect(result.message).toContain("Rebuilt and verified CLI health.");
    expect(mockExecFileSync).toHaveBeenCalledWith(
      "git",
      ["pull", "--ff-only", "--autostash"],
      expect.objectContaining({ encoding: "utf8" })
    );
    expect(mockExecFileSync).toHaveBeenCalledWith(
      npmExec(),
      ["install"],
      expect.objectContaining({ encoding: "utf8" })
    );
    expect(mockExecFileSync).toHaveBeenCalledWith(
      npmExec(),
      ["run", "build"],
      expect.objectContaining({ encoding: "utf8" })
    );
    expect(mockExecFileSync).toHaveBeenCalledWith(
      process.execPath,
      [expect.stringMatching(/(?<!mcp[\\/])dist[\\/]index\.js$/), "--health"],
      expect.objectContaining({ encoding: "utf8" })
    );
  });

  // The package root is packages/cli; a source checkout's .git is the monorepo
  // root two levels up, which a fixed "two levels up from this file" missed.
  it("finds the monorepo checkout above the package root", async () => {
    const repoRoot = path.resolve(ROOT, "..", "..");
    mockExistsSync.mockImplementation((filePath: fs.PathLike) => String(filePath) === path.join(repoRoot, ".git"));
    mockExecFileSync.mockReturnValue("");

    const result = await runPhrenUpdate();

    expect(result.ok).toBe(true);
    expect(result.message).toContain(`Updated local phren repo at ${repoRoot}`);
    expect(mockExecFileSync).toHaveBeenCalledWith(
      "git",
      ["pull", "--ff-only", "--autostash"],
      expect.objectContaining({ cwd: repoRoot })
    );
  });

  it("returns a local update failure message when git pull fails", async () => {
    mockExistsSync.mockImplementation((filePath: fs.PathLike) => {
      if (String(filePath).endsWith(".git")) return true;
      if (String(filePath).endsWith("package.json")) return true;
      return false;
    });

    mockExecFileSync.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "git" && args[0] === "status") return "";
      if (cmd === "git" && args[0] === "pull") throw new Error("pull failed");
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    });

    const result = await runPhrenUpdate();

    expect(result.ok).toBe(false);
    expect(result.message).toBe("Local repo update failed: pull failed");
    expect(
      mockExecFileSync.mock.calls.some(
        (call: unknown[]) => call[0] === npmExec() && Array.isArray(call[1]) && call[1][0] === "install"
      )
    ).toBe(false);
  });

  it("returns a rebuild failure message when build or smoke-check fails after pull", async () => {
    mockExistsSync.mockImplementation((filePath: fs.PathLike) => {
      if (String(filePath).endsWith(".git")) return true;
      if (String(filePath).endsWith("package.json")) return true;
      return false;
    });

    mockExecFileSync.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "git" && args[0] === "status") return "";
      if (cmd === "git" && args[0] === "pull") return "Fast-forward";
      if (cmd === npmExec() && args[0] === "install") return "";
      if (cmd === npmExec() && args[0] === "run" && args[1] === "build") throw new Error("build failed");
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    });

    const result = await runPhrenUpdate();

    expect(result.ok).toBe(false);
    expect(result.message).toBe("Local repo updated but rebuild/health check failed: build failed");
  });

  it("falls back to global npm update when git checkout is unavailable", async () => {
    mockExistsSync.mockImplementation((filePath: fs.PathLike) => {
      if (String(filePath).endsWith(".git")) return false;
      if (String(filePath).endsWith("package.json")) return true;
      return false;
    });
    mockExecFileSync.mockReturnValue("");

    const result = await runPhrenUpdate();

    expect(result.ok).toBe(true);
    expect(result.message).toContain("Updated phren via npm global install (@latest) and verified the package is installed.");
    expect(result.message).toContain("Run `phren update --refresh-starter`");
    expect(mockExecFileSync).toHaveBeenCalledWith(
      npmExec(),
      ["install", "-g", `${PACKAGE_NAME}@latest`],
      expect.objectContaining({ encoding: "utf8" })
    );
    expect(mockExecFileSync).toHaveBeenCalledWith(
      npmExec(),
      ["list", "-g", PACKAGE_NAME, "--depth=0"],
      expect.objectContaining({ encoding: "utf8" })
    );
  });

  it("returns a global update failure message when npm install fails", async () => {
    mockExistsSync.mockImplementation((filePath: fs.PathLike) => {
      if (String(filePath).endsWith(".git")) return false;
      if (String(filePath).endsWith("package.json")) return true;
      return false;
    });
    mockExecFileSync.mockImplementation(() => {
      throw new Error("network down");
    });

    const result = await runPhrenUpdate();

    expect(result.ok).toBe(false);
    expect(result.message).toBe(
      `Global update failed: network down. Try manually: npm install -g ${PACKAGE_SPEC}`
    );
  });

  it("reports fresh and older pending starter comparisons without deleting either", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "phren-refresh-"));
    try {
      vi.stubEnv("PHREN_PATH", root);
      const actual = await vi.importActual<typeof import("fs")>("fs");
      mockExistsSync.mockImplementation(actual.existsSync);
      const dir = path.join(root, ".runtime", "starter-updates", "global");
      fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(path.join(root, "global"));
      const instructions = path.join(root, "global", "AGENTS.md");
      fs.writeFileSync(instructions, "custom");
      const pending = path.join(dir, "older.md.new");
      fs.writeFileSync(pending, "pending");
      mockExecFileSync.mockImplementation((_cmd: string, args: string[]) => {
        if (args[1] === "init") {
          fs.copyFileSync(instructions, path.join(dir, "AGENTS.md.current"));
          fs.writeFileSync(path.join(dir, "AGENTS.md.new"), "incoming");
        }
        return "";
      });
      const result = await runPhrenUpdate({ refreshStarter: true });
      expect(result.ok).toBe(true);
      expect(fs.readFileSync(instructions, "utf8")).toBe("custom");
      for (const [name, value] of [["older.md.new", "pending"], ["AGENTS.md.current", "custom"], ["AGENTS.md.new", "incoming"]]) {
        expect(fs.readFileSync(path.join(dir, name), "utf8")).toBe(value);
        expect(result.message).toContain(path.join(dir, name));
      }
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("can refresh starter assets as part of update", async () => {
    mockExistsSync.mockImplementation((filePath: fs.PathLike) => {
      const value = String(filePath);
      if (value.endsWith(".git")) return true;
      if (value.endsWith("package.json")) return true;
      if (value.includes(path.join(".runtime", "starter-updates"))) return false;
      return false;
    });

    mockExecFileSync.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "git" && args[0] === "status") return "";
      if (cmd === "git" && args[0] === "pull") return "Fast-forward";
      if (cmd === npmExec() && args[0] === "install") return "";
      if (cmd === npmExec() && args[0] === "run" && args[1] === "build") return "";
      if (cmd === process.execPath && /(?<!mcp[\\/])dist[\\/]index\.js$/.test(String(args[0])) && args[1] === "--health") return "";
      if (cmd === process.execPath && /(?<!mcp[\\/])dist[\\/]index\.js$/.test(String(args[0])) && args[1] === "init") return "";
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    });

    const result = await runPhrenUpdate({ refreshStarter: true });

    expect(result.ok).toBe(true);
    expect(result.message).toContain("Refreshed starter assets.");
    expect(mockExecFileSync).toHaveBeenCalledWith(
      process.execPath,
      [expect.stringMatching(/(?<!mcp[\\/])dist[\\/]index\.js$/), "init", "--apply-starter-update", "-y"],
      expect.objectContaining({ encoding: "utf8" })
    );
  });
});
