import { constants } from "node:fs";
import { readdir, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, stat, symlink, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileVersion } from "./file-range.js";
import { writeRepoFile } from "./file-write.js";

// Lets a test hold the final rename open, so two saves overlap at the swap.
const slowRename = vi.hoisted(() => ({ noLinks: false, full: false, ms: 0, foldCase: false, preserveSpelling: false, replacement: "", rewrite: "", omitDevice: false, closeStamps: false }));
vi.mock("node:fs/promises", async original => {
  const actual = await original<typeof import("node:fs/promises")>();
  // Emulate a case-insensitive volume when the test host has distinct paths.
  const resolve = (file: string) => slowRename.foldCase && path.basename(file) === "app.ts"
    ? path.join(path.dirname(file), "App.ts") : file;
  return {
    ...actual,
    link: async (from: string, to: string) => {
      if (slowRename.noLinks) throw Object.assign(new Error("unsupported"), { code: "EPERM" });
      return actual.link(from, to);
    },
    open: vi.fn(async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (slowRename.noLinks && slowRename.replacement && path.basename(String(args[0])) === "dest") {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, "sync").mockImplementationOnce(async () => {
          await sync();
          await actual.rename(slowRename.replacement, args[0]);
        });
      }
      if (slowRename.closeStamps) {
        const close = handle.close.bind(handle);
        vi.spyOn(handle, "close").mockImplementationOnce(async () => {
          const { ino } = await handle.stat();
          await close();
          for (const name of await actual.readdir(path.dirname(String(args[0])))) {
            const file = path.join(path.dirname(String(args[0])), name);
            if ((await actual.lstat(file)).ino === ino) await actual.chmod(file, 0o600);
          }
        });
      }
      if (slowRename.full) vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
        await handle.write("par");
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      });
      return handle;
    }),
    realpath: (file: string) => slowRename.preserveSpelling && path.basename(file) === "app.ts"
      ? Promise.resolve(file) : actual.realpath(resolve(file)),
    lstat: async (file: string) => {
      const metadata = await actual.lstat(resolve(file));
      if (slowRename.omitDevice) metadata.dev = 0;
      return metadata;
    },
    rename: async (from: string, to: string) => {
      if (slowRename.ms) await new Promise(resolve => setTimeout(resolve, slowRename.ms));
      await actual.rename(from, resolve(to));
      if (slowRename.replacement) await actual.rename(slowRename.replacement, resolve(to));
      if (slowRename.rewrite) {
        await actual.writeFile(to, slowRename.rewrite);
        await actual.utimes(to, 1, 1);
      }
    },
  };
});

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "file-write-")); await mkdir(path.join(root, "src")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const versionOf = async (file: string) => fileVersion(await lstat(path.join(root, file)));
const code = (promise: Promise<unknown>) => promise.then(() => "ok", error => `${error.status}:${error.details?.code ?? ""}`);

describe("writeRepoFile", () => {
  it.each([["short", true], ["a".repeat(240), false]] as const)("creates %s exclusively", async (name, noLinks) => {
    slowRename.noLinks = noLinks;
    try {
      const result = await writeRepoFile(root, name, "complete");
      if (noLinks) expect(open).toHaveBeenCalledWith(path.join(await realpath(root), name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
      expect(result.version).toBe(await versionOf(name));
      expect(await readFile(path.join(root, name), "utf8")).toBe("complete");
    } finally { slowRename.noLinks = false; }
  });

  it("rejects a same-size replacement during exclusive creation without links", async () => {
    slowRename.noLinks = true;
    slowRename.replacement = path.join(root, "other");
    try {
      await writeFile(slowRename.replacement, "other");
      const result = await code(writeRepoFile(root, "dest", "first"));
      // Windows refuses to replace the file while the save still holds it open.
      expect(result).toBe(process.platform === "win32" ? "undefined:" : "409:file-changed");
      expect(await readFile(path.join(root, "dest"), "utf8")).toBe(process.platform === "win32" ? "first" : "other");
    } finally { slowRename.noLinks = false; slowRename.replacement = ""; }
  });

  it("leaves no partial file after a full disk and permits an identical retry", async () => {
    const create = () => writeRepoFile(root, "src/new.ts", "partial");
    slowRename.full = true;
    try { await expect(create()).rejects.toMatchObject({ code: "ENOSPC" }); }
    finally { slowRename.full = false; }
    expect(await readdir(path.join(root, "src"))).toEqual([]);
    expect(await create()).toMatchObject({ created: true });
    expect(await readFile(path.join(root, "src/new.ts"), "utf8")).toBe("partial");
  });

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

  it("returns a version the next save can name when closing the file moves its change time, as on Windows", async () => {
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    slowRename.closeStamps = true;
    try {
      const created = await writeRepoFile(root, "src/a.ts", "first");
      expect(created.version).toBe(await versionOf("src/a.ts"));
      const saved = await writeRepoFile(root, "src/a.ts", "second", created.version);
      expect(saved.version).toBe(await versionOf("src/a.ts"));
    } finally {
      slowRename.closeStamps = false;
      Object.defineProperty(process, "platform", { value: platform });
    }
  });

  it.each([0o755, 0o644])("saves over the version the editor read, keeps mode %i under the Hook umask, and returns the new version", async mode => {
    await writeFile(path.join(root, "src/a.ts"), "old\n");
    await chmod(path.join(root, "src/a.ts"), mode);
    const previous = process.umask(0o077);
    let saved;
    try { saved = await writeRepoFile(root, "src/a.ts", "new\n", await versionOf("src/a.ts")); }
    finally { process.umask(previous); }
    expect(await readFile(path.join(root, "src/a.ts"), "utf8")).toBe("new\n");
    // Windows has no POSIX mode bits to keep.
    if (process.platform !== "win32") expect((await stat(path.join(root, "src/a.ts"))).mode & 0o777).toBe(mode);
    expect(saved).toMatchObject({ path: "src/a.ts", size: 4, created: false, version: await versionOf("src/a.ts") });
  });

  it("rejects a replacement immediately after rename instead of returning its version", async () => {
    const first = await writeRepoFile(root, "src/a.ts", "old");
    const replacement = path.join(root, "other");
    await writeFile(replacement, "external");
    slowRename.replacement = replacement;
    try {
      const result = await code(writeRepoFile(root, "src/a.ts", "mine", first.version));
      // Windows refuses to replace the file while the save still holds it open.
      expect(result).toBe(process.platform === "win32" ? "undefined:" : "409:file-changed");
      expect(await readFile(path.join(root, "src/a.ts"), "utf8")).toBe(process.platform === "win32" ? "mine" : "external");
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

it.each([
  { file: "src/alias.ts", alias: "./src/alias.ts", preserveSpelling: false },
  { file: "src/App.ts", alias: "src/app.ts", preserveSpelling: false },
  { file: "src/App.ts", alias: "src/app.ts", preserveSpelling: true },
])("serializes saves through $file and $alias (realpath preserves spelling: $preserveSpelling)", async ({ file, alias, preserveSpelling }) => {
  const first = await writeRepoFile(root, file, "a\n");
  slowRename.foldCase = await lstat(path.join(root, alias)).then(() => false, () => true);
  slowRename.preserveSpelling = preserveSpelling;
  slowRename.ms = 50;
  const results = await Promise.allSettled([
    writeRepoFile(root, file, "b\n", first.version),
    writeRepoFile(root, alias, "c\n", first.version),
  ]).finally(() => {
    slowRename.ms = 0;
    slowRename.foldCase = false;
    slowRename.preserveSpelling = false;
  });
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
  expect(results).toContainEqual({ status: "rejected", reason: expect.objectContaining({ status: 409, details: { code: "file-changed" } }) });
});

