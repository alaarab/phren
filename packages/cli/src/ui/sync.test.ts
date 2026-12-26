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
    const response = await fetch(`http://127.0.0.1:${port}/api/sync`, {
      method: "POST", body: new URLSearchParams({ message: "retry sync" }), signal: AbortSignal.timeout(8000),
    });
    return await response.json() as { ok: boolean; error?: string };
  }

  beforeEach(async () => {
    tmp = makeTempDir("web-sync-");
    store = path.join(tmp.path, "store");
    remote = path.join(tmp.path, "remote.git");
    fs.mkdirSync(path.join(store, "app"), { recursive: true });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Example");
    git("config", "user.email", "example@example.invalid");
    git("init", "-q", "--bare", "-b", "main", remote);
    git("remote", "add", "origin", remote);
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
    expect(git("--git-dir", remote, "show", "main:app/FINDINGS.md")).toContain("Second finding");
    expect(git("--git-dir", remote, "show", "main:script.sh")).toBe("original");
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
