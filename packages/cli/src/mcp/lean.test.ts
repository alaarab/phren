import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BUILTIN_MODULES } from "../modules/registry.js";
import { buildIndex } from "../shared/index.js";
import { initTestPhrenRoot, makeTempDir, writeFile } from "../test-helpers.js";
import { register as registerFinding } from "../tools/finding.js";
import { register as registerSearch } from "../tools/search.js";
import { mcpResponse, type McpContext } from "../tools/types.js";
import { createToolGate, type McpProfile } from "./profile.js";
import { compactAnswer } from "./answers.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

const noStore = { phrenPath: "/no-such-store" } as McpContext;

async function connect(profile: McpProfile, ctx: McpContext, reverse = false) {
  const mcp = new McpServer({ name: "phren", version: "1" });
  const called: string[] = [];
  const gate = createToolGate({
    profile,
    modules: BUILTIN_MODULES.filter(module => module.name === "memory"),
    alwaysLoad: ["get_findings"],
    register: (name, config, handler) => mcp.registerTool(name, config as never, handler as never),
    wrap: (name, handler) => args => { called.push(name); return handler(args); },
  });
  for (const register of reverse ? [registerFinding, registerSearch] : [registerSearch, registerFinding]) {
    register(gate as unknown as McpServer, ctx);
  }
  gate.registerTool("manage_project", {
    description: "Archive or unarchive a project.",
    inputSchema: z.object({ action: z.enum(["archive", "unarchive"]), project: z.string() }),
  }, args => mcpResponse({ ok: true, pending: true, message: "Awaiting confirmation", data: args }));
  gate.registerTool("dispatch", {}, () => { throw new Error("disabled"); });
  gate.finish();
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  cleanups.push(() => mcp.close(), () => client.close());
  await mcp.connect(remote);
  await client.connect(local);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0].text;
    return { text, body: JSON.parse(text) };
  };
  const admin = async (action: string, args = {}) => (await call("phren_admin", { action, ...args })).body;
  return { tools: (await client.listTools()).tools, call, admin, called };
}

describe("lean MCP profiles", () => {
  it.each([
    { profile: "lean", names: ["search_knowledge", "get_memory_detail", "add_finding", "phren_admin"] },
    { profile: "small", names: ["search_knowledge", "phren_admin"] },
  ] as const)("keeps the $profile tool prefix small and independent of registration order", async ({ profile, names }) => {
    const { tools } = await connect(profile, noStore);
    expect(tools.map(t => t.name)).toEqual(names);
    const declared = BUILTIN_MODULES.flatMap(m => m.tools).filter(t => t.profiles.includes(profile));
    expect(declared.map(t => t.name)).toEqual(names);
    expect(JSON.stringify(tools)).toBe(JSON.stringify((await connect(profile, noStore, true)).tools));
    expect(JSON.stringify(tools)).not.toMatch(/alwaysLoad|manage_project|push_changes/);
    expect(JSON.stringify(tools).length).toBeLessThan(profile === "small" ? 1200 : 2400);
  });

  it("discovers enabled tools on demand and still checks the selected tool's own schema and guards", async () => {
    const { admin, called } = await connect("small", noStore);
    const list = await admin("list_actions");
    expect(list.actions).toContain("get_memory_detail");
    expect(list.actions).toContain("add_finding");
    expect(list.actions).not.toContain("dispatch");
    expect(list.actions).toEqual([...list.actions].sort());
    for (const tool of list.actions) {
      expect(await admin("describe", { tool })).toMatchObject({ ok: true, inputSchema: { type: "object" } });
    }
    expect((await admin("list_actions", { query: "archive" })).actions).toContain("manage_project");
    const detail = await admin("describe", { tool: "manage_project" });
    expect(detail.inputSchema.properties.operation.enum).toEqual(["archive", "unarchive"]);
    expect(detail.inputSchema.required).toContain("operation");
    expect((await admin("dispatch")).error).toContain("module conductor is disabled");
    expect((await admin("manage_project", { project: "demo", operation: "delete" })).ok).toBe(false);
    expect(called).toEqual([]);
    expect(await admin("manage_project", { project: "demo", operation: "archive" })).toMatchObject({
      ok: true, pending: true, message: "Awaiting confirmation", data: { project: "demo", action: "archive" },
    });
    expect(called).toEqual(["manage_project"]);
  });

  it("preserves warnings and structured fields in write replies", () => {
    const finding = "Store latches in pairs";
    const response = { ok: true, message: `Added finding to demo: ${finding}. Warning: check the tag.`, data: { finding } };
    const compact = compactAnswer("add_finding", response);
    expect(compact.data).toEqual(response.data);
    expect(compact.message).toContain("Warning: check the tag.");
    expect(JSON.stringify(compact).split(finding)).toHaveLength(2);
    expect(compactAnswer("get_issue", { ...response, ok: false })).toEqual({ ...response, ok: false });
  });

  it("returns skill text once even when the body is also present in content", () => {
    const body = "Rebuild the harbor catalog weekly.";
    const content = `---\nname: harbor\n---\n${body}`;
    const reply = compactAnswer("read_skill", { ok: true, message: content, data: { body, content, valid: true } });
    expect(reply.data).toMatchObject({ content, valid: true });
    expect(JSON.stringify(reply).split(body)).toHaveLength(2);
  });

  it("returns each search hit and document once, preserving filters, pagination and compact index rows", async () => {
    vi.stubEnv("PHREN_EMBEDDING", "off");
    vi.stubEnv("PHREN_OLLAMA_URL", "off");
    vi.stubEnv("PHREN_EMBEDDING_API_URL", "off");
    vi.stubEnv("PHREN_CLANKER", "off");
    const tmp = makeTempDir("phren-lean-");
    cleanups.push(tmp.cleanup);
    initTestPhrenRoot(tmp.path);
    const today = new Date().toISOString().slice(0, 10);
    const fact = "Redis eviction uses volatile-lru";
    writeFile(join(tmp.path, "demo", "FINDINGS.md"), `# Findings\n\n## ${today}\n\n- ${fact} <!-- fid:a1b2c3d4 -->\n`);
    writeFile(join(tmp.path, "docs", "summary.md"), "# Docs\n\nUse copper varnish.\n");
    writeFile(join(tmp.path, "docs", "truths.md"), "# Truths\n\n- Keep the index alphabetical.\n");
    const db = await buildIndex(tmp.path);
    cleanups.push(() => db.close());
    const ctx: McpContext = {
      phrenPath: tmp.path, profile: "", db: () => db,
      rebuildIndex: async () => {}, updateFileInIndex: () => {}, withWriteQueue: fn => fn(),
    };
    const lean = await connect("lean", ctx);
    const core = await connect("core", ctx);
    const search = { query: "eviction", project: "demo" };
    const [hit, legacy] = await Promise.all([lean.call("search_knowledge", search), core.call("search_knowledge", search)]);
    expect(legacy.body.message).toContain(fact);
    expect(hit.text.split(fact)).toHaveLength(2);
    expect(hit.body.data.results[0].snippet).toContain(fact);
    expect((await lean.call("search_knowledge", { ...search, type: "summary" })).body.data.results).toEqual([]);
    const detail = await lean.admin("get_memory_detail", { id: hit.body.data.results[0].id });
    expect(JSON.stringify(detail).split(fact)).toHaveLength(2);
    expect(detail.data).toMatchObject({ content: expect.stringContaining(fact), next_offset: null });
    const entry = await lean.admin("get_memory_detail", { id: "fid:a1b2c3d4" });
    expect(entry.data.content).toContain(fact);
    expect(JSON.stringify(entry).split(fact)).toHaveLength(2);
    const result = await lean.admin("get_project_summary", { name: "docs" });
    expect(result.data.summary).toContain("copper varnish");
    const summary = JSON.stringify(result);
    expect(summary.split("copper varnish")).toHaveLength(2);
    expect(summary).toContain("Keep the index alphabetical.");
    vi.stubEnv("PHREN_CLANKER", "on");
    expect((await lean.call("search_knowledge", search)).body.message).toContain("fid:a1b2c3d4");
  });
});
