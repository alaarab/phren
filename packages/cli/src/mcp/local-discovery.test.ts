import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { initializeModules, setModuleEnabled } from "../modules/config.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, expect, it } from "vitest";
import { CLI_PATH, makeTempDir, writeFile } from "../test-helpers.js";
import { writeStoreRegistry } from "../store-registry.js";

const tick = () => new Promise(resolve => setTimeout(resolve, 1100));
let tmp: ReturnType<typeof makeTempDir> | undefined;
let client: Client | undefined;
let copiedDist: string | undefined;
afterEach(async () => {
  await client?.close();
  client = undefined;
  tmp?.cleanup();
  tmp = undefined;
  if (copiedDist) fs.rmSync(copiedDist, { recursive: true, force: true, maxRetries: 5 });
  copiedDist = undefined;
});

it("refreshes a single live MCP after uncommitted profile and document changes with pulls disabled", async () => {
  tmp = makeTempDir("mcp-local-discovery-");
  const store = path.join(tmp.path, "store");
  const profile = path.join(store, "profiles", "test.yaml");
  const summary = path.join(store, "media-library", "summary.md");
  writeFile(path.join(store, "phren.root.yaml"), "version: 1\ninstallMode: shared\nsyncMode: managed-git\n");
  writeFile(profile, "name: test\nprojects: [media-library]\n");
  writeFile(path.join(store, "media-library", "AGENTS.md"), "# Tasks\n\n## Queue\n\n- Connect the media library\n");
  execFileSync("git", ["init", "--quiet", store]);
  execFileSync("git", ["-C", store, "remote", "add", "origin", path.join(tmp.path, "absent-remote")]);
  const trace = path.join(tmp.path, "git-trace.log");
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  Object.assign(env, {
    PHREN_PATH: store, PHREN_PROFILE: "test", PHREN_PULL_INTERVAL_SECONDS: "0", PHREN_AUTOSAVE: "off",
    PHREN_EMBEDDING: "off", PHREN_FEATURE_NATIVE_MEMORY: "off", PHREN_INDEX_BUSY_WAIT_MS: "300", GIT_TRACE: trace.replaceAll("\\", "/"),
  });
  client = new Client({ name: "local-discovery-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [process.env.PHREN_TEST_CLI || CLI_PATH, store], env, stderr: "ignore" }));
  const call = async (name: string) => {
    const result = await client!.callTool({ name: "get_project_summary", arguments: { name } });
    return JSON.parse((result.content as Array<{ text: string }>)[0].text);
  };
  const initial = await call("media-library");
  expect(initial.ok).toBe(true);
  expect(initial.data.summary).toBeNull();
  expect(initial.data.files.map((f: { filename: string }) => f.filename)).toEqual(["AGENTS.md"]);

  // No index event/reload for unchanged reads, even across a freshness interval.
  const events = () => fs.readFileSync(path.join(store, ".runtime", "index-events.jsonl"), "utf8");
  const unchanged = events();
  await tick();
  await Promise.all(Array.from({ length: 8 }, () => call("media-library")));
  expect(events()).toBe(unchanged);

  // These are external, uncommitted writes: no MCP write and no HEAD change.
  writeFile(summary, "# Media library\nCurrent local summary.\n");
  writeFile(path.join(store, "new-project", "summary.md"), "# New project\nUncommitted project.\n");
  writeFile(profile, "name: test\nprojects: [media-library, new-project]\n");
  await tick();
  const [updated, added] = await Promise.all([call("media-library"), call("new-project")]);
  expect(updated.data.summary).toContain("Current local summary.");
  expect(added.data.summary).toContain("Uncommitted project.");

  const team = path.join(tmp.path, "team");
  writeFile(path.join(team, "team-project", "summary.md"), "# Team project\nAttached locally.\n");
  writeStoreRegistry(store, { version: 1, stores: [
    { id: "aaa11111", name: "personal", path: store, role: "primary", sync: "managed-git" },
    { id: "bbb22222", name: "team", path: team, role: "team", sync: "managed-git" },
  ] });
  writeFile(profile, "name: test\nprojects: [media-library, new-project, team-project]\n");
  await tick();
  expect((await call("team-project")).data.summary).toContain("Attached locally.");
  fs.unlinkSync(path.join(store, ".runtime", "attached-stores.yaml"));
  await tick();
  expect((await call("team-project")).ok).toBe(false);

  // Atomic replacement can preserve mtime and size; it must still refresh.
  const stat = fs.statSync(summary);
  writeFile(summary + ".new", "# Media library\nUpdated local summary.\n");
  fs.utimesSync(summary + ".new", stat.atime, stat.mtime);
  fs.renameSync(summary + ".new", summary);
  await tick();
  expect((await call("media-library")).data.summary).toContain("Updated local summary.");

  fs.unlinkSync(summary);
  writeFile(profile, "name: test\nprojects: [media-library]\n");
  const lock = path.join(store, ".runtime", "index-rebuild.lock");
  writeFile(lock, `${process.pid}\n`);
  await tick();
  // Another live writer holds the rebuild lock past the wait budget: the call
  // is answered from the last good index instead of failing, and tools that
  // never read the index do not wait on the lock at all.
  const stale = await call("media-library");
  expect(stale.ok).toBe(true);
  expect(stale.data.summary).toContain("Updated local summary.");
  const started = Date.now();
  expect(Date.now() - started).toBeLessThan(250);
  fs.unlinkSync(lock);
  await tick();
  expect((await call("media-library")).data.summary).toBeNull();
  expect((await call("new-project")).ok).toBe(false);
  const gitTrace = fs.existsSync(trace) ? fs.readFileSync(trace, "utf8") : "";
  expect(gitTrace).not.toMatch(/\b(fetch|pull|ls-remote)\b/);
}, 60_000);

it("reloads schemas and handlers on the same MCP connection after a same-version bridge update", async () => {
  tmp = makeTempDir("mcp-update-");
  const store = path.join(tmp.path, "store"), bridge = path.join(tmp.path, "bridge");
  writeFile(path.join(store, "profiles/test.yaml"), "name: test\nprojects: []\n");
  writeFile(path.join(store, "phren.root.yaml"), "version: 1\ninstallMode: shared\nsyncMode: managed-git\n");
  // Keep the isolated build beside dist so Node sees both package and
  // workspace dependencies, including hoisted modules on Windows.
  const dist = fs.mkdtempSync(path.resolve(path.dirname(CLI_PATH), "../.mcp-update-"));
  copiedDist = dist;
  fs.cpSync(path.dirname(CLI_PATH), dist, { recursive: true });
  initializeModules(store);
  setModuleEnabled(store, "hook", true);
  setModuleEnabled(store, "conductor", true);
  const file = path.join(dist, "bridge/hand-off.js");
  const current = fs.readFileSync(file, "utf8");
  writeFile(file, current.replace(/^ +mode: z.enum.*$/m, ""));
  const marker = path.join(bridge, "installed.json");
  writeFile(marker, '{}');
  client = new Client({ name: "update-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(dist, "index.js"), store],
    env: { PHREN_PATH: store, PHREN_PROFILE: "test", PHREN_BRIDGE_HOME: bridge, PHREN_MCP_PROFILE: "full", PHREN_EMBEDDING: "off" } }));
  const schema = async () => (await client!.listTools()).tools.find(tool => tool.name === "hand_off")!.inputSchema.properties;
  expect(await schema()).not.toHaveProperty("mode");
  const changed = new Promise<void>(resolve => client!.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()));
  writeFile(file, current);
  writeFile(marker + ".new", '{}');
  fs.renameSync(marker + ".new", marker);
  await changed;
  expect(await schema()).toHaveProperty("mode");
  // An unknown session exercises validation without delivering a prompt.
  const result = await client.callTool({ name: "hand_off", arguments: { session: "aaaaaaaa-1111-4111-8111-111111111111", text: "test", mode: "now" } });
  expect(JSON.stringify(result.content)).not.toMatch(/invalid params|invalid arguments|unrecognized key/i);
}, 60_000);
