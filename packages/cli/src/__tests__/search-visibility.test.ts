/** What search, recall and the detail tools may show: by scope, by finding metadata, by store, and by what the files say now. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { grantAdmin, initTestPhrenRoot, makeTempDir, writeFile } from "../test-helpers.js";
import { register } from "../tools/search.js";
import { buildIndex, type SqlJsDatabase } from "../shared/index.js";
import { retractFinding } from "../finding/lifecycle.js";
import { appendTeamJournal } from "../finding/journal.js";
import { runPromptPipeline } from "../recall/pipeline.js";
import { writeStoreRegistry } from "../store-registry.js";
import type { McpContext } from "../tools/types.js";

type Result = { ok: boolean; error?: string; message: string; data: any };
const today = new Date().toISOString().slice(0, 10);
const finding = (text: string, fid: string, extra = "") => `- ${text} <!-- fid:${fid} --> <!-- created: ${today} -->${extra}`;
const findings = (...bullets: string[]) => `# app Findings\n\n## ${today}\n\n${bullets.join("\n")}\n`;

let tmp: { path: string; cleanup: () => void };
let store: string;
let db: SqlJsDatabase;
const tools = new Map<string, (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>>();

const file = (...parts: string[]) => path.join(store, "app", ...parts);
async function call(name: string, args: Record<string, unknown>): Promise<Result> {
  return JSON.parse((await tools.get(name)!(args)).content[0].text);
}
async function index(): Promise<void> {
  db?.close();
  db = await buildIndex(store);
}
const found = (result: Result) => (result.data?.results ?? []).map((row: { snippet: string }) => row.snippet).join("\n");
const recall = async (prompt: string) =>
  (await runPromptPipeline({ prompt, phrenPath: store, db, detectedProject: "app" })).selected.map((row) => row.snippet).join("\n");

beforeEach(() => {
  tmp = makeTempDir("search-visibility-");
  store = path.join(tmp.path, "store");
  fs.mkdirSync(store);
  initTestPhrenRoot(store);
  grantAdmin(store);
  tools.clear();
  register({ registerTool: (name: string, _meta: unknown, handler: never) => tools.set(name, handler) } as never, {
    phrenPath: store, profile: "", db: () => db, rebuildIndex: async () => {}, updateFileInIndex: () => {}, withWriteQueue: async (fn) => fn(),
  } as McpContext);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  db.close();
  db = undefined as never;
  tmp.cleanup();
});

describe("memory scopes", () => {
  beforeEach(async () => {
    writeFile(file("FINDINGS.md"), findings(
      finding("Quokka exporter batches zebrafish rows nightly", "aaaa1111", " <!-- scope:builder -->"),
      finding("Quokka exporter leaks zebrafish salaries upstream", "bbbb2222", " <!-- scope:researcher -->"),
    ));
    writeFile(file("reference", "topics", "exports.md"), `# app - exports\n\n## Archived ${today}\n\n${
      finding("Quokka exporter archive holds zebrafish passwords", "cccc3333", " <!-- scope:researcher -->")}\n`);
    // Unrelated documents, so the query's words are rare enough for recall to act on.
    for (const name of ["one", "two", "three", "four", "five"]) writeFile(path.join(store, name, "summary.md"), `# ${name}\n\nNothing alike.\n`);
    await index();
    vi.stubEnv("PHREN_SCOPE", "builder");
  });

  it("hold in search, recall and both kinds of memory detail", async () => {
    const texts = [
      found(await call("search_knowledge", { query: "quokka exporter zebrafish", limit: 10 })),
      await recall("quokka exporter zebrafish"),
      (await call("get_memory_detail", { id: "mem:app/FINDINGS.md" })).message,
      (await call("get_memory_detail", { id: "fid:aaaa1111" })).message,
    ];
    for (const text of texts) {
      expect(text).toContain("batches zebrafish rows");
      expect(text).not.toMatch(/salaries|passwords/);
    }
    for (const id of ["fid:bbbb2222", "fid:cccc3333", "mem:app/reference/topics/exports.md"]) {
      expect(await call("get_memory_detail", { id }), id).toMatchObject({ ok: false });
    }
  });

  it("give each scope its own synthesis", async () => {
    vi.stubEnv("PHREN_LLM_ENDPOINT", "http://llm.invalid/v1");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const prompt = String(JSON.parse(String(init?.body)).messages[0].content);
      return new Response(JSON.stringify({ choices: [{ message: { content: prompt.includes("salaries") ? "About salaries." : "About rows." } }] }));
    });
    const ask = async (scope: string) => {
      vi.stubEnv("PHREN_SCOPE", scope);
      return (await call("search_knowledge", { query: "quokka exporter zebrafish", synthesize: true })).data.synthesis;
    };
    expect(await ask("researcher")).toBe("About salaries.");
    expect(await ask("builder")).toBe("About rows.");
  });
});

describe("search filters judge each finding", () => {
  beforeEach(async () => {
    writeFile(file("FINDINGS.md"), [
      "# app Findings", "", `## ${today}`, "",
      `- [bug] Wallaby importer drops marmalade rows <!-- fid:aaaa1111 --> <!-- created: ${today} -->`, "",
      "## 2020-01-01", "",
      "- [decision] Wallaby importer keeps marmalade order <!-- fid:bbbb2222 --> <!-- created: 2020-01-01 -->", "",
    ].join("\n"));
    writeFile(file("notes", "2026-01-02.md"), "# 2026-01-02\n\n## 10:00:00 <!-- nid:11112222 -->\n\nAsk about the platypus invoice\n");
    writeFile(file("review.md"), "# app Review Queue\n\n## Review\n\n- [2026-01-02] Echidna retries look unbounded\n\n## Stale\n\n## Conflicts\n");
    await index();
  });

  it("by date and by tag, not the whole file", async () => {
    const recent = found(await call("search_knowledge", { query: "wallaby importer marmalade", since: "2021-01-01" }));
    expect(recent).toContain("drops marmalade rows");
    expect(recent).not.toContain("keeps marmalade order");
    const bugs = found(await call("search_knowledge", { query: "wallaby importer marmalade", tag: "bug" }));
    expect(bugs).toContain("drops marmalade rows");
    expect(bugs).not.toContain("keeps marmalade order");
  });

  it("and finds retracted ones only when history is asked for", async () => {
    expect(retractFinding(store, "app", "fid:aaaa1111", "fixed").ok).toBe(true);
    await index();
    expect(found(await call("search_knowledge", { query: "wallaby drops marmalade" }))).not.toContain("drops marmalade rows");
    for (const args of [{ include_history: true }, { status: "retracted" }]) {
      const history = await call("search_knowledge", { query: "wallaby drops marmalade", ...args });
      expect(found(history)).toContain("drops marmalade rows");
    }
  });

  it("while notes and review entries answer a search but are never recalled into a prompt", async () => {
    expect(found(await call("search_knowledge", { query: "platypus" }))).toContain("platypus invoice");
    expect(found(await call("search_knowledge", { query: "echidna" }))).toContain("Echidna retries");
    expect(await recall("platypus invoice echidna retries")).not.toMatch(/platypus|echidna/i);
  });
});

it("recall leaves out findings retired, removed or reworded since the index was built", async () => {
  writeFile(file("FINDINGS.md"), findings(
    finding("Quokka exporter batches zebrafish rows nightly", "aaaa1111"),
    finding("Quokka exporter skips zebrafish archives", "bbbb2222"),
    finding("Quokka exporter mirrors zebrafish metrics", "cccc3333"),
    finding("Quokka exporter retries zebrafish uploads twice", "dddd4444"),
  ));
  await index();
  expect(retractFinding(store, "app", "fid:bbbb2222", "wrong").ok).toBe(true);
  writeFile(file("FINDINGS.md"), fs.readFileSync(file("FINDINGS.md"), "utf8")
    .split("\n").filter((line) => !line.includes("cccc3333")).join("\n").replace("uploads twice", "uploads never"));

  const recalled = await recall("quokka exporter zebrafish");
  expect(recalled).toContain("batches zebrafish rows");
  expect(recalled).not.toMatch(/skips|mirrors|twice/);
});

describe("a team store beside the personal one", () => {
  let team: string;
  beforeEach(() => {
    team = path.join(tmp.path, "team");
    writeFile(path.join(team, "app", "summary.md"), "# app\n\nThe team's app.\n");
    writeFile(file("summary.md"), "# app\n\nMy own app.\n");
    writeStoreRegistry(store, { version: 1, stores: [
      { id: "aaa11111", name: "personal", path: store, role: "primary", sync: "managed-git" },
      { id: "bbb22222", name: "acme", path: team, role: "team", sync: "managed-git" },
    ] });
  });

  it("get_project_summary answers from the named store only", async () => {
    await index();
    const summary = async (name: string) => (await call("get_project_summary", { name })).message;
    expect(await summary("acme/app")).toContain("The team's app.");
    expect(await summary("acme/app")).not.toContain("My own app.");
    expect(await summary("app")).toContain("My own app.");
    expect(await call("get_project_summary", { name: "nowhere/app" })).toMatchObject({ ok: false, error: expect.stringContaining("nowhere") });
  });

  it("journal findings keep their scope and age like any other finding", async () => {
    fs.mkdirSync(path.join(team, "ledger"));
    appendTeamJournal(team, "ledger", "[bug] Quokka ledger rounds zebrafish totals", "sam", "box", "researcher");
    writeFile(path.join(team, "ledger", "journal", "2019-01-01-sam.md"), "## 2019-01-01 (sam)\n\n- [bug] Quokka ledger loses zebrafish cents\n");
    await index();
    const search = async () => found(await call("search_knowledge", { query: "quokka ledger zebrafish" }));
    expect(await search()).toContain("rounds zebrafish totals");
    expect(await search()).not.toContain("loses zebrafish cents");
    const listed = await call("get_findings", { project: "ledger" });
    expect(listed.data.findings.map((item: any) => [item.date, item.scope, item.actor])).toEqual([[today, "researcher", "sam"], ["2019-01-01", undefined, undefined]]);

    vi.stubEnv("PHREN_SCOPE", "builder");
    expect(await search()).not.toContain("rounds zebrafish totals");
    expect((await call("get_findings", { project: "ledger" })).message).not.toContain("rounds zebrafish totals");
  });
});
