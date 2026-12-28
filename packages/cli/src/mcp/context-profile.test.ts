import { afterEach, beforeEach, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLI_PATH, makeTempDir, writeFile } from "../test-helpers.js";
import { resolveMcpProfile } from "./profile.js";

let tmp: ReturnType<typeof makeTempDir>;
let env: Record<string, string>;
let store: string;
beforeEach(() => {
  tmp = makeTempDir("context-profile-");
  store = join(tmp.path, "store");
  env = {
    HOME: tmp.path, USERPROFILE: tmp.path, PATH: process.env.PATH ?? "",
    PHREN_PATH: store, PHREN_PROFILE: "demo", PHREN_BRIDGE_HOME: join(tmp.path, "bridge"),
    PHREN_EMBEDDING: "off", PHREN_OLLAMA_URL: "off", PHREN_EMBEDDING_API_URL: "off",
    PHREN_FEATURE_AUTO_EXTRACT: "0", PHREN_PULL_INTERVAL_SECONDS: "0", PHREN_FEATURE_DAILY_MAINTENANCE: "off",
  };
  writeFile(join(store, "phren.root.yaml"), "version: 1\ninstallMode: shared\nsyncMode: workspace-git\n");
  writeFile(join(store, ".runtime/install-preferences.json"), '{"managementPreset":"manual"}');
  writeFile(join(store, "profiles/demo.yaml"), "name: demo\nprojects: [harbor]\n");
  writeFile(join(store, "harbor/FINDINGS.md"), "# Findings\n\n- Brine queue leases expire after 47 seconds without a heartbeat.\n");
});
afterEach(() => tmp.cleanup());

it.each(["claude-code", "codex-mcp-client", "opencode"])("uses the client name before the first tools/list for %s", async name => {
  const client = new Client({ name, version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI_PATH, store], env, stderr: "ignore" }));
    const list = await client.listTools();
    expect(list.tools.map(t => t.name)).toEqual(["search_knowledge", "get_memory_detail", "add_finding", "phren_admin"]);
    expect(await client.listTools()).toEqual(list);
  } finally { await client.close(); }
});

it("selects overrides by harness and size and lets an explicit environment profile win", () => {
  const config = (...args: string[]) => execFileSync(process.execPath, [CLI_PATH, "config", "mcp-profile", ...args], { env, encoding: "utf8" });
  config("full", "--harness", "codex", "--size", "standard");
  config("core", "--harness", "claude");
  expect(resolveMcpProfile(store, { PHREN_HARNESS: "codex" })).toBe("full");
  expect(resolveMcpProfile(store, { PHREN_HOOK_TOOL: "codex", PHREN_MODEL_SIZE: "small" })).toBe("small");
  expect(resolveMcpProfile(store, { PHREN_HARNESS: "opencode" })).toBe("lean");
  expect(resolveMcpProfile(store, { PHREN_HARNESS: "claude" })).toBe("core");
  expect(resolveMcpProfile(store, { PHREN_HARNESS: "claude", PHREN_MCP_PROFILE: "small" })).toBe("small");
  config("default", "--harness", "codex", "--size", "standard");
  expect(resolveMcpProfile(store, { PHREN_HARNESS: "codex" })).toBe("lean");
  config("small", "--size", "large");
  expect(resolveMcpProfile(store, { PHREN_HARNESS: "codex", PHREN_MODEL_SIZE: "large" })).toBe("small");
  config("full", "--harness", "codex", "--size", "large");
  expect(resolveMcpProfile(store, { PHREN_HARNESS: "codex", PHREN_MODEL_SIZE: "large" })).toBe("full");
  expect(resolveMcpProfile(store, { PHREN_HARNESS: "opencode", PHREN_MODEL_SIZE: "large" })).toBe("small");
});

const hit = "How long do brine queue leases last without a heartbeat?";
function hook(prompt: string, extra: Record<string, string>, session = "fixture") {
  return execFileSync(process.execPath, [CLI_PATH, "hook-prompt"], {
    input: JSON.stringify({ prompt, session_id: session, cwd: tmp.path, hook_event_name: "UserPromptSubmit" }),
    env: { ...env, ...extra }, encoding: "utf8",
  });
}

it("keeps the same memory byte-stable across fresh conversations and leaves timings in the trace", () => {
  const first = hook(hit, {});
  expect(first).toMatch(/^<phren-context>\n/);
  expect(first).toContain("47 seconds");
  expect(first).toContain("fb:");
  expect(first).not.toMatch(/stages=|finding-sensitivity|trace:/);
  const trace = readFileSync(join(store, ".runtime/recall-trace.jsonl"), "utf8").trim().split("\n").at(-1)!;
  expect(JSON.parse(trace).ms.search).toEqual(expect.any(Number));
  expect(hook(hit, { PHREN_HOOK_TOOL: "codex" }, "second")).toBe(first);
});

it("emits nothing on a miss even for browser keywords", () => {
  writeFile(join(env.PHREN_BRIDGE_HOME, "browser.sock"), "");
  expect(hook("browser glimmerwick throttlebottom", { PHREN_HOOK_TOOL: "codex", PHREN_BROWSER_WATCH: "1", PHREN_PROACTIVITY: "high" })).toBe("");
});

it("waits for explicit search on small without loading the prompt index", () => {
  expect(hook(hit, { PHREN_MODEL_SIZE: "small" })).toBe("");
  expect(existsSync(join(store, ".runtime/index-events.jsonl"))).toBe(false);
});

it("keeps user-defined pre-prompt hooks independent of automatic memory", () => {
  const script = join(store, "custom.cjs");
  writeFile(script, 'console.log("custom context")');
  writeFile(join(store, ".runtime/install-preferences.json"), JSON.stringify({
    managementPreset: "manual",
    customHooks: [{ event: "pre-prompt", command: "node custom.cjs" }],
  }));
  expect(hook(hit, { PHREN_MODEL_SIZE: "small" })).toBe("custom context\n");
});

it("does not advertise onboarding to small models but still records the start", () => {
  const cwd = join(tmp.path, "new-project");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  const output = execFileSync(process.execPath, [CLI_PATH, "hook-session-start"], {
    env: { ...env, PHREN_HOOK_TOOL: "codex", PHREN_MODEL_SIZE: "small" },
    cwd, input: "{}", encoding: "utf8",
  });
  expect(output).toBe("");
  expect(existsSync(join(store, ".runtime/active-hook-session"))).toBe(true);
});
