/**
 * Team stores: the shared repo must actually receive what phren says it saved,
 * and must not be a weaker place to write a credential than the personal store.
 *
 * Both defects were real: push_changes' team commit/push block sat after a
 * try/catch whose every path returned, so it never ran; and the team branch of
 * add_finding reached appendTeamJournal without the secret scan or size caps
 * every other finding write goes through.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";
import { makeTempDir, grantAdmin } from "../test-helpers.js";
import { applyDreamProposals, findingVersions } from "../dream/apply.js";
import { register } from "../tools/finding.js";
import { addStoreToRegistry, removeStoreFromRegistry } from "../store-registry.js";
import { pullAtSessionStart } from "../cli/session-git.js";
import { syncAllStores } from "../sync/store-sync.js";
import type { McpContext } from "../tools/types.js";

// Real Git: each test runs dozens of git processes, which take 10-25x longer
// on the Windows runners than on Linux (as store-sync.test.ts sizes it).
vi.setConfig({ testTimeout: process.platform === "win32" ? 60_000 : 15_000, hookTimeout: process.platform === "win32" ? 60_000 : 10_000 });

const PROJECT = "shared-proj";

let tmpDir: string;
let cleanup: () => void;
let storePath: string;
let bareRemote: string;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    timeout: 15_000,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "phren test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "phren test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function initRepo(dir: string): void {
  git(dir, ["init", "--initial-branch=main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "phren test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
}

type ToolHandler = (args: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[] }>;

function makeMockServer() {
  const tools = new Map<string, ToolHandler>();
  return {
    registerTool(name: string, _meta: unknown, handler: ToolHandler) {
      tools.set(name, handler);
    },
    async call(name: string, args: Record<string, unknown>) {
      const handler = tools.get(name);
      if (!handler) throw new Error(`Tool "${name}" not registered`);
      const res = await handler(args);
      return JSON.parse(res.content[0].text);
    },
  };
}

let server: ReturnType<typeof makeMockServer>;
let indexed: string[];
let context: McpContext;

beforeEach(() => {
  ({ path: tmpDir, cleanup } = makeTempDir("phren-team-sync-"));
  grantAdmin(tmpDir);

  bareRemote = path.join(tmpDir, "remote.git");
  fs.mkdirSync(bareRemote, { recursive: true });
  git(bareRemote, ["init", "--bare", "--initial-branch=main"]);

  storePath = path.join(tmpDir, "team-store");
  fs.mkdirSync(path.join(storePath, PROJECT, "journal"), { recursive: true });
  initRepo(storePath);
  fs.writeFileSync(path.join(storePath, ".phren-team.yaml"), "name: acme\ndefault_role: team\n");
  fs.writeFileSync(path.join(storePath, "README.md"), "# team store\n");
  git(storePath, ["add", "-A"]);
  git(storePath, ["commit", "-m", "init"]);
  git(storePath, ["remote", "add", "origin", bareRemote]);
  git(storePath, ["push", "-u", "origin", "main"]);

  addStoreToRegistry(tmpDir, {
    id: "aabbccdd",
    name: "acme",
    path: storePath,
    role: "team",
    sync: "managed-git",
    projects: [PROJECT],
  });

  // The primary store is a clean repo of its own (the team store is ignored
  // so it is not swept into the primary's commit).
  fs.writeFileSync(path.join(tmpDir, ".gitignore"), "team-store/\nremote.git/\n.runtime/\n");
  initRepo(tmpDir);
  git(tmpDir, ["add", "-A"]);
  git(tmpDir, ["commit", "-m", "init"]);

  server = makeMockServer();
  indexed = [];
  context = {
    phrenPath: tmpDir,
    profile: "test",
    db: () => { throw new Error("unused"); },
    rebuildIndex: async () => {},
    updateFileInIndex: (file: string) => { indexed.push(file); },
    withWriteQueue: async <T>(fn: () => Promise<T>) => fn(),
  };
  register(server as never, context);
});

afterEach(() => {
  cleanup();
});

describe("push_changes syncs team stores", () => {
  it("commits and pushes a new journal entry to the shared remote", async () => {
    fs.writeFileSync(path.join(storePath, PROJECT, "journal", "2026-08-16-alice.md"), "## 2026-08-16 (alice)\n\n- [pattern] Retries need jitter\n");

    const result = await server.call("push_changes", {});
    expect(result.ok).toBe(true);
    expect(result.data.teamStores).toEqual([{ store: "acme", pushed: true }]);

    // The remote actually has it, not just a local commit.
    const blob = git(bareRemote, ["show", `main:${PROJECT}/journal/2026-08-16-alice.md`]);
    expect(blob).toContain("Retries need jitter");
  });

  it("pushes a dream run and applied decision alongside its finding change", async () => {
    const runId = "20261106T120000Z-ac613f";
    const projectDir = path.join(storePath, PROJECT);
    const dreams = path.join(projectDir, "dreams");
    fs.mkdirSync(dreams);
    fs.writeFileSync(path.join(projectDir, "FINDINGS.md"), "# Findings\n\n## 2026-11-06\n\n- Deployments require VPN access. <!-- fid:aaaa1111 -->\n");
    git(storePath, ["add", "--", `${PROJECT}/FINDINGS.md`]);
    git(storePath, ["commit", "-m", "save a finding"]);
    git(storePath, ["push"]);
    fs.writeFileSync(path.join(dreams, `${runId}.json`), JSON.stringify({
      changeset: { project: PROJECT, runId, changes: [{ op: "retract", findingId: "aaaa1111", reason: "Retired deployment path", evidence: [] }] },
      mode: "propose", findingVersions: findingVersions(storePath, PROJECT),
      outcomes: [{ index: 0, op: "retract", status: "proposed" }], dropped: [],
    }));
    fs.writeFileSync(path.join(dreams, "last-run.json"), "{}\n");
    fs.writeFileSync(path.join(dreams, "journal.md"), "# Dream journal\n");
    expect((await applyDreamProposals(storePath, PROJECT, runId, [0])).outcomes[0].status).toBe("applied");

    const result = await server.call("push_changes", {});
    expect(result.data.teamStores).toEqual([{ store: "acme", pushed: true }]);
    const peer = path.join(tmpDir, "peer-team");
    git(tmpDir, ["clone", bareRemote, peer]);
    const peerDreams = path.join(peer, PROJECT, "dreams");
    expect(JSON.parse(fs.readFileSync(path.join(peerDreams, `${runId}.json`), "utf8")).changeset.runId).toBe(runId);
    const decisions = path.join(peerDreams, "decisions", runId);
    const [decision] = fs.readdirSync(decisions);
    expect(JSON.parse(fs.readFileSync(path.join(decisions, decision), "utf8"))).toMatchObject({ runId, index: 0, op: "retract", outcome: "applied" });
    expect(fs.readFileSync(path.join(peer, PROJECT, "FINDINGS.md"), "utf8")).toContain('phren:status "retracted"');
    expect(fs.existsSync(path.join(peerDreams, "last-run.json"))).toBe(false);
    expect(fs.existsSync(path.join(peerDreams, "journal.md"))).toBe(false);
  });

  it("does not stage files outside the team-safe pathspecs", async () => {
    fs.writeFileSync(path.join(storePath, PROJECT, "journal", "2026-08-16-bob.md"), "- [gotcha] X\n");
    fs.writeFileSync(path.join(storePath, "secrets.txt"), "not team-safe\n");

    await server.call("push_changes", {});

    const remoteFiles = git(bareRemote, ["ls-tree", "-r", "--name-only", "main"]).split("\n");
    expect(remoteFiles).toContain(`${PROJECT}/journal/2026-08-16-bob.md`);
    expect(remoteFiles).not.toContain("secrets.txt");
  });

  it.each([
    ["the periodic store sync", async () => { await syncAllStores(tmpDir, { source: "test" }); }],
    ["the session start pull", async () => { await pullAtSessionStart(storePath, undefined, undefined, true); }],
  ])("%s commits only team paths, and leaves other staged files alone", async (_label, sync) => {
    fs.writeFileSync(path.join(storePath, PROJECT, "journal", "2026-08-16-bob.md"), "- [gotcha] X\n");
    fs.writeFileSync(path.join(storePath, "private-notes.txt"), "not for colleagues\n");
    fs.writeFileSync(path.join(storePath, "staged-notes.txt"), "not for colleagues either\n");
    git(storePath, ["add", "staged-notes.txt"]);

    await sync();

    const committed = git(storePath, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n");
    expect(committed).toContain(`${PROJECT}/journal/2026-08-16-bob.md`);
    expect(committed).not.toContain("private-notes.txt");
    expect(committed).not.toContain("staged-notes.txt");
    expect(git(storePath, ["status", "--porcelain"])).toContain("A  staged-notes.txt");
  });

  it("repairs registered team stores with their bootstrap and restricted staging", async () => {
    fs.writeFileSync(path.join(storePath, PROJECT, "FINDINGS.md"), "# Findings\n");
    fs.writeFileSync(path.join(storePath, "personal.txt"), "private");
    const { managesStoreGit } = await import("../init/setup.js");
    expect(managesStoreGit(storePath, true)).toBe(true);
    expect(managesStoreGit(storePath)).toBe(false);
    const home = path.join(tmpDir, "home");
    fs.mkdirSync(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("PHREN_PATH", tmpDir);
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(home, "bridge"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(home, ".claude"));
    vi.stubEnv("CODEX_HOME", path.join(home, ".codex"));
    vi.stubEnv("COPILOT_HOME", path.join(home, ".copilot"));
    try {
      const { runDoctor } = await import("../link/doctor.js");
      await runDoctor(tmpDir, true, false);
    } finally {
      vi.unstubAllEnvs();
    }
    const files = git(bareRemote, ["ls-tree", "-r", "--name-only", "main"]);
    expect(files).toContain(PROJECT + "/FINDINGS.md");
    expect(files).not.toContain("personal.txt");
  }, 60_000);

  it("never pushes a pull-only team store", async () => {
    removeStoreFromRegistry(tmpDir, "acme");
    addStoreToRegistry(tmpDir, { id: "aabbccdd", name: "acme", path: storePath, role: "team", sync: "pull-only", projects: [PROJECT] });
    fs.writeFileSync(path.join(storePath, "local.md"), "local\n");
    git(storePath, ["add", "local.md"]);
    git(storePath, ["commit", "-m", "local only"]);

    const result = await server.call("push_changes", {});
    expect(result.data.teamStores).toBeUndefined();
    expect(git(bareRemote, ["ls-tree", "-r", "--name-only", "main"])).not.toContain("local.md");
  });

  it.each([["team", () => storePath], ["primary", () => tmpDir]])("does not conclude an unfinished merge in the %s store", async (_label, root) => {
    const store = root();
    const file = path.join(store, PROJECT, "FINDINGS.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const commit = (text: string) => {
      fs.writeFileSync(file, text);
      git(store, ["add", "--", `${PROJECT}/FINDINGS.md`]);
      git(store, ["commit", "-m", "edit"]);
    };
    commit("# base\n");
    git(store, ["checkout", "--quiet", "-b", "other"]);
    commit("# theirs\n");
    git(store, ["checkout", "--quiet", "main"]);
    commit("# ours\n");
    try { git(store, ["merge", "other"]); } catch { /* expected conflict */ }
    const head = git(store, ["rev-parse", "HEAD"]);

    await server.call("push_changes", {});

    expect(git(store, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(store, ["status", "--porcelain"])).toContain(`UU ${PROJECT}/FINDINGS.md`);
  });

  it("reports a team push failure instead of hiding it", async () => {
    git(storePath, ["remote", "set-url", "origin", path.join(tmpDir, "does-not-exist.git")]);
    fs.writeFileSync(path.join(storePath, PROJECT, "journal", "2026-08-16-carol.md"), "- [decision] Y\n");

    const result = await server.call("push_changes", {});
    expect(result.data.teamStores).toHaveLength(1);
    expect(result.data.teamStores[0].pushed).toBe(false);
    expect(result.data.teamStores[0].error).toBeTruthy();
    expect(result.message).toContain('Team store "acme" failed');
  });
});

describe("push_changes in the primary store", () => {
  it("leaves the application index alone when push_changes runs in a nested store", async () => {
    const nested = path.join(tmpDir, "nested");
    grantAdmin(nested);
    fs.writeFileSync(path.join(tmpDir, "app.ts"), "export {};\n");
    git(tmpDir, ["add", "app.ts"]);
    const head = git(tmpDir, ["rev-parse", "HEAD"]);
    const index = fs.readFileSync(path.join(tmpDir, ".git/index"));
    register(server as never, { ...context, phrenPath: nested });
    expect((await server.call("push_changes", {})).data.pushed).toBe(false);
    expect(git(tmpDir, ["rev-parse", "HEAD"])).toBe(head);
    expect(fs.readFileSync(path.join(tmpDir, ".git/index"))).toEqual(index);
  });

  it("retries a push that failed after its commit, instead of saying all is up to date", async () => {
    const remote = path.join(tmpDir, "remote.git", "primary.git");
    fs.mkdirSync(remote);
    git(remote, ["init", "--bare", "--initial-branch=main"]);
    git(tmpDir, ["remote", "add", "origin", remote]);
    git(tmpDir, ["push", "-u", "origin", "main"]);
    fs.writeFileSync(path.join(tmpDir, "saved-offline.md"), "saved\n");
    git(tmpDir, ["add", "saved-offline.md"]);
    git(tmpDir, ["commit", "-m", "committed while offline"]);

    const result = await server.call("push_changes", {});
    expect(result.data.pushed).toBe(true);
    expect(git(remote, ["ls-tree", "-r", "--name-only", "main"])).toContain("saved-offline.md");
  });
});

describe("add_finding into a team store", () => {
  function journalText(): string {
    const dir = path.join(storePath, PROJECT, "journal");
    if (!fs.existsSync(dir)) return "";
    return fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
  }

  function addFinding(finding: string | string[]) {
    return server.call("add_finding", { project: `acme/${PROJECT}`, finding });
  }

  it("writes an ordinary finding to the journal and indexes it", async () => {
    const result = await addFinding("Retries need jitter to avoid thundering herds");
    expect(result.ok).toBe(true);
    expect(journalText()).toContain("Retries need jitter");
    expect(indexed.some((f) => f.includes(path.join(PROJECT, "journal")))).toBe(true);
  });

  it("refuses a credential instead of writing it to the shared repo", async () => {
    const result = await addFinding("auth works with key AKIAABCDEFGHIJKLMNOP for the uploader");
    expect(result.ok).toBe(false);
    expect(String(result.error)).toMatch(/AWS access key/);
    expect(journalText()).not.toContain("AKIAABCDEFGHIJKLMNOP");
  });

  it("keeps the clean findings from a batch and reports the rejected one", async () => {
    const result = await addFinding([
      "The queue drains fastest with 4 workers",
      "the uploader uses AKIAABCDEFGHIJKLMNOP",
    ]);
    expect(result.ok).toBe(true);
    expect(journalText()).toContain("drains fastest with 4 workers");
    expect(journalText()).not.toContain("AKIAABCDEFGHIJKLMNOP");
    expect(result.data.rejected).toHaveLength(1);
  });

  it("applies the same size caps as the personal store", async () => {
    const tooLong = await addFinding("x".repeat(5001));
    expect(tooLong.ok).toBe(false);
    expect(String(tooLong.error)).toContain("5000");

    const tooMany = await addFinding(Array.from({ length: 101 }, (_, i) => `finding ${i}`));
    expect(tooMany.ok).toBe(false);
    expect(String(tooMany.error)).toContain("100");
    expect(journalText()).not.toContain("finding 0");
  });
});
