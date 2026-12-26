import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initTestPhrenRoot, makeTempDir } from "../test-helpers.js";
import { bulletHash, readRecallSeen } from "../recall/repeat.js";
import { sessionMetricsFile } from "../phren-paths.js";

/** The prompt hook end to end for a project over the old open-task budget:
 * tasks are retired, so it injects memory, files no task, and records no pause. */
const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/index.js");

describe.skipIf(!fs.existsSync(cli))("hook-prompt open-task budget", () => {
  let tmp: { path: string; cleanup: () => void };
  let store: string, workRepo: string;
  const tasks = "# myproject tasks\n\n## Active\n\n## Queue\n\n- [ ] First queued item\n- [ ] Second queued item\n- [ ] Third queued item\n\n## Done\n";

  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(store, file)), { recursive: true });
    fs.writeFileSync(path.join(store, file), text);
  };
  const run = (prompt: string, session: string, clanker: string) => spawnSync(process.execPath, [cli, "hook-prompt"], {
    input: JSON.stringify({ prompt, cwd: workRepo, session_id: session }),
    env: { ...process.env, PHREN_PATH: store, PHREN_PROFILE: "personal", HOME: tmp.path, PHREN_FEATURE_AUTO_EXTRACT: "0", PHREN_CLANKER: clanker },
    encoding: "utf8", timeout: 60_000,
  }).stdout ?? "";
  const lastTrace = () => {
    const lines = fs.readFileSync(path.join(store, ".runtime", "recall-trace.jsonl"), "utf8").split("\n").filter(Boolean);
    return JSON.parse(lines[lines.length - 1]);
  };

  beforeAll(() => {
    tmp = makeTempDir("hook-prompt-budget-");
    store = path.join(tmp.path, ".phren");
    workRepo = path.join(tmp.path, "Projects", "MyProject");
    fs.mkdirSync(path.join(workRepo, ".git"), { recursive: true });
    fs.mkdirSync(store, { recursive: true });
    initTestPhrenRoot(store);
    write("profiles/personal.yaml", "name: personal\nprojects:\n  - global\n  - myproject\n");
    write("global/FINDINGS.md", "# global Findings\n\n- Keep notes short.\n");
    write("myproject/FINDINGS.md", "# myproject Findings\n\n- The render callback reads the frame size the main thread pushed before it using tokens_budget.\n");
    write("myproject/tasks.md", tasks);
    write(".config/workflow-policy.json", JSON.stringify({ schemaVersion: 1, taskMode: "auto" }));
    write(".config/retention-policy.json", JSON.stringify({ schemaVersion: 1, budgets: { openTasks: 2 } }));
  });
  afterAll(() => tmp?.cleanup());

  it("records only printed rows when the opening paragraph pushes a finding past the context budget", () => {
    const root = path.join(tmp.path, "budget-store");
    fs.mkdirSync(root);
    initTestPhrenRoot(root);
    const session = "trimmed";
    const findings = [
      "- The quokka exporter compresses zebrafish manifests nightly.",
      "- Zebrafish manifests need a signed checksum before the quokka exporter accepts them.",
    ];
    for (const [index, project] of ["myproject", "shared"].entries()) {
      fs.mkdirSync(path.join(root, project), { recursive: true });
      fs.writeFileSync(path.join(root, project, "FINDINGS.md"), `# Findings\n\n${findings[index]}\n`);
    }
    fs.writeFileSync(path.join(root, "myproject", "phren.project.yaml"), JSON.stringify({ sourcePath: workRepo }));
    fs.writeFileSync(path.join(root, "myproject", "summary.md"), [
      "# Demo", "<!-- phren:knows:start -->", "## What phren knows", "Sample archive. ".repeat(24), "<!-- phren:knows:end -->",
    ].join("\n"));
    const ask = () => {
      const result = spawnSync(process.execPath, [cli, "hook-prompt"], {
        input: JSON.stringify({ prompt: "quokka exporter zebrafish manifests", cwd: workRepo, session_id: session }),
        env: { ...process.env, HOME: tmp.path, USERPROFILE: tmp.path, PHREN_PATH: root, PHREN_PROFILE: "",
          PHREN_FEDERATION_PATHS: "", PHREN_FEATURE_AUTO_EXTRACT: "0", PHREN_CLANKER: "off",
          PHREN_OLLAMA_URL: "off", PHREN_EMBEDDING_API_URL: "off", PHREN_MIN_QUERY_RELEVANCE: "0",
          PHREN_CONTEXT_TOKEN_BUDGET: "235", PHREN_MAX_INJECT_TOKENS: "2000" },
        encoding: "utf8", timeout: 10_000,
      });
      if (result.error) throw result.error;
      expect(result.status).toBe(0);
      return result.stdout;
    };
    const first = ask();
    expect(first).toContain("What phren knows");
    const printed = findings.filter(line => first.includes(line));
    expect(printed).toHaveLength(1);
    const keys = [...first.matchAll(/fb:(\S+)/g)].map(match => match[1]);
    const trace = JSON.parse(fs.readFileSync(path.join(root, ".runtime", "recall-trace.jsonl"), "utf8").trim());
    expect(trace.injected.map((row: { key: string }) => row.key)).toEqual(keys);
    expect(first).toContain(`tokens≈${trace.tokens}/235`);
    expect(JSON.parse(fs.readFileSync(sessionMetricsFile(root), "utf8"))[session].lastKeys).toEqual(keys);
    expect(readRecallSeen(root, session).seen).toEqual({ [bulletHash(printed[0])]: 1 });
    const second = ask();
    expect(second).toContain(findings.find(line => !printed.includes(line))!);
    expect(second).not.toContain(printed[0]);
  }, 25_000);

  it.each(["off", "on"])("injects memory but files no task, with Clanker %s", (clanker) => {
    const output = run("Fix the render callback so it reads the frame size from the main thread using tokens_budget", `budget-session-${clanker}`, clanker);
    expect(output).toContain("myproject/FINDINGS.md");
    const line = output.split("\n").find(p => p.startsWith("◆ phren · trace:") || p.startsWith("◆ phren · matched="));
    if (clanker === "off") {
      expect(line).toMatch(/^◆ phren · trace: intent=debug; matched=[^;]*tokens_budget; budget=\d+\/2000;tokens≈\d+\/550; stages=[^\n]*$/);
      expect(output).not.toContain("tasks=");
    } else {
      expect(line).toMatch(/^◆ phren · matched=[^;]*tokens_budget$/);
      expect(output).toContain(`</phren-context>\n${line}\n`);
      expect(output).not.toContain("trace:");
      expect(output).not.toContain("budget=");
      expect(output).not.toContain("tasks=paused");
    }
    expect(output).not.toContain("Queued task");
    expect(fs.readFileSync(path.join(store, "myproject", "tasks.md"), "utf8")).toBe(tasks);
    // tasks retired (0.4.0): the prompt hook no longer files tasks or reports a task budget pause.
    expect(lastTrace().taskCapturePaused).toBeUndefined();
    // Clanker mode's printed ids go into the trace, so store health can pair them with get_memory_detail opens.
    const ids = lastTrace().injected.map((row: { id?: string }) => row.id);
    if (clanker === "off") expect(ids.every((id: string | undefined) => id === undefined)).toBe(true);
    else {
      expect(ids.length).toBeGreaterThan(0);
      for (const id of ids) expect(output).toContain(`${id} fb:`);
    }
  }, 30_000);
});

describe.skipIf(!fs.existsSync(cli))("hook-prompt open-task budget for a team-store project", () => {
  let tmp: { path: string; cleanup: () => void };
  let primary: string, team: string, workRepo: string;
  const tasks = "# teamproj tasks\n\n## Active\n\n## Queue\n\n- [ ] First queued item\n- [ ] Second queued item\n- [ ] Third queued item\n\n## Done\n";
  const write = (root: string, file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };

  beforeAll(() => {
    tmp = makeTempDir("hook-prompt-team-budget-");
    primary = path.join(tmp.path, ".phren");
    team = path.join(tmp.path, "team-store");
    workRepo = path.join(tmp.path, "Projects", "teamproj");
    fs.mkdirSync(path.join(workRepo, ".git"), { recursive: true });
    for (const root of [primary, team]) { fs.mkdirSync(root, { recursive: true }); initTestPhrenRoot(root); }
    write(primary, "stores.yaml", JSON.stringify({ version: 1, stores: [{ id: "aaaaaaaa", name: "personal", path: primary, role: "primary", sync: "managed-git" }] }));
    write(primary, ".runtime/attached-stores.yaml", JSON.stringify({ version: 1, stores: [{ id: "bbbbbbbb", name: "team", path: team, role: "team", sync: "managed-git", projects: ["teamproj"] }] }));
    write(primary, "global/FINDINGS.md", "# global Findings\n\n- Keep notes short.\n");
    write(primary, ".config/workflow-policy.json", JSON.stringify({ schemaVersion: 1, taskMode: "auto" }));
    // The primary store keeps the 150 default; the team store, which owns the project, sets 2.
    write(team, ".config/retention-policy.json", JSON.stringify({ schemaVersion: 1, budgets: { openTasks: 2 } }));
    write(team, "teamproj/FINDINGS.md", "# teamproj Findings\n\n- The render callback reads the frame size the main thread pushed before it.\n");
    write(team, "teamproj/tasks.md", tasks);
  });
  afterAll(() => tmp?.cleanup());

  it("injects memory and never files a task, whatever the owning store's budget", () => {
    const output = spawnSync(process.execPath, [cli, "hook-prompt"], {
      input: JSON.stringify({ prompt: "Fix the render callback so it reads the frame size from the main thread", cwd: workRepo, session_id: "team-budget" }),
      env: { ...process.env, PHREN_PATH: primary, PHREN_PROFILE: "", HOME: tmp.path, PHREN_FEATURE_AUTO_EXTRACT: "0", PHREN_CLANKER: "off" },
      encoding: "utf8", timeout: 60_000,
    }).stdout ?? "";
    expect(output).toContain("teamproj/FINDINGS.md");
    expect(output).not.toContain("tasks=paused");
    expect(fs.readFileSync(path.join(team, "teamproj", "tasks.md"), "utf8")).toBe(tasks);
  }, 30_000);
});

