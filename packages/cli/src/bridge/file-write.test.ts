import { lstat, mkdir, mkdtemp, open, readFile, rm, stat, symlink, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileVersion } from "./file-range.js";
import { writeRepoFile } from "./file-write.js";

// Lets a test hold the final rename open, so two saves overlap at the swap.
const slowRename = vi.hoisted(() => ({ ms: 0, replacement: "", rewrite: "", omitDevice: false }));
vi.mock("node:fs/promises", async original => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, lstat: async (file: string) => {
    const metadata = await actual.lstat(file);
    if (slowRename.omitDevice) metadata.dev = 0;
    return metadata;
  }, rename: async (...args: Parameters<typeof actual.rename>) => {
    if (slowRename.ms) await new Promise(resolve => setTimeout(resolve, slowRename.ms));
    await actual.rename(...args);
    if (slowRename.replacement) await actual.rename(slowRename.replacement, args[1]);
    if (slowRename.rewrite) {
      await actual.writeFile(args[1], slowRename.rewrite);
      await actual.utimes(args[1], 1, 1);
    }
  } };
});

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "file-write-")); await mkdir(path.join(root, "src")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const versionOf = async (file: string) => fileVersion(await lstat(path.join(root, file)));
const code = (promise: Promise<unknown>) => promise.then(() => "ok", error => `${error.status}:${error.details?.code ?? ""}`);

describe("writeRepoFile", () => {
  it.each(["longer edit", "edit"])("rejects an in-place rewrite after publication (%s)", async rewrite => {
    const first = await writeRepoFile(root, "src/a.ts", "old");
    slowRename.rewrite = rewrite;
    try {
      expect(await code(writeRepoFile(root, "src/a.ts", "mine", first.version))).toBe("409:file-changed");
      expect(await readFile(path.join(root, "src/a.ts"), "utf8")).toBe(rewrite);
    } finally { slowRename.rewrite = ""; }
  });

  it("uses the handle's volume on Windows for create and subsequent updates", async () => {
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    slowRename.omitDevice = true;
    try {
      const created = await writeRepoFile(root, "src/a.ts", "first");
      const handle = await open(path.join(root, "src/a.ts"), "r");
      try { expect(created.version).toBe(fileVersion(await handle.stat())); }
      finally { await handle.close(); }
      const saved = await writeRepoFile(root, "src/a.ts", "next", created.version);
      expect(saved.created).toBe(false);
      expect(await code(writeRepoFile(root, "src/a.ts", "stale", created.version))).toBe("409:file-changed");
    } finally {
      slowRename.omitDevice = false;
      Object.defineProperty(process, "platform", { value: platform });
    }
  });

  it("saves over the version the editor read, keeps the mode, and returns the new version", async () => {
    await writeFile(path.join(root, "src/a.ts"), "old\n");
    await chmod(path.join(root, "src/a.ts"), 0o755);
    const saved = await writeRepoFile(root, "src/a.ts", "new\n", await versionOf("src/a.ts"));
    expect(await readFile(path.join(root, "src/a.ts"), "utf8")).toBe("new\n");
    // Windows has no POSIX mode bits to keep.
    if (process.platform !== "win32") expect((await stat(path.join(root, "src/a.ts"))).mode & 0o777).toBe(0o755);
    expect(saved).toMatchObject({ path: "src/a.ts", size: 4, created: false, version: await versionOf("src/a.ts") });
  });

  it("rejects a replacement immediately after rename instead of returning its version", async () => {
    const first = await writeRepoFile(root, "src/a.ts", "old");
    const replacement = path.join(root, "other");
    await writeFile(replacement, "external");
    slowRename.replacement = replacement;
    try {
      expect(await code(writeRepoFile(root, "src/a.ts", "mine", first.version))).toBe("409:file-changed");
      expect(await readFile(path.join(root, "src/a.ts"), "utf8")).toBe("external");
    } finally { slowRename.replacement = ""; }
  });

  it("refuses a stale version and leaves the file alone", async () => {
    await writeFile(path.join(root, "src/a.ts"), "old\n");
    const read = await versionOf("src/a.ts");
    await new Promise(resolve => setTimeout(resolve, 10));
    await writeFile(path.join(root, "src/a.ts"), "agent edit\n");
    expect(await code(writeRepoFile(root, "src/a.ts", "mine\n", read))).toBe("409:file-changed");
    expect(await readFile(path.join(root, "src/a.ts"), "utf8")).toBe("agent edit\n");
  });

  it("creates a new file only when none exists", async () => {
    expect(await writeRepoFile(root, "src/new.ts", "x")).toMatchObject({ created: true, size: 1 });
    expect(await code(writeRepoFile(root, "src/new.ts", "y"))).toBe("409:file-exists");
    expect(await readFile(path.join(root, "src/new.ts"), "utf8")).toBe("x");
  });

  it("refuses paths that leave the repository, touch .git, or go through a link", async () => {
    await mkdir(path.join(root, ".git"));
    await symlink(tmpdir(), path.join(root, "link"));
    await writeFile(path.join(tmpdir(), `outside-${process.pid}.txt`), "keep");
    await symlink(path.join(tmpdir(), `outside-${process.pid}.txt`), path.join(root, "src/file-link"));
    for (const bad of ["../x", "/etc/passwd", ".git/config", ".GIT/config", ".Git/hooks/pre-commit", "src/../../x", "link/x", "src//a", "a\\b", "a\nb"]) {
      expect(await code(writeRepoFile(root, bad, "x")), bad).toMatch(/^40[03]:/);
    }
    expect(await code(writeRepoFile(root, "src/file-link", "x", "v"))).toBe("403:");
    expect(await readFile(path.join(tmpdir(), `outside-${process.pid}.txt`), "utf8")).toBe("keep");
    await rm(path.join(tmpdir(), `outside-${process.pid}.txt`));
  });

  it("refuses a missing folder and oversized text", async () => {
    expect(await code(writeRepoFile(root, "nope/a.ts", "x"))).toBe("404:");
    expect(await code(writeRepoFile(root, "src/big.txt", "x".repeat(4 * 1024 * 1024 + 1)))).toBe("413:");
  });
});

it("lets only one of two concurrent saves of the same version succeed", async () => {
  const first = await writeRepoFile(root, "src/race.ts", "a\n");
  const results = await Promise.allSettled([
    writeRepoFile(root, "src/race.ts", "b\n", first.version),
    writeRepoFile(root, "src/race.ts", "c\n", first.version),
  ]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
});

it("serializes saves that name one file through different spellings", async () => {
  const first = await writeRepoFile(root, "src/alias.ts", "a\n");
  slowRename.ms = 50;
  const results = await Promise.allSettled([
    writeRepoFile(root, "src/alias.ts", "b\n", first.version),
    writeRepoFile(root, "./src/alias.ts", "c\n", first.version),
  ]).finally(() => { slowRename.ms = 0; });
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
});

