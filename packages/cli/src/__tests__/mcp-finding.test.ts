import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { makeTempDir, grantAdmin, } from "../test-helpers.js";
import { addFindingsToFile } from "../shared/content.js";
import { removeFinding, } from "../data/access.js";
import { spawnSync } from "node:child_process";
import { addStoreToRegistry } from "../store-registry.js";
import { register } from "../tools/finding.js";
import type { McpContext } from "../tools/types.js";

const PROJECT = "myapp";

let tmp: { path: string; cleanup: () => void };

function seedProject(phrenPath: string, project = PROJECT) {
  const dir = path.join(phrenPath, project);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "summary.md"), `# ${project}\n`);
}

function findingsPath(project = PROJECT) {
  return path.join(tmp.path, project, "FINDINGS.md");
}

const SAMPLE_FINDINGS = `# myapp Findings

## 2026-03-01

- The auth middleware runs before rate limiting, order matters
- SQLite WAL mode is required for concurrent readers

## 2026-02-15

- vitest needs pool: "forks" when testing native addons
`;

type ToolHandler = (args: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[] }>;

function makeMockServer() {
  const tools = new Map<string, ToolHandler>();
  return {
    registerTool(name: string, meta: { inputSchema: { parse(args: unknown): Record<string, unknown> } }, handler: ToolHandler) {
      tools.set(name, (args) => handler(meta.inputSchema.parse(args)));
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

beforeEach(() => {
  tmp = makeTempDir("mcp-finding-test-");
  grantAdmin(tmp.path);
  seedProject(tmp.path);
});

afterEach(() => {
  delete process.env.PHREN_ACTOR;
  tmp.cleanup();
});

describe("add_finding MCP tool", () => {
  it.each(["main", "legacy", "ambiguous", "team"])("routes a bare finding between copies: %s", async choice => {
    const team = path.join(tmp.path, ".team");
    seedProject(team);
    grantAdmin(team);
    const checkout = path.join(tmp.path, ".checkout");
    fs.mkdirSync(checkout);
    for (const root of [tmp.path, team]) {
      const sourcePath = choice === "legacy" && root === team ? checkout + "-other" : checkout;
      fs.writeFileSync(path.join(root, PROJECT, "phren.project.yaml"), JSON.stringify({ sourcePath }));
    }
    addStoreToRegistry(tmp.path, { name: "shared", id: "1234abcd", path: team, role: "team", sync: "managed-git", projects: [PROJECT] });
    const cli = path.resolve("packages/cli/dist/index.js");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(checkout);
    vi.stubEnv("PHREN_LAUNCH_PROJECT", choice === "main" ? "personal/myapp" : choice === "team" ? "shared/myapp" : "");
    try {
      const server = makeMockServer();
      register(server as never, { phrenPath: tmp.path, profile: "", db: () => { throw new Error("unused"); },
        rebuildIndex: async () => {}, updateFileInIndex: () => {}, withWriteQueue: async fn => fn() });
      const finding = "Warehouse delivery scheduling requires a fresh inventory reservation.";
      const result = parseResult(await server.call("add_finding", { project: PROJECT, finding }));
      const journal = path.join(team, PROJECT, "journal");
      if (choice === "ambiguous") {
        const line = spawnSync(process.execPath, [cli, "add-finding", PROJECT, finding], {
          cwd: checkout, env: { ...process.env, HOME: tmp.path, PHREN_PATH: tmp.path }, encoding: "utf8", timeout: 15_000,
        });
        expect.soft(line.status).toBe(1);
        expect.soft(line.stderr).toMatch(/personal\/myapp.*shared\/myapp/);
        expect.soft(result.error).toMatch(/personal\/myapp.*shared\/myapp/);
        expect(fs.existsSync(findingsPath()) || fs.existsSync(journal)).toBe(false);
      } else {
        expect(result.ok, result.error).toBe(true);
        expect(fs.existsSync(journal)).toBe(choice === "team");
        expect(fs.existsSync(findingsPath())).toBe(choice !== "team");
      }
    } finally { cwd.mockRestore(); vi.unstubAllEnvs(); }
  }, 25_000);

  it.each([true, false])("checks an inherited pin for launched MCP findings (in project: %s)", async inProject => {
    const team = path.join(tmp.path, ".team");
    seedProject(team);
    const checkout = path.join(tmp.path, ".checkout");
    const other = checkout + "-other";
    for (const dir of [checkout, other]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(team, PROJECT, "phren.project.yaml"), JSON.stringify({ sourcePath: checkout }));
    fs.writeFileSync(path.join(tmp.path, PROJECT, "phren.project.yaml"), JSON.stringify({ sourcePath: other }));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(inProject ? checkout : other);
    grantAdmin(team);
    addStoreToRegistry(tmp.path, { name: "shared", id: "1234abcd", path: team, role: "team", sync: "managed-git" });
    vi.stubEnv("PHREN_LAUNCH_PROJECT", "shared/myapp");
    try {
      const server = makeMockServer();
      register(server as never, { phrenPath: tmp.path, profile: "", db: () => { throw new Error("unused"); },
        rebuildIndex: async () => {}, updateFileInIndex: () => {}, withWriteQueue: async fn => fn() });
      const finding = "Checkout retries require a fresh warehouse reservation before packaging.";
      const journal = path.join(team, PROJECT, "journal");
      if (!inProject) {
        // The ordinary schema requires a project. An inherited pin cannot supply it.
        await expect(async () => server.call("add_finding", { finding })).rejects.toThrow();
        expect(fs.existsSync(journal)).toBe(false);
        return;
      }
      expect(parseResult(await server.call("add_finding", { finding })).ok).toBe(true);
      expect(fs.readdirSync(journal).some(file => fs.readFileSync(path.join(journal, file), "utf8").includes(finding))).toBe(true);
      expect(fs.existsSync(findingsPath())).toBe(false);
    } finally { cwd.mockRestore(); vi.unstubAllEnvs(); }
  });

  it("accepts a slash-joined device list through the registered tool", async () => {
    const server = makeMockServer();
    const ctx: McpContext = { phrenPath: tmp.path, profile: "", db: () => { throw new Error("unused"); },
      rebuildIndex: async () => {}, updateFileInIndex: () => {}, withWriteQueue: async fn => fn() };
    register(server as any, ctx);
    const finding = "Keep derail/strata/cleave/cleaver/oracle/overtone/tapeworm aligned with the device registry.";
    const result = parseResult(await server.call("add_finding", { project: PROJECT, finding }));
    expect(result.ok).toBe(true);
    expect(fs.readFileSync(findingsPath(), "utf8")).toContain(finding);
  });

  it("keeps the type, citation and supersession of one finding, sent as a text or a list of one", async () => {
    const server = makeMockServer();
    const ctx: McpContext = { phrenPath: tmp.path, profile: "", db: () => { throw new Error("unused"); },
      rebuildIndex: async () => {}, updateFileInIndex: () => {}, withWriteQueue: async fn => fn() };
    register(server as any, ctx);
    fs.writeFileSync(findingsPath(), SAMPLE_FINDINGS);
    const added = parseResult(await server.call("add_finding", { project: PROJECT, finding: "Sessions live in Postgres", findingType: "decision",
      citation: { file: "src/session.ts", line: 7, supersedes: "SQLite WAL mode is required for concurrent readers" } }));
    expect(added.ok).toBe(true);
    await server.call("add_finding", { project: PROJECT, finding: ["Uploads go straight to the bucket"], findingType: "pattern", citation: { file: "src/upload.ts" } });
    await server.call("add_finding", { project: PROJECT, finding: ["Ship weekly on Tuesdays", "[bug] The queue stalls at midnight"], findingType: "decision" });

    const content = fs.readFileSync(findingsPath(), "utf8");
    expect(content).toMatch(/^- \[decision\] Sessions live in Postgres .*\n {2}<!-- phren:cite .*"file":"src\/session.ts","line":7/m);
    expect(content).toMatch(/^- SQLite WAL mode .*phren:status "superseded"/m);
    expect(content).toMatch(/^- \[pattern\] Uploads go straight .*\n {2}<!-- phren:cite .*"file":"src\/upload.ts"/m);
    expect(content).toMatch(/^- \[decision\] Ship weekly on Tuesdays .*<!-- source:/m);
    expect(content).toMatch(/^- \[bug\] The queue stalls/m);
  });

  it("rejects a finding over 5000 chars through the registered tool", async () => {
    const server = makeMockServer();
    const ctx: McpContext = { phrenPath: tmp.path, profile: "", db: () => { throw new Error("unused"); },
      rebuildIndex: async () => {}, updateFileInIndex: () => {}, withWriteQueue: async fn => fn() };
    register(server as any, ctx);
    const result = parseResult(await server.call("add_finding", { project: PROJECT, finding: "x".repeat(5001) }));
    expect(result.ok).toBe(false);
    expect(result.error).toContain("5000 character limit");
    expect(fs.existsSync(findingsPath())).toBe(false);
  });
});

describe("remove_finding MCP tool", () => {
  it("returns error when FINDINGS.md does not exist", () => {
    const msg = removeFinding(tmp.path, PROJECT, "anything");
    expect(msg.ok).toBe(false);
  });
});

describe("edit_finding MCP tool", () => {
  it("edits a finding in place through the registered MCP tool", async () => {
    fs.writeFileSync(findingsPath(), SAMPLE_FINDINGS);
    const server = makeMockServer();
    const ctx: McpContext = {
      phrenPath: tmp.path,
      profile: "",
      db: () => { throw new Error("unused"); },
      rebuildIndex: async () => {},
      updateFileInIndex: () => {},
      withWriteQueue: async <T>(fn: () => Promise<T>) => fn(),
    };
    register(server as any, ctx);

    const res = parseResult(await server.call("edit_finding", {
      project: PROJECT,
      old_text: "WAL mode",
      new_text: "SQLite WAL mode prevents reader blocking",
    }));
    expect(res.ok).toBe(true);

    const content = fs.readFileSync(findingsPath(), "utf8");
    expect(content).toContain("SQLite WAL mode prevents reader blocking");
    expect(content).not.toContain("SQLite WAL mode is required for concurrent readers");
  });
});

describe("add_findings bulk MCP tool", () => {
  it("duplicates are skipped within the same batch", () => {
    const findings = [
      "Use retries for transient failures",
      "Use retries for transient failures",
    ];
    const r = addFindingsToFile(tmp.path, PROJECT, findings);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.added).toHaveLength(1);
    expect(r.data.skipped).toHaveLength(1);
  });

  it("duplicates against existing findings are skipped", () => {
    fs.writeFileSync(findingsPath(), SAMPLE_FINDINGS);
    const findings = [
      "SQLite WAL mode is required for concurrent readers",
      "Brand new insight about caching",
    ];
    const r = addFindingsToFile(tmp.path, PROJECT, findings);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.added).toHaveLength(1);
    expect(r.data.skipped).toHaveLength(1);
    expect(r.data.added[0]).toContain("caching");
  });
});
