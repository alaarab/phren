import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { blobSha, deleteStoreFile, githubStoreRepository, putStoreFile, storeBlob, storeBlobs, storeHead, storeRemoteAddress, storeRoute, storeTree } from "./memory-store.js";

const batchFault = vi.hoisted(() => ({ mode: "", fault: "" }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: (file: string, args: string[], options: import("node:child_process").SpawnOptions) => {
    if (file === "git" && args[2] === "cat-file" && args[3] === batchFault.mode) {
      const bounded = { ...options, timeout: 3000 };
      if (batchFault.fault === "exit") {
        // A complete response must still fail solely because git exited nonzero.
        return actual.spawn(process.execPath, ["-e",
          "process.stdin.once('data', data => { process.stdout.write(data.toString().trim() + ' blob 8\\n'); process.exitCode = 1; })"], bounded);
      }
      const script = batchFault.fault === "empty" ? "" :
        "process.stdin.once('data', data => process.stdout.write(data.toString().trim() + ' blob 8\\nshort'))";
      return actual.spawn(process.execPath, ["-e", script], bounded);
    }
    return actual.spawn(file, args, options);
  } };
});

let root: string, store: string, index: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "phren-store-routes-"));
  store = path.join(root, "store"); index = path.join(root, "snapshot.index");
  await mkdir(path.join(store, "demo"), { recursive: true });
  execFileSync("git", ["init", "-q", store]);
  await writeFile(path.join(store, ".gitignore"), ".runtime/\n");
  await writeFile(path.join(store, "demo", "FINDINGS.md"), "# demo\n- one\n");
  execFileSync("git", ["-C", store, "add", "-A"]);
  execFileSync("git", ["-C", store, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const paths = async (sha: string) => ((await storeTree(store, sha)).tree as { path: string }[]).map(entry => entry.path).sort();

it("reports a store's GitHub repository and branch without exposing its remote credentials", async () => {
  execFileSync("git", ["-C", store, "remote", "add", "origin", "https://user:private-password@github.com/Owner/Memory.git"]);
  const branch = execFileSync("git", ["-C", store, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8" }).trim();
  const head = await storeHead(store, index);
  expect(head.repositoryIdentity).toEqual({ repository: "owner/memory", branch });
  expect(JSON.stringify(head)).not.toContain("private-password");
  execFileSync("git", ["-C", store, "remote", "remove", "origin"]);
  expect(await storeHead(store, index)).not.toHaveProperty("repositoryIdentity");
});

it("reports the store's repository on any Git host, without its credentials", async () => {
  execFileSync("git", ["-C", store, "remote", "add", "origin", "https://me:private-password@gitboy.test/me/Notes.git"]);
  const branch = execFileSync("git", ["-C", store, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8" }).trim();
  const head = await storeHead(store, index);
  expect(head.storeRemote).toEqual({ host: "gitboy.test", repository: "me/Notes", branch });
  expect(head).not.toHaveProperty("repositoryIdentity");
  expect(JSON.stringify(head)).not.toContain("private-password");
  execFileSync("git", ["-C", store, "remote", "remove", "origin"]);
  expect(await storeHead(store, index)).not.toHaveProperty("storeRemote");
});

it("only identifies GitHub remotes, preserving distinct hosts and local stores", () => {
  for (const remote of ["git@github.com:Owner/Memory.git", "ssh://git@github.com/Owner/Memory.git", "https://github.com/Owner/Memory.git/"]) {
    expect(githubStoreRepository(remote)).toBe("owner/memory");
  }
  for (const remote of ["/some/local/repo", "https://github.com.evil.test/owner/memory", "https://gitlab.com/owner/memory", "https://github.com/owner/memory?token=secret", "https://github.com/owner/memory/extra"]) {
    expect(githubStoreRepository(remote)).toBeUndefined();
  }
});

it("names a store's remote on any Git host, without its credentials", () => {
  for (const remote of ["git@gitboy.test:me/notes.git", "https://me:secret@GitBoy.test/me/notes", "ssh://git@gitboy.test:2222/me/notes.git/"]) {
    expect(storeRemoteAddress(remote)).toEqual({ host: "gitboy.test", repository: "me/notes" });
  }
  for (const remote of ["", "/some/local/repo", "file:///some/repo", "https://gitboy.test/", "C:\\repos\\notes", "C:/Users/me/notes"]) expect(storeRemoteAddress(remote)).toBeUndefined();
});

it("serves the working tree, uncommitted edits included, without ignored files", async () => {
  await writeFile(path.join(store, "demo", "FINDINGS.md.lock"), `${process.pid}\n${Date.now()}`);
  await writeFile(path.join(store, "demo", "summary.md"), "# summary\n");
  await mkdir(path.join(store, ".runtime")); await writeFile(path.join(store, ".runtime", "secret.json"), "{}");
  await writeFile(path.join(store, "demo", "tasks.md"), "# legacy data\n");
  const { sha } = await storeHead(store, index);
  expect(await paths(sha)).toEqual([".gitignore", "demo/FINDINGS.md", "demo/summary.md"]);
  expect(await readFile(path.join(store, "demo", "tasks.md"), "utf8")).toBe("# legacy data\n");
  const entry = ((await storeTree(store, sha)).tree as { path: string; sha: string }[]).find(item => item.path === "demo/summary.md")!;
  expect(entry.sha).toBe(blobSha(Buffer.from("# summary\n")));
  expect(Buffer.from((await storeBlob(store, entry.sha)).content as string, "base64").toString()).toBe("# summary\n");
  await rm(path.join(store, "demo", "summary.md"));
  expect(await paths((await storeHead(store, index)).sha)).not.toContain("demo/summary.md");
});

it("uses Git's cleaned SHA for CRLF writes and deletes and still rejects concurrent edits", async () => {
  execFileSync("git", ["-C", store, "config", "core.autocrlf", "true"], { timeout: 5000 });
  const rel = "demo/FINDINGS.md";
  const file = path.join(store, rel);
  const snapshot = async () => {
    const head = await storeHead(store, index);
    const tree = (await storeTree(store, head.sha)).tree as { path: string; sha: string }[];
    return tree.find(entry => entry.path === rel)?.sha;
  };
  await writeFile(file, "# demo\r\n- one\r\n");
  const sha = await snapshot();
  expect(sha).toBe(blobSha(Buffer.from("# demo\n- one\n")));
  const content = Buffer.from("# demo\r\n- two\r\n").toString("base64");
  const put = await putStoreFile(store, { path: rel, sha, content });
  const next = await snapshot();
  expect(next).toBe(blobSha(Buffer.from("# demo\n- two\n")));
  expect(put).toMatchObject({ content: { sha: next }, commit: { sha: next } });
  await writeFile(file, "# concurrent\r\n");
  await expect(putStoreFile(store, { path: rel, sha: next, content })).rejects.toMatchObject({ status: 409 });
  await expect(deleteStoreFile(store, { path: rel, sha: next })).rejects.toMatchObject({ status: 409 });
  await deleteStoreFile(store, { path: rel, sha: await snapshot() });
  expect(await snapshot()).toBeUndefined();
}, 30_000);

it("rejects malformed base64 without replacing the current findings", async () => {
  const file = path.join(store, "demo", "FINDINGS.md"), before = await readFile(file);
  for (const content of ["!!!!", "e=A=", "eA===", "eA=", "eA", "e", "eB=="]) {
    await expect(storeRoute(store, "POST", new URL("http://hook/v1/store/file"),
      { path: "demo/FINDINGS.md", content, sha: blobSha(before) })).rejects.toMatchObject({ status: 400 });
    expect(await readFile(file)).toEqual(before);
  }
});

it("writes only over the sha the phone last saw", async () => {
  const file = path.join(store, "demo", "FINDINGS.md");
  const before = blobSha(await readFile(file));
  const next = Buffer.from("# demo\n- one\n- two\n");
  const put = await putStoreFile(store, { path: "demo/FINDINGS.md", content: next.toString("base64"), sha: before });
  expect(put).toMatchObject({ content: { sha: blobSha(next), path: "demo/FINDINGS.md" } });
  expect(await readFile(file, "utf8")).toContain("- two");
  await expect(putStoreFile(store, { path: "demo/FINDINGS.md", content: "", sha: before })).rejects.toMatchObject({ status: 409 });
  await expect(putStoreFile(store, { path: "demo/new.md", content: "eA==", sha: before })).rejects.toMatchObject({ status: 409 });
  await putStoreFile(store, { path: "demo/notes/new.md", content: "eA==", sha: null });
  expect(await readFile(path.join(store, "demo", "notes", "new.md"), "utf8")).toBe("x");
  await expect(deleteStoreFile(store, { path: "demo/notes/new.md", sha: before })).rejects.toMatchObject({ status: 409 });
  await deleteStoreFile(store, { path: "demo/notes/new.md", sha: blobSha(Buffer.from("x")) });
});

it("writes and deletes only while holding the file's writers' lock", async () => {
  const file = path.join(store, "demo", "FINDINGS.md");
  const sha = blobSha(await readFile(file));
  // A live process (our parent) is appending to it through the CLI's lock.
  await writeFile(`${file}.lock`, `${process.ppid}\n${Date.now()}`);
  const previous = process.env.PHREN_FILE_LOCK_MAX_WAIT_MS;
  process.env.PHREN_FILE_LOCK_MAX_WAIT_MS = "200";
  try {
    await expect(deleteStoreFile(store, { path: "demo/FINDINGS.md", sha })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/lock/) });
    await expect(putStoreFile(store, { path: "demo/FINDINGS.md", content: "eA==", sha })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/lock/) });
    expect(await readFile(file, "utf8")).toBe("# demo\n- one\n");
    await rm(`${file}.lock`);
    await deleteStoreFile(store, { path: "demo/FINDINGS.md", sha });
  } finally {
    if (previous === undefined) delete process.env.PHREN_FILE_LOCK_MAX_WAIT_MS; else process.env.PHREN_FILE_LOCK_MAX_WAIT_MS = previous;
  }
});

it("rejects oversized blobs with an actionable size error before reading their contents", async () => {
  const content = Buffer.alloc(4 * 1024 * 1024 + 1, 120);
  await writeFile(path.join(store, "demo", "summary.md"), content);
  await storeHead(store, index);
  await expect(storeBlob(store, blobSha(content))).rejects.toMatchObject({
    status: 413, details: { code: "store-file-too-large", size: content.length, limit: 4 * 1024 * 1024 },
  });
  // A large file cannot stop independent small files being read.
  const small = await readFile(path.join(store, "demo", "FINDINGS.md"));
  expect((await storeBlob(store, blobSha(small))).content).toBe(small.toString("base64"));
});

it("refuses paths outside the store, into .git, or through symlinks", async () => {
  await symlink(root, path.join(store, "escape"));
  for (const bad of ["../x.md", "/etc/passwd", ".git/config", ".GIT/config", "demo/.git./x", "demo/../../x", "escape/x.md", "demo//x.md", "./demo/x.md"]) {
    await expect(putStoreFile(store, { path: bad, content: "", sha: null })).rejects.toMatchObject({ status: 400 });
  }
  await expect(storeBlob(store, "not-a-sha")).rejects.toMatchObject({ status: 400 });
  await expect(storeTree(store, "0".repeat(40))).rejects.toMatchObject({ status: 404 });
});

it.each([
  ["--batch-check", "exit"],
  ["--batch-check", "empty"],
  ["--batch", "truncated"],
])("fails a broken %s read so the mirror can retry the same head (%s)", async (mode, fault) => {
  const file = path.join(store, "demo", "FINDINGS.md");
  const mirror = path.join(root, "mirror.md"), previous = await readFile(file);
  await writeFile(mirror, previous);
  const changed = Buffer.from("changed\n");
  await writeFile(file, changed);
  const head = await storeHead(store, index);
  const sync = async () => {
    const { blobs } = await storeBlobs(store, { shas: [blobSha(changed)] }) as { blobs: { content?: string }[] };
    if (blobs[0].content === undefined) await rm(mirror);
    else await writeFile(mirror, Buffer.from(blobs[0].content, "base64"));
  };
  Object.assign(batchFault, { mode, fault });
  try { await expect(sync()).rejects.toMatchObject({ status: 500 }); }
  finally { batchFault.mode = ""; }
  expect(await readFile(mirror)).toEqual(previous);
  expect(await storeHead(store, index)).toEqual(head);
  await sync();
  expect(await readFile(mirror)).toEqual(changed);
});

it("serves many blobs in one batch and marks unknown ones", async () => {
  await writeFile(path.join(store, "demo", "summary.md"), "# summary\n");
  const { sha } = await storeHead(store, index);
  const tree = (await storeTree(store, sha)).tree as { path: string; sha: string }[];
  const wanted = tree.map(entry => entry.sha);
  const missing = "0".repeat(40);
  const { blobs } = await storeBlobs(store, { shas: [...wanted, missing, wanted[0]] }) as { blobs: { sha: string; content?: string; error?: string }[] };
  expect(blobs).toHaveLength(wanted.length + 1);
  for (const entry of tree) {
    const blob = blobs.find(item => item.sha === entry.sha)!;
    expect(Buffer.from(blob.content!, "base64").toString()).toBe(await readFile(path.join(store, entry.path), "utf8"));
  }
  expect(blobs.find(item => item.sha === missing)).toEqual({ sha: missing, error: "unknown" });
  await expect(storeBlobs(store, { shas: ["not-a-sha"] })).rejects.toBeDefined();
});

it("defers blobs past the batch budget instead of refusing the batch", async () => {
  const big = (n: number) => Buffer.alloc(4 * 1024 * 1024 - 16, 48 + n);
  for (const n of [1, 2, 3]) await writeFile(path.join(store, "demo", `big${n}.md`), big(n));
  const { sha } = await storeHead(store, index);
  const tree = (await storeTree(store, sha)).tree as { path: string; sha: string }[];
  const shas = tree.filter(entry => entry.path.startsWith("demo/big")).map(entry => entry.sha);
  const { blobs } = await storeBlobs(store, { shas }) as { blobs: { sha: string; content?: string; error?: string }[] };
  expect(blobs.filter(b => b.content)).toHaveLength(2);
  expect(blobs.filter(b => b.error === "later")).toHaveLength(1);
});

