import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adapters, createJob, launch, swiftBuildCount } from "../fanout/launcher.js";
import { compileCli } from "../../../../scripts/compile-cli.mjs";
import { runHeavy } from "../heavy/command.js";
import { initTestPhrenRoot, makeTempDir } from "../test-helpers.js";

const platform = process.platform;
let tmp: ReturnType<typeof makeTempDir>;
let bin: string;
let log: string;

function script(name: string, content: string) {
  fs.writeFileSync(path.join(bin, name), content, { mode: 0o755 });
}

// Real batch launchers on Windows. Elsewhere stand in for where.exe and
// cmd.exe, checking the raw quoting before forwarding to a fixture.
beforeEach(() => {
  tmp = makeTempDir("sample checkout ");
  bin = path.join(tmp.path, "tool bin");
  fs.mkdirSync(bin);
  log = path.join(tmp.path, "calls");
  vi.stubEnv("HOME", tmp.path);
  vi.stubEnv("USERPROFILE", tmp.path);
  vi.stubEnv("XDG_CONFIG_HOME", tmp.path);
  vi.stubEnv("PHREN_SLOTS_DIR", path.join(tmp.path, "slots"));
  vi.stubEnv("PHREN_FLEET_TICKET", undefined);
  vi.stubEnv("LOG", log);
  vi.stubEnv("PATH", platform === "win32" ? bin + ";" + path.join(process.env.SystemRoot!, "System32") : bin);
  if (platform !== "win32") {
    script("where.exe", '#!/bin/sh\nif [ -f "$PATH/$1.exe" ]; then echo "$PATH/$1.exe"; else printf "%s\\n" "$PATH/$1" "$PATH/$1.cmd"; fi\n');
    script("cmd.exe", `#!${process.execPath}
const [d,v,s,c,line] = process.argv.slice(2);
if ([d,v,s,c].join(" ") !== "/d /v:off /s /c" || !line.startsWith('""') || !line.endsWith('""')) process.exit(98);
const [command,...args] = line.slice(2,-2).split('" "').map(arg => arg.replaceAll('""', '"'));
const run = require("node:child_process").spawnSync(command,args,{stdio:"inherit",timeout:5000});
process.exit(run.status ?? 99);
`);
    vi.stubEnv("ComSpec", path.join(bin, "cmd.exe"));
    Object.defineProperty(process, "platform", { value: "win32" });
  }
});

afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.unstubAllEnvs();
  tmp.cleanup();
});

function batch(name: string, win: string, posix: string) {
  script(name + ".cmd", platform === "win32" ? "@echo off\r\n" + win.replace(/\n/g, "\r\n") + "\r\n" : "#!/bin/sh\n" + posix + "\n");
}

it.each(["native", "batch"])("launches a %s provider with no ps or nice", async kind => {
  const provider = path.join(bin, "provider.cjs");
  fs.writeFileSync(provider, "process.stdin.pipe(process.stdout)");
  if (kind === "native") {
    const exe = path.join(bin, "codex.exe");
    if (platform === "win32") fs.copyFileSync(process.execPath, exe);
    else fs.symlinkSync(process.execPath, exe);
  } else {
    batch("codex", `"${process.execPath}" "%~dp0provider.cjs" %*`, `exec "${process.execPath}" "$PATH/provider.cjs" "$@"`);
  }
  const options = { store: tmp.path, provider: "codex" as const, model: "sample", label: "demo", worktree: tmp.path,
    prompt: "swift sample\n", reason: "demo", signal: AbortSignal.timeout(8000) };
  const reservation = createJob(options, {});
  const saved = adapters.codex;
  if (kind === "native") adapters.codex = { ...saved, argv: () => [provider] };
  try {
    expect(swiftBuildCount()).toBe(0);
    expect(await launch(options, reservation)).toBe(0);
    expect(fs.readFileSync(path.join(reservation.job, "events.jsonl"), "utf8")).toBe(options.prompt);
  } finally { adapters.codex = saved; }
});

it("runs a queued pnpm.cmd with a spaced argument and returns its exit status", async () => {
  script("record.cjs", 'require("node:fs").writeFileSync(process.env.LOG, JSON.stringify(process.argv.slice(2))); process.exitCode = 7;');
  batch("pnpm", `"${process.execPath}" "%~dp0record.cjs" %*`, `exec "${process.execPath}" "$PATH/record.cjs" "$@"`);
  const args = ["test", "two words", "sample & other", 'a "quoted" value', ""];
  expect(await runHeavy(["--timeout", "0.1", "--", "pnpm", ...args])).toBe(7);
  expect(JSON.parse(fs.readFileSync(log, "utf8"))).toEqual(args);
});

it.each([false, true])("removes managed Windows wrappers and reports failed discovery (failure: %s)", fail => {
  const home = tmp.path;
  const store = path.join(home, ".phren");
  const local = path.join(home, ".local", "bin");
  const global = path.join(home, "global");
  fs.mkdirSync(path.join(global, "@phren", "cli"), { recursive: true });
  fs.mkdirSync(store);
  initTestPhrenRoot(store);
  fs.mkdirSync(local, { recursive: true });
  for (const tool of ["copilot", "cursor", "codex", "phren"]) {
    fs.writeFileSync(path.join(local, tool + ".cmd"), 'set "PHREN_PATH=sample"\r\n' +
      (tool === "phren" ? "rem PHREN_CLI_WRAPPER managed by phren" : 'set "REAL_BIN=C:\\sample\\' + tool + '.exe"\r\nset "PHREN_HOOK_TOOL=' + tool + '"\r\nnode sample hook-session-start\r\nnode sample hook-stop'));
  }
  fs.writeFileSync(path.join(local, "codex"), "unrelated");
  batch("npm", fail ? "exit /b 2" : 'if "%~1"=="root" (echo %FAKE_ROOT%) else (echo npm %~1 %~2 %~3>>"%LOG%")',
    fail ? "exit 2" : 'if [ "$1" = root ]; then echo "$FAKE_ROOT"; else echo npm "$@" >>"$LOG"; fi');
  batch("code", fail ? "exit /b 2" : 'if "%~1"=="--list-extensions" (echo alaarab.phren-vscode) else (echo code %~1 %~2>>"%LOG%")',
    fail ? "exit 2" : 'if [ "$1" = --list-extensions ]; then echo alaarab.phren-vscode; else echo code "$@" >>"$LOG"; fi');
  // No inherited config directories, npm prefix, or executable search path.
  const uninstall = new URL("../init/init-uninstall.ts", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    `import {runUninstall} from "${uninstall}"; process.chdir(process.env.HOME); Object.defineProperty(process,"platform",{value:"win32"}); await runUninstall({yes:true});`],
    { cwd: fileURLToPath(new URL("../../../../", import.meta.url)), timeout: 20000, encoding: "utf8",
      env: { HOME: home, USERPROFILE: home, PHREN_PATH: store, PATH: process.env.PATH, LOG: log, FAKE_ROOT: global,
        npm_config_prefix: global, TEMP: home, TMP: home, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: ".EXE;.CMD;.BAT" } });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(fs.existsSync(store)).toBe(false);
  expect(fs.readdirSync(local)).toEqual(["codex"]);
  if (fail) {
    expect(result.stdout).toContain("could not check the global npm package");
    expect(result.stdout).toContain("could not list VS Code extensions");
  } else {
    expect(fs.readFileSync(log, "utf8").trim().split(/\r?\n/)).toEqual([
      "npm uninstall -g @phren/cli", "code --uninstall-extension alaarab.phren-vscode",
    ]);
  }
}, 25_000);

it("passes exact argv to TypeScript, pnpm and electron-builder in a spaced checkout", () => {
  const root = fs.realpathSync(tmp.path);
  const desktop = path.join(root, "packages/desktop");
  const stage = path.join(desktop, ".stage");
  const file = (relative: string, content = "") => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  const capture = 'require("node:fs").appendFileSync(process.env.LOG, JSON.stringify(process.argv.slice(2)) + "\\n");';
  file("node_modules/typescript/package.json", '{"bin":{"tsc":"bin/tsc"}}');
  file("node_modules/typescript/bin/tsc", capture);
  const cli = path.join(root, "packages/cli");
  const out = path.join(cli, "build output");
  compileCli(root, out);
  file("package.json", '{"type":"module"}');
  file("packages/desktop/package.json", '{"version":"9.8.7"}');
  file("packages/desktop/CHANGELOG.md", "## [9.8.7] - 2026-01-02\n\n### Fixed\n\n- **One** fix in `code`.\n- Another.\n\n## [9.8.6] - 2026-01-01\n\n- Older.\n");
  file("packages/desktop/dist/src/main.js");
  file("packages/desktop-kit/dist/index.js");
  file("packages/cli/dist/memory-ui-graph.runtime.js");
  file("node_modules/electron/package.json", '{"version":"1.2.3"}');
  file("node_modules/electron-builder/package.json", '{"type":"commonjs"}');
  file("node_modules/electron-builder/cli.js", capture);
  // The real `pnpm deploy` creates the folder it is given last.
  file("tool bin/pnpm.cjs", `${capture} require("node:fs").mkdirSync(process.argv.at(-1), { recursive: true });`);
  batch("pnpm", `"${process.execPath}" "%~dp0pnpm.cjs" %*`, `exec "${process.execPath}" "$PATH/pnpm.cjs" "$@"`);
  const source = (name: string) => fs.readFileSync(new URL("../../../../" + name, import.meta.url), "utf8");
  file("packages/desktop/scripts/package.mjs", source("packages/desktop/scripts/package.mjs"));
  file("packages/cli/dist/process-launch.js", stripTypeScriptTypes(source("packages/cli/src/process-launch.ts")));
  const run = spawnSync(process.execPath, ["scripts/package.mjs", "--sample", "two words"], {
    cwd: desktop, encoding: "utf8", timeout: 15000,
    env: { ...process.env, npm_execpath: platform === "win32" ? "" : path.join(bin, "pnpm.cjs"), CSC_LINK: "", CSC_NAME: "" },
  });
  expect(run.error).toBeUndefined();
  expect(run.status, run.stderr).toBe(0);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(calls).toEqual([
    ["-p", path.join(cli, "tsconfig.json"), "--outDir", out],
    ["--filter", "@phren/desktop", "deploy", "--prod", "--config.node-linker=hoisted", stage],
    ["--projectDir", stage, "--config", path.join(desktop, "electron-builder.yml"), "-c.electronVersion=1.2.3",
      "-c.directories.output=" + path.join(desktop, "release"), "-c.directories.buildResources=" + path.join(desktop, "build"),
      "-c.releaseInfo.releaseNotesFile=" + path.join(stage, "release-notes.md"), "--publish", "never", "-c.mac.identity=-", "--sample", "two words"],
  ]);
  expect(fs.readFileSync(path.join(stage, "release-notes.md"), "utf8")).toBe("- One fix in code.\n- Another.\n");
}, 25_000);
