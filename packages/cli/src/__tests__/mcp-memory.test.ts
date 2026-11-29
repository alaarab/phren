import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { makeTempDir, grantAdmin } from "../test-helpers.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createToolGate, dispatch } from "../mcp/profile.js";
import { BUILTIN_MODULES } from "../modules/registry.js";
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
    const gate = createToolGate({
      profile: "core",
      modules: BUILTIN_MODULES,
      register() {},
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
    const call = async (tool: string, args: Record<string, unknown>) => {
      const result = await dispatch(gate.catalog, tool, { project: PROJECT, ...args });
      return JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);
    };
    return {
      revise: (action: string, memory: string, ownerRequested = true) =>
        call("revise_finding", { action, memory, ...(action === "pin" && ownerRequested ? { ownerRequested } : {}) }),
      list: () => call("get_truths", {}),
    };
  }

  it.each(["Use workers today", "Use workers for now", "Use workers until Friday",
    "Use workers on 2026-11-28", "Switch workers at 2026-11-28T09:00Z",
    "Supersedes the previous worker policy"])("refuses to pin %s", async (memory) => {
    const { revise } = makeClient();
    const result = await revise("pin", memory);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("add_finding");
    expect(fs.existsSync(canonicalPath())).toBe(false);
  });

  it.each([
    "Always wait until CI passes before merging",
    "Never commit temporary files",
  ])("pins a standing rule with ambiguous wording: %s", async (memory) => {
    const { revise } = makeClient();
    expect(await revise("pin", memory)).toMatchObject({ ok: true, message: expect.stringContaining("Warning") });
    expect(fs.readFileSync(canonicalPath(), "utf8")).toContain(memory);
  });

  it("requires confirmation of an explicit owner request", async () => {
    const { revise } = makeClient();
    expect(await revise("pin", "Use UTC for logs", false)).toMatchObject({
      ok: false, issues: [{ path: "ownerRequested" }],
    });
    expect(fs.existsSync(canonicalPath())).toBe(false);
  });

  it("unpins an exact entry and preserves neighboring and legacy truths", async () => {
    fs.writeFileSync(canonicalPath(), "# Truths\r\n\r\n- Always use UTC _(added 2026-01-01)_\r\n- Always use UTC in logs\r\n- Keep staging isolated\r\n");
    const { revise } = makeClient();
    expect((await revise("unpin", "Always use")).ok).toBe(false);
    expect((await revise("unpin", "Always use UTC")).ok).toBe(true);
    expect(fs.readFileSync(canonicalPath(), "utf8")).toBe("# Truths\r\n\r\n- Always use UTC in logs\r\n- Keep staging isolated\r\n");
    expect((await revise("unpin", "Keep staging isolated")).ok).toBe(true);
    expect(fs.readFileSync(canonicalPath(), "utf8")).toBe("# Truths\r\n\r\n- Always use UTC in logs\r\n");
  });

  it("keeps both entries when text copied from get_truths could select either", async () => {
    const doubleBullet = "- - Always use UTC _(added 2026-01-01)_";
    const singleBullet = "- Always use UTC _(added 2026-01-01)_";
    const content = `# Truths\n\n${doubleBullet}\n${singleBullet}\n`;
    fs.writeFileSync(canonicalPath(), content);
    const { list, revise } = makeClient();
    const [copied] = (await list()).data.truths;
    expect(await revise("unpin", copied)).toMatchObject({ ok: false, error: expect.stringMatching(/ambiguous|multiple/i) });
    expect(fs.readFileSync(canonicalPath(), "utf8")).toBe(content);
    expect(await revise("unpin", `- ${copied}`)).toMatchObject({ ok: true });
    expect(fs.readFileSync(canonicalPath(), "utf8")).toBe(`# Truths\n\n${singleBullet}\n`);
  });

  it("unpins a complete legacy multiline entry copied from get_truths", async () => {
    fs.writeFileSync(canonicalPath(), "# Truths\r\n\r\n- Keep staging isolated\r\n- Keep deployment logs\r\n\r\n  Preserve their UTC timestamps _(added 2026-01-01)_\r\n- Keep jobs idempotent\r\n");
    const { list, revise } = makeClient();
    const [, copied] = (await list()).data.truths;
    expect(copied).toContain("Preserve their UTC timestamps");
    expect(await revise("unpin", copied)).toMatchObject({ ok: true });
    expect(fs.readFileSync(canonicalPath(), "utf8")).toBe("# Truths\r\n\r\n- Keep staging isolated\r\n- Keep jobs idempotent\r\n");
  });

  it("keeps an unstamped bullet with a possible unindented legacy continuation", async () => {
    const content = "# Truths\n\n- Keep deployment logs\nPreserve UTC timestamps _(added 2026-01-01)_\n- Keep jobs idempotent\n";
    fs.writeFileSync(canonicalPath(), content);
    const { revise } = makeClient();
    expect(await revise("unpin", "Keep deployment logs")).toMatchObject({ ok: false, error: expect.stringMatching(/ambiguous/i) });
    expect(fs.readFileSync(canonicalPath(), "utf8")).toBe(content);
  });
});
