import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-helpers.js";

const temps: Array<ReturnType<typeof makeTempDir>> = [];
function tempDir(prefix: string): string {
  const temp = makeTempDir(prefix);
  temps.push(temp);
  // macOS temp paths sit behind /var -> /private/var; the loader reports real paths.
  return fs.realpathSync(temp.path);
}
afterEach(() => {
  for (const temp of temps.splice(0)) temp.cleanup();
  vi.doUnmock("./code-package.js");
  vi.resetModules();
});

const moduleSource = fileURLToPath(new URL("../../dist/modules/code-package.js", import.meta.url));

/** A fake @phren/code that exports a distinct marker from its entry point. */
function writePackage(directory: string, marker: string): void {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: "@phren/code", type: "module", exports: { ".": "./index.mjs" } }));
  fs.writeFileSync(path.join(directory, "index.mjs"), `export const marker = ${JSON.stringify(marker)};\n`);
}

function writeWorkspacePackage(directory: string, marker?: string): void {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({
    name: "@phren/code", type: "module", exports: { ".": { types: "./dist/code/src/index.d.ts", default: "./dist/code/src/index.js" } },
  }));
  if (marker) {
    const entry = path.join(directory, "dist", "code", "src", "index.js");
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, `export const marker = ${JSON.stringify(marker)};\n`);
  }
}

function copyModule(directory: string): string {
  fs.mkdirSync(directory, { recursive: true });
  const module = path.join(directory, "code-package.mjs");
  fs.copyFileSync(moduleSource, module);
  return module;
}

/** Run the copied module in a clean process whose PATH has no real npm. */
function run(module: string, script: string, env: NodeJS.ProcessEnv): string {
  return execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8", timeout: 15_000, env,
  });
}

/** A fake npm in `directory` that runs `source` as a Node module: an `npm`
 * shell script on POSIX, an `npm.cmd` batch file on Windows. */
function writeNpm(directory: string, source: string): void {
  fs.mkdirSync(directory, { recursive: true });
  const script = path.join(directory, "npm-stub.mjs");
  fs.writeFileSync(script, source);
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(directory, "npm.cmd"), `@"${process.execPath}" "${script}" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(directory, "npm"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o700 });
  }
}

/** A PATH with no npm on it, whatever the machine has installed: only sh, env and node. */
const NO_NPM_PATH = process.platform === "win32" ? path.join(path.parse(process.cwd()).root, "phren-no-npm") : makeTempDir("phren-no-npm-").path;
if (process.platform !== "win32") {
  for (const program of ["/bin/sh", "/usr/bin/env"]) fs.symlinkSync(program, path.join(NO_NPM_PATH, path.basename(program)));
  fs.symlinkSync(process.execPath, path.join(NO_NPM_PATH, "node"));
  afterAll(() => fs.rmSync(NO_NPM_PATH, { recursive: true, force: true }));
}

function baseEnv(home: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  // A failing npm shadows any real install when a test does not supply one.
  writeNpm(path.join(home, "bin"), "process.exit(1);\n");
  // Windows spells it Path and matches names case-insensitively: drop every
  // spelling so the child sees only the PATH set here.
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
  Object.assign(env, { HOME: home, USERPROFILE: home, PATH: path.join(home, "bin") });
  delete env.PHREN_CODE_PACKAGE; delete env.PHREN_PATH; delete env.PHREN_BRIDGE_HOME;
  return { ...env, ...overrides };
}

const LOAD_SCRIPT = (module: string, store?: string) => `const code = await import(${JSON.stringify(pathToFileURL(module).href)});
const loaded = await code.loadCodePackage(${store === undefined ? "" : JSON.stringify(store)});
console.log(JSON.stringify({ marker: loaded?.marker, from: code.loadedFrom() }));`;

it("keeps every npm off the no-npm PATH", () => {
  const names = NO_NPM_PATH.split(path.delimiter).flatMap(directory => fs.existsSync(directory) ? fs.readdirSync(directory) : []);
  expect(names.filter(name => /^npm(\.|$)/i.test(name))).toEqual([]);
});

it("resolves PHREN_CODE_PACKAGE first", () => {
  const root = tempDir("code-env-");
  const directory = path.join(root, "pkg"); writePackage(directory, "env");
  const module = copyModule(path.join(root, "modules"));
  const output = run(module, LOAD_SCRIPT(module), baseEnv(path.join(root, "home"), { PHREN_CODE_PACKAGE: directory }));
  expect(JSON.parse(output)).toEqual({ marker: "env", from: directory });
});

it("falls back to the bridge node_modules", () => {
  const root = tempDir("code-bridge-");
  const bridge = path.join(root, "bridge");
  writePackage(path.join(bridge, "node_modules", "@phren", "code"), "bridge");
  const module = copyModule(path.join(root, "modules"));
  const output = run(module, LOAD_SCRIPT(module), baseEnv(path.join(root, "home"), { PHREN_BRIDGE_HOME: bridge }));
  expect(JSON.parse(output)).toEqual({ marker: "bridge", from: path.join(bridge, "node_modules", "@phren", "code") });
});

it("falls back to the store runtime packages", () => {
  const root = tempDir("code-store-");
  const store = path.join(root, "store");
  writePackage(path.join(store, ".runtime", "packages", "node_modules", "@phren", "code"), "store");
  const module = copyModule(path.join(root, "modules"));
  const output = run(module, LOAD_SCRIPT(module, store), baseEnv(path.join(root, "home")));
  expect(JSON.parse(output)).toEqual({ marker: "store", from: path.join(store, ".runtime", "packages", "node_modules", "@phren", "code") });
});

it("loads the built workspace sibling from a source checkout without a node_modules link", () => {
  const root = tempDir("code-source-hook-");
  const workspace = path.join(root, "packages", "code");
  writeWorkspacePackage(workspace, "workspace");
  const module = copyModule(path.join(root, "packages", "cli", "dist", "modules"));
  const output = run(module, LOAD_SCRIPT(module), baseEnv(path.join(root, "home")));
  expect(JSON.parse(output)).toEqual({ marker: "workspace", from: workspace });
});

it("reports the exact build command when a source checkout has no code entry", () => {
  const root = tempDir("code-unbuilt-hook-");
  writeWorkspacePackage(path.join(root, "packages", "code"));
  const module = copyModule(path.join(root, "packages", "cli", "dist", "modules"));
  const output = run(module, `const code = await import(${JSON.stringify(pathToFileURL(module).href)});
const loaded = await code.loadCodePackage();
console.log(JSON.stringify({ loaded: Boolean(loaded), hint: code.codePackageHint() }));`, baseEnv(path.join(root, "home")));
  expect(JSON.parse(output)).toEqual({
    loaded: false,
    hint: `phren code needs @phren/code: run phren modules enable code. @phren/code at ${path.join(root, "packages", "code")} has no built entry. From the source checkout root run: pnpm --filter @phren/code build`,
  });
});

it("reports an unbuilt workspace linked into a copied Hook's store", () => {
  const root = tempDir("code-unbuilt-installed-hook-");
  const workspace = path.join(root, "checkout", "packages", "code");
  writeWorkspacePackage(workspace);
  const store = path.join(root, "store");
  const linked = path.join(store, ".runtime", "packages", "node_modules", "@phren", "code");
  fs.mkdirSync(path.dirname(linked), { recursive: true });
  fs.symlinkSync(workspace, linked, "junction");
  const module = copyModule(path.join(root, "bridge", "versions", "0.3.10"));
  const output = run(module, `const code = await import(${JSON.stringify(pathToFileURL(module).href)});
const loaded = await code.loadCodePackage(${JSON.stringify(store)});
console.log(JSON.stringify({ loaded: Boolean(loaded), hint: code.codePackageHint(${JSON.stringify(store)}) }));`, baseEnv(path.join(root, "home")));
  expect(JSON.parse(output)).toEqual({
    loaded: false,
    hint: `phren code needs @phren/code: run phren modules enable code. @phren/code at ${linked} has no built entry. From the source checkout root run: pnpm --filter @phren/code build`,
  });
});

it("imports the bare specifier from an ancestor node_modules", () => {
  const root = tempDir("code-plain-");
  writePackage(path.join(root, "node_modules", "@phren", "code"), "plain");
  const module = copyModule(path.join(root, "modules"));
  const output = run(module, LOAD_SCRIPT(module), baseEnv(path.join(root, "home")));
  expect(JSON.parse(output)).toEqual({ marker: "plain", from: "@phren/code" });
});

it("finds a global npm install through the mise shims PATH", () => {
  const root = tempDir("code-global-");
  const home = path.join(root, "home");
  const shims = path.join(home, ".local", "share", "mise", "shims");
  const globalRoot = path.join(root, "global");
  writeNpm(shims, `console.log(${JSON.stringify(globalRoot)});\n`);
  writePackage(path.join(globalRoot, "@phren", "code"), "global");
  const module = copyModule(path.join(root, "modules"));
  const output = run(module, LOAD_SCRIPT(module), baseEnv(home, { PATH: NO_NPM_PATH, FAKE_GLOBAL_ROOT: globalRoot }));
  expect(JSON.parse(output)).toEqual({ marker: "global", from: path.join(globalRoot, "@phren", "code") });
});

it("asks npm for its global folder once, and still finds a copy installed there later", () => {
  const root = tempDir("code-once-");
  const home = path.join(root, "home");
  const globalRoot = path.join(root, "global"), calls = path.join(root, "calls");
  writeNpm(path.join(home, ".local", "share", "mise", "shims"),
    `import * as fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(calls)}, "x");\nconsole.log(${JSON.stringify(globalRoot)});\n`);
  const later = path.join(root, "later");
  writePackage(later, "later");
  const module = copyModule(path.join(root, "modules"));
  const output = run(module, `import * as fs from "node:fs";
const code = await import(${JSON.stringify(pathToFileURL(module).href)});
const missing = [await code.loadCodePackage(), await code.loadCodePackage()].map(value => value === undefined);
fs.cpSync(${JSON.stringify(later)}, ${JSON.stringify(path.join(globalRoot, "@phren", "code"))}, { recursive: true });
console.log(JSON.stringify({ missing, marker: (await code.loadCodePackage())?.marker }));`, baseEnv(home, { PATH: NO_NPM_PATH }));
  expect(JSON.parse(output)).toEqual({ missing: [true, true], marker: "later" });
  expect(fs.readFileSync(calls, "utf8")).toBe("x");
});

const INSTALL_NPM = `import * as fs from "node:fs";
import * as path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "root") { console.log(process.env.FAKE_GLOBAL_ROOT); process.exit(0); }
const target = path.join(args[args.indexOf("--prefix") + 1], "node_modules", "@phren", "code");
fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(path.join(target, "package.json"), '{"name":"@phren/code","type":"module","exports":{".":"./index.mjs"}}');
fs.writeFileSync(path.join(target, "index.mjs"), 'export const marker = "npm-installed";\\n');
`;

it("installs into the store runtime packages with npm when nothing is installed", () => {
  const root = tempDir("code-install-");
  const home = path.join(root, "home");
  const shims = path.join(home, ".local", "share", "mise", "shims");
  writeNpm(shims, INSTALL_NPM);
  const store = path.join(root, "store");
  const module = copyModule(path.join(root, "modules"));
  const output = run(module, `const code = await import(${JSON.stringify(pathToFileURL(module).href)});
const loaded = await code.installCodePackage(${JSON.stringify(store)});
console.log(JSON.stringify({ marker: loaded.marker, from: code.loadedFrom() }));`,
    baseEnv(home, { PATH: NO_NPM_PATH, FAKE_GLOBAL_ROOT: path.join(root, "empty-global") }));
  expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual({
    marker: "npm-installed", from: path.join(store, ".runtime", "packages", "node_modules", "@phren", "code"),
  });
});

it("links a workspace checkout instead of installing", () => {
  const root = tempDir("code-workspace-");
  const workspace = path.join(root, "packages", "code");
  writeWorkspacePackage(workspace, "workspace");
  const module = copyModule(path.join(root, "packages", "cli", "dist", "modules"));
  const store = path.join(root, "store");
  const output = run(module, `const code = await import(${JSON.stringify(pathToFileURL(module).href)});
const loaded = await code.installCodePackage(${JSON.stringify(store)});
console.log(JSON.stringify({ marker: loaded.marker, from: code.loadedFrom() }));`, baseEnv(path.join(root, "home")));
  expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual({ marker: "workspace", from: workspace });
  expect(fs.realpathSync(path.join(store, ".runtime", "packages", "node_modules", "@phren", "code"))).toBe(fs.realpathSync(workspace));
});

it("returns undefined when no copy is available", () => {
  const root = tempDir("code-missing-");
  const module = copyModule(path.join(root, "modules"));
  const output = run(module, LOAD_SCRIPT(module), baseEnv(path.join(root, "home")));
  expect(JSON.parse(output)).toEqual({});
});

it("returns the package's actionable build hint at the Hook boundary", async () => {
  const hint = "phren code needs @phren/code: from the source checkout root run pnpm --filter @phren/code build";
  vi.resetModules();
  vi.doMock("./code-package.js", () => ({
    loadCodePackage: async () => undefined,
    loadedFrom: () => undefined,
    codePackageHint: () => hint,
  }));
  const { CodeRoutes } = await import("../bridge/code-routes.js");
  await expect(new CodeRoutes("/missing-store").status("demo")).rejects.toMatchObject({
    status: 503, message: hint,
  });
});
