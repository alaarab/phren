import { BUILTIN_MODULES } from "../modules/registry.js";
import { createToolGate, dispatch } from "../mcp/profile.js";
import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { register as registerSearch } from "../tools/search.js";
import { register as registerFinding } from "../tools/finding.js";
import { register as registerFindingChanges } from "../tools/finding-changes.js";
import { register as registerMemory } from "../tools/memory.js";
import { register as registerData } from "../tools/data.js";
import { register as registerGraph } from "../tools/graph.js";
import { register as registerSession } from "../tools/session.js";
import { register as registerOps } from "../tools/ops.js";
import { register as registerSkills } from "../tools/skills.js";
import { register as registerHooks } from "../tools/hooks.js";
import { register as registerExtract } from "../tools/extract.js";
import { register as registerConfig } from "../tools/config.js";
import { register as registerNotes } from "../tools/notes.js";
import { register as registerSummaries } from "../tools/summaries.js";
import { register as registerIssues } from "../tools/issues.js";
import { register as registerCode } from "../tools/code.js";
import { register as registerDispatch } from "../tools/dispatch.js";
import { register as registerHelper } from "../tools/helper.js";
import { register as registerDream } from "../tools/dream.js";
import { register as registerBrowser } from "../tools/browser.js";
import type { McpContext } from "../tools/types.js";

// NOTE: this must list every module index.ts registers with the live MCP
// server. `notes` was missing here until the docs-count guard test below
// caught it (docs/api-reference.md said 59 tools; this array only exercised
// 54) — its 5 tools were never covered by the duplicate-name check.
const ALL_REGISTER_FNS = [
  registerSearch,
  registerFinding,
  registerFindingChanges,
  registerMemory,
  registerData,
  registerGraph,
  registerSession,
  registerOps,
  registerSkills,
  registerHooks,
  registerExtract,
  registerConfig,
  registerNotes,
  registerSummaries,
  registerIssues,
  registerCode,
  registerDispatch,
  registerHelper,
  registerDream,
  registerBrowser,
];

function makeRecordingServer() {
  const names: string[] = [];
  return {
    names,
    registerTool(name: string, _meta: unknown, _handler: unknown) {
      names.push(name);
    },
  };
}

/** Registers every tool module against a recording server and returns the tool names. */
function registerAllTools(): string[] {
  const server = makeRecordingServer();
  const ctx: McpContext = {
    phrenPath: "/nonexistent",
    profile: "test",
    db: () => { throw new Error("not needed at registration time"); },
    rebuildIndex: async () => {},
    updateFileInIndex: () => {},
    withWriteQueue: async <T>(fn: () => Promise<T>) => fn(),
  };

  for (const register of ALL_REGISTER_FNS) {
    register(server as any, ctx);
  }
  return server.names;
}

describe("MCP tool registration", () => {
  it("registers no duplicate tool names across all modules", () => {
    const names = registerAllTools();
    const duplicates = names.filter((name, i) => names.indexOf(name) !== i);
    expect(duplicates).toEqual([]);
    expect(names.length).toBeGreaterThan(0);
  });

  /**
   * The VS Code extension is a thin client that calls MCP tools by name, as
   * strings, from a package with no dependency on this one. Nothing linked the
   * two until `@phren/cli` 0.2.0's core tool profile stopped exposing the names
   * it calls and every sidebar action failed against a 0.2.x phren — caught by
   * reading code after the release, not by a test. This is that test.
   */
  it("registers every tool the VS Code extension calls", () => {
    const registered = new Set(registerAllTools());
    const srcDir = path.resolve(__dirname, "..", "..", "..", "vscode", "src");
    const called = new Map<string, string>();
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.name.endsWith(".ts")) continue;
        for (const m of fs.readFileSync(full, "utf8").matchAll(/callTool\(\s*"([a-z_]+)"/g)) {
          if (!called.has(m[1])) called.set(m[1], path.relative(srcDir, full));
        }
      }
    };
    walk(srcDir);

    expect(called.size, "expected to find callTool(\"...\") sites in packages/vscode/src").toBeGreaterThan(20);
    const missing = [...called.entries()].filter(([name]) => !registered.has(name)).map(([name, file]) => `${name} (called from vscode/src/${file})`);
    expect(missing, "the extension calls MCP tools this package no longer registers; add them back, or update the extension and its minimum phren version").toEqual([]);
  });

  // Guards against the doc-rot pattern where a tool is added/removed but the
  // headline count in docs/api-reference.md ("Phren exposes N MCP tools across
  // M modules") is never updated — that sentence once said 54 when the real
  // count was 59, and nothing failed. If this fails, either update the
  // sentence at the top of docs/api-reference.md to match the new counts, or
  // (if the sentence is already right) fix ALL_REGISTER_FNS above: it was
  // missing `notes` for a while, silently under-counting by 5.
  it("keeps docs/api-reference.md's tool/module counts in sync with actual registrations", () => {
    const names = registerAllTools();

    const apiReferencePath = path.resolve(__dirname, "..", "..", "..", "..", "docs", "api-reference.md");
    const apiReference = fs.readFileSync(apiReferencePath, "utf8");
    const match = apiReference.match(/Phren exposes (\d+) MCP tools across (\d+) modules/);
    expect(match, "expected docs/api-reference.md to contain the 'Phren exposes N MCP tools across M modules' sentence").not.toBeNull();

    const [, documentedToolCount, documentedModuleCount] = match!;
    expect(names.length).toBe(Number(documentedToolCount));
    expect(ALL_REGISTER_FNS.length).toBe(Number(documentedModuleCount));
  });
});


describe("MCP module enablement", () => {
  const ctx: McpContext = {
    phrenPath: "/nonexistent", profile: "test", db: () => { throw new Error("not used"); },
    rebuildIndex: async () => {}, updateFileInIndex: () => {}, withWriteQueue: async fn => fn(),
  };
  it("can describe every enabled action without running a handler", async () => {
    const gate = createToolGate({
      profile: "small", modules: BUILTIN_MODULES, register: () => {},
      wrap: name => () => { throw new Error(`Discovery executed ${name}`); },
    });
    for (const register of ALL_REGISTER_FNS) register(gate as never, ctx);
    gate.finish();
    const admin = async (args: Record<string, string>) => {
      const reply = await gate.catalog.get("phren_admin")!.handler(args) as { content: { text: string }[] };
      return JSON.parse(reply.content[0].text);
    };
    const { actions } = await admin({ action: "list_actions" });
    expect(actions).toEqual([...gate.catalog.keys()].filter(name => name !== "phren_admin").sort());
    for (const tool of actions) {
      expect(await admin({ action: "describe", tool })).toMatchObject({ ok: true, name: tool, inputSchema: { type: "object" } });
    }
  });

  it.each([
    { names: ["memory"], core: 9 },
    { names: ["memory", "git"], core: 9 },
  ])("filters both presentation profiles for $names", async ({ names, core }) => {
    const modules = BUILTIN_MODULES.filter(module => names.includes(module.name));
    for (const profile of ["core", "full"] as const) {
      const gate = createToolGate({ profile, modules, register: () => {} });
      for (const register of ALL_REGISTER_FNS) register(gate as any, ctx);
      gate.finish();
      const expected = modules.flatMap(module => module.tools.filter(tool => tool.profiles.includes(profile)).map(tool => tool.name));
      expect([...gate.exposed].sort()).toEqual(expected.sort());
      if (profile === "core") expect(gate.exposed.size).toBe(core);
      expect(gate.catalog.has("auto_extract_findings")).toBe(names.includes("git"));
      expect(gate.catalog.has("dispatch")).toBe(false);
      expect(JSON.stringify(await gate.catalog.get("phren_admin")!.handler({ action: "dispatch" }))).toContain("module conductor is disabled");
    }
  });
});
