import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "fs";
import fsCjs from "fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "path";
import { makeTempDir, grantAdmin, writeFile } from "../test-helpers.js";
import { appendTeamJournal, materializeTeamFindings } from "../finding/journal.js";
import { readFindings } from "../data/access.js";
import { register } from "../tools/data.js";
import type { McpContext } from "../tools/types.js";

type ToolHandler = (args: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[] }>;

function makeMockServer() {
  const tools = new Map<string, ToolHandler>();
  return {
    registerTool(name: string, _meta: unknown, handler: ToolHandler) {
      tools.set(name, handler);
    },
    call(name: string, args: Record<string, unknown>) {
      const handler = tools.get(name);
      if (!handler) throw new Error(`Tool "${name}" not registered`);
      return handler(args);
    },
  };
}

function parseResult(res: { content: { type: string; text: string }[] }) {
  return JSON.parse(res.content[0].text);
}

function makeCtx(phrenPath: string, overrides?: Partial<McpContext>): McpContext {
  return {
    phrenPath,
    profile: "test",
    db: () => { throw new Error("db not expected"); },
    rebuildIndex: async () => {},
    withWriteQueue: async <T>(fn: () => Promise<T>) => fn(),
    ...overrides,
  };
}

describe("mcp-data: export/import round-trip", () => {
  let tmp: { path: string; cleanup: () => void };
  let server: ReturnType<typeof makeMockServer>;

  beforeEach(() => {
    tmp = makeTempDir("mcp-data-");
    grantAdmin(tmp.path);
    server = makeMockServer();
  });

  afterEach(() => {
    delete process.env.PHREN_ACTOR;
    tmp.cleanup();
  });

  it.each(["read-only", "another device", "writable with the same device number"])("stages inside the store when its parent is %s", async reason => {
    const store = path.join(tmp.path, "store");
    fs.mkdirSync(store);
    register(server as any, makeCtx(store));
    const storePath = fs.realpathSync(store);
    const stat = fsCjs.statSync;
    const device = vi.spyOn(fsCjs, "statSync").mockImplementation(((file, options) => {
      const result = stat(file, options);
      if (reason === "another device" && file === storePath && result) result.dev++;
      return result;
    }) as typeof stat);
    const create = fsCjs.mkdtempSync;
    const spy = vi.spyOn(fsCjs, "mkdtempSync").mockImplementation(prefix => {
      if (reason === "read-only" && path.dirname(String(prefix)) === fs.realpathSync(tmp.path)) throw Object.assign(new Error("read-only parent"), { code: "EROFS" });
      return create(prefix);
    });
    syncBuiltinESMExports();
    try {
      const data = JSON.stringify({ project: "demo", summary: "saved" });
      expect(parseResult(await server.call("import_project", { data })).ok).toBe(true);
      expect(fs.readFileSync(path.join(store, "demo", "summary.md"), "utf8")).toBe("saved");
      expect(fs.realpathSync(path.dirname(String(spy.mock.calls.at(-1)![0])))).toBe(fs.realpathSync(store));
    } finally {
      device.mockRestore();
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each([false, true])("keeps intervening writes when import fails (overwrite=%s)", async overwrite => {
    const store = path.join(tmp.path, "store");
    fs.mkdirSync(store);
    const file = path.join(store, "sample", "FINDINGS.md");
    if (overwrite) writeFile(file, "previous");
    register(server as any, makeCtx(store, {
      rebuildIndex: async () => {
        execFileSync(process.execPath, ["-e", "require('fs').appendFileSync(process.argv[1], 'saved')", file], { timeout: 5000 });
        throw new Error("busy");
      },
    }));
    const data = JSON.stringify({ project: "sample", overwrite, findingsRaw: "initial", summary: "temporary" });
    const result = parseResult(await server.call("import_project", { data }));
    expect(fs.readFileSync(file, "utf8")).toBe("initialsaved");
    expect(fs.existsSync(path.join(store, "sample", "summary.md"))).toBe(false);
    expect(result.error).toMatch(/incomplete rollback/i);
    const recovery = /Recovery files retained in (.+)\.$/.exec(result.error)![1];
    expect(fs.realpathSync(path.dirname(recovery))).toBe(fs.realpathSync(store));
    if (overwrite) {
      const backup = path.join(recovery, "previous", "FINDINGS.md");
      expect(fs.readFileSync(backup, "utf8")).toBe("previous");
      const options = { cwd: tmp.path, timeout: 5000 };
      execFileSync("git", ["init", "-q"], options);
      execFileSync("git", ["check-ignore", "-q", "--", path.relative(fs.realpathSync(tmp.path), fs.realpathSync(backup))], options);
    }
  });

  it.each([
    [false, "- Keep old backups"],
    [true, "- Keep old backups"],
    [true, "-  Keep old backups"],
  ] as const)("round-trips team entries once (materialized=%s, bullet=%j)", async (materialized, bullet) => {
    const team = path.join(tmp.path, "team-store");
    writeFile(path.join(tmp.path, "stores.yaml"), JSON.stringify({ version: 1, stores: [
      { id: "aaaaaaaa", name: "personal", path: tmp.path, role: "primary", sync: "managed-git" },
      { id: "bbbbbbbb", name: "team", path: team, role: "team", sync: "managed-git" },
    ] }));
    const entry = appendTeamJournal(team, "demo", "Rotate backups weekly", "tester", "fixture");
    if (!entry.ok) throw new Error(entry.error);
    const raw = fs.readFileSync(path.join(team, "demo", "journal", entry.data), "utf8");
    const stableId = raw.match(/fid:([a-f0-9]+)/)![1];
    fs.appendFileSync(path.join(team, "demo", "journal", entry.data), `${bullet}\n`);
    writeFile(path.join(team, "demo", "journal", entry.data.replace("-tester.md", "-zoe.md")), "- Keep old backups\n");
    if (materialized) expect(materializeTeamFindings(team, "demo").ok).toBe(true);
    register(server as any, makeCtx(tmp.path));
    const backup = parseResult(await server.call("export_project", { project: "team/demo" }));
    expect(backup.ok).toBe(true);
    const expected = [{ stableId, text: "Rotate backups weekly", actor: "tester", machine: "fixture" }, { text: "Keep old backups", actor: "tester" }, { text: "Keep old backups", actor: "zoe" }];
    expect(backup.data.learnings).toMatchObject(expected);
    const data = JSON.stringify({ ...backup.data, project: "restored" });
    expect(parseResult(await server.call("import_project", { data })).ok).toBe(true);
    expect(readFindings(tmp.path, "restored")).toMatchObject({ ok: true, data: expected });
  });

  it("exports a project with findings and summary", async () => {
    const projectDir = path.join(tmp.path, "test-proj");
    fs.mkdirSync(projectDir, { recursive: true });

    writeFile(path.join(projectDir, "summary.md"), "# test-proj\nA test project.");
    writeFile(
      path.join(projectDir, "FINDINGS.md"),
      "# test-proj Findings\n\n## 2026-03-01\n\n- Always use WAL mode\n"
    );
    writeFile(
      path.join(projectDir, "tasks.md"),
      "# test-proj task\n\n## Active\n\n- [ ] Add caching\n\n## Queue\n\n## Done\n\n- [x] Setup CI\n"
    );
    writeFile(path.join(projectDir, "AGENTS.md"), "# Instructions\nUse vitest.");

    register(server as any, makeCtx(tmp.path));

    const res = parseResult(await server.call("export_project", { project: "test-proj" }));
    expect(res.ok).toBe(true);
    expect(res.data.project).toBe("test-proj");
    expect(res.data.summary).toContain("A test project.");
    expect(res.data.claudeMd).toContain("Use vitest");
    expect(res.data.findingsRaw).toContain("Always use WAL mode");
  });

  it("restores explicit empty files and leaves omitted ones alone", async () => {
    register(server as any, makeCtx(tmp.path));
    const files = ["summary.md", "AGENTS.md", "FINDINGS.md"];
    for (const file of files) writeFile(path.join(tmp.path, "demo", file), "");
    const backup = parseResult(await server.call("export_project", { project: "demo" }));
    for (const file of files) writeFile(path.join(tmp.path, "demo", file), "old");
    const restore = async (fields: object) => {
      const data = JSON.stringify({ ...fields, project: "demo", overwrite: true });
      expect(parseResult(await server.call("import_project", { data })).ok).toBe(true);
    };
    const contents = () => files.map(file => fs.readFileSync(path.join(tmp.path, "demo", file), "utf8"));
    await restore({});
    expect(contents()).toEqual(["old", "old", "old"]);
    await restore(backup.data);
    expect(contents()).toEqual(["", "", ""]);
  });

  it("import recreates project files from exported JSON", async () => {
    // Create and export a project
    const projectDir = path.join(tmp.path, "orig");
    fs.mkdirSync(projectDir, { recursive: true });
    writeFile(path.join(projectDir, "summary.md"), "# orig\nOriginal project.");
    writeFile(
      path.join(projectDir, "FINDINGS.md"),
      "# orig Findings\n\n## 2026-03-01\n\n- Finding alpha\n"
    );
    writeFile(
      path.join(projectDir, "tasks.md"),
      "# orig task\n\n## Active\n\n- [ ] Task one\n\n## Queue\n\n## Done\n"
    );
    writeFile(path.join(projectDir, "AGENTS.md"), "# Claude\nBe concise.");

    register(server as any, makeCtx(tmp.path));

    const exportRes = parseResult(await server.call("export_project", { project: "orig" }));
    expect(exportRes.ok).toBe(true);

    // Import into a new project name
    const importPayload = { ...exportRes.data, project: "imported" };
    const importRes = parseResult(
      await server.call("import_project", { data: JSON.stringify(importPayload) })
    );
    expect(importRes.ok).toBe(true);
    expect(importRes.data.project).toBe("imported");
    expect(importRes.data.files).toContain("summary.md");
    expect(importRes.data.files).toContain("AGENTS.md");
    expect(importRes.data.files).toContain("FINDINGS.md");

    // Verify files on disk
    const importedDir = path.join(tmp.path, "imported");
    expect(fs.existsSync(importedDir)).toBe(true);
    expect(fs.readFileSync(path.join(importedDir, "summary.md"), "utf8")).toContain("Original project.");
    expect(fs.readFileSync(path.join(importedDir, "AGENTS.md"), "utf8")).toContain("Be concise.");
    expect(fs.readFileSync(path.join(importedDir, "FINDINGS.md"), "utf8")).toContain("Finding alpha");
  });

  it("import rejects duplicate project without overwrite flag", async () => {
    const projectDir = path.join(tmp.path, "dup");
    fs.mkdirSync(projectDir, { recursive: true });
    writeFile(path.join(projectDir, "summary.md"), "# dup");

    register(server as any, makeCtx(tmp.path));

    const payload = { project: "dup", summary: "new content" };
    const res = parseResult(
      await server.call("import_project", { data: JSON.stringify(payload) })
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain("already exists");
  });

  it("import rejects case-insensitive duplicate project names", async () => {
    const projectDir = path.join(tmp.path, "Phren");
    fs.mkdirSync(projectDir, { recursive: true });
    writeFile(path.join(projectDir, "summary.md"), "# Phren");

    register(server as any, makeCtx(tmp.path));

    const payload = { project: "phren", summary: "# lowercase" };
    const res = parseResult(
      await server.call("import_project", { data: JSON.stringify(payload) })
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain("different casing");
  });

  it("import with overwrite replaces supplied files and leaves legacy data untouched", async () => {
    const projectDir = path.join(tmp.path, "overme");
    fs.mkdirSync(projectDir, { recursive: true });
    writeFile(path.join(projectDir, "summary.md"), "# old content");
    writeFile(path.join(projectDir, "tasks.md"), "# legacy data");

    register(server as any, makeCtx(tmp.path));

    const payload = { project: "overme", overwrite: true, summary: "# replaced content" };
    const res = parseResult(
      await server.call("import_project", { data: JSON.stringify(payload) })
    );
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(path.join(tmp.path, "overme", "summary.md"), "utf8")).toContain("replaced content");
    expect(fs.readFileSync(path.join(projectDir, "tasks.md"), "utf8")).toBe("# legacy data");
  });

  it("export returns error for nonexistent project", async () => {
    register(server as any, makeCtx(tmp.path));
    const res = parseResult(await server.call("export_project", { project: "nope" }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("not found");
  });

  it("export rejects symlinked project dirs that resolve outside the phren store", async () => {
    const outside = makeTempDir("mcp-data-export-outside-");
    try {
      writeFile(path.join(outside.path, "summary.md"), "# outside");
      fs.symlinkSync(outside.path, path.join(tmp.path, "linked"), process.platform === "win32" ? "junction" : "dir");

      register(server as any, makeCtx(tmp.path));
      const res = parseResult(await server.call("export_project", { project: "linked" }));
      expect(res.ok).toBe(false);
      expect(res.error).toContain("not found");
    } finally {
      outside.cleanup();
    }
  });

  it("import rejects invalid JSON", async () => {
    register(server as any, makeCtx(tmp.path));
    const res = parseResult(await server.call("import_project", { data: "not json{" }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Invalid JSON");
  });

  it("import rejects invalid project name", async () => {
    register(server as any, makeCtx(tmp.path));
    const res = parseResult(
      await server.call("import_project", { data: JSON.stringify({ project: "../escape" }) })
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Invalid project name");
  });

  it("import canonicalizes uppercase project names to lowercase", async () => {
    register(server as any, makeCtx(tmp.path));
    const res = parseResult(
      await server.call("import_project", { data: JSON.stringify({ project: "Phren", summary: "# Phren" }) })
    );
    expect(res.ok).toBe(true);
    expect(res.data.project).toBe("phren");
    expect(fs.existsSync(path.join(tmp.path, "phren"))).toBe(true);
  });





  it("import builds findings content from learnings array", async () => {
    register(server as any, makeCtx(tmp.path));

    const payload = {
      project: "learn-test",
      learnings: [{ text: "Always close DB connections" }, { text: "Use WAL mode" }],
    };
    const res = parseResult(
      await server.call("import_project", { data: JSON.stringify(payload) })
    );
    expect(res.ok).toBe(true);

    const findings = fs.readFileSync(path.join(tmp.path, "learn-test", "FINDINGS.md"), "utf8");
    expect(findings).toContain("Always close DB connections");
    expect(findings).toContain("Use WAL mode");
  });
});

describe("mcp-data: archive/unarchive", () => {
  let tmp: { path: string; cleanup: () => void };
  let server: ReturnType<typeof makeMockServer>;

  beforeEach(() => {
    tmp = makeTempDir("mcp-data-archive-");
    grantAdmin(tmp.path);
    server = makeMockServer();
  });

  afterEach(() => {
    delete process.env.PHREN_ACTOR;
    tmp.cleanup();
  });

  it("archives a project by renaming to .archived suffix", async () => {
    const projectDir = path.join(tmp.path, "myproj");
    fs.mkdirSync(projectDir, { recursive: true });
    writeFile(path.join(projectDir, "summary.md"), "# myproj");

    register(server as any, makeCtx(tmp.path));

    const res = parseResult(await server.call("manage_project", { project: "myproj", action: "archive" }));
    expect(res.ok).toBe(true);
    expect(fs.existsSync(path.join(tmp.path, "myproj.archived"))).toBe(true);
    expect(fs.existsSync(projectDir)).toBe(false);
  });

  it("unarchives a project by restoring from .archived suffix", async () => {
    const archivedDir = path.join(tmp.path, "myproj.archived");
    fs.mkdirSync(archivedDir, { recursive: true });
    writeFile(path.join(archivedDir, "summary.md"), "# myproj");

    register(server as any, makeCtx(tmp.path));

    const res = parseResult(await server.call("manage_project", { project: "myproj", action: "unarchive" }));
    expect(res.ok).toBe(true);
    expect(fs.existsSync(path.join(tmp.path, "myproj"))).toBe(true);
    expect(fs.existsSync(archivedDir)).toBe(false);
  });

  it("archives a project when the caller uses different casing", async () => {
    const projectDir = path.join(tmp.path, "MyProj");
    fs.mkdirSync(projectDir, { recursive: true });
    writeFile(path.join(projectDir, "summary.md"), "# MyProj");

    register(server as any, makeCtx(tmp.path));

    const res = parseResult(await server.call("manage_project", { project: "myproj", action: "archive" }));
    expect(res.ok).toBe(true);
    expect(fs.existsSync(path.join(tmp.path, "MyProj.archived"))).toBe(true);
    expect(fs.existsSync(projectDir)).toBe(false);
  });

  it("unarchives a project when the caller uses different casing", async () => {
    const archivedDir = path.join(tmp.path, "MyProj.archived");
    fs.mkdirSync(archivedDir, { recursive: true });
    writeFile(path.join(archivedDir, "summary.md"), "# MyProj");

    register(server as any, makeCtx(tmp.path));

    const res = parseResult(await server.call("manage_project", { project: "myproj", action: "unarchive" }));
    expect(res.ok).toBe(true);
    expect(fs.existsSync(path.join(tmp.path, "MyProj"))).toBe(true);
    expect(fs.existsSync(archivedDir)).toBe(false);
  });

  it("archive then unarchive round-trip preserves data", async () => {
    const projectDir = path.join(tmp.path, "roundtrip");
    fs.mkdirSync(projectDir, { recursive: true });
    writeFile(path.join(projectDir, "summary.md"), "# roundtrip\nPersistent data.");

    register(server as any, makeCtx(tmp.path));

    const archiveRes = parseResult(await server.call("manage_project", { project: "roundtrip", action: "archive" }));
    expect(archiveRes.ok).toBe(true);

    const unarchiveRes = parseResult(await server.call("manage_project", { project: "roundtrip", action: "unarchive" }));
    expect(unarchiveRes.ok).toBe(true);

    const content = fs.readFileSync(path.join(tmp.path, "roundtrip", "summary.md"), "utf8");
    expect(content).toContain("Persistent data.");
  });

  it("archive fails for nonexistent project", async () => {
    register(server as any, makeCtx(tmp.path));
    const res = parseResult(await server.call("manage_project", { project: "nope", action: "archive" }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("not found");
  });

  it("unarchive fails when no archive exists", async () => {
    register(server as any, makeCtx(tmp.path));
    const res = parseResult(await server.call("manage_project", { project: "nope", action: "unarchive" }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("No archive found");
  });

  it("archive fails when .archived already exists", async () => {
    fs.mkdirSync(path.join(tmp.path, "dup"), { recursive: true });
    fs.mkdirSync(path.join(tmp.path, "dup.archived"), { recursive: true });

    register(server as any, makeCtx(tmp.path));
    const res = parseResult(await server.call("manage_project", { project: "dup", action: "archive" }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("already exists");
  });

  it("unarchive fails when active project already exists", async () => {
    fs.mkdirSync(path.join(tmp.path, "conflict"), { recursive: true });
    fs.mkdirSync(path.join(tmp.path, "conflict.archived"), { recursive: true });

    register(server as any, makeCtx(tmp.path));
    const res = parseResult(await server.call("manage_project", { project: "conflict", action: "unarchive" }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("already exists as an active project");
  });
});

describe("mcp-data: import rollback on rebuildIndex failure", () => {
  let tmp: { path: string; cleanup: () => void };
  let server: ReturnType<typeof makeMockServer>;

  beforeEach(() => {
    tmp = makeTempDir("mcp-data-rollback-");
    grantAdmin(tmp.path);
    server = makeMockServer();
  });

  afterEach(() => {
    delete process.env.PHREN_ACTOR;
    tmp.cleanup();
  });

  it("import returns a structured error when rebuildIndex throws, and rolls back for overwrite", async () => {
    const failingCtx = makeCtx(tmp.path, {
      rebuildIndex: async () => { throw new Error("index crash"); },
    });

    register(server as any, failingCtx);

    const payload = { project: "crash-test", summary: "# crash-test\nSome data." };
    // rebuildIndex failure is now caught and returned as a structured error response
    const res = await server.call("import_project", { data: JSON.stringify(payload) });
    const result = parseResult(res);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Index rebuild failed after import");
    expect(result.errorCode).toBe("INTERNAL_ERROR");

    // For a non-overwrite import, the orphaned project dir is removed on rollback
    expect(fs.existsSync(path.join(tmp.path, "crash-test"))).toBe(false);
  });

  it("import rollback restores the backup created by the current run, not a stale backup", async () => {
    const projectDir = path.join(tmp.path, "restore-me");
    fs.mkdirSync(projectDir, { recursive: true });
    writeFile(path.join(projectDir, "summary.md"), "# current backup");
    fs.mkdirSync(path.join(tmp.path, "restore-me.import-backup-stale"), { recursive: true });
    writeFile(path.join(tmp.path, "restore-me.import-backup-stale", "summary.md"), "# stale backup");

    register(server as any, makeCtx(tmp.path, {
      rebuildIndex: async () => { throw new Error("index crash"); },
    }));

    const payload = { project: "restore-me", overwrite: true, summary: "# imported" };
    const res = parseResult(await server.call("import_project", { data: JSON.stringify(payload) }));
    expect(res.ok).toBe(false);
    expect(fs.readFileSync(path.join(tmp.path, "restore-me", "summary.md"), "utf8")).toContain("current backup");
    expect(fs.existsSync(path.join(tmp.path, "restore-me.import-backup-stale"))).toBe(true);
  });

  it("successful overwrite import only removes the backup created for that run", async () => {
    const projectDir = path.join(tmp.path, "keep-stale");
    fs.mkdirSync(projectDir, { recursive: true });
    writeFile(path.join(projectDir, "summary.md"), "# current");
    fs.mkdirSync(path.join(tmp.path, "keep-stale.import-backup-stale"), { recursive: true });
    writeFile(path.join(tmp.path, "keep-stale.import-backup-stale", "summary.md"), "# stale");

    register(server as any, makeCtx(tmp.path));

    const payload = { project: "keep-stale", overwrite: true, summary: "# imported" };
    const res = parseResult(await server.call("import_project", { data: JSON.stringify(payload) }));
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(path.join(tmp.path, "keep-stale", "summary.md"), "utf8")).toContain("imported");
    expect(fs.existsSync(path.join(tmp.path, "keep-stale.import-backup-stale"))).toBe(true);
  });
});

describe("mcp-data: manage_project rollback on rebuildIndex failure", () => {
  let tmp: { path: string; cleanup: () => void };
  let server: ReturnType<typeof makeMockServer>;

  function makeFailCtx(phrenPath: string): McpContext {
    return makeCtx(phrenPath, {
      rebuildIndex: async () => { throw new Error("index crash"); },
    });
  }

  beforeEach(() => {
    tmp = makeTempDir("mcp-data-manage-rollback-");
    grantAdmin(tmp.path);
    server = makeMockServer();
  });

  afterEach(() => {
    delete process.env.PHREN_ACTOR;
    tmp.cleanup();
  });

  it("archive rolls back project dir when rebuildIndex throws", async () => {
    const projectDir = path.join(tmp.path, "myproj");
    fs.mkdirSync(projectDir, { recursive: true });
    writeFile(path.join(projectDir, "summary.md"), "# myproj");

    register(server as any, makeFailCtx(tmp.path));

    const res = parseResult(await server.call("manage_project", { project: "myproj", action: "archive" }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Index rebuild failed");

    // Project dir should be restored to its original location
    expect(fs.existsSync(projectDir)).toBe(true);
    expect(fs.existsSync(path.join(tmp.path, "myproj.archived"))).toBe(false);
  });

  it("unarchive rolls back archive dir when rebuildIndex throws", async () => {
    const archivedDir = path.join(tmp.path, "myproj.archived");
    fs.mkdirSync(archivedDir, { recursive: true });
    writeFile(path.join(archivedDir, "summary.md"), "# myproj");

    register(server as any, makeFailCtx(tmp.path));

    const res = parseResult(await server.call("manage_project", { project: "myproj", action: "unarchive" }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Index rebuild failed");

    // Archive dir should be restored; active project dir should not exist
    expect(fs.existsSync(archivedDir)).toBe(true);
    expect(fs.existsSync(path.join(tmp.path, "myproj"))).toBe(false);
  });
});
