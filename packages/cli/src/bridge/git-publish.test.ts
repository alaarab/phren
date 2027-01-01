import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { checkRollup, gitPulls, gitStatus, invalidatePulls } from "./git.js";
import { gitCommit, gitPullRequest, gitPush, requestFields, runCombined } from "./git-publish.js";
import { BridgeError } from "./protocol.js";

const execFileAsync = promisify(execFile);

/** A stub `gh` whose answers come from files next to it, so a test can say
 * signed in or not, and what `pr create` and `pr view` print. Every call is
 * appended to `calls.log`. */
const GH_STUB = `#!/bin/sh
dir=$(dirname "$0")
echo "$*" >> "$dir/calls.log"
case "$1" in
  --version) echo "gh version 2.0.0"; exit 0 ;;
  auth) if [ -f "$dir/signed-in" ]; then echo "Logged in to github.com account sam"; exit 0; fi
        echo "You are not logged into any GitHub hosts. To log in, run: gh auth login" >&2; exit 1 ;;
  pr)
    case "$2" in
      create) cat "$dir/create.out"; exit $(cat "$dir/create.code") ;;
      list) echo '[]'; exit 0 ;;
      view) if [ -f "$dir/view.json" ]; then cat "$dir/view.json"; exit 0; fi
            echo "no pull requests found for branch" >&2; exit 1 ;;
    esac ;;
esac
exit 2
`;

describe("git publish routes", () => {
  const saved = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  let scratch: string;
  let stub: string;
  let bareBin: string;

  beforeAll(async () => {
    scratch = await realpath(await mkdtemp(path.join(tmpdir(), "phren-publish-")));
    stub = path.join(scratch, "gh-stub");
    await mkdir(stub);
    await writeFile(path.join(stub, "gh"), GH_STUB);
    await chmod(path.join(stub, "gh"), 0o755);
    // A PATH with Git and nothing else, for "gh is not installed".
    bareBin = path.join(scratch, "bare-bin");
    await mkdir(bareBin);
    const gitBinary = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
    await symlink(gitBinary, path.join(bareBin, "git"));
    // The machine's own global config (hooksPath, signing) must not leak in.
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    process.env.PATH = `${stub}${path.delimiter}${saved.PATH}`;
  });
  afterAll(async () => {
    process.env.PATH = saved.PATH;
    if (saved.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved.GIT_CONFIG_GLOBAL;
    await rm(scratch, { recursive: true, force: true });
  });

  let created: string[] = [];
  afterEach(async () => {
    process.env.PATH = `${stub}${path.delimiter}${saved.PATH}`;
    for (const file of ["signed-in", "create.out", "create.code", "view.json", "calls.log"]) await rm(path.join(stub, file), { force: true });
    for (const dir of created) await rm(dir, { recursive: true, force: true });
    created = [];
  });

  /** A clone of a bare remote whose `main` has one commit, with origin/HEAD recorded. */
  async function clone() {
    const base = await mkdtemp(path.join(scratch, "repo-"));
    created.push(base);
    const remote = path.join(base, "remote.git"), root = path.join(base, "work");
    const run = async (cwd: string, ...args: string[]) => (await execFileAsync("git", ["-C", cwd, ...args])).stdout;
    await execFileAsync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    await execFileAsync("git", ["init", "-q", "-b", "main", root]);
    await run(root, "config", "user.name", "sam");
    await run(root, "config", "user.email", "sam@example.com");
    await writeFile(path.join(root, "README.md"), "one\n");
    await run(root, "add", ".");
    await run(root, "commit", "-qm", "start");
    await run(root, "remote", "add", "origin", remote);
    await run(root, "push", "-q", "-u", "origin", "main");
    await run(root, "remote", "set-head", "origin", "main");
    // A bare remote on disk has no host in its URL; name it, as a self-hosted remote would be.
    await run(root, "config", "remote.origin.phrenHost", "github");
    const git = (...args: string[]) => run(root, ...args);
    const remoteGit = (...args: string[]) => run(remote, ...args);
    return { root, remote, git, remoteGit };
  }

  async function rejects(promise: Promise<unknown>, status: number, text: RegExp) {
    const error = await promise.then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(BridgeError);
    expect((error as BridgeError).status).toBe(status);
    expect((error as BridgeError).message).toMatch(text);
  }

  it("publishes in the selected checkout despite inherited repository variables", async () => {
    const { root, git, remoteGit } = await clone();
    const other = await clone();
    await writeFile(path.join(root, "a"), "ours");
    await git("add", "a");
    const { indexTree } = await gitStatus(root);
    vi.stubEnv("GIT_DIR", path.join(other.root, ".git"));
    try {
      expect(await gitCommit(root, "Selected", indexTree)).toMatchObject({ ok: true, subject: "Selected" });
      expect(await gitPush(root, true, await pushReview(root))).toMatchObject({ ok: true });
    } finally { vi.unstubAllEnvs(); }
    expect((await remoteGit("log", "-1", "--format=%s")).trim()).toBe("Selected");
    expect((await other.git("log", "-1", "--format=%s")).trim()).toBe("start");
  });

  it("accepts legacy commits and confirmed pushes", async () => {
    const { root, git } = await clone();
    await writeFile(path.join(root, "a"), "legacy");
    await git("add", "a");
    expect(await gitCommit(root, "Legacy")).toMatchObject({ ok: true });
    expect(await gitPush(root, true)).toMatchObject({ ok: true });
  });

  it("keeps hook fixes in sync with the live index", async () => {
    const { root, git } = await clone();
    const hook = path.join(root, ".git/hooks/pre-commit");
    await writeFile(hook, "#!/bin/sh\necho fixed > a\ngit add a\n", { mode: 0o755 });
    await writeFile(path.join(root, ".git/hooks/post-commit"), "#!/bin/sh\necho later > b\ngit add b\n", { mode: 0o755 });
    await writeFile(path.join(root, "a"), "before");
    await git("add", "a");
    expect(await gitCommit(root, "Format", (await gitStatus(root)).indexTree)).toMatchObject({ ok: true });
    expect((await git("show", "HEAD:a")).trim()).toBe("fixed");
    expect((await git("diff", "--cached", "--name-only")).trim()).toBe("b");
    expect(await git("ls-tree", "HEAD", "b")).toBe("");
  });

  it("reports hook output and keeps a subsequent staged edit", async () => {
    const { root, git } = await clone();
    const hook = path.join(root, ".git/hooks/pre-commit");
    await writeFile(hook, "#!/bin/sh\necho fixed > a\ngit add a\n", { mode: 0o755 });
    await writeFile(path.join(root, ".git/hooks/post-commit"), "#!/bin/sh\necho later > a\ngit add a\ngit diff --cached --name-status\n", { mode: 0o755 });
    await writeFile(path.join(root, "a"), "before");
    await git("add", "a");
    expect(await gitCommit(root, "Format", (await gitStatus(root)).indexTree)).toMatchObject({
      ok: true, output: expect.stringContaining("M\ta"),
    });
    expect((await git("show", "HEAD:a")).trim()).toBe("fixed");
    expect((await git("show", ":a")).trim()).toBe("later");
  });

  it.each(["branch", "HEAD"])("refuses a changed %s despite identical index contents", async change => {
    const { root, git } = await clone();
    await writeFile(path.join(root, "a"), "staged");
    await git("add", "a");
    const { indexTree } = await gitStatus(root);
    if (change === "branch") await git("checkout", "-qb", "other");
    else await git("commit", "--allow-empty", "--only", "-qm", "new base");
    const head = await git("rev-parse", "HEAD");
    await rejects(gitCommit(root, "stale", indexTree), 409, /review/i);
    expect(await git("rev-parse", "HEAD")).toBe(head);
    expect(await git("show", ":a")).toBe("staged");
  });

  it.each(["a", "b"])("commits pre-commit edits to %s through the same live index", async file => {
    const { root, git } = await clone();
    const hook = path.join(root, ".git/hooks/pre-commit");
    await writeFile(hook, `#!/bin/sh
echo fixed > a
git add a
echo later > ${file}
GIT_INDEX_FILE=.git/index git add ${file}
`, { mode: 0o755 });
    await writeFile(path.join(root, "a"), "before");
    await git("add", "a");
    expect(await gitCommit(root, "Format", (await gitStatus(root)).indexTree)).toMatchObject({ ok: true });
    expect((await git("show", "HEAD:a")).trim()).toBe(file === "a" ? "later" : "fixed");
    expect((await git("show", `HEAD:${file}`)).trim()).toBe("later");
    expect((await git("show", `:${file}`)).trim()).toBe("later");
    expect(await git("diff", "--cached", "--name-only")).toBe("");
  });

  it("uses the checkout index for a reviewed commit", async () => {
    const { root, git } = await clone();
    await writeFile(path.join(root, ".git/hooks/pre-commit"), '#!/bin/sh\ntest "$GIT_INDEX_FILE" -ef .git/index\n', { mode: 0o755 });
    await writeFile(path.join(root, "a"), "staged");
    await git("add", "a");
    expect(await gitCommit(root, "live", (await gitStatus(root)).indexTree)).toMatchObject({ ok: true });
  });

  it("reports a successful push even when the fetch refspec excludes its upstream", async () => {
    const { root, git, remoteGit } = await clone();
    await git("branch", "--unset-upstream");
    await git("update-ref", "-d", "refs/remotes/origin/main");
    await git("config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other");
    await git("commit", "--allow-empty", "-qm", "pushed");
    expect(await gitPush(root, true, await pushReview(root))).toMatchObject({
      ok: true, setUpstream: false, output: expect.stringMatching(/could not set.*upstream/i),
    });
    expect(await remoteGit("rev-parse", "main")).toBe(await git("rev-parse", "HEAD"));
  });

  it("rejects a changed staged snapshot without moving HEAD", async () => {
    const { root, git } = await clone();
    const head = await git("rev-parse", "HEAD");
    await writeFile(path.join(root, "a"), "reviewed");
    await git("add", "a");
    const { indexTree } = await gitStatus(root);
    await writeFile(path.join(root, "b"), "unrelated");
    await git("add", "b");
    await expect(gitCommit(root, "Only A", indexTree)).rejects.toMatchObject({ status: 409 });
    expect(await git("rev-parse", "HEAD")).toBe(head);
  });

  it("commits only what is staged and needs a message and a staged change", async () => {
    const { root, git } = await clone();
    await rejects(gitCommit(root, "Nothing yet"), 409, /Nothing is staged/);
    await writeFile(path.join(root, "README.md"), "one\ntwo\n");
    await writeFile(path.join(root, "staged.txt"), "staged\n");
    await git("add", "staged.txt");
    await rejects(gitCommit(root, "   "), 400, /commit message/);
    await rejects(gitCommit(root, 42), 400, /commit message/);
    const result = await gitCommit(root, "Add the staged file\n\nWith a body.", (await gitStatus(root)).indexTree);
    expect(result).toMatchObject({ ok: true, subject: "Add the staged file", branch: "main" });
    expect(String(result.sha)).toMatch(/^[0-9a-f]{40}$/);
    expect(await git("show", "--name-only", "--format=%B", "HEAD")).toContain("With a body.");
    expect((await git("show", "--name-only", "--format=", "HEAD")).trim()).toBe("staged.txt");
    // The unstaged edit stays in the working tree, uncommitted.
    expect((await gitStatus(root)).files).toEqual([expect.objectContaining({ path: "README.md", staged: false })]);
  });

  it("runs the pre-commit hook and reports its refusal verbatim", async () => {
    const { root, git } = await clone();
    const hook = path.join(root, ".git/hooks/pre-commit");
    await writeFile(hook, "#!/bin/sh\necho 'lint: 2 problems'\necho '  src/a.ts:1  missing semicolon' >&2\nexit 1\n");
    await chmod(hook, 0o755);
    await writeFile(path.join(root, "a.ts"), "x\n");
    await git("add", "a.ts");
    const refused = await gitCommit(root, "Should not land", (await gitStatus(root)).indexTree);
    expect(refused).toEqual({ ok: false, output: "lint: 2 problems\n  src/a.ts:1  missing semicolon" });
    expect((await git("log", "--format=%s")).trim()).toBe("start");
    // Still staged, so the person can fix and try again.
    expect((await git("diff", "--cached", "--name-only")).trim()).toBe("a.ts");
    await writeFile(hook, "#!/bin/sh\nexit 0\n");
    expect(await gitCommit(root, "Lands", (await gitStatus(root)).indexTree)).toMatchObject({ ok: true, subject: "Lands" });
  });

  it("pushes a new branch to origin and sets its upstream, then pushes to that upstream", async () => {
    const { root, git, remoteGit } = await clone();
    await git("checkout", "-q", "-b", "feature/finish");
    await writeFile(path.join(root, "b.txt"), "b\n");
    await git("add", "b.txt");
    await gitCommit(root, "Feature work", (await gitStatus(root)).indexTree);
    const first = await gitPush(root, undefined);
    expect(first).toMatchObject({ ok: true, branch: "feature/finish", remote: "origin", upstream: "origin/feature/finish", setUpstream: true });
    expect((await git("rev-parse", "--abbrev-ref", "feature/finish@{upstream}")).trim()).toBe("origin/feature/finish");
    expect((await remoteGit("rev-parse", "feature/finish")).trim()).toBe((await git("rev-parse", "HEAD")).trim());
    expect((await gitStatus(root)).ahead).toBe(0);
    await writeFile(path.join(root, "b.txt"), "b\nc\n");
    await git("add", "b.txt");
    await gitCommit(root, "More work", (await gitStatus(root)).indexTree);
    expect(await gitPush(root, undefined)).toMatchObject({ ok: true, setUpstream: false, upstream: "origin/feature/finish" });
    expect((await remoteGit("rev-parse", "feature/finish")).trim()).toBe((await git("rev-parse", "HEAD")).trim());
  });

  async function pushReview(root: string) {
    return gitPush(root, undefined).then(() => { throw new Error("Expected confirmation"); }, (error: BridgeError) => error.details?.pushReview);
  }

  it("pushes to the same system-rewritten destination it reviewed", async () => {
    const { root, remote, git, remoteGit } = await clone();
    const other = await clone();
    await git("push", "--force", other.remote, "main");
    const before = await remoteGit("rev-parse", "main");
    await git("commit", "--allow-empty", "-qm", "pending");
    const config = path.join(root, "system.config");
    await git("config", "--file", config, `url.${other.remote}.pushInsteadOf`, remote);
    vi.stubEnv("GIT_CONFIG_SYSTEM", config);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "0");
    try {
      const token = await pushReview(root);
      expect(token).toBeTruthy();
      expect(await gitPush(root, true, token)).toMatchObject({ ok: true });
      expect(await remoteGit("rev-parse", "main")).toBe(before);
      expect(await other.remoteGit("rev-parse", "main")).toBe(await git("rev-parse", "HEAD"));
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["master", "feature"])("guards master without a recorded remote HEAD from %s", async branch => {
    const { root, git, remoteGit } = await clone();
    await remoteGit("branch", "master", "main");
    await remoteGit("symbolic-ref", "HEAD", "refs/heads/master");
    await git("remote", "set-head", "origin", "--delete");
    await git("checkout", "-qb", "master");
    if (branch !== "master") {
      await git("checkout", "-qb", branch);
      await git("config", "branch.feature.remote", "origin");
      await git("config", "branch.feature.merge", "refs/heads/master");
    }
    await git("commit", "--allow-empty", "-qm", "Pending");
    const before = await remoteGit("show-ref");
    await expect(gitPush(root, undefined)).rejects.toMatchObject({ status: 409, details: { defaultBranch: "master" } });
    expect(await remoteGit("show-ref")).toBe(before);
  });

  it("rejects a stale push confirmation after switching branches", async () => {
    const { root, git, remoteGit } = await clone();
    const before = await remoteGit("show-ref");
    const review = await pushReview(root);
    await git("checkout", "-qb", "feature");
    await git("commit", "--allow-empty", "-qm", "Unpublished");
    await expect(gitPush(root, true, review)).rejects.toMatchObject({ status: 409 });
    expect(await remoteGit("show-ref")).toBe(before);
  });

  it("refuses the default branch unless confirmed, and never forces a rejected push", async () => {
    const { root, git, remote } = await clone();
    expect((await gitStatus(root)).defaultBranch).toBe("main");
    await writeFile(path.join(root, "c.txt"), "c\n");
    await git("add", "c.txt");
    await gitCommit(root, "On main", (await gitStatus(root)).indexTree);
    await rejects(gitPush(root, undefined), 409, /main is the default branch/);
    await rejects(gitPush(root, "yes"), 409, /default branch/);
    expect(await gitPush(root, true, await pushReview(root))).toMatchObject({ ok: true, branch: "main", upstream: "origin/main" });

    // Someone else moves the remote; our diverged commit is rejected, not forced.
    const other = path.join(path.dirname(root), "other");
    await execFileAsync("git", ["clone", "-q", remote, other]);
    await writeFile(path.join(other, "d.txt"), "d\n");
    await execFileAsync("git", ["-C", other, "add", "d.txt"]);
    await execFileAsync("git", ["-C", other, "-c", "user.name=sam", "-c", "user.email=sam@example.com", "commit", "-qm", "theirs"]);
    await execFileAsync("git", ["-C", other, "push", "-q", "origin", "main"]);
    const theirs = (await execFileAsync("git", ["-C", other, "rev-parse", "HEAD"])).stdout.trim();
    await writeFile(path.join(root, "e.txt"), "e\n");
    await git("add", "e.txt");
    await gitCommit(root, "Ours", (await gitStatus(root)).indexTree);
    const rejected = await gitPush(root, true, await pushReview(root));
    expect(rejected.ok).toBe(false);
    expect(String(rejected.output)).toMatch(/rejected/);
    expect((await execFileAsync("git", ["--git-dir", remote, "rev-parse", "main"])).stdout.trim()).toBe(theirs);
  });

  it("refuses a detached HEAD and a branch with no upstream and no origin", async () => {
    const { root, git } = await clone();
    await git("checkout", "-q", "--detach");
    await rejects(gitPush(root, true), 409, /detached/);
    await git("checkout", "-q", "-b", "topic");
    await git("remote", "remove", "origin");
    await rejects(gitPush(root, undefined), 409, /no origin remote/);
  });

  // The fake gh is a /bin/sh script, which Windows cannot execute.
  it.skipIf(process.platform === "win32")("publishes only the branch and commit the client looked at", async () => {
    const { root, git, remoteGit } = await clone();
    await git("checkout", "-q", "-b", "feature/seen");
    await git("commit", "-q", "--allow-empty", "-m", "Seen");
    const head = (await git("rev-parse", "HEAD")).trim();
    await git("commit", "-q", "--allow-empty", "-m", "Nobody saw this");
    await expect(gitPush(root, undefined, undefined, { branch: "feature/seen", head })).rejects.toMatchObject({ status: 409, details: { code: "git-head-changed" } });
    await git("reset", "-q", "--hard", head);
    await git("checkout", "-q", "-b", "feature/other");
    await expect(gitPush(root, undefined, undefined, { branch: "feature/seen", head })).rejects.toMatchObject({ status: 409, details: { code: "git-branch-changed" } });
    await expect(gitPullRequest(root, false, { branch: "feature/seen", head })).rejects.toMatchObject({ status: 409, details: { code: "git-branch-changed" } });
    expect((await remoteGit("branch", "--list", "feature/*")).trim()).toBe("");

    await git("checkout", "-q", "feature/seen");
    await expect(gitPullRequest(root, false, { branch: "feature/seen", head })).rejects.toMatchObject({ status: 409, details: { code: "git-head-changed" } });
    expect(await gitPush(root, undefined, undefined, { branch: "feature/seen", head })).toMatchObject({ ok: true, setUpstream: true, upstream: "origin/feature/seen" });
    expect((await remoteGit("rev-parse", "feature/seen")).trim()).toBe(head);
    expect((await git("rev-parse", "--abbrev-ref", "feature/seen@{upstream}")).trim()).toBe("origin/feature/seen");
    // Past both checks: gh is asked, and is not signed in.
    expect(await gitPullRequest(root, false, { branch: "feature/seen", head })).toMatchObject({ ok: false, reason: "auth" });
    await git("checkout", "-q", "main");
    await git("commit", "-q", "--allow-empty", "-m", "On main");
    await expect(gitPush(root, undefined, undefined, { branch: "main", head: (await git("rev-parse", "HEAD")).trim() })).rejects.toMatchObject({ status: 409, details: { defaultBranch: "main" } });
  });

  it.skipIf(process.platform === "win32")("reports a missing or signed-out gh, and opens or finds the branch's pull request", async () => {
    const { root, git } = await clone();
    await git("checkout", "-q", "-b", "feature/pr");
    process.env.PATH = bareBin;
    expect(await gitPullRequest(root, false)).toMatchObject({ ok: false, reason: "missing" });
    process.env.PATH = `${stub}${path.delimiter}${saved.PATH}`;
    expect(await gitPullRequest(root, false)).toMatchObject({ ok: false, reason: "auth", message: expect.stringMatching(/gh auth login/) });

    await writeFile(path.join(stub, "signed-in"), "");
    await writeFile(path.join(stub, "create.out"), "Creating pull request for feature/pr into main in sam/phren\n\nhttps://github.com/sam/phren/pull/51\n");
    await writeFile(path.join(stub, "create.code"), "0");
    expect(await gitPullRequest(root, true)).toMatchObject({ ok: true, url: "https://github.com/sam/phren/pull/51", branch: "feature/pr", draft: true,
      host: { kind: "github", name: "GitHub", source: "remote-override", terms: { short: "PR" } } });
    expect(await readFile(path.join(stub, "calls.log"), "utf8")).toContain("pr create --fill --head feature/pr --draft");

    await gitPullRequest(root, false, {}, requestFields({ title: " -x: typed ", body: "My words", base: "release/1" }));
    expect(await readFile(path.join(stub, "calls.log"), "utf8")).toContain("pr create --fill --head feature/pr --title=-x: typed --body=My words --base=release/1");
    await rejects(gitPullRequest(root, false, {}, { base: "feature/pr" }), 400, /into itself/);
    expect(requestFields({ title: " ", body: "", base: "" })).toEqual({});
    for (const bad of [{ title: "two\nlines" }, { base: "--web" }, { base: "a b" }, { base: "a..b" }, { title: 4 }]) expect(() => requestFields(bad)).toThrow();

    await writeFile(path.join(stub, "create.out"), "a pull request for branch \"feature/pr\" into branch \"main\" already exists:\nhttps://github.com/sam/phren/pull/51\n");
    await writeFile(path.join(stub, "create.code"), "1");
    expect(await gitPullRequest(root, false)).toMatchObject({ ok: true, existing: true, url: "https://github.com/sam/phren/pull/51" });

    await writeFile(path.join(stub, "create.out"), "aborted: you must first push the current branch to a remote, or use the --head flag");
    expect(await gitPullRequest(root, false)).toMatchObject({ ok: false, reason: "failed", output: "aborted: you must first push the current branch to a remote, or use the --head flag" });
  });

  // The fake gh is a /bin/sh script, which Windows cannot execute.
  it.skipIf(process.platform === "win32")("carries the current branch's pull request and its checks in the pulls data", async () => {
    const { root, git } = await clone();
    await git("checkout", "-q", "-b", "feature/pr");
    expect(await gitPulls(root)).toMatchObject({ available: true, pulls: [], branch: "feature/pr", current: null, host: { kind: "github", supported: true } });
    await writeFile(path.join(stub, "view.json"), JSON.stringify({
      number: 51, title: "Finish", url: "https://github.com/sam/phren/pull/51", state: "OPEN", isDraft: true,
      headRefName: "feature/pr", baseRefName: "main",
      statusCheckRollup: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" }, { __typename: "StatusContext", context: "ci", state: "SUCCESS" }],
      reviewDecision: "CHANGES_REQUESTED", mergeStateStatus: "BLOCKED",
    }));
    invalidatePulls(root); // Simulate the next poll after the external forge update.
    expect((await gitPulls(root)).current).toEqual({ number: 51, title: "Finish", url: "https://github.com/sam/phren/pull/51",
      head: "feature/pr", base: "main", draft: true, state: "OPEN", checks: "passing",
      checkRuns: [{ name: "build", state: "passing" }, { name: "ci", state: "passing" }], reviewDecision: "CHANGES_REQUESTED", mergeState: "BLOCKED" });
    expect(await readFile(path.join(stub, "calls.log"), "utf8")).toContain("statusCheckRollup,reviewDecision,mergeStateStatus");
    // A pull request for another head (gh's fallback) is not this branch's.
    await git("checkout", "-q", "-b", "elsewhere");
    expect((await gitPulls(root)).current).toBeNull();
  });

  // The fake gh is a /bin/sh script, which Windows cannot execute.
  it.skipIf(process.platform === "win32")("invalidates pull lookups for every worktree of the repository, not just the acting checkout", async () => {
    const { root, git } = await clone();
    const sibling = path.join(path.dirname(root), path.basename(root) + "-sibling");
    await git("worktree", "add", "-q", "-b", "feature/sibling", sibling);
    const view = (state: string) => JSON.stringify({ number: 52, title: "Sibling", url: "https://github.com/sam/phren/pull/52", state, isDraft: false,
      headRefName: "feature/sibling", baseRefName: "main", statusCheckRollup: [], reviewDecision: "", mergeStateStatus: "CLEAN" });
    await writeFile(path.join(stub, "view.json"), view("OPEN"));
    expect((await gitPulls(sibling)).current).toMatchObject({ number: 52, state: "OPEN" });
    // The PR is merged from the main checkout; its write invalidates by repository.
    await writeFile(path.join(stub, "view.json"), view("MERGED"));
    invalidatePulls(root);
    expect((await gitPulls(sibling)).current).toMatchObject({ number: 52, state: "MERGED" });
  });

  it("rolls checks up to one word", () => {
    expect(checkRollup([])).toBeNull();
    expect(checkRollup(undefined)).toBeNull();
    expect(checkRollup([{ status: "COMPLETED", conclusion: "SUCCESS" }, { status: "COMPLETED", conclusion: "SKIPPED" }])).toBe("passing");
    expect(checkRollup([{ status: "COMPLETED", conclusion: "SUCCESS" }, { status: "IN_PROGRESS", conclusion: "" }])).toBe("pending");
    expect(checkRollup([{ status: "IN_PROGRESS" }, { status: "COMPLETED", conclusion: "FAILURE" }])).toBe("failing");
    expect(checkRollup([{ __typename: "StatusContext", state: "PENDING" }])).toBe("pending");
    expect(checkRollup([{ __typename: "StatusContext", state: "ERROR" }])).toBe("failing");
  });

  it.skipIf(process.platform === "win32")("sends no SIGKILL once the timed-out group is gone", async () => {
    const kill = vi.spyOn(process, "kill");
    try {
      const run = await runCombined(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], tmpdir(), 200, {}, 100);
      expect(run.timedOut).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 300));
      const signals = kill.mock.calls.map(([, signal]) => signal);
      expect(signals).toContain("SIGTERM");
      expect(signals).toContain(0);
      expect(signals).not.toContain("SIGKILL");
    } finally { kill.mockRestore(); }
  });

  it.skipIf(process.platform === "win32")("kills a descendant that ignores SIGTERM even after git itself exits", async () => {
    const pidFile = path.join(await mkdtemp(path.join(tmpdir(), "phren-kill-")), "pid");
    // The grandchild stays in the group, holds no pipes and ignores SIGTERM.
    const inner = `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const script = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(inner)}], { stdio: 'ignore' }); setTimeout(() => {}, 30000);`;
    const run = await runCombined(process.execPath, ["-e", script], tmpdir(), 500, {}, 150);
    expect(run.timedOut).toBe(true);
    const pid = Number(await readFile(pidFile, "utf8"));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 40 && alive(); i++) await new Promise(resolve => setTimeout(resolve, 50));
    try { expect(alive()).toBe(false); } finally { if (alive()) process.kill(pid, "SIGKILL"); }
  });

  it.skipIf(process.platform === "win32")("answers at its deadline when a descendant outside its group keeps the pipes open", async () => {
    // The child starts a grandchild in its own group that inherits stdout and prints its pid.
    const script = "const c = require('child_process').spawn(process.execPath, ['-e', 'console.log(process.pid); setTimeout(() => {}, 30000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); setTimeout(() => {}, 30000);";
    const started = Date.now();
    const run = await runCombined(process.execPath, ["-e", script], tmpdir(), 300, {}, 100);
    try {
      expect(run).toMatchObject({ code: null, timedOut: true });
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      const pid = Number(run.output.trim().split("\n")[0]);
      if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });
});
