import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync, fork } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AgentSpawner } from "../multi/spawner.js";

const fixture = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const files = await import("node:fs");
  const paths = await import("node:path");
  fixture.home = files.realpathSync(files.mkdtempSync(paths.join(actual.tmpdir(), "worker-home-")));
  return { ...actual, homedir: () => fixture.home };
});
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  fork: vi.fn(() => Object.assign(new EventEmitter(), { send: vi.fn(), kill: vi.fn() })),
}));

const cwd = path.join(fixture.home, "repo");
function git(dir: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: dir, timeout: 5_000, encoding: "utf8", stdio: "pipe" }).trim();
}

beforeAll(() => {
  fs.mkdirSync(cwd);
  git(cwd, "init");
  git(cwd, "config", "user.name", "Test User");
  git(cwd, "config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(cwd, "tracked"), "initial");
  git(cwd, "add", "tracked");
  git(cwd, "commit", "--allow-empty", "-m", "initial");
});
afterAll(() => fs.rmSync(fixture.home, { recursive: true, force: true }));

function launch() {
  const spawner = new AgentSpawner();
  const id = spawner.spawn({ cwd, isolation: "worktree", task: "sample" });
  const worker = spawner.getAgent(id)!.worktree!;
  const child = vi.mocked(fork).mock.results.at(-1)!.value;
  return { spawner, worker, child };
}

describe("isolated workers", () => {
  it("gives two first launches separate branches and checkouts and removes clean ones", () => {
    const a = launch();
    const b = launch();
    expect(a.worker.path).not.toBe(b.worker.path);
    expect(a.worker.branch).not.toBe(b.worker.branch);
    for (const { worker, child } of [a, b]) {
      expect(child.send).toHaveBeenCalledWith(expect.objectContaining({ cwd: worker.path, worktreePath: worker.path }));
      child.emit("exit", 0);
      expect(fs.existsSync(worker.path)).toBe(false);
      expect(git(cwd, "branch", "--list", worker.branch)).toBe("");
    }
  });

  it("fails before forking or sending a task when Git cannot create a worktree", () => {
    const spawner = new AgentSpawner();
    vi.mocked(fork).mockClear();
    expect(() => spawner.spawn({ cwd: os.homedir(), isolation: "worktree", task: "sample" })).toThrow(/worktree/i);
    expect(fork).not.toHaveBeenCalled();
    expect(spawner.listAgents()).toEqual([]);
  });

  it.each(["--assume-unchanged", "--skip-worktree"])("keeps edits hidden by %s", (flag) => {
    const { worker, child } = launch();
    git(worker.path, "update-index", flag, "tracked");
    const file = path.join(worker.path, "tracked");
    fs.writeFileSync(file, "hidden change");
    expect(git(worker.path, "status", "--porcelain")).toBe("");
    child.emit("exit", 0);
    expect(fs.readFileSync(file, "utf8")).toBe("hidden change");
    expect(git(cwd, "branch", "--list", worker.branch)).toContain(worker.branch);
  });

  it.each(["failed status", "unmerged commit", "ignored draft"])("keeps the checkout and branch on shutdown with %s", async (reason) => {
    const { spawner, worker, child } = launch();
    const status = vi.fn();
    spawner.on("status", status);
    const file = path.join(worker.path, "draft");
    fs.writeFileSync(file, "keep");
    if (reason === "failed status") {
      const index = git(worker.path, "rev-parse", "--git-path", "index");
      fs.writeFileSync(path.resolve(worker.path, index), "broken index");
      expect(() => git(worker.path, "status", "--porcelain")).toThrow();
    } else if (reason === "unmerged commit") {
      git(worker.path, "add", "draft");
      git(worker.path, "commit", "-m", "worker change");
    } else {
      fs.writeFileSync(path.join(worker.path, ".gitignore"), "draft\n");
      git(worker.path, "add", ".gitignore");
      git(worker.path, "commit", "-m", "ignore draft");
      git(cwd, "merge", "--ff-only", worker.branch);
    }
    const head = git(cwd, "rev-parse", worker.branch);
    const shutdown = spawner.shutdown();
    child.emit("exit", 0);
    await shutdown;
    expect(fs.readFileSync(file, "utf8")).toBe("keep");
    expect(git(cwd, "rev-parse", worker.branch)).toBe(head);
    expect(status).toHaveBeenCalledWith(worker.agentId, expect.stringContaining(worker.path));
    expect(status).toHaveBeenCalledWith(worker.agentId, expect.stringContaining(worker.branch));
  }, 15_000);
});
