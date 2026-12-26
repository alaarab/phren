import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { applyChunks, applyPatchTool, parsePatch, PatchError } from "../tools/apply-patch.js";
import { checkPermission } from "../permissions/checker.js";
import { recordFileState } from "../tools/file-state.js";
import { editFileTool, multiEditTool } from "../tools/edit-file.js";
import { writeFileTool } from "../tools/write-file.js";

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync), renameSync: vi.fn(actual.renameSync) };
});

describe("parsePatch", () => {
  it("parses add, delete, update and move operations", () => {
    const ops = parsePatch([
      "*** Begin Patch",
      "*** Add File: new.txt",
      "+hello",
      "*** Delete File: old.txt",
      "*** Update File: src/a.ts",
      "*** Move to: src/b.ts",
      "@@ function f() {",
      "-  return 1;",
      "+  return 2;",
      "*** End Patch",
    ].join("\n"));
    expect(ops.map((o) => o.kind)).toEqual(["add", "delete", "update"]);
    expect(ops[2]).toMatchObject({ path: "src/a.ts", moveTo: "src/b.ts" });
  });

  it("accepts a heredoc wrapper and a hunk without @@", () => {
    const ops = parsePatch("apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: a\n-x\n+y\n*** End Patch\nEOF\n");
    expect(ops).toHaveLength(1);
  });

  it("rejects a patch without the Begin marker", () => {
    expect(() => parsePatch("*** Update File: a\n-x\n+y")).toThrow(PatchError);
  });

  it("rejects Add File lines without '+'", () => {
    expect(() => parsePatch("*** Begin Patch\n*** Add File: a\nno plus\n*** End Patch")).toThrow(/must start with '\+'/);
  });
});

describe("applyChunks", () => {
  const file = "import a;\n\nfunction f() {\n  return 1;\n}\n\nfunction g() {\n  return 1;\n}\n";

  it("uses the @@ anchor to pick between identical hunks", () => {
    const [op] = parsePatch("*** Begin Patch\n*** Update File: x\n@@ function g() {\n-  return 1;\n+  return 2;\n*** End Patch");
    if (op.kind !== "update") throw new Error();
    expect(applyChunks(file, op.chunks, "x")).toBe(file.replace("g() {\n  return 1;", "g() {\n  return 2;"));
  });

  it("tolerates trailing-whitespace and typographic-quote drift in context", () => {
    const src = "const s = “hi”;   \nconst t = 1;\n";
    const [op] = parsePatch("*** Begin Patch\n*** Update File: x\n@@\n const s = \"hi\";\n-const t = 1;\n+const t = 2;\n*** End Patch");
    if (op.kind !== "update") throw new Error();
    expect(applyChunks(src, op.chunks, "x")).toBe("const s = “hi”;   \nconst t = 2;\n");
  });

  it("explains a hunk that does not apply with the closest region", () => {
    const [op] = parsePatch("*** Begin Patch\n*** Update File: x\n@@\n function f() {\n-  return 7;\n+  return 8;\n*** End Patch");
    if (op.kind !== "update") throw new Error();
    expect(() => applyChunks(file, op.chunks, "x")).toThrow(/hunk 1 did not apply[\s\S]*Closest match/);
  });

  it("keeps CRLF line endings", () => {
    const [op] = parsePatch("*** Begin Patch\n*** Update File: x\n@@\n-b\n+B\n*** End Patch");
    if (op.kind !== "update") throw new Error();
    expect(applyChunks("a\r\nb\r\nc\r\n", op.chunks, "x")).toBe("a\r\nB\r\nc\r\n");
  });
});

describe("apply_patch tool", () => {
  let dir: string;
  const cwd = process.cwd();
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apply-patch-")));
    process.chdir(dir);
  });
  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("adds, updates, moves and deletes files in one call", async () => {
    fs.mkdirSync("src");
    fs.writeFileSync("src/a.ts", "export const a = 1;\nexport const keep = true;\n");
    fs.writeFileSync("gone.txt", "bye\n");
    const r = await applyPatchTool.execute({
      patch: [
        "*** Begin Patch",
        "*** Add File: src/new.ts",
        "+export const n = 1;",
        "*** Update File: src/a.ts",
        "*** Move to: src/b.ts",
        "@@",
        "-export const a = 1;",
        "+export const a = 2;",
        " export const keep = true;",
        "*** Delete File: gone.txt",
        "*** End Patch",
      ].join("\n"),
    });
    expect(r.is_error).toBeFalsy();
    expect(r.output).toContain("A src/new.ts");
    expect(fs.readFileSync("src/new.ts", "utf-8")).toBe("export const n = 1;\n");
    expect(fs.existsSync("src/a.ts")).toBe(false);
    expect(fs.readFileSync("src/b.ts", "utf-8")).toBe("export const a = 2;\nexport const keep = true;\n");
    expect(fs.existsSync("gone.txt")).toBe(false);
  });

  it("rejects chained case aliases before installing any file", async () => {
    fs.writeFileSync("original.txt", "keep");
    vi.mocked(fs.writeFileSync).mockClear();
    const result = await applyPatchTool.execute({
      patch: "*** Begin Patch\n*** Update File: original.txt\n*** Move to: Temp.txt\n*** Update File: Temp.txt\n*** Move to: temp.txt\n*** End Patch",
    });
    expect(result.is_error).toBe(true);
    expect(result.output).toMatch(/case/i);
    expect(fs.writeFileSync).not.toHaveBeenCalled();
    expect(fs.readFileSync("original.txt", "utf8")).toBe("keep");
  });

  it("rejects a delete and recreation of a link before writing", async () => {
    fs.writeFileSync("original.txt", "keep");
    fs.symlinkSync(path.join(dir, "original.txt"), "alias.txt");
    recordFileState("alias.txt");
    vi.mocked(fs.writeFileSync).mockClear();
    const result = await applyPatchTool.execute({
      patch: "*** Begin Patch\n*** Delete File: alias.txt\n*** Add File: ./alias.txt\n+replacement\n*** End Patch",
    });
    expect(result.is_error).toBe(true);
    expect(result.output).toMatch(/link/i);
    expect(fs.writeFileSync).not.toHaveBeenCalled();
    expect(fs.lstatSync("alias.txt").isSymbolicLink()).toBe(true);
    expect(fs.readFileSync("original.txt", "utf8")).toBe("keep");
  });

  it.each([false, true])("preserves a concurrent save during installation and rollback (earlier save %s)", async (changedEarlier) => {
    fs.writeFileSync("one", "one\n");
    fs.writeFileSync("two", "two\n");
    const { writeFileSync } = await vi.importActual<typeof import("fs")>("fs");
    vi.mocked(fs.writeFileSync).mockImplementation((file, data, options) => {
      writeFileSync(file, data, options);
      if (String(data) === "second\n") {
        writeFileSync("two", "user edit\n");
        if (changedEarlier) writeFileSync("one", "also saved\n");
      }
    });
    try {
      const result = await applyPatchTool.execute({
        patch: "*** Begin Patch\n*** Update File: one\n-one\n+first\n*** Update File: two\n-two\n+second\n*** End Patch",
      });
      expect(result.is_error).toBe(true);
      expect(result.output).toMatch(/changed on disk/i);
      expect(fs.readFileSync("two", "utf8")).toBe("user edit\n");
      expect(fs.readFileSync("one", "utf8")).toBe(changedEarlier ? "also saved\n" : "one\n");
      if (changedEarlier) {
        const backup = fs.readdirSync(dir).find((name) => name.endsWith(".old"))!;
        expect(result.output).toContain(backup);
        expect(fs.readFileSync(backup, "utf8")).toBe("one\n");
      }
    } finally {
      vi.mocked(fs.writeFileSync).mockImplementation(writeFileSync);
    }
  });

  if (process.platform !== "win32") it("keeps private and executable modes through chained moves", async () => {
    for (const mode of [0o600, 0o751]) {
      fs.writeFileSync("a", "private");
      fs.chmodSync("a", mode);
      const result = await applyPatchTool.execute({
        patch: "*** Begin Patch\n*** Update File: a\n*** Move to: b\n*** Update File: b\n*** Move to: c\n*** End Patch",
      });
      expect(result.is_error).toBeFalsy();
      expect(fs.statSync("c").mode & 0o777).toBe(mode);
      fs.unlinkSync("c");
    }
  });

  it("refuses a NUL-containing text update and moves the bytes unchanged", async () => {
    const bytes = Buffer.from([120, 0, 10]);
    fs.writeFileSync("nul", bytes);
    const edit = await applyPatchTool.execute({ patch: "*** Begin Patch\n*** Update File: nul\n-x\u0000\n+AB\n*** End Patch" });
    expect(edit.is_error).toBe(true);
    expect(edit.output).toMatch(/binary|NUL/);
    const move = await applyPatchTool.execute({ patch: "*** Begin Patch\n*** Update File: nul\n*** Move to: moved\n*** End Patch" });
    expect(move.is_error).toBeFalsy();
    expect(fs.readFileSync("moved")).toEqual(bytes);
  });

  it.each(["EACCES", "ENOSPC"])("keeps all original bytes when the move destination fails with %s", async (code) => {
    fs.mkdirSync("dest");
    fs.writeFileSync("one.txt", "one\n");
    fs.writeFileSync("a.txt", "a\n");
    const { writeFileSync } = await vi.importActual<typeof import("fs")>("fs");
    vi.mocked(fs.writeFileSync).mockImplementation((file, data, options) => {
      if (path.dirname(String(file)) === path.join(dir, "dest")) throw Object.assign(new Error(code), { code });
      writeFileSync(file, data, options);
    });
    try {
      const result = await applyPatchTool.execute({
        patch: "*** Begin Patch\n*** Update File: one.txt\n-one\n+changed\n*** Update File: a.txt\n*** Move to: dest/b.txt\n-a\n+b\n*** End Patch",
      });
      expect(result.is_error).toBe(true);
      expect(result.output).toContain(code);
      expect(fs.readFileSync("one.txt", "utf8")).toBe("one\n");
      expect(fs.readFileSync("a.txt", "utf8")).toBe("a\n");
      expect(fs.readdirSync("dest")).toEqual([]);
    } finally {
      vi.mocked(fs.writeFileSync).mockImplementation(writeFileSync);
    }
  });

  it("rolls back installed files, moves and deletions after a late rename fails", async () => {
    fs.writeFileSync("one", "one\n");
    fs.writeFileSync("two", "two\n");
    fs.writeFileSync("three", "three\n");
    const { renameSync } = await vi.importActual<typeof import("fs")>("fs");
    vi.mocked(fs.renameSync).mockImplementation((from, to) => {
      if (to === path.join(dir, "last")) throw new Error("rename failed");
      renameSync(from, to);
    });
    try {
      const result = await applyPatchTool.execute({
        patch: "*** Begin Patch\n*** Update File: one\n-one\n+new\n*** Delete File: two\n*** Update File: three\n*** Move to: moved\n*** Add File: last\n+x\n*** End Patch",
      });
      expect(result.is_error).toBe(true);
      expect(result.output).toContain("rename failed");
      expect(fs.readdirSync(dir).sort()).toEqual(["one", "three", "two"]);
      for (const name of ["one", "two", "three"]) expect(fs.readFileSync(name, "utf8")).toBe(name + "\n");
    } finally {
      vi.mocked(fs.renameSync).mockImplementation(renameSync);
    }
  });

  it("refuses a text hunk on invalid UTF-8 but moves the same bytes intact", async () => {
    const bytes = Buffer.from([0, 255, 233, 10, 120, 10]);
    fs.writeFileSync("a.bin", bytes);
    const edit = await applyPatchTool.execute({ patch: "*** Begin Patch\n*** Update File: a.bin\n-x\n+y\n*** End Patch" });
    expect(edit.is_error).toBe(true);
    expect(edit.output).toContain("UTF-8");
    expect(fs.readFileSync("a.bin")).toEqual(bytes);
    const move = await applyPatchTool.execute({ patch: "*** Begin Patch\n*** Update File: a.bin\n*** Move to: b.bin\n*** End Patch" });
    expect(move.is_error).toBeFalsy();
    expect(fs.existsSync("a.bin")).toBe(false);
    expect(fs.readFileSync("b.bin")).toEqual(bytes);
  });

  it("keeps the UTF-8 BOM on a first-line replacement", async () => {
    fs.writeFileSync("bom.txt", "\uFEFFcafé\n");
    const result = await applyPatchTool.execute({ patch: "*** Begin Patch\n*** Update File: bom.txt\n-café\n+tea\n*** End Patch" });
    expect(result.is_error).toBeFalsy();
    expect(fs.readFileSync("bom.txt", "utf8")).toBe("\uFEFFtea\n");
  });

  it("changes nothing when a later hunk fails", async () => {
    fs.writeFileSync("one.txt", "1\n");
    fs.writeFileSync("two.txt", "2\n");
    const r = await applyPatchTool.execute({
      patch: "*** Begin Patch\n*** Update File: one.txt\n-1\n+one\n*** Update File: two.txt\n-missing\n+x\n*** End Patch",
    });
    expect(r.is_error).toBe(true);
    expect(r.output).toContain("no files were changed");
    expect(fs.readFileSync("one.txt", "utf-8")).toBe("1\n");
  });

  it("writes where validation resolved a path through a link, not its lexical fold", async () => {
    // lnk/../../x.txt is project/deep/x.txt on disk but ../x.txt lexically.
    const project = path.join(dir, "project");
    fs.mkdirSync(path.join(project, "deep/one/two"), { recursive: true });
    fs.symlinkSync(path.join(project, "deep/one/two"), path.join(project, "lnk"), "dir");
    process.chdir(project);
    const r = await applyPatchTool.execute({ patch: "*** Begin Patch\n*** Add File: lnk/../../x.txt\n+x\n*** End Patch" });
    expect(r.is_error).toBeFalsy();
    expect(fs.readFileSync(path.join(project, "deep/x.txt"), "utf-8")).toBe("x\n");
    expect(fs.existsSync(path.join(dir, "x.txt"))).toBe(false);
  });

  it("refuses a patch through a link to a secret file", async () => {
    fs.writeFileSync(".env", "TOKEN=x\n");
    fs.symlinkSync(path.join(dir, ".env"), path.join(dir, "public.txt"));
    const r = await applyPatchTool.execute({ patch: "*** Begin Patch\n*** Update File: public.txt\n-TOKEN=x\n+TOKEN=y\n*** End Patch" });
    expect(r.is_error).toBe(true);
    expect(r.output).toContain("Access denied");
    expect(fs.readFileSync(".env", "utf-8")).toBe("TOKEN=x\n");
  });

  it("deletes a link itself, not the file it points to", async () => {
    fs.writeFileSync("original.txt", "keep\n");
    fs.symlinkSync(path.join(dir, "original.txt"), path.join(dir, "alias.txt"));
    const r = await applyPatchTool.execute({ patch: "*** Begin Patch\n*** Delete File: alias.txt\n*** End Patch" });
    expect(r.is_error).toBeFalsy();
    expect(fs.lstatSync("alias.txt", { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync("original.txt", "utf-8")).toBe("keep\n");
  });

  it("refuses to delete through a folder link that leaves the project, even back into it", async () => {
    // project/external -> outside; outside/back.txt -> project/original.txt.
    const project = path.join(dir, "project");
    const outside = path.join(dir, "outside");
    fs.mkdirSync(project);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(project, "original.txt"), "keep\n");
    fs.symlinkSync(outside, path.join(project, "external"), "dir");
    fs.symlinkSync(path.join(project, "original.txt"), path.join(outside, "back.txt"));
    process.chdir(project);
    const r = await applyPatchTool.execute({ patch: "*** Begin Patch\n*** Delete File: external/back.txt\n*** End Patch" });
    expect(r.is_error).toBe(true);
    expect(fs.readFileSync(path.join(project, "original.txt"), "utf-8")).toBe("keep\n");
    expect(fs.lstatSync(path.join(outside, "back.txt"), { throwIfNoEntry: false })).toBeDefined();
  });

  it("does not move onto an existing file it has not read", async () => {
    fs.writeFileSync("a.txt", "a\n");
    fs.writeFileSync("dest.txt", "keep\n");
    const r = await applyPatchTool.execute({ patch: "*** Begin Patch\n*** Update File: a.txt\n*** Move to: dest.txt\n*** End Patch" });
    expect(r.is_error).toBe(true);
    expect(r.output).toContain("has not been read");
    expect(fs.readFileSync("dest.txt", "utf-8")).toBe("keep\n");
    expect(fs.existsSync("a.txt")).toBe(true);
  });

  it("refuses paths outside the project", async () => {
    const r = await applyPatchTool.execute({ patch: "*** Begin Patch\n*** Add File: ../escape.txt\n+x\n*** End Patch" });
    expect(r.is_error).toBe(true);
    expect(fs.existsSync(path.join(dir, "..", "escape.txt"))).toBe(false);
  });
});

describe("file replacement", () => {
  const cwd = process.cwd();
  const edit = { old_string: "old", new_string: "new" };
  const input = { path: "alias", ...edit, edits: [edit], content: "new\n",
    patch: "*** Begin Patch\n*** Update File: alias\n-old\n+new\n*** End Patch" };
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "replacement-")));
    process.chdir(dir);
    fs.writeFileSync("target", "old\n");
    fs.chmodSync("target", 0o600);
    fs.symlinkSync(path.join(dir, "target"), "alias");
    recordFileState("alias");
  });
  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const tool of [editFileTool, multiEditTool, writeFileTool, applyPatchTool]) {
    it(`${tool.name} keeps the original after a partial disk-full write`, async () => {
      const { writeFileSync } = await vi.importActual<typeof import("fs")>("fs");
      vi.mocked(fs.writeFileSync).mockImplementationOnce((file, _data, options) => {
        writeFileSync(file, "partial", options);
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      });
      const result = await tool.execute(input);
      expect(result.is_error).toBe(true);
      expect(result.output).toContain("ENOSPC");
      expect(fs.readFileSync("target", "utf8")).toBe("old\n");
      expect(fs.readdirSync(dir).sort()).toEqual(["alias", "target"]);
    });

    it.each([false, true])(`${tool.name} follows the link and keeps permissions (folder locked %s)`, async (locked) => {
      vi.mocked(fs.renameSync).mockClear();
      if (locked) vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      });
      const result = await tool.execute(input);
      expect(result.is_error, result.output).toBeFalsy();
      expect(fs.lstatSync("alias").isSymbolicLink()).toBe(true);
      expect(fs.readFileSync("target", "utf8")).toBe("new\n");
      if (process.platform !== "win32") expect(fs.statSync("target").mode & 0o777).toBe(0o600);
      if (!locked) expect(fs.renameSync).toHaveBeenCalledWith(expect.any(String), path.join(dir, "target"));
    });
  }
});

describe("apply_patch permissions", () => {
  const base = { projectRoot: "/tmp/proj", allowedPaths: [] as string[] };

  it("auto-confirm allows a patch inside the project", () => {
    const rule = checkPermission({ ...base, mode: "auto-confirm" }, "apply_patch", {
      patch: "*** Begin Patch\n*** Add File: /tmp/proj/a.txt\n+x\n*** End Patch",
    });
    expect(rule.verdict).toBe("allow");
  });

  it("asks for a path outside the project even in full-auto", () => {
    const rule = checkPermission({ ...base, mode: "full-auto" }, "apply_patch", {
      patch: "*** Begin Patch\n*** Add File: /etc/elsewhere.txt\n+x\n*** End Patch",
    });
    expect(rule.verdict).not.toBe("allow");
  });

  it("denies sensitive paths inside a patch", () => {
    const rule = checkPermission({ ...base, mode: "full-auto" }, "apply_patch", {
      patch: `*** Begin Patch\n*** Update File: ${os.homedir()}/.ssh/id_rsa\n-a\n+b\n*** End Patch`,
    });
    expect(rule.verdict).toBe("deny");
  });

  it("multi_edit gets the same path checks as edit_file", () => {
    const rule = checkPermission({ ...base, mode: "full-auto" }, "multi_edit", { path: `${os.homedir()}/.ssh/id_rsa`, edits: [] });
    expect(rule.verdict).toBe("deny");
  });
});
