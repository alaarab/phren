import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { makeTempDir, grantAdmin } from "../test-helpers.js";
import { register } from "../tools/skills.js";
import { register as registerConfig } from "../tools/config.js";
import { register as registerFinding } from "../tools/finding.js";
import { register as registerHooks } from "../tools/hooks.js";
import { register as registerSession } from "../tools/session.js";
import { handleSkillsNamespace } from "../cli/namespaces-skills.js";
import { createToolGate } from "../mcp/profile.js";
import { getIndexPolicy } from "../governance/policy.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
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

describe("mcp-skills", () => {
  let tmp: { path: string; cleanup: () => void };
  let server: ReturnType<typeof makeMockServer>;
  let ctx: McpContext;

  beforeEach(() => {
    tmp = makeTempDir("mcp-skills-");
    grantAdmin(tmp.path);
    server = makeMockServer();
    fs.mkdirSync(path.join(tmp.path, "profiles"), { recursive: true });
    fs.writeFileSync(path.join(tmp.path, "profiles", "work.yaml"), "name: work\nprojects:\n  - demo\n");
    fs.mkdirSync(path.join(tmp.path, "demo", "skills"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp.path, "demo", "skills", "helper.md"),
      "---\nname: helper\ndescription: test helper\n---\nbody\n"
    );

    ctx = {
      phrenPath: tmp.path,
      profile: "work",
      db: () => { throw new Error("unused"); },
      rebuildIndex: async () => {},
      updateFileInIndex: () => {},
      withWriteQueue: async <T>(fn: () => Promise<T>) => fn(),
    };
    register(server as any, ctx);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    tmp.cleanup();
  });

  it("lists enabled state for skills", async () => {
    const res = parseResult(await server.call("list_skills", { project: "demo" }));
    expect(res.ok).toBe(true);
    expect(res.data.skills[0].name).toBe("helper");
    expect(res.data.skills[0].enabled).toBe(true);
  });

  it("disables and re-enables a skill without deleting it", async () => {
    let res = parseResult(await server.call("toggle_skill", { project: "demo", name: "helper", enabled: false }));
    expect(res.ok).toBe(true);
    expect(fs.existsSync(path.join(tmp.path, "demo", "skills", "helper.md"))).toBe(true);

    res = parseResult(await server.call("list_skills", { project: "demo" }));
    expect(res.data.skills[0].enabled).toBe(false);

    res = parseResult(await server.call("toggle_skill", { project: "demo", name: "helper", enabled: true }));
    expect(res.ok).toBe(true);

    res = parseResult(await server.call("list_skills", { project: "demo" }));
    expect(res.data.skills[0].enabled).toBe(true);
  });

  it("includes inherited global skills in project resolution", async () => {
    fs.mkdirSync(path.join(tmp.path, "global", "skills"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp.path, "global", "skills", "humanize.md"),
      "---\nname: humanize\ndescription: global helper\n---\nbody\n"
    );

    const res = parseResult(await server.call("list_skills", { project: "demo" }));
    expect(res.ok).toBe(true);
    expect(res.data.skills.some((skill: { name: string; source: string }) => skill.name === "humanize" && skill.source === "global")).toBe(true);
  });

  it("stages skill changes and activates only the proposal the owner approves", async () => {
    const live = path.join(tmp.path, "demo", "skills", "helper.md");
    const prior = fs.readFileSync(live, "utf8");
    const content = prior.replace("\nbody", "\nreviewed update");
    const args = { name: "helper", scope: "demo", content };
    expect(parseResult(await server.call("write_skill", args))).toMatchObject({
      ok: true, pending: true, message: expect.stringContaining("phren skills approve helper --project demo"),
    });
    expect(parseResult(await server.call("write_skill", { ...args, content: content + "different" })).ok).toBe(false);
    expect(fs.readFileSync(live, "utf8")).toBe(prior);

    vi.stubEnv("PHREN_PATH", tmp.path);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    handleSkillsNamespace(["pending"], "work");
    const pending = path.join(tmp.path, ".runtime", "skill-proposals", "demo", "helper.md");
    expect(log).toHaveBeenCalledWith(expect.stringContaining(pending));
    expect(fs.readFileSync(pending, "utf8")).toBe(content);

    const newSkill = { name: "new-helper", scope: "demo", content: content.replace("name: helper", "name: new-helper") };
    expect(parseResult(await server.call("write_skill", newSkill)).pending).toBe(true);
    expect(parseResult(await server.call("toggle_skill", { project: "demo", name: newSkill.name, enabled: true })).ok).toBe(false);
    handleSkillsNamespace(["reject", newSkill.name, "--project", "demo"], "work");

    handleSkillsNamespace(["approve", "helper", "--project", "demo"], "work");
    expect(fs.readFileSync(live, "utf8")).toBe(content);
    expect(fs.existsSync(pending)).toBe(false);
    expect(fs.existsSync(path.join(tmp.path, "demo", "skills", "new-helper.md"))).toBe(false);
    handleSkillsNamespace(["pending"], "work");
    expect(log).toHaveBeenLastCalledWith("No pending skills.");
  });

  it("keeps custom hook creation off MCP and rejects unsafe index globs and session IDs", async () => {
    const mcp = new McpServer({ name: "security-test", version: "1" });
    const gate = createToolGate({
      profile: "full",
      register: (name, config, handler) => mcp.registerTool(name, config as never, handler as never),
    });
    for (const registerTools of [registerHooks, registerConfig, registerSession, registerFinding]) {
      registerTools(gate as unknown as McpServer, ctx);
    }
    gate.finish();

    const client = new Client({ name: "test-client", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcp.connect(serverTransport);
    try {
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["list_hooks", "remove_custom_hook"]));
      expect(tools.map(tool => tool.name)).not.toContain("add_custom_hook");
      const hook = await client.callTool({ name: "phren_admin", arguments: { action: "add_custom_hook" } });
      expect(JSON.parse((hook.content as { text: string }[])[0].text).error).toMatch(/^Unknown phren_admin action "add_custom_hook"\./);

      const previousPolicy = getIndexPolicy(tmp.path);
      for (const key of ["includeGlobs", "excludeGlobs"]) {
        for (const pattern of ["/notes/*.md", "C:/notes/*.md", "notes/../*.md", "bad\0*.md", "bad\n*.md", "a".repeat(1025)]) {
          const result = await client.callTool({
            name: "set_config",
            arguments: { domain: "index", settings: { [key]: ["notes/**/*.md", pattern] } },
          });
          expect(JSON.stringify(result.content)).toContain(`Invalid ${key}`);
        }
      }
      expect(getIndexPolicy(tmp.path)).toEqual(previousPolicy);

      for (const name of ["session_end", "session_context", "session_history", "add_finding"]) {
        for (const sessionId of ["../outside", "ordinary-name"]) {
          const result = await client.callTool({
            name,
            arguments: { sessionId, ...(name === "add_finding" ? { project: "demo", finding: ["A finding"] } : {}) },
          });
          expect(result.isError).toBe(true);
          expect(JSON.stringify(result.content)).toContain("sessionId");
        }
      }
    } finally {
      await client.close();
      await mcp.close();
    }
  });

  it("write_skill rejects a skill name containing path traversal sequences", async () => {
    const res = parseResult(await server.call("write_skill", {
      name: "../../../etc/passwd",
      scope: "demo",
      content: "---\nname: evil\ndescription: path traversal attempt\n---\nevil\n",
    }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Invalid skill name");
  });

  it("write_skill rejects an invalid scope containing path traversal", async () => {
    const res = parseResult(await server.call("write_skill", {
      name: "myskill",
      scope: "../escape",
      content: "---\nname: myskill\ndescription: test\n---\nbody\n",
    }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Invalid scope");
  });

  it("read_skill ignores symlinked skill files that point outside the phren store", async () => {
    const outsideDir = makeTempDir("mcp-skills-outside-");
    try {
      const outsideFile = path.join(outsideDir.path, "secret.md");
      fs.writeFileSync(outsideFile, "---\nname: secret\n---\nsecret\n");
      fs.symlinkSync(outsideFile, path.join(tmp.path, "demo", "skills", "secret.md"), process.platform === "win32" ? "file" : undefined);

      const res = parseResult(await server.call("read_skill", { project: "demo", name: "secret" }));
      expect(res.ok).toBe(false);
      expect(res.error).toContain("not found");
    } finally {
      outsideDir.cleanup();
    }
  });

  it("write_skill rejects symlinked skill paths that point outside the phren store", async () => {
    const outsideDir = makeTempDir("mcp-skills-write-escape-");
    try {
      const outsideFile = path.join(outsideDir.path, "linked.md");
      fs.writeFileSync(outsideFile, "outside\n");
      fs.symlinkSync(outsideFile, path.join(tmp.path, "demo", "skills", "linked.md"), process.platform === "win32" ? "file" : undefined);

      const res = parseResult(await server.call("write_skill", {
        name: "linked",
        scope: "demo",
        content: "---\nname: linked\ndescription: blocked\n---\nbody\n",
      }));
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/escapes phren store|symlinked skill path/i);
      expect(fs.readFileSync(outsideFile, "utf8")).toBe("outside\n");
    } finally {
      outsideDir.cleanup();
    }
  });
});
