import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
const state = vi.hoisted(() => ({ home: "", exec: vi.fn(), health: vi.fn(), removeFailure: "" }));
vi.mock("node:os", async importOriginal => ({ ...await importOriginal<typeof import("node:os")>(), homedir: () => state.home }));
vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...original, execFile: Object.assign(() => {}, {
    [Symbol.for("nodejs.util.promisify.custom")]: (file: string, ...args: unknown[]) => file === "du"
      ? Reflect.apply(promisify(original.execFile), undefined, [file, ...args]) : state.exec(file, ...args),
  }) };
});
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs,
    copyFile: async (src: string, dst: string) => src.endsWith("bridge-hook.mjs") ? fs.writeFile(dst, "bundle fixture") : fs.copyFile(src, dst),
    rm: async (...args: Parameters<typeof fs.rm>) => {
      if (args[0] === state.removeFailure) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return fs.rm(...args);
    },
  };
});
vi.mock("./transport.js", () => ({ health: state.health }));
import { install, rollback, uninstall, OPENCODE_PLUGIN_MARKER, opencodePluginNeedsWrite } from "./install.js";
import { activeScreenPolicy, newScreenPolicy, type PolicyPlace } from "./screen-policy.js";
import { planHookVersionPrune, pruneHookVersions } from "./install-versions.js";

beforeEach(async () => {
  // Windows has no /tmp; elsewhere it keeps socket paths short.
  state.home = await mkdtemp(process.platform === "win32" ? path.join(process.env.TEMP!, "phren-install-") : "/tmp/phren-install-");
  vi.stubEnv("HOME", state.home); vi.stubEnv("PHREN_BRIDGE_HOME", path.join(state.home, "bridge's folder"));
  vi.stubEnv("PHREN_PATH", path.join(state.home, "store"));
  vi.stubEnv("XDG_CONFIG_HOME", path.join(state.home, ".config"));
  vi.stubEnv("PHREN_HERDR_HOME", path.join(state.home, "herdr's folder"));
  for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "COPILOT_HOME"]) vi.stubEnv(name, path.join(state.home, name));
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  vi.spyOn(console, "log").mockImplementation(() => {});
  state.exec.mockReset().mockResolvedValue({ stdout: "", stderr: "" });
  state.health.mockReset().mockResolvedValue({ version: "0.2.14" });
  state.removeFailure = "";
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(state.home, { recursive: true, force: true }); });

// Every test in this file covers the launchd/systemd install, which install.ts refuses on
// Windows ("Phren Hook supports macOS and Linux.").
it.skipIf(process.platform === "win32")("pins both roots in dispatch and launchd, sets launchd Umask, and pre-creates a private service log", async () => {
  const root = process.env.PHREN_BRIDGE_HOME!;
  await mkdir(root); await writeFile(path.join(root, "service.log"), "previous\n", { mode: 0o644 });
  state.exec.mockImplementation(async (file: string, args: string[]) => {
    if (file === "launchctl" && args[0] === "bootstrap") expect((await stat(path.join(root, "service.log"))).mode & 0o777).toBe(0o600);
    return { stdout: "", stderr: "" };
  });
  await install("0.2.14");
  expect(await readFile(path.join(root, "service.log"), "utf8")).toBe("previous\n");
  const plist = await readFile(path.join(state.home, "Library/LaunchAgents/com.phren.hook.plist"), "utf8");
  expect(plist).toContain("<key>Umask</key><integer>63</integer>");
  expect(plist).toContain("<key>Nice</key><integer>-5</integer>");
  expect(plist).toContain(`<key>PHREN_BRIDGE_HOME</key><string>${root}</string>`);
  expect(plist).toContain(`<key>PHREN_HERDR_HOME</key><string>${process.env.PHREN_HERDR_HOME}</string>`);
  const dispatch = await readFile(path.join(root, "dispatch"), "utf8");
  const { execFile } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const exportsOnly = dispatch.split("\n").filter(line => line.startsWith("export ")).join("\n");
  const { stdout } = await promisify(execFile)("/bin/sh", ["-c", exportsOnly + '\nprintf "%s\\n" "$PHREN_BRIDGE_HOME" "$PHREN_HERDR_HOME"'],
    { env: { PHREN_BRIDGE_HOME: "/wrong", PHREN_HERDR_HOME: "/wrong" } });
  expect(stdout.split("\n").slice(0, 2)).toEqual([root, process.env.PHREN_HERDR_HOME]);
  expect(JSON.parse(await readFile(path.join(root, "installed.json"), "utf8")).gateway).toBe("node");
});

it.skipIf(process.platform === "win32")("creates the service log privately even when service startup is disabled", async () => {
  await install("0.2.14", true);
  const log = await stat(path.join(process.env.PHREN_BRIDGE_HOME!, "service.log"));
  expect(log.size).toBe(0); expect(log.mode & 0o777).toBe(0o600);
});

it.skipIf(process.platform === "win32")("runs the Linux unit at a lower nice value", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  await install("0.2.14");
  const unitFile = await readFile(path.join(state.home, ".config/systemd/user/phren-hook.service"), "utf8");
  expect(unitFile).toContain("Nice=-5\n");
  expect(unitFile).toContain("Restart=always");
});

it.skipIf(process.platform === "win32")("reconciles Hook and Git owners independently and preserves user hooks", async () => {
  const { reconcileModuleHooks } = await import("./install.js");
  const { setModuleEnabled, initializeModules } = await import("../modules/config.js");
  const store = path.join(state.home, "store");
  vi.stubEnv("PHREN_PATH", store);
  initializeModules(store);
  setModuleEnabled(store, "hook", true);
  setModuleEnabled(store, "git", true);
  const settings = path.join(process.env.CLAUDE_CONFIG_DIR!, "settings.json");
  await mkdir(path.dirname(settings), { recursive: true });
  const own = { hooks: [{ type: "command", command: "user-callback" }] };
  await writeFile(settings, JSON.stringify({ hooks: { SessionStart: [own], PostToolUse: [own] } }));
  await install("0.2.14", true);
  expect(await readFile(settings, "utf8")).toContain("claude-statusline.mjs");
  setModuleEnabled(store, "git", false);
  await reconcileModuleHooks(store);
  let config = JSON.parse(await readFile(settings, "utf8"));
  expect(config.hooks.PostToolUse).toEqual([own]);
  expect(JSON.stringify(config.hooks.SessionStart)).toContain("claude-hook.mjs");
  setModuleEnabled(store, "hook", false);
  await reconcileModuleHooks(store);
  config = JSON.parse(await readFile(settings, "utf8"));
  expect(config.hooks.SessionStart).toEqual([own]);
  expect(config.hooks.PostToolUse).toEqual([own]);
  expect(config.statusLine).toBeUndefined();
  setModuleEnabled(store, "hook", true);
  setModuleEnabled(store, "git", true);
  await reconcileModuleHooks(store);
  config = JSON.parse(await readFile(settings, "utf8"));
  expect(JSON.stringify(config.hooks.PostToolUse)).toContain("claude-hook.mjs");
  expect(config.hooks.PostToolUse[0]).toEqual(own);
});

it.skipIf(process.platform === "win32")("leaves the Hook alone when init or link reconciles another store", async () => {
  const { reconcileModuleHooks } = await import("./install.js");
  const { initializeModules, setModuleEnabled } = await import("../modules/config.js");
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const store = path.join(state.home, "store"), scratch = path.join(state.home, "scratch");
  vi.stubEnv("PHREN_PATH", store);
  initializeModules(store); setModuleEnabled(store, "hook", true);
  await install("0.2.14");
  expect(JSON.parse(await readFile(path.join(process.env.PHREN_BRIDGE_HOME!, "installed.json"), "utf8")).store).toBe(store);
  const settings = await readFile(claudeSettings(), "utf8");
  // A scratch store has no Hook module: before, this stopped the real service.
  initializeModules(scratch);
  state.exec.mockClear();
  await reconcileModuleHooks(scratch);
  expect(state.exec).not.toHaveBeenCalled();
  expect(await readFile(claudeSettings(), "utf8")).toBe(settings);
  // The Hook's own store still turns it off.
  setModuleEnabled(store, "hook", false);
  await reconcileModuleHooks(store);
  expect(state.exec).toHaveBeenCalledWith("systemctl", ["--user", "stop", "phren-hook.service"], { timeout: 30_000, killSignal: "SIGKILL" });
});

it.skipIf(process.platform === "win32")("names the Codex workers a restart would stop and waits for their running turns", async () => {
  const { waitForCodexWorkers } = await import("./install.js");
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const worker = { id: "0123456789ab", server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p2", socket: "/s", pid: 7, cwd: "/", startedAt: "", dispatchId: "07eebc09-2fa3", activeTurn: "turn-1" };
  const idle = { ...worker, id: "ba9876543210", pane: "w1:p3", activeTurn: undefined, dispatchId: undefined };
  const lines: string[] = [];
  const polls = [[worker, idle], [worker, idle], [idle]];
  await waitForCodexWorkers(60_000, async () => polls.shift() ?? [idle], line => lines.push(line), 1);
  expect(lines[0]).toContain("2 Codex workers run inside the Phren Hook's service");
  expect(lines[0]).toContain("w1:p2 (dispatch 07eebc09), turn running; w1:p3, idle");
  expect(lines.filter(line => line.startsWith("Waiting"))).toHaveLength(2);
  expect(lines.at(-1)).toMatch(/^Waiting/);
  // A turn still running when the wait runs out is named.
  lines.length = 0;
  await waitForCodexWorkers(0, async () => [worker], line => lines.push(line), 1);
  expect(lines.at(-1)).toBe("Restarting anyway: w1:p2 (dispatch 07eebc09), turn running will stop mid-turn and return failed.");
  lines.length = 0;
  await waitForCodexWorkers(60_000, async () => [], line => lines.push(line), 1);
  expect(lines).toEqual([]);
});

const quoted = (file: string) => `'${file.replace(/'/g, "'\\''")}'`;
const forwarder = () => `${quoted(process.execPath)} ${quoted(path.join(process.env.PHREN_BRIDGE_HOME!, "current/claude-hook.mjs"))} claude`;
const claudeSettings = () => path.join(process.env.CLAUDE_CONFIG_DIR!, "settings.json");
/** Serves `version` from health and lets the readiness wait run without delays. */
function liveVersion(version: { value: string }) {
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => { queueMicrotask(callback); return {} as NodeJS.Timeout; }) as typeof setTimeout);
  state.health.mockImplementation(async () => ({ version: version.value }));
}

it.skipIf(process.platform === "win32")("prepares recovery before shutdown and still restarts if one restore fails", async () => {
  const root = process.env.PHREN_BRIDGE_HOME!, dispatch = path.join(root, "dispatch");
  liveVersion({ value: "0.2.14" });
  await install("0.2.14");
  await writeFile(path.join(root, "enroll"), "previous");
  let stopped = false;
  const starts: string[] = [];
  state.exec.mockImplementation(async (file: string, args: string[]) => {
    if (file === "launchctl" && args[0] === "bootout") stopped = true;
    if (file === "launchctl" && args[0] === "bootstrap") starts.push(await readlink(path.join(root, "current")));
    return { stdout: "", stderr: "" };
  });
  const rename = fsPromises.rename, write = fsPromises.writeFile, makeLink = fsPromises.symlink;
  vi.spyOn(fsPromises, "writeFile").mockImplementation(async (...args) => {
    if (stopped) throw new Error("disk full");
    return write(...args);
  });
  vi.spyOn(fsPromises, "symlink").mockImplementation(async (...args) => {
    if (stopped && String(args[0]).endsWith("0.2.14")) throw new Error("disk full");
    return makeLink(...args);
  });
  vi.spyOn(fsPromises, "rename").mockImplementation(async (from, to) => {
    if (stopped && to === dispatch) throw new Error("dispatch restore failed");
    return rename(from, to);
  });
  await expect(install("0.2.15")).rejects.toThrow("dispatch restore failed");
  expect(await readFile(path.join(root, "enroll"), "utf8")).toBe("previous");
  expect(starts.at(-1)).toBe("versions/0.2.14");
});

it.skipIf(process.platform === "win32").each(["missing", "malformed", "stale"])("recovers from current with a %s receipt", async kind => {
  const root = process.env.PHREN_BRIDGE_HOME!, receipt = path.join(root, "installed.json");
  liveVersion({ value: "0.2.14" });
  await install("0.2.14");
  if (kind === "missing") await unlink(receipt);
  else await writeFile(receipt, kind === "malformed" ? "{" : '{"version":"0.2.11"}');
  const starts: string[] = [];
  state.exec.mockImplementation(async (file: string, args: string[]) => {
    if (file === "launchctl" && args[0] === "bootstrap") starts.push(await readlink(path.join(root, "current")));
    return { stdout: "", stderr: "" };
  });
  await expect(install("0.2.15")).rejects.toThrow("did not become ready");
  expect(starts.at(-1)).toBe("versions/0.2.14");
  expect(await readlink(path.join(root, "current"))).toBe("versions/0.2.14");
});

it.skipIf(process.platform === "win32")("holds one installation lock through the worker wait, including against force and rollback", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  await install("0.2.13", true);
  await install("0.2.14", true);
  const servers = await import("./codex-servers.js");
  const results: string[] = [];
  vi.spyOn(servers, "serversInService").mockImplementationOnce(async () => {
    for (const operation of [() => install("0.2.16", true, true), rollback]) {
      results.push(await operation().then(() => "unexpected success", String));
    }
    return [];
  });
  liveVersion({ value: "0.2.14" });
  await expect(install("0.2.15")).rejects.toThrow("did not become ready");
  expect(results).toEqual([expect.stringContaining("already in progress"), expect.stringContaining("already in progress")]);
  await install("0.2.16", true);
  expect(await readlink(path.join(process.env.PHREN_BRIDGE_HOME!, "current"))).toBe("versions/0.2.16");
});

it.skipIf(process.platform === "win32").each(["activation", "rollback"])("restarts and verifies the original Hook after failed %s", async failure => {
  const root = process.env.PHREN_BRIDGE_HOME!;
  const current = path.join(root, "current"), receipt = path.join(root, "installed.json");
  const live = { value: "" };
  liveVersion(live);
  state.exec.mockImplementation(async (file: string, args: string[]) => {
    if (file === "launchctl" && args[0] === "bootout") live.value = "";
    if (file === "launchctl" && args[0] === "bootstrap") {
      if (await readFile(path.join(current, "bridge-hook.mjs"), "utf8") !== "process.exit(1)") {
        live.value = path.basename(await readlink(current));
      }
    }
    return { stdout: "", stderr: "" };
  });
  await install("0.2.13");
  await install("0.2.14");
  const before = await readFile(receipt, "utf8");
  state.health.mockClear();
  if (failure === "activation") {
    const rename = fsPromises.rename;
    vi.spyOn(fsPromises, "rename").mockImplementation(async (from, to) => {
      if (to === current && (await readlink(from)).endsWith("0.2.15")) throw new Error("activation failed");
      await rename(from, to);
    });
    await expect(install("0.2.15")).rejects.toThrow("activation failed");
    expect(await readdir(root)).not.toContain(`current-${process.pid}`);
  } else {
    await writeFile(path.join(root, "versions/0.2.13/bridge-hook.mjs"), "process.exit(1)");
    await expect(rollback()).rejects.toThrow("did not become ready");
  }
  expect(live.value).toBe("0.2.14");
  expect(await state.health.mock.results.at(-1)?.value).toEqual({ version: "0.2.14" });
  expect(await readlink(current)).toBe(path.join("versions", "0.2.14"));
  expect(await readFile(receipt, "utf8")).toBe(before);
});

it.skipIf(process.platform === "win32").each([
  { platform: "darwin", version: "0.2.14" },
  { platform: "linux", version: "0.2.14" },
  { platform: "linux", version: "0.2.13" },
] as const)("restores the serving store and launchers before restarting on $platform after installing $version", async ({ platform, version }) => {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  const { initializeModules, setModuleEnabled } = await import("../modules/config.js");
  const root = process.env.PHREN_BRIDGE_HOME!;
  const a = path.join(state.home, "store-a"), b = path.join(state.home, "store-b");
  for (const store of [a, b]) {
    initializeModules(store);
    setModuleEnabled(store, "hook", true);
  }
  const service = path.join(state.home, platform === "darwin" ? "Library/LaunchAgents/com.phren.hook.plist" : ".config/systemd/user/phren-hook.service");
  const files = [service, ...["dispatch", "dispatch-scoped", "enroll", "askpass", "installed.json"].map(name => path.join(root, name))];
  const snapshot = () => Promise.all(files.map(async file => [await readFile(file, "utf8"), (await stat(file)).mode]));
  const live = { value: "" };
  liveVersion(live);
  const starts: string[] = [];
  let servingStore: string | undefined;
  state.exec.mockImplementation(async (file: string, args: string[]) => {
    if ((file === "launchctl" && args[0] === "bootstrap") || (file === "systemctl" && args.includes("enable"))) {
      const definition = await readFile(service, "utf8");
      const store = [a, b].find(candidate => definition.includes(candidate))!;
      starts.push(store);
      live.value = path.basename(await readlink(path.join(root, "current")));
      servingStore = store;
    }
    return { stdout: "", stderr: "" };
  });
  vi.stubEnv("PHREN_PATH", a);
  await install("0.2.13", false, true);
  await writeFile(path.join(root, "askpass"), "#!/bin/sh\n# previous launcher\n");
  if (version === "0.2.13") {
    for (const name of ["bridge-hook.mjs", "claude-hook.mjs", "claude-statusline.mjs", "bridge/browser-shim/phren-playwright.cjs"]) {
      const file = path.join(root, "versions", version, name);
      await writeFile(file, "// previous copy\n");
      files.push(file);
    }
  }
  const before = await snapshot();
  state.health.mockImplementation(async () => {
    if (servingStore === b) throw new Error("not ready");
    return { version: live.value, store: servingStore };
  });
  vi.stubEnv("PHREN_PATH", b);
  await expect(install(version, false, true)).rejects.toThrow("did not become ready");
  expect(starts).toContain(b);
  expect(starts.at(-1)).toBe(a);
  expect(await state.health()).toEqual({ version: "0.2.13", store: a });
  expect(live.value).toBe("0.2.13");
  expect(await snapshot()).toEqual(before);
});

it.skipIf(process.platform === "win32")("moves Claude callbacks an older install wrote onto the forwarder with 15 s limits", async () => {
  const root = process.env.PHREN_BRIDGE_HOME!;
  const settings = claudeSettings();
  await mkdir(path.dirname(settings), { recursive: true });
  const old = (timeout: number) => ({ type: "command", command: `'/old/node' ${quoted(path.join(root, "current/bridge-hook.mjs"))} hook claude`, timeout });
  const user = { type: "command", command: "user-callback", timeout: 3 };
  await writeFile(settings, JSON.stringify({ model: "opus", hooks: {
    UserPromptSubmit: [{ matcher: "", hooks: [user, old(3)] }], Stop: [{ hooks: [old(3)] }], PermissionRequest: [{ hooks: [old(60)] }],
    PostToolUse: [{ matcher: "Bash", hooks: [old(10)] }],
  } }));
  await install("0.2.14", true);
  expect(await readFile(path.join(root, "versions/0.2.14/claude-hook.mjs"), "utf8")).toContain("Installed by Phren Hook");
  const config = JSON.parse(await readFile(settings, "utf8"));
  expect(config.model).toBe("opus");
  const fast = forwarder();
  expect(config.hooks.UserPromptSubmit).toEqual([{ matcher: "", hooks: [user] }, { hooks: [{ type: "command", command: fast, timeout: 15 }] }]);
  for (const event of ["SessionStart", "Stop", "PreCompact"]) expect(config.hooks[event]).toEqual([{ hooks: [{ type: "command", command: fast, timeout: 15 }] }]);
  expect(config.hooks.PermissionRequest).toEqual([{ hooks: [{ type: "command", command: fast, timeout: 60 }] }]);
  // Tool calls go through the forwarder too, still filtered to the editing tools.
  for (const event of ["PreToolUse", "PostToolUse"]) {
    expect(config.hooks[event]).toEqual([{ matcher: "Bash|Write|Edit|MultiEdit|NotebookEdit|apply_patch|str_replace_editor", hooks: [{ type: "command", command: fast, timeout: 10 }] }]);
  }
  expect(JSON.stringify(config.hooks)).not.toContain("bridge-hook.mjs");
  const { planAgentHooks } = await import("./install.js");
  expect((await planAgentHooks(path.join(root, "current/bridge-hook.mjs"))).some(edit => edit.file === settings)).toBe(false);
  const removed = JSON.parse((await planAgentHooks(path.join(root, "current/bridge-hook.mjs"), true)).find(edit => edit.file === settings)!.after);
  expect(removed.hooks.UserPromptSubmit).toEqual([{ matcher: "", hooks: [user] }]);
  expect(removed.hooks.Stop).toEqual([]);
});

it.skipIf(process.platform === "win32")("keeps the running version's own forwarder and settings when an update never becomes ready", async () => {
  const root = process.env.PHREN_BRIDGE_HOME!;
  const live = { value: "0.2.13" };
  liveVersion(live);
  await install("0.2.13");
  await oldVersions();
  const versionsBefore = await versionNames();
  vi.mocked(console.log).mockClear();
  await writeFile(path.join(root, "versions/0.2.13/claude-hook.mjs"), "// 0.2.13's forwarder\n");
  const before = await readFile(claudeSettings(), "utf8");
  expect(String(await install("0.2.14").catch((failure: Error) => failure))).toContain("did not become ready");
  expect(await readlink(path.join(root, "current"))).toBe(path.join("versions", "0.2.13"));
  expect(await readFile(path.join(root, "current/claude-hook.mjs"), "utf8")).toBe("// 0.2.13's forwarder\n");
  expect(await readFile(claudeSettings(), "utf8")).toBe(before);
  expect(JSON.parse(before).hooks.Stop).toEqual([{ hooks: [{ type: "command", command: forwarder(), timeout: 15 }] }]);
  expect(await versionNames()).toEqual([...versionsBefore, "0.2.14"].sort());
  expect(vi.mocked(console.log).mock.calls.flat().join("\n")).not.toContain("Hook versions:");
});

it.skipIf(process.platform === "win32")("points Claude back at the bundle when rolling back to a version without the forwarder, and forward again", async () => {
  const root = process.env.PHREN_BRIDGE_HOME!;
  const live = { value: "0.2.13" };
  liveVersion(live);
  await install("0.2.13");
  // A release from before the forwarder ships only its bundle.
  await unlink(path.join(root, "versions/0.2.13/claude-hook.mjs"));
  live.value = "0.2.14";
  await install("0.2.14");
  expect(JSON.stringify(JSON.parse(await readFile(claudeSettings(), "utf8")).hooks.Stop)).toContain("claude-hook.mjs");
  const { rollback } = await import("./install.js");
  live.value = "0.2.13";
  await rollback();
  const bundle = `${quoted(process.execPath)} ${quoted(path.join(root, "current/bridge-hook.mjs"))} hook claude`;
  let hooks = JSON.parse(await readFile(claudeSettings(), "utf8")).hooks;
  expect(hooks.Stop).toEqual([{ hooks: [{ type: "command", command: bundle, timeout: 15 }] }]);
  expect(JSON.stringify(hooks)).not.toContain("claude-hook.mjs");
  live.value = "0.2.14";
  await rollback();
  hooks = JSON.parse(await readFile(claudeSettings(), "utf8")).hooks;
  expect(hooks.Stop).toEqual([{ hooks: [{ type: "command", command: forwarder(), timeout: 15 }] }]);
  expect(await readFile(path.join(root, "current/claude-hook.mjs"), "utf8")).toContain("Installed by Phren Hook");
});

it.skipIf(process.platform === "win32")("replaces the OpenCode plugin copies it wrote and leaves a user's own copy alone", () => {
  const shipped = `${OPENCODE_PLUGIN_MARKER} and replaced on every update.\nexport const v = 2;\n`;
  expect(opencodePluginNeedsWrite(undefined, shipped)).toBe(true);
  expect(opencodePluginNeedsWrite(shipped, shipped)).toBe(false);
  expect(opencodePluginNeedsWrite(`${OPENCODE_PLUGIN_MARKER} and replaced on every update.\nexport const v = 1;\n`, shipped)).toBe(true);
  expect(opencodePluginNeedsWrite("export const mine = true;\n", shipped)).toBe(false);
});

it.skipIf(process.platform === "win32")("bootstraps into gui/<uid> when someone is logged in at the screen", async () => {
  const uid = process.getuid!();
  await install("0.2.14");
  const calls = state.exec.mock.calls.filter(([file]) => file === "launchctl").map(([, args]) => (args as string[]).slice(0, 2).join(" "));
  expect(calls).toEqual([`bootout gui/${uid}/com.phren.hook`, `bootout user/${uid}/com.phren.hook`, `print gui/${uid}`,
    `bootstrap gui/${uid}`, `kickstart gui/${uid}/com.phren.hook`]);
});

it.skipIf(process.platform === "win32")("rebootstraps when the first kickstart fails and the old Hook still answers", async () => {
  const uid = process.getuid!();
  let bootstraps = 0;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => {
    queueMicrotask(callback); return {} as NodeJS.Timeout;
  }) as typeof setTimeout);
  state.exec.mockImplementation(async (file: string, args: string[]) => {
    if (file === "launchctl" && args[0] === "bootstrap") bootstraps++;
    if (file === "launchctl" && args[0] === "kickstart" && bootstraps === 1) {
      throw Object.assign(new Error("kickstart failed"), { stderr: "Could not kickstart service\n" });
    }
    return { stdout: "", stderr: "" };
  });
  state.health.mockImplementation(async () => ({ version: bootstraps === 1 ? "0.2.13" : "0.2.14" }));

  await install("0.2.14");
  expect(bootstraps).toBe(2);
  const calls = state.exec.mock.calls.filter(([file]) => file === "launchctl").map(([, args]) => (args as string[]).slice(0, 2).join(" "));
  expect(calls).toEqual([`bootout gui/${uid}/com.phren.hook`, `bootout user/${uid}/com.phren.hook`, `print gui/${uid}`,
    `bootstrap gui/${uid}`, `kickstart gui/${uid}/com.phren.hook`, `bootout gui/${uid}/com.phren.hook`,
    `bootout user/${uid}/com.phren.hook`, `print gui/${uid}`, `bootstrap gui/${uid}`, `kickstart gui/${uid}/com.phren.hook`]);
  expect(state.health).toHaveBeenCalled();
  expect(JSON.parse(await readFile(path.join(process.env.PHREN_BRIDGE_HOME!, "installed.json"), "utf8")).version).toBe("0.2.14");
});

it.skipIf(process.platform === "win32")("reports a failed kickstart only after both launchd starts remain on the old version", async () => {
  let bootstraps = 0;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => {
    queueMicrotask(callback); return {} as NodeJS.Timeout;
  }) as typeof setTimeout);
  state.exec.mockImplementation(async (file: string, args: string[]) => {
    if (file === "launchctl" && args[0] === "bootstrap") bootstraps++;
    if (file === "launchctl" && args[0] === "kickstart") {
      throw Object.assign(new Error("kickstart failed"), { stderr: "Could not kickstart service\n" });
    }
    return { stdout: "", stderr: "" };
  });
  state.health.mockResolvedValue({ version: "0.2.13" });

  const error = await install("0.2.14").catch((failure: Error) => failure);
  expect(String(error)).toContain("Phren Hook 0.2.14 did not become ready after two launchd starts");
  expect(String(error)).toContain("Last launchctl kickstart error: Could not kickstart service");
  expect(bootstraps).toBe(2);
});

it.skipIf(process.platform === "win32")("falls back to user/<uid> over an SSH login with no GUI session and says how to move it", async () => {
  const uid = process.getuid!();
  state.exec.mockImplementation(async (file: string, args: string[]) => {
    if (file === "launchctl" && args[0] === "print") throw Object.assign(new Error("Could not find domain"), { stderr: "Bad request.\n" });
    return { stdout: "", stderr: "" };
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await install("0.2.14");
  expect(state.exec.mock.calls.some(([file, args]) => file === "launchctl" && (args as string[])[0] === "bootstrap" && (args as string[])[1] === `user/${uid}`)).toBe(true);
  expect(log.mock.calls.flat().join("\n")).toContain(`runs in user/${uid}. After a screen login, run phren bridge install again`);
});

it.skipIf(process.platform === "win32")("prints the exact launchctl commands when bootstrap fails", async () => {
  const uid = process.getuid!();
  state.exec.mockImplementation(async (file: string, args: string[]) => {
    if (file === "launchctl" && args[0] === "bootstrap") throw Object.assign(new Error("failed"), { stderr: "Bootstrap failed: 125: Domain does not support specified action\n" });
    return { stdout: "", stderr: "" };
  });
  const error = await install("0.2.14").catch((failure: Error) => failure);
  expect(String(error)).toContain(`launchctl could not start the Phren Hook in gui/${uid}: Bootstrap failed: 125`);
  expect(String(error)).toContain(`launchctl kickstart -k gui/${uid}/com.phren.hook`);
  expect(String(error)).toContain(`launchctl bootstrap gui/${uid} '${path.join(state.home, "Library/LaunchAgents/com.phren.hook.plist")}'`);
});

it.skipIf(process.platform === "win32")("goes on when launchd answers EIO to a bootstrap that loaded the Hook after all", async () => {
  state.exec.mockImplementation(async (file: string, args: string[]) => {
    if (file === "launchctl" && args[0] === "bootstrap") throw Object.assign(new Error("failed"), {
      stderr: "Bootstrap failed: 5: Input/output error\nTry re-running the command as root for richer errors.\n" });
    return { stdout: "", stderr: "" };
  });
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 50 });
  try {
    await install("0.2.14");
  } finally { vi.useRealTimers(); }
  expect(state.exec.mock.calls.some(([file, args]) => file === "launchctl" && (args as string[])[0] === "kickstart")).toBe(true);
});

it.skipIf(process.platform === "win32")("never tells the owner to re-run as root when the Hook did not load", async () => {
  const uid = process.getuid!();
  state.exec.mockImplementation(async (file: string, args: string[]) => {
    if (file === "launchctl" && args[0] === "bootstrap") throw Object.assign(new Error("failed"), {
      stderr: "Bootstrap failed: 5: Input/output error\nTry re-running the command as root for richer errors.\n" });
    if (file === "launchctl" && args[0] === "print" && args[1] === `gui/${uid}/com.phren.hook`) throw Object.assign(new Error("failed"), { stderr: "Could not find service\n" });
    return { stdout: "", stderr: "" };
  });
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 50 });
  const error = await install("0.2.14").catch((failure: Error) => failure).finally(() => vi.useRealTimers());
  expect(String(error)).toContain(`launchctl could not start the Phren Hook in gui/${uid}: Bootstrap failed: 5: Input/output error\nTo start it by hand:`);
  expect(String(error)).not.toMatch(/as root/);
});

it.skipIf(process.platform === "win32")("does not migrate trusted Codex callbacks if rollback cannot save the receipt", async () => {
  const trust = await import("./codex-hook-trust.js");
  const live = { value: "0.2.14" };
  liveVersion(live);
  await install("0.2.13", true);
  await install("0.2.14");
  const root = process.env.PHREN_BRIDGE_HOME!, hooks = path.join(process.env.CODEX_HOME!, "hooks.json");
  const config = path.join(process.env.CODEX_HOME!, "config.toml");
  const old = (await readFile(hooks, "utf8")).replaceAll(quoted(process.execPath), "'/previous/node'");
  await writeFile(hooks, old);
  const group = JSON.parse(old).hooks.SessionStart[0];
  const trusted = `[hooks.state."${hooks}:session_start:0:0"]\ntrusted_hash = "${trust.codexHookHash("SessionStart", group, group.hooks[0])}"\n`;
  await writeFile(config, trusted);
  const migrate = vi.spyOn(trust, "carryCodexHookTrust");
  const rename = fsPromises.rename;
  vi.spyOn(fsPromises, "rename").mockImplementation(async (from, to) => {
    if (to === path.join(root, "installed.json")) throw new Error("receipt blocked");
    return rename(from, to);
  });
  state.health.mockImplementation(async () => ({ version: path.basename(await readlink(path.join(root, "current"))) }));
  await expect(rollback()).rejects.toThrow("receipt blocked");
  expect(migrate).not.toHaveBeenCalled();
  expect(await readFile(hooks, "utf8")).toBe(old);
  expect(await readFile(config, "utf8")).toBe(trusted);
});

it.skipIf(process.platform === "win32").each([false, true])("preserves Claude accounts and restores the managed OpenCode plugin after a late failure (user edit: %s)", async edited => {
  const { clearAccountCaches } = await import("./claude-accounts.js");
  vi.stubEnv("CLAUDE_CONFIG_DIR", "");
  const account = path.join(state.home, ".claude-work/.claude.json");
  const plugin = path.join(state.home, ".config/opencode/plugins/phren-transcript.js");
  const before = OPENCODE_PLUGIN_MARKER + "\n// previous\n";
  const own = '{"mcpServers":{"sample":{"command":"old"}}}';
  await mkdir(path.dirname(account), { recursive: true });
  await mkdir(path.dirname(plugin), { recursive: true });
  await writeFile(path.join(state.home, ".claude.json"), '{"mcpServers":{"sample":{"command":"new"}}}');
  await writeFile(account, own);
  await writeFile(plugin, before);
  clearAccountCaches();
  const keys = path.join(state.home, ".ssh/authorized_keys");
  await mkdir(path.dirname(keys));
  await writeFile(keys, 'restrict,command="/usr/bin/false" ssh-ed25519 AAAA phren-iphone\n');
  const copy = fsPromises.copyFile;
  let updated = false;
  vi.spyOn(fsPromises, "copyFile").mockImplementation(async (from, to) => {
    if (from !== keys) return copy(from, to);
    updated = await readFile(plugin, "utf8") !== before;
    if (edited) await writeFile(plugin, "// user edit");
    throw new Error("backup failed");
  });
  await expect(install("0.2.14")).rejects.toThrow("backup failed");
  expect(updated).toBe(true);
  expect(await readFile(plugin, "utf8")).toBe(edited ? "// user edit" : before);
  expect(await readFile(account, "utf8")).toBe(own);
});

it.skipIf(process.platform === "win32")("keeps the owner's Codex trust when install changes Phren's hook timeouts", async () => {
  const { codexHookHash } = await import("./codex-hook-trust.js");
  const codex = process.env.CODEX_HOME!, hooksFile = path.join(codex, "hooks.json");
  const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
  const command = `${quote(process.execPath)} ${quote(path.join(process.env.PHREN_BRIDGE_HOME!, "current/bridge-hook.mjs"))} hook codex`;
  const user = { hooks: [{ type: "command", command: "user-callback" }] };
  const hooks = { SessionStart: [user, { hooks: [{ type: "command", command, timeout: 3 }] }], Stop: [{ hooks: [{ type: "command", command, timeout: 3 }] }] };
  await mkdir(codex, { recursive: true });
  await writeFile(hooksFile, JSON.stringify({ hooks }, null, 2));
  const trusted = (key: string, hash: string) => `[hooks.state."${hooksFile}:${key}"]\ntrusted_hash = "${hash}"\n\n`;
  const config = 'model = "x"\n\n' + trusted("session_start:0:0", codexHookHash("SessionStart", user, user.hooks[0]))
    + trusted("session_start:1:0", codexHookHash("SessionStart", {}, hooks.SessionStart[1].hooks[0])) + "[tui]\n";
  await writeFile(path.join(codex, "config.toml"), config);
  await install("0.2.14", true);
  const after = JSON.parse(await readFile(hooksFile, "utf8")) as { hooks: Record<string, { hooks: Record<string, unknown>[] }[]> };
  const session = after.hooks.SessionStart[1].hooks[0];
  expect(session.timeout).toBe(15);
  const text = await readFile(path.join(codex, "config.toml"), "utf8");
  expect(text).toContain(`trusted_hash = "${codexHookHash("SessionStart", {}, session)}"`);
  // Stop was never trusted, so it still waits for the owner's review.
  expect(text).not.toContain(":stop:");
  expect(text.startsWith('model = "x"\n\n')).toBe(true);
});

const oldNames = ["9.9.9", "0.2.11-security.1", "0.2.13-dev.9", "0.2.12-dev.1"];
const versionNames = () => readdir(path.join(process.env.PHREN_BRIDGE_HOME!, "versions")).then(names => names.sort());
async function oldVersions() {
  for (const [index, name] of oldNames.entries()) {
    const dir = path.join(process.env.PHREN_BRIDGE_HOME!, "versions", name);
    await mkdir(path.join(dir, "nested"), { recursive: true });
    await writeFile(path.join(dir, "nested/payload"), "old bundle");
    // Future, distinct times prove that current is protected independently of recency or semver order.
    const time = new Date(Date.UTC(2040, 0, index + 1));
    await utimes(dir, time, time);
  }
}

it.skipIf(process.platform === "win32").each([true, false])("prunes only after successful install (no service: %s), keeping current and the two most recently staged others", async noService => {
  await oldVersions();
  state.exec.mockImplementation(async (file: string, args: string[]) => {
    if (file === "launchctl" && args[0] === "bootstrap") expect(await versionNames()).toContain("9.9.9");
    return { stdout: "", stderr: "" };
  });
  await install("0.2.14", noService);
  expect(await versionNames()).toEqual(["0.2.12-dev.1", "0.2.13-dev.9", "0.2.14"]);
  expect(vi.mocked(console.log).mock.calls.flat().filter(line => String(line).startsWith("Hook versions:")))
    .toEqual([expect.stringMatching(/^Hook versions: removed 2 version\(s\), freed [1-9]\d* bytes\.$/)]);
});

it.skipIf(process.platform === "win32").each(["start.sh", "Library/LaunchAgents/com.phren.hook.plist", ".config/systemd/user/phren-hook.service"])("keeps an older version referenced by the installed launcher %s", async launcher => {
  await oldVersions();
  const root = process.env.PHREN_BRIDGE_HOME!, file = path.join(launcher === "start.sh" ? root : state.home, launcher);
  await mkdir(path.dirname(file), { recursive: true });
  const program = path.join(root, "versions/9.9.9/bridge-hook.mjs");
  await writeFile(file, launcher.endsWith(".plist")
    ? `<plist><dict><key>ProgramArguments</key><array><string>node</string><string>${program}</string></array></dict></plist>\n`
    : launcher.endsWith(".service") ? `[Service]\nExecStart=node '${program}' serve\n` : `#!/bin/sh\nexec node '${program}' serve\n`);
  await install("0.2.14", true);
  expect(await versionNames()).toEqual(["0.2.12-dev.1", "0.2.13-dev.9", "0.2.14", "9.9.9"]);
  expect((await planHookVersionPrune()).keep["9.9.9"]).toContain(`launch artifact: ${file}`);
});

it.skipIf(process.platform === "win32").each(["activation", "service start", "agent settings"])("does not prune when %s fails", async failure => {
  const root = process.env.PHREN_BRIDGE_HOME!;
  await install("0.2.13", true);
  await oldVersions();
  const before = await versionNames();
  vi.mocked(console.log).mockClear();
  if (failure === "activation") {
    await unlink(path.join(root, "current"));
    await mkdir(path.join(root, "current"));
    state.health.mockImplementation(async () => ({ version: "0.2.13" }));
  } else {
    state.health.mockImplementation(async () => ({ version: path.basename(await readlink(path.join(root, "current"))) }));
    if (failure === "agent settings") await writeFile(claudeSettings(), '{"hooks":{}}');
    let starts = 0;
    state.exec.mockImplementation(async (file: string, args: string[]) => {
      if (file === "launchctl" && args[0] === "bootstrap" && ++starts === 1) {
        if (failure === "service start") throw new Error("service start fixture failure");
        await writeFile(claudeSettings(), '{"changed":"during start"}');
      }
      return { stdout: "", stderr: "" };
    });
  }
  await expect(install("0.2.14")).rejects.toThrow(failure === "service start" ? "service start fixture failure" : failure === "agent settings" ? "Agent settings changed" : /EISDIR|ENOTEMPTY|EEXIST/);
  expect(await versionNames()).toEqual([...before, "0.2.14"].sort());
  if (failure !== "activation") expect(await readlink(path.join(root, "current"))).toBe(path.join("versions", "0.2.13"));
  expect(vi.mocked(console.log).mock.calls.flat().join("\n")).not.toContain("Hook versions:");
});

it.skipIf(process.platform === "win32")("ignores symlinks in versions and does not count or remove their outside contents", async () => {
  await oldVersions();
  const root = process.env.PHREN_BRIDGE_HOME!, outside = path.join(state.home, "outside");
  await mkdir(outside); await writeFile(path.join(outside, "precious"), "keep me");
  await symlink(outside, path.join(root, "versions/outside-link"));
  await install("0.2.14", true);
  expect(await versionNames()).toEqual(["0.2.12-dev.1", "0.2.13-dev.9", "0.2.14", "outside-link"]);
  expect(await readlink(path.join(root, "versions/outside-link"))).toBe(outside);
  expect(await readFile(path.join(outside, "precious"), "utf8")).toBe("keep me");
  expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toMatch(/Hook versions: removed 2 version\(s\), freed [1-9]\d* bytes\./);
});

it.skipIf(process.platform === "win32")("keeps versions when a linked launcher cannot be inspected without following a symlink", async () => {
  await oldVersions();
  const root = process.env.PHREN_BRIDGE_HOME!, outside = path.join(state.home, "outside.sh");
  await writeFile(outside, "#!/bin/sh\nexec node ./versions/9.9.9/bridge-hook.mjs serve\n");
  await symlink(outside, path.join(root, "start.sh"));
  await install("0.2.14", true);
  expect(await versionNames()).toEqual([...oldNames, "0.2.14"].sort());
  expect(await readFile(outside, "utf8")).toContain("exec node");
});

it.skipIf(process.platform === "win32").each(["missing", "broken", "outside"])("deletes nothing when current is %s", async target => {
  await oldVersions();
  const root = process.env.PHREN_BRIDGE_HOME!;
  if (target !== "missing") await symlink(target === "outside" ? state.home : "versions/missing", path.join(root, "current"));
  await pruneHookVersions();
  expect(await versionNames()).toEqual([...oldNames].sort());
});

it.skipIf(process.platform === "win32").each([false, true])("protects the running Hook, keeping everything if its socket cannot identify the version (uncertain: %s)", async uncertain => {
  await oldVersions();
  const socket = path.join(process.env.PHREN_BRIDGE_HOME!, "hook.sock");
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  try {
    if (uncertain) state.health.mockRejectedValue(new Error("unresponsive socket"));
    else state.health.mockResolvedValue({ version: "9.9.9" });
    await install("0.2.14", true);
    expect(state.health).toHaveBeenCalled();
    expect(await versionNames()).toEqual(uncertain ? [...oldNames, "0.2.14"].sort() : ["0.2.12-dev.1", "0.2.13-dev.9", "0.2.14", "9.9.9"]);
    expect(JSON.parse(await readFile(path.join(process.env.PHREN_BRIDGE_HOME!, "installed.json"), "utf8")).version).toBe("0.2.14");
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

it.skipIf(process.platform === "win32")("finishes install and reports partial cleanup when a version cannot be removed", async () => {
  await oldVersions();
  const root = process.env.PHREN_BRIDGE_HOME!;
  state.removeFailure = path.join(root, "versions/9.9.9");
  await install("0.2.14", true);
  expect(await versionNames()).toEqual(["0.2.12-dev.1", "0.2.13-dev.9", "0.2.14", "9.9.9"]);
  expect(JSON.parse(await readFile(path.join(root, "installed.json"), "utf8")).version).toBe("0.2.14");
  expect(vi.mocked(console.log).mock.calls.flat().filter(line => String(line).startsWith("Hook versions:")))
    .toEqual([expect.stringMatching(/^Hook versions: removed 1 version\(s\), freed [1-9]\d* bytes\. Some versions were kept because cleanup could not finish safely\.$/)]);
});

it.skipIf(process.platform === "win32")("ignores unrelated version mentions and never reads private files", async () => {
  await oldVersions();
  const root = process.env.PHREN_BRIDGE_HOME!;
  const unrelated = ["id_ed25519_dispatch", "AuthKey_fixture.p8", "unrelated.txt", "conversation-search.sqlite"];
  for (const file of unrelated) await writeFile(path.join(root, file), "private fixture 9.9.9 versions/9.9.9/bridge-hook.mjs");
  await mkdir(path.join(root, "versions/0.2.14"));
  await symlink("versions/0.2.14", path.join(root, "current"));
  const reads = vi.spyOn(fsPromises, "readFile");
  await pruneHookVersions();
  expect(await versionNames()).toEqual(["0.2.12-dev.1", "0.2.13-dev.9", "0.2.14"]);
  for (const file of unrelated) expect(reads.mock.calls.some(([name]) => name === path.join(root, file))).toBe(false);
  expect(reads.mock.calls.some(([name]) => typeof name === "string" && name.startsWith(path.join(root, "versions") + path.sep))).toBe(false);
});

it.skipIf(process.platform === "win32")("matches complete version path segments rather than bare names or version prefixes", async () => {
  await oldVersions();
  const root = process.env.PHREN_BRIDGE_HOME!;
  const dir = path.join(root, "versions/0.3.9");
  await mkdir(dir); await writeFile(path.join(dir, "payload"), "old bundle");
  await utimes(dir, new Date(0), new Date(0));
  await writeFile(path.join(root, "start.sh"), "#!/bin/sh\n# 9.9.9\nexec node /some/versions/0.3.93/bridge-hook.mjs serve\n");
  await install("0.2.14", true);
  expect(await versionNames()).toEqual(["0.2.12-dev.1", "0.2.13-dev.9", "0.2.14"]);
});

it.skipIf(process.platform === "win32")("keeps the version a rollback goes back to, and leaves the running Hook alone when it is gone", async () => {
  await oldVersions();
  const root = process.env.PHREN_BRIDGE_HOME!;
  await mkdir(path.join(root, "versions/0.2.14"));
  await symlink("versions/0.2.14", path.join(root, "current"));
  await writeFile(path.join(root, "installed.json"), JSON.stringify({ version: "0.2.14", previous: "9.9.9" }));
  await pruneHookVersions();
  expect(await versionNames()).toEqual(["0.2.12-dev.1", "0.2.13-dev.9", "0.2.14", "9.9.9"]);
  await fsPromises.rm(path.join(root, "versions/9.9.9"), { recursive: true });
  const { rollback } = await import("./install.js");
  await expect(rollback()).rejects.toThrow("no longer on this computer");
  expect(await readlink(path.join(root, "current"))).toBe("versions/0.2.14");
});

it.skipIf(process.platform === "win32")("plans keep reasons, deletions and bytes without changing the layout or recursively listing payloads", async () => {
  await oldVersions();
  const root = process.env.PHREN_BRIDGE_HOME!;
  await mkdir(path.join(root, "versions/0.2.14"));
  await symlink("versions/0.2.14", path.join(root, "current"));
  const before = await versionNames();
  const listings = vi.spyOn(fsPromises, "readdir");
  const removals = vi.spyOn(fsPromises, "rm");
  const plan = await planHookVersionPrune();
  expect(await planHookVersionPrune()).toEqual(plan);
  expect(plan.error).toBeUndefined();
  expect(plan.keep).toEqual({
    "0.2.14": ["current"],
    "0.2.12-dev.1": ["one of the two newest other versions by directory mtime"],
    "0.2.13-dev.9": ["one of the two newest other versions by directory mtime"],
  });
  expect(plan.delete.map(entry => entry.version)).toEqual(["0.2.11-security.1", "9.9.9"]);
  expect(plan.bytes).toBeGreaterThan(0);
  expect(removals).not.toHaveBeenCalled();
  expect(listings.mock.calls.every(([file]) => file === path.join(root, "versions"))).toBe(true);
  expect(await versionNames()).toEqual(before);
});

it.each(["stop", "disable", "daemon-reload", "active", "status"])("reports systemd uninstall failure at %s", async failure => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const service = path.join(state.home, ".config/systemd/user/phren-hook.service");
  await mkdir(path.dirname(service), { recursive: true });
  await writeFile(service, "unit");
  state.exec.mockImplementation(async (_file: string, args: string[]) => {
    if (args.includes(failure) || (args.includes("show") && failure === "status")) throw new Error("manager refused");
    return { stdout: `LoadState=loaded\nActiveState=${failure === "active" ? "active" : "inactive"}\n`, stderr: "" };
  });
  await expect(uninstall()).rejects.toThrow(failure === "active" ? /active/ : /manager refused/);
  expect(vi.mocked(console.log).mock.calls.flat().join(" ")).not.toContain("Hook stopped");
  if (failure !== "daemon-reload") expect(await readFile(service, "utf8")).toBe("unit");
});

it.skipIf(process.platform === "win32").each(["refused", "active", "unknown"])("checks both launchd domains and reports %s on uninstall", async failure => {
  liveVersion({ value: "" });
  state.exec.mockImplementation(async (_file: string, args: string[]) => {
    if (args[1].startsWith("gui/")) throw Object.assign(new Error("absent"), { stderr: "Could not find service" });
    if ((failure === "refused" && args[0] === "bootout") || (failure === "unknown" && args[0] === "print")) throw new Error("manager refused");
    return { stdout: "state = running", stderr: "" };
  });
  await expect(uninstall()).rejects.toThrow(failure === "active" ? /still loaded/ : /manager refused/);
  expect(vi.mocked(console.log).mock.calls.flat().join(" ")).not.toContain("Hook stopped");
});

it.skipIf(process.platform === "win32").each(["linux", "darwin"] as const)("accepts a confirmed absent service on %s", async platform => {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  state.exec.mockImplementation(async (file: string, args: string[]) => {
    if (file === "launchctl") throw Object.assign(new Error("absent"), { stderr: "Could not find service" });
    if (args.includes("stop")) throw Object.assign(new Error("absent"), { stderr: "Unit phren-hook.service not loaded." });
    return { stdout: "LoadState=not-found\nActiveState=inactive\n", stderr: "" };
  });
  await uninstall();
  expect(state.exec.mock.calls.some(([, args]) => args.includes(platform === "linux" ? "show" : "print"))).toBe(true);
  expect(vi.mocked(console.log).mock.calls.flat().join(" ")).toContain("Hook stopped");
});

it.skipIf(process.platform === "win32")("switches viewing the screen off on uninstall and names the command that removes the setting", async () => {
  state.exec.mockRejectedValue(Object.assign(new Error("absent"), { stderr: "Could not find service" }));
  // This user stands in for root.
  const top = path.join(state.home, "library");
  await mkdir(top, { mode: 0o755 });
  const place: PolicyPlace = { file: path.join(top, "screen.json"), owner: process.getuid!(), top, uid: process.getuid!() };
  await writeFile(place.file, JSON.stringify(newScreenPolicy([{ key: Buffer.alloc(32, 1).toString("base64"), name: "Sample phone" }], place)), { mode: 0o644 });
  expect(await activeScreenPolicy(place)).toBeDefined();
  await uninstall(place);
  expect(await activeScreenPolicy(place)).toBeUndefined();
  expect(vi.mocked(console.log).mock.calls.flat().join(" ")).toContain("phren screen off");
});

it("checks systemd before changing files and explains rollback on a fresh machine", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  state.exec.mockRejectedValue(new Error("spawn systemctl ENOENT"));
  await expect(install("0.2.14")).rejects.toThrow(/systemd user manager.*--no-service/);
  await expect(stat(process.env.PHREN_BRIDGE_HOME!)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(rollback()).rejects.toThrow(/No Phren Hook installation/);
});

it.skipIf(process.platform === "win32").each([false, true])("recovers rollback after death at activation (reinstall %s)", async reinstall => {
  const root = process.env.PHREN_BRIDGE_HOME!;
  const receipt = path.join(root, "installed.json");
  const live = { value: "0.2.13" };
  liveVersion(live);
  await install(live.value);
  const before = await readFile(receipt);
  live.value = "0.2.14";
  await install(live.value);
  // Recreate the disk boundary after current switched but before the final receipt.
  await writeFile(receipt, before);
  await writeFile(path.join(root, "pending.json"), JSON.stringify({ version: live.value, previous: "0.2.13" }));
  if (reinstall) await install(live.value);
  live.value = "0.2.13";
  await rollback();
  expect(path.basename(await readlink(path.join(root, "current")))).toBe(live.value);
  expect(JSON.parse(await readFile(receipt, "utf8")).version).toBe(live.value);
});

it.skipIf(process.platform === "win32")("uninstalls a service-free Hook without systemctl", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  await mkdir(path.dirname(claudeSettings()), { recursive: true });
  await writeFile(claudeSettings(), JSON.stringify({ theme: "light" }));
  await install("0.2.14", true);
  state.exec.mockRejectedValue(Object.assign(new Error("spawn systemctl ENOENT"), { code: "ENOENT" }));
  await uninstall();
  const settings = await readFile(claudeSettings(), "utf8");
  expect(JSON.parse(settings).theme).toBe("light");
  expect(settings).not.toContain("claude-hook.mjs");
  await expect(stat(path.join(process.env.PHREN_BRIDGE_HOME!, "askpass"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(path.join(state.home, ".config/opencode/plugins/phren-transcript.js"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(process.platform === "win32")("rolls back a service-free Hook without service commands", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  await install("0.2.13", true);
  await install("0.2.14", true);
  state.exec.mockClear().mockRejectedValue(new Error("spawn systemctl ENOENT"));
  await rollback();
  expect(state.exec).not.toHaveBeenCalled();
  expect(path.basename(await readlink(path.join(process.env.PHREN_BRIDGE_HOME!, "current")))).toBe("0.2.13");
});

it.skipIf(process.platform === "win32")("bounds a stalled systemctl stop and releases the install lock", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const { execFile } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  state.exec.mockImplementation(async (file: string, args: string[], options?: { timeout?: number; killSignal?: NodeJS.Signals }) => {
    if (file === "systemctl" && args.includes("stop")) {
      // Scale down the supplied deadline. Without one the fixture exits on its own.
      const timeout = options?.timeout && options.timeout <= 30_000 ? 100 : 0;
      return promisify(execFile)(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], { ...options, timeout });
    }
    return { stdout: "", stderr: "" };
  });
  await expect(install("0.2.14", false, true)).rejects.toThrow(/systemctl.*stop.*timed out/i);
  await install("0.2.14", true);
});

it.skipIf(process.platform === "win32").each(["linux", "darwin"] as const)("retains managed service across --no-service updates on %s", async platform => {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  await install("0.2.14");
  await install("0.2.15", true);
  state.health.mockClear();
  await rollback();
  expect.soft(state.health).toHaveBeenCalled();
  state.exec.mockImplementation(async (command: string, args: string[]) => {
    if (command === "launchctl" && args[0] === "print") throw Object.assign(new Error("absent"), { stderr: "Could not find service" });
    return { stdout: "LoadState=loaded\nActiveState=inactive", stderr: "" };
  });
  await uninstall();
  const file = platform === "linux" ? ".config/systemd/user/phren-hook.service" : "Library/LaunchAgents/com.phren.hook.plist";
  await expect(stat(path.join(state.home, file))).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(process.platform === "win32").each([false, true])("disables a service-free Hook without systemctl (legacy: %s)", async legacy => {
  const { reconcileModuleHooks } = await import("./install.js");
  const { initializeModules, setModuleEnabled } = await import("../modules/config.js");
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const store = process.env.PHREN_PATH!;
  initializeModules(store);
  setModuleEnabled(store, "hook", true);
  await install("0.2.14", true);
  if (legacy) {
    const file = path.join(process.env.PHREN_BRIDGE_HOME!, "installed.json");
    const receipt = JSON.parse(await readFile(file, "utf8"));
    delete receipt.noService;
    await writeFile(file, JSON.stringify(receipt));
  }
  setModuleEnabled(store, "hook", false);
  state.exec.mockClear().mockRejectedValue(new Error("spawn systemctl ENOENT"));
  await reconcileModuleHooks(store);
  expect(state.exec).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32").each(["indented", "entities", "numeric", "unknown", "foreign"])("checks %s plist ownership on uninstall", async format => {
  await install("0.2.14");
  const file = path.join(state.home, "Library/LaunchAgents/com.phren.hook.plist");
  const xml = await readFile(file, "utf8");
  let formatted = xml.replaceAll("><", ">\n  <");
  if (format === "entities") formatted = xml.replaceAll("'", "&apos;");
  if (format === "numeric") formatted = formatted.replaceAll("'s", "&#39;&#x73;");
  if (format === "unknown") formatted = xml.replace(/<key>PHREN_BRIDGE_HOME<\/key><string>.*?<\/string>/, "<key>PHREN_BRIDGE_HOME</key><false/>");
  if (format === "foreign") formatted = formatted.replaceAll("bridge's folder", "another&apos;s folder");
  await writeFile(file, formatted);
  state.exec.mockImplementation(async (command: string, args: string[]) => {
    if (command === "launchctl" && args[0] === "print") throw Object.assign(new Error("absent"), { stderr: "Could not find service" });
    return { stdout: "", stderr: "" };
  });
  await uninstall();
  if (format === "foreign") expect(await readFile(file, "utf8")).toBe(formatted);
  else await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(process.platform === "win32").each(["linux", "darwin"] as const)("leaves another Hook's service installed on %s", async platform => {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  await install("0.2.14");
  const file = path.join(state.home, platform === "linux" ? ".config/systemd/user/phren-hook.service" : "Library/LaunchAgents/com.phren.hook.plist");
  const original = await readFile(file, "utf8");
  const second = path.join(state.home, "second");
  vi.stubEnv("PHREN_BRIDGE_HOME", second);
  await install("0.2.15", true);
  expect.soft(JSON.parse(await readFile(path.join(second, "installed.json"), "utf8")).noService).toBe(true);
  state.exec.mockClear();
  await uninstall();
  expect(state.exec).not.toHaveBeenCalled();
  expect(await readFile(file, "utf8")).toBe(original);
});
