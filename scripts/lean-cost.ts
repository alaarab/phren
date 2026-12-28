/**
 * Offline Phren text budget. Run with `pnpm exec tsx scripts/lean-cost.ts`.
 * Measures the actual stdio MCP surface and memory hook stdout from source,
 * independently of any provider's private templates or cache thresholds.
 * For exact token counts, install gpt-tokenizer@3.4.0 in .scratch and pass
 * --encoder ../.scratch/node_modules/gpt-tokenizer/esm/encoding/o200k_base.js
 * --clanker uses the compact rows enabled on fresh installs.
 * --check validates search, recall and abstention for lean and small.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BUILTIN_MODULES } from "../packages/cli/src/modules/registry.js";
import { approximateTokens } from "../packages/cli/src/shared/retrieval.js";

const entry = fileURLToPath(new URL("../packages/cli/src/index.ts", import.meta.url));
const requireCli = createRequire(entry);
const { Client } = requireCli("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = requireCli("@modelcontextprotocol/sdk/client/stdio.js");
const args = ["--import", import.meta.resolve("tsx"), entry];
const { values } = parseArgs({ options: {
  encoder: { type: "string" }, profile: { type: "string" }, harness: { type: "string" },
  check: { type: "boolean" }, clanker: { type: "boolean", default: false },
} });
if (values.profile && !["core", "lean", "small"].includes(values.profile)) throw new Error("Expected --profile core|lean|small");
const harnesses = ["claude", "codex", "opencode"];
if (values.harness && !harnesses.includes(values.harness)) throw new Error("Unknown harness");

type Encode = (s: string) => number[];
const encode: Encode | undefined = values.encoder ? (await import(values.encoder)).encode : undefined;
if (values.encoder && !encode) throw new Error("Encoder must export encode(text)");
const tokens = (s: string) => encode ? encode(s).length : approximateTokens(s);
function commonPrefix(a: string, b: string): number {
  const left = encode ? encode(a) : a;
  const right = encode ? encode(b) : b;
  let i = 0;
  while (i < left.length && i < right.length && left[i] === right[i]) i++;
  return encode ? i : approximateTokens(a.slice(0, i));
}

const prompts = [
  "How long do brine queue leases last without a heartbeat?",
  "Which slot do foam priority lanes reserve for delayed work?",
  "Explain the phases of the moon.",
];
const scratch = fileURLToPath(new URL("../.scratch/", import.meta.url));

interface Tool { name: string; description?: string; inputSchema: unknown; _meta?: Record<string, unknown> }
async function measure(harness: string, home: string) {
  const store = join(home, "store");
  const checkout = join(home, "tidalnook");
  const cwd = join(home, "work");
  const day = new Date().toISOString().slice(0, 10);
  const write = (file: string, text: string) => writeFileSync(join(store, file), text + "\n");
  for (const dir of ["profiles", ".runtime", ".config", "tidalnook"]) mkdirSync(join(store, dir), { recursive: true });
  // A synthetic linked checkout stops worktree attribution at the fixture,
  // even when this script itself is under a linked checkout.
  const gitdir = join(checkout, ".git", "worktrees", "work");
  mkdirSync(gitdir, { recursive: true });
  mkdirSync(cwd);
  writeFileSync(join(cwd, ".git"), "gitdir: " + gitdir + "\n");
  write("phren.root.yaml", "version: 1\ninstallMode: shared\nsyncMode: workspace-git");
  write("profiles/bench.yaml", "name: bench\nprojects: [tidalnook]");
  write(".config/modules.yaml", "version: 1\nenabled: { memory: true }");
  write(".runtime/install-preferences.json", JSON.stringify({ managementPreset: "manual", clanker: values.clanker }));
  write("tidalnook/phren.project.yaml", "sourcePath: " + JSON.stringify(checkout));
  write("tidalnook/FINDINGS.md", [
    "# Tidalnook findings", "", "## " + day, "",
    "- Brine queue leases expire after 47 seconds without a heartbeat. <!-- fid:00050001 -->",
    "- Foam priority lanes reserve every fifth slot for delayed work. <!-- fid:00050002 -->",
  ].join("\n"));

  const env = {
    HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home, PATH: process.env.PATH,
    PHREN_PATH: store, PHREN_PROFILE: "bench", PHREN_HARNESS: harness, PHREN_HOOK_TOOL: harness,
    PHREN_MODEL_SIZE: values.profile === "small" ? "small" : "standard", PHREN_BRIDGE_HOME: join(home, "bridge"),
    ...(values.profile ? { PHREN_MCP_PROFILE: values.profile } : {}),
    PHREN_OLLAMA_URL: "off", PHREN_EMBEDDING_API_URL: "off", PHREN_PULL_INTERVAL_SECONDS: "0",
    PHREN_FEATURE_DAILY_MAINTENANCE: "off", PHREN_FEATURE_AUTO_EXTRACT: "off", PHREN_OPENCODE_SERVICE: "off",
    GIT_CEILING_DIRECTORIES: home, GOMAXPROCS: "1", RAYON_NUM_THREADS: "1",
  };
  // Keep equal handles equal and distinct handles distinct. The daily heading
  // changes the document digest even with identical findings.
  const digests = new Map<string, string>();
  function digest(key: string) {
    if (!digests.has(key)) digests.set(key, "43a789bc1d" + digests.size.toString(16).padStart(2, "0"));
    return digests.get(key)!;
  }
  const normalize = (s: string) => s.replaceAll(home, "/fixture").replaceAll(day, "2026-01-01")
    .replace(/\d+ms\b/g, "1ms").replace(/(?<=FINDINGS\.md:)[a-f0-9]{12}/g, digest);
  const hooks = BUILTIN_MODULES.find(m => m.name === "memory")!.agentHooks;
  function hook(event: string, prompt?: string): string {
    const spec = hooks.find(h => h.agents.includes(harness) && h.events.includes(event));
    if (!spec) return "";
    const input = JSON.stringify({ cwd, session_id: "bench", prompt });
    const out = execFileSync(process.execPath, [...args, spec.handler.split(" ")[1]], { cwd, env, input, encoding: "utf8" });
    if (out.includes("<phren-error>")) throw new Error("Memory hook failed");
    return normalize(out);
  }

  const name = harness === "claude" ? "claude-code" : harness === "codex" ? "codex-mcp-client" : harness;
  const client = new Client({ name, version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [...args, store], cwd, env, stderr: "ignore" }));
    const list = async (): Promise<Tool[]> => (await client.listTools()).tools;
    const tools = await list();
    const start = hook("SessionStart");
    if (start.includes("not tracked")) throw new Error("Fixture checkout was not recognized");
    const sum = (field: (tool: Tool) => string) => tools.reduce((n, tool) => n + tokens(field(tool)), 0);
    const names = sum(t => t.name);
    const descriptions = sum(t => t.description ?? "");
    const schemas = sum(t => JSON.stringify(t.inputSchema));
    const definitions = (tools: Tool[]) => JSON.stringify(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
    const defs = definitions(tools);
    const alwaysLoad = tools.filter(t => t._meta?.["anthropic/alwaysLoad"] === true).length;
    // Tokenize each message independently. The host's role delimiters and
    // user/assistant text are excluded, so adjacent payloads must not merge.
    let history = tokens(start);
    let previous = "";
    let priorTokens = 0;
    const requests: { input: number; reused: number; fresh: number; invalidated: number }[] = [];
    async function request(addition: string) {
      const next = definitions(await list());
      if (values.check && next !== defs) throw new Error("Tool definitions changed during the run");
      // A change to the catalog, at the very front, also loses later history.
      const reused = previous === next ? priorTokens : commonPrefix(previous, next);
      history += tokens(addition);
      const input = tokens(next) + history;
      requests.push({ input, reused, fresh: input - reused, invalidated: priorTokens - reused });
      priorTokens = input;
      previous = next;
    }

    const first = hook("UserPromptSubmit", prompts[0]);
    await request(first);
    const result = await client.callTool({ name: "search_knowledge", arguments: { query: "brine queue leases" } });
    const answer = normalize(result.content.map((c: { text: string }) => c.text).join("\n"));
    if (result.isError || !answer.includes("47 seconds")) throw new Error("Search missed the fixture");
    await request(answer);
    const second = hook("UserPromptSubmit", prompts[1]);
    await request(second);
    const miss = hook("UserPromptSubmit", prompts[2]);
    await request(miss);
    const answerCopies = answer.split("47 seconds").length - 1;
    if (values.check) {
      if (answerCopies !== 1) throw new Error("Search repeated its answer");
      if (miss) throw new Error("Unrelated prompt received context");
      if (values.profile === "small") {
        if (first || second || start) throw new Error("Small injected unsolicited context");
      } else if (harness !== "opencode" && (!first.includes("47 seconds") || !second.includes("fifth slot"))) {
        throw new Error("Prompt recall missed a fixture answer");
      }
    }
    // Alternative host layout: replace the current prompt's context in place.
    const shared = commonPrefix(first, second);
    const retained = tokens(defs) + tokens(start) + shared;
    return {
      harness, profile: values.profile ?? "default", model: env.PHREN_MODEL_SIZE,
      clanker: values.clanker, encoder: values.encoder ?? "estimate",
      tools: tools.map(t => t.name), alwaysLoad, names, descriptions, schemas, definitions: tokens(defs),
      ...(harness === "claude" ? {
        optionalManagedInstructions: tokens(readFileSync(new URL("../packages/cli/starter/global/AGENTS.md", import.meta.url), "utf8")),
      } : {}),
      sessionStart: tokens(start), prompts: [first, second, miss].map(tokens), answer: tokens(answer), answerCopies,
      requests, total: requests.reduce((n, r) => n + r.input, 0),
      fresh: requests.reduce((n, r) => n + r.fresh, 0),
      replacedHook: { retained, invalidated: tokens(first) - shared, fresh: tokens(second) - shared },
    };
  } finally { await client.close(); }
}

mkdirSync(scratch, { recursive: true });
for (const harness of values.harness ? [values.harness] : harnesses) {
  const home = mkdtempSync(join(scratch, "lean-"));
  try { console.log(JSON.stringify(await measure(harness, home))); }
  finally { rmSync(home, { recursive: true, force: true }); }
}
