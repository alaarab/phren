import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { makeTempDir, grantAdmin } from "../test-helpers.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createToolGate, type ToolHandler } from "../mcp/profile.js";
import { register } from "../tools/memory.js";
import type { McpContext } from "../tools/types.js";
import { upsertCanonical } from "../content/learning.js";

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
  delete process.env.PHREN_ACTOR;
  tmp.cleanup();
});

describe("pin_memory MCP tool", () => {
  it("appends to existing truths.md without duplicating", () => {
    upsertCanonical(tmp.path, PROJECT, "First truth");
    upsertCanonical(tmp.path, PROJECT, "Second truth");
    upsertCanonical(tmp.path, PROJECT, "First");
    upsertCanonical(tmp.path, PROJECT, "First truth");

    const content = fs.readFileSync(canonicalPath(), "utf-8");
    expect(content.match(/^- First truth /gm)).toHaveLength(1);
    expect(content).toContain("- First _(added ");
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

  it("includes added date in the entry", () => {
    upsertCanonical(tmp.path, PROJECT, "Memory with date");
    const content = fs.readFileSync(canonicalPath(), "utf-8");
    const today = new Date().toISOString().slice(0, 10);
    expect(content).toContain(`added ${today}`);
  });
});

describe("truth revisions through the core MCP profile", () => {
  function makeClient() {
    const registered = new Map<string, ToolHandler>();
    const gate = createToolGate({
      profile: "core",
      register(name, _config, handler) { registered.set(name, handler); },
    });
    const ctx: McpContext = {
      phrenPath: tmp.path,
      profile: "test",
      db: () => { throw new Error("No database needed"); },
      rebuildIndex: async () => {},
      updateFileInIndex: () => {},
      withWriteQueue: async (fn) => fn(),
    };
    register(gate as unknown as McpServer, ctx);
    gate.finish();
    return async (action: string, memory: string) => {
      const handler = registered.get("revise_finding")!;
      const response = await handler({ action, project: PROJECT, memory }) as { content: Array<{ text: string }> };
      return JSON.parse(response.content[0].text);
    };
  }

  it.each(["Use workers today", "Use workers for now", "Use workers until Friday",
    "Use workers on 2026-11-28", "Switch workers at 2026-11-28T09:00Z",
    "Supersedes the previous worker policy"])("refuses to pin %s", async (memory) => {
    const revise = makeClient();
    const result = await revise("pin", memory);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("add_finding");
    expect(fs.existsSync(canonicalPath())).toBe(false);
  });

  it("unpins an exact entry and preserves neighboring and legacy truths", async () => {
    fs.writeFileSync(canonicalPath(), "# Truths\r\n\r\n- Always use UTC _(added 2026-01-01)_\r\n- Always use UTC in logs\r\n- Keep staging isolated\r\n");
    const revise = makeClient();
    expect((await revise("unpin", "Always use")).ok).toBe(false);
    expect((await revise("unpin", "Always use UTC")).ok).toBe(true);
    expect(fs.readFileSync(canonicalPath(), "utf8")).toBe("# Truths\r\n\r\n- Always use UTC in logs\r\n- Keep staging isolated\r\n");
    expect((await revise("unpin", "Keep staging isolated")).ok).toBe(true);
    expect(fs.readFileSync(canonicalPath(), "utf8")).toBe("# Truths\r\n\r\n- Always use UTC in logs\r\n");
  });
});
