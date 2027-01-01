import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import type { Server } from "node:http";
import * as path from "node:path";
import { makeTempDir } from "../test-helpers.js";
import { createWebUiHttpServer } from "./server.js";

describe("web sync", () => {
  let tmp: ReturnType<typeof makeTempDir>;
  let store: string;
  let remote: string;
  let server: Server;
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: store, encoding: "utf8", timeout: 5000,
    env: { ...process.env, HOME: tmp.path, GIT_CONFIG_GLOBAL: path.join(tmp.path, ".gitconfig") },
  }).trim();

  async function sync() {
    const { port } = server.address() as { port: number };
    // No deadline of its own: the server runs git synchronously in this very process, so a timer here cannot fire
    // while git works. It fires after it, before the finished answer is read, and fails a sync that went well.
    const response = await fetch(`http://127.0.0.1:${port}/api/sync`, { method: "POST", body: new URLSearchParams({ message: "retry sync" }) });
    return await response.json() as { ok: boolean; error?: string };
  }

  beforeEach(async () => {
    tmp = makeTempDir("web-sync-");
    store = path.join(tmp.path, "store");
    remote = path.join(tmp.path, "remote.git");
    fs.mkdirSync(path.join(store, "app"), { recursive: true });
    // Every git process is slow on a busy Windows runner: settings are written, not set one by one, and git does
    // no upkeep of its own after a commit or a push.
    const noUpkeep = "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n[receive]\n\tautogc = false\n";
    git("init", "-q", "--template=", "-b", "main");
    fs.appendFileSync(path.join(store, ".git/config"), `${noUpkeep}[user]\n\tname = Example\n\temail = example@example.invalid\n`
      + `[remote "origin"]\n\turl = ${JSON.stringify(remote.replaceAll("\\", "/"))}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
    git("init", "-q", "--template=", "--bare", "-b", "main", remote);
    fs.appendFileSync(path.join(remote, "config"), noUpkeep);
    fs.writeFileSync(path.join(store, "script.sh"), "original\n");
    fs.writeFileSync(path.join(store, "app/FINDINGS.md"), "- Original finding\n");
    git("add", ".");
    git("commit", "-qm", "initial");
    git("push", "-qu", "origin", "main");
    server = createWebUiHttpServer(store, () => "page");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tmp.cleanup();
  });

  it("pushes only store paths and leaves the staged and unstaged script edits intact", async () => {
    const script = path.join(store, "script.sh");
    fs.writeFileSync(script, "staged\n");
    git("add", "script.sh");
    fs.writeFileSync(script, "unstaged\n");
    fs.appendFileSync(path.join(store, "app/FINDINGS.md"), "- Second finding\n");
    expect((await sync()).ok).toBe(true);
    expect(git("--git-dir", remote, "show", "main:app/FINDINGS.md", "main:script.sh")).toBe("- Original finding\n- Second finding\noriginal");
    expect(git("show", ":script.sh")).toBe("staged");
    expect(fs.readFileSync(script, "utf8")).toBe("unstaged\n");
    expect(git("status", "--porcelain", "--", "script.sh")).toBe("MM script.sh");
  });

  it("reports failed pushes on dirty and clean retries and pushes the pending commit once online", async () => {
    fs.renameSync(remote, remote + ".offline");
    fs.appendFileSync(path.join(store, "app/FINDINGS.md"), "- Pending change\n");
    expect(await sync()).toMatchObject({ ok: false, error: expect.stringMatching(/push/i) });
    // The server adds its own untracked runtime files; everything saved is committed.
    expect(git("status", "--porcelain", "--untracked-files=no")).toBe("");
    const pending = git("rev-parse", "HEAD");
    expect(await sync()).toMatchObject({ ok: false, error: expect.stringMatching(/push/i) });
    fs.renameSync(remote + ".offline", remote);
    expect((await sync()).ok).toBe(true);
    expect(git("--git-dir", remote, "rev-parse", "main")).toBe(pending);
  });
});
