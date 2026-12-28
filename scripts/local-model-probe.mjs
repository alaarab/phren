#!/usr/bin/env node
// Exercise the documented OpenCode configuration against loopback only.
// Requires OpenCode 2 and a built CLI. No credentials, prompts or tools from a real store.
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";

const scenario = process.argv[2] ?? "tools";
const profiles = ["base", "code", "core", "full", "large"];
const scenarios = [...profiles, "tools", "resume", "near", "overflow", "length", "inline"];
if (!scenarios.includes(scenario)) throw new Error("Choose " + scenarios.join(", "));
const guide = await readFile(new URL("../docs/local-models.md", import.meta.url), "utf8");
const config = JSON.parse(guide.match(/^```json\r?\n([\s\S]*?)^```/m)[1]);
const home = await mkdtemp(path.join(tmpdir(), "phren-probe-"));
const requests = [];
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const server = createServer(async (req, res) => {
  if (req.url !== "/v1/chat/completions" || requests.length >= 10) {
    res.writeHead(400).end();
    return;
  }
  let data = "";
  for await (const chunk of req) data += chunk;
  const body = JSON.parse(data);
  const n = requests.push(body);
  if (scenario === "overflow" && n === 3) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: {
      code: 400, type: "exceed_context_size_error", n_ctx: 65536, n_prompt_tokens: 65536,
      message: "request (65536 tokens) exceeds the available context size (65536 tokens), try increasing it",
    } }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = (choices, usage) => res.write("data: " + JSON.stringify({
    id: "chatcmpl-" + n, object: "chat.completion.chunk", created: 1798411784, model: body.model, choices, usage,
  }) + "\n\n");
  const delta = (value, finish_reason = null) => send([{ index: 0, delta: value, finish_reason }]);
  delta({ role: "assistant" });
  let finish = "stop";
  if (body.messages.at(-1).content?.includes("You MUST summarize")) {
    delta({ content: "## Objective\n- Synthetic check\n## Progress\n- Read the example." });
  } else if (scenario === "tools" && n === 1) {
    delta({ reasoning_content: "synthetic reasoning" });
    const names = ["phren_get_project_summary", "read", "read"];
    names.forEach((name, index) => delta({ tool_calls: [{
      index, id: "call_" + index, type: "function", function: { name, arguments: "" },
    }] }));
    for (const [index, part] of [[0, '{"name":'], [1, '{"path":'], [2, '{"path":"ex'], [0, '"demo"}'], [2, 'ample.txt"}']]) {
      delta({ tool_calls: [{ index, function: { arguments: part } }] });
    }
    finish = "tool_calls";
  } else if (scenario === "inline") {
    delta({ content: "<think>example</think>\n<tool_call><function=read><parameter=path>example.txt</parameter></function></tool_call>" });
  } else {
    delta({ content: "Hello there." });
    if (scenario === "length" && n === 1) finish = "length";
  }
  delta({}, finish);
  const prompt_tokens = scenario === "near" && n === 2 ? 50000 : 4040;
  send([], { prompt_tokens, completion_tokens: 20, total_tokens: prompt_tokens + 20, prompt_tokens_details: { cached_tokens: 4000 } });
  res.end("data: [DONE]\n\n");
});

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  config.providers.local.settings.baseURL = `http://127.0.0.1:${server.address().port}/v1`;
  const store = path.join(home, ".phren");
  const cwd = path.join(home, "project");
  const dir = path.join(home, ".config/opencode");
  const phren = config.mcp.servers.phren;
  phren.command = [process.execPath, fileURLToPath(new URL("../packages/cli/dist/index.js", import.meta.url)), "mcp"];
  phren.environment.PHREN_PATH = store;
  if (profiles.includes(scenario)) delete config.permissions;
  if (scenario === "base" || scenario === "large") delete config.mcp;
  if (scenario === "code") phren.codemode = true;
  if (scenario === "full") phren.environment.PHREN_MCP_PROFILE = "full";
  await mkdir(path.join(store, "demo"), { recursive: true });
  await writeFile(path.join(store, "phren.root.yaml"), "version: 1\ninstallMode: shared\nsyncMode: manual\n");
  await writeFile(path.join(store, "demo/summary.md"), "# Demo\nSynthetic summary.");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "opencode.json"), JSON.stringify(config));
  await mkdir(cwd);
  await writeFile(path.join(cwd, "example.txt"), "Synthetic file.");
  const env = {
    HOME: home, PATH: process.env.PATH, PHREN_PATH: store, PHREN_BRIDGE_HOME: path.join(home, "bridge"),
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_EXTERNAL_SKILLS: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1",
    HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "localhost,127.0.0.1",
  };
  const model = scenario === "large" ? "local/qwen4" : "local/qwen4-small";
  const compact = ["near", "overflow"].includes(scenario);
  const turns = compact || ["code", "resume"].includes(scenario) ? 3 : scenario === "inline" ? 2 : 1;
  const finishes = [];
  for (let i = 0; i < turns; i++) {
    const { stdout } = await promisify(execFile)("opencode", ["run", "--standalone", "--format", "json", "-m", model,
      ...(i ? ["--continue"] : []), "Say hello " + i], { cwd, env, timeout: 30000 });
    for (const line of stdout.trim().split("\n")) {
      if (!line) continue;
      const event = JSON.parse(line);
      if (event.type === "step_finish") finishes.push(event.part.reason);
      if (event.type === "error") throw new Error("OpenCode reported an error");
    }
  }
  if (!requests.length) throw new Error("OpenCode sent no requests");
  const rows = requests.map((body, index) => {
    const { messages, tools = [], model, max_tokens } = body;
    const names = tools.map(t => t.function.name);
    const previous = requests[index - 1]?.tools ?? [];
    const toolChange = !index ? "initial" : JSON.stringify(tools) === JSON.stringify(previous)
      ? "none" : isDeepStrictEqual(tools, previous) ? "key order" : "definitions";
    return {
      model, cap: max_tokens, tools: names.length, toolBytes: bytes(tools), toolChange,
      systemBytes: Buffer.byteLength(messages[0].content), bodyBytes: bytes(body),
      phren: names.filter(name => name.startsWith("phren_")), roles: messages.map(m => m.role),
      reasoning: messages.some(m => Boolean(m.reasoning_content)),
      inline: messages.some(m => m.role === "assistant" && m.content?.includes("<think>")),
      results: messages.filter(m => m.role === "tool").map(m => [m.tool_call_id,
        m.content.includes("tool.input-json") ? "invalid" : m.content.includes("Synthetic") ? "ok" : "check"]),
      summary: messages.at(-1).content?.includes("You MUST summarize"),
      checkpoint: messages.some(m => m.content?.includes("<conversation-checkpoint>")),
    };
  });
  console.log(JSON.stringify({ scenario, finishes, rows }));
  if (scenario === "tools" && (!rows[1]?.reasoning || rows[1].results.map(result => result.join("=")).join() !== "call_0=ok,call_1=invalid,call_2=ok")) {
    throw new Error("Expected reasoning and three matching tool results");
  }
  if (scenario === "inline" && (!rows[1]?.inline || rows[1].results.length)) throw new Error("Expected plain text");
  if (scenario === "length" && finishes.join() !== "length,stop") throw new Error("Expected continuation");
  if (compact && (!rows.some(row => row.summary) || !rows.at(-1).checkpoint)) {
    throw new Error("Missing summary or checkpoint");
  }
} finally {
  server.close();
  await rm(home, { recursive: true, force: true });
}
