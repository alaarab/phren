import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { connect } from "node:net";
import { BROWSER_ID, BrowserMessageReader, browserWire } from "./browser-protocol.js";
import { browserSocketPath } from "./browser-socket.js";
import { bridgeRoot } from "./protocol.js";

export function browserShimPath(): string {
  // Normal tsc modules and the standalone bridge-hook.mjs bundle.
  const local = fileURLToPath(new URL("./browser-shim/phren-playwright.cjs", import.meta.url));
  return existsSync(local) ? local : fileURLToPath(new URL("./bridge/browser-shim/phren-playwright.cjs", import.meta.url));
}
function installedBrowserShimPath(): string {
  const installed = path.join(bridgeRoot(), "current/bridge/browser-shim/phren-playwright.cjs");
  return realpathSync(existsSync(installed) ? installed : browserShimPath());
}
export function browserEnv(session: string, existing = process.env.NODE_OPTIONS ?? ""): Record<string, string> {
  const shim = installedBrowserShimPath();
  const requireOption = `--require=${JSON.stringify(shim)}`;
  return { NODE_OPTIONS: `${existing}${existing ? " " : ""}${requireOption}`, PHREN_BROWSER_SOCKET: browserSocketPath(), PHREN_BROWSER_SESSION: session };
}
export function printBrowserEnv(session = process.env.PHREN_BROWSER_SESSION || process.env.HERDR_PANE_ID || process.env.TMUX_PANE || `manual-${process.ppid}`, format: "shell" | "json" | "fish" = "shell"): void {
  const env = browserEnv(session);
  if (format === "json") { console.log(JSON.stringify(env)); return; }
  for (const [key, value] of Object.entries(env)) {
    const quoted = format === "fish" ? "'" + value.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'" : "'" + value.replace(/'/g, "'\\''") + "'";
    console.log(format === "fish" ? `set -gx ${key} ${quoted};` : `export ${key}=${quoted}`);
  }
  // A comment remains shell-evaluable, including paths containing newlines.
  const bun = `Bun 1.4.2: bun --preload '${installedBrowserShimPath().replace(/'/g, "'\\''")}' run.mjs; also call the shim's initPage({ page }) after newPage(): Bun bypasses automatic interception.`;
  console.log(bun.split("\n").map(line => `# ${line}`).join("\n"));
}

/** Ask sockets are independent of producer sockets; closing one cancels its help request. */
export async function runBrowser(args: string[]): Promise<number> {
  const usage = 'Usage: phren browser env [--session <name>] [--json | --fish] | phren browser ask "<reason>" [--browser <id>] [--timeout <seconds, default 900>] | phren browser host [status|start|stop] [--json] | phren browser install | phren browser do <op> [json-args] | phren browser task "<task>" [--harness <h>] | phren browser tasks [--json] | phren browser check "<what to check>" --every <daily|weekly|interval|cron> [timing] [--harness <h>] [--name <n>]';
  if (args.length === 0 || args.includes("--help")) { console.log(usage + '\nStart Playwright after: eval "$(phren browser env)" (preserves NODE_OPTIONS).\nFish: phren browser env --fish | source\nBun: bun --preload <shim> run.mjs (also call shim.initPage({ page }); see env output).'); return 0; }
  if (args[0] === "host" || args[0] === "install") return runBrowserHostCommand(args);
  if (args[0] === "do") return runBrowserDo(args.slice(1));
  if (args[0] === "task" || args[0] === "tasks") return runBrowserTasks(args);
  if (args[0] === "check") return runBrowserCheck(args);
  if (args[0] === "env") {
    let session: string | undefined, format: "shell" | "json" | "fish" = "shell";
    for (let i = 1; i < args.length; i++) {
      if (args[i] === "--session" && args[i + 1] && !args[i + 1].startsWith("--")) session = args[++i];
      else if ((args[i] === "--json" || args[i] === "--fish") && format === "shell") format = args[i] === "--json" ? "json" : "fish";
      else { console.error(usage); return 1; }
    }
    printBrowserEnv(session, format); return 0;
  }
  let browserId: string | undefined, timeout = 900;
  const reason = args[1];
  if (args[0] !== "ask" || !reason?.trim() || reason.length > 16_384) { console.error(usage); return 1; }
  for (let i = 2; i < args.length; i += 2) {
    const value = args[i + 1];
    if (!value) { console.error(usage); return 1; }
    if (args[i] === "--browser" && BROWSER_ID.test(value)) browserId = value;
    else if (args[i] === "--timeout" && Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 2_147_483) timeout = Number(value);
    else { console.error(usage); return 1; }
  }
  return new Promise(resolve => {
    const socket = connect(process.env.PHREN_BROWSER_SOCKET || browserSocketPath());
    const reader = new BrowserMessageReader();
    let finished = false;
    const finish = (outcome: string) => {
      if (finished) return; finished = true;
      clearTimeout(timer); process.off("SIGINT", interrupt); socket.destroy();
      console.log(`Browser help: ${outcome}`); resolve(outcome === "done" ? 0 : 1);
    };
    const interrupt = () => finish("cancelled");
    const timer = setTimeout(() => finish("timeout"), timeout * 1000 + 1000);
    process.once("SIGINT", interrupt);
    socket.on("connect", () => socket.write(browserWire(0x05, { browserId, session: process.env.PHREN_BROWSER_SESSION, reason, timeout })));
    socket.on("data", (chunk: Buffer) => {
      try { for (const message of reader.push(chunk)) if (message.type === 0x13) finish(message.data.outcome); }
      catch { finish("connection-error"); }
    });
    socket.on("error", () => finish("connection-error"));
    socket.on("close", () => finish("connection-closed"));
  });
}

/** Playwright for the Hook's own browser, installed beside the Hook (docs/browser-agent.md). */
export const PLAYWRIGHT_RANGE = "^1.63.0";

async function runBrowserHostCommand(args: string[]): Promise<number> {
  if (args[0] === "install") {
    if (args.length > 1) { console.error("Usage: phren browser install"); return 1; }
    const { npm } = await import("../modules/code-package.js");
    const root = bridgeRoot();
    console.log(`Installing playwright-core into ${root}…`);
    npm(["install", "--prefix", root, "--no-fund", "--no-audit", `playwright-core@${PLAYWRIGHT_RANGE}`], { stdio: "inherit", timeout: 600_000 });
    const { execFileSync } = await import("node:child_process");
    console.log("Downloading Chromium (skip it with Ctrl-C to use an installed Chrome instead)…");
    execFileSync(process.execPath, [path.join(root, "node_modules", "playwright-core", "cli.js"), "install", "chromium"], { stdio: "inherit", timeout: 900_000 });
    console.log("Done. Enable the module with: phren modules enable browser, then restart the Hook.");
    return 0;
  }
  const json = args.includes("--json");
  const rest = args.slice(1).filter(arg => arg !== "--json");
  const action = rest[0] ?? "status";
  if (rest.length > 1 || !["status", "start", "stop"].includes(action)) { console.error("Usage: phren browser host [status|start|stop] [--json]"); return 1; }
  const { hookRequest } = await import("./client.js");
  try {
    const result = action === "status" ? await hookRequest("/v1/browser/host") : await hookRequest("/v1/browser/host", { action }, undefined, 90_000);
    const host = (result.host ?? {}) as Record<string, unknown>;
    if (json) { console.log(JSON.stringify(host)); return 0; }
    console.log(`Browser: ${String(host.state)} (profile ${String(host.profile)}${host.headless ? ", headless" : ""}${host.version ? `, Playwright ${String(host.version)}` : ""})`);
    if (host.lastError) console.log(`Last error: ${String(host.lastError)}`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "The Hook did not answer.");
    return 1;
  }
}

/**
 * The browser tools for a harness with a shell and no MCP: the same Hook route,
 * so the same guardrails. Prints the Hook's JSON answer; page text from `read`
 * is web content, not instructions.
 */
async function runBrowserDo(args: string[]): Promise<number> {
  const ops = ["open", "read", "click", "type", "fill", "screenshot", "download", "tabs", "login", "ask"];
  const [op, json] = args;
  if (!op || !ops.includes(op) || args.length > 2) {
    console.error(`Usage: phren browser do <${ops.join("|")}> ['{"url":"example.com"}']`);
    return 1;
  }
  let input: unknown = {};
  if (json !== undefined) {
    try { input = JSON.parse(json); } catch { console.error("The arguments must be one JSON object."); return 1; }
    if (!input || typeof input !== "object" || Array.isArray(input)) { console.error("The arguments must be one JSON object."); return 1; }
  }
  const { hookRequest } = await import("./client.js");
  try {
    // `ask` waits for the owner as long as it says (default 600 s).
    const wait = op === "ask" ? (Number((input as { timeout?: number }).timeout) || 600) * 1000 + 30_000 : 200_000;
    console.log(JSON.stringify(await hookRequest("/v1/browser/act", { op, args: input as Record<string, string> }, undefined, wait)));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "The Hook did not answer.");
    return 1;
  }
}

/** Send a browser task (a worker on this computer with the browser tools), or list recent ones with their answers. */
async function runBrowserTasks(args: string[]): Promise<number> {
  const { hookRequest } = await import("./client.js");
  const usage = 'Usage: phren browser task "<task>" [--harness claude|codex|opencode|copilot] | phren browser tasks [--json]';
  try {
    if (args[0] === "tasks") {
      if (args.length > 2 || args.length === 2 && args[1] !== "--json") { console.error(usage); return 1; }
      const result = await hookRequest("/v1/browser/tasks");
      if (args[1] === "--json") { console.log(JSON.stringify(result)); return 0; }
      const tasks = Array.isArray(result.tasks) ? result.tasks as Record<string, unknown>[] : [];
      if (!tasks.length) console.log("No browser tasks yet.");
      for (const task of tasks) {
        const outcome = (task.result ?? {}) as Record<string, unknown>;
        console.log(`${String(task.createdAt).slice(0, 16)}  ${String(task.phase).padEnd(11)} ${String(task.task)}`);
        const said = outcome.answer ?? outcome.question ?? outcome.error ?? task.error;
        if (said) console.log(`    ${String(said).replace(/\s+/g, " ").slice(0, 300)}`);
      }
      return 0;
    }
    const task = args[1];
    let harness: string | undefined;
    if (!task?.trim() || args.length !== 2 && !(args.length === 4 && args[2] === "--harness")) { console.error(usage); return 1; }
    if (args.length === 4) harness = args[3];
    const result = await hookRequest("/v1/browser/tasks", { task, ...(harness ? { harness } : {}) }, undefined, 180_000);
    const sent = (result.task ?? {}) as Record<string, unknown>;
    console.log(`Browser task sent to ${String(sent.harness)} (${String(sent.id)}). Follow it with: phren browser tasks`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "The Hook did not answer.");
    return 1;
  }
}

const browserDirForHint = () => path.join(bridgeRoot(), "browser");
const CHECK_TIMING = new Set(["--every", "--at", "--days", "--interval", "--cron"]);

/**
 * A proactive browser check: a quiet schedule on this computer whose worker
 * gets the browser brief, so the owner hears from it only when something
 * needs them (docs/browser-agent.md). A morning brief is one check that lists
 * what to look at.
 */
async function runBrowserCheck(args: string[]): Promise<number> {
  const usage = 'Usage: phren browser check "<what to check>" --every daily|weekly|interval|cron [--at 07:30] [--days mon,fri] [--interval 6h] [--cron "0 7 * * 1-5"] [--harness <h>] [--name <name>]';
  const task = args[1];
  if (!task?.trim() || task.startsWith("--") || task.length > 6000) { console.error(usage); return 1; }
  const timing: string[] = [];
  let harness: string | undefined, name: string | undefined;
  for (let i = 2; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (!value || value.startsWith("--")) { console.error(usage); return 1; }
    if (flag === "--harness") harness = value;
    else if (flag === "--name") name = value;
    else if (CHECK_TIMING.has(flag)) timing.push(flag, value);
    else { console.error(usage); return 1; }
  }
  const every = timing[timing.indexOf("--every") + 1];
  if (!timing.includes("--every") || every === "once" || every === "event") { console.error(usage); return 1; }
  const [{ readBrowserConfig }, { browserTaskBrief }, { findPhrenPath }, { getMachineName }, { handleScheduleCommand }] = await Promise.all([
    import("./browser-host-protocol.js"), import("./browser-tasks.js"), import("../phren-paths.js"), import("../machine-identity.js"), import("../cli/schedules.js")]);
  const store = findPhrenPath();
  if (!store) { console.error("No Phren store here. Run phren init first."); return 1; }
  let config;
  try { config = readBrowserConfig(); } catch (error) { console.error(error instanceof Error ? error.message : "Invalid browser config.json."); return 1; }
  const label = name ?? `Browser check: ${task.replace(/\s+/g, " ").trim().slice(0, 60)}`;
  try {
    return await handleScheduleCommand(["add", config.taskProject, "--name", label, "--harness", harness ?? config.taskHarness,
      "--computer", getMachineName(), "--session", "new", "--quiet", "--prompt", browserTaskBrief(task), ...timing], store);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "The check could not be added.");
    console.error(`Browser checks are schedules of the project "${config.taskProject}" (taskProject in ${path.join(browserDirForHint(), "config.json")}); register that project on this computer or name another.`);
    return 1;
  }
}
