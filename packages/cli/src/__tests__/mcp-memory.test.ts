import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { makeTempDir, grantAdmin } from "../test-helpers.js";
import { upsertCanonical } from "../content/learning.js";
import { lookupCommand } from "../cli-registry.js";
import { createToolGate, dispatch } from "../mcp/profile.js";
import { BUILTIN_MODULES } from "../modules/registry.js";
import { register } from "../tools/memory.js";

const PROJECT = "myapp";

let tmp: { path: string; cleanup: () => void };

function seedProject(phrenPath: string, project = PROJECT) {
  const dir = path.join(phrenPath, project);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "summary.md"), `# ${project}\n`);
}

function canonicalPath(project = PROJECT) {
  return path.join(tmp.path, project, "truths.md");
}

beforeEach(() => {
  tmp = makeTempDir("mcp-memory-test-");
  grantAdmin(tmp.path);
  seedProject(tmp.path);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete process.env.PHREN_ACTOR;
  tmp.cleanup();
});

function memoryTools() {
  const gate = createToolGate({ profile: "core", modules: BUILTIN_MODULES, register: () => {} });
  register(gate as unknown as McpServer, {
    phrenPath: tmp.path, profile: "default",
    db: () => { throw new Error("No index needed for truth operations"); },
    rebuildIndex: async () => {}, updateFileInIndex: () => {}, withWriteQueue: async fn => fn(),
  });
  gate.finish();
  return async (action: string, args: Record<string, unknown>) => {
    const result = await dispatch(gate.catalog, "revise_finding", { action, project: PROJECT, ...args });
    return JSON.parse((result as { content: { text: string }[] }).content[0].text);
  };
}

describe("pin_memory MCP tool", () => {
  it.each([{}, { ownerRequested: false }])("requires an explicit owner request (%j)", async (confirmation) => {
    const result = await memoryTools()("pin", { memory: "Always record timestamps in UTC", ...confirmation });
    expect(result).toMatchObject({ ok: false, issues: [{ path: "ownerRequested" }] });
    expect(fs.existsSync(canonicalPath())).toBe(false);
  });

  it.each([
    "Use a different runner today",
    "Use a different runner for now",
    "Use a different runner until the migration finishes",
    "Use a different runner on 2026-11-28",
    "Use a different runner on November 28, 2026",
    "This supersedes the last runner policy",
  ])("directs temporary text to findings: %s", async (memory) => {
    const result = await memoryTools()("pin", { memory, ownerRequested: true });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("add_finding") });
    expect(fs.existsSync(canonicalPath())).toBe(false);
  });

  it("appends to existing truths.md without duplicating", () => {
    upsertCanonical(tmp.path, PROJECT, "First truth");
    upsertCanonical(tmp.path, PROJECT, "Second truth");

    const content = fs.readFileSync(canonicalPath(), "utf-8");
    expect(content).toContain("First truth");
    expect(content).toContain("Second truth");
  });

  it("returns error for nonexistent project", () => {
    const r = upsertCanonical(tmp.path, "nonexistent-project", "Should fail");
    expect(r.ok).toBe(false);
  });

  it("returns error for invalid project name", () => {
    const r = upsertCanonical(tmp.path, "../escape", "Should fail");
    expect(r.ok).toBe(false);
  });

  it("pins an owner-requested standing rule and stamps its added date", async () => {
    const result = await memoryTools()("pin", { memory: "Always record timestamps in UTC", ownerRequested: true });
    expect(result).toMatchObject({ ok: true });
    const content = fs.readFileSync(canonicalPath(), "utf-8");
    const today = new Date().toISOString().slice(0, 10);
    expect(content).toContain(`- Always record timestamps in UTC _(added ${today})_`);
  });
});

describe("truth review and removal", () => {
  it("unpins exact stamped and legacy entries while preserving other file content", async () => {
    const content = "# Truths\r\n\r\n- Keep builds reproducible\r\n- Keep builds reproducible across platforms\r\n- Record UTC timestamps _(added 2026-11-28)_\r\n";
    fs.writeFileSync(canonicalPath(), content);
    const call = memoryTools();
    expect(await call("unpin", { memory: "Keep builds" })).toMatchObject({ ok: false, error: expect.stringContaining("match") });
    expect(fs.readFileSync(canonicalPath(), "utf8")).toBe(content);
    expect(await call("unpin", { memory: "Record UTC timestamps _(added 2026-11-28)_" })).toMatchObject({ ok: true });
    expect(await call("unpin", { memory: "Keep builds reproducible" })).toMatchObject({ ok: true });
    expect(fs.readFileSync(canonicalPath(), "utf8")).toBe("# Truths\r\n\r\n- Keep builds reproducible across platforms\r\n");
  });

  it("reviews old and temporary truths without changing either project", async () => {
    seedProject(tmp.path, "global");
    const old = "- Record UTC timestamps _(added 2000-01-01)_\n";
    const current = `- Use the alternate runner for now\n- Keep builds reproducible _(added ${new Date().toISOString().slice(0, 10)})_\n`;
    fs.writeFileSync(canonicalPath("global"), old);
    fs.writeFileSync(canonicalPath(), current);
    vi.stubEnv("PHREN_PATH", tmp.path);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await lookupCommand("maintain")!.run(["review-truths", "--days", "30"], {
      phrenPath: () => tmp.path, profile: () => "default",
    });

    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("global");
    expect(output).toContain("Record UTC timestamps");
    expect(output).toContain("Use the alternate runner for now");
    expect(output).not.toContain("Keep builds reproducible");
    expect(fs.readFileSync(canonicalPath("global"), "utf8")).toBe(old);
    expect(fs.readFileSync(canonicalPath(), "utf8")).toBe(current);
  });

  it("removes the full truth entry copied from the CLI listing", async () => {
    const entry = "- Keep builds reproducible _(added 2026-11-28)_";
    fs.writeFileSync(canonicalPath(), `# Truths\n\n${entry}\n`);
    vi.stubEnv("PHREN_PATH", tmp.path);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await lookupCommand("unpin")!.run([PROJECT, entry], {
      phrenPath: () => tmp.path, profile: () => "default",
    });
    expect(fs.readFileSync(canonicalPath(), "utf8")).toBe("# Truths\n\n");
  });
});
