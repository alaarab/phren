import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCheckpoint, restoreCheckpoint } from "../checkpoint.js";

describe("rewind", () => {
  let home: string, cwd: string, file: string, ref: string;
  function git(...args: string[]) {
    return execFileSync("git", args, { cwd, timeout: 5_000, encoding: "utf8", stdio: "pipe" });
  }
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rewind-")));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    cwd = path.join(home, "repo");
    fs.mkdirSync(cwd);
    file = path.join(cwd, "file.txt");
    fs.writeFileSync(file, "A");
    git("init");
    git("add", "file.txt");
    git("-c", "user.name=Test User", "-c", "user.email=test@example.com", "commit", "-m", "initial");
    ref = createCheckpoint(cwd, "original")!;
    expect(ref).toBeTruthy();
    fs.writeFileSync(file, "B");
    git("add", "file.txt");
    fs.writeFileSync(file, "C");
    fs.writeFileSync(path.join(cwd, "draft"), "keep");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("leaves every file alone if git add fails during the safety snapshot", () => {
    // A required clean filter fails even when the test runs as root.
    git("config", "filter.broken.clean", "exit 1");
    git("config", "filter.broken.required", "true");
    fs.writeFileSync(path.join(cwd, ".gitattributes"), "blocked filter=broken\n");
    fs.writeFileSync(path.join(cwd, "blocked"), "also keep");
    const result = restoreCheckpoint(cwd, ref);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/checkpoint/i);
    expect(fs.readFileSync(file, "utf8")).toBe("C");
    expect(fs.readFileSync(path.join(cwd, "draft"), "utf8")).toBe("keep");
    expect(fs.readFileSync(path.join(cwd, "blocked"), "utf8")).toBe("also keep");
    expect(fs.readFileSync(path.join(cwd, ".gitattributes"), "utf8")).toBe("blocked filter=broken\n");
    expect(git("show", ":file.txt")).toBe("B");
  });

  it("restores A and preserves staged B and the safety snapshot of C", () => {
    expect(restoreCheckpoint(cwd, ref).ok).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("A");
    expect(git("show", ":file.txt")).toBe("B");
    expect(fs.existsSync(path.join(cwd, "draft"))).toBe(false);
    const safety = git("for-each-ref", "--format=%(objectname) %(subject)", "refs/phren-agent/checkpoints")
      .split("\n").find((line) => line.endsWith(" pre-restore"))!.split(" ")[0];
    expect(git("show", safety + ":file.txt")).toBe("C");
    expect(git("show", safety + ":draft")).toBe("keep");
  });
});
