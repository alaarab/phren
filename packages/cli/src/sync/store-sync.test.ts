import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getRuntimeHealth } from "../governance/policy.js";
import { makeTempDir, writeFile } from "../test-helpers.js";
import { claimMaintenanceWriter, MAINTENANCE_LEASE_MS } from "./maintenance-writer.js";
import { runPollGit } from "./pull.js";
import { BACKUP_REF_PREFIX, STAGED_DIFF } from "./store-merge.js";
import { storeSyncState, syncStore } from "./store-sync.js";

const stageRead = vi.hoisted(() => ({ fail: false, failed: false }));
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    execFileSync(command: string, args: string[], options: object) {
      if (stageRead.fail && command === "git" && args[0] === "show" && args[1] === ":2:demo/review.md") {
        stageRead.failed = true;
        throw Object.assign(new Error("stage read timed out"), { code: "ETIMEDOUT" });
      }
      return actual.execFileSync(command, args, options);
    },
  };
});

const windows = process.platform === "win32";
vi.setConfig({ testTimeout: windows ? 60_000 : 20_000 });

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function temp(): string {
  const dir = makeTempDir("phren-store-sync-");
  cleanups.push(dir.cleanup);
  return fs.realpathSync(dir.path);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: windows ? 45_000 : 10_000,
  }).trim();
}

const summary = (stamp: string, body: string) =>
  `# demo\n\nHand-written intro.\n\n<!-- phren:knows:start at=${stamp} -->\n## What phren knows\n\n${body}\n<!-- phren:knows:end -->\n`;

/** A bare remote and two computers' clones of one store. */
function stores() {
  const root = temp();
  const remote = path.join(root, "remote.git");
  git(root, "init", "--bare", "--initial-branch=main", remote);
  const clone = (name: string) => {
    const dir = path.join(root, name);
    // Windows runners default core.autocrlf to true, which checks the merged
    // LF files out as CRLF on the other clone.
    git(root, "clone", "--quiet", "-c", "core.autocrlf=false", remote, dir);
    git(dir, "config", "user.email", "sync-test@example.com");
    git(dir, "config", "user.name", "Sync test");
    return dir;
  };
  const mini = clone("mini");
  writeFile(path.join(mini, ".gitignore"), ".runtime/\n.sessions/\n");
  writeFile(path.join(mini, "demo", "FINDINGS.md"), "# demo Findings\n\n## 2026-10-01\n\n- Base finding <!-- fid:f0000001 -->\n");
  writeFile(path.join(mini, "demo", "summary.md"), summary("2026-10-01T00:00:00.000Z", "- 1 finding."));
  git(mini, "add", ".");
  git(mini, "commit", "-m", "initial");
  git(mini, "push", "--quiet", "-u", "origin", "main");
  return { root, remote, mini, macbook: clone("macbook") };
}

it.each([false, true])("excludes legacy import backups from auto-save (team=%s)", async team => {
  const { mini } = stores();
  writeFile(path.join(mini, ".phren-import-demo-old", "previous", "FINDINGS.md"), "private");
  writeFile(path.join(mini, "demo", "summary.md"), "updated");
  await syncStore(mini, { team, git: runPollGit });
  expect(git(mini, "show", "HEAD:demo/summary.md")).toBe("updated");
  expect(git(mini, "ls-files")).not.toContain(".phren-import-");
});

it.each(["add", "reset"])("stops team sync on a failed %s", async operation => {
  const { mini: store } = stores();
  writeFile(path.join(store, "demo", "journal", "entry.md"), "- New finding\n");
  writeFile(path.join(store, "demo", "summary.md"), "# Updated\n");
  const result = await syncStore(store, {
    team: true,
    git: async (cwd, args) => {
      if (args[0] === operation && (operation === "reset" || args.includes("*/journal/*"))) {
        return { ok: false, output: "", error: "staging failed" };
      }
      return runPollGit(cwd, args);
    },
  });
  expect(result.status).toBe("error");
  expect(result.detail).toContain("staging failed");
  expect(git(store, "log", "-1", "--format=%s")).toBe("initial");
});

function commitAll(repo: string, message: string): void {
  git(repo, "add", ".");
  git(repo, "commit", "-m", message);
}

describe("syncStore with real Git clones", () => {
  function divergentReviews() {
    const clones = stores();
    const { mini, macbook } = clones;
    writeFile(path.join(mini, "demo/review.md"), "# Review\n- Base item\n");
    commitAll(mini, "base queue");
    git(mini, "push", "--quiet");
    git(macbook, "pull", "--ff-only");
    for (const [dir, item] of [[mini, "Incoming"], [macbook, "Local"]]) {
      fs.appendFileSync(path.join(dir, "demo/review.md"), "- " + item + " item\n");
      commitAll(dir, item);
    }
    git(mini, "push", "--quiet");
    git(macbook, "fetch", "--quiet");
    return clones;
  }

  it("leaves an abandoned team merge and unrelated staged contents for manual resolution", async () => {
    const { macbook, remote } = divergentReviews();
    expect(() => git(macbook, "merge", "origin/main")).toThrow();
    writeFile(path.join(macbook, "private-notes.txt"), "staged draft\n");
    git(macbook, "add", "private-notes.txt");
    writeFile(path.join(macbook, "private-notes.txt"), "later draft\n");
    const tip = git(remote, "rev-parse", "main");
    const outcome = await syncStore(macbook, { team: true, now: Date.now() + 7_200_000 });
    expect(outcome.status).toBe("busy");
    expect(git(remote, "rev-parse", "main")).toBe(tip);
    expect(git(remote, "ls-tree", "-r", "--name-only", "main")).not.toContain("private-notes.txt");
    expect(git(macbook, "show", ":private-notes.txt")).toBe("staged draft");
    expect(fs.readFileSync(path.join(macbook, "private-notes.txt"), "utf8")).toBe("later draft\n");
    expect(git(macbook, "ls-files", "-u")).toContain("demo/review.md");
  });

  it("finishes an abandoned team merge with only shared edits staged and leaves private files alone", async () => {
    const { macbook, remote } = divergentReviews();
    expect(() => git(macbook, "merge", "origin/main")).toThrow();
    writeFile(path.join(macbook, "demo/truths.md"), "- Keep both items\n");
    git(macbook, "add", "demo/truths.md");
    writeFile(path.join(macbook, "private-notes.txt"), "private draft\n");
    const outcome = await syncStore(macbook, { team: true, now: Date.now() + 7_200_000 });
    expect(outcome.status).toBe("pushed");
    expect(git(remote, "show", "main:demo/truths.md")).toContain("Keep both items");
    expect(git(remote, "ls-tree", "-r", "--name-only", "main")).not.toContain("private-notes.txt");
    expect(git(macbook, "status", "--porcelain")).toContain("?? private-notes.txt");
  });

  it("aborts without committing or pushing when the local review stage cannot be read", async () => {
    const { macbook, remote } = divergentReviews();
    const head = git(macbook, "rev-parse", "HEAD");
    const tip = git(remote, "rev-parse", "main");
    stageRead.fail = true;
    try {
      const outcome = await syncStore(macbook);
      expect(stageRead.failed).toBe(true);
      expect(outcome.status).toBe("conflict");
      expect(outcome.detail).toContain("demo/review.md");
      expect(git(macbook, "rev-parse", "HEAD")).toBe(head);
      expect(git(remote, "rev-parse", "main")).toBe(tip);
      expect(git(macbook, "show", "HEAD:demo/review.md")).toContain("Local item");
    } finally { stageRead.fail = false; }
  });

  it("blocks the commit and push when only the staged patch inspection fails", async () => {
    const { macbook, remote } = stores();
    const head = git(macbook, "rev-parse", "HEAD");
    writeFile(path.join(macbook, "demo/review.md"), "<<<<<<< HEAD\nlocal\n=======\nincoming\n>>>>>>> main\n");
    git(macbook, "add", "demo/review.md");
    let inspected = false;
    const outcome = await syncStore(macbook, { git: (cwd, args) => {
      if (args.join("\0") !== STAGED_DIFF.join("\0")) return runPollGit(cwd, args);
      inspected = true;
      return Promise.resolve({ ok: false, output: "", error: "maxBuffer exceeded" });
    } });
    expect(inspected).toBe(true);
    expect(outcome.status).toBe("error");
    expect(git(macbook, "rev-parse", "HEAD")).toBe(head);
    expect(git(remote, "rev-parse", "main")).toBe(head);
    expect(git(macbook, "show", ":demo/review.md")).toContain("<<<<<<< HEAD");
  });

  it("reconciles diverged history without losing either side and reports it", async () => {
    const { mini, macbook } = stores();
    fs.appendFileSync(path.join(mini, "demo", "FINDINGS.md"), "- Mini finding <!-- fid:f0000002 -->\n");
    writeFile(path.join(mini, "demo", "summary.md"), summary("2026-10-02T00:00:00.000Z", "- 2 findings (mini)."));
    commitAll(mini, "mini");
    git(mini, "push", "--quiet");
    fs.appendFileSync(path.join(macbook, "demo", "FINDINGS.md"), "- MacBook finding <!-- fid:f0000003 -->\n");
    writeFile(path.join(macbook, "demo", "summary.md"), summary("2026-10-03T00:00:00.000Z", "- 2 findings (macbook)."));
    commitAll(macbook, "macbook");
    git(macbook, "fetch", "--quiet");

    const before = await storeSyncState("primary", macbook);
    expect(before).toMatchObject({ diverged: true, ahead: 1, behind: 1 });
    expect(before.warning).toContain("diverged from its remote (1 ahead, 1 behind)");

    const outcome = await syncStore(macbook, { source: "test" });
    expect(outcome.status).toBe("pushed");
    expect(outcome.backupRef?.startsWith(BACKUP_REF_PREFIX)).toBe(true);
    expect(git(macbook, "rev-parse", outcome.backupRef!)).not.toBe(git(macbook, "rev-parse", "HEAD"));

    const findings = fs.readFileSync(path.join(macbook, "demo", "FINDINGS.md"), "utf8");
    for (const fid of ["f0000001", "f0000002", "f0000003"]) expect(findings).toContain(fid);
    // The generated block takes the remote's copy, the hand-written part stays.
    const knows = fs.readFileSync(path.join(macbook, "demo", "summary.md"), "utf8");
    expect(knows).toContain("(mini)");
    expect(knows).toContain("Hand-written intro.");
    for (const file of ["FINDINGS.md", "summary.md"]) {
      expect(fs.readFileSync(path.join(macbook, "demo", file), "utf8")).not.toMatch(/^(<{7}|>{7})/m);
    }

    const after = await storeSyncState("primary", macbook);
    expect(after).toMatchObject({ diverged: false, stale: false, ahead: 0, behind: 0 });
    expect(after.warning).toBeUndefined();
    expect(getRuntimeHealth(macbook).lastSync).toMatchObject({ lastPushStatus: "saved-pushed", lastPullStatus: "ok", ahead: 0, behind: 0 });

    // The other computer converges on the same content.
    expect((await syncStore(mini, { source: "test" })).status).toBe("updated");
  });

  it("switches a GitHub SSH remote whose key is refused to HTTPS through gh", async () => {
    if (windows) return;
    const { root, remote, macbook } = stores();
    const bin = path.join(root, "bin");
    // OpenSSH's refusal, and a gh that is signed in.
    writeFile(path.join(bin, "ssh"), "#!/bin/sh\necho 'git@github.com: Permission denied (publickey).' >&2\nexit 255\n");
    writeFile(path.join(bin, "gh"), "#!/bin/sh\n[ \"$1\" = auth ] && [ \"$2\" = token ] && { echo token; exit 0; }\nexit 0\n");
    fs.chmodSync(path.join(bin, "ssh"), 0o755);
    fs.chmodSync(path.join(bin, "gh"), 0o755);
    // HTTPS to GitHub lands on the local bare repository.
    const globalConfig = path.join(root, "gitconfig");
    writeFile(globalConfig, `[url "${remote}"]\n\tinsteadOf = https://github.com/owner/store.git\n`);
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv("GIT_SSH_COMMAND", path.join(bin, "ssh"));
    vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
    git(macbook, "remote", "set-url", "origin", "git@github.com:owner/store.git");
    writeFile(path.join(macbook, "demo", "notes", "2026-10-12.md"), "- a note\n");

    const outcome = await syncStore(macbook, { source: "test" });
    expect(outcome.status).toBe("pushed");
    expect(git(macbook, "config", "--get", "remote.origin.url")).toBe("https://github.com/owner/store.git");
    // An empty helper first, so a stale keychain entry cannot answer before gh.
    expect(git(macbook, "config", "--null", "--get-all", "credential.https://github.com.helper").split("\0")).toEqual(["", `!${path.join(bin, "gh")} auth git-credential`, ""]);
    expect(git(root, "--git-dir", remote, "log", "-1", "--format=%s")).toContain("auto-save phren");
  });

  it("records why a fetch failed, without the remote's credentials", async () => {
    const { macbook } = stores();
    // Nothing listens on port 1.
    git(macbook, "remote", "set-url", "origin", "http://user:hunter2@127.0.0.1:1/store.git");
    const outcome = await syncStore(macbook, { source: "test" });
    expect(outcome.status).toBe("error");
    const { lastError, lastPullDetail } = getRuntimeHealth(macbook).lastSync!;
    expect(lastError).toMatch(/^Fetch failed: fatal: unable to access /);
    const log = fs.readFileSync(path.join(macbook, ".runtime", "background-sync.log"), "utf8");
    expect(log).toContain("test: failed error: Fetch failed: fatal: unable to access ");
    expect(`${lastError}${lastPullDetail}${log}`).not.toContain("hunter2");
  });

  it("clears abandoned merge state and old backups before syncing", async () => {
    const { macbook, mini } = stores();
    writeFile(path.join(mini, "demo", "settings.yaml"), "mini\n");
    commitAll(mini, "mini");
    git(mini, "push", "--quiet");
    writeFile(path.join(macbook, "demo", "settings.yaml"), "macbook\n");
    commitAll(macbook, "macbook");
    git(macbook, "fetch", "--quiet");
    expect(() => git(macbook, "merge", "origin/main")).toThrow();
    git(macbook, "update-ref", `${BACKUP_REF_PREFIX}${Date.now()}`, "HEAD");
    const later = Date.now() + 15 * 86_400_000;

    const outcome = await syncStore(macbook, { now: later, source: "test" });
    expect(outcome.cleaned.some((line) => line.startsWith("aborted a merge"))).toBe(true);
    expect(outcome.cleaned.some((line) => line.startsWith("deleted backup"))).toBe(true);
    // A hand-written file with no merge strategy both sides edited is a real
    // conflict: named, not guessed.
    expect(outcome.status).toBe("conflict");
    expect(outcome.detail).toContain("demo/settings.yaml");
    expect(fs.existsSync(path.join(macbook, ".git", "MERGE_HEAD"))).toBe(false);
    expect(getRuntimeHealth(macbook).lastSync?.lastError).toContain("demo/settings.yaml");
  });
});

describe("maintenance writer lease", () => {
  it("lets one computer rewrite generated files until its lease lapses", () => {
    const store = temp();
    const now = Date.parse("2026-10-12T00:00:00Z");
    expect(claimMaintenanceWriter(store, "mini", now)).toEqual({ writer: true, holder: "mini" });
    expect(claimMaintenanceWriter(store, "macbook", now + 86_400_000)).toEqual({ writer: false, holder: "mini" });
    expect(claimMaintenanceWriter(store, "macbook", now + MAINTENANCE_LEASE_MS + 1)).toEqual({ writer: true, holder: "macbook" });
    expect(claimMaintenanceWriter(store, "mini", now + MAINTENANCE_LEASE_MS + 2)).toEqual({ writer: false, holder: "macbook" });
  });
});
